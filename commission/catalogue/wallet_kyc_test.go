package catalogue

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

type fakeKYCProvider struct {
	startRequest   KYCStartRequest
	reference      string
	beginURL       string
	authorizeCalls int
	queryCalls     int
	result         KYCProviderResult
	err            error
}

func (p *fakeKYCProvider) StartKYC(_ context.Context, request KYCStartRequest) (KYCProviderResult, error) {
	p.startRequest = request
	return p.result, p.err
}

func (p *fakeKYCProvider) AuthorizationURL(_ context.Context, reference string, _ time.Time) (string, error) {
	p.reference = reference
	p.authorizeCalls++
	if p.beginURL != "" {
		return p.beginURL, p.err
	}
	return p.result.AuthorizationURL, p.err
}

func (p *fakeKYCProvider) QueryKYC(_ context.Context, reference string, _ time.Time) (KYCProviderResult, error) {
	p.reference = reference
	p.queryCalls++
	return p.result, p.err
}

func seedWalletBinding(t *testing.T, service *HTTPService, agentID int64, now time.Time) walletBindingRow {
	t.Helper()
	row := walletBindingRow{
		BindingID: 501, AgentID: agentID, Provider: "alipay", ProviderUserID: "2088000000000000",
		MaskedDisplay: "支付宝用户**00", State: "active", KYCStatus: "not_assessed",
		CoolingUntil: now.Add(walletBindingCooling).UnixMilli(), CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli(),
	}
	if err := service.store.db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func TestWalletKYCStartKeepsPrivateIdentityOutOfPersistenceAndResponse(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	binding := seedWalletBinding(t, service, 41, now)
	provider := &fakeKYCProvider{result: KYCProviderResult{
		ProviderVerificationID: "provider-verification-1", State: "pending",
		AuthorizationURL: "https://app.example.test/authorize", AuthorizationExpiresAt: now.Add(10 * time.Minute).UnixMilli(),
	}}
	service.SetKYCProvider(provider)
	if err := service.SetKYCPublicOrigin("https://app.alicerealm.com"); err != nil {
		t.Fatal(err)
	}
	if err := service.SetKYCStateSecret("0123456789abcdef0123456789abcdef"); err != nil {
		t.Fatal(err)
	}

	response, envelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc", "seller-a", "kyc-start-1", map[string]any{
		"user_name": "测试用户", "cert_no": "11010119900101001X",
	})
	if response.Code != http.StatusOK || envelope.Code != 0 {
		t.Fatalf("start KYC = %d %s", response.Code, response.Body.String())
	}
	if provider.startRequest.UserName != "测试用户" || provider.startRequest.CertNo != "11010119900101001X" {
		t.Fatalf("provider did not receive exact private input")
	}
	if len(provider.startRequest.OuterOrderNo) != 32 || !strings.HasPrefix(provider.startRequest.OuterOrderNo, "AR") {
		t.Fatalf("provider outer order = %q", provider.startRequest.OuterOrderNo)
	}
	if !strings.HasPrefix(provider.startRequest.ReturnURL, "https://app.alicerealm.com/api/v1/public/wallet/kyc/callback?state=") {
		t.Fatalf("provider return URL = %q", provider.startRequest.ReturnURL)
	}
	if strings.Contains(response.Body.String(), provider.startRequest.UserName) || strings.Contains(response.Body.String(), provider.startRequest.CertNo) {
		t.Fatalf("private identity leaked in response: %s", response.Body.String())
	}

	var row walletKYCRow
	if err := service.store.db.First(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.AgentID != 41 || row.BindingID != binding.BindingID || row.State != "pending" || row.ProviderVerificationID != "provider-verification-1" {
		t.Fatalf("persisted KYC = %#v", row)
	}
	var updated walletBindingRow
	if err := service.store.db.First(&updated, "binding_id=?", binding.BindingID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.KYCStatus != "pending" {
		t.Fatalf("binding KYC status = %q", updated.KYCStatus)
	}
}

func TestWalletKYCStartRetryUsesStableProviderRequestAndReceipt(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	seedWalletBinding(t, service, 41, now)
	provider := &fakeKYCProvider{result: KYCProviderResult{ProviderVerificationID: "provider-stable", State: "pending"}}
	service.SetKYCProvider(provider)
	if err := service.SetKYCPublicOrigin("https://app.alicerealm.com"); err != nil {
		t.Fatal(err)
	}
	if err := service.SetKYCStateSecret("0123456789abcdef0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"user_name": "测试用户", "cert_no": "11010119900101001X"}
	first, firstEnvelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc", "seller-a", "same-start-key", body)
	firstRequest := provider.startRequest
	second, secondEnvelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc", "seller-a", "same-start-key", body)
	if first.Code != http.StatusOK || second.Code != http.StatusOK || firstEnvelope.Code != 0 || secondEnvelope.Code != 0 {
		t.Fatalf("retry responses = %d/%d: %s / %s", first.Code, second.Code, first.Body.String(), second.Body.String())
	}
	if provider.startRequest.OuterOrderNo != firstRequest.OuterOrderNo || provider.startRequest.ReturnURL != firstRequest.ReturnURL {
		t.Fatalf("provider request changed across retry: %#v / %#v", firstRequest, provider.startRequest)
	}
	var attempts int64
	if err := service.store.db.Model(&walletKYCRow{}).Count(&attempts).Error; err != nil {
		t.Fatal(err)
	}
	if attempts != 1 {
		t.Fatalf("retry created %d KYC attempts", attempts)
	}
}

func TestWalletKYCReadExpiresAttemptAndBindingTogether(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	binding := seedWalletBinding(t, service, 41, now)
	if err := service.store.db.Model(&walletBindingRow{}).Where("binding_id=?", binding.BindingID).Update("kyc_status", "pending").Error; err != nil {
		t.Fatal(err)
	}
	row := walletKYCRow{
		VerificationID: 601, AgentID: 41, BindingID: binding.BindingID, Provider: "alipay",
		ProviderVerificationID: "provider-verification-expired", State: "pending",
		ExpiresAt: now.Add(-time.Second).UnixMilli(), CreatedAt: now.Add(-kycAttemptTTL).UnixMilli(), UpdatedAt: now.Add(-time.Second).UnixMilli(),
	}
	if err := service.store.db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}

	verification, err := service.store.CurrentKYC(context.Background(), 41)
	if err != nil {
		t.Fatal(err)
	}
	if verification.State != "expired" {
		t.Fatalf("verification state = %q", verification.State)
	}
	var updated walletBindingRow
	if err := service.store.db.First(&updated, "binding_id=?", binding.BindingID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.KYCStatus != "expired" {
		t.Fatalf("binding KYC status = %q", updated.KYCStatus)
	}
}

func TestWalletKYCRejectsUntrimmedIdentityAndFailsClosedWithoutProvider(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	seedWalletBinding(t, service, 41, now)

	bad, _ := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc", "seller-a", "kyc-bad-1", map[string]any{
		"user_name": " 测试用户", "cert_no": "11010119900101001X",
	})
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("untrimmed identity = %d %s", bad.Code, bad.Body.String())
	}
	missing, _ := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc", "seller-a", "kyc-missing-1", map[string]any{
		"user_name": "测试用户", "cert_no": "11010119900101001X",
	})
	if missing.Code != http.StatusServiceUnavailable {
		t.Fatalf("missing provider = %d %s", missing.Code, missing.Body.String())
	}
	var count int64
	if err := service.store.db.Model(&walletKYCRow{}).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("unconfigured provider persisted %d KYC attempts", count)
	}
}

func TestWalletKYCProviderResultVerifiesOnlyCurrentActiveBinding(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	binding := seedWalletBinding(t, service, 41, now)
	row := walletKYCRow{
		VerificationID: 701, AgentID: 41, BindingID: binding.BindingID, Provider: "alipay",
		ProviderVerificationID: "provider-verification-verified", State: "pending",
		ExpiresAt: now.Add(time.Hour).UnixMilli(), CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli(),
	}
	if err := service.store.db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	if err := service.store.db.Model(&walletBindingRow{}).Where("binding_id=?", binding.BindingID).Update("kyc_status", "pending").Error; err != nil {
		t.Fatal(err)
	}

	verification, err := service.store.ApplyKYCResult(context.Background(), 41, row.VerificationID, KYCProviderResult{
		ProviderVerificationID: row.ProviderVerificationID, State: "verified",
	})
	if err != nil {
		t.Fatal(err)
	}
	if verification.State != "verified" || verification.VerifiedAt != now.UnixMilli() {
		t.Fatalf("verified result = %#v", verification)
	}
	var updated walletBindingRow
	if err := service.store.db.First(&updated, "binding_id=?", binding.BindingID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.KYCStatus != "verified" {
		t.Fatalf("binding KYC status = %q", updated.KYCStatus)
	}

	// An exact provider replay is harmless, but a terminal result cannot be
	// rewritten to another state.
	if _, err := service.store.ApplyKYCResult(context.Background(), 41, row.VerificationID, KYCProviderResult{
		ProviderVerificationID: row.ProviderVerificationID, State: "verified",
	}); err != nil {
		t.Fatalf("exact replay: %v", err)
	}
	if _, err := service.store.ApplyKYCResult(context.Background(), 41, row.VerificationID, KYCProviderResult{
		ProviderVerificationID: row.ProviderVerificationID, State: "rejected",
	}); err != ErrOrderStateConflict {
		t.Fatalf("terminal rewrite error = %v", err)
	}
}

func TestWalletKYCExpiredAttemptCannotBecomeVerified(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	binding := seedWalletBinding(t, service, 41, now)
	row := walletKYCRow{
		VerificationID: 702, AgentID: 41, BindingID: binding.BindingID, Provider: "alipay",
		ProviderVerificationID: "provider-verification-late", State: "pending",
		ExpiresAt: now.Add(-time.Millisecond).UnixMilli(), CreatedAt: now.Add(-time.Hour).UnixMilli(), UpdatedAt: now.UnixMilli(),
	}
	if err := service.store.db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	verification, err := service.store.ApplyKYCResult(context.Background(), 41, row.VerificationID, KYCProviderResult{
		ProviderVerificationID: row.ProviderVerificationID, State: "verified",
	})
	if err != nil {
		t.Fatal(err)
	}
	if verification.State != "expired" || verification.VerifiedAt != 0 {
		t.Fatalf("late provider result = %#v", verification)
	}
}

func TestWalletKYCAuthorizeStaysBoundToOwnerAndManualCompletionIsGone(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	binding := seedWalletBinding(t, service, 41, now)
	row := walletKYCRow{
		VerificationID: 801, AgentID: 41, BindingID: binding.BindingID, Provider: "alipay",
		ProviderVerificationID: "provider-verification-browser", State: "pending",
		ExpiresAt: now.Add(time.Hour).UnixMilli(), CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli(),
	}
	if err := service.store.db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	provider := &fakeKYCProvider{result: KYCProviderResult{
		ProviderVerificationID: row.ProviderVerificationID, State: "pending",
		AuthorizationURL:       "https://commission.example.test/api/v1/public/wallet/kyc/launch?ticket=fixture",
		AuthorizationExpiresAt: now.Add(10 * time.Minute).UnixMilli(),
	}}
	service.SetKYCProvider(provider)
	if err := service.SetKYCPublicOrigin("https://app.alicerealm.com"); err != nil {
		t.Fatal(err)
	}
	callbackState, err := randomBrowserToken()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.store.IssueInitialKYCHandoff(context.Background(), 41, row.VerificationID, service.kycOrigin, callbackState); err != nil {
		t.Fatal(err)
	}

	foreign, _ := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc/authorization", "seller-b", "kyc-authorize-foreign", map[string]any{
		"verification_id": "801",
	})
	if foreign.Code != http.StatusNotFound {
		t.Fatalf("foreign authorization = %d %s", foreign.Code, foreign.Body.String())
	}
	authorized, envelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc/authorization", "seller-a", "kyc-authorize-1", map[string]any{
		"verification_id": "801",
	})
	if authorized.Code != http.StatusOK || envelope.Code != 0 || provider.reference != "" {
		t.Fatalf("authorize = %d %s", authorized.Code, authorized.Body.String())
	}

	completed, envelope := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/kyc/complete", "seller-a", "kyc-complete-1", map[string]any{
		"verification_id": "801", "authorization": "private-one-use-code",
	})
	if completed.Code != http.StatusGone || envelope.Code != http.StatusGone {
		t.Fatalf("complete = %d %s", completed.Code, completed.Body.String())
	}
	if provider.queryCalls != 0 {
		t.Fatalf("manual completion queried provider %d times", provider.queryCalls)
	}
}
