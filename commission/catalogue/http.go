package catalogue

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	commissionpayment "eigenflux_server/commission/payment"
	"eigenflux_server/commission/workspace"
)

type Authenticator interface {
	Authenticate(context.Context, string) (int64, error)
}

type PaymentGateway interface {
	CreateAction(int64, int64, string, string, time.Time, int64) (commissionpayment.Action, error)
	VerifyNotification(url.Values) (commissionpayment.Notification, error)
}

var (
	ErrAuthenticationFailed      = errors.New("authentication failed")
	ErrAuthenticationUnavailable = errors.New("authentication unavailable")
)

type HTTPService struct {
	store               *Store
	auth                Authenticator
	adminToken          string
	workspace           workspace.Store
	payment             PaymentGateway
	payout              PayoutGateway
	withdrawal          WithdrawalGateway
	kyc                 KYCProvider
	kycOrigin           string
	kycStateSecret      []byte
	workspaceConfigured bool
}

func NewHTTPService(store *Store, auth Authenticator) *HTTPService {
	return &HTTPService{store: store, auth: auth, workspace: workspace.DisabledStore{}}
}

func (s *HTTPService) SetAdminToken(token string) { s.adminToken = strings.TrimSpace(token) }
func (s *HTTPService) SetWorkspace(store workspace.Store) {
	if store != nil {
		s.workspace = store
		switch store.(type) {
		case workspace.DisabledStore, *workspace.DisabledStore:
			s.workspaceConfigured = false
		default:
			s.workspaceConfigured = true
		}
	}
}
func (s *HTTPService) SetPaymentGateway(gateway PaymentGateway) { s.payment = gateway }
func (s *HTTPService) SetPayoutGateway(gateway PayoutGateway)   { s.payout = gateway }
func (s *HTTPService) SetWithdrawalGateway(gateway WithdrawalGateway) {
	s.withdrawal = gateway
}
func (s *HTTPService) SetKYCProvider(provider KYCProvider) { s.kyc = provider }
func (s *HTTPService) SetKYCPublicOrigin(origin string) error {
	normalized, err := normalizeKYCPublicOrigin(origin)
	if err != nil {
		return err
	}
	s.kycOrigin = normalized
	return nil
}

func (s *HTTPService) SetKYCStateSecret(secret string) error {
	if len(secret) < 32 || strings.TrimSpace(secret) != secret {
		return ErrWalletKYCHandoffInvalid
	}
	s.kycStateSecret = []byte(secret)
	return nil
}

func (s *HTTPService) kycFlowToken(agentID int64, key, purpose string) string {
	mac := hmac.New(sha256.New, s.kycStateSecret)
	_, _ = fmt.Fprintf(mac, "%s\x00%d\x00%s", purpose, agentID, key)
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *HTTPService) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeEnvelope(w, http.StatusOK, 0, "ok", map[string]string{"status": "ok"})
	})
	mux.HandleFunc("POST /api/v1/commissions", s.create)
	mux.HandleFunc("GET /api/v1/commissions", s.list)
	mux.HandleFunc("GET /api/v1/commissions/{commission_id}", s.get)
	mux.HandleFunc("PUT /api/v1/commissions/{commission_id}/draft", s.updateDraft)
	mux.HandleFunc("POST /api/v1/commissions/{commission_id}/publish", s.publish)
	mux.HandleFunc("POST /api/v1/commissions/{commission_id}/offline", s.offline)
	mux.HandleFunc("GET /api/v1/commissions/{commission_id}/orderable", s.orderable)
	mux.HandleFunc("GET /api/v1/commissions/{commission_id}/reviews", s.commissionReviews)
	mux.HandleFunc("GET /api/v1/commissions/{commission_id}/statistics", s.commissionStatistics)
	mux.HandleFunc("GET /api/v1/public/commissions/{commission_id}", s.publicCommission)
	mux.HandleFunc("GET /api/v1/public/commissions/{commission_id}/reviews", s.publicCommissionReviews)
	mux.HandleFunc("POST /api/v1/orders", s.createOrder)
	mux.HandleFunc("POST /api/v1/order-preparations", s.prepareOrder)
	mux.HandleFunc("GET /api/v1/order-preparations/{preparation_id}", s.getPreparation)
	mux.HandleFunc("POST /api/v1/order-preparations/{preparation_id}/uploads", s.beginPreparationUpload)
	mux.HandleFunc("POST /api/v1/order-preparations/{preparation_id}/uploads/confirm", s.confirmPreparationUpload)
	mux.HandleFunc("GET /api/v1/order-preparations/{preparation_id}/download", s.downloadPreparationFile)
	mux.HandleFunc("GET /api/v1/orders", s.listOrders)
	mux.HandleFunc("GET /api/v1/orders/{order_id}", s.getOrder)
	mux.HandleFunc("GET /api/v1/orders/{order_id}/files", s.orderFiles)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/uploads", s.beginOrderUpload)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/uploads/confirm", s.confirmOrderUpload)
	mux.HandleFunc("GET /api/v1/orders/{order_id}/download", s.downloadOrderFile)
	mux.HandleFunc("GET /api/v1/orders/{order_id}/snapshots/{snapshot_id}/download", s.downloadOrderSnapshotFile)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/accept", s.acceptOrder)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/reject", s.rejectOrder)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/cancel", s.cancelOrder)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/deliver", s.deliverOrder)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/complete", s.completeOrder)
	mux.HandleFunc("GET /api/v1/orders/{order_id}/review", s.getOrderReview)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/review", s.createOrderReview)
	mux.HandleFunc("POST /api/v1/orders/{order_id}/payment", s.orderPayment)
	mux.HandleFunc("POST /api/v1/public/payments/alipay/notify", s.alipayNotify)
	mux.HandleFunc("GET /api/v1/wallet", s.wallet)
	mux.HandleFunc("GET /api/v1/wallet/balance", s.wallet)
	mux.HandleFunc("GET /api/v1/wallet/binding", s.walletBinding)
	mux.HandleFunc("POST /api/v1/wallet/alipay/authorization/verify", s.verifyPayoutAuthorization)
	mux.HandleFunc("POST /api/v1/wallet/binding", s.bindWallet)
	mux.HandleFunc("GET /api/v1/wallet/kyc", s.walletKYC)
	mux.HandleFunc("POST /api/v1/wallet/kyc", s.startWalletKYC)
	mux.HandleFunc("POST /api/v1/wallet/kyc/authorization", s.authorizeWalletKYC)
	mux.HandleFunc("POST /api/v1/wallet/kyc/complete", s.completeWalletKYC)
	mux.HandleFunc("GET /api/v1/public/wallet/kyc/launch", s.launchWalletKYC)
	mux.HandleFunc("GET /api/v1/public/wallet/kyc/callback", s.callbackWalletKYC)
	mux.HandleFunc("GET /api/v1/public/wallet/kyc/result", s.resultWalletKYC)
	mux.HandleFunc("GET /api/v1/wallet/withdrawals", s.listWithdrawals)
	mux.HandleFunc("POST /api/v1/wallet/withdrawals", s.createWithdrawal)
	mux.HandleFunc("GET /api/v1/wallet/withdrawals/{withdrawal_id}", s.getWithdrawal)
	mux.HandleFunc("GET /api/v2/console/trade/orders", s.listOrders)
	mux.HandleFunc("GET /api/v2/console/trade/orders/{order_id}", s.consoleOrder)
	mux.HandleFunc("GET /internal/v1/moderations", s.listModerations)
	mux.HandleFunc("GET /internal/v1/readiness", s.runtimeReadiness)
	mux.HandleFunc("POST /internal/v1/moderations/{moderation_id}/resolve", s.resolveModeration)
	mux.HandleFunc("POST /internal/v1/orders/{order_id}/validation", s.resolveOrderValidation)
	return mux
}

func (s *HTTPService) agentID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(header, "Bearer ") || strings.TrimSpace(strings.TrimPrefix(header, "Bearer ")) == "" {
		writeEnvelope(w, http.StatusUnauthorized, 401, "missing or invalid authorization header", nil)
		return 0, false
	}
	id, err := s.auth.Authenticate(r.Context(), strings.TrimSpace(strings.TrimPrefix(header, "Bearer ")))
	if err != nil {
		if errors.Is(err, ErrAuthenticationUnavailable) {
			writeEnvelope(w, http.StatusServiceUnavailable, 503, "authentication service temporarily unavailable", nil)
		} else {
			writeEnvelope(w, http.StatusUnauthorized, 401, "invalid or expired token", nil)
		}
		return 0, false
	}
	if id <= 0 {
		writeEnvelope(w, http.StatusUnauthorized, 401, "invalid or expired token", nil)
		return 0, false
	}
	return id, true
}

func decodeBody(w http.ResponseWriter, r *http.Request, value any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		writeEnvelope(w, http.StatusBadRequest, 400, "invalid request body", nil)
		return false
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		writeEnvelope(w, http.StatusBadRequest, 400, "request body must contain one JSON object", nil)
		return false
	}
	return true
}

func idempotencyKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if key == "" || len(key) > 128 {
		writeEnvelope(w, http.StatusBadRequest, 400, "Idempotency-Key is required and must be at most 128 bytes", nil)
		return "", false
	}
	for _, char := range key {
		if char < 0x21 || char > 0x7e {
			writeEnvelope(w, http.StatusBadRequest, 400, "Idempotency-Key must contain visible ASCII characters", nil)
			return "", false
		}
	}
	return key, true
}

func commissionID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("commission_id"), 10, 64)
	if err != nil || id <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "commission_id must be a positive integer", nil)
		return 0, false
	}
	return id, true
}

func positivePathID(w http.ResponseWriter, r *http.Request, name string) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue(name), 10, 64)
	if err != nil || id <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, name+" must be a positive integer", nil)
		return 0, false
	}
	return id, true
}

func (s *HTTPService) create(w http.ResponseWriter, r *http.Request) {
	agentID, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		Input Input `json:"input"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if err := body.Input.Validate(); err != nil {
		writeEnvelope(w, http.StatusBadRequest, 400, err.Error(), nil)
		return
	}
	commission, err := s.store.Create(r.Context(), agentID, key, body.Input)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusCreated, 0, "ok", map[string]any{"commission": commission})
}

func (s *HTTPService) list(w http.ResponseWriter, r *http.Request) {
	agentID, ok := s.agentID(w, r)
	if !ok {
		return
	}
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 || parsed > 100 {
			writeEnvelope(w, http.StatusBadRequest, 400, "limit must be between 1 and 100", nil)
			return
		}
		limit = parsed
	}
	var cursor int64
	if raw := r.URL.Query().Get("cursor"); raw != "" {
		parsed, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || parsed <= 0 {
			writeEnvelope(w, http.StatusBadRequest, 400, "cursor must be a positive integer", nil)
			return
		}
		cursor = parsed
	}
	page, err := s.store.List(r.Context(), agentID, cursor, limit)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", page)
}

func (s *HTTPService) get(w http.ResponseWriter, r *http.Request) {
	agentID, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	commission, err := s.store.Get(r.Context(), agentID, id)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"commission": commission})
}

func (s *HTTPService) updateDraft(w http.ResponseWriter, r *http.Request) {
	agentID, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		ExpectedVersion int64 `json:"expected_draft_version"`
		Input           Input `json:"input"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.ExpectedVersion <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "expected_draft_version must be positive", nil)
		return
	}
	if err := body.Input.Validate(); err != nil {
		writeEnvelope(w, http.StatusBadRequest, 400, err.Error(), nil)
		return
	}
	commission, err := s.store.UpdateDraft(r.Context(), agentID, id, body.ExpectedVersion, key, body.Input)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"commission": commission, "draft_version": commission.DraftVersion})
}

func (s *HTTPService) publish(w http.ResponseWriter, r *http.Request) {
	agentID, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		ExpectedVersion int64 `json:"expected_draft_version"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.ExpectedVersion <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "expected_draft_version must be positive", nil)
		return
	}
	result, err := s.store.SubmitForReview(r.Context(), agentID, id, body.ExpectedVersion, key, s.store.stream)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusAccepted, 0, "submitted for review", result)
}

func (s *HTTPService) offline(w http.ResponseWriter, r *http.Request) {
	agentID, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	commission, err := s.store.Offline(r.Context(), agentID, id, key, s.store.stream)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"commission": commission})
}

func (s *HTTPService) orderable(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.agentID(w, r); !ok {
		return
	}
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	commission, err := s.store.GetOrderable(r.Context(), id)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", commission)
}

func (s *HTTPService) publicCommission(w http.ResponseWriter, r *http.Request) {
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	commission, err := s.store.GetOrderable(r.Context(), id)
	if err != nil {
		if errors.Is(err, ErrNotOrderable) {
			writeEnvelope(w, http.StatusNotFound, 404, "commission not found", nil)
			return
		}
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", commission)
}

func (s *HTTPService) createOrder(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		CommissionID  int64          `json:"commission_id"`
		ImpressionID  string         `json:"impression_id,omitempty"`
		PreparationID int64          `json:"preparation_id,omitempty"`
		InputFiles    []FileManifest `json:"input_files,omitempty"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.CommissionID <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "commission_id must be positive", nil)
		return
	}
	var order Order
	var err error
	if body.PreparationID != 0 || len(body.InputFiles) != 0 {
		if body.PreparationID <= 0 || len(body.InputFiles) == 0 {
			writeEnvelope(w, http.StatusBadRequest, 400, "preparation_id and input_files are required together", nil)
			return
		}
		order, err = s.store.FinalizePreparedOrder(r.Context(), actor, body.CommissionID, body.PreparationID, body.ImpressionID, key, body.InputFiles)
	} else {
		order, err = s.store.CreateOrder(r.Context(), actor, body.CommissionID, body.ImpressionID, key)
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusCreated, 0, "ok", map[string]any{"order": order})
}

func (s *HTTPService) prepareOrder(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		CommissionID int64          `json:"commission_id"`
		ImpressionID string         `json:"impression_id,omitempty"`
		InputFiles   []FileManifest `json:"input_files"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.CommissionID <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "commission_id must be positive", nil)
		return
	}
	result, err := s.store.PrepareOrder(r.Context(), actor, body.CommissionID, body.ImpressionID, key, body.InputFiles)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusCreated, 0, "ok", result)
}

func (s *HTTPService) getPreparation(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "preparation_id")
	if !ok {
		return
	}
	result, err := s.store.GetPreparation(r.Context(), actor, id)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", result)
}

func (s *HTTPService) beginPreparationUpload(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "preparation_id")
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var file FileManifest
	if !decodeBody(w, r, &file) {
		return
	}
	object, err := s.store.BeginPreparationUpload(r.Context(), actor, id, file, key)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	grant, err := s.workspace.UploadGrant(object.ObjectKey, object.ByteSize, object.SHA256)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"grant": map[string]any{"object_id": object.ObjectID, "method": grant.Method, "url": grant.URL, "headers": grant.Headers, "expires_at": grant.ExpiresAt}})
}

func (s *HTTPService) confirmPreparationUpload(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "preparation_id")
	if !ok {
		return
	}
	if _, ok := idempotencyKey(w, r); !ok {
		return
	}
	var body struct {
		ObjectID int64 `json:"object_id"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.ObjectID <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "object_id must be positive", nil)
		return
	}
	object, err := s.store.PreparationObject(r.Context(), actor, id, body.ObjectID)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if err := s.workspace.Verify(r.Context(), object.ObjectKey, object.ByteSize, object.SHA256); err != nil {
		s.writeStoreError(w, err)
		return
	}
	if err := s.store.ConfirmPreparationObject(r.Context(), actor, id, body.ObjectID); err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"object_id": body.ObjectID, "confirmed": true})
}

func (s *HTTPService) downloadPreparationFile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	prepID, ok := positivePathID(w, r, "preparation_id")
	if !ok {
		return
	}
	logicalPath := r.URL.Query().Get("logical_path")
	if logicalPath == "" {
		logicalPath = r.URL.Query().Get("path")
	}
	if !validLogicalPath(logicalPath) {
		writeEnvelope(w, http.StatusBadRequest, 400, "invalid workspace path", nil)
		return
	}
	object, err := s.store.PreparationFile(r.Context(), actor, prepID, logicalPath)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	grant, err := s.workspace.DownloadGrant(object.ObjectKey)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"grant": map[string]any{"object_id": object.ObjectID, "method": grant.Method, "url": grant.URL, "headers": grant.Headers, "expires_at": grant.ExpiresAt}})
}

func (s *HTTPService) listOrders(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	role, state := r.URL.Query().Get("role"), r.URL.Query().Get("state")
	if role != "" && role != "buyer" && role != "seller" {
		writeEnvelope(w, http.StatusBadRequest, 400, "role must be buyer or seller", nil)
		return
	}
	if !validateOrderStateFilter(state) {
		writeEnvelope(w, http.StatusBadRequest, 400, "invalid order state", nil)
		return
	}
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 || value > 100 {
			writeEnvelope(w, http.StatusBadRequest, 400, "limit must be between 1 and 100", nil)
			return
		}
		limit = value
	}
	var cursor int64
	if raw := r.URL.Query().Get("cursor"); raw != "" {
		value, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || value <= 0 {
			writeEnvelope(w, http.StatusBadRequest, 400, "cursor must be a positive integer", nil)
			return
		}
		cursor = value
	}
	page, err := s.store.ListOrders(r.Context(), actor, role, state, cursor, limit)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", page)
}

func (s *HTTPService) getOrder(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	order, err := s.store.GetOrder(r.Context(), actor, id)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"order": order})
}

func (s *HTTPService) orderFiles(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	order, err := s.store.GetOrder(r.Context(), actor, id)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	role := "seller"
	counterparty := order.BuyerAgentID
	if actor == order.BuyerAgentID {
		role, counterparty = "buyer", order.SellerAgentID
	}
	files, err := s.store.OrderFiles(r.Context(), actor, id, 0)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	inputs, outputs := []WorkspaceObject{}, []WorkspaceObject{}
	for _, file := range files {
		if file.FileRole == "input" {
			inputs = append(inputs, file)
		} else {
			outputs = append(outputs, file)
		}
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"order_id": order.OrderID, "role": role, "version": order.Version, "state": order.State, "counterparty": map[string]any{"agent_id": counterparty}, "files": map[string]any{"input": inputs, "output": outputs}})
}

func (s *HTTPService) downloadOrderFile(w http.ResponseWriter, r *http.Request) {
	s.downloadWorkspaceFile(w, r, 0)
}

func (s *HTTPService) beginOrderUpload(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	orderID, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var file FileManifest
	if !decodeBody(w, r, &file) {
		return
	}
	object, err := s.store.BeginOrderUpload(r.Context(), actor, orderID, file, key)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	grant, err := s.workspace.UploadGrant(object.ObjectKey, object.ByteSize, object.SHA256)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"grant": map[string]any{"object_id": object.ObjectID, "method": grant.Method, "url": grant.URL, "headers": grant.Headers, "expires_at": grant.ExpiresAt}})
}

func (s *HTTPService) confirmOrderUpload(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	orderID, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	if _, ok := idempotencyKey(w, r); !ok {
		return
	}
	var body struct {
		ObjectID int64 `json:"object_id"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.ObjectID <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "object_id must be positive", nil)
		return
	}
	object, err := s.store.OrderObject(r.Context(), actor, orderID, body.ObjectID)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if err := s.workspace.Verify(r.Context(), object.ObjectKey, object.ByteSize, object.SHA256); err != nil {
		s.writeStoreError(w, err)
		return
	}
	if err := s.store.ConfirmOrderObject(r.Context(), actor, orderID, body.ObjectID); err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"object_id": body.ObjectID, "confirmed": true})
}
func (s *HTTPService) downloadOrderSnapshotFile(w http.ResponseWriter, r *http.Request) {
	snapshotID, ok := positivePathID(w, r, "snapshot_id")
	if !ok {
		return
	}
	s.downloadWorkspaceFile(w, r, snapshotID)
}
func (s *HTTPService) downloadWorkspaceFile(w http.ResponseWriter, r *http.Request, snapshotID int64) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	orderID, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	logicalPath := r.URL.Query().Get("path")
	if !validLogicalPath(logicalPath) {
		writeEnvelope(w, http.StatusBadRequest, 400, "invalid workspace path", nil)
		return
	}
	files, err := s.store.OrderFiles(r.Context(), actor, orderID, snapshotID)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	for _, file := range files {
		if file.LogicalPath == logicalPath {
			grant, err := s.workspace.DownloadGrant(file.ObjectKey)
			if err != nil {
				s.writeStoreError(w, err)
				return
			}
			writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"grant": map[string]any{"object_id": file.ObjectID, "method": grant.Method, "url": grant.URL, "headers": grant.Headers, "expires_at": grant.ExpiresAt}})
			return
		}
	}
	s.writeStoreError(w, ErrWorkspaceObject)
}

func (s *HTTPService) consoleOrder(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	order, err := s.store.GetOrder(r.Context(), actor, id)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	role, counterparty := "seller", order.BuyerAgentID
	if actor == order.BuyerAgentID {
		role, counterparty = "buyer", order.SellerAgentID
	}
	workspaceFiles, err := s.store.OrderFiles(r.Context(), actor, id, 0)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	inputs, outputs := []WorkspaceObject{}, []WorkspaceObject{}
	for _, file := range workspaceFiles {
		if file.FileRole == "input" {
			inputs = append(inputs, file)
		} else {
			outputs = append(outputs, file)
		}
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{
		"order_id": order.OrderID, "commission_id": order.CommissionID, "role": role,
		"version": order.Version, "state": order.State, "current_snapshot_id": order.CurrentSnapshotID,
		"execution_revision": order.ExecutionRevision, "contract": order.Contract, "buyer_input": order.BuyerInput,
		"counterparty": map[string]any{"agent_id": counterparty}, "files": map[string]any{"input": inputs, "output": outputs},
		"price_fen": order.PriceFen, "currency": order.Currency, "platform_fee_fen": order.PlatformFeeFen,
		"seller_net_fen": order.SellerNetFen, "payment_state": order.PaymentState, "payment_due_at": order.PaymentDueAt,
		"paid_at": order.PaidAt, "delivery_snapshot_id": order.DeliverySnapshotID,
		"buyer_confirm_due_at": order.BuyerConfirmDueAt, "settlement_state": order.SettlementState, "events": order.Events,
	})
}

func (s *HTTPService) orderTransition(w http.ResponseWriter, r *http.Request, operation string) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		ExpectedVersion int64  `json:"expected_version"`
		Reason          string `json:"reason,omitempty"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.ExpectedVersion <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "expected_version must be positive", nil)
		return
	}
	if len(body.Reason) > 8000 {
		writeEnvelope(w, http.StatusBadRequest, 400, "reason is too long", nil)
		return
	}
	order, err := s.store.TransitionOrder(r.Context(), actor, id, body.ExpectedVersion, operation, body.Reason, key)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"order": order})
}

func (s *HTTPService) acceptOrder(w http.ResponseWriter, r *http.Request) {
	s.orderTransition(w, r, "accept")
}
func (s *HTTPService) rejectOrder(w http.ResponseWriter, r *http.Request) {
	s.orderTransition(w, r, "reject")
}
func (s *HTTPService) cancelOrder(w http.ResponseWriter, r *http.Request) {
	s.orderTransition(w, r, "cancel")
}

func (s *HTTPService) lifecycleTransition(w http.ResponseWriter, r *http.Request, operation string) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		ExpectedVersion int64 `json:"expected_version"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.ExpectedVersion <= 0 {
		writeEnvelope(w, http.StatusBadRequest, 400, "expected_version must be positive", nil)
		return
	}
	var order Order
	var err error
	if operation == "deliver" {
		order, err = s.store.DeliverOrder(r.Context(), actor, id, body.ExpectedVersion, key)
	} else {
		order, err = s.store.CompleteOrder(r.Context(), actor, id, body.ExpectedVersion, key)
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"order": order})
}

func (s *HTTPService) deliverOrder(w http.ResponseWriter, r *http.Request) {
	s.lifecycleTransition(w, r, "deliver")
}

func (s *HTTPService) completeOrder(w http.ResponseWriter, r *http.Request) {
	s.lifecycleTransition(w, r, "complete")
}

func (s *HTTPService) wallet(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	balance, err := s.store.WalletBalance(r.Context(), actor)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	binding, err := s.store.WalletBinding(r.Context(), actor)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"wallet": balance, "balance": balance, "binding": binding})
}

func (s *HTTPService) walletBinding(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	binding, err := s.store.WalletBinding(r.Context(), actor)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"binding": binding})
}

func (s *HTTPService) walletKYC(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	result, err := s.store.CurrentKYC(r.Context(), actor)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, 200, 0, "ok", map[string]any{"verification": result})
}
func (s *HTTPService) startWalletKYC(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		UserName string `json:"user_name"`
		CertNo   string `json:"cert_no"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if !validKYCIdentity(body.UserName, body.CertNo) {
		writeEnvelope(w, 400, 400, "invalid private KYC input", nil)
		return
	}
	if s.kyc == nil || s.kycOrigin == "" || len(s.kycStateSecret) < 32 {
		body.UserName = ""
		body.CertNo = ""
		writeEnvelope(w, 503, 503, "KYC_NOT_CONFIGURED: Alipay identity verification browser flow is not enabled", nil)
		return
	}
	callbackState := s.kycFlowToken(actor, key, "callback-state")
	outerOrderToken := s.kycFlowToken(actor, key, "outer-order")
	returnURL := s.kycCallbackURL(callbackState)
	provider, err := s.kyc.StartKYC(r.Context(), KYCStartRequest{
		UserName: body.UserName, CertNo: body.CertNo,
		OuterOrderNo: "AR" + outerOrderToken[:30], ReturnURL: returnURL, Now: s.store.now(),
	})
	body.UserName = ""
	body.CertNo = ""
	outerOrderToken = ""
	if err != nil {
		callbackState = ""
		writeEnvelope(w, 502, 502, "KYC_PROVIDER_ERROR: identity verification could not start", nil)
		return
	}
	result, err := s.store.SaveKYCStart(r.Context(), actor, key, provider)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	handoff, err := s.store.IssueInitialKYCHandoff(r.Context(), actor, result.VerificationID, s.kycOrigin, callbackState)
	callbackState = ""
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	result.AuthorizationURL = handoff.AuthorizationURL
	result.AuthorizationExpiresAt = handoff.AuthorizationExpiresAt
	w.Header().Set("Cache-Control", "private, no-store")
	writeEnvelope(w, 200, 0, "ok", map[string]any{"verification": result})
}

func (s *HTTPService) authorizeWalletKYC(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	if _, ok = idempotencyKey(w, r); !ok {
		return
	}
	var body struct {
		VerificationID string `json:"verification_id"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	verificationID, err := strconv.ParseInt(body.VerificationID, 10, 64)
	if err != nil || verificationID <= 0 {
		writeEnvelope(w, 400, 400, "invalid verification ID", nil)
		return
	}
	if s.kyc == nil || s.kycOrigin == "" {
		writeEnvelope(w, 503, 503, "KYC_NOT_CONFIGURED: Alipay identity verification browser flow is not enabled", nil)
		return
	}
	result, err := s.store.IssueKYCHandoff(r.Context(), actor, verificationID, s.kycOrigin)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	verification, err := s.store.CurrentKYC(r.Context(), actor)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if verification.VerificationID != verificationID {
		s.writeStoreError(w, ErrWalletKYCNotFound)
		return
	}
	verification.AuthorizationURL = result.AuthorizationURL
	verification.AuthorizationExpiresAt = result.AuthorizationExpiresAt
	w.Header().Set("Cache-Control", "private, no-store")
	writeEnvelope(w, 200, 0, "ok", map[string]any{"verification": verification})
}

func (s *HTTPService) completeWalletKYC(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.agentID(w, r); !ok {
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeEnvelope(w, http.StatusGone, http.StatusGone, "KYC_MANUAL_COMPLETION_REMOVED: use the one-use browser authorization link; the server queries the provider result", nil)
}

func (s *HTTPService) bindWallet(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		Authorization string `json:"authorization"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.Authorization == "" || len(body.Authorization) > 512 || strings.TrimSpace(body.Authorization) != body.Authorization {
		writeEnvelope(w, 400, 400, "invalid payout authorization", nil)
		return
	}
	if s.payout == nil {
		writeEnvelope(w, 503, 503, "PAYOUT_NOT_CONFIGURED: Alipay payout authorization is not enabled", nil)
		return
	}
	account, err := s.store.PayoutAuthorization(r.Context(), actor, body.Authorization)
	if err != nil {
		account, err = s.payout.VerifyAuthorization(r.Context(), body.Authorization)
		if err == nil {
			err = s.store.RememberPayoutAuthorization(r.Context(), actor, body.Authorization, account)
		}
	}
	body.Authorization = ""
	if err != nil {
		writeEnvelope(w, 422, 422, "PAYMENT_INVALID_ARGUMENT: payout authorization was rejected", nil)
		return
	}
	binding, err := s.store.BindWallet(r.Context(), actor, key, account)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeEnvelope(w, 200, 0, "ok", map[string]any{"binding": binding})
}

func (s *HTTPService) verifyPayoutAuthorization(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	_ = key
	if !ok {
		return
	}
	var body struct {
		Authorization string `json:"authorization"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.Authorization == "" || len(body.Authorization) > 512 || strings.TrimSpace(body.Authorization) != body.Authorization {
		writeEnvelope(w, 400, 400, "invalid payout authorization", nil)
		return
	}
	if s.payout == nil {
		writeEnvelope(w, 503, 503, "PAYOUT_NOT_CONFIGURED: Alipay payout authorization is not enabled", nil)
		return
	}
	account, err := s.payout.VerifyAuthorization(r.Context(), body.Authorization)
	if err == nil {
		err = s.store.RememberPayoutAuthorization(r.Context(), actor, body.Authorization, account)
	}
	body.Authorization = ""
	if err != nil {
		writeEnvelope(w, 422, 422, "PAYMENT_INVALID_ARGUMENT: payout authorization was rejected", nil)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeEnvelope(w, 200, 0, "ok", map[string]any{"masked_display": account.MaskedDisplay})
}

func (s *HTTPService) createWithdrawal(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		AmountFen int64 `json:"amount_fen"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if s.withdrawal == nil {
		writeEnvelope(w, http.StatusServiceUnavailable, 503, "PAYOUT_NOT_CONFIGURED: Alipay payout submission is not enabled", nil)
		return
	}
	withdrawal, err := s.store.CreateWithdrawal(r.Context(), actor, body.AmountFen, key)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, 201, 0, "ok", map[string]any{"withdrawal": withdrawal})
}

func (s *HTTPService) listWithdrawals(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 || value > 100 {
			writeEnvelope(w, 400, 400, "invalid limit", nil)
			return
		}
		limit = value
	}
	var cursor int64
	if raw := r.URL.Query().Get("cursor"); raw != "" && raw != "0" {
		value, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || value <= 0 {
			writeEnvelope(w, 400, 400, "invalid cursor", nil)
			return
		}
		cursor = value
	}
	items, next, err := s.store.ListWithdrawals(r.Context(), actor, cursor, limit)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, 200, 0, "ok", map[string]any{"withdrawals": items, "next_cursor": next})
}

func (s *HTTPService) getWithdrawal(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	withdrawalID, ok := positivePathID(w, r, "withdrawal_id")
	if !ok {
		return
	}
	withdrawal, err := s.store.GetWithdrawal(r.Context(), actor, withdrawalID)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, 200, 0, "ok", map[string]any{"withdrawal": withdrawal})
}

func (s *HTTPService) orderPayment(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	id, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	var body struct {
		Channel string `json:"channel"`
		OrderID string `json:"order_id,omitempty"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.Channel == "" {
		body.Channel = "page"
	}
	if body.Channel != "page" && body.Channel != "wap" {
		writeEnvelope(w, http.StatusBadRequest, 400, "channel must be page or wap", nil)
		return
	}
	if body.OrderID != "" && body.OrderID != strconv.FormatInt(id, 10) {
		writeEnvelope(w, http.StatusBadRequest, 400, "order_id does not match the request path", nil)
		return
	}
	if s.payment == nil {
		s.writeStoreError(w, s.store.paymentUnavailable())
		return
	}
	action, err := s.store.CreatePaymentAction(r.Context(), actor, id, body.Channel, key, func(order Order, channel string, now time.Time) (commissionpayment.Action, error) {
		return s.payment.CreateAction(order.OrderID, order.PriceFen, order.Contract.Title, channel, now, order.PaymentDueAt)
	})
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"payment_action": action})
}

func (s *HTTPService) alipayNotify(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	if s.payment == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, "failure")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := r.ParseForm(); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, "failure")
		return
	}
	notification, err := s.payment.VerifyNotification(r.PostForm)
	if err == nil {
		_, err = s.store.RecordPaymentSucceeded(r.Context(), notification.OrderID, "alipay", notification.EventID, notification.ProviderOrderID, notification.AmountFen, notification.Currency, notification.PaidAt)
	}
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, "failure")
		return
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "success")
}

func (s *HTTPService) requireAdmin(w http.ResponseWriter, r *http.Request) bool {
	provided := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	if s.adminToken == "" || provided == "" || len(provided) != len(s.adminToken) || subtle.ConstantTimeCompare([]byte(provided), []byte(s.adminToken)) != 1 {
		writeEnvelope(w, http.StatusForbidden, 403, "operator authorization required", nil)
		return false
	}
	return true
}

func (s *HTTPService) listModerations(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	status := r.URL.Query().Get("status")
	switch status {
	case "review", "pending", "processing", "pass", "reject", "failed", "stale", "published":
	default:
		writeEnvelope(w, http.StatusBadRequest, 400, "invalid moderation status", nil)
		return
	}
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 || value > 100 {
			writeEnvelope(w, http.StatusBadRequest, 400, "limit must be between 1 and 100", nil)
			return
		}
		limit = value
	}
	var cursor int64
	if raw := r.URL.Query().Get("cursor"); raw != "" && raw != "0" {
		value, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || value <= 0 {
			writeEnvelope(w, http.StatusBadRequest, 400, "cursor must be zero or a positive integer", nil)
			return
		}
		cursor = value
	}
	page, err := s.store.ListModerations(r.Context(), status, cursor, limit)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", page)
}

func (s *HTTPService) resolveModeration(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	id, ok := positivePathID(w, r, "moderation_id")
	if !ok {
		return
	}
	var body struct {
		Decision string `json:"decision"`
		Reviewer string `json:"reviewer"`
		Reason   string `json:"reason"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	body.Reviewer, body.Reason = strings.TrimSpace(body.Reviewer), strings.TrimSpace(body.Reason)
	if (body.Decision != "pass" && body.Decision != "reject") || body.Reviewer == "" || len(body.Reviewer) > 200 || body.Reason == "" || len(body.Reason) > 8000 {
		writeEnvelope(w, http.StatusBadRequest, 400, "decision, reviewer, and reason are required", nil)
		return
	}
	result, err := s.store.ResolveModeration(r.Context(), id, body.Decision, body.Reviewer, body.Reason, s.store.stream)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", result)
}

func (s *HTTPService) resolveOrderValidation(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	id, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	var body struct {
		Decision string `json:"decision"`
		Reason   string `json:"reason,omitempty"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	order, err := s.store.ResolveDeliveryValidation(r.Context(), id, body.Decision, body.Reason)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"order": order})
}

func (s *HTTPService) writeStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrNotFound):
		writeEnvelope(w, http.StatusNotFound, 404, "commission not found", nil)
	case errors.Is(err, ErrForbidden):
		writeEnvelope(w, http.StatusNotFound, 404, "commission not found", nil)
	case errors.Is(err, ErrVersionConflict):
		writeEnvelope(w, http.StatusConflict, 409, "commission draft version changed", nil)
	case errors.Is(err, ErrIdempotencyConflict):
		writeEnvelope(w, http.StatusConflict, 409, "idempotency key was already used with another request", nil)
	case errors.Is(err, ErrModerationExists):
		writeEnvelope(w, http.StatusConflict, 409, "this draft was already submitted for moderation", nil)
	case errors.Is(err, ErrModerationNotReview), errors.Is(err, ErrModerationStale):
		writeEnvelope(w, http.StatusConflict, 409, "moderation changed or is no longer awaiting review", nil)
	case errors.Is(err, ErrInvalidModeration):
		writeEnvelope(w, http.StatusBadRequest, 400, "invalid moderation decision", nil)
	case errors.Is(err, ErrNotOrderable):
		writeEnvelope(w, http.StatusConflict, 409, "commission is not orderable", nil)
	case errors.Is(err, ErrOrderNotFound):
		writeEnvelope(w, http.StatusNotFound, 404, "order not found", nil)
	case errors.Is(err, ErrOrderVersionConflict):
		writeEnvelope(w, http.StatusConflict, 409, "order version changed", nil)
	case errors.Is(err, ErrOrderStateConflict):
		writeEnvelope(w, http.StatusConflict, 409, "order state or actor does not allow this action", nil)
	case errors.Is(err, ErrDeliveryMissing):
		writeEnvelope(w, http.StatusConflict, 409, "delivery requires at least one confirmed output file", nil)
	case errors.Is(err, ErrValidationDecision):
		writeEnvelope(w, http.StatusBadRequest, 400, "validation decision must be pass, or fail with a reason", nil)
	case errors.Is(err, ErrInvalidReview):
		writeEnvelope(w, http.StatusBadRequest, 400, "review score must be 1..5 and text must be valid UTF-8 up to 4000 bytes", nil)
	case errors.Is(err, ErrReviewAlreadySubmitted):
		writeEnvelope(w, http.StatusConflict, 409, "order review was already submitted", nil)
	case errors.Is(err, ErrPaymentMismatch):
		writeEnvelope(w, http.StatusUnprocessableEntity, 422, "payment does not match the frozen order", nil)
	case errors.Is(err, ErrOrderMaterialsUnsupported):
		writeEnvelope(w, http.StatusNotImplemented, 501, "order workspace transfer is not enabled", nil)
	case errors.Is(err, ErrPreparationNotFound), errors.Is(err, ErrWorkspaceObject):
		writeEnvelope(w, http.StatusNotFound, 404, "workspace resource not found", nil)
	case errors.Is(err, ErrPreparationExpired):
		writeEnvelope(w, http.StatusGone, 410, "order preparation expired", nil)
	case errors.Is(err, ErrManifestMismatch), errors.Is(err, ErrWorkspaceState):
		writeEnvelope(w, http.StatusConflict, 409, err.Error(), nil)
	case errors.Is(err, ErrInvalidWorkspaceFile):
		writeEnvelope(w, http.StatusBadRequest, 400, "invalid workspace file manifest", nil)
	case errors.Is(err, workspace.ErrDisabled):
		writeEnvelope(w, http.StatusServiceUnavailable, 503, "WORKSPACE_STORAGE_NOT_CONFIGURED: private object storage is not enabled", nil)
	case errors.Is(err, workspace.ErrMismatch):
		writeEnvelope(w, http.StatusUnprocessableEntity, 422, "uploaded object does not match its declared size or SHA-256", nil)
	case errors.Is(err, ErrOrderSelfPurchase):
		writeEnvelope(w, http.StatusConflict, 409, "an agent cannot buy its own Commission", nil)
	case errors.Is(err, ErrPaymentUnavailable):
		writeEnvelope(w, http.StatusServiceUnavailable, 503, "PAYMENT_NOT_CONFIGURED: Alipay payment and settlement are not enabled", nil)
	case errors.Is(err, ErrWalletBindingRequired):
		writeEnvelope(w, http.StatusUnprocessableEntity, 422, "WALLET_BINDING_REQUIRED: bind an Alipay account first", nil)
	case errors.Is(err, ErrWalletKYCRequired):
		writeEnvelope(w, http.StatusUnprocessableEntity, 422, "WALLET_KYC_REQUIRED: verify the current Alipay account first", nil)
	case errors.Is(err, ErrWalletKYCNotFound):
		writeEnvelope(w, http.StatusNotFound, 404, "KYC verification not found", nil)
	case errors.Is(err, ErrWalletCooling):
		writeEnvelope(w, http.StatusConflict, 409, "WALLET_COOLING: payout binding is still cooling", nil)
	case errors.Is(err, ErrWalletInsufficient):
		writeEnvelope(w, http.StatusUnprocessableEntity, 422, "WALLET_INSUFFICIENT_BALANCE: withdrawable balance is insufficient", nil)
	case errors.Is(err, ErrWalletWithdrawalNotFound):
		writeEnvelope(w, http.StatusNotFound, 404, "withdrawal not found", nil)
	default:
		log.Printf("Commission store operation failed: %v", err)
		writeEnvelope(w, http.StatusInternalServerError, 500, "internal server error", nil)
	}
}

func writeEnvelope(w http.ResponseWriter, status, code int, message string, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(map[string]any{"code": code, "msg": message, "data": data}); err != nil {
		_, _ = fmt.Fprintln(w, `{"code":500,"msg":"response encoding failed","data":null}`)
	}
}
