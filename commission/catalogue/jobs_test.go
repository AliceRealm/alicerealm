package catalogue

import (
	"context"
	"encoding/json"
	"strconv"
	"testing"
	"time"

	commissionpayment "eigenflux_server/commission/payment"

	"gorm.io/gorm"
)

type stagedRefundGateway struct{ refundCalls, queryCalls int }

func (g *stagedRefundGateway) Refund(context.Context, commissionpayment.RefundRequest) (commissionpayment.RefundResult, error) {
	g.refundCalls++
	return commissionpayment.RefundResult{Outcome: "pending", ErrorCode: "REFUND_NOT_CONFIRMED"}, nil
}

func (g *stagedRefundGateway) QueryRefund(_ context.Context, request commissionpayment.RefundRequest) (commissionpayment.RefundResult, error) {
	g.queryCalls++
	return commissionpayment.RefundResult{Outcome: "succeeded", EventID: "refund:" + request.RequestID, OccurredAt: request.Now.UnixMilli()}, nil
}

func seedLifecycleOrder(t *testing.T, service *HTTPService, id int64, state, paymentState string, due int64) orderRow {
	t.Helper()
	contract, err := json.Marshal(validInput("Lifecycle service"))
	if err != nil {
		t.Fatal(err)
	}
	now := service.store.now().UnixMilli()
	row := orderRow{OrderID: id, CommissionID: id + 100, CommissionRevision: 1, BuyerAgentID: 42, SellerAgentID: 41,
		Version: 3, State: state, Contract: contract, PriceFen: 100, PlatformFeeFen: 20, SellerNetFen: 80,
		Currency: "CNY", PaymentState: paymentState, PaymentProvider: "alipay", PaymentProviderOrderID: "trade-" + strconv.FormatInt(id, 10),
		PaymentDueAt: due, BuyerConfirmDueAt: due, DeliverySnapshotID: 99, CreatedAt: now - 1000, UpdatedAt: now - 1000}
	if err := service.store.db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func TestLifecycleWorkerExpiresPaymentsAndCompletesConfirmations(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	payment := seedLifecycleOrder(t, service, 9101, "pending_payment", "pending", now.Add(-time.Second).UnixMilli())
	confirmation := seedLifecycleOrder(t, service, 9102, "awaiting_buyer_confirmation", "paid", now.Add(-time.Second).UnixMilli())
	if count, err := service.store.ExpirePendingPayments(context.Background(), 10); err != nil || count != 1 {
		t.Fatalf("expire count=%d err=%v", count, err)
	}
	if count, err := service.store.CompleteExpiredConfirmations(context.Background(), 10); err != nil || count != 1 {
		t.Fatalf("complete count=%d err=%v", count, err)
	}
	var expired, completed orderRow
	if err := service.store.db.First(&expired, "order_id = ?", payment.OrderID).Error; err != nil {
		t.Fatal(err)
	}
	if err := service.store.db.First(&completed, "order_id = ?", confirmation.OrderID).Error; err != nil {
		t.Fatal(err)
	}
	if expired.State != "cancelled" || expired.Reason != "payment_expired" || expired.PaymentState != "pending" {
		t.Fatalf("expired = %#v", expired)
	}
	if completed.State != "completed" || completed.CompletionKind != "confirmation_timeout" || completed.SettlementState != "unmatured" {
		t.Fatalf("completed = %#v", completed)
	}
	balance, err := service.store.WalletBalance(context.Background(), completed.SellerAgentID)
	if err != nil || balance.TotalFen != 80 || balance.UnmaturedFen != 80 || balance.WithdrawableFen != 0 {
		t.Fatalf("balance=%#v err=%v", balance, err)
	}
}

func TestRefundJobQueriesUncertainResultBeforeConvergence(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	row := seedLifecycleOrder(t, service, 9201, "refund_pending", "refund_pending", 0)
	if err := service.store.db.Transaction(func(tx *gorm.DB) error { return service.store.enqueueRefund(tx, row, "late payment", now.UnixMilli()) }); err != nil {
		t.Fatal(err)
	}
	gateway := &stagedRefundGateway{}
	if count, err := service.store.ProcessRefundJobs(context.Background(), gateway, 10); err != nil || count != 1 {
		t.Fatalf("refund count=%d err=%v", count, err)
	}
	var pending refundJobRow
	if err := service.store.db.Where("order_id = ?", row.OrderID).First(&pending).Error; err != nil {
		t.Fatal(err)
	}
	if pending.State != "pending" || pending.Phase != "query" || gateway.refundCalls != 1 || gateway.queryCalls != 0 {
		t.Fatalf("pending=%#v gateway=%#v", pending, gateway)
	}
	now = now.Add(refundQueryDelay + time.Second)
	if count, err := service.store.ProcessRefundJobs(context.Background(), gateway, 10); err != nil || count != 1 {
		t.Fatalf("query count=%d err=%v", count, err)
	}
	var order orderRow
	if err := service.store.db.First(&order, "order_id = ?", row.OrderID).Error; err != nil {
		t.Fatal(err)
	}
	if err := service.store.db.Where("order_id = ?", row.OrderID).First(&pending).Error; err != nil {
		t.Fatal(err)
	}
	if order.State != "refunded" || order.PaymentState != "refunded" || pending.State != "succeeded" || gateway.queryCalls != 1 {
		t.Fatalf("order=%#v job=%#v gateway=%#v", order, pending, gateway)
	}
}
