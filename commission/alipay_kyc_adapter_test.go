package main

import (
	"context"
	"testing"
	"time"

	"eigenflux_server/commission/catalogue"
	commissionpayment "eigenflux_server/commission/payment"
)

type fakeAlipayIdentityGateway struct {
	initializeRequest commissionpayment.IdentityInitializeRequest
	reference         string
	now               time.Time
	result            commissionpayment.IdentityResult
	url               string
}

func (f *fakeAlipayIdentityGateway) InitializeIdentity(_ context.Context, request commissionpayment.IdentityInitializeRequest) (commissionpayment.IdentityResult, error) {
	f.initializeRequest = request
	return f.result, nil
}

func (f *fakeAlipayIdentityGateway) IdentityAuthorizationURL(reference string, now time.Time) (string, error) {
	f.reference, f.now = reference, now
	return f.url, nil
}

func (f *fakeAlipayIdentityGateway) QueryIdentity(_ context.Context, reference string, now time.Time) (commissionpayment.IdentityResult, error) {
	f.reference, f.now = reference, now
	return f.result, nil
}

func TestAlipayKYCAdapterMapsOnlyRequiredProviderFields(t *testing.T) {
	now := time.Date(2026, time.December, 7, 12, 0, 0, 0, time.UTC)
	gateway := &fakeAlipayIdentityGateway{result: commissionpayment.IdentityResult{ProviderVerificationID: "certify-1", State: commissionpayment.IdentityPending}, url: "https://openapi.alipay.com/gateway.do?signed=1"}
	adapter := alipayKYCAdapter{gateway: gateway, bizCode: "CERT_PHOTO"}

	started, err := adapter.StartKYC(context.Background(), catalogue.KYCStartRequest{
		OuterOrderNo: "AR012345678901234567890123456789", UserName: "测试用户",
		CertNo: "11010119900101001X", ReturnURL: "https://commission.example/api/v1/public/wallet/kyc/callback?state=x", Now: now,
	})
	if err != nil || started.ProviderVerificationID != "certify-1" || started.State != "pending" {
		t.Fatalf("start = %#v, %v", started, err)
	}
	if gateway.initializeRequest.BizCode != "CERT_PHOTO" || gateway.initializeRequest.UserName != "测试用户" || gateway.initializeRequest.Now != now {
		t.Fatalf("initialize request = %#v", gateway.initializeRequest)
	}

	url, err := adapter.AuthorizationURL(context.Background(), "certify-1", now)
	if err != nil || url != gateway.url || gateway.reference != "certify-1" {
		t.Fatalf("authorization = %q, %v", url, err)
	}

	gateway.result.State = commissionpayment.IdentityVerified
	queried, err := adapter.QueryKYC(context.Background(), "certify-1", now)
	if err != nil || queried.ProviderVerificationID != "certify-1" || queried.State != "verified" {
		t.Fatalf("query = %#v, %v", queried, err)
	}
}
