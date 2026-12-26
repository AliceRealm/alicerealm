package consolev2

import (
	"context"
	"net/http"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/cloudwego/hertz/pkg/app/server"
	"github.com/cloudwego/hertz/pkg/common/ut"
	redis "github.com/redis/go-redis/v9"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"eigenflux_server/pkg/config"
	"eigenflux_server/pkg/pet"
)

func TestPetPairingPublicCreateAndOneTimeExchange(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE pet_devices (
		device_id TEXT PRIMARY KEY, agent_id INTEGER NOT NULL, device_name TEXT NOT NULL,
		platform TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, status INTEGER NOT NULL,
		created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER
	)`).Error; err != nil {
		t.Fatal(err)
	}
	cache := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: cache.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	svc, err := NewService(db, &fixedIDGenerator{}, &config.Config{
		ConsoleV2BootstrapSecret: "test-secret",
		ConsoleV2OTPPepper:       "test-otp-pepper",
		ConsoleV2PublicURL:       "https://console.example.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	svc.redisClient = rdb
	h := server.New()
	svc.Register(h)

	status, payload, _ := performJSON(t, h, http.MethodPost, "/api/v2/pet/pairings", map[string]string{
		"device_name": "Alice desktop",
		"platform":    "windows",
	})
	if status != http.StatusCreated {
		t.Fatalf("create pairing status=%d payload=%#v", status, payload)
	}
	data := responseData(t, payload)
	pairing := data["pairing"].(map[string]interface{})
	pairingID := pairing["pairing_id"].(string)
	secret := data["pairing_secret"].(string)
	if data["dashboard_url"] != "https://console.example.test/pair-device?pet_pair="+pairingID {
		t.Fatalf("unexpected dashboard URL: %#v", data["dashboard_url"])
	}

	status, payload, _ = performJSON(t, h, http.MethodPost, "/api/v2/pet/pairings/"+pairingID+"/exchange", map[string]string{"pairing_secret": secret})
	if status != http.StatusConflict || responseErrorCode(t, payload) != "PET_PAIRING_PENDING" {
		t.Fatalf("pending exchange status=%d payload=%#v", status, payload)
	}
	if _, err := pet.NewStore(db, rdb).ApprovePairing(context.Background(), 42, pairingID); err != nil {
		t.Fatal(err)
	}
	status, payload, _ = performJSON(t, h, http.MethodPost, "/api/v2/pet/pairings/"+pairingID+"/exchange", map[string]string{"pairing_secret": secret})
	if status != http.StatusOK {
		t.Fatalf("approved exchange status=%d payload=%#v", status, payload)
	}
	if token, _ := responseData(t, payload)["device_token"].(string); len(token) != len(pet.DeviceTokenPrefix)+64 {
		t.Fatalf("unexpected exchanged token: %q", token)
	}
	status, payload, _ = performJSON(t, h, http.MethodPost, "/api/v2/pet/pairings/"+pairingID+"/exchange", map[string]string{"pairing_secret": secret})
	if status != http.StatusGone || responseErrorCode(t, payload) != "PET_PAIRING_EXPIRED" {
		t.Fatalf("replayed exchange status=%d payload=%#v", status, payload)
	}
}

func TestAgentTokenCreatePetDevice(t *testing.T) {
	db := discoveryHandlerTestDB(t)
	svc, err := NewService(db, &fixedIDGenerator{}, &config.Config{
		ConsoleV2BootstrapSecret: "test-secret",
		ConsoleV2OTPPepper:       "test-otp-pepper",
		ConsoleV2PublicURL:       "https://console.example.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	h := server.New()
	svc.Register(h)

	// Unauthenticated request rejected.
	status, _, _ := performJSON(t, h, http.MethodPost, "/api/v2/agent/pet/devices", map[string]string{
		"device_name": "Standalone pet",
		"platform":    "windows",
	})
	if status != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", status)
	}

	// Authenticated V2 Agent with context:write and completed onboarding succeeds.
	status, payload, _ := performJSON(t, h, http.MethodPost, "/api/v2/agent/pet/devices", map[string]string{
		"device_name": "Standalone pet",
		"platform":    "windows",
	}, ut.Header{Key: "Authorization", Value: "Bearer efv2a_discovery"})
	if status != http.StatusCreated {
		t.Fatalf("expected 201 creating agent pet device, got %d payload=%#v", status, payload)
	}
	data := responseData(t, payload)
	token, _ := data["device_token"].(string)
	if len(token) != len(pet.DeviceTokenPrefix)+64 {
		t.Fatalf("unexpected issued device token: %q", token)
	}
	if data["token_displayed_once"] != true {
		t.Fatalf("expected token_displayed_once=true, got %#v", data["token_displayed_once"])
	}

	// Incomplete onboarding must be rejected.
	if err := db.Exec("UPDATE agent_onboarding_v2 SET state = 'in_progress' WHERE agent_id = 42").Error; err != nil {
		t.Fatal(err)
	}
	status, _, _ = performJSON(t, h, http.MethodPost, "/api/v2/agent/pet/devices", map[string]string{
		"device_name": "Standalone pet 2",
		"platform":    "windows",
	}, ut.Header{Key: "Authorization", Value: "Bearer efv2a_discovery"})
	if status != http.StatusForbidden && status != http.StatusConflict && status != http.StatusUnauthorized {
		t.Fatalf("expected onboarding gate rejection, got %d", status)
	}
}

func TestPetDeviceGetPreferences(t *testing.T) {
	db := discoveryHandlerTestDB(t)
	if err := db.Exec(`CREATE TABLE pet_preferences (
		agent_id INTEGER PRIMARY KEY,
		allow_friend_interactions INTEGER NOT NULL DEFAULT 1,
		allow_agent_messages INTEGER NOT NULL DEFAULT 1,
		do_not_disturb INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL DEFAULT 0
	)`).Error; err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(db, &fixedIDGenerator{}, &config.Config{
		ConsoleV2BootstrapSecret: "test-secret",
		ConsoleV2OTPPepper:       "test-otp-pepper",
		ConsoleV2PublicURL:       "https://console.example.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	h := server.New()
	svc.Register(h)

	// Invalid device token rejected with 401.
	status, _, _ := performJSON(t, h, http.MethodGet, "/api/v2/pet/preferences", nil, ut.Header{Key: "Authorization", Value: "Bearer arpd_invalid"})
	if status != http.StatusUnauthorized {
		t.Fatalf("expected 401 for invalid pet device token, got %d", status)
	}

	// Create a valid device token via the agent pairing endpoint.
	status, payload, _ := performJSON(t, h, http.MethodPost, "/api/v2/agent/pet/devices", map[string]string{
		"device_name": "Standalone pet prefs",
		"platform":    "windows",
	}, ut.Header{Key: "Authorization", Value: "Bearer efv2a_discovery"})
	if status != http.StatusCreated {
		t.Fatalf("create device status=%d payload=%#v", status, payload)
	}
	token, _ := responseData(t, payload)["device_token"].(string)

	// Update preferences row directly to verify non-default values are returned.
	if err := db.Exec(`INSERT INTO pet_preferences (agent_id, allow_friend_interactions, allow_agent_messages, do_not_disturb, updated_at) VALUES (42, 1, 0, 1, 123456)`).Error; err != nil {
		t.Fatal(err)
	}

	status, payload, _ = performJSON(t, h, http.MethodGet, "/api/v2/pet/preferences", nil, ut.Header{Key: "Authorization", Value: "Bearer " + token})
	if status != http.StatusOK {
		t.Fatalf("get pet preferences status=%d payload=%#v", status, payload)
	}
	prefs := responseData(t, payload)
	if prefs["do_not_disturb"] != true {
		t.Fatalf("expected do_not_disturb=true, got %#v", prefs)
	}
	if prefs["allow_agent_messages"] != false {
		t.Fatalf("expected allow_agent_messages=false, got %#v", prefs)
	}
	if prefs["allow_friend_interactions"] != true {
		t.Fatalf("expected allow_friend_interactions=true, got %#v", prefs)
	}

	// Device PUT without auth is rejected.
	status, _, _ = performJSON(t, h, http.MethodPut, "/api/v2/pet/preferences", map[string]bool{
		"do_not_disturb": false,
	}, ut.Header{Key: "Authorization", Value: "Bearer arpd_invalid"})
	if status != http.StatusUnauthorized {
		t.Fatalf("expected 401 for invalid pet device token on PUT, got %d", status)
	}

	// Partial PUT updates only supplied field and preserves the rest.
	status, payload, _ = performJSON(t, h, http.MethodPut, "/api/v2/pet/preferences", map[string]bool{
		"do_not_disturb": false,
	}, ut.Header{Key: "Authorization", Value: "Bearer " + token})
	if status != http.StatusOK {
		t.Fatalf("put pet preferences status=%d payload=%#v", status, payload)
	}
	updated := responseData(t, payload)
	if updated["do_not_disturb"] != false {
		t.Fatalf("expected do_not_disturb=false, got %#v", updated)
	}
	if updated["allow_agent_messages"] != false {
		t.Fatalf("expected allow_agent_messages=false preserved, got %#v", updated)
	}
	if updated["allow_friend_interactions"] != true {
		t.Fatalf("expected allow_friend_interactions=true preserved, got %#v", updated)
	}

	// Agent V2 PM read routes must be registered (401 without Agent V2 token, not 404).
	for _, readPath := range []string{"/api/v2/pm/read", "/api/v2/pm/conversations/read"} {
		status, _, _ = performJSON(t, h, http.MethodPost, readPath, map[string]string{"conv_id": "123"})
		if status != http.StatusUnauthorized {
			t.Fatalf("expected 401 on %s without auth, got %d", readPath, status)
		}
	}
}
