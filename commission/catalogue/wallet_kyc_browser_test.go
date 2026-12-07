package catalogue

import (
	"context"
	"strings"
	"testing"
	"time"
)

func seedPendingKYC(t *testing.T, service *HTTPService, agentID int64, now time.Time) walletKYCRow {
	t.Helper()
	binding := seedWalletBinding(t, service, agentID, now)
	row := walletKYCRow{
		VerificationID: 901, AgentID: agentID, BindingID: binding.BindingID, Provider: "alipay",
		ProviderVerificationID: "provider-browser-verification", State: "pending",
		ExpiresAt: now.Add(time.Hour).UnixMilli(), CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli(),
	}
	if err := service.store.db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func handoffTicket(t *testing.T, authorizationURL string) string {
	t.Helper()
	const marker = "ticket="
	index := strings.Index(authorizationURL, marker)
	if index < 0 {
		t.Fatalf("authorization URL has no ticket: %q", authorizationURL)
	}
	return authorizationURL[index+len(marker):]
}

func initialKYCHandoff(t *testing.T, service *HTTPService, agentID, verificationID int64, origin string) (KYCAuthorizationHandoff, string) {
	t.Helper()
	state, err := randomBrowserToken()
	if err != nil {
		t.Fatal(err)
	}
	handoff, err := service.store.IssueInitialKYCHandoff(context.Background(), agentID, verificationID, origin, state)
	if err != nil {
		t.Fatal(err)
	}
	return handoff, state
}

func TestWalletKYCBrowserHandoffStoresOnlyDigestsAndConsumesOnce(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	verification := seedPendingKYC(t, service, 41, now)

	handoff, callbackState := initialKYCHandoff(t, service, 41, verification.VerificationID, "https://app.alicerealm.com")
	if handoff.AuthorizationExpiresAt != now.Add(kycBrowserTTL).UnixMilli() {
		t.Fatalf("handoff expiry = %d", handoff.AuthorizationExpiresAt)
	}
	ticket := handoffTicket(t, handoff.AuthorizationURL)
	if !validBrowserToken(ticket) {
		t.Fatalf("invalid generated ticket %q", ticket)
	}

	var issued walletKYCBrowserHandoffRow
	if err := service.store.db.First(&issued).Error; err != nil {
		t.Fatal(err)
	}
	if issued.TicketHash == ticket || issued.TicketHash != browserTokenHash(ticket) || issued.StateHash == callbackState || issued.StateHash != browserTokenHash(callbackState) {
		t.Fatalf("ticket was not stored exclusively as a digest: %#v", issued)
	}

	launch, err := service.store.LaunchKYCHandoff(context.Background(), ticket)
	if err != nil {
		t.Fatal(err)
	}
	if launch.AgentID != 41 || launch.VerificationID != verification.VerificationID || launch.ProviderReference != verification.ProviderVerificationID {
		t.Fatalf("launch binding = %#v", launch)
	}
	if _, err := service.store.LaunchKYCHandoff(context.Background(), ticket); err != ErrWalletKYCHandoffInvalid {
		t.Fatalf("ticket replay error = %v", err)
	}
	if err := service.store.db.First(&issued, "handoff_id=?", issued.HandoffID).Error; err != nil {
		t.Fatal(err)
	}
	if issued.BrowserHash == launch.BrowserSecret || issued.StateHash != browserTokenHash(callbackState) || issued.BrowserHash != browserTokenHash(launch.BrowserSecret) {
		t.Fatalf("callback secrets were not stored exclusively as digests: %#v", issued)
	}

	wrongBrowser, err := randomBrowserToken()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.store.ConsumeKYCCallback(context.Background(), callbackState, wrongBrowser); err != ErrWalletKYCHandoffInvalid {
		t.Fatalf("wrong-browser callback error = %v", err)
	}
	callback, err := service.store.ConsumeKYCCallback(context.Background(), callbackState, launch.BrowserSecret)
	if err != nil {
		t.Fatal(err)
	}
	if callback.AgentID != 41 || callback.VerificationID != verification.VerificationID || callback.ProviderReference != verification.ProviderVerificationID {
		t.Fatalf("callback binding = %#v", callback)
	}
	if _, err := service.store.ConsumeKYCCallback(context.Background(), callbackState, launch.BrowserSecret); err != ErrWalletKYCHandoffInvalid {
		t.Fatalf("callback replay error = %v", err)
	}
}

func TestWalletKYCBrowserHandoffIsOwnerBoundAndSupersedesOldLink(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	verification := seedPendingKYC(t, service, 41, now)

	foreignState, _ := randomBrowserToken()
	if _, err := service.store.IssueInitialKYCHandoff(context.Background(), 42, verification.VerificationID, "https://app.alicerealm.com", foreignState); err != ErrWalletKYCNotFound {
		t.Fatalf("foreign issue error = %v", err)
	}
	first, _ := initialKYCHandoff(t, service, 41, verification.VerificationID, "https://app.alicerealm.com")
	second, err := service.store.IssueKYCHandoff(context.Background(), 41, verification.VerificationID, "https://app.alicerealm.com")
	if err != nil {
		t.Fatal(err)
	}
	if first.AuthorizationURL == second.AuthorizationURL {
		t.Fatal("fresh handoff reused its predecessor")
	}
	if _, err := service.store.LaunchKYCHandoff(context.Background(), handoffTicket(t, first.AuthorizationURL)); err != ErrWalletKYCHandoffInvalid {
		t.Fatalf("superseded link error = %v", err)
	}
	if _, err := service.store.LaunchKYCHandoff(context.Background(), handoffTicket(t, second.AuthorizationURL)); err != nil {
		t.Fatalf("fresh link: %v", err)
	}
}

func TestWalletKYCBrowserHandoffExpiryAndOriginValidationFailClosed(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	verification := seedPendingKYC(t, service, 41, now)

	for _, origin := range []string{"http://app.alicerealm.com", "https://user@app.alicerealm.com", "https://app.alicerealm.com/base", "https://app.alicerealm.com?x=1"} {
		state, _ := randomBrowserToken()
		if _, err := service.store.IssueInitialKYCHandoff(context.Background(), 41, verification.VerificationID, origin, state); err != ErrWalletKYCHandoffInvalid {
			t.Fatalf("origin %q error = %v", origin, err)
		}
	}
	handoff, _ := initialKYCHandoff(t, service, 41, verification.VerificationID, "https://app.alicerealm.com/")
	now = now.Add(kycBrowserTTL)
	if _, err := service.store.LaunchKYCHandoff(context.Background(), handoffTicket(t, handoff.AuthorizationURL)); err != ErrWalletKYCHandoffInvalid {
		t.Fatalf("expired launch error = %v", err)
	}
}

func TestWalletKYCBrowserHandoffStopsWhenPayoutBindingIsRevoked(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	verification := seedPendingKYC(t, service, 41, now)
	handoff, _ := initialKYCHandoff(t, service, 41, verification.VerificationID, "https://app.alicerealm.com")
	if err := service.store.db.Model(&walletBindingRow{}).Where("binding_id=?", verification.BindingID).Update("state", "revoked").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := service.store.LaunchKYCHandoff(context.Background(), handoffTicket(t, handoff.AuthorizationURL)); err != ErrWalletKYCHandoffInvalid {
		t.Fatalf("revoked binding launch error = %v", err)
	}
}
