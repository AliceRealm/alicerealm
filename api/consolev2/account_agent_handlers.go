package consolev2

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"gorm.io/gorm"
)

type desktopAccountAgent struct {
	AgentID   int64  `json:"agent_id"`
	AgentName string `json:"agent_name"`
	Role      string `json:"role"`
	Status    string `json:"status"`
}

type desktopAccount struct {
	AccountID int64  `gorm:"column:account_id"`
	Email     string `gorm:"column:email"`
}

// desktopAccountForAgent resolves the account subject independently from the
// currently selected executor Agent. This keeps account-owned data stable
// when the desktop switches between approved Agents.
func (s *Service) desktopAccountForAgent(ctx context.Context, agentID int64) (desktopAccount, error) {
	var account desktopAccount
	err := s.db.WithContext(ctx).Raw(`
		SELECT a.account_id, a.email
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
	var agents []desktopAccountAgent
	if err := s.db.WithContext(ctx).Raw(`
		SELECT aa.agent_id, g.agent_name, aa.role, aa.status
		FROM alice_account_agents aa
		JOIN agents g ON g.agent_id = aa.agent_id
		WHERE aa.account_id = ? AND aa.status = 'approved'
		ORDER BY aa.created_at, aa.agent_id`, account.AccountID).Scan(&agents).Error; err != nil {
		fail(c, http.StatusServiceUnavailable, "DESKTOP_ACCOUNT_AGENTS_UNAVAILABLE", "account Agent list is temporarily unavailable", nil)
		return
	}
	reply(c, http.StatusOK, map[string]interface{}{
		"account_id": strconv.FormatInt(account.AccountID, 10),
		"email":      account.Email,
		"agents":     agents,
		"active_agent_id": strconv.FormatInt(device.AgentID, 10),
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
	var allowed int64
	if err := s.db.WithContext(ctx).Raw(`
		SELECT aa.agent_id
		FROM alice_account_agents current_link
		JOIN alice_account_agents aa ON aa.account_id = current_link.account_id
		WHERE current_link.agent_id = ? AND current_link.status = 'approved'
		  AND aa.agent_id = ? AND aa.status = 'approved'`, device.AgentID, targetID).Scan(&allowed).Error; err != nil || allowed != targetID {
		fail(c, http.StatusForbidden, "DESKTOP_AGENT_NOT_APPROVED", "the target Agent is not approved for this account", nil)
		return
	}
	if err := s.petStore().ReassignDevice(ctx, device.DeviceID, device.AgentID, targetID); err != nil {
		fail(c, http.StatusConflict, "DESKTOP_AGENT_SELECT_FAILED", "the desktop Agent could not be selected", nil)
		return
	}
	reply(c, http.StatusOK, map[string]string{"active_agent_id": strconv.FormatInt(targetID, 10)})
}
