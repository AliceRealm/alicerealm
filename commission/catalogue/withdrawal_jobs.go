package catalogue

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	withdrawalLease      = 30 * time.Second
	withdrawalQueryDelay = 10 * time.Second
)

type withdrawalJobRow struct {
	PayoutJobID               int64
	WithdrawalID              int64  `gorm:"uniqueIndex"`
	RequestID                 string `gorm:"uniqueIndex"`
	Phase                     string
	State                     string
	AttemptCount              int
	NextAttemptAt, LeaseUntil int64
	LastErrorCode             string
	CreatedAt, UpdatedAt      int64
}

func (withdrawalJobRow) TableName() string { return "commission_withdrawal_jobs" }

func (s *Store) ProcessWithdrawalJobs(ctx context.Context, gateway WithdrawalGateway, limit int) (int, error) {
	if gateway == nil {
		return 0, ErrPaymentUnavailable
	}
	if limit < 1 || limit > 500 {
		limit = lifecycleBatchSize
	}
	processed := 0
	for processed < limit {
		job, ok, err := s.claimWithdrawalJob(ctx)
		if err != nil {
			return processed, err
		}
		if !ok {
			return processed, nil
		}
		withdrawal, binding, err := s.withdrawalJobContext(ctx, job.WithdrawalID)
		if err != nil {
			return processed, err
		}
		request := WithdrawalRequest{
			WithdrawalID: withdrawal.WithdrawalID, AmountFen: withdrawal.AmountFen,
			ProviderUserID: binding.ProviderUserID, RequestID: job.RequestID,
			ProviderOperationReference: withdrawal.ProviderOperationReference, Now: s.now(),
		}
		var result WithdrawalProviderResult
		if job.Phase == "query" {
			result, err = gateway.QueryWithdrawal(ctx, request)
		} else {
			result, err = gateway.SubmitWithdrawal(ctx, request)
		}
		if finishErr := s.finishWithdrawalAttempt(ctx, job, result, err); finishErr != nil {
			return processed, finishErr
		}
		processed++
	}
	return processed, nil
}

func (s *Store) claimWithdrawalJob(ctx context.Context) (withdrawalJobRow, bool, error) {
	var result withdrawalJobRow
	claimed := false
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		now := s.now().UnixMilli()
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("state=? AND next_attempt_at<=? AND lease_until<=?", "pending", now, now).
			Order("next_attempt_at, payout_job_id").First(&result).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			return err
		}
		result.AttemptCount++
		result.LeaseUntil = s.now().Add(withdrawalLease).UnixMilli()
		result.UpdatedAt = now
		updated := tx.Model(&withdrawalJobRow{}).
			Where("payout_job_id=? AND state=? AND lease_until<=?", result.PayoutJobID, "pending", now).
			Updates(map[string]any{"attempt_count": result.AttemptCount, "lease_until": result.LeaseUntil, "updated_at": now})
		if updated.Error != nil {
			return updated.Error
		}
		if updated.RowsAffected != 1 {
			return nil
		}
		claimed = true
		return nil
	})
	return result, claimed, err
}

func (s *Store) withdrawalJobContext(ctx context.Context, withdrawalID int64) (withdrawalRow, walletBindingRow, error) {
	var withdrawal withdrawalRow
	if err := s.db.WithContext(ctx).Where("withdrawal_id=?", withdrawalID).First(&withdrawal).Error; err != nil {
		return withdrawalRow{}, walletBindingRow{}, err
	}
	var binding walletBindingRow
	if err := s.db.WithContext(ctx).Where("binding_id=? AND agent_id=?", withdrawal.BindingID, withdrawal.AgentID).First(&binding).Error; err != nil {
		return withdrawalRow{}, walletBindingRow{}, err
	}
	if withdrawal.Currency != "CNY" || withdrawal.Provider != "alipay" || binding.Provider != "alipay" || binding.ProviderUserID == "" {
		return withdrawalRow{}, walletBindingRow{}, ErrOrderStateConflict
	}
	return withdrawal, binding, nil
}

func (s *Store) finishWithdrawalAttempt(ctx context.Context, claimed withdrawalJobRow, result WithdrawalProviderResult, providerErr error) error {
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var job withdrawalJobRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("payout_job_id=?", claimed.PayoutJobID).First(&job).Error; err != nil {
			return err
		}
		if job.State != "pending" || job.LeaseUntil != claimed.LeaseUntil {
			return nil
		}
		var withdrawal withdrawalRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("withdrawal_id=?", job.WithdrawalID).First(&withdrawal).Error; err != nil {
			return err
		}
		if withdrawal.State == "succeeded" || withdrawal.State == "failed" {
			terminal := withdrawal.State
			return tx.Model(&withdrawalJobRow{}).Where("payout_job_id=?", job.PayoutJobID).
				Updates(map[string]any{"state": terminal, "lease_until": 0, "updated_at": s.now().UnixMilli()}).Error
		}
		now := s.now()
		operationReference := withdrawal.ProviderOperationReference
		if result.OperationReference != "" {
			operationReference = result.OperationReference
		}

		if providerErr == nil && result.Outcome == "succeeded" && operationReference != "" {
			settledAt := result.OccurredAt
			if settledAt <= 0 {
				settledAt = now.UnixMilli()
			}
			account := tx.Model(&walletAccountRow{}).
				Where("agent_id=? AND reserved_fen>=?", withdrawal.AgentID, withdrawal.AmountFen).
				Updates(map[string]any{
					"reserved_fen":  gorm.Expr("reserved_fen - ?", withdrawal.AmountFen),
					"withdrawn_fen": gorm.Expr("withdrawn_fen + ?", withdrawal.AmountFen),
					"updated_at":    now.UnixMilli(),
				})
			if account.Error != nil {
				return account.Error
			}
			if account.RowsAffected != 1 {
				return ErrWalletInsufficient
			}
			if err := tx.Model(&withdrawalRow{}).Where("withdrawal_id=?", withdrawal.WithdrawalID).Updates(map[string]any{
				"state": "succeeded", "provider_operation_reference": operationReference,
				"last_error_code": "", "settled_at": settledAt, "updated_at": now.UnixMilli(),
			}).Error; err != nil {
				return err
			}
			return tx.Model(&withdrawalJobRow{}).Where("payout_job_id=?", job.PayoutJobID).Updates(map[string]any{
				"state": "succeeded", "lease_until": 0, "last_error_code": "", "updated_at": now.UnixMilli(),
			}).Error
		}

		if providerErr == nil && result.Outcome == "failed" {
			code := result.ErrorCode
			if code == "" {
				code = "PAYOUT_REJECTED"
			}
			account := tx.Model(&walletAccountRow{}).
				Where("agent_id=? AND reserved_fen>=?", withdrawal.AgentID, withdrawal.AmountFen).
				Updates(map[string]any{"reserved_fen": gorm.Expr("reserved_fen - ?", withdrawal.AmountFen), "updated_at": now.UnixMilli()})
			if account.Error != nil {
				return account.Error
			}
			if account.RowsAffected != 1 {
				return ErrWalletInsufficient
			}
			if err := tx.Model(&withdrawalRow{}).Where("withdrawal_id=?", withdrawal.WithdrawalID).Updates(map[string]any{
				"state": "failed", "provider_operation_reference": operationReference,
				"last_error_code": code, "updated_at": now.UnixMilli(),
			}).Error; err != nil {
				return err
			}
			return tx.Model(&withdrawalJobRow{}).Where("payout_job_id=?", job.PayoutJobID).Updates(map[string]any{
				"state": "failed", "lease_until": 0, "last_error_code": code, "updated_at": now.UnixMilli(),
			}).Error
		}

		phase := "query"
		delay := withdrawalQueryDelay
		code := result.ErrorCode
		withdrawalState := withdrawal.State
		if providerErr != nil {
			withdrawalState = "unknown"
			code = "PROVIDER_UNCERTAIN"
		} else if result.Outcome == "not_found" && job.Phase == "query" {
			phase = "transfer"
			delay = refundBackoff(job.AttemptCount)
			withdrawalState = "unknown"
		} else if result.Outcome != "pending" {
			withdrawalState = "unknown"
			code = "PAYOUT_NOT_CONFIRMED"
		}
		if job.Phase == "query" && phase == "query" {
			delay = refundBackoff(job.AttemptCount)
		}
		if code == "" {
			code = "PAYOUT_NOT_CONFIRMED"
		}
		if err := tx.Model(&withdrawalRow{}).Where("withdrawal_id=?", withdrawal.WithdrawalID).Updates(map[string]any{
			"state": withdrawalState, "provider_operation_reference": operationReference,
			"last_error_code": code, "updated_at": now.UnixMilli(),
		}).Error; err != nil {
			return err
		}
		return tx.Model(&withdrawalJobRow{}).Where("payout_job_id=?", job.PayoutJobID).Updates(map[string]any{
			"phase": phase, "next_attempt_at": now.Add(delay).UnixMilli(), "lease_until": 0,
			"last_error_code": code, "updated_at": now.UnixMilli(),
		}).Error
	})
}

func (s *Store) RunWithdrawalWorker(ctx context.Context, gateway WithdrawalGateway, interval time.Duration) {
	if gateway == nil {
		return
	}
	if interval <= 0 {
		interval = 10 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	run := func() { _, _ = s.ProcessWithdrawalJobs(ctx, gateway, lifecycleBatchSize) }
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
