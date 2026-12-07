package catalogue

import (
	"context"
	"crypto/sha256"
	commissionpayment "eigenflux_server/commission/payment"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrWalletBindingRequired    = errors.New("wallet binding required")
	ErrWalletKYCRequired        = errors.New("wallet KYC required")
	ErrWalletCooling            = errors.New("wallet binding cooling period")
	ErrWalletInsufficient       = errors.New("insufficient withdrawable balance")
	ErrWalletWithdrawalNotFound = errors.New("wallet withdrawal not found")
)

const walletBindingCooling = 24 * time.Hour
const payoutAuthorizationTTL = 10 * time.Minute

type PayoutAccount = commissionpayment.PayoutAccount

type PayoutGateway interface {
	VerifyAuthorization(context.Context, string) (PayoutAccount, error)
}

// WithdrawalGateway is intentionally separate from PayoutGateway. Verifying
// an Alipay account does not prove that the deployment can submit or reconcile
// money transfers.
type WithdrawalGateway interface {
	SubmitWithdrawal(context.Context, commissionpayment.PayoutRequest) (commissionpayment.PayoutResult, error)
	QueryWithdrawal(context.Context, commissionpayment.PayoutRequest) (commissionpayment.PayoutResult, error)
}

type WithdrawalRequest = commissionpayment.PayoutRequest
type WithdrawalProviderResult = commissionpayment.PayoutResult

type WalletBinding struct {
	BindingID     int64  `json:"binding_id"`
	Provider      string `json:"provider"`
	MaskedDisplay string `json:"masked_display"`
	State         string `json:"state"`
	KYCStatus     string `json:"kyc_status"`
	CoolingUntil  int64  `json:"cooling_until"`
	CreatedAt     int64  `json:"created_at"`
	UpdatedAt     int64  `json:"updated_at"`
}

type walletBindingRow struct {
	BindingID, AgentID                                        int64
	Provider, ProviderUserID, MaskedDisplay, State, KYCStatus string
	CoolingUntil, CreatedAt, UpdatedAt                        int64
}

type payoutAuthorizationRow struct {
	AuthorizationHash                       string `gorm:"primaryKey"`
	AgentID                                 int64
	Provider, ProviderUserID, MaskedDisplay string
	ExpiresAt, CreatedAt                    int64
}

func (payoutAuthorizationRow) TableName() string { return "commission_payout_authorizations" }

func (walletBindingRow) TableName() string { return "commission_wallet_bindings" }

type Withdrawal struct {
	WithdrawalID               int64  `json:"withdrawal_id"`
	AmountFen                  int64  `json:"amount_fen"`
	Currency                   string `json:"currency"`
	State                      string `json:"state"`
	Provider                   string `json:"provider"`
	ProviderOperationReference string `json:"provider_operation_reference,omitempty"`
	LastErrorCode              string `json:"last_error_code,omitempty"`
	CreatedAt                  int64  `json:"created_at"`
	UpdatedAt                  int64  `json:"updated_at"`
	SettledAt                  int64  `json:"settled_at,omitempty"`
}
type withdrawalRow struct {
	WithdrawalID, AgentID, BindingID, AmountFen                          int64
	Currency, State, Provider, ProviderOperationReference, LastErrorCode string
	CreatedAt, UpdatedAt, SettledAt                                      int64
}

func (withdrawalRow) TableName() string { return "commission_wallet_withdrawals" }

type walletReceiptRow struct {
	AgentID                   int64  `gorm:"primaryKey"`
	Operation, IdempotencyKey string `gorm:"primaryKey"`
	RequestHash               string
	ResponseJSON              json.RawMessage `gorm:"type:jsonb"`
	CreatedAt                 int64
}

func (walletReceiptRow) TableName() string { return "commission_wallet_mutation_receipts" }

func bindingFromRow(r walletBindingRow) WalletBinding {
	return WalletBinding{BindingID: r.BindingID, Provider: r.Provider, MaskedDisplay: r.MaskedDisplay, State: r.State, KYCStatus: r.KYCStatus, CoolingUntil: r.CoolingUntil, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}
func withdrawalFromRow(r withdrawalRow) Withdrawal {
	return Withdrawal{WithdrawalID: r.WithdrawalID, AmountFen: r.AmountFen, Currency: r.Currency, State: r.State, Provider: r.Provider, ProviderOperationReference: r.ProviderOperationReference, LastErrorCode: r.LastErrorCode, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, SettledAt: r.SettledAt}
}

func (s *Store) WalletBinding(ctx context.Context, agentID int64) (*WalletBinding, error) {
	var row walletBindingRow
	if err := s.db.WithContext(ctx).Where("agent_id = ? AND state = ?", agentID, "active").First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	b := bindingFromRow(row)
	return &b, nil
}

func authorizationDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}
func (s *Store) RememberPayoutAuthorization(ctx context.Context, agentID int64, authorization string, account PayoutAccount) error {
	if authorization == "" || account.ProviderUserID == "" || account.MaskedDisplay == "" {
		return ErrOrderStateConflict
	}
	now := s.now()
	row := payoutAuthorizationRow{AuthorizationHash: authorizationDigest(authorization), AgentID: agentID, Provider: "alipay", ProviderUserID: account.ProviderUserID, MaskedDisplay: account.MaskedDisplay, ExpiresAt: now.Add(payoutAuthorizationTTL).UnixMilli(), CreatedAt: now.UnixMilli()}
	return s.db.WithContext(ctx).Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "authorization_hash"}}, DoUpdates: clause.AssignmentColumns([]string{"provider_user_id", "masked_display", "expires_at"})}).Create(&row).Error
}
func (s *Store) PayoutAuthorization(ctx context.Context, agentID int64, authorization string) (PayoutAccount, error) {
	var row payoutAuthorizationRow
	err := s.db.WithContext(ctx).Where("authorization_hash=? AND agent_id=? AND expires_at>?", authorizationDigest(authorization), agentID, s.now().UnixMilli()).First(&row).Error
	if err != nil {
		return PayoutAccount{}, err
	}
	return PayoutAccount{ProviderUserID: row.ProviderUserID, MaskedDisplay: row.MaskedDisplay}, nil
}

func (s *Store) BindWallet(ctx context.Context, agentID int64, key string, account PayoutAccount) (WalletBinding, error) {
	hash, _ := requestHash(account)
	var result WalletBinding
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt walletReceiptRow
		if err := tx.Where("agent_id=? AND operation=? AND idempotency_key=?", agentID, "wallet.bind", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if account.ProviderUserID == "" || account.MaskedDisplay == "" {
			return ErrOrderStateConflict
		}
		now := s.now()
		var active walletBindingRow
		if err := tx.Where("agent_id=? AND state=?", agentID, "active").First(&active).Error; err == nil && active.ProviderUserID == account.ProviderUserID {
			result = bindingFromRow(active)
			raw, _ := json.Marshal(result)
			return tx.Create(&walletReceiptRow{AgentID: agentID, Operation: "wallet.bind", IdempotencyKey: key, RequestHash: hash, ResponseJSON: raw, CreatedAt: now.UnixMilli()}).Error
		} else if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := tx.Model(&walletBindingRow{}).Where("agent_id=? AND state=?", agentID, "active").Updates(map[string]any{"state": "superseded", "updated_at": now.UnixMilli()}).Error; err != nil {
			return err
		}
		id, err := s.ids.NextID()
		if err != nil {
			return err
		}
		row := walletBindingRow{BindingID: id, AgentID: agentID, Provider: "alipay", ProviderUserID: account.ProviderUserID, MaskedDisplay: account.MaskedDisplay, State: "active", KYCStatus: "not_assessed", CoolingUntil: now.Add(walletBindingCooling).UnixMilli(), CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli()}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		result = bindingFromRow(row)
		raw, _ := json.Marshal(result)
		return tx.Create(&walletReceiptRow{AgentID: agentID, Operation: "wallet.bind", IdempotencyKey: key, RequestHash: hash, ResponseJSON: raw, CreatedAt: now.UnixMilli()}).Error
	})
	return result, err
}

func (s *Store) CreateWithdrawal(ctx context.Context, agentID, amount int64, key string) (Withdrawal, error) {
	hash, _ := requestHash(map[string]int64{"amount_fen": amount})
	var result Withdrawal
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt walletReceiptRow
		if err := tx.Where("agent_id=? AND operation=? AND idempotency_key=?", agentID, "wallet.withdraw", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var binding walletBindingRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("agent_id=? AND state=?", agentID, "active").First(&binding).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrWalletBindingRequired
			}
			return err
		}
		now := s.now().UnixMilli()
		if binding.KYCStatus != "verified" {
			return ErrWalletKYCRequired
		}
		if binding.CoolingUntil > now {
			return ErrWalletCooling
		}
		if amount <= 0 {
			return ErrOrderStateConflict
		}
		var account walletAccountRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("agent_id=?", agentID).First(&account).Error; err != nil {
			return ErrWalletInsufficient
		}
		available := account.TotalFen - account.UnmaturedFen - account.ReservedFen - account.WithdrawnFen
		if available < amount {
			return ErrWalletInsufficient
		}
		id, err := s.ids.NextID()
		if err != nil {
			return err
		}
		row := withdrawalRow{WithdrawalID: id, AgentID: agentID, BindingID: binding.BindingID, AmountFen: amount, Currency: "CNY", State: "pending", Provider: "alipay", CreatedAt: now, UpdatedAt: now}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		jobID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		job := withdrawalJobRow{
			PayoutJobID: jobID, WithdrawalID: id, RequestID: "ar-withdrawal-" + strconv.FormatInt(id, 10),
			Phase: "transfer", State: "pending", NextAttemptAt: now, CreatedAt: now, UpdatedAt: now,
		}
		if err := tx.Create(&job).Error; err != nil {
			return err
		}
		if err := tx.Model(&walletAccountRow{}).Where("agent_id=?", agentID).Updates(map[string]any{"reserved_fen": gorm.Expr("reserved_fen + ?", amount), "updated_at": now}).Error; err != nil {
			return err
		}
		result = withdrawalFromRow(row)
		raw, _ := json.Marshal(result)
		return tx.Create(&walletReceiptRow{AgentID: agentID, Operation: "wallet.withdraw", IdempotencyKey: key, RequestHash: hash, ResponseJSON: raw, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) ListWithdrawals(ctx context.Context, agentID, cursor int64, limit int) ([]Withdrawal, int64, error) {
	if limit < 1 || limit > 100 {
		limit = 20
	}
	q := s.db.WithContext(ctx).Where("agent_id=?", agentID).Order("withdrawal_id DESC").Limit(limit + 1)
	if cursor > 0 {
		q = q.Where("withdrawal_id < ?", cursor)
	}
	var rows []withdrawalRow
	if err := q.Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	next := int64(0)
	if len(rows) > limit {
		next = rows[limit-1].WithdrawalID
		rows = rows[:limit]
	}
	out := make([]Withdrawal, 0, len(rows))
	for _, r := range rows {
		out = append(out, withdrawalFromRow(r))
	}
	return out, next, nil
}

func (s *Store) GetWithdrawal(ctx context.Context, agentID, withdrawalID int64) (Withdrawal, error) {
	var row withdrawalRow
	if err := s.db.WithContext(ctx).Where("withdrawal_id=? AND agent_id=?", withdrawalID, agentID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return Withdrawal{}, ErrWalletWithdrawalNotFound
		}
		return Withdrawal{}, err
	}
	return withdrawalFromRow(row), nil
}
