package payment

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

func testAlipay(t *testing.T) (*Alipay, *rsa.PrivateKey) {
	t.Helper()
	merchant, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	provider, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	merchantPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: mustPKCS8(t, merchant)})
	providerPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: mustPublic(t, &provider.PublicKey)})
	gateway, err := NewAlipay(AlipayConfig{AppID: "2026000000000001", SellerID: "2088000000000001", MerchantPrivateKey: string(merchantPEM), AlipayPublicKey: string(providerPEM), NotifyURL: "https://commission.alicerealm.com/api/v1/public/payments/alipay/notify", ReturnURL: "https://app.alicerealm.com/orders/payment-return", Production: false})
	if err != nil {
		t.Fatal(err)
	}
	return gateway, provider
}

func mustPKCS8(t *testing.T, key *rsa.PrivateKey) []byte {
	t.Helper()
	raw, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func mustPublic(t *testing.T, key *rsa.PublicKey) []byte {
	t.Helper()
	raw, err := x509.MarshalPKIXPublicKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestAlipayCreateActionUsesFrozenAmountAndRSA2(t *testing.T) {
	gateway, _ := testAlipay(t)
	now := time.Date(2026, 12, 6, 8, 0, 0, 0, time.UTC)
	action, err := gateway.CreateAction(384360823818027008, 12345, "Repository review", "page", now, now.Add(30*time.Minute).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(action.URL)
	if err != nil {
		t.Fatal(err)
	}
	query := u.Query()
	signature := query.Get("sign")
	values := map[string]string{}
	for key, entries := range query {
		if key != "sign" && len(entries) == 1 {
			values[key] = entries[0]
		}
	}
	if u.Host != "openapi.alipaydev.com" || query.Get("method") != "alipay.trade.page.pay" || query.Get("sign_type") != "RSA2" || action.Provider != "alipay" || action.Type != "redirect" || action.ExpiresAt != now.Add(30*time.Minute).UTC().Format(time.RFC3339) {
		t.Fatalf("action = %#v query=%v", action, query)
	}
	if err := verifyValues(&gateway.privateKey.PublicKey, values, signature); err != nil {
		t.Fatalf("request signature: %v", err)
	}
	if got := query.Get("biz_content"); !containsAll(got, `"out_trade_no":"384360823818027008"`, `"total_amount":"123.45"`, `"product_code":"FAST_INSTANT_TRADE_PAY"`) {
		t.Fatalf("biz_content = %s", got)
	}
}

func TestAlipayNotificationVerificationRejectsTampering(t *testing.T) {
	gateway, provider := testAlipay(t)
	form := url.Values{
		"notify_id": {"notify-1"}, "app_id": {gateway.appID}, "seller_id": {gateway.sellerID},
		"out_trade_no": {strconv.FormatInt(384360823818027008, 10)}, "trade_no": {"2026120622001000000001"},
		"trade_status": {"TRADE_SUCCESS"}, "total_amount": {"123.45"}, "gmt_payment": {"2026-12-06 16:03:04"},
		"sign_type": {"RSA2"},
	}
	values := map[string]string{}
	for key, entries := range form {
		if key != "sign_type" {
			values[key] = entries[0]
		}
	}
	signature, err := signValues(provider, values)
	if err != nil {
		t.Fatal(err)
	}
	form.Set("sign", signature)
	notification, err := gateway.VerifyNotification(form)
	if err != nil || notification.OrderID != 384360823818027008 || notification.AmountFen != 12345 || notification.ProviderOrderID != "2026120622001000000001" || notification.Currency != "CNY" {
		t.Fatalf("notification = %#v err=%v", notification, err)
	}
	form.Set("total_amount", "123.46")
	if _, err := gateway.VerifyNotification(form); err == nil {
		t.Fatal("tampered amount passed signature verification")
	}
}

func TestAlipayRejectsInvalidConfigAndMoney(t *testing.T) {
	if _, err := NewAlipay(AlipayConfig{}); err == nil {
		t.Fatal("empty config accepted")
	}
	for _, raw := range []string{"", "-1.00", "1.001", "1.x", "92233720368547759.00"} {
		if _, err := parseCNY(raw); err == nil {
			t.Fatalf("invalid money accepted: %q", raw)
		}
	}
	for raw, want := range map[string]int64{"0": 0, "1": 100, "1.2": 120, "1.23": 123} {
		if got, err := parseCNY(raw); err != nil || got != want {
			t.Fatalf("parse %q = %d, %v", raw, got, err)
		}
	}
}

func TestAlipayRefundAndQueryRequireSignedConfirmedResults(t *testing.T) {
	gateway, provider := testAlipay(t)
	now := time.Date(2026, 12, 6, 8, 0, 0, 0, time.UTC)
	request := RefundRequest{OrderID: 384360823818027008, AmountFen: 12345, ProviderOrderID: "2026120622001000000001", RequestID: "ar-refund-384360823818027008", Reason: "late payment", Now: now}
	methods := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Error(err)
			return
		}
		methods <- r.Form.Get("method")
		if signature := r.Form.Get("sign"); signature == "" {
			t.Error("missing request signature")
		}
		var key string
		var body string
		if r.Form.Get("method") == "alipay.trade.refund" {
			key = "alipay_trade_refund_response"
			body = `{"code":"10000","trade_no":"2026120622001000000001","out_trade_no":"384360823818027008","refund_fee":"123.45","fund_change":"N"}`
		} else {
			key = "alipay_trade_fastpay_refund_query_response"
			body = `{"code":"10000","trade_no":"2026120622001000000001","out_trade_no":"384360823818027008","out_request_no":"ar-refund-384360823818027008","refund_status":"REFUND_SUCCESS","refund_amount":"123.45"}`
		}
		hash := sha256.Sum256([]byte(body))
		signed, err := rsa.SignPKCS1v15(rand.Reader, provider, crypto.SHA256, hash[:])
		if err != nil {
			t.Error(err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"` + key + `":` + body + `,"sign":"` + base64.StdEncoding.EncodeToString(signed) + `"}`))
	}))
	defer server.Close()
	gateway.gateway = server.URL
	refund, err := gateway.Refund(context.Background(), request)
	if err != nil || refund.Outcome != "pending" {
		t.Fatalf("refund = %#v err=%v", refund, err)
	}
	query, err := gateway.QueryRefund(context.Background(), request)
	if err != nil || query.Outcome != "succeeded" || query.EventID != "refund:"+request.RequestID {
		t.Fatalf("query = %#v err=%v", query, err)
	}
	if <-methods != "alipay.trade.refund" || <-methods != "alipay.trade.fastpay.refund.query" {
		t.Fatal("unexpected methods")
	}
}

func TestAlipayOAuthExchangesOneTimeCodeAndVerifiesResponse(t *testing.T) {
	gateway, provider := testAlipay(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Error(err)
			return
		}
		if r.Form.Get("method") != "alipay.system.oauth.token" || r.Form.Get("grant_type") != "authorization_code" || r.Form.Get("code") != "one-time-code" {
			t.Errorf("form=%v", r.Form)
		}
		body := `{"code":"10000","user_id":"2088123412345678","access_token":"must-not-escape"}`
		hash := sha256.Sum256([]byte(body))
		signed, err := rsa.SignPKCS1v15(rand.Reader, provider, crypto.SHA256, hash[:])
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = w.Write([]byte(`{"alipay_system_oauth_token_response":` + body + `,"sign":"` + base64.StdEncoding.EncodeToString(signed) + `"}`))
	}))
	defer server.Close()
	gateway.gateway = server.URL
	account, err := gateway.VerifyAuthorization(context.Background(), "one-time-code")
	if err != nil || account.ProviderUserID != "2088123412345678" || account.MaskedDisplay != "2088********5678" {
		t.Fatalf("account=%#v err=%v", account, err)
	}
}

func TestAlipayWithdrawalSubmissionAndQueryRequireSignedMatchingResults(t *testing.T) {
	gateway, provider := testAlipay(t)
	now := time.Date(2026, 12, 7, 8, 0, 0, 0, time.UTC)
	request := PayoutRequest{
		WithdrawalID: 384360823818027099, AmountFen: 12345, ProviderUserID: "2088123412345678",
		RequestID: "ar-withdrawal-384360823818027099", Now: now,
	}
	methods := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Error(err)
			return
		}
		method := r.Form.Get("method")
		methods <- method
		if r.Form.Get("sign") == "" {
			t.Error("missing request signature")
		}
		biz := r.Form.Get("biz_content")
		var key, body string
		switch method {
		case "alipay.fund.trans.uni.transfer":
			if !containsAll(biz, `"out_biz_no":"ar-withdrawal-384360823818027099"`, `"trans_amount":"123.45"`, `"product_code":"TRANS_ACCOUNT_NO_PWD"`, `"biz_scene":"DIRECT_TRANSFER"`, `"identity":"2088123412345678"`, `"identity_type":"ALIPAY_USER_ID"`) {
				t.Errorf("transfer biz_content=%s", biz)
			}
			key = "alipay_fund_trans_uni_transfer_response"
			body = `{"code":"10000","out_biz_no":"ar-withdrawal-384360823818027099","order_id":"2026120711007000000001","status":"DEALING"}`
		case "alipay.fund.trans.common.query":
			if !containsAll(biz, `"out_biz_no":"ar-withdrawal-384360823818027099"`, `"product_code":"TRANS_ACCOUNT_NO_PWD"`, `"biz_scene":"DIRECT_TRANSFER"`) {
				t.Errorf("query biz_content=%s", biz)
			}
			key = "alipay_fund_trans_common_query_response"
			body = `{"code":"10000","out_biz_no":"ar-withdrawal-384360823818027099","order_id":"2026120711007000000001","trans_amount":"123.45","status":"SUCCESS","pay_date":"2026-12-07 16:01:02"}`
		default:
			t.Errorf("unexpected method %q", method)
			return
		}
		hash := sha256.Sum256([]byte(body))
		signed, err := rsa.SignPKCS1v15(rand.Reader, provider, crypto.SHA256, hash[:])
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = w.Write([]byte(`{"` + key + `":` + body + `,"sign":"` + base64.StdEncoding.EncodeToString(signed) + `"}`))
	}))
	defer server.Close()
	gateway.gateway = server.URL

	submitted, err := gateway.SubmitWithdrawal(context.Background(), request)
	if err != nil || submitted.Outcome != "pending" || submitted.OperationReference != "2026120711007000000001" {
		t.Fatalf("submitted=%#v err=%v", submitted, err)
	}
	request.ProviderOperationReference = submitted.OperationReference
	queried, err := gateway.QueryWithdrawal(context.Background(), request)
	if err != nil || queried.Outcome != "succeeded" || queried.OperationReference != submitted.OperationReference {
		t.Fatalf("queried=%#v err=%v", queried, err)
	}
	if <-methods != "alipay.fund.trans.uni.transfer" || <-methods != "alipay.fund.trans.common.query" {
		t.Fatal("unexpected payout methods")
	}
}

func TestAlipayWithdrawalQueryTreatsSignedMissingOrderAsNotFound(t *testing.T) {
	gateway, provider := testAlipay(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		body := `{"code":"40004","sub_code":"ORDER_NOT_EXIST"}`
		hash := sha256.Sum256([]byte(body))
		signed, err := rsa.SignPKCS1v15(rand.Reader, provider, crypto.SHA256, hash[:])
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = w.Write([]byte(`{"alipay_fund_trans_common_query_response":` + body + `,"sign":"` + base64.StdEncoding.EncodeToString(signed) + `"}`))
	}))
	defer server.Close()
	gateway.gateway = server.URL
	result, err := gateway.QueryWithdrawal(context.Background(), PayoutRequest{
		WithdrawalID: 1, AmountFen: 100, ProviderUserID: "2088123412345678", RequestID: "ar-withdrawal-1", Now: time.Now(),
	})
	if err != nil || result.Outcome != "not_found" || result.ErrorCode != "ORDER_NOT_EXIST" {
		t.Fatalf("result=%#v err=%v", result, err)
	}
}

func containsAll(value string, needles ...string) bool {
	for _, needle := range needles {
		if !strings.Contains(value, needle) {
			return false
		}
	}
	return true
}
