package catalogue

import (
	"context"
	"errors"
	"testing"
	"time"
)

type stagedWithdrawalGateway struct {
	submitCalls, queryCalls int
	submit                  func(WithdrawalRequest) (WithdrawalProviderResult, error)
	query                   func(WithdrawalRequest) (WithdrawalProviderResult, error)
	requests                []WithdrawalRequest
}

func (g *stagedWithdrawalGateway) SubmitWithdrawal(_ context.Context, request WithdrawalRequest) (WithdrawalProviderResult, error) {
	g.submitCalls++
	g.requests = append(g.requests, request)
	return g.submit(request)
}

func (g *stagedWithdrawalGateway) QueryWithdrawal(_ context.Context, request WithdrawalRequest) (WithdrawalProviderResult, error) {
	g.queryCalls++
	g.requests = append(g.requests, request)
	return g.query(request)
}

func seedWithdrawableWallet(t *testing.T, service *HTTPService, now time.Time, amount int64) {
	t.Helper()
	account := walletAccountRow{AgentID: 41, TotalFen: amount, Currency: "CNY", UpdatedAt: now.UnixMilli()}
	if err := service.store.db.Create(&account).Error; err != nil {
		t.Fatal(err)
	}
	binding := walletBindingRow{
		BindingID: 901, AgentID: 41, Provider: "alipay", ProviderUserID: "2088000000000099",
		MaskedDisplay: "2088********0099", State: "active", KYCStatus: "verified",
		CoolingUntil: now.Add(-time.Hour).UnixMilli(), CreatedAt: now.Add(-48 * time.Hour).UnixMilli(), UpdatedAt: now.UnixMilli(),
	}
	if err := service.store.db.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
}

func createTestWithdrawal(t *testing.T, service *HTTPService, amount int64) Withdrawal {
	t.Helper()
	withdrawal, err := service.store.CreateWithdrawal(context.Background(), 41, amount, "withdraw-test-key")
	if err != nil {
		t.Fatal(err)
	}
	return withdrawal
}

func TestWithdrawalWorkerQueriesUncertainSubmissionBeforeSuccess(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 10, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	seedWithdrawableWallet(t, service, now, 1000)
	withdrawal := createTestWithdrawal(t, service, 400)
	gateway := &stagedWithdrawalGateway{
		submit: func(WithdrawalRequest) (WithdrawalProviderResult, error) {
			return WithdrawalProviderResult{}, errors.New("transport outcome unknown")
		},
		query: func(request WithdrawalRequest) (WithdrawalProviderResult, error) {
			return WithdrawalProviderResult{Outcome: "succeeded", OperationReference: "alipay-transfer-1", OccurredAt: request.Now.UnixMilli()}, nil
		},
	}

	if count, err := service.store.ProcessWithdrawalJobs(context.Background(), gateway, 10); err != nil || count != 1 {
		t.Fatalf("submit count=%d err=%v", count, err)
	}
	var pending withdrawalRow
	if err := service.store.db.First(&pending, "withdrawal_id=?", withdrawal.WithdrawalID).Error; err != nil {
		t.Fatal(err)
	}
	if pending.State != "unknown" || gateway.submitCalls != 1 || gateway.queryCalls != 0 {
		t.Fatalf("uncertain withdrawal=%#v gateway=%#v", pending, gateway)
	}
	balance, err := service.store.WalletBalance(context.Background(), 41)
	if err != nil || balance.ReservedFen != 400 || balance.WithdrawnFen != 0 || balance.WithdrawableFen != 600 {
		t.Fatalf("uncertain balance=%#v err=%v", balance, err)
	}
	if count, err := service.store.ProcessWithdrawalJobs(context.Background(), gateway, 10); err != nil || count != 0 {
		t.Fatalf("early query count=%d err=%v", count, err)
	}

	now = now.Add(withdrawalQueryDelay + time.Second)
	if count, err := service.store.ProcessWithdrawalJobs(context.Background(), gateway, 10); err != nil || count != 1 {
		t.Fatalf("query count=%d err=%v", count, err)
	}
	var succeeded withdrawalRow
	if err := service.store.db.First(&succeeded, "withdrawal_id=?", withdrawal.WithdrawalID).Error; err != nil {
		t.Fatal(err)
	}
	if succeeded.State != "succeeded" || succeeded.ProviderOperationReference != "alipay-transfer-1" || gateway.queryCalls != 1 {
		t.Fatalf("succeeded withdrawal=%#v gateway=%#v", succeeded, gateway)
	}
	balance, err = service.store.WalletBalance(context.Background(), 41)
	if err != nil || balance.ReservedFen != 0 || balance.WithdrawnFen != 400 || balance.WithdrawableFen != 600 {
		t.Fatalf("succeeded balance=%#v err=%v", balance, err)
	}
	if len(gateway.requests) != 2 || gateway.requests[0].RequestID != gateway.requests[1].RequestID || gateway.requests[0].ProviderUserID != "2088000000000099" {
		t.Fatalf("unstable provider requests=%#v", gateway.requests)
	}
}

func TestWithdrawalWorkerDefinitiveFailureReleasesReservation(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 10, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	seedWithdrawableWallet(t, service, now, 1000)
	withdrawal := createTestWithdrawal(t, service, 250)
	gateway := &stagedWithdrawalGateway{
		submit: func(WithdrawalRequest) (WithdrawalProviderResult, error) {
			return WithdrawalProviderResult{Outcome: "failed", ErrorCode: "PAYEE_REJECTED"}, nil
		},
		query: func(WithdrawalRequest) (WithdrawalProviderResult, error) {
			return WithdrawalProviderResult{}, errors.New("unexpected query")
		},
	}
	if count, err := service.store.ProcessWithdrawalJobs(context.Background(), gateway, 10); err != nil || count != 1 {
		t.Fatalf("failed count=%d err=%v", count, err)
	}
	var failed withdrawalRow
	if err := service.store.db.First(&failed, "withdrawal_id=?", withdrawal.WithdrawalID).Error; err != nil {
		t.Fatal(err)
	}
	if failed.State != "failed" || failed.LastErrorCode != "PAYEE_REJECTED" {
		t.Fatalf("failed withdrawal=%#v", failed)
	}
	balance, err := service.store.WalletBalance(context.Background(), 41)
	if err != nil || balance.ReservedFen != 0 || balance.WithdrawnFen != 0 || balance.WithdrawableFen != 1000 {
		t.Fatalf("failed balance=%#v err=%v", balance, err)
	}
}

func TestWithdrawalWorkerReusesRequestAfterConfirmedNotFound(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 10, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	seedWithdrawableWallet(t, service, now, 1000)
	createTestWithdrawal(t, service, 300)
	gateway := &stagedWithdrawalGateway{
		submit: func(WithdrawalRequest) (WithdrawalProviderResult, error) {
			return WithdrawalProviderResult{Outcome: "pending", OperationReference: "pending-transfer"}, nil
		},
		query: func(WithdrawalRequest) (WithdrawalProviderResult, error) {
			return WithdrawalProviderResult{Outcome: "not_found", ErrorCode: "TRANSFER_NOT_EXIST"}, nil
		},
	}
	if _, err := service.store.ProcessWithdrawalJobs(context.Background(), gateway, 1); err != nil {
		t.Fatal(err)
	}
	now = now.Add(withdrawalQueryDelay + time.Second)
	if _, err := service.store.ProcessWithdrawalJobs(context.Background(), gateway, 1); err != nil {
		t.Fatal(err)
	}
	now = now.Add(refundBackoff(2) + time.Second)
	if _, err := service.store.ProcessWithdrawalJobs(context.Background(), gateway, 1); err != nil {
		t.Fatal(err)
	}
	if gateway.submitCalls != 2 || gateway.queryCalls != 1 || len(gateway.requests) != 3 {
		t.Fatalf("gateway calls=%#v", gateway)
	}
	if gateway.requests[0].RequestID != gateway.requests[2].RequestID {
		t.Fatalf("request ID changed: %q != %q", gateway.requests[0].RequestID, gateway.requests[2].RequestID)
	}
}
