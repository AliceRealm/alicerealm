package payment

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"time"
)

const (
	IdentityPending  = "pending"
	IdentityVerified = "verified"
	IdentityRejected = "rejected"
)

type IdentityInitializeRequest struct {
	OuterOrderNo string
	BizCode      string
	UserName     string
	CertNo       string
	ReturnURL    string
	Now          time.Time
}

type IdentityResult struct {
	ProviderVerificationID string
	State                  string
}

func validIdentityInitializeRequest(request IdentityInitializeRequest) bool {
	if len(request.OuterOrderNo) != 32 || request.UserName == "" || strings.TrimSpace(request.UserName) != request.UserName ||
		len(request.CertNo) != 18 || strings.TrimSpace(request.CertNo) != request.CertNo || !validHTTPS(request.ReturnURL) || request.Now.IsZero() {
		return false
	}
	for _, char := range request.OuterOrderNo {
		if (char < '0' || char > '9') && (char < 'A' || char > 'Z') && (char < 'a' || char > 'z') {
			return false
		}
	}
	switch request.BizCode {
	case "FACE", "CERT_PHOTO", "CERT_PHOTO_FACE", "SMART_FACE":
		return true
	default:
		return false
	}
}

// InitializeIdentity sends private identity input directly to Alipay and
// returns only its opaque certify_id. Callers must never log or persist the
// request's legal name or identity-card number.
func (a *Alipay) InitializeIdentity(ctx context.Context, request IdentityInitializeRequest) (IdentityResult, error) {
	if a == nil || !validIdentityInitializeRequest(request) {
		return IdentityResult{}, ErrInvalidConfig
	}
	biz := map[string]any{
		"outer_order_no": request.OuterOrderNo,
		"biz_code":       request.BizCode,
		"identity_param": map[string]string{
			"identity_type": "CERT_INFO",
			"cert_type":     "IDENTITY_CARD",
			"cert_name":     request.UserName,
			"cert_no":       request.CertNo,
		},
		"merchant_config": map[string]string{"return_url": request.ReturnURL},
	}
	response, _, err := a.call(ctx, "alipay.user.certify.open.initialize", biz, request.Now, "alipay_user_certify_open_initialize_response")
	if err != nil {
		return IdentityResult{}, err
	}
	if response.Code != "10000" || response.CertifyID == "" || len(response.CertifyID) > 200 || strings.TrimSpace(response.CertifyID) != response.CertifyID {
		return IdentityResult{}, ErrInvalidResponse
	}
	return IdentityResult{ProviderVerificationID: response.CertifyID, State: IdentityPending}, nil
}

// IdentityAuthorizationURL signs the documented GET request used to start the
// Alipay identity flow. URL generation does not claim the user completed it.
func (a *Alipay) IdentityAuthorizationURL(providerVerificationID string, now time.Time) (string, error) {
	providerVerificationID = strings.TrimSpace(providerVerificationID)
	if a == nil || providerVerificationID == "" || len(providerVerificationID) > 200 || now.IsZero() {
		return "", ErrInvalidConfig
	}
	biz, err := json.Marshal(map[string]string{"certify_id": providerVerificationID})
	if err != nil {
		return "", err
	}
	values := map[string]string{
		"app_id": a.appID, "method": "alipay.user.certify.open.certify", "format": "JSON", "charset": "utf-8",
		"sign_type": "RSA2", "timestamp": now.In(time.FixedZone("CST", 8*60*60)).Format("2006-01-02 15:04:05"),
		"version": "1.0", "biz_content": string(biz),
	}
	signature, err := signValues(a.privateKey, values)
	if err != nil {
		return "", err
	}
	query := url.Values{}
	for key, value := range values {
		query.Set(key, value)
	}
	query.Set("sign", signature)
	return a.gateway + "?" + query.Encode(), nil
}

// QueryIdentity returns only the provider's pass/fail state. Provider identity
// and material detail fields are intentionally discarded.
func (a *Alipay) QueryIdentity(ctx context.Context, providerVerificationID string, now time.Time) (IdentityResult, error) {
	providerVerificationID = strings.TrimSpace(providerVerificationID)
	if a == nil || providerVerificationID == "" || len(providerVerificationID) > 200 || now.IsZero() {
		return IdentityResult{}, ErrInvalidConfig
	}
	response, _, err := a.call(ctx, "alipay.user.certify.open.query", map[string]string{"certify_id": providerVerificationID}, now, "alipay_user_certify_open_query_response")
	if err != nil {
		return IdentityResult{}, err
	}
	if response.Code != "10000" {
		return IdentityResult{}, ErrInvalidResponse
	}
	state := ""
	switch response.Passed {
	case "T":
		state = IdentityVerified
	case "F":
		state = IdentityRejected
	default:
		return IdentityResult{}, ErrInvalidResponse
	}
	return IdentityResult{ProviderVerificationID: providerVerificationID, State: state}, nil
}
