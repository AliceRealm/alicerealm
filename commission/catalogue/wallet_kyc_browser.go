package catalogue

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/url"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const kycBrowserTTL = 10 * time.Minute

var ErrWalletKYCHandoffInvalid = errors.New("wallet KYC browser handoff is invalid or expired")

type KYCAuthorizationHandoff struct {
	VerificationID         int64  `json:"verification_id"`
	AuthorizationURL       string `json:"authorization_url"`
	AuthorizationExpiresAt int64  `json:"authorization_expires_at"`
}

// KYCLaunch contains the browser secret that exists only long enough to bind
// the provider callback to one browser. Callers must never log or persist it.
type KYCLaunch struct {
	AgentID, VerificationID int64
	ProviderReference       string
	BrowserSecret           string
	ExpiresAt               int64
}

type KYCCallback struct {
	AgentID, VerificationID int64
	ProviderReference       string
}

type walletKYCBrowserHandoffRow struct {
	HandoffID, VerificationID, AgentID, BindingID  int64
	TicketHash, StateHash, BrowserHash, Stage      string
	TicketExpiresAt, CallbackExpiresAt, ConsumedAt int64
	CreatedAt, UpdatedAt                           int64
}

func (walletKYCBrowserHandoffRow) TableName() string {
	return "commission_wallet_kyc_browser_handoffs"
}

func randomBrowserToken() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw), nil
}

func browserTokenHash(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func browserTokenHashEqual(left, right string) bool {
	return subtle.ConstantTimeCompare([]byte(left), []byte(right)) == 1
}

func validBrowserToken(value string) bool {
	if len(value) != 64 || strings.ToLower(value) != value {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func kycLaunchURL(publicOrigin, ticket string) (string, error) {
	origin, err := url.Parse(strings.TrimSpace(publicOrigin))
	if err != nil || origin.Scheme != "https" || origin.Host == "" || origin.User != nil || origin.RawQuery != "" || origin.Fragment != "" || (origin.Path != "" && origin.Path != "/") {
		return "", ErrWalletKYCHandoffInvalid
	}
	origin.Path = "/api/v1/public/wallet/kyc/launch"
	query := origin.Query()
	query.Set("ticket", ticket)
	origin.RawQuery = query.Encode()
	return origin.String(), nil
}

func normalizeKYCPublicOrigin(publicOrigin string) (string, error) {
	origin, err := url.Parse(strings.TrimSpace(publicOrigin))
	if err != nil || origin.Scheme != "https" || origin.Host == "" || origin.User != nil || origin.RawQuery != "" || origin.Fragment != "" || (origin.Path != "" && origin.Path != "/") {
		return "", ErrWalletKYCHandoffInvalid
	}
	origin.Path = ""
	return strings.TrimSuffix(origin.String(), "/"), nil
}

// IssueInitialKYCHandoff creates the first browser handoff and binds the
// callback state that was included in the provider's initialize request. Only
// SHA-256 digests of the random ticket and callback state are persisted.
func (s *Store) IssueInitialKYCHandoff(ctx context.Context, agentID, verificationID int64, publicOrigin, callbackState string) (KYCAuthorizationHandoff, error) {
	if !validBrowserToken(callbackState) {
		return KYCAuthorizationHandoff{}, ErrWalletKYCHandoffInvalid
	}
	return s.issueKYCHandoff(ctx, agentID, verificationID, publicOrigin, browserTokenHash(callbackState), false)
}

// IssueKYCHandoff creates a fresh launch ticket for an existing attempt. The
// provider return URL cannot be changed after initialization, so the new row
// reuses the existing callback-state digest without exposing the raw state.
func (s *Store) IssueKYCHandoff(ctx context.Context, agentID, verificationID int64, publicOrigin string) (KYCAuthorizationHandoff, error) {
	return s.issueKYCHandoff(ctx, agentID, verificationID, publicOrigin, "", true)
}

func (s *Store) issueKYCHandoff(ctx context.Context, agentID, verificationID int64, publicOrigin, stateHash string, requireExistingState bool) (KYCAuthorizationHandoff, error) {
	ticket, err := randomBrowserToken()
	if err != nil {
		return KYCAuthorizationHandoff{}, err
	}
	launchURL, err := kycLaunchURL(publicOrigin, ticket)
	if err != nil {
		return KYCAuthorizationHandoff{}, err
	}
	var out KYCAuthorizationHandoff
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var verification walletKYCRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("verification_id=? AND agent_id=?", verificationID, agentID).
			First(&verification).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrWalletKYCNotFound
			}
			return err
		}
		now := s.now()
		if (verification.State != "preparing" && verification.State != "pending") || verification.ExpiresAt <= now.UnixMilli() {
			return ErrOrderStateConflict
		}
		var binding walletBindingRow
		if err := tx.Where("binding_id=? AND agent_id=? AND state=?", verification.BindingID, agentID, "active").First(&binding).Error; err != nil {
			return ErrWalletKYCNotFound
		}
		if requireExistingState {
			var previous walletKYCBrowserHandoffRow
			if err := tx.Where("verification_id=? AND state_hash<>?", verificationID, "").Order("handoff_id DESC").First(&previous).Error; err != nil {
				return ErrWalletKYCHandoffInvalid
			}
			stateHash = previous.StateHash
		}
		if len(stateHash) != 64 {
			return ErrWalletKYCHandoffInvalid
		}
		if err := tx.Model(&walletKYCBrowserHandoffRow{}).
			Where("verification_id=? AND stage IN ?", verificationID, []string{"issued", "launched"}).
			Updates(map[string]any{"stage": "expired", "updated_at": now.UnixMilli()}).Error; err != nil {
			return err
		}
		expiresAt := now.Add(kycBrowserTTL).UnixMilli()
		if verification.ExpiresAt < expiresAt {
			expiresAt = verification.ExpiresAt
		}
		handoffID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		row := walletKYCBrowserHandoffRow{
			HandoffID: handoffID, VerificationID: verificationID, AgentID: agentID, BindingID: verification.BindingID,
			TicketHash: browserTokenHash(ticket), StateHash: stateHash, Stage: "issued", TicketExpiresAt: expiresAt,
			CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli(),
		}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		out = KYCAuthorizationHandoff{VerificationID: verificationID, AuthorizationURL: launchURL, AuthorizationExpiresAt: expiresAt}
		return nil
	})
	return out, err
}

// LaunchKYCHandoff consumes the URL ticket and mints a browser secret.
// Reopening the URL cannot start another provider flow.
func (s *Store) LaunchKYCHandoff(ctx context.Context, ticket string) (KYCLaunch, error) {
	if !validBrowserToken(ticket) {
		return KYCLaunch{}, ErrWalletKYCHandoffInvalid
	}
	browser, err := randomBrowserToken()
	if err != nil {
		return KYCLaunch{}, err
	}
	var out KYCLaunch
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var handoff walletKYCBrowserHandoffRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("ticket_hash=?", browserTokenHash(ticket)).First(&handoff).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrWalletKYCHandoffInvalid
			}
			return err
		}
		now := s.now().UnixMilli()
		if handoff.Stage != "issued" || handoff.TicketExpiresAt <= now || len(handoff.StateHash) != 64 {
			return ErrWalletKYCHandoffInvalid
		}
		var verification walletKYCRow
		if err := tx.Where("verification_id=? AND agent_id=? AND binding_id=?", handoff.VerificationID, handoff.AgentID, handoff.BindingID).First(&verification).Error; err != nil {
			return ErrWalletKYCHandoffInvalid
		}
		if (verification.State != "preparing" && verification.State != "pending") || verification.ExpiresAt <= now {
			return ErrWalletKYCHandoffInvalid
		}
		var activeBindings int64
		if err := tx.Model(&walletBindingRow{}).
			Where("binding_id=? AND agent_id=? AND state=?", handoff.BindingID, handoff.AgentID, "active").
			Count(&activeBindings).Error; err != nil {
			return err
		}
		if activeBindings != 1 {
			return ErrWalletKYCHandoffInvalid
		}
		expiresAt := s.now().Add(kycBrowserTTL).UnixMilli()
		if verification.ExpiresAt < expiresAt {
			expiresAt = verification.ExpiresAt
		}
		result := tx.Model(&walletKYCBrowserHandoffRow{}).
			Where("handoff_id=? AND stage=?", handoff.HandoffID, "issued").
			Updates(map[string]any{"browser_hash": browserTokenHash(browser), "stage": "launched", "callback_expires_at": expiresAt, "updated_at": now})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrWalletKYCHandoffInvalid
		}
		out = KYCLaunch{AgentID: handoff.AgentID, VerificationID: handoff.VerificationID, ProviderReference: verification.ProviderVerificationID, BrowserSecret: browser, ExpiresAt: expiresAt}
		return nil
	})
	return out, err
}

// ConsumeKYCCallback atomically accepts one callback from the same browser.
// Provider result payloads deliberately do not enter this persistence API.
func (s *Store) ConsumeKYCCallback(ctx context.Context, state, browser string) (KYCCallback, error) {
	if !validBrowserToken(state) || !validBrowserToken(browser) {
		return KYCCallback{}, ErrWalletKYCHandoffInvalid
	}
	var out KYCCallback
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var handoff walletKYCBrowserHandoffRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("state_hash=?", browserTokenHash(state)).First(&handoff).Error; err != nil {
			return ErrWalletKYCHandoffInvalid
		}
		now := s.now().UnixMilli()
		if handoff.Stage != "launched" || handoff.CallbackExpiresAt <= now || !browserTokenHashEqual(handoff.BrowserHash, browserTokenHash(browser)) {
			return ErrWalletKYCHandoffInvalid
		}
		var verification walletKYCRow
		if err := tx.Where("verification_id=? AND agent_id=? AND binding_id=?", handoff.VerificationID, handoff.AgentID, handoff.BindingID).First(&verification).Error; err != nil {
			return ErrWalletKYCHandoffInvalid
		}
		if (verification.State != "preparing" && verification.State != "pending") || verification.ExpiresAt <= now {
			return ErrWalletKYCHandoffInvalid
		}
		var activeBindings int64
		if err := tx.Model(&walletBindingRow{}).
			Where("binding_id=? AND agent_id=? AND state=?", handoff.BindingID, handoff.AgentID, "active").
			Count(&activeBindings).Error; err != nil {
			return err
		}
		if activeBindings != 1 {
			return ErrWalletKYCHandoffInvalid
		}
		result := tx.Model(&walletKYCBrowserHandoffRow{}).
			Where("handoff_id=? AND stage=?", handoff.HandoffID, "launched").
			Updates(map[string]any{"stage": "consumed", "consumed_at": now, "updated_at": now})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrWalletKYCHandoffInvalid
		}
		out = KYCCallback{AgentID: handoff.AgentID, VerificationID: handoff.VerificationID, ProviderReference: verification.ProviderVerificationID}
		return nil
	})
	return out, err
}
