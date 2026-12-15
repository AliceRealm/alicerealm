package consolev2

import (
	"context"
	"net/http"
	"strconv"

	"github.com/cloudwego/hertz/pkg/app"
	"gorm.io/gorm"
)

type desktopAccountAgent struct {
	AgentID   int64  `json:"agent_id"`
	AgentName string `json:"agent_name"`
	Role      string `json:"role"`
	Status    string `json:"status"`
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
	var account struct {
		AccountID int64  `gorm:"column:account_id"`
		Email     string `gorm:"column:email"`
	}
	if err := s.db.WithContext(ctx).Raw(`
		SELECT a.account_id, a.email
		FROM alice_accounts a
		JOIN alice_account_agents aa ON aa.account_id = a.account_id
		WHERE aa.agent_id = ? AND aa.status = 'approved'`, device.AgentID).Scan(&account).Error; err != nil {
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
