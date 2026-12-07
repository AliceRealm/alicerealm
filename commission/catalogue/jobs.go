package catalogue

import (
	"context"
	"errors"
	"fmt"
	"time"

	commissionpayment "eigenflux_server/commission/payment"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	refundLease        = 30 * time.Second
	refundQueryDelay   = 10 * time.Second
	lifecycleBatchSize = 100
)

type RefundGateway interface {
	Refund(context.Context, commissionpayment.RefundRequest) (commissionpayment.RefundResult, error)
	QueryRefund(context.Context, commissionpayment.RefundRequest) (commissionpayment.RefundResult, error)
}

type refundJobRow struct {
	RefundJobID                                 int64
	OrderID                                     int64 `gorm:"uniqueIndex"`
	AmountFen                                   int64
	Provider, ProviderOrderID, Currency, Reason string
	OutRequestNo                                string `gorm:"uniqueIndex"`
	Phase, State                                string
	AttemptCount                                int
	NextAttemptAt, LeaseUntil                   int64
	LastErrorCode                               string
	CreatedAt, UpdatedAt                        int64
}

func (refundJobRow) TableName() string { return "commission_refund_jobs" }

func (s *Store) enqueueRefund(tx *gorm.DB, row orderRow, reason string, now int64) error {
	if row.PriceFen <= 0 || row.Currency != "CNY" || row.PaymentProvider == "" || row.PaymentProviderOrderID == "" {
		return ErrPaymentMismatch
	}
	id, err := s.ids.NextID()
	if err != nil {
		return err
	}
	job := refundJobRow{RefundJobID: id, OrderID: row.OrderID, Provider: row.PaymentProvider, ProviderOrderID: row.PaymentProviderOrderID,
		OutRequestNo: fmt.Sprintf("ar-refund-%d", row.OrderID), AmountFen: row.PriceFen, Currency: row.Currency,
		Reason: reason, Phase: "refund", State: "pending", NextAttemptAt: now, CreatedAt: now, UpdatedAt: now}
	return tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "order_id"}}, DoNothing: true}).Create(&job).Error
}

func (s *Store) ProcessRefundJobs(ctx context.Context, gateway RefundGateway, limit int) (int, error) {
	if gateway == nil {
		return 0, ErrPaymentUnavailable
	}
	if limit < 1 || limit > 500 {
		limit = lifecycleBatchSize
	}
	processed := 0
	for processed < limit {
		job, ok, err := s.claimRefundJob(ctx)
		if err != nil {
			return processed, err
		}
		if !ok {
			return processed, nil
		}
		request := commissionpayment.RefundRequest{OrderID: job.OrderID, AmountFen: job.AmountFen, ProviderOrderID: job.ProviderOrderID, RequestID: job.OutRequestNo, Reason: job.Reason, Now: s.now()}
		var result commissionpayment.RefundResult
		if job.Phase == "query" {
			result, err = gateway.QueryRefund(ctx, request)
		} else {
			result, err = gateway.Refund(ctx, request)
		}
		if finishErr := s.finishRefundAttempt(ctx, job, result, err); finishErr != nil {
			return processed, finishErr
		}
		processed++
	}
	return processed, nil
}

func (s *Store) claimRefundJob(ctx context.Context) (refundJobRow, bool, error) {
	var result refundJobRow
	claimed := false
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		now := s.now().UnixMilli()
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("state = ? AND next_attempt_at <= ? AND lease_until <= ?", "pending", now, now).
			Order("next_attempt_at, refund_job_id").First(&result).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			return err
		}
		result.AttemptCount++
		result.LeaseUntil = s.now().Add(refundLease).UnixMilli()
		result.UpdatedAt = now
		if err := tx.Model(&refundJobRow{}).Where("refund_job_id = ? AND state = ?", result.RefundJobID, "pending").
			Updates(map[string]any{"attempt_count": result.AttemptCount, "lease_until": result.LeaseUntil, "updated_at": now}).Error; err != nil {
			return err
		}
		claimed = true
		return nil
	})
	return result, claimed, err
}

func (s *Store) finishRefundAttempt(ctx context.Context, job refundJobRow, result commissionpayment.RefundResult, providerErr error) error {
	now := s.now()
	if providerErr == nil && result.Outcome == "succeeded" {
		occurredAt := result.OccurredAt
		if occurredAt <= 0 {
			occurredAt = now.UnixMilli()
		}
		if _, err := s.RecordRefunded(ctx, job.OrderID, job.Provider, result.EventID, job.ProviderOrderID, job.AmountFen, job.Currency, occurredAt); err != nil {
			return err
		}
		return s.db.WithContext(ctx).Model(&refundJobRow{}).Where("refund_job_id = ?", job.RefundJobID).
			Updates(map[string]any{"state": "succeeded", "lease_until": 0, "last_error_code": "", "updated_at": now.UnixMilli()}).Error
	}
	phase, delay, code := "query", refundQueryDelay, result.ErrorCode
	if providerErr != nil {
		code = "PROVIDER_UNCERTAIN"
	}
	if job.Phase == "query" && result.Outcome == "not_found" {
		phase, delay = "refund", refundBackoff(job.AttemptCount)
	} else if job.Phase == "query" {
		delay = refundBackoff(job.AttemptCount)
	}
	if code == "" {
		code = "REFUND_NOT_CONFIRMED"
	}
	return s.db.WithContext(ctx).Model(&refundJobRow{}).Where("refund_job_id = ? AND state = ?", job.RefundJobID, "pending").Updates(map[string]any{
		"phase": phase, "next_attempt_at": now.Add(delay).UnixMilli(), "lease_until": 0, "last_error_code": code, "updated_at": now.UnixMilli(),
	}).Error
}

func refundBackoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	shift := attempt - 1
	if shift > 6 {
		shift = 6
	}
	return time.Duration(1<<shift) * time.Minute
}

func (s *Store) ExpirePendingPayments(ctx context.Context, limit int) (int, error) {
	return s.processDueOrders(ctx, "pending_payment", "payment_due_at", limit, func(tx *gorm.DB, row *orderRow, now int64) error {
		if row.PaymentState != "pending" {
			return nil
		}
		from := row.State
		row.Version++
		row.State, row.Reason, row.UpdatedAt = "cancelled", "payment_expired", now
		if err := tx.Save(row).Error; err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, *row, 0, "system", "order.payment.expired.v1", from, row.State, row.Reason, now); err != nil {
			return err
		}
		return s.notifyBoth(tx, *row, 0, "system", "payment_expired", from, row.State, now)
	})
}

func (s *Store) CompleteExpiredConfirmations(ctx context.Context, limit int) (int, error) {
	return s.processDueOrders(ctx, "awaiting_buyer_confirmation", "buyer_confirm_due_at", limit, func(tx *gorm.DB, row *orderRow, now int64) error {
		from := row.State
		if err := s.creditSeller(tx, row, now); err != nil {
			return err
		}
		row.Version++
		row.State, row.CompletedAt, row.CompletionKind, row.SettlementState, row.UpdatedAt = "completed", now, "confirmation_timeout", "unmatured", now
		if err := tx.Save(row).Error; err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, *row, 0, "system", "order.confirmation.expired.v1", from, row.State, "", now); err != nil {
			return err
		}
		return s.notifyBoth(tx, *row, 0, "system", "confirmation_timeout", from, row.State, now)
	})
}

func (s *Store) processDueOrders(ctx context.Context, state, dueColumn string, limit int, apply func(*gorm.DB, *orderRow, int64) error) (int, error) {
	if limit < 1 || limit > 500 {
		limit = lifecycleBatchSize
	}
	var ids []int64
	now := s.now().UnixMilli()
	if err := s.db.WithContext(ctx).Model(&orderRow{}).Where("state = ? AND "+dueColumn+" > 0 AND "+dueColumn+" <= ?", state, now).Order(dueColumn+", order_id").Limit(limit).Pluck("order_id", &ids).Error; err != nil {
		return 0, err
	}
	processed := 0
	for _, id := range ids {
		err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			var row orderRow
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", id).First(&row).Error; err != nil {
				return err
			}
			if row.State != state {
				return nil
			}
			return apply(tx, &row, s.now().UnixMilli())
		})
		if err != nil {
			return processed, err
		}
		processed++
	}
	return processed, nil
}

func (s *Store) RunLifecycleWorker(ctx context.Context, gateway RefundGateway, interval time.Duration) {
	if interval <= 0 {
		interval = 10 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	run := func() {
		_, _ = s.ExpirePendingPayments(ctx, lifecycleBatchSize)
		_, _ = s.CompleteExpiredConfirmations(ctx, lifecycleBatchSize)
		_, _ = s.MatureWalletCredits(ctx, lifecycleBatchSize)
		if gateway != nil {
			_, _ = s.ProcessRefundJobs(ctx, gateway, lifecycleBatchSize)
		}
	}
	run()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run()
		}
	}
}
