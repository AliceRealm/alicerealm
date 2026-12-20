package catalogue

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	commissionpayment "eigenflux_server/commission/payment"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrPaymentMismatch    = errors.New("payment does not match the frozen order")
	ErrDeliveryMissing    = errors.New("delivery has no confirmed output files")
	ErrValidationDecision = errors.New("invalid delivery validation decision")
)

const (
	buyerConfirmationWindow = 72 * time.Hour
	walletMaturityWindow    = 7 * 24 * time.Hour
)

type paymentEventRow struct {
	PaymentEventID, OrderID                    int64
	Provider, ProviderEventID, ProviderOrderID string
	EventKind, Currency                        string
	AmountFen, OccurredAt, CreatedAt           int64
}

func (paymentEventRow) TableName() string { return "commission_payment_events" }

type walletAccountRow struct {
	AgentID                                                      int64 `gorm:"primaryKey"`
	TotalFen, UnmaturedFen, ReservedFen, WithdrawnFen, UpdatedAt int64
	Currency                                                     string
}

func (walletAccountRow) TableName() string { return "commission_wallet_accounts" }

type walletCreditRow struct {
	CreditID, OrderID, SellerAgentID int64
	GrossFen, PlatformFeeFen, NetFen int64
	Currency, State                  string
	MaturesAt, CreatedAt, UpdatedAt  int64
}

func (walletCreditRow) TableName() string { return "commission_wallet_credits" }

type WalletBalance struct {
	AgentID         int64  `json:"agent_id"`
	TotalFen        int64  `json:"total_fen"`
	UnmaturedFen    int64  `json:"unmatured_fen"`
	ReservedFen     int64  `json:"reserved_fen"`
	WithdrawnFen    int64  `json:"withdrawn_fen"`
	WithdrawableFen int64  `json:"withdrawable_fen"`
	Currency        string `json:"currency"`
}

func (s *Store) CreatePaymentAction(ctx context.Context, buyerID, orderID int64, channel, key string, create func(Order, string, time.Time) (commissionpayment.Action, error)) (commissionpayment.Action, error) {
	hash, _ := requestHash(map[string]any{"order_id": orderID, "channel": channel})
	var action commissionpayment.Action
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt orderReceiptRow
		if err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", buyerID, "order.payment", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash || receipt.OrderID != orderID {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &action)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var row orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		if row.BuyerAgentID != buyerID {
			return ErrOrderNotFound
		}
		now := s.now()
		if row.State != "pending_payment" || row.PaymentState != "pending" || row.PriceFen <= 0 || row.PaymentDueAt <= now.UnixMilli() {
			return ErrOrderStateConflict
		}
		order, err := orderFromRow(row)
		if err != nil {
			return err
		}
		action, err = create(order, channel, now)
		if err != nil {
			return err
		}
		if action.Provider != "alipay" || action.Type != "redirect" || action.URL == "" || action.ExpiresAt == "" {
			return ErrPaymentUnavailable
		}
		raw, err := json.Marshal(action)
		if err != nil {
			return err
		}
		return tx.Create(&orderReceiptRow{ActorAgentID: buyerID, Operation: "order.payment", IdempotencyKey: key, RequestHash: hash, OrderID: orderID, ResponseJSON: raw, CreatedAt: now.UnixMilli()}).Error
	})
	return action, err
}

// RecordPaymentSucceeded is the provider-convergence boundary. A provider
// adapter must verify its callback before calling this method; browser returns
// and payment-link generation must never call it.
func (s *Store) RecordPaymentSucceeded(ctx context.Context, orderID int64, provider, providerEventID, providerOrderID string, amountFen int64, currency string, occurredAt int64) (Order, error) {
	provider, providerEventID, providerOrderID = strings.TrimSpace(provider), strings.TrimSpace(providerEventID), strings.TrimSpace(providerOrderID)
	if provider == "" || providerEventID == "" || providerOrderID == "" || amountFen < 0 || currency != "CNY" || occurredAt <= 0 {
		return Order{}, ErrPaymentMismatch
	}
	var result Order
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var duplicate paymentEventRow
		if err := tx.Where("provider = ? AND provider_event_id = ?", provider, providerEventID).First(&duplicate).Error; err == nil {
			if duplicate.OrderID != orderID || duplicate.ProviderOrderID != providerOrderID || duplicate.AmountFen != amountFen || duplicate.Currency != currency || duplicate.EventKind != "paid" {
				return ErrPaymentMismatch
			}
			var row orderRow
			if err := tx.Where("order_id = ?", orderID).First(&row).Error; err != nil {
				return err
			}
			var err error
			result, err = orderFromRow(row)
			return err
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}

		var row orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		lateCancelled := row.State == "cancelled" && row.PaymentState == "pending"
		if (row.State != "pending_payment" && !lateCancelled) || row.PaymentState != "pending" || row.PriceFen != amountFen || row.Currency != currency {
			return ErrPaymentMismatch
		}
		if row.PaymentProviderOrderID != "" && (row.PaymentProvider != provider || row.PaymentProviderOrderID != providerOrderID) {
			return ErrPaymentMismatch
		}
		eventID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		if err := tx.Create(&paymentEventRow{PaymentEventID: eventID, OrderID: orderID, Provider: provider, ProviderEventID: providerEventID, ProviderOrderID: providerOrderID, EventKind: "paid", AmountFen: amountFen, Currency: currency, OccurredAt: occurredAt, CreatedAt: now}).Error; err != nil {
			return err
		}
		from := row.State
		row.Version++
		row.State, row.PaymentState = "in_progress", "paid"
		command := "payment_confirmed"
		if lateCancelled || s.now().UnixMilli() >= row.PaymentDueAt {
			row.State, row.PaymentState, row.RefundStartedAt = "refund_pending", "refund_pending", now
			command = "late_payment_refund_pending"
		}
		row.PaymentProvider, row.PaymentProviderOrderID = provider, providerOrderID
		row.PaidAt, row.UpdatedAt = occurredAt, now
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if row.State == "refund_pending" {
			if err := s.enqueueRefund(tx, row, "late_or_expired_payment", now); err != nil {
				return err
			}
		}
		if err := s.appendOrderEvent(tx, row, 0, "system", "order.payment.confirmed.v1", from, row.State, "", now); err != nil {
			return err
		}
		if err := s.notifyBoth(tx, row, 0, "system", command, from, row.State, now); err != nil {
			return err
		}
		result, err = orderFromRow(row)
		return err
	})
	return result, err
}

func (s *Store) BeginRefund(ctx context.Context, orderID int64, reason string) (Order, error) {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return Order{}, ErrOrderStateConflict
	}
	var result Order
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var row orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		if row.PaymentState != "paid" || (row.State != "in_progress" && row.State != "validating" && row.State != "awaiting_buyer_confirmation") {
			return ErrOrderStateConflict
		}
		from, now := row.State, s.now().UnixMilli()
		row.Version++
		row.State, row.PaymentState, row.RefundStartedAt, row.Reason, row.UpdatedAt = "refund_pending", "refund_pending", now, reason, now
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if err := s.enqueueRefund(tx, row, reason, now); err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, row, 0, "system", "order.refund.started.v1", from, row.State, reason, now); err != nil {
			return err
		}
		if err := s.notifyBoth(tx, row, 0, "system", "refund_started", from, row.State, now); err != nil {
			return err
		}
		var err error
		result, err = orderFromRow(row)
		return err
	})
	return result, err
}

func (s *Store) RecordRefunded(ctx context.Context, orderID int64, provider, providerEventID, providerOrderID string, amountFen int64, currency string, occurredAt int64) (Order, error) {
	provider, providerEventID, providerOrderID = strings.TrimSpace(provider), strings.TrimSpace(providerEventID), strings.TrimSpace(providerOrderID)
	if provider == "" || providerEventID == "" || providerOrderID == "" || amountFen < 0 || currency != "CNY" || occurredAt <= 0 {
		return Order{}, ErrPaymentMismatch
	}
	var result Order
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var duplicate paymentEventRow
		if err := tx.Where("provider = ? AND provider_event_id = ?", provider, providerEventID).First(&duplicate).Error; err == nil {
			if duplicate.OrderID != orderID || duplicate.EventKind != "refunded" || duplicate.ProviderOrderID != providerOrderID || duplicate.AmountFen != amountFen || duplicate.Currency != currency {
				return ErrPaymentMismatch
			}
			var row orderRow
			if err := tx.Where("order_id = ?", orderID).First(&row).Error; err != nil {
				return err
			}
			var err error
			result, err = orderFromRow(row)
			return err
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var row orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		if row.State != "refund_pending" || row.PaymentState != "refund_pending" || row.PaymentProvider != provider || row.PaymentProviderOrderID != providerOrderID || row.PriceFen != amountFen || row.Currency != currency {
			return ErrPaymentMismatch
		}
		eventID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now, from := s.now().UnixMilli(), row.State
		if err := tx.Create(&paymentEventRow{PaymentEventID: eventID, OrderID: orderID, Provider: provider, ProviderEventID: providerEventID, ProviderOrderID: providerOrderID, EventKind: "refunded", AmountFen: amountFen, Currency: currency, OccurredAt: occurredAt, CreatedAt: now}).Error; err != nil {
			return err
		}
		row.Version++
		row.State, row.PaymentState, row.RefundedAt, row.UpdatedAt = "refunded", "refunded", occurredAt, now
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if err := s.enqueueStatisticsIfStream(tx, row.CommissionID, now); err != nil {
			return err
		}
		if err := s.reverseWalletCredit(tx, &row, now); err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, row, 0, "system", "order.refund.completed.v1", from, row.State, "", now); err != nil {
			return err
		}
		if err := s.notifyBoth(tx, row, 0, "system", "refund_completed", from, row.State, now); err != nil {
			return err
		}
		var convertErr error
		result, convertErr = orderFromRow(row)
		return convertErr
	})
	return result, err
}

func (s *Store) DeliverOrder(ctx context.Context, sellerID, orderID, expectedVersion int64, key string) (Order, error) {
	return s.versionedLifecycleMutation(ctx, sellerID, orderID, expectedVersion, "deliver", key, func(tx *gorm.DB, row *orderRow, now int64) (string, string, error) {
		if sellerID != row.SellerAgentID || row.State != "in_progress" {
			return "", "", ErrOrderStateConflict
		}
		var outputs int64
		if err := tx.Model(&workspaceSnapshotEntryRow{}).Where("snapshot_id = ? AND file_role = ?", row.CurrentSnapshotID, "output").Count(&outputs).Error; err != nil {
			return "", "", err
		}
		if outputs == 0 {
			return "", "", ErrDeliveryMissing
		}
		row.DeliverySnapshotID, row.DeliveredAt = row.CurrentSnapshotID, now
		return "seller", "validating", nil
	})
}

func (s *Store) ResolveDeliveryValidation(ctx context.Context, orderID int64, decision, reason string) (Order, error) {
	decision, reason = strings.TrimSpace(decision), strings.TrimSpace(reason)
	if decision != "pass" && decision != "fail" {
		return Order{}, ErrValidationDecision
	}
	var result Order
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var row orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		if row.State != "validating" {
			return ErrOrderStateConflict
		}
		if decision == "fail" && reason == "" {
			return ErrValidationDecision
		}
		from, now := row.State, s.now().UnixMilli()
		row.Version++
		if decision == "pass" {
			row.State = "awaiting_buyer_confirmation"
			row.BuyerConfirmDueAt = s.now().Add(buyerConfirmationWindow).UnixMilli()
		} else {
			row.State, row.Reason = "in_progress", reason
			row.DeliverySnapshotID, row.DeliveredAt = 0, 0
		}
		row.UpdatedAt = now
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, row, 0, "system", "order.validation."+decision+"ed.v1", from, row.State, reason, now); err != nil {
			return err
		}
		if err := s.notifyBoth(tx, row, 0, "system", "validation_"+decision, from, row.State, now); err != nil {
			return err
		}
		var err error
		result, err = orderFromRow(row)
		return err
	})
	return result, err
}

func (s *Store) CompleteOrder(ctx context.Context, buyerID, orderID, expectedVersion int64, key string) (Order, error) {
	return s.versionedLifecycleMutation(ctx, buyerID, orderID, expectedVersion, "complete", key, func(tx *gorm.DB, row *orderRow, now int64) (string, string, error) {
		if buyerID != row.BuyerAgentID || row.State != "awaiting_buyer_confirmation" || row.DeliverySnapshotID <= 0 {
			return "", "", ErrOrderStateConflict
		}
		if err := s.creditSeller(tx, row, now); err != nil {
			return "", "", err
		}
		row.CompletedAt, row.CompletionKind, row.SettlementState = now, "buyer_confirmed", "unmatured"
		return "buyer", "completed", nil
	})
}

func (s *Store) versionedLifecycleMutation(ctx context.Context, actorID, orderID, expectedVersion int64, operation, key string, apply func(*gorm.DB, *orderRow, int64) (string, string, error)) (Order, error) {
	hash, _ := requestHash(map[string]any{"order_id": orderID, "expected_version": expectedVersion})
	var result Order
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt orderReceiptRow
		if err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", actorID, "order."+operation, key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash || receipt.OrderID != orderID {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var row orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		if actorID != row.BuyerAgentID && actorID != row.SellerAgentID {
			return ErrOrderNotFound
		}
		if row.Version != expectedVersion {
			return ErrOrderVersionConflict
		}
		from, now := row.State, s.now().UnixMilli()
		role, to, err := apply(tx, &row, now)
		if err != nil {
			return err
		}
		row.Version++
		row.State, row.UpdatedAt = to, now
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if operation == "complete" {
			if err := s.enqueueStatisticsIfStream(tx, row.CommissionID, now); err != nil {
				return err
			}
		}
		if err := s.appendOrderEvent(tx, row, actorID, role, "order.state.changed.v1", from, to, "", now); err != nil {
			return err
		}
		if err := s.notifyBoth(tx, row, actorID, role, operation, from, to, now); err != nil {
			return err
		}
		result, err = orderFromRow(row)
		if err != nil {
			return err
		}
		raw, _ := json.Marshal(result)
		return tx.Create(&orderReceiptRow{ActorAgentID: actorID, Operation: "order." + operation, IdempotencyKey: key, RequestHash: hash, OrderID: orderID, ResponseJSON: raw, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) notifyBoth(tx *gorm.DB, row orderRow, actorID int64, actorRole, command, from, to string, now int64) error {
	for _, recipient := range []struct {
		id   int64
		role string
	}{{row.BuyerAgentID, "buyer"}, {row.SellerAgentID, "seller"}} {
		if err := s.enqueueOrderNotice(tx, row, recipient.id, recipient.role, actorID, actorRole, command, from, to, now); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) creditSeller(tx *gorm.DB, row *orderRow, now int64) error {
	creditID, err := s.ids.NextID()
	if err != nil {
		return err
	}
	credit := walletCreditRow{CreditID: creditID, OrderID: row.OrderID, SellerAgentID: row.SellerAgentID, GrossFen: row.PriceFen, PlatformFeeFen: row.PlatformFeeFen, NetFen: row.SellerNetFen, Currency: row.Currency, State: "unmatured", MaturesAt: s.now().Add(walletMaturityWindow).UnixMilli(), CreatedAt: now, UpdatedAt: now}
	if err := tx.Create(&credit).Error; err != nil {
		return err
	}
	account := walletAccountRow{AgentID: row.SellerAgentID, Currency: "CNY", UpdatedAt: now}
	if err := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "agent_id"}}, DoNothing: true}).Create(&account).Error; err != nil {
		return err
	}
	return tx.Model(&walletAccountRow{}).Where("agent_id = ?", row.SellerAgentID).Updates(map[string]any{
		"total_fen":     gorm.Expr("total_fen + ?", row.SellerNetFen),
		"unmatured_fen": gorm.Expr("unmatured_fen + ?", row.SellerNetFen),
		"updated_at":    now,
	}).Error
}

func (s *Store) reverseWalletCredit(tx *gorm.DB, row *orderRow, now int64) error {
	var credit walletCreditRow
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", row.OrderID).First(&credit).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return err
	}
	if credit.State == "reversed" {
		return nil
	}
	if credit.State == "matured" {
		return ErrOrderStateConflict
	}
	if err := tx.Model(&walletCreditRow{}).Where("credit_id = ? AND state = ?", credit.CreditID, "unmatured").Updates(map[string]any{"state": "reversed", "updated_at": now}).Error; err != nil {
		return err
	}
	if err := tx.Model(&walletAccountRow{}).Where("agent_id = ? AND total_fen >= ? AND unmatured_fen >= ?", row.SellerAgentID, credit.NetFen, credit.NetFen).Updates(map[string]any{
		"total_fen":     gorm.Expr("total_fen - ?", credit.NetFen),
		"unmatured_fen": gorm.Expr("unmatured_fen - ?", credit.NetFen),
		"updated_at":    now,
	}).Error; err != nil {
		return err
	}
	row.SettlementState = "reversed"
	return tx.Model(&orderRow{}).Where("order_id = ?", row.OrderID).Update("settlement_state", "reversed").Error
}

func (s *Store) MatureWalletCredits(ctx context.Context, limit int) (int, error) {
	if limit < 1 || limit > 500 {
		limit = 100
	}
	matured := 0
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var rows []walletCreditRow
		now := s.now().UnixMilli()
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).Where("state = ? AND matures_at <= ?", "unmatured", now).Order("credit_id").Limit(limit).Find(&rows).Error; err != nil {
			return err
		}
		for _, credit := range rows {
			if err := tx.Model(&walletCreditRow{}).Where("credit_id = ? AND state = ?", credit.CreditID, "unmatured").Updates(map[string]any{"state": "matured", "updated_at": now}).Error; err != nil {
				return err
			}
			if err := tx.Model(&walletAccountRow{}).Where("agent_id = ? AND unmatured_fen >= ?", credit.SellerAgentID, credit.NetFen).Updates(map[string]any{"unmatured_fen": gorm.Expr("unmatured_fen - ?", credit.NetFen), "updated_at": now}).Error; err != nil {
				return err
			}
			if err := tx.Model(&orderRow{}).Where("order_id = ? AND settlement_state = ?", credit.OrderID, "unmatured").Update("settlement_state", "matured").Error; err != nil {
				return err
			}
			matured++
		}
		return nil
	})
	return matured, err
}

func (s *Store) WalletBalance(ctx context.Context, agentID int64) (WalletBalance, error) {
	var row walletAccountRow
	if err := s.db.WithContext(ctx).Where("agent_id = ?", agentID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return WalletBalance{AgentID: agentID, Currency: "CNY"}, nil
		}
		return WalletBalance{}, err
	}
	withdrawable := row.TotalFen - row.UnmaturedFen - row.ReservedFen - row.WithdrawnFen
	if withdrawable < 0 {
		withdrawable = 0
	}
	return WalletBalance{AgentID: agentID, TotalFen: row.TotalFen, UnmaturedFen: row.UnmaturedFen, ReservedFen: row.ReservedFen, WithdrawnFen: row.WithdrawnFen, WithdrawableFen: withdrawable, Currency: row.Currency}, nil
}
