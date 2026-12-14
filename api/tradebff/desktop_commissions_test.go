package tradebff

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/route/param"
)

func TestDesktopCommissionCreateBindsSubjectBodyAndIdempotency(t *testing.T) {
	var authorization, key, method, path string
	var body []byte
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization, key, method, path = r.Header.Get("Authorization"), r.Header.Get("Idempotency-Key"), r.Method, r.URL.Path
		body, _ = io.ReadAll(r.Body)
		_, _ = io.WriteString(w, `{"code":0,"data":{"commission":{"commission_id":"42","status":"draft"}}}`)
	}))
	defer upstream.Close()
	c := app.NewContext(0)
	c.Request.Header.SetMethod(http.MethodPost)
	c.Request.Header.Set("Idempotency-Key", "desktop-create-1")
	c.Request.SetBodyString(`{"input":{"title":"Review","currency":"CNY"}}`)
	c.Set("agent_id", int64(7))
	configuredService(t, upstream.URL).DesktopCreateCommissionDraft(context.Background(), c)
	if c.Response.StatusCode() != http.StatusOK || method != http.MethodPost || path != "/api/v1/commissions" || key != "desktop-create-1" {
		t.Fatalf("status=%d method=%s path=%s key=%q body=%s", c.Response.StatusCode(), method, path, key, c.Response.Body())
	}
	claims := tokenClaims(t, strings.TrimPrefix(authorization, "Bearer "))
	if claims.Subject != "7" || claims.Scope != "commissions:write" || claims.Operation != "desktop.trade.commissions.create" || claims.BodySHA256 != delegationDigest(body) || claims.IdempotencyKeySHA256 != delegationDigest([]byte(key)) {
		t.Fatalf("invalid mutation binding: %#v", claims)
	}
}

func TestDesktopCommissionLifecycleUsesCanonicalResource(t *testing.T) {
	for _, tc := range []struct {
		name, method, suffix, operation string
		handler                        func(*Service, context.Context, *app.RequestContext)
	}{
		{"offline", http.MethodPost, "/offline", "desktop.trade.commissions.offline", (*Service).DesktopOfflineCommission},
		{"delete", http.MethodDelete, "", "desktop.trade.commissions.delete", (*Service).DesktopDeleteCommission},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var authorization, method, path string
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				authorization, method, path = r.Header.Get("Authorization"), r.Method, r.URL.Path
				_, _ = io.WriteString(w, `{"code":0,"data":{"status":"ok"}}`)
			}))
			defer upstream.Close()
			c := app.NewContext(1)
			c.Params = param.Params{{Key: "commission_id", Value: "9007199254740993"}}
			c.Request.Header.SetMethod(tc.method)
			c.Request.Header.Set("Idempotency-Key", "desktop-lifecycle-1")
			c.Set("agent_id", int64(7))
			tc.handler(configuredService(t, upstream.URL), context.Background(), c)
			if c.Response.StatusCode() != http.StatusOK || method != tc.method || path != "/api/v1/commissions/9007199254740993"+tc.suffix {
				t.Fatalf("status=%d method=%s path=%s body=%s", c.Response.StatusCode(), method, path, c.Response.Body())
			}
			claims := tokenClaims(t, strings.TrimPrefix(authorization, "Bearer "))
			if claims.Subject != "7" || claims.Operation != tc.operation || claims.IdempotencyKeySHA256 != delegationDigest([]byte("desktop-lifecycle-1")) {
				t.Fatalf("invalid lifecycle binding: %#v", claims)
			}
		})
	}
}

func TestDesktopCommissionMutationRejectsInvalidBoundary(t *testing.T) {
	called := false
	upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	defer upstream.Close()
	service := configuredService(t, upstream.URL)
	c := app.NewContext(1)
	c.Params = param.Params{{Key: "commission_id", Value: "1/offline"}}
	c.Request.Header.SetMethod(http.MethodPost)
	c.Request.Header.Set("Idempotency-Key", "key")
	c.Set("agent_id", int64(7))
	service.DesktopOfflineCommission(context.Background(), c)
	if c.Response.StatusCode() != http.StatusBadRequest || called {
		t.Fatalf("status=%d called=%v body=%s", c.Response.StatusCode(), called, c.Response.Body())
	}

	c = app.NewContext(0)
	c.Request.Header.SetMethod(http.MethodPost)
	c.Request.SetBodyString(`{"input":{"title":"Review"}}`)
	c.Set("agent_id", int64(7))
	service.DesktopCreateCommissionDraft(context.Background(), c)
	if c.Response.StatusCode() != http.StatusBadRequest || called {
		t.Fatalf("missing idempotency status=%d called=%v", c.Response.StatusCode(), called)
	}
}
