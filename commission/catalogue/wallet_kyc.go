package catalogue

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const kycAttemptTTL = 2 * time.Hour

var ErrWalletKYCNotFound = errors.New("wallet KYC verification not found")

type KYCProviderResult struct {
	ProviderVerificationID, State, AuthorizationURL string
	AuthorizationExpiresAt                          int64
}

type KYCStartRequest struct {
	UserName, CertNo, OuterOrderNo, ReturnURL string
	Now                                       time.Time
}

type KYCProvider interface {
	StartKYC(context.Context, KYCStartRequest) (KYCProviderResult, error)
	AuthorizationURL(context.Context, string, time.Time) (string, error)
	QueryKYC(context.Context, string, time.Time) (KYCProviderResult, error)
}
type WalletKYC struct {
	VerificationID         int64  `json:"verification_id"`
	BindingID              int64  `json:"binding_id"`
	State                  string `json:"state"`
	ExpiresAt              int64  `json:"expires_at"`
	VerifiedAt             int64  `json:"verified_at"`
	AuthorizationURL       string `json:"authorization_url,omitempty"`
	AuthorizationExpiresAt int64  `json:"authorization_expires_at,omitempty"`
}
type walletKYCRow struct {
	VerificationID                                                      int64 `gorm:"primaryKey"`
	AgentID, BindingID                                                  int64
	Provider, ProviderVerificationID, State                             string
	ExpiresAt, AuthorizationExpiresAt, VerifiedAt, CreatedAt, UpdatedAt int64
}

func (walletKYCRow) TableName() string { return "commission_wallet_kyc_verifications" }
func validKYCIdentity(name, cert string) bool {
	if name == "" || strings.TrimSpace(name) != name || len(cert) != 18 || !utf8.ValidString(name) || utf8.RuneCountInString(name) > 128 {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return false
		}
	}
	for i, r := range cert {
		if (r < '0' || r > '9') && !(i == 17 && r == 'X') {
			return false
		}
	}
	return true
}
func kycFromRow(r walletKYCRow) WalletKYC {
	return WalletKYC{VerificationID: r.VerificationID, BindingID: r.BindingID, State: r.State, ExpiresAt: r.ExpiresAt, VerifiedAt: r.VerifiedAt}
}
func (s *Store) CurrentKYC(ctx context.Context, agentID int64) (WalletKYC, error) {
	binding, err := s.WalletBinding(ctx, agentID)
	if err != nil {
		return WalletKYC{}, err
	}
	if binding == nil {
		return WalletKYC{}, ErrWalletBindingRequired
	}
	var row walletKYCRow
	err = s.db.WithContext(ctx).Where("agent_id=? AND binding_id=?", agentID, binding.BindingID).Order("verification_id DESC").First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return WalletKYC{BindingID: binding.BindingID, State: "not_assessed"}, nil
	}
	if err != nil {
		return WalletKYC{}, err
	}
	if (row.State == "preparing" || row.State == "pending") && row.ExpiresAt <= s.now().UnixMilli() {
		now := s.now().UnixMilli()
		err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			result := tx.Model(&walletKYCRow{}).
				Where("verification_id=? AND state IN ?", row.VerificationID, []string{"preparing", "pending"}).
				Updates(map[string]any{"state": "expired", "updated_at": now})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected == 0 {
				return nil
			}
			return tx.Model(&walletBindingRow{}).
				Where("binding_id=? AND kyc_status IN ?", row.BindingID, []string{"preparing", "pending"}).
				Updates(map[string]any{"kyc_status": "expired", "updated_at": now}).Error
		})
		if err != nil {
			return WalletKYC{}, err
		}
		row.State = "expired"
		row.UpdatedAt = now
	}
	return kycFromRow(row), nil
}
func (s *Store) SaveKYCStart(ctx context.Context, agentID int64, key string, result KYCProviderResult) (WalletKYC, error) {
	hash, _ := requestHash(struct {
		ProviderVerificationID string `json:"provider_verification_id"`
		State                  string `json:"state"`
	}{result.ProviderVerificationID, result.State})
	var out WalletKYC
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt walletReceiptRow
		if err := tx.Where("agent_id=? AND operation=? AND idempotency_key=?", agentID, "wallet.kyc.start", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &out)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var binding walletBindingRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("agent_id=? AND state=?", agentID, "active").First(&binding).Error; err != nil {
			return ErrWalletBindingRequired
		}
		if result.ProviderVerificationID == "" || result.State != "pending" {
			return ErrOrderStateConflict
		}
		now := s.now()
		if err := tx.Model(&walletKYCRow{}).
			Where("binding_id=? AND state IN ?", binding.BindingID, []string{"preparing", "pending"}).
			Updates(map[string]any{"state": "expired", "updated_at": now.UnixMilli()}).Error; err != nil {
			return err
		}
		id, err := s.ids.NextID()
		if err != nil {
			return err
		}
		row := walletKYCRow{VerificationID: id, AgentID: agentID, BindingID: binding.BindingID, Provider: "alipay", ProviderVerificationID: result.ProviderVerificationID, State: "pending", ExpiresAt: now.Add(kycAttemptTTL).UnixMilli(), AuthorizationExpiresAt: result.AuthorizationExpiresAt, CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli()}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if err := tx.Model(&walletBindingRow{}).Where("binding_id=?", binding.BindingID).Updates(map[string]any{"kyc_status": "pending", "updated_at": now.UnixMilli()}).Error; err != nil {
			return err
		}
		out = kycFromRow(row)
		out.AuthorizationURL = result.AuthorizationURL
		out.AuthorizationExpiresAt = result.AuthorizationExpiresAt
		raw, err := json.Marshal(out)
		if err != nil {
			return err
		}
		return tx.Create(&walletReceiptRow{AgentID: agentID, Operation: "wallet.kyc.start", IdempotencyKey: key, RequestHash: hash, ResponseJSON: raw, CreatedAt: now.UnixMilli()}).Error
	})
	return out, err
}

func (s *Store) KYCProviderReference(ctx context.Context, agentID, verificationID int64) (string, error) {
	var row walletKYCRow
	err := s.db.WithContext(ctx).
		Joins("JOIN commission_wallet_bindings binding ON binding.binding_id = commission_wallet_kyc_verifications.binding_id").
		Where("commission_wallet_kyc_verifications.verification_id=? AND commission_wallet_kyc_verifications.agent_id=?", verificationID, agentID).
		Where("binding.agent_id=? AND binding.state=?", agentID, "active").
		First(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return "", ErrWalletKYCNotFound
		}
		return "", err
	}
	if row.State != "preparing" && row.State != "pending" {
		return "", ErrOrderStateConflict
	}
	if row.ExpiresAt <= s.now().UnixMilli() {
		_, err = s.ApplyKYCResult(ctx, agentID, verificationID, KYCProviderResult{
			ProviderVerificationID: row.ProviderVerificationID,
			State:                  "expired",
		})
		if err != nil {
			return "", err
		}
		return "", ErrOrderStateConflict
	}
	return row.ProviderVerificationID, nil
}

// ApplyKYCResult advances an owned attempt using an authoritative provider
// result. Identity input and callback authorization never enter this method and
// therefore cannot be persisted by the state transition.
func (s *Store) ApplyKYCResult(ctx context.Context, agentID, verificationID int64, result KYCProviderResult) (WalletKYC, error) {
	var out WalletKYC
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var row walletKYCRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("verification_id=? AND agent_id=?", verificationID, agentID).
			First(&row).Error; err != nil {
			return err
		}
		if row.ProviderVerificationID != result.ProviderVerificationID {
			return ErrOrderStateConflict
		}
		if row.State != "preparing" && row.State != "pending" {
			if row.State == result.State {
				out = kycFromRow(row)
				return nil
			}
			return ErrOrderStateConflict
		}
		now := s.now()
		if row.ExpiresAt <= now.UnixMilli() {
			result.State = "expired"
		}
		switch result.State {
		case "pending", "verified", "rejected", "failed", "expired":
		default:
			return ErrOrderStateConflict
		}
		updates := map[string]any{"state": result.State, "updated_at": now.UnixMilli()}
		if result.AuthorizationExpiresAt > 0 {
			updates["authorization_expires_at"] = result.AuthorizationExpiresAt
		}
		if result.State == "verified" {
			updates["verified_at"] = now.UnixMilli()
			row.VerifiedAt = now.UnixMilli()
		}
		if err := tx.Model(&walletKYCRow{}).Where("verification_id=?", row.VerificationID).Updates(updates).Error; err != nil {
			return err
		}
		bindingUpdate := tx.Model(&walletBindingRow{}).
			Where("binding_id=? AND agent_id=? AND state=?", row.BindingID, agentID, "active").
			Updates(map[string]any{"kyc_status": result.State, "updated_at": now.UnixMilli()})
		if bindingUpdate.Error != nil {
			return bindingUpdate.Error
		}
		if bindingUpdate.RowsAffected != 1 {
			return ErrOrderStateConflict
		}
		row.State = result.State
		row.UpdatedAt = now.UnixMilli()
		row.AuthorizationExpiresAt = result.AuthorizationExpiresAt
		out = kycFromRow(row)
		out.AuthorizationURL = result.AuthorizationURL
		out.AuthorizationExpiresAt = result.AuthorizationExpiresAt
		return nil
	})
	return out, err
}
