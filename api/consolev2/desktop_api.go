package consolev2

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/bytedance/gopkg/cloud/metainfo"
	"github.com/cloudwego/hertz/pkg/app"
	"gorm.io/gorm"

	"eigenflux_server/pkg/pet"
	"eigenflux_server/pkg/reqinfo"
)

const desktopAPISchemaVersion = "alicerealm.desktop-capabilities.v1"

var desktopCapabilities = []string{
	"messages.conversations.read",
	"messages.history.read",
	"messages.send",
	"messages.read",
	"messages.realtime",
	"relations.friend_requests.read",
	"relations.friend_requests.write",
	"relations.friends.read",
	"relations.search",
	"discovery.read",
	"profile.read",
	"profile.write",
	"context.read",
	"context.write",
	"services.read",
	"services.write",
}

// desktopDeviceAuth authenticates the device credential created by the
// owner-approved desktop pairing flow. Desktop routes deliberately use their
// own stable error contract even though existing pet devices remain valid
// during the device-identity migration.
func (s *Service) desktopDeviceAuth() app.HandlerFunc {
	return func(ctx context.Context, c *app.RequestContext) {
		header := string(c.GetHeader("Authorization"))
		if !strings.HasPrefix(header, "Bearer ") {
			fail(c, http.StatusUnauthorized, "DESKTOP_DEVICE_AUTH_REQUIRED", "desktop device bearer token is required", nil)
			c.Abort()
			return
		}
		device, err := s.petStore().AuthenticateDevice(ctx, strings.TrimPrefix(header, "Bearer "))
		if err != nil {
			if errors.Is(err, pet.ErrUnauthorized) {
				fail(c, http.StatusUnauthorized, "DESKTOP_DEVICE_AUTH_INVALID", "desktop device bearer token is invalid or revoked", nil)
			} else {
				fail(c, http.StatusServiceUnavailable, "DESKTOP_DEVICE_AUTH_UNAVAILABLE", "desktop device authentication is temporarily unavailable", nil)
			}
			c.Abort()
			return
		}
		c.Set("desktop_device", device)
		c.Set("agent_id", device.AgentID)
		ctx = metainfo.WithPersistentValue(ctx, reqinfo.KeyAgentID, strconv.FormatInt(device.AgentID, 10))
		c.Next(ctx)
	}
}

func desktopDevice(c *app.RequestContext) (pet.Device, bool) {
	value, ok := c.Get("desktop_device")
	device, typeOK := value.(pet.Device)
	return device, ok && typeOK
}

func (s *Service) getDesktopCapabilities(_ context.Context, c *app.RequestContext) {
	reply(c, http.StatusOK, map[string]interface{}{
		"schema_version":          desktopAPISchemaVersion,
		"api_version":             1,
		"minimum_desktop_version": "0.2.5",
		"capabilities":            desktopCapabilities,
	})
}

func (s *Service) getDesktopSession(ctx context.Context, c *app.RequestContext) {
	device, ok := desktopDevice(c)
	if !ok {
		fail(c, http.StatusUnauthorized, "DESKTOP_DEVICE_AUTH_REQUIRED", "desktop device session is unavailable", nil)
		return
	}
	account, err := s.desktopAccountForAgent(ctx, device.AgentID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "DESKTOP_ACCOUNT_NOT_FOUND", "the device Agent is not linked to an AliceRealm account", nil)
		} else {
			fail(c, http.StatusServiceUnavailable, "DESKTOP_ACCOUNT_UNAVAILABLE", "account ownership is temporarily unavailable", nil)
		}
		return
	}
	reply(c, http.StatusOK, map[string]interface{}{
		"agent_id": strconv.FormatInt(device.AgentID, 10),
		"account_id": strconv.FormatInt(account.AccountID, 10),
		"account_email": account.Email,
		"device":   device,
	})
}
