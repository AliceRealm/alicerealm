package payment

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func signedAlipayEnvelope(t *testing.T, provider *rsa.PrivateKey, key, body string) string {
	t.Helper()
	hash := sha256.Sum256([]byte(body))
	signed, err := rsa.SignPKCS1v15(rand.Reader, provider, crypto.SHA256, hash[:])
	if err != nil {
		t.Fatal(err)
	}
	return `{"` + key + `":` + body + `,"sign":"` + base64.StdEncoding.EncodeToString(signed) + `"}`
}

func TestAlipayIdentityInitializeCertifyAndQueryUseOfficialContracts(t *testing.T) {
	gateway, provider := testAlipay(t)
	now := time.Date(2026, 12, 7, 8, 0, 0, 0, time.UTC)
	methods := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Error(err)
			return
		}
		method := r.Form.Get("method")
		methods <- method
		values := map[string]string{}
		for key, entries := range r.Form {
			if key != "sign" && len(entries) == 1 {
				values[key] = entries[0]
			}
		}
		if err := verifyValues(&gateway.privateKey.PublicKey, values, r.Form.Get("sign")); err != nil {
			t.Errorf("request signature: %v", err)
		}
		switch method {
		case "alipay.user.certify.open.initialize":
			var biz struct {
				OuterOrderNo string `json:"outer_order_no"`
				BizCode      string `json:"biz_code"`
				Identity     struct {
					Type, CertType, Name, Number string
				} `json:"identity_param"`
				Merchant struct {
					ReturnURL string `json:"return_url"`
				} `json:"merchant_config"`
			}
			if err := json.Unmarshal([]byte(r.Form.Get("biz_content")), &biz); err != nil {
				t.Error(err)
			}
			if !strings.Contains(r.Form.Get("biz_content"), `"identity_type":"CERT_INFO"`) || !strings.Contains(r.Form.Get("biz_content"), `"cert_type":"IDENTITY_CARD"`) || !strings.Contains(r.Form.Get("biz_content"), `"cert_name":"测试用户"`) || !strings.Contains(r.Form.Get("biz_content"), `"cert_no":"11010119900101001X"`) || biz.OuterOrderNo != "AR202612070000000000000000000001" || biz.BizCode != "CERT_PHOTO" || biz.Merchant.ReturnURL != "https://commission.alicerealm.com/api/v1/public/wallet/kyc/callback?state=fixture" {
				t.Errorf("initialize biz=%s", r.Form.Get("biz_content"))
			}
			_, _ = w.Write([]byte(signedAlipayEnvelope(t, provider, "alipay_user_certify_open_initialize_response", `{"code":"10000","certify_id":"OC202612070000000001"}`)))
		case "alipay.user.certify.open.query":
			if r.Form.Get("biz_content") != `{"certify_id":"OC202612070000000001"}` {
				t.Errorf("query biz=%s", r.Form.Get("biz_content"))
			}
			// identity_info and material_info are deliberately present to prove
			// the adapter discards them rather than returning or persisting them.
			_, _ = w.Write([]byte(signedAlipayEnvelope(t, provider, "alipay_user_certify_open_query_response", `{"code":"10000","passed":"T","identity_info":"private-provider-detail","material_info":"private-material-detail"}`)))
		default:
			t.Errorf("unexpected method %q", method)
		}
	}))
	defer server.Close()
	gateway.gateway = server.URL

	initialized, err := gateway.InitializeIdentity(context.Background(), IdentityInitializeRequest{
		OuterOrderNo: "AR202612070000000000000000000001", BizCode: "CERT_PHOTO",
		UserName: "测试用户", CertNo: "11010119900101001X",
		ReturnURL: "https://commission.alicerealm.com/api/v1/public/wallet/kyc/callback?state=fixture", Now: now,
	})
	if err != nil || initialized.ProviderVerificationID != "OC202612070000000001" || initialized.State != IdentityPending {
		t.Fatalf("initialize = %#v err=%v", initialized, err)
	}

	// URL generation is local and must produce a signed GET gateway request.
	gateway.gateway = "https://openapi.alipaydev.com/gateway.do"
	authorizationURL, err := gateway.IdentityAuthorizationURL(initialized.ProviderVerificationID, now)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(authorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	requestValues := map[string]string{}
	for key, entries := range query {
		if key != "sign" && len(entries) == 1 {
			requestValues[key] = entries[0]
		}
	}
	if parsed.Hostname() != "openapi.alipaydev.com" || query.Get("method") != "alipay.user.certify.open.certify" || query.Get("biz_content") != `{"certify_id":"OC202612070000000001"}` || verifyValues(&gateway.privateKey.PublicKey, requestValues, query.Get("sign")) != nil {
		t.Fatalf("certify URL = %s", authorizationURL)
	}

	gateway.gateway = server.URL
	queried, err := gateway.QueryIdentity(context.Background(), initialized.ProviderVerificationID, now)
	if err != nil || queried.ProviderVerificationID != initialized.ProviderVerificationID || queried.State != IdentityVerified {
		t.Fatalf("query = %#v err=%v", queried, err)
	}
	if <-methods != "alipay.user.certify.open.initialize" || <-methods != "alipay.user.certify.open.query" {
		t.Fatal("unexpected provider method order")
	}
}

func TestAlipayIdentityRejectsInvalidInputAndUnverifiedResponses(t *testing.T) {
	gateway, provider := testAlipay(t)
	now := time.Date(2026, 12, 7, 8, 0, 0, 0, time.UTC)
	valid := IdentityInitializeRequest{
		OuterOrderNo: "AR202612070000000000000000000001", BizCode: "CERT_PHOTO", UserName: "测试用户",
		CertNo: "11010119900101001X", ReturnURL: "https://commission.alicerealm.com/callback", Now: now,
	}
	invalid := valid
	invalid.OuterOrderNo = "contains-invalid-punctuation!!!!"
	if _, err := gateway.InitializeIdentity(context.Background(), invalid); err != ErrInvalidConfig {
		t.Fatalf("invalid initialize error = %v", err)
	}
	if _, err := gateway.IdentityAuthorizationURL("", now); err != ErrInvalidConfig {
		t.Fatalf("empty certify ID error = %v", err)
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		body := `{"code":"10000","passed":"UNKNOWN"}`
		_, _ = w.Write([]byte(signedAlipayEnvelope(t, provider, "alipay_user_certify_open_query_response", body)))
	}))
	defer server.Close()
	gateway.gateway = server.URL
	if _, err := gateway.QueryIdentity(context.Background(), "OC202612070000000001", now); err != ErrInvalidResponse {
		t.Fatalf("unknown passed value error = %v", err)
	}
}
