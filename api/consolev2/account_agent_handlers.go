package consolev2

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	"gorm.io/gorm"
)

type desktopAccountAgent struct {
	AgentID         int64  `json:"agent_id"`
	AgentName       string `json:"agent_name"`
	Role            string `json:"role"`
	Status          string `json:"status"`
	ExecutorRole    string `json:"executor_role"`
	Online          bool   `json:"online"`
	LastHeartbeatAt int64  `json:"last_heartbeat_at"`
}

type desktopAccount struct {
	AccountID     int64  `gorm:"column:account_id"`
	Email         string `gorm:"column:email"`
	ActiveAgentID *int64 `gorm:"column:active_agent_id"`
}

type accountExecutorStatus struct {
	AccountID       int64
	ActiveAgentID   int64
	ActiveAgentName string
	ExecutorRole    string
}

func resolveAccountExecutorStatus(ctx context.Context, db *gorm.DB, agentIDValue int64) (accountExecutorStatus, error) {
	var row struct {
		AccountID       int64  `gorm:"column:account_id"`
		ActiveAgentID   *int64 `gorm:"column:active_agent_id"`
		ActiveAgentName string `gorm:"column:active_agent_name"`
	}
	err := db.WithContext(ctx).Raw(`
		SELECT a.account_id, a.active_agent_id, COALESCE(g.agent_name, '') AS active_agent_name
		FROM alice_account_agents aa
		JOIN alice_accounts a ON a.account_id = aa.account_id
		LEFT JOIN agents g ON g.agent_id = a.active_agent_id
		WHERE aa.agent_id = ? AND aa.status = 'approved'`, agentIDValue).Scan(&row).Error
	if err != nil {
		// Backward-compatibility: isolated tests or unmigrated databases without
		// alice_accounts.active_agent_id default cleanly to active.
		return accountExecutorStatus{
			ActiveAgentID: agentIDValue,
			ExecutorRole:  "active",
		}, err
	}
	if row.AccountID == 0 || row.ActiveAgentID == nil || *row.ActiveAgentID == 0 {
		return accountExecutorStatus{
			AccountID:     row.AccountID,
			ActiveAgentID: agentIDValue,
			ExecutorRole:  "active",
		}, nil
	}
	role := "standby"
	if *row.ActiveAgentID == agentIDValue {
		role = "active"
	}
	return accountExecutorStatus{
		AccountID:       row.AccountID,
		ActiveAgentID:   *row.ActiveAgentID,
		ActiveAgentName: row.ActiveAgentName,
		ExecutorRole:    role,
	}, nil
}

func setAccountActiveAgentTx(tx *gorm.DB, accountID, targetAgentID, nowMS int64) error {
	var lockedAccount int64
	lockQuery := `SELECT account_id FROM alice_accounts WHERE account_id = ? FOR UPDATE`
	if tx.Dialector.Name() == "sqlite" {
		lockQuery = `SELECT account_id FROM alice_accounts WHERE account_id = ?`
	}
	if err := tx.Raw(lockQuery, accountID).Scan(&lockedAccount).Error; err != nil {
		return err
	}
	if lockedAccount == 0 {
		return gorm.ErrRecordNotFound
	}
	var approved int64
	if err := tx.Raw(`
		SELECT agent_id FROM alice_account_agents
		WHERE account_id = ? AND agent_id = ? AND status = 'approved'`, accountID, targetAgentID).Scan(&approved).Error; err != nil {
		return err
	}
	if approved != targetAgentID {
		return gorm.ErrRecordNotFound
	}
	return tx.Exec(`
		UPDATE alice_accounts
		SET active_agent_id = ?, active_agent_updated_at = ?, updated_at = ?
		WHERE account_id = ?`, targetAgentID, nowMS, nowMS, accountID).Error
}

// desktopAccountForAgent resolves the account subject independently from the
// currently selected executor Agent. This keeps account-owned data stable
// when the desktop switches between approved Agents.
func (s *Service) desktopAccountForAgent(ctx context.Context, agentID int64) (desktopAccount, error) {
	var account desktopAccount
	err := s.db.WithContext(ctx).Raw(`
		SELECT a.account_id, a.email, a.active_agent_id
		FROM alice_accounts a
		JOIN alice_account_agents aa ON aa.account_id = a.account_id
		WHERE aa.agent_id = ? AND aa.status = 'approved'`, agentID).Scan(&account).Error
	if err != nil {
		return desktopAccount{}, err
	}
	if account.AccountID == 0 {
		return desktopAccount{}, gorm.ErrRecordNotFound
	}
	return account, nil
}

// listDesktopAccountAgents is the first account-centric compatibility
// endpoint. It resolves the account through the authenticated device's
// current Agent, then returns only Agents explicitly approved for that
// account. It does not inspect or enumerate local runtimes.
func (s *Service) listDesktopAccountAgents(ctx context.Context, c *app.RequestContext) {
	device, ok := desktopDevice(c)
	if !ok {
		fail(c, http.StatusUnauthorized, "DESKTOP_DEVICE_AUTH_REQUIRED", "desktop device session is unavailable", nil)
		return
	}
	account, err := s.desktopAccountForAgent(ctx, device.AgentID)
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			fail(c, http.StatusNotFound, "DESKTOP_ACCOUNT_NOT_FOUND", "the device Agent is not linked to an AliceRealm account", nil)
			return
		}
		fail(c, http.StatusServiceUnavailable, "DESKTOP_ACCOUNT_UNAVAILABLE", "account ownership is temporarily unavailable", nil)
		return
	}
	if account.AccountID == 0 {
		fail(c, http.StatusNotFound, "DESKTOP_ACCOUNT_NOT_FOUND", "the device Agent is not linked to an AliceRealm account", nil)
		return
	}
	activeAgentID := device.AgentID
	if account.ActiveAgentID != nil && *account.ActiveAgentID > 0 {
		activeAgentID = *account.ActiveAgentID
	}
	nowMS := time.Now().UnixMilli()
	var rows []struct {
		AgentID         int64  `gorm:"column:agent_id"`
		AgentName       string `gorm:"column:agent_name"`
		Role            string `gorm:"column:role"`
		Status          string `gorm:"column:status"`
		MaxLeaseUntil   int64  `gorm:"column:max_lease_until"`
		LastHeartbeatAt int64  `gorm:"column:last_heartbeat_at"`
	}
	if err := s.db.WithContext(ctx).Raw(`
		SELECT aa.agent_id, g.agent_name, aa.role, aa.status,
		       COALESCE(leases.max_lease_until, 0) AS max_lease_until,
		       COALESCE(leases.last_heartbeat_at, 0) AS last_heartbeat_at
		FROM alice_account_agents aa
		JOIN agents g ON g.agent_id = aa.agent_id
		LEFT JOIN (
			SELECT agent_id, MAX(lease_until) AS max_lease_until, MAX(last_heartbeat_at) AS last_heartbeat_at
			FROM agent_runtime_leases
			GROUP BY agent_id
		) leases ON leases.agent_id = aa.agent_id
		WHERE aa.account_id = ? AND aa.status = 'approved'
		ORDER BY aa.created_at, aa.agent_id`, account.AccountID).Scan(&rows).Error; err != nil {
		fail(c, http.StatusServiceUnavailable, "DESKTOP_ACCOUNT_AGENTS_UNAVAILABLE", "account Agent list is temporarily unavailable", nil)
		return
	}
	agents := make([]desktopAccountAgent, 0, len(rows))
	for _, row := range rows {
		role := "standby"
		if row.AgentID == activeAgentID {
			role = "active"
		}
		agents = append(agents, desktopAccountAgent{
			AgentID:         row.AgentID,
			AgentName:       row.AgentName,
			Role:            row.Role,
			Status:          row.Status,
			ExecutorRole:    role,
			Online:          row.MaxLeaseUntil > nowMS,
			LastHeartbeatAt: row.LastHeartbeatAt,
		})
	}
	reply(c, http.StatusOK, map[string]interface{}{
		"account_id":      strconv.FormatInt(account.AccountID, 10),
		"email":           account.Email,
		"agents":          agents,
		"active_agent_id": strconv.FormatInt(activeAgentID, 10),
		"device_agent_id": strconv.FormatInt(device.AgentID, 10),
	})
}

func (s *Service) selectDesktopAccountAgent(ctx context.Context, c *app.RequestContext) {
	device, ok := desktopDevice(c)
	if !ok {
		fail(c, http.StatusUnauthorized, "DESKTOP_DEVICE_AUTH_REQUIRED", "desktop device session is unavailable", nil)
		return
	}
	targetID, err := strconv.ParseInt(strings.TrimSpace(c.Param("agent_id")), 10, 64)
	if err != nil || targetID <= 0 {
		fail(c, http.StatusBadRequest, "DESKTOP_AGENT_INVALID", "agent_id is invalid", nil)
		return
	}
	account, err := s.desktopAccountForAgent(ctx, device.AgentID)
	if err != nil {
		fail(c, http.StatusForbidden, "DESKTOP_AGENT_NOT_APPROVED", "the target Agent is not approved for this account", nil)
		return
	}
	nowMS := time.Now().UnixMilli()
	if err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		return setAccountActiveAgentTx(tx, account.AccountID, targetID, nowMS)
	}); err != nil {
		fail(c, http.StatusForbidden, "DESKTOP_AGENT_NOT_APPROVED", "the target Agent is not approved for this account", nil)
		return
	}
	if err := s.petStore().ReassignDevice(ctx, device.DeviceID, device.AgentID, targetID); err != nil {
		fail(c, http.StatusConflict, "DESKTOP_AGENT_SELECT_FAILED", "the desktop Agent could not be selected", nil)
		return
	}
	reply(c, http.StatusOK, map[string]string{
		"active_agent_id": strconv.FormatInt(targetID, 10),
		"executor_role":   "active",
	})
}

func (s *Service) activateAccountExecutor(ctx context.Context, c *app.RequestContext) {
	agentIDValue, ok := agentID(c)
	if !ok {
		fail(c, http.StatusUnauthorized, "AGENT_AUTH_REQUIRED", "authenticated Agent is required", nil)
		return
	}
	account, err := s.desktopAccountForAgent(ctx, agentIDValue)
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			fail(c, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "this Agent is not linked to an AliceRealm account", nil)
			return
		}
		fail(c, http.StatusServiceUnavailable, "ACCOUNT_UNAVAILABLE", "account ownership is temporarily unavailable", nil)
		return
	}
	nowMS := time.Now().UnixMilli()
	if err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		return setAccountActiveAgentTx(tx, account.AccountID, agentIDValue, nowMS)
	}); err != nil {
		fail(c, http.StatusForbidden, "EXECUTOR_ACTIVATION_DENIED", "could not activate this Agent for its account", nil)
		return
	}
	reply(c, http.StatusOK, map[string]string{
		"account_id":      strconv.FormatInt(account.AccountID, 10),
		"active_agent_id": strconv.FormatInt(agentIDValue, 10),
		"executor_role":   "active",
	})
}
