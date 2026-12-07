package main

import (
	"context"
	"time"

	"eigenflux_server/commission/catalogue"
	commissionpayment "eigenflux_server/commission/payment"
)

type alipayIdentityGateway interface {
	InitializeIdentity(context.Context, commissionpayment.IdentityInitializeRequest) (commissionpayment.IdentityResult, error)
	IdentityAuthorizationURL(string, time.Time) (string, error)
	QueryIdentity(context.Context, string, time.Time) (commissionpayment.IdentityResult, error)
}

type alipayKYCAdapter struct {
	gateway alipayIdentityGateway
	bizCode string
}

func (a alipayKYCAdapter) StartKYC(ctx context.Context, request catalogue.KYCStartRequest) (catalogue.KYCProviderResult, error) {
	result, err := a.gateway.InitializeIdentity(ctx, commissionpayment.IdentityInitializeRequest{
		OuterOrderNo: request.OuterOrderNo,
		BizCode:      a.bizCode,
		UserName:     request.UserName,
		CertNo:       request.CertNo,
		ReturnURL:    request.ReturnURL,
		Now:          request.Now,
	})
	return catalogue.KYCProviderResult{ProviderVerificationID: result.ProviderVerificationID, State: result.State}, err
}

func (a alipayKYCAdapter) AuthorizationURL(_ context.Context, providerVerificationID string, now time.Time) (string, error) {
	return a.gateway.IdentityAuthorizationURL(providerVerificationID, now)
}

func (a alipayKYCAdapter) QueryKYC(ctx context.Context, providerVerificationID string, now time.Time) (catalogue.KYCProviderResult, error) {
	result, err := a.gateway.QueryIdentity(ctx, providerVerificationID, now)
	return catalogue.KYCProviderResult{ProviderVerificationID: result.ProviderVerificationID, State: result.State}, err
}
