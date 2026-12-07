package payment

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	ErrInvalidConfig       = errors.New("invalid Alipay configuration")
	ErrInvalidNotification = errors.New("invalid Alipay notification")
	ErrInvalidResponse     = errors.New("invalid Alipay response")
)

type AlipayConfig struct {
	AppID              string
	SellerID           string
	MerchantPrivateKey string
	AlipayPublicKey    string
	NotifyURL          string
	ReturnURL          string
	Production         bool
	HTTPClient         *http.Client
}

type Alipay struct {
	appID, sellerID, notifyURL, returnURL, gateway string
	privateKey                                     *rsa.PrivateKey
	publicKey                                      *rsa.PublicKey
	httpClient                                     *http.Client
}

type Action struct {
	Provider  string `json:"provider"`
	Type      string `json:"type"`
	URL       string `json:"url"`
	ExpiresAt string `json:"expires_at"`
}

type Notification struct {
	EventID         string
	ProviderOrderID string
	OrderID         int64
	AmountFen       int64
	Currency        string
	TradeStatus     string
	PaidAt          int64
}

type RefundRequest struct {
	OrderID, AmountFen                 int64
	ProviderOrderID, RequestID, Reason string
	Now                                time.Time
}

type RefundResult struct {
	Outcome, EventID, ErrorCode string
	OccurredAt                  int64
}

type PayoutAccount struct{ ProviderUserID, MaskedDisplay string }

type PayoutRequest struct {
	WithdrawalID, AmountFen    int64
	ProviderUserID, RequestID  string
	ProviderOperationReference string
	Now                        time.Time
}

type PayoutResult struct {
	Outcome, OperationReference, ErrorCode string
	OccurredAt                             int64
}

func NewAlipay(cfg AlipayConfig) (*Alipay, error) {
	privateKey, err := parsePrivateKey(cfg.MerchantPrivateKey)
	if err != nil {
		return nil, fmt.Errorf("%w: merchant private key", ErrInvalidConfig)
	}
	publicKey, err := parsePublicKey(cfg.AlipayPublicKey)
	if err != nil {
		return nil, fmt.Errorf("%w: Alipay public key", ErrInvalidConfig)
	}
	if len(cfg.AppID) < 8 || len(cfg.AppID) > 32 || strings.TrimSpace(cfg.SellerID) == "" || !validHTTPS(cfg.NotifyURL) || (cfg.ReturnURL != "" && !validHTTPS(cfg.ReturnURL)) {
		return nil, ErrInvalidConfig
	}
	gateway := "https://openapi.alipaydev.com/gateway.do"
	if cfg.Production {
		gateway = "https://openapi.alipay.com/gateway.do"
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	return &Alipay{appID: cfg.AppID, sellerID: cfg.SellerID, notifyURL: cfg.NotifyURL, returnURL: cfg.ReturnURL, gateway: gateway, privateKey: privateKey, publicKey: publicKey, httpClient: client}, nil
}

func (a *Alipay) Refund(ctx context.Context, request RefundRequest) (RefundResult, error) {
	if !validRefundRequest(request) {
		return RefundResult{}, ErrInvalidConfig
	}
	biz := map[string]any{"trade_no": request.ProviderOrderID, "refund_amount": formatFen(request.AmountFen), "out_request_no": request.RequestID}
	if reason := strings.TrimSpace(request.Reason); reason != "" {
		biz["refund_reason"] = reason
	}
	response, _, err := a.call(ctx, "alipay.trade.refund", biz, request.Now, "alipay_trade_refund_response")
	if err != nil {
		return RefundResult{}, err
	}
	if response.Code != "10000" {
		return RefundResult{Outcome: "pending", ErrorCode: firstNonEmpty(response.SubCode, response.Code)}, nil
	}
	if response.TradeNo != request.ProviderOrderID || response.OutTradeNo != strconv.FormatInt(request.OrderID, 10) || response.RefundFee != formatFen(request.AmountFen) {
		return RefundResult{}, ErrInvalidResponse
	}
	if response.FundChange == "Y" {
		return RefundResult{Outcome: "succeeded", EventID: "refund:" + request.RequestID, OccurredAt: responseOccurredAt(response.GmtRefundPay, request.Now)}, nil
	}
	return RefundResult{Outcome: "pending", ErrorCode: "REFUND_NOT_CONFIRMED"}, nil
}

func (a *Alipay) QueryRefund(ctx context.Context, request RefundRequest) (RefundResult, error) {
	if !validRefundRequest(request) {
		return RefundResult{}, ErrInvalidConfig
	}
	biz := map[string]any{"trade_no": request.ProviderOrderID, "out_request_no": request.RequestID}
	response, _, err := a.call(ctx, "alipay.trade.fastpay.refund.query", biz, request.Now, "alipay_trade_fastpay_refund_query_response")
	if err != nil {
		return RefundResult{}, err
	}
	if response.Code != "10000" {
		outcome := "pending"
		if response.SubCode == "ACQ.TRADE_NOT_EXIST" || response.SubCode == "TRADE_NOT_EXIST" || response.SubCode == "ACQ.REFUND_NOT_EXIST" {
			outcome = "not_found"
		}
		return RefundResult{Outcome: outcome, ErrorCode: firstNonEmpty(response.SubCode, response.Code)}, nil
	}
	if response.TradeNo != request.ProviderOrderID || response.OutTradeNo != strconv.FormatInt(request.OrderID, 10) || response.OutRequestNo != request.RequestID {
		return RefundResult{}, ErrInvalidResponse
	}
	if response.RefundStatus == "REFUND_SUCCESS" && response.RefundAmount == formatFen(request.AmountFen) {
		return RefundResult{Outcome: "succeeded", EventID: "refund:" + request.RequestID, OccurredAt: responseOccurredAt(response.GmtRefundPay, request.Now)}, nil
	}
	return RefundResult{Outcome: "pending", ErrorCode: firstNonEmpty(response.RefundStatus, "REFUND_NOT_CONFIRMED")}, nil
}

func (a *Alipay) VerifyAuthorization(ctx context.Context, authorization string) (PayoutAccount, error) {
	authorization = strings.TrimSpace(authorization)
	if a == nil || authorization == "" || len(authorization) > 512 {
		return PayoutAccount{}, ErrInvalidConfig
	}
	now := time.Now()
	values := map[string]string{"app_id": a.appID, "method": "alipay.system.oauth.token", "format": "JSON", "charset": "utf-8", "sign_type": "RSA2", "timestamp": now.In(time.FixedZone("CST", 8*60*60)).Format("2006-01-02 15:04:05"), "version": "1.0", "grant_type": "authorization_code", "code": authorization}
	signature, err := signValues(a.privateKey, values)
	if err != nil {
		return PayoutAccount{}, err
	}
	form := url.Values{}
	for k, v := range values {
		form.Set(k, v)
	}
	form.Set("sign", signature)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.gateway, bytes.NewBufferString(form.Encode()))
	if err != nil {
		return PayoutAccount{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := a.httpClient.Do(req)
	if err != nil {
		return PayoutAccount{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return PayoutAccount{}, ErrInvalidResponse
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return PayoutAccount{}, err
	}
	var envelope map[string]json.RawMessage
	if json.Unmarshal(body, &envelope) != nil {
		return PayoutAccount{}, ErrInvalidResponse
	}
	raw := envelope["alipay_system_oauth_token_response"]
	var signed string
	if len(raw) == 0 || json.Unmarshal(envelope["sign"], &signed) != nil || verifyRaw(a.publicKey, raw, signed) != nil {
		return PayoutAccount{}, ErrInvalidResponse
	}
	var response struct {
		Code   string `json:"code"`
		UserID string `json:"user_id"`
		OpenID string `json:"open_id"`
	}
	if json.Unmarshal(raw, &response) != nil || response.Code != "10000" {
		return PayoutAccount{}, ErrInvalidResponse
	}
	id := response.UserID
	if id == "" {
		id = response.OpenID
	}
	if id == "" || len(id) > 200 {
		return PayoutAccount{}, ErrInvalidResponse
	}
	return PayoutAccount{ProviderUserID: id, MaskedDisplay: maskProviderID(id)}, nil
}

func (a *Alipay) SubmitWithdrawal(ctx context.Context, request PayoutRequest) (PayoutResult, error) {
	if !validPayoutRequest(request) {
		return PayoutResult{}, ErrInvalidConfig
	}
	biz := map[string]any{
		"out_biz_no": request.RequestID, "trans_amount": formatFen(request.AmountFen),
		"product_code": "TRANS_ACCOUNT_NO_PWD", "biz_scene": "DIRECT_TRANSFER",
		"order_title": "AliceRealm seller payout",
		"payee_info":  map[string]string{"identity": request.ProviderUserID, "identity_type": "ALIPAY_USER_ID"},
	}
	response, _, err := a.call(ctx, "alipay.fund.trans.uni.transfer", biz, request.Now, "alipay_fund_trans_uni_transfer_response")
	if err != nil {
		return PayoutResult{}, err
	}
	if response.Code != "10000" {
		return PayoutResult{Outcome: "pending", ErrorCode: firstNonEmpty(response.SubCode, response.Code)}, nil
	}
	if response.OutBizNo != request.RequestID || response.OrderID == "" {
		return PayoutResult{}, ErrInvalidResponse
	}
	result := PayoutResult{OperationReference: response.OrderID, ErrorCode: firstNonEmpty(response.ErrorCode, response.SubCode)}
	switch response.Status {
	case "SUCCESS":
		result.Outcome = "succeeded"
		result.OccurredAt = responseOccurredAt(response.PayDate, request.Now)
	case "FAIL":
		result.Outcome = "failed"
	case "DEALING":
		result.Outcome = "pending"
	default:
		result.Outcome = "pending"
	}
	return result, nil
}

func (a *Alipay) QueryWithdrawal(ctx context.Context, request PayoutRequest) (PayoutResult, error) {
	if !validPayoutRequest(request) {
		return PayoutResult{}, ErrInvalidConfig
	}
	biz := map[string]any{
		"product_code": "TRANS_ACCOUNT_NO_PWD", "biz_scene": "DIRECT_TRANSFER", "out_biz_no": request.RequestID,
	}
	response, _, err := a.call(ctx, "alipay.fund.trans.common.query", biz, request.Now, "alipay_fund_trans_common_query_response")
	if err != nil {
		return PayoutResult{}, err
	}
	if response.Code != "10000" {
		outcome := "pending"
		if response.SubCode == "ORDER_NOT_EXIST" || response.SubCode == "ACQ.ORDER_NOT_EXIST" {
			outcome = "not_found"
		}
		return PayoutResult{Outcome: outcome, ErrorCode: firstNonEmpty(response.SubCode, response.Code)}, nil
	}
	if response.OutBizNo != request.RequestID || response.TransAmount != formatFen(request.AmountFen) || response.OrderID == "" {
		return PayoutResult{}, ErrInvalidResponse
	}
	result := PayoutResult{OperationReference: response.OrderID, ErrorCode: firstNonEmpty(response.ErrorCode, response.SubCode)}
	switch response.Status {
	case "SUCCESS":
		result.Outcome = "succeeded"
		result.OccurredAt = responseOccurredAt(response.PayDate, request.Now)
	case "FAIL":
		result.Outcome = "failed"
	case "DEALING":
		result.Outcome = "pending"
	default:
		result.Outcome = "pending"
	}
	return result, nil
}

func maskProviderID(id string) string {
	if len(id) <= 8 {
		return "****"
	}
	return id[:4] + strings.Repeat("*", len(id)-8) + id[len(id)-4:]
}

type apiResponse struct {
	Code, SubCode, TradeNo, OutTradeNo, RefundFee, FundChange string
	OutRequestNo, RefundStatus, RefundAmount, GmtRefundPay    string
	OutBizNo, OrderID, PayFundOrderID, Status, TransAmount    string
	PayDate, ErrorCode, FailReason                            string
	CertifyID, Passed                                         string
}

func (a *Alipay) call(ctx context.Context, method string, biz any, now time.Time, responseKey string) (apiResponse, json.RawMessage, error) {
	bizRaw, err := json.Marshal(biz)
	if err != nil {
		return apiResponse{}, nil, err
	}
	values := map[string]string{"app_id": a.appID, "method": method, "format": "JSON", "charset": "utf-8", "sign_type": "RSA2", "timestamp": now.In(time.FixedZone("CST", 8*60*60)).Format("2006-01-02 15:04:05"), "version": "1.0", "biz_content": string(bizRaw)}
	signature, err := signValues(a.privateKey, values)
	if err != nil {
		return apiResponse{}, nil, err
	}
	form := url.Values{}
	for key, value := range values {
		form.Set(key, value)
	}
	form.Set("sign", signature)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.gateway, bytes.NewBufferString(form.Encode()))
	if err != nil {
		return apiResponse{}, nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := a.httpClient.Do(req)
	if err != nil {
		return apiResponse{}, nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return apiResponse{}, nil, fmt.Errorf("%w: HTTP %d", ErrInvalidResponse, res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return apiResponse{}, nil, err
	}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(body, &envelope); err != nil {
		return apiResponse{}, nil, ErrInvalidResponse
	}
	raw, ok := envelope[responseKey]
	if !ok || len(raw) == 0 {
		return apiResponse{}, nil, ErrInvalidResponse
	}
	var signed string
	if err := json.Unmarshal(envelope["sign"], &signed); err != nil || signed == "" || verifyRaw(a.publicKey, raw, signed) != nil {
		return apiResponse{}, nil, ErrInvalidResponse
	}
	var wire struct {
		Code           string `json:"code"`
		SubCode        string `json:"sub_code"`
		TradeNo        string `json:"trade_no"`
		OutTradeNo     string `json:"out_trade_no"`
		RefundFee      string `json:"refund_fee"`
		FundChange     string `json:"fund_change"`
		OutRequestNo   string `json:"out_request_no"`
		RefundStatus   string `json:"refund_status"`
		RefundAmount   string `json:"refund_amount"`
		GmtRefundPay   string `json:"gmt_refund_pay"`
		OutBizNo       string `json:"out_biz_no"`
		OrderID        string `json:"order_id"`
		PayFundOrderID string `json:"pay_fund_order_id"`
		Status         string `json:"status"`
		TransAmount    string `json:"trans_amount"`
		PayDate        string `json:"pay_date"`
		ErrorCode      string `json:"error_code"`
		FailReason     string `json:"fail_reason"`
		CertifyID      string `json:"certify_id"`
		Passed         string `json:"passed"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return apiResponse{}, nil, ErrInvalidResponse
	}
	return apiResponse(wire), raw, nil
}

func validRefundRequest(r RefundRequest) bool {
	return r.OrderID > 0 && r.AmountFen > 0 && strings.TrimSpace(r.ProviderOrderID) != "" && len(r.RequestID) > 0 && len(r.RequestID) <= 64 && !r.Now.IsZero()
}

func validPayoutRequest(r PayoutRequest) bool {
	return r.WithdrawalID > 0 && r.AmountFen > 0 && strings.TrimSpace(r.ProviderUserID) == r.ProviderUserID && r.ProviderUserID != "" && len(r.ProviderUserID) <= 200 && len(r.RequestID) > 0 && len(r.RequestID) <= 64 && strings.TrimSpace(r.RequestID) == r.RequestID && !r.Now.IsZero()
}

func verifyRaw(key *rsa.PublicKey, raw []byte, signature string) error {
	decoded, err := base64.StdEncoding.DecodeString(signature)
	if err != nil {
		return err
	}
	hash := sha256.Sum256(raw)
	return rsa.VerifyPKCS1v15(key, crypto.SHA256, hash[:], decoded)
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return "UNKNOWN"
}
func responseOccurredAt(raw string, fallback time.Time) int64 {
	if parsed, err := time.ParseInLocation("2006-01-02 15:04:05", raw, time.FixedZone("CST", 8*60*60)); err == nil {
		return parsed.UnixMilli()
	}
	return fallback.UnixMilli()
}

func (a *Alipay) CreateAction(orderID int64, amountFen int64, subject, channel string, now time.Time, expiresAt int64) (Action, error) {
	if a == nil || orderID <= 0 || amountFen <= 0 || strings.TrimSpace(subject) == "" || (channel != "page" && channel != "wap") || expiresAt <= now.UnixMilli() {
		return Action{}, ErrInvalidConfig
	}
	method, product := "alipay.trade.page.pay", "FAST_INSTANT_TRADE_PAY"
	if channel == "wap" {
		method, product = "alipay.trade.wap.pay", "QUICK_WAP_WAY"
	}
	biz, _ := json.Marshal(map[string]any{
		"out_trade_no":    strconv.FormatInt(orderID, 10),
		"product_code":    product,
		"subject":         strings.TrimSpace(subject),
		"total_amount":    formatFen(amountFen),
		"timeout_express": timeoutMinutes(now, expiresAt),
	})
	values := map[string]string{
		"app_id": a.appID, "method": method, "format": "JSON", "charset": "utf-8",
		"sign_type": "RSA2", "timestamp": now.In(time.FixedZone("CST", 8*60*60)).Format("2006-01-02 15:04:05"),
		"version": "1.0", "notify_url": a.notifyURL, "biz_content": string(biz),
	}
	if a.returnURL != "" {
		values["return_url"] = a.returnURL
	}
	signature, err := signValues(a.privateKey, values)
	if err != nil {
		return Action{}, err
	}
	query := url.Values{}
	for key, value := range values {
		query.Set(key, value)
	}
	query.Set("sign", signature)
	return Action{Provider: "alipay", Type: "redirect", URL: a.gateway + "?" + query.Encode(), ExpiresAt: time.UnixMilli(expiresAt).UTC().Format(time.RFC3339)}, nil
}

func (a *Alipay) VerifyNotification(form url.Values) (Notification, error) {
	if a == nil || len(form) == 0 {
		return Notification{}, ErrInvalidNotification
	}
	values := make(map[string]string, len(form))
	for key, entries := range form {
		if len(entries) != 1 {
			return Notification{}, ErrInvalidNotification
		}
		values[key] = entries[0]
	}
	signature := values["sign"]
	if signature == "" || values["sign_type"] != "RSA2" {
		return Notification{}, ErrInvalidNotification
	}
	delete(values, "sign")
	delete(values, "sign_type")
	if err := verifyValues(a.publicKey, values, signature); err != nil {
		return Notification{}, ErrInvalidNotification
	}
	if values["app_id"] != a.appID || values["seller_id"] != a.sellerID || (values["trade_status"] != "TRADE_SUCCESS" && values["trade_status"] != "TRADE_FINISHED") {
		return Notification{}, ErrInvalidNotification
	}
	orderID, err := strconv.ParseInt(values["out_trade_no"], 10, 64)
	if err != nil || orderID <= 0 {
		return Notification{}, ErrInvalidNotification
	}
	amount, err := parseCNY(values["total_amount"])
	if err != nil {
		return Notification{}, ErrInvalidNotification
	}
	paidAt, err := time.ParseInLocation("2006-01-02 15:04:05", values["gmt_payment"], time.FixedZone("CST", 8*60*60))
	if err != nil || values["notify_id"] == "" || values["trade_no"] == "" {
		return Notification{}, ErrInvalidNotification
	}
	return Notification{EventID: values["notify_id"], ProviderOrderID: values["trade_no"], OrderID: orderID, AmountFen: amount, Currency: "CNY", TradeStatus: values["trade_status"], PaidAt: paidAt.UnixMilli()}, nil
}

func canonical(values map[string]string) string {
	keys := make([]string, 0, len(values))
	for key, value := range values {
		if value != "" {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, key := range keys {
		parts = append(parts, key+"="+values[key])
	}
	return strings.Join(parts, "&")
}

func signValues(key *rsa.PrivateKey, values map[string]string) (string, error) {
	hash := sha256.Sum256([]byte(canonical(values)))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, hash[:])
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(signature), nil
}

func verifyValues(key *rsa.PublicKey, values map[string]string, signature string) error {
	raw, err := base64.StdEncoding.DecodeString(signature)
	if err != nil {
		return err
	}
	hash := sha256.Sum256([]byte(canonical(values)))
	return rsa.VerifyPKCS1v15(key, crypto.SHA256, hash[:], raw)
}

func parsePrivateKey(raw string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(raw)))
	if block == nil {
		return nil, ErrInvalidConfig
	}
	if key, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return key, nil
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, ErrInvalidConfig
	}
	return key, nil
}

func parsePublicKey(raw string) (*rsa.PublicKey, error) {
	text := strings.TrimSpace(raw)
	block, _ := pem.Decode([]byte(text))
	if block == nil {
		decoded, err := base64.StdEncoding.DecodeString(text)
		if err != nil {
			return nil, err
		}
		block = &pem.Block{Bytes: decoded}
	}
	if key, err := x509.ParsePKCS1PublicKey(block.Bytes); err == nil {
		return key, nil
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(*rsa.PublicKey)
	if !ok {
		return nil, ErrInvalidConfig
	}
	return key, nil
}

func validHTTPS(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && u.Fragment == ""
}

func formatFen(fen int64) string { return fmt.Sprintf("%d.%02d", fen/100, fen%100) }

func parseCNY(raw string) (int64, error) {
	parts := strings.Split(raw, ".")
	if len(parts) > 2 || parts[0] == "" {
		return 0, ErrInvalidNotification
	}
	yuan, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || yuan < 0 {
		return 0, ErrInvalidNotification
	}
	cents := int64(0)
	if len(parts) == 2 {
		if len(parts[1]) == 0 || len(parts[1]) > 2 {
			return 0, ErrInvalidNotification
		}
		fraction := parts[1] + strings.Repeat("0", 2-len(parts[1]))
		cents, err = strconv.ParseInt(fraction, 10, 64)
		if err != nil {
			return 0, ErrInvalidNotification
		}
	}
	if yuan > (1<<63-1-cents)/100 {
		return 0, ErrInvalidNotification
	}
	return yuan*100 + cents, nil
}

func timeoutMinutes(now time.Time, expiresAt int64) string {
	minutes := int(time.Until(time.UnixMilli(expiresAt)).Minutes())
	if !now.IsZero() {
		minutes = int(time.UnixMilli(expiresAt).Sub(now).Minutes())
	}
	if minutes < 1 {
		minutes = 1
	}
	if minutes > 120 {
		minutes = 120
	}
	return strconv.Itoa(minutes) + "m"
}
