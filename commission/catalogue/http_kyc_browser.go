package catalogue

import (
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const kycBrowserCookie = "__Host-alicerealm_kyc_browser"

func validAlipayAuthorizationURL(raw string) bool {
	target, err := url.Parse(raw)
	if err != nil || target.Scheme != "https" || target.User != nil || target.Host == "" {
		return false
	}
	switch strings.ToLower(target.Hostname()) {
	case "openapi.alipay.com", "openapi.alipaydev.com":
		return true
	default:
		return false
	}
}

func (s *HTTPService) kycCallbackURL(state string) string {
	return s.kycOrigin + "/api/v1/public/wallet/kyc/callback?state=" + url.QueryEscape(state)
}

func noStoreBrowserResponse(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store, max-age=0")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
}

func (s *HTTPService) redirectKYCResult(w http.ResponseWriter, r *http.Request) {
	noStoreBrowserResponse(w)
	target := "/api/v1/public/wallet/kyc/result"
	if s.kycOrigin != "" {
		target = s.kycOrigin + target
	}
	http.Redirect(w, r, target, http.StatusSeeOther)
}

func (s *HTTPService) launchWalletKYC(w http.ResponseWriter, r *http.Request) {
	noStoreBrowserResponse(w)
	if s.kyc == nil || s.kycOrigin == "" {
		s.redirectKYCResult(w, r)
		return
	}
	query := r.URL.Query()
	tickets := query["ticket"]
	if len(query) != 1 || len(tickets) != 1 {
		s.redirectKYCResult(w, r)
		return
	}
	launch, err := s.store.LaunchKYCHandoff(r.Context(), tickets[0])
	if err != nil {
		s.redirectKYCResult(w, r)
		return
	}
	authorizationURL, err := s.kyc.AuthorizationURL(r.Context(), launch.ProviderReference, s.store.now())
	if err != nil || !validAlipayAuthorizationURL(authorizationURL) {
		s.redirectKYCResult(w, r)
		return
	}
	maxAge := int((launch.ExpiresAt - s.store.now().UnixMilli()) / 1000)
	if maxAge < 1 {
		s.redirectKYCResult(w, r)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: kycBrowserCookie, Value: launch.BrowserSecret, Path: "/", MaxAge: maxAge,
		Expires: time.UnixMilli(launch.ExpiresAt), Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	})
	http.Redirect(w, r, authorizationURL, http.StatusSeeOther)
}

func (s *HTTPService) callbackWalletKYC(w http.ResponseWriter, r *http.Request) {
	noStoreBrowserResponse(w)
	query := r.URL.Query()
	states := query["state"]
	if len(query) != 1 || len(states) != 1 {
		s.clearKYCBrowserCookie(w)
		s.redirectKYCResult(w, r)
		return
	}
	state := states[0]
	cookie, cookieErr := r.Cookie(kycBrowserCookie)
	if s.kyc == nil || cookieErr != nil || !validBrowserToken(state) || !validBrowserToken(cookie.Value) {
		s.clearKYCBrowserCookie(w)
		s.redirectKYCResult(w, r)
		return
	}
	callback, err := s.store.ConsumeKYCCallback(r.Context(), state, cookie.Value)
	if err != nil {
		s.clearKYCBrowserCookie(w)
		s.redirectKYCResult(w, r)
		return
	}
	providerResult, err := s.kyc.QueryKYC(r.Context(), callback.ProviderReference, s.store.now())
	s.clearKYCBrowserCookie(w)
	if err == nil {
		_, err = s.store.ApplyKYCResult(r.Context(), callback.AgentID, callback.VerificationID, providerResult)
	}
	if err != nil {
		log.Printf("Commission KYC browser query failed for verification %d: %v", callback.VerificationID, err)
	}
	// The browser result is deliberately identical for provider success,
	// provider failure, and invalid callbacks. The authenticated Wallet read is
	// the only authority for the final KYC state.
	s.redirectKYCResult(w, r)
}

func (s *HTTPService) clearKYCBrowserCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name: kycBrowserCookie, Value: "", Path: "/", MaxAge: -1,
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	})
}

func (s *HTTPService) resultWalletKYC(w http.ResponseWriter, _ *http.Request) {
	noStoreBrowserResponse(w)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AliceRealm 身份验证</title><style>body{margin:0;background:#edf5ff;color:#12345b;font:16px system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}.card{max-width:480px;margin:24px;padding:36px;border-radius:24px;background:#fff;box-shadow:0 18px 60px #3377bb22}h1{margin:0 0 12px;font-size:24px}p{line-height:1.7;color:#5a7190}</style></head><body><main class="card"><h1>本次验证流程已结束</h1><p>请返回 AliceRealm，在钱包中重新读取身份验证状态。此页面本身不代表验证已经通过。</p></main></body></html>`))
}
