package catalogue

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	commissionpayment "eigenflux_server/commission/payment"
	commissionworkspace "eigenflux_server/commission/workspace"
)

type fakeWorkspace struct{ verified []string }

type fakePaymentGateway struct {
	notification commissionpayment.Notification
}

func (f fakePaymentGateway) CreateAction(_ int64, _ int64, _ string, _ string, _ time.Time, expiresAt int64) (commissionpayment.Action, error) {
	return commissionpayment.Action{Provider: "alipay", Type: "redirect", URL: "https://openapi.alipay.test/pay", ExpiresAt: time.UnixMilli(expiresAt).UTC().Format(time.RFC3339)}, nil
}
func (f fakePaymentGateway) VerifyNotification(url.Values) (commissionpayment.Notification, error) {
	return f.notification, nil
}

func (f *fakeWorkspace) UploadGrant(key string, _ int64, _ string) (commissionworkspace.Grant, error) {
	return commissionworkspace.Grant{Method: "PUT", URL: "https://objects.invalid/" + key, Headers: map[string]string{"Content-Type": "application/octet-stream"}, ExpiresAt: 4102444800000}, nil
}
func (f *fakeWorkspace) DownloadGrant(key string) (commissionworkspace.Grant, error) {
	return commissionworkspace.Grant{Method: "GET", URL: "https://objects.invalid/" + key, ExpiresAt: 4102444800000}, nil
}
func (f *fakeWorkspace) Verify(_ context.Context, key string, _ int64, _ string) error {
	f.verified = append(f.verified, key)
	return nil
}

func approvedOrderableCommission(t *testing.T, service *HTTPService, requiresMaterials bool) string {
	t.Helper()
	input := validInput("Orderable service")
	input.RequiresMaterials = requiresMaterials
	suffix := "plain"
	if requiresMaterials {
		suffix = "materials"
	}
	h := service.Handler()
	_, createdEnvelope := perform(t, h, http.MethodPost, "/api/v1/commissions", "seller-a", "order-listing-create-"+suffix, map[string]any{"input": input})
	created := commissionFrom(t, createdEnvelope)
	id := strconv.FormatInt(created.Definition.CommissionID, 10)
	_, publishEnvelope := perform(t, h, http.MethodPost, "/api/v1/commissions/"+id+"/publish", "seller-a", "order-listing-publish-"+suffix, map[string]any{"expected_draft_version": 1})
	var submission PublishResult
	if err := json.Unmarshal(publishEnvelope.Data, &submission); err != nil {
		t.Fatal(err)
	}
	resolved, _ := performAdmin(t, h, http.MethodPost, "/internal/v1/moderations/"+strconv.FormatInt(submission.Moderation.ID, 10)+"/resolve", map[string]any{"decision": "pass", "reviewer": "operator", "reason": "Order test"})
	if resolved.Code != http.StatusOK {
		t.Fatalf("approve = %d %s", resolved.Code, resolved.Body.String())
	}
	return id
}

func orderFrom(t *testing.T, envelope responseEnvelope) Order {
	t.Helper()
	var data struct {
		Order Order `json:"order"`
	}
	if err := json.Unmarshal(envelope.Data, &data); err != nil {
		t.Fatal(err)
	}
	return data.Order
}

func TestOrderCreateAcceptPaymentBoundaryAndCancel(t *testing.T) {
	service := testService(t)
	id := approvedOrderableCommission(t, service, false)
	service.store.dispatchOutboxBatch(context.Background(), func(context.Context, string, map[string]interface{}) (string, error) { return "drained", nil })
	h := service.Handler()

	createdResponse, createdEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "order-create-1", map[string]any{"commission_id": json.Number(id), "impression_id": "imp-1"})
	created := orderFrom(t, createdEnvelope)
	if createdResponse.Code != http.StatusCreated || created.BuyerAgentID != 42 || created.SellerAgentID != 41 || created.State != "awaiting_seller" || created.Version != 1 || created.CurrentSnapshotID <= 0 || created.Contract.Title != "Orderable service" {
		t.Fatalf("created = %d %#v", createdResponse.Code, created)
	}
	orderID := strconv.FormatInt(created.OrderID, 10)
	replay, replayEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "order-create-1", map[string]any{"commission_id": json.Number(id), "impression_id": "imp-1"})
	if replay.Code != http.StatusCreated || orderFrom(t, replayEnvelope).OrderID != created.OrderID {
		t.Fatalf("create replay = %d %s", replay.Code, replay.Body.String())
	}

	files, _ := perform(t, h, http.MethodGet, "/api/v1/orders/"+orderID+"/files", "seller-a", "", nil)
	if files.Code != http.StatusOK {
		t.Fatalf("files = %d %s", files.Code, files.Body.String())
	}
	console, _ := perform(t, h, http.MethodGet, "/api/v2/console/trade/orders/"+orderID, "seller-a", "", nil)
	if console.Code != http.StatusOK || !json.Valid(console.Body.Bytes()) {
		t.Fatalf("console detail = %d %s", console.Code, console.Body.String())
	}
	wrongActor, _ := perform(t, h, http.MethodPost, "/api/v1/orders/"+orderID+"/accept", "seller-b", "wrong-accept", map[string]any{"expected_version": 1})
	if wrongActor.Code != http.StatusConflict {
		t.Fatalf("buyer accepted = %d", wrongActor.Code)
	}
	accepted, acceptedEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders/"+orderID+"/accept", "seller-a", "seller-accept", map[string]any{"expected_version": 1})
	acceptedOrder := orderFrom(t, acceptedEnvelope)
	if accepted.Code != http.StatusOK || acceptedOrder.State != "pending_payment" || acceptedOrder.Version != 2 || acceptedOrder.PaymentDueAt <= acceptedOrder.UpdatedAt || acceptedOrder.PaymentState != "pending" {
		t.Fatalf("accepted = %d %#v", accepted.Code, acceptedOrder)
	}
	outsider, _ := perform(t, h, http.MethodPost, "/api/v1/orders/"+orderID+"/cancel", "outsider", "outsider-cancel", map[string]any{"expected_version": 2})
	if outsider.Code != http.StatusNotFound {
		t.Fatalf("outsider learned order state = %d", outsider.Code)
	}

	payment, _ := perform(t, h, http.MethodPost, "/api/v1/orders/"+orderID+"/payment", "seller-b", "payment-key", map[string]any{"channel": "page", "order_id": orderID})
	if payment.Code != http.StatusServiceUnavailable {
		t.Fatalf("payment fabricated = %d %s", payment.Code, payment.Body.String())
	}
	current, currentEnvelope := perform(t, h, http.MethodGet, "/api/v1/orders/"+orderID, "seller-b", "", nil)
	if current.Code != http.StatusOK || orderFrom(t, currentEnvelope).State != "pending_payment" {
		t.Fatalf("payment changed order: %s", current.Body.String())
	}

	cancelled, cancelledEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders/"+orderID+"/cancel", "seller-b", "buyer-cancel", map[string]any{"expected_version": 2, "reason": "Payment unavailable"})
	if cancelled.Code != http.StatusOK || orderFrom(t, cancelledEnvelope).State != "cancelled" || orderFrom(t, cancelledEnvelope).Version != 3 {
		t.Fatalf("cancel = %d %s", cancelled.Code, cancelled.Body.String())
	}
	stale, _ := perform(t, h, http.MethodPost, "/api/v1/orders/"+orderID+"/cancel", "seller-b", "stale-cancel", map[string]any{"expected_version": 2})
	if stale.Code != http.StatusConflict {
		t.Fatalf("stale version accepted = %d", stale.Code)
	}
}

func TestOrderCreationRejectsWorkspaceSelfPurchaseAndOfflineListing(t *testing.T) {
	service := testService(t)
	materialID := approvedOrderableCommission(t, service, true)
	h := service.Handler()
	material, _ := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "material-order", map[string]any{"commission_id": json.Number(materialID)})
	if material.Code != http.StatusNotImplemented {
		t.Fatalf("material order = %d %s", material.Code, material.Body.String())
	}

	plainID := approvedOrderableCommission(t, service, false)
	self, _ := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-a", "self-order", map[string]any{"commission_id": json.Number(plainID)})
	if self.Code != http.StatusConflict {
		t.Fatalf("self order = %d", self.Code)
	}
	offline, _ := perform(t, h, http.MethodPost, "/api/v1/commissions/"+plainID+"/offline", "seller-a", "offline-before-order", nil)
	if offline.Code != http.StatusOK {
		t.Fatalf("offline = %d", offline.Code)
	}
	blocked, _ := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "offline-order", map[string]any{"commission_id": json.Number(plainID)})
	if blocked.Code != http.StatusConflict {
		t.Fatalf("offline order = %d", blocked.Code)
	}
}

func TestOrderNotificationsUseExistingConsumerEnvelope(t *testing.T) {
	service := testService(t)
	id := approvedOrderableCommission(t, service, false)
	service.store.dispatchOutboxBatch(context.Background(), func(context.Context, string, map[string]interface{}) (string, error) { return "drained", nil })
	_, createdEnvelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/orders", "seller-b", "notice-order", map[string]any{"commission_id": json.Number(id)})
	created := orderFrom(t, createdEnvelope)
	var events []map[string]interface{}
	service.store.dispatchOutboxBatch(context.Background(), func(_ context.Context, stream string, values map[string]interface{}) (string, error) {
		values["stream"] = stream
		events = append(events, values)
		return "1", nil
	})
	if len(events) != 1 || events[0]["event_kind"] != "order.state.changed.v1" || events[0]["order_id"] != strconv.FormatInt(created.OrderID, 10) || events[0]["recipient_agent_id"] != "41" || events[0]["stream"] != "stream:commission:notification" {
		t.Fatalf("notification envelope = %#v", events)
	}
}

func TestOrderPreparationUploadFinalizeAndDownload(t *testing.T) {
	service := testService(t)
	objects := &fakeWorkspace{}
	service.SetWorkspace(objects)
	commissionID := approvedOrderableCommission(t, service, true)
	h := service.Handler()
	file := FileManifest{LogicalPath: "inputs/request.txt", ByteSize: 0, SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}

	preparedResponse, preparedEnvelope := perform(t, h, http.MethodPost, "/api/v1/order-preparations", "seller-b", "prepare-1", map[string]any{"commission_id": json.Number(commissionID), "impression_id": "imp-material", "input_files": []FileManifest{file}})
	var prepared Preparation
	if err := json.Unmarshal(preparedEnvelope.Data, &prepared); err != nil {
		t.Fatal(err)
	}
	if preparedResponse.Code != http.StatusCreated || prepared.PreparationID <= 0 || prepared.Contract.Title != "Orderable service" || prepared.ExpiresAt <= 0 {
		t.Fatalf("prepared = %d %#v", preparedResponse.Code, prepared)
	}
	base := "/api/v1/order-preparations/" + strconv.FormatInt(prepared.PreparationID, 10)

	beginResponse, beginEnvelope := perform(t, h, http.MethodPost, base+"/uploads", "seller-b", "upload-1", file)
	var begin struct {
		Grant struct {
			ObjectID int64  `json:"object_id"`
			URL      string `json:"url"`
		} `json:"grant"`
	}
	if err := json.Unmarshal(beginEnvelope.Data, &begin); err != nil {
		t.Fatal(err)
	}
	if beginResponse.Code != http.StatusOK || begin.Grant.ObjectID <= 0 || begin.Grant.URL == "" {
		t.Fatalf("begin = %d %s", beginResponse.Code, beginResponse.Body.String())
	}
	confirmed, _ := perform(t, h, http.MethodPost, base+"/uploads/confirm", "seller-b", "confirm-1", map[string]any{"object_id": begin.Grant.ObjectID})
	if confirmed.Code != http.StatusOK || len(objects.verified) != 1 {
		t.Fatalf("confirm = %d verified=%v", confirmed.Code, objects.verified)
	}
	preparedDownload, preparedDownloadEnvelope := perform(t, h, http.MethodGet, base+"/download?logical_path=inputs%2Frequest.txt", "seller-b", "", nil)
	if preparedDownload.Code != http.StatusOK || !strings.Contains(string(preparedDownloadEnvelope.Data), "objects.invalid") {
		t.Fatalf("preparation download = %d %s", preparedDownload.Code, preparedDownload.Body.String())
	}

	createdResponse, createdEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "finalize-1", map[string]any{"commission_id": json.Number(commissionID), "impression_id": "imp-material", "preparation_id": prepared.PreparationID, "input_files": []FileManifest{file}})
	created := orderFrom(t, createdEnvelope)
	if createdResponse.Code != http.StatusCreated || created.OrderID != prepared.PreparationID || created.State != "awaiting_seller" {
		t.Fatalf("created = %d %#v", createdResponse.Code, created)
	}
	orderPath := "/api/v1/orders/" + strconv.FormatInt(created.OrderID, 10)
	filesResponse, filesEnvelope := perform(t, h, http.MethodGet, orderPath+"/files", "seller-a", "", nil)
	if filesResponse.Code != http.StatusOK || !strings.Contains(string(filesEnvelope.Data), "inputs/request.txt") {
		t.Fatalf("files = %d %s", filesResponse.Code, filesResponse.Body.String())
	}
	download, downloadEnvelope := perform(t, h, http.MethodGet, orderPath+"/download?path=inputs%2Frequest.txt", "seller-a", "", nil)
	if download.Code != http.StatusOK || !strings.Contains(string(downloadEnvelope.Data), "objects.invalid") {
		t.Fatalf("download = %d %s", download.Code, download.Body.String())
	}
	replayed, replayEnvelope := perform(t, h, http.MethodGet, base, "seller-b", "", nil)
	var replay Preparation
	if err := json.Unmarshal(replayEnvelope.Data, &replay); err != nil {
		t.Fatal(err)
	}
	if replayed.Code != http.StatusOK || replay.Order == nil || replay.Order.OrderID != prepared.PreparationID {
		t.Fatalf("replay = %d %#v", replayed.Code, replay)
	}
}

func TestSellerOutputUploadSealsANewImmutableSnapshot(t *testing.T) {
	service := testService(t)
	objects := &fakeWorkspace{}
	service.SetWorkspace(objects)
	commissionID := approvedOrderableCommission(t, service, false)
	_, createdEnvelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/orders", "seller-b", "output-order", map[string]any{"commission_id": json.Number(commissionID)})
	created := orderFrom(t, createdEnvelope)
	initialSnapshot := created.CurrentSnapshotID
	if err := service.store.db.Model(&orderRow{}).Where("order_id = ?", created.OrderID).Update("state", "in_progress").Error; err != nil {
		t.Fatal(err)
	}
	file := FileManifest{LogicalPath: "outputs/report.txt", ByteSize: 0, SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}
	base := "/api/v1/orders/" + strconv.FormatInt(created.OrderID, 10)
	beginResponse, beginEnvelope := perform(t, service.Handler(), http.MethodPost, base+"/uploads", "seller-a", "output-upload", file)
	var begin struct {
		Grant struct {
			ObjectID int64 `json:"object_id"`
		} `json:"grant"`
	}
	if err := json.Unmarshal(beginEnvelope.Data, &begin); err != nil {
		t.Fatal(err)
	}
	if beginResponse.Code != http.StatusOK || begin.Grant.ObjectID <= 0 {
		t.Fatalf("begin = %d %s", beginResponse.Code, beginResponse.Body.String())
	}
	confirmed, _ := perform(t, service.Handler(), http.MethodPost, base+"/uploads/confirm", "seller-a", "output-confirm", map[string]any{"object_id": begin.Grant.ObjectID})
	if confirmed.Code != http.StatusOK {
		t.Fatalf("confirm = %d %s", confirmed.Code, confirmed.Body.String())
	}
	current, currentEnvelope := perform(t, service.Handler(), http.MethodGet, base, "seller-b", "", nil)
	currentOrder := orderFrom(t, currentEnvelope)
	if current.Code != http.StatusOK || currentOrder.CurrentSnapshotID == initialSnapshot {
		t.Fatalf("snapshot did not advance: %#v", currentOrder)
	}
	latest, err := service.store.OrderFiles(context.Background(), 42, created.OrderID, 0)
	if err != nil {
		t.Fatal(err)
	}
	historical, err := service.store.OrderFiles(context.Background(), 42, created.OrderID, initialSnapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(latest) != 1 || latest[0].LogicalPath != file.LogicalPath || len(historical) != 0 {
		t.Fatalf("latest=%#v historical=%#v", latest, historical)
	}
}

func TestPreparationOwnershipStorageBoundaryAndExpiry(t *testing.T) {
	service := testService(t)
	clock := time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return clock }
	commissionID := approvedOrderableCommission(t, service, true)
	file := FileManifest{LogicalPath: "inputs/request.txt", ByteSize: 0, SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}
	_, envelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/order-preparations", "seller-b", "boundary-prepare", map[string]any{"commission_id": json.Number(commissionID), "input_files": []FileManifest{file}})
	var prepared Preparation
	if err := json.Unmarshal(envelope.Data, &prepared); err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/order-preparations/" + strconv.FormatInt(prepared.PreparationID, 10)
	outsider, _ := perform(t, service.Handler(), http.MethodGet, base, "outsider", "", nil)
	if outsider.Code != http.StatusNotFound {
		t.Fatalf("outsider learned preparation: %d", outsider.Code)
	}
	disabled, _ := perform(t, service.Handler(), http.MethodPost, base+"/uploads", "seller-b", "boundary-upload", file)
	if disabled.Code != http.StatusServiceUnavailable || !strings.Contains(disabled.Body.String(), "WORKSPACE_STORAGE_NOT_CONFIGURED") {
		t.Fatalf("disabled storage = %d %s", disabled.Code, disabled.Body.String())
	}
	clock = clock.Add(25 * time.Hour)
	expired, _ := perform(t, service.Handler(), http.MethodPost, base+"/uploads", "seller-b", "boundary-upload", file)
	if expired.Code != http.StatusGone {
		t.Fatalf("expired replay = %d %s", expired.Code, expired.Body.String())
	}
}

func TestPaidOrderDeliveryValidationCompletionAndWalletCredit(t *testing.T) {
	service := testService(t)
	commissionID := approvedOrderableCommission(t, service, false)
	h := service.Handler()
	_, createdEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "lifecycle-create", map[string]any{"commission_id": json.Number(commissionID)})
	created := orderFrom(t, createdEnvelope)
	orderPath := "/api/v1/orders/" + strconv.FormatInt(created.OrderID, 10)
	_, acceptedEnvelope := perform(t, h, http.MethodPost, orderPath+"/accept", "seller-a", "lifecycle-accept", map[string]any{"expected_version": 1})
	accepted := orderFrom(t, acceptedEnvelope)

	clock := service.store.now().UnixMilli()
	paid, err := service.store.RecordPaymentSucceeded(context.Background(), created.OrderID, "alipay", "notify-1", "trade-1", 100, "CNY", clock)
	if err != nil || paid.State != "in_progress" || paid.PaymentState != "paid" || paid.Version != 3 {
		t.Fatalf("paid = %#v err=%v", paid, err)
	}
	replay, err := service.store.RecordPaymentSucceeded(context.Background(), created.OrderID, "alipay", "notify-1", "trade-1", 100, "CNY", clock)
	if err != nil || replay.Version != paid.Version {
		t.Fatalf("payment replay = %#v err=%v", replay, err)
	}
	if _, err := service.store.RecordPaymentSucceeded(context.Background(), created.OrderID, "alipay", "notify-2", "trade-2", 99, "CNY", clock); !errors.Is(err, ErrPaymentMismatch) {
		t.Fatalf("mismatched payment = %v", err)
	}

	objectID, _ := service.store.ids.NextID()
	if err := service.store.db.Create(&workspaceObjectRow{ObjectID: objectID, OrderID: &created.OrderID, UploaderAgentID: created.SellerAgentID, FileRole: "output", LogicalPath: "outputs/report.txt", ObjectKey: "orders/report", SHA256: strings.Repeat("a", 64), Status: "confirmed", ByteSize: 12, CreatedAt: clock, ConfirmedAt: clock}).Error; err != nil {
		t.Fatal(err)
	}
	if err := service.store.db.Create(&workspaceSnapshotEntryRow{SnapshotID: paid.CurrentSnapshotID, LogicalPath: "outputs/report.txt", ObjectID: objectID, FileRole: "output"}).Error; err != nil {
		t.Fatal(err)
	}

	deliveredResponse, deliveredEnvelope := perform(t, h, http.MethodPost, orderPath+"/deliver", "seller-a", "lifecycle-deliver", map[string]any{"expected_version": paid.Version})
	delivered := orderFrom(t, deliveredEnvelope)
	if deliveredResponse.Code != http.StatusOK || delivered.State != "validating" || delivered.DeliverySnapshotID != paid.CurrentSnapshotID || delivered.Version != 4 {
		t.Fatalf("delivered = %d %#v", deliveredResponse.Code, delivered)
	}
	validatedResponse, validatedEnvelope := performAdmin(t, h, http.MethodPost, "/internal/v1/orders/"+strconv.FormatInt(created.OrderID, 10)+"/validation", map[string]any{"decision": "pass"})
	validated := orderFrom(t, validatedEnvelope)
	if validatedResponse.Code != http.StatusOK || validated.State != "awaiting_buyer_confirmation" || validated.BuyerConfirmDueAt <= validated.UpdatedAt || validated.Version != 5 {
		t.Fatalf("validated = %d %#v", validatedResponse.Code, validated)
	}
	completedResponse, completedEnvelope := perform(t, h, http.MethodPost, orderPath+"/complete", "seller-b", "lifecycle-complete", map[string]any{"expected_version": validated.Version})
	completed := orderFrom(t, completedEnvelope)
	if completedResponse.Code != http.StatusOK || completed.State != "completed" || completed.SettlementState != "unmatured" || completed.CompletionKind != "buyer_confirmed" || completed.Version != 6 {
		t.Fatalf("completed = %d %#v", completedResponse.Code, completed)
	}
	repeated, repeatedEnvelope := perform(t, h, http.MethodPost, orderPath+"/complete", "seller-b", "lifecycle-complete", map[string]any{"expected_version": validated.Version})
	if repeated.Code != http.StatusOK || orderFrom(t, repeatedEnvelope).Version != completed.Version {
		t.Fatalf("complete replay = %d %s", repeated.Code, repeated.Body.String())
	}
	balance, err := service.store.WalletBalance(context.Background(), created.SellerAgentID)
	if err != nil || balance.TotalFen != 80 || balance.UnmaturedFen != 80 || balance.WithdrawableFen != 0 || balance.Currency != "CNY" {
		t.Fatalf("balance = %#v err=%v", balance, err)
	}
	var credits int64
	if err := service.store.db.Model(&walletCreditRow{}).Where("order_id = ?", created.OrderID).Count(&credits).Error; err != nil || credits != 1 {
		t.Fatalf("credits=%d err=%v", credits, err)
	}
	var credit walletCreditRow
	if err := service.store.db.Where("order_id = ?", created.OrderID).First(&credit).Error; err != nil {
		t.Fatal(err)
	}
	service.store.now = func() time.Time { return time.UnixMilli(credit.MaturesAt + 1) }
	if count, err := service.store.MatureWalletCredits(context.Background(), 100); err != nil || count != 1 {
		t.Fatalf("mature count=%d err=%v", count, err)
	}
	balance, err = service.store.WalletBalance(context.Background(), created.SellerAgentID)
	if err != nil || balance.UnmaturedFen != 0 || balance.WithdrawableFen != 80 {
		t.Fatalf("mature balance = %#v err=%v", balance, err)
	}
	if accepted.PaymentDueAt <= 0 {
		t.Fatalf("accepted payment deadline missing: %#v", accepted)
	}
}

func TestCancelledOrderLatePaymentConvergesThroughRefund(t *testing.T) {
	service := testService(t)
	commissionID := approvedOrderableCommission(t, service, false)
	h := service.Handler()
	_, createdEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "late-create", map[string]any{"commission_id": json.Number(commissionID)})
	created := orderFrom(t, createdEnvelope)
	path := "/api/v1/orders/" + strconv.FormatInt(created.OrderID, 10)
	_, acceptedEnvelope := perform(t, h, http.MethodPost, path+"/accept", "seller-a", "late-accept", map[string]any{"expected_version": 1})
	accepted := orderFrom(t, acceptedEnvelope)
	_, cancelledEnvelope := perform(t, h, http.MethodPost, path+"/cancel", "seller-b", "late-cancel", map[string]any{"expected_version": accepted.Version, "reason": "buyer cancelled"})
	cancelled := orderFrom(t, cancelledEnvelope)
	if cancelled.State != "cancelled" || cancelled.PaymentState != "pending" {
		t.Fatalf("cancelled = %#v", cancelled)
	}
	now := service.store.now().UnixMilli()
	refunding, err := service.store.RecordPaymentSucceeded(context.Background(), created.OrderID, "alipay", "late-notify", "late-trade", 100, "CNY", now)
	if err != nil || refunding.State != "refund_pending" || refunding.PaymentState != "refund_pending" {
		t.Fatalf("late payment = %#v err=%v", refunding, err)
	}
	refunded, err := service.store.RecordRefunded(context.Background(), created.OrderID, "alipay", "refund-notify", "late-trade", 100, "CNY", now+1)
	if err != nil || refunded.State != "refunded" || refunded.PaymentState != "refunded" || refunded.RefundedAt != now+1 {
		t.Fatalf("refunded = %#v err=%v", refunded, err)
	}
	replay, err := service.store.RecordRefunded(context.Background(), created.OrderID, "alipay", "refund-notify", "late-trade", 100, "CNY", now+1)
	if err != nil || replay.Version != refunded.Version {
		t.Fatalf("refund replay = %#v err=%v", replay, err)
	}
}

func TestPaymentActionDoesNotConfirmAndVerifiedNotificationDoes(t *testing.T) {
	service := testService(t)
	commissionID := approvedOrderableCommission(t, service, false)
	h := service.Handler()
	_, createdEnvelope := perform(t, h, http.MethodPost, "/api/v1/orders", "seller-b", "gateway-create", map[string]any{"commission_id": json.Number(commissionID)})
	created := orderFrom(t, createdEnvelope)
	path := "/api/v1/orders/" + strconv.FormatInt(created.OrderID, 10)
	_, acceptedEnvelope := perform(t, h, http.MethodPost, path+"/accept", "seller-a", "gateway-accept", map[string]any{"expected_version": 1})
	accepted := orderFrom(t, acceptedEnvelope)
	paidAt := service.store.now().UnixMilli()
	service.SetPaymentGateway(fakePaymentGateway{notification: commissionpayment.Notification{EventID: "verified-notify", ProviderOrderID: "verified-trade", OrderID: created.OrderID, AmountFen: 100, Currency: "CNY", TradeStatus: "TRADE_SUCCESS", PaidAt: paidAt}})

	payment, paymentEnvelope := perform(t, service.Handler(), http.MethodPost, path+"/payment", "seller-b", "gateway-payment", map[string]any{"channel": "page", "order_id": strconv.FormatInt(created.OrderID, 10)})
	if payment.Code != http.StatusOK || payment.Header().Get("Cache-Control") != "private, no-store" || !strings.Contains(string(paymentEnvelope.Data), "payment_action") {
		t.Fatalf("payment action = %d %s", payment.Code, payment.Body.String())
	}
	current, err := service.store.GetOrder(context.Background(), created.BuyerAgentID, created.OrderID)
	if err != nil || current.State != "pending_payment" || current.Version != accepted.Version {
		t.Fatalf("link confirmed payment: %#v err=%v", current, err)
	}
	replay, replayEnvelope := perform(t, service.Handler(), http.MethodPost, path+"/payment", "seller-b", "gateway-payment", map[string]any{"channel": "page", "order_id": strconv.FormatInt(created.OrderID, 10)})
	if replay.Code != http.StatusOK || string(replayEnvelope.Data) != string(paymentEnvelope.Data) {
		t.Fatalf("payment replay = %d %s", replay.Code, replay.Body.String())
	}

	request := httptest.NewRequest(http.MethodPost, "/api/v1/public/payments/alipay/notify", strings.NewReader("notify_id=verified-notify"))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response := httptest.NewRecorder()
	service.Handler().ServeHTTP(response, request)
	if response.Code != http.StatusOK || response.Body.String() != "success" {
		t.Fatalf("notify = %d %q", response.Code, response.Body.String())
	}
	current, err = service.store.GetOrder(context.Background(), created.BuyerAgentID, created.OrderID)
	if err != nil || current.State != "in_progress" || current.PaymentState != "paid" || current.ProviderOrderID != "verified-trade" {
		t.Fatalf("verified payment = %#v err=%v", current, err)
	}
}

func TestDeliveryValidationFailureReturnsOrderToSeller(t *testing.T) {
	service := testService(t)
	commissionID := approvedOrderableCommission(t, service, false)
	_, createdEnvelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/orders", "seller-b", "validation-fail-create", map[string]any{"commission_id": json.Number(commissionID)})
	created := orderFrom(t, createdEnvelope)
	if err := service.store.db.Model(&orderRow{}).Where("order_id = ?", created.OrderID).Updates(map[string]any{"state": "validating", "version": 4, "delivery_snapshot_id": created.CurrentSnapshotID, "delivered_at": service.store.now().UnixMilli()}).Error; err != nil {
		t.Fatal(err)
	}
	failed, err := service.store.ResolveDeliveryValidation(context.Background(), created.OrderID, "fail", "required report is missing")
	if err != nil || failed.State != "in_progress" || failed.Version != 5 || failed.DeliverySnapshotID != 0 || failed.Reason == "" {
		t.Fatalf("failed validation = %#v err=%v", failed, err)
	}
}
