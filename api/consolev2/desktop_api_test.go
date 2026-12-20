package consolev2

import (
	"context"
	"net/http"
	"testing"

	"github.com/cloudwego/hertz/pkg/app/server"
	"github.com/cloudwego/hertz/pkg/common/ut"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"eigenflux_server/pkg/config"
	"eigenflux_server/pkg/pet"
)

func newDesktopAPITestService(t *testing.T) (*Service, *server.Hertz, *pet.Store) {
	t.Helper()
	database, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.Exec(`CREATE TABLE pet_devices (
		device_id TEXT PRIMARY KEY, agent_id INTEGER NOT NULL, device_name TEXT NOT NULL,
		platform TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, status INTEGER NOT NULL,
		created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER
	)`).Error; err != nil {
		t.Fatal(err)
	}
	service, err := NewService(database, &fixedIDGenerator{}, &config.Config{
		ConsoleV2BootstrapSecret: "test-secret",
		ConsoleV2OTPPepper:       "test-otp-pepper",
		ConsoleV2PublicURL:       "https://console.example.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	h := server.New()
	service.Register(h)
	return service, h, pet.NewStore(database, nil)
}

func TestDesktopCapabilitiesRequireAValidDeviceAndExposeStableContract(t *testing.T) {
	_, h, store := newDesktopAPITestService(t)
	status, payload, _ := performJSON(t, h, http.MethodGet, "/api/v2/desktop/capabilities", nil)
	if status != http.StatusUnauthorized || responseErrorCode(t, payload) != "DESKTOP_DEVICE_AUTH_REQUIRED" {
		t.Fatalf("missing token status=%d payload=%#v", status, payload)
	}

	device, token, err := store.CreateDevice(context.Background(), 42, "Alice desktop", "windows")
	if err != nil {
		t.Fatal(err)
	}
	auth := ut.Header{Key: "Authorization", Value: "Bearer " + token}
	status, payload, _ = performJSON(t, h, http.MethodGet, "/api/v2/desktop/capabilities", nil, auth)
	if status != http.StatusOK {
		t.Fatalf("capabilities status=%d payload=%#v", status, payload)
	}
	data := responseData(t, payload)
	if data["schema_version"] != desktopAPISchemaVersion || data["minimum_desktop_version"] != "0.2.5" {
		t.Fatalf("unexpected capabilities: %#v", data)
	}
	capabilities, ok := data["capabilities"].([]interface{})
	if !ok {
		t.Fatalf("capabilities are not an array: %#v", data["capabilities"])
	}
	available := make(map[string]bool, len(capabilities))
	for _, capability := range capabilities {
		available[capability.(string)] = true
	}
	for _, required := range []string{"messages.send", "relations.friends.read", "discovery.read", "profile.read", "profile.write", "context.read", "context.write", "services.read", "services.write"} {
		if !available[required] {
			t.Fatalf("missing desktop capability %q: %#v", required, capabilities)
		}
	}

	status, payload, _ = performJSON(t, h, http.MethodGet, "/api/v2/desktop/session", nil, auth)
	if status != http.StatusOK || responseData(t, payload)["agent_id"] != "42" {
		t.Fatalf("session status=%d payload=%#v", status, payload)
	}
	sessionDevice := responseData(t, payload)["device"].(map[string]interface{})
	if sessionDevice["device_id"] != device.DeviceID || sessionDevice["token_hash"] != nil {
		t.Fatalf("unsafe or mismatched device projection: %#v", sessionDevice)
	}

	if err := store.RevokeDevice(context.Background(), 42, device.DeviceID); err != nil {
		t.Fatal(err)
	}
	status, payload, _ = performJSON(t, h, http.MethodGet, "/api/v2/desktop/session", nil, auth)
	if status != http.StatusUnauthorized || responseErrorCode(t, payload) != "DESKTOP_DEVICE_AUTH_INVALID" {
		t.Fatalf("revoked token status=%d payload=%#v", status, payload)
	}
}
