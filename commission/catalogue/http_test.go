package catalogue

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type sequenceIDs struct{ next int64 }

func (s *sequenceIDs) NextID() (int64, error) {
	s.next++
	return s.next, nil
}

type tokenAuth map[string]int64

func (a tokenAuth) Authenticate(_ context.Context, token string) (int64, error) {
	if id := a[token]; id > 0 {
		return id, nil
	}
	return 0, ErrAuthenticationFailed
}

func testService(t *testing.T) *HTTPService {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&definitionRow{}, &draftRow{}, &receiptRow{}, &auditRow{}, &revisionRow{}, &moderationRow{}, &outboxRow{}, &orderRow{}, &orderReceiptRow{}, &orderEventRow{}, &orderReviewRow{}, &preparationRow{}, &workspaceReceiptRow{}, &workspaceObjectRow{}, &workspaceSnapshotRow{}, &workspaceSnapshotEntryRow{}, &paymentEventRow{}, &walletAccountRow{}, &walletCreditRow{}, &refundJobRow{}, &walletBindingRow{}, &payoutAuthorizationRow{}, &withdrawalRow{}, &withdrawalJobRow{}, &walletReceiptRow{}, &walletKYCRow{}, &walletKYCBrowserHandoffRow{}); err != nil {
		t.Fatal(err)
	}
	service := NewHTTPService(NewStore(db, &sequenceIDs{next: 1000}), tokenAuth{"seller-a": 41, "seller-b": 42, "outsider": 43})
	service.SetAdminToken("operator-secret")
	return service
}

func validInput(title string) Input {
	return Input{
		RequiresMaterials: true, Title: title, CapabilityDescription: "Review a repository",
		RequestSpecText: "Supply a repository", DeliverySpecText: "Return a report", Tags: []string{"review"},
		PriceFen: 100, Currency: "CNY", PromisedDeliveryMS: 3600000,
		RequestSpecSchema: `{}`, DeliverySpecSchema: `{}`, FulfillmentSkill: "repository-review",
	}
}

type responseEnvelope struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Data json.RawMessage `json:"data"`
}

func perform(t *testing.T, handler http.Handler, method, path, token, key string, body any) (*httptest.ResponseRecorder, responseEnvelope) {
	t.Helper()
	var raw []byte
	if body != nil {
		var err error
		raw, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	request := httptest.NewRequest(method, path, bytes.NewReader(raw))
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	if key != "" {
		request.Header.Set("Idempotency-Key", key)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	var envelope responseEnvelope
	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("decode response %d %q: %v", response.Code, response.Body.String(), err)
	}
	return response, envelope
}

func performAdmin(t *testing.T, handler http.Handler, method, path string, body any) (*httptest.ResponseRecorder, responseEnvelope) {
	t.Helper()
	return perform(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer operator-secret")
		handler.ServeHTTP(w, r)
	}), method, path, "", "", body)
}

func commissionFrom(t *testing.T, envelope responseEnvelope) OwnedCommission {
	t.Helper()
	var data struct {
		Commission OwnedCommission `json:"commission"`
	}
	if err := json.Unmarshal(envelope.Data, &data); err != nil {
		t.Fatal(err)
	}
	return data.Commission
}

func TestCommissionCatalogueCreateListGetAndIsolation(t *testing.T) {
	handler := testService(t).Handler()
	input := validInput("Repository review")
	createdResponse, createdEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "create-1", map[string]any{"input": input})
	if createdResponse.Code != http.StatusCreated || createdEnvelope.Code != 0 {
		t.Fatalf("create = %d %s", createdResponse.Code, createdResponse.Body.String())
	}
	created := commissionFrom(t, createdEnvelope)
	if created.Definition.CommissionID <= 0 || created.Definition.SellerAgentID != 41 || created.Definition.Status != "draft" || created.DraftVersion != 1 || created.Draft.Title != input.Title {
		t.Fatalf("created = %#v", created)
	}

	replayResponse, replayEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "create-1", map[string]any{"input": input})
	if replayResponse.Code != http.StatusCreated || commissionFrom(t, replayEnvelope).Definition.CommissionID != created.Definition.CommissionID {
		t.Fatalf("idempotent replay changed result: %s", replayResponse.Body.String())
	}
	conflict, _ := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "create-1", map[string]any{"input": validInput("Another title")})
	if conflict.Code != http.StatusConflict {
		t.Fatalf("idempotency conflict = %d", conflict.Code)
	}

	listResponse, listEnvelope := perform(t, handler, http.MethodGet, "/api/v1/commissions?limit=50", "seller-a", "", nil)
	var page Page
	if listResponse.Code != http.StatusOK || json.Unmarshal(listEnvelope.Data, &page) != nil || len(page.Commissions) != 1 || page.Commissions[0].Definition.CommissionID != created.Definition.CommissionID {
		t.Fatalf("list = %d %s", listResponse.Code, listResponse.Body.String())
	}

	path := "/api/v1/commissions/" + strconv.FormatInt(created.Definition.CommissionID, 10)
	other, _ := perform(t, handler, http.MethodGet, path, "seller-b", "", nil)
	if other.Code != http.StatusNotFound {
		t.Fatalf("cross-account get = %d", other.Code)
	}
	owner, ownerEnvelope := perform(t, handler, http.MethodGet, path, "seller-a", "", nil)
	if owner.Code != http.StatusOK || commissionFrom(t, ownerEnvelope).Draft.Title != input.Title {
		t.Fatalf("owner get = %d %s", owner.Code, owner.Body.String())
	}
}

func TestCommissionDraftUpdateRequiresCurrentVersion(t *testing.T) {
	handler := testService(t).Handler()
	_, createdEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "create-2", map[string]any{"input": validInput("First")})
	created := commissionFrom(t, createdEnvelope)
	path := "/api/v1/commissions/" + strconv.FormatInt(created.Definition.CommissionID, 10) + "/draft"
	updatedInput := validInput("Second")
	updatedResponse, updatedEnvelope := perform(t, handler, http.MethodPut, path, "seller-a", "update-1", map[string]any{"expected_draft_version": 1, "input": updatedInput})
	updated := commissionFrom(t, updatedEnvelope)
	if updatedResponse.Code != http.StatusOK || updated.DraftVersion != 2 || updated.Draft.Title != "Second" {
		t.Fatalf("update = %d %s", updatedResponse.Code, updatedResponse.Body.String())
	}
	stale, _ := perform(t, handler, http.MethodPut, path, "seller-a", "update-2", map[string]any{"expected_draft_version": 1, "input": validInput("Third")})
	if stale.Code != http.StatusConflict {
		t.Fatalf("stale update = %d", stale.Code)
	}
}

func TestCommissionAuthenticationAndValidation(t *testing.T) {
	handler := testService(t).Handler()
	missing, _ := perform(t, handler, http.MethodGet, "/api/v1/commissions", "", "", nil)
	if missing.Code != http.StatusUnauthorized {
		t.Fatalf("missing auth = %d", missing.Code)
	}
	invalid := validInput("Invalid")
	invalid.Currency = "USD"
	bad, _ := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "bad-input", map[string]any{"input": invalid})
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("invalid input = %d", bad.Code)
	}
	admin, _ := perform(t, handler, http.MethodGet, "/internal/v1/moderations?status=review", "seller-a", "", nil)
	if admin.Code != http.StatusForbidden {
		t.Fatalf("agent token reached operator API: %d", admin.Code)
	}
}

func TestCommissionPublishReviewApprovalAndOfflineLifecycle(t *testing.T) {
	service := testService(t)
	handler := service.Handler()
	_, createdEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "create-publish", map[string]any{"input": validInput("Published review")})
	created := commissionFrom(t, createdEnvelope)
	id := strconv.FormatInt(created.Definition.CommissionID, 10)

	publishedResponse, publishedEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions/"+id+"/publish", "seller-a", "publish-1", map[string]any{"expected_draft_version": 1})
	if publishedResponse.Code != http.StatusAccepted {
		t.Fatalf("publish submission = %d %s", publishedResponse.Code, publishedResponse.Body.String())
	}
	var submission PublishResult
	if err := json.Unmarshal(publishedEnvelope.Data, &submission); err != nil || submission.Moderation.Status != "review" || submission.Moderation.DraftVersion != 1 {
		t.Fatalf("submission = %#v err=%v", submission, err)
	}

	blocked, _ := perform(t, handler, http.MethodGet, "/api/v1/commissions/"+id+"/orderable", "seller-b", "", nil)
	if blocked.Code != http.StatusConflict {
		t.Fatalf("unreviewed commission is orderable: %d", blocked.Code)
	}

	listResponse, listEnvelope := performAdmin(t, handler, http.MethodGet, "/internal/v1/moderations?status=review&cursor=0&limit=20", nil)
	var page ModerationPage
	if listResponse.Code != http.StatusOK || json.Unmarshal(listEnvelope.Data, &page) != nil || len(page.Items) != 1 || page.Items[0].Listing.Title != "Published review" {
		t.Fatalf("moderation list = %d %s", listResponse.Code, listResponse.Body.String())
	}
	moderationID := strconv.FormatInt(submission.Moderation.ID, 10)
	approved, _ := performAdmin(t, handler, http.MethodPost, "/internal/v1/moderations/"+moderationID+"/resolve", map[string]any{"decision": "pass", "reviewer": "alice-operator", "reason": "Contract is clear."})
	if approved.Code != http.StatusOK {
		t.Fatalf("approve = %d %s", approved.Code, approved.Body.String())
	}

	orderable, orderableEnvelope := perform(t, handler, http.MethodGet, "/api/v1/commissions/"+id+"/orderable", "seller-b", "", nil)
	var public OrderableCommission
	if orderable.Code != http.StatusOK || json.Unmarshal(orderableEnvelope.Data, &public) != nil || public.Definition.Status != "active" || public.Revision.Revision != 1 || public.Revision.SourceDraftVersion != 1 || public.Revision.Content.Title != "Published review" {
		t.Fatalf("orderable = %d %s", orderable.Code, orderable.Body.String())
	}
	publicResponse, _ := perform(t, handler, http.MethodGet, "/api/v1/public/commissions/"+id, "", "", nil)
	if publicResponse.Code != http.StatusOK {
		t.Fatalf("public commission = %d %s", publicResponse.Code, publicResponse.Body.String())
	}

	offline, _ := perform(t, handler, http.MethodPost, "/api/v1/commissions/"+id+"/offline", "seller-a", "offline-1", nil)
	if offline.Code != http.StatusOK {
		t.Fatalf("offline = %d %s", offline.Code, offline.Body.String())
	}
	blocked, _ = perform(t, handler, http.MethodGet, "/api/v1/commissions/"+id+"/orderable", "seller-b", "", nil)
	if blocked.Code != http.StatusConflict {
		t.Fatalf("offline commission remains orderable: %d", blocked.Code)
	}
	publicResponse, _ = perform(t, handler, http.MethodGet, "/api/v1/public/commissions/"+id, "", "", nil)
	if publicResponse.Code != http.StatusNotFound {
		t.Fatalf("offline commission remains public: %d", publicResponse.Code)
	}
}

func TestDraftUpdateMakesSubmittedModerationStale(t *testing.T) {
	handler := testService(t).Handler()
	_, createdEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "create-stale", map[string]any{"input": validInput("Before edit")})
	created := commissionFrom(t, createdEnvelope)
	id := strconv.FormatInt(created.Definition.CommissionID, 10)
	_, publishEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions/"+id+"/publish", "seller-a", "publish-stale", map[string]any{"expected_draft_version": 1})
	var submission PublishResult
	if err := json.Unmarshal(publishEnvelope.Data, &submission); err != nil {
		t.Fatal(err)
	}
	updated, _ := perform(t, handler, http.MethodPut, "/api/v1/commissions/"+id+"/draft", "seller-a", "update-stale", map[string]any{"expected_draft_version": 1, "input": validInput("After edit")})
	if updated.Code != http.StatusOK {
		t.Fatalf("update = %d %s", updated.Code, updated.Body.String())
	}
	owner, ownerEnvelope := perform(t, handler, http.MethodGet, "/api/v1/commissions/"+id, "seller-a", "", nil)
	current := commissionFrom(t, ownerEnvelope)
	if owner.Code != http.StatusOK || current.Moderation == nil || current.Moderation.Status != "stale" {
		t.Fatalf("moderation not stale: %s", owner.Body.String())
	}
	resolved, _ := performAdmin(t, handler, http.MethodPost, "/internal/v1/moderations/"+strconv.FormatInt(submission.Moderation.ID, 10)+"/resolve", map[string]any{"decision": "pass", "reviewer": "operator", "reason": "late approval"})
	if resolved.Code != http.StatusConflict {
		t.Fatalf("stale moderation resolved: %d", resolved.Code)
	}
}

func TestRejectedDraftCannotBypassReviewWithAnotherIdempotencyKey(t *testing.T) {
	handler := testService(t).Handler()
	_, createdEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "create-reject", map[string]any{"input": validInput("Rejected draft")})
	created := commissionFrom(t, createdEnvelope)
	id := strconv.FormatInt(created.Definition.CommissionID, 10)
	_, publishEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions/"+id+"/publish", "seller-a", "publish-reject", map[string]any{"expected_draft_version": 1})
	var submission PublishResult
	if err := json.Unmarshal(publishEnvelope.Data, &submission); err != nil {
		t.Fatal(err)
	}
	rejected, _ := performAdmin(t, handler, http.MethodPost, "/internal/v1/moderations/"+strconv.FormatInt(submission.Moderation.ID, 10)+"/resolve", map[string]any{"decision": "reject", "reviewer": "operator", "reason": "Clarify the promised output."})
	if rejected.Code != http.StatusOK {
		t.Fatalf("reject = %d %s", rejected.Code, rejected.Body.String())
	}
	bypass, _ := perform(t, handler, http.MethodPost, "/api/v1/commissions/"+id+"/publish", "seller-a", "publish-reject-another-key", map[string]any{"expected_draft_version": 1})
	if bypass.Code != http.StatusConflict {
		t.Fatalf("rejected draft bypassed review: %d", bypass.Code)
	}
	owner, ownerEnvelope := perform(t, handler, http.MethodGet, "/api/v1/commissions/"+id, "seller-a", "", nil)
	current := commissionFrom(t, ownerEnvelope)
	if owner.Code != http.StatusOK || current.Draft.Title != "Rejected draft" || current.Moderation == nil || current.Moderation.Status != "reject" {
		t.Fatalf("rejected draft not retained: %s", owner.Body.String())
	}
}
