package catalogue

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func browserRequest(handler http.Handler, target string, cookie *http.Cookie) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodGet, target, nil)
	if cookie != nil {
		request.AddCookie(cookie)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func responseCookie(t *testing.T, response *httptest.ResponseRecorder, name string) *http.Cookie {
	t.Helper()
	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == name {
			return cookie
		}
	}
	t.Fatalf("response has no %s cookie", name)
	return nil
}

func TestWalletKYCBrowserHTTPLaunchAndCallbackAreBoundAndGeneric(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	verification := seedPendingKYC(t, service, 41, now)
	provider := &fakeKYCProvider{beginURL: "https://openapi.alipay.com/gateway.do?signed=fixture"}
	service.SetKYCProvider(provider)
	if err := service.SetKYCPublicOrigin("https://app.alicerealm.com/"); err != nil {
		t.Fatal(err)
	}
	handoff, callbackState := initialKYCHandoff(t, service, 41, verification.VerificationID, service.kycOrigin)

	launch := browserRequest(service.Handler(), handoff.AuthorizationURL, nil)
	if launch.Code != http.StatusSeeOther || launch.Header().Get("Location") != provider.beginURL {
		t.Fatalf("launch = %d location=%q body=%s", launch.Code, launch.Header().Get("Location"), launch.Body.String())
	}
	if provider.reference != verification.ProviderVerificationID || provider.authorizeCalls != 1 {
		t.Fatalf("provider browser authorization = ref=%q calls=%d", provider.reference, provider.authorizeCalls)
	}
	cookie := responseCookie(t, launch, kycBrowserCookie)
	if !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode || cookie.Path != "/" || !validBrowserToken(cookie.Value) {
		t.Fatalf("browser cookie = %#v", cookie)
	}

	provider.result = KYCProviderResult{ProviderVerificationID: verification.ProviderVerificationID, State: "verified"}
	legacy := browserRequest(service.Handler(), "https://app.alicerealm.com/api/v1/public/wallet/kyc/callback?state="+callbackState+"&authorization=legacy-code", cookie)
	if legacy.Code != http.StatusSeeOther || provider.queryCalls != 0 {
		t.Fatalf("legacy callback = %d query calls=%d", legacy.Code, provider.queryCalls)
	}
	callback := browserRequest(service.Handler(), "https://app.alicerealm.com/api/v1/public/wallet/kyc/callback?state="+callbackState, cookie)
	if callback.Code != http.StatusSeeOther || callback.Header().Get("Location") != "https://app.alicerealm.com/api/v1/public/wallet/kyc/result" {
		t.Fatalf("callback = %d location=%q", callback.Code, callback.Header().Get("Location"))
	}
	if provider.queryCalls != 1 {
		t.Fatalf("provider query calls=%d", provider.queryCalls)
	}
	current, err := service.store.CurrentKYC(context.Background(), 41)
	if err != nil || current.State != "verified" {
		t.Fatalf("authoritative KYC = %#v err=%v", current, err)
	}

	replay := browserRequest(service.Handler(), "https://app.alicerealm.com/api/v1/public/wallet/kyc/callback?state="+callbackState, cookie)
	if replay.Code != http.StatusSeeOther || provider.queryCalls != 1 {
		t.Fatalf("callback replay = %d query calls=%d", replay.Code, provider.queryCalls)
	}
	result := browserRequest(service.Handler(), "https://app.alicerealm.com/api/v1/public/wallet/kyc/result", nil)
	if result.Code != http.StatusOK || !strings.Contains(result.Body.String(), "不代表验证已经通过") || result.Header().Get("Cache-Control") == "" {
		t.Fatalf("generic result = %d %s", result.Code, result.Body.String())
	}
}

func TestWalletKYCBrowserHTTPRejectsWrongBrowserAndUntrustedRedirect(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	verification := seedPendingKYC(t, service, 41, now)
	provider := &fakeKYCProvider{beginURL: "https://evil.example/collect"}
	service.SetKYCProvider(provider)
	if err := service.SetKYCPublicOrigin("https://app.alicerealm.com"); err != nil {
		t.Fatal(err)
	}
	handoff, callbackState := initialKYCHandoff(t, service, 41, verification.VerificationID, service.kycOrigin)
	launch := browserRequest(service.Handler(), handoff.AuthorizationURL, nil)
	if launch.Code != http.StatusSeeOther || launch.Header().Get("Location") != "https://app.alicerealm.com/api/v1/public/wallet/kyc/result" {
		t.Fatalf("untrusted redirect = %d %q", launch.Code, launch.Header().Get("Location"))
	}

	provider.beginURL = "https://openapi.alipaydev.com/gateway.do?signed=fixture"
	fresh, err := service.store.IssueKYCHandoff(context.Background(), 41, verification.VerificationID, service.kycOrigin)
	if err != nil {
		t.Fatal(err)
	}
	launch = browserRequest(service.Handler(), fresh.AuthorizationURL, nil)
	goodCookie := responseCookie(t, launch, kycBrowserCookie)
	wrong, err := randomBrowserToken()
	if err != nil {
		t.Fatal(err)
	}
	wrongCookie := *goodCookie
	wrongCookie.Value = wrong
	callback := browserRequest(service.Handler(), "https://app.alicerealm.com/api/v1/public/wallet/kyc/callback?state="+callbackState, &wrongCookie)
	if callback.Code != http.StatusSeeOther || provider.queryCalls != 0 {
		t.Fatalf("wrong browser callback = %d provider query calls=%d", callback.Code, provider.queryCalls)
	}
}
