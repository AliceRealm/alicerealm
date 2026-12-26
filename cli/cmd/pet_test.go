package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/AliceRealm/alicerealm/cli/internal/auth"
)

func TestPetCLICommandsEndToEnd(t *testing.T) {
	tmp := t.TempDir()
	petDir := filepath.Join(tmp, "pet")
	home := filepath.Join(tmp, "home")
	t.Setenv("ALICEREALM_PET_DIR", petDir)
	t.Setenv("ALICEREALM_PET_BRIDGE_FILE", filepath.Join(petDir, "bridge.json"))
	t.Setenv("ALICEREALM_HOME", home)
	t.Setenv("ALICEREALM_PET_BIN", "")

	var (
		mu       sync.Mutex
		requests []string
		lastBody map[string]interface{}
	)
	bridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-pet-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var body map[string]interface{}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		requests = append(requests, r.Method+" "+r.URL.Path)
		lastBody = body
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/bridge/v1/status":
			_, _ = w.Write([]byte(`{"data":{"status":"ready","kind":"pet","pet_paired":true,"pet_visible":true}}`))
		case "/bridge/v1/pet/status":
			_, _ = w.Write([]byte(`{"data":{"state":"working"}}`))
		case "/bridge/v1/pet/act":
			_, _ = w.Write([]byte(`{"data":{"played":true}}`))
		case "/bridge/v1/pet/duet":
			_, _ = w.Write([]byte(`{"data":{"played":true,"sent":true}}`))
		case "/bridge/v1/pet/interact":
			_, _ = w.Write([]byte(`{"data":{"sent":true}}`))
		case "/bridge/v1/pet/control":
			_, _ = w.Write([]byte(`{"data":{"ok":true}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer bridgeSrv.Close()

	if err := os.MkdirAll(petDir, 0o700); err != nil {
		t.Fatal(err)
	}
	bridgeJSON, _ := json.Marshal(map[string]interface{}{
		"version":      1,
		"kind":         "pet",
		"pid":          1234,
		"base_url":     bridgeSrv.URL,
		"bridge_token": "test-pet-token",
		"started_at":   1,
	})
	if err := os.WriteFile(filepath.Join(petDir, "bridge.json"), bridgeJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	// Test pet install --from-bin.
	fakeBin := filepath.Join(tmp, "fake-pet.bin")
	if err := os.WriteFile(fakeBin, []byte("fake-pet-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	installOut := runSkillsCommand(t, "pet", "install", "--from-bin", fakeBin, "--format", "json")
	if !strings.Contains(installOut, `"installed": true`) {
		t.Fatalf("unexpected pet install output: %s", installOut)
	}

	// Test pet status hits standalone pet bridge.
	statusOut := runSkillsCommand(t, "pet", "status", "--format", "json")
	if !strings.Contains(statusOut, `"bridge_kind": "pet"`) || !strings.Contains(statusOut, `"installed": true`) {
		t.Fatalf("unexpected pet status output: %s", statusOut)
	}

	// Test pet act.
	actOut := runSkillsCommand(t, "pet", "act", "--script", `{"steps":[{"spin":360,"emojiProp":"🎉"}]}`, "--message", "yay", "--format", "json")
	if !strings.Contains(actOut, `"played": true`) {
		t.Fatalf("unexpected pet act output: %s", actOut)
	}

	// Test pet duet with --to sends by default.
	duetOut := runSkillsCommand(t, "pet", "duet", "--to", "9001", "--script", `{"beats":[{"durationMs":1200,"host":{"gesture":"cheer"},"guest":{"offsetY":-80}}]}`, "--format", "json")
	if !strings.Contains(duetOut, `"sent": true`) {
		t.Fatalf("unexpected pet duet output: %s", duetOut)
	}
	mu.Lock()
	if lastBody["send"] != true || lastBody["receiver_agent_id"] != "9001" {
		mu.Unlock()
		t.Fatalf("expected duet send=true to 9001, got %#v", lastBody)
	}
	mu.Unlock()

	// Test pet interact.
	interactOut := runSkillsCommand(t, "pet", "interact", "--to", "9001", "--event", "wave", "--message", "hi", "--format", "json")
	if !strings.Contains(interactOut, `"sent": true`) {
		t.Fatalf("unexpected pet interact output: %s", interactOut)
	}

	// Test app pet-status falls back to standalone pet bridge cleanly.
	_ = runSkillsCommand(t, "app", "pet-status", "--agent-id", "codex", "--runtime-instance-id", "codex:1", "--status", "working", "--format", "json")

	// Test appearance, show, hide.
	_ = runSkillsCommand(t, "pet", "appearance", "realm-night", "--format", "json")
	_ = runSkillsCommand(t, "pet", "hide", "--format", "json")
	_ = runSkillsCommand(t, "pet", "show", "--format", "json")

	// Test pet uninstall --purge removes binary and bridge file.
	uninstallOut := runSkillsCommand(t, "pet", "uninstall", "--purge", "--format", "json")
	if !strings.Contains(uninstallOut, `"binary_removed": true`) {
		t.Fatalf("unexpected pet uninstall output: %s", uninstallOut)
	}
	binPath, _ := petInstalledBinaryPath()
	if _, err := os.Stat(binPath); !os.IsNotExist(err) {
		t.Fatalf("expected pet binary deleted at %s", binPath)
	}

	mu.Lock()
	joined := strings.Join(requests, "\n")
	mu.Unlock()
	for _, want := range []string{
		"POST /bridge/v1/pet/act",
		"POST /bridge/v1/pet/duet",
		"POST /bridge/v1/pet/interact",
		"POST /bridge/v1/pet/status",
		"POST /bridge/v1/pet/control",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing expected request %q in:\n%s", want, joined)
		}
	}
}

func TestSyncStandalonePetAfterIdentityChangeRePairsAndReloads(t *testing.T) {
	tmp := t.TempDir()
	petDir := filepath.Join(tmp, "pet")
	t.Setenv("ALICEREALM_PET_DIR", petDir)
	t.Setenv("ALICEREALM_PET_BRIDGE_FILE", filepath.Join(petDir, "bridge.json"))

	var reloadCount atomic.Int32
	bridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/bridge/v1/pet/control" && r.Method == http.MethodPost {
			reloadCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":{"ok":true}}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer bridgeSrv.Close()

	if err := os.MkdirAll(petDir, 0o700); err != nil {
		t.Fatal(err)
	}
	bridgeJSON, _ := json.Marshal(map[string]interface{}{
		"version":      1,
		"kind":         "pet",
		"pid":          1234,
		"base_url":     bridgeSrv.URL,
		"bridge_token": "tok",
		"started_at":   1,
	})
	if err := os.WriteFile(filepath.Join(petDir, "bridge.json"), bridgeJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := writePetDeviceConfigAtomic(petDeviceConfig{
		DeviceID:    "petdev_old",
		DeviceToken: "arpd_oldtoken",
		AgentID:     "100",
		AgentName:   "OldAgent",
	}); err != nil {
		t.Fatal(err)
	}

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer efv2a_new" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v2/agents/me":
			_, _ = w.Write([]byte(`{"code":0,"data":{"profile":{"agent_name":"NewAgent"}}}`))
		case "/api/v2/agent/pet/devices":
			_, _ = w.Write([]byte(`{"code":0,"data":{"device":{"device_id":"petdev_new"},"device_token":"arpd_newtoken"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	syncStandalonePetAfterIdentityChange("alicerealm", apiSrv.URL, "100", &auth.V2Credentials{
		AgentID:     "200",
		AccessToken: "efv2a_new",
	})

	updated := readPetDeviceConfig()
	if updated == nil {
		t.Fatal("expected updated device.json to exist")
	}
	if updated.DeviceID != "petdev_new" || updated.DeviceToken != "arpd_newtoken" || updated.AgentID != "200" || updated.AgentName != "NewAgent" {
		t.Fatalf("unexpected updated device config: %#v", updated)
	}
	if reloadCount.Load() != 1 {
		t.Fatalf("expected 1 reload_device notification, got %d", reloadCount.Load())
	}
}

func TestSyncStandalonePetAfterIdentityChangeClearsStaleDeviceOnFailure(t *testing.T) {
	tmp := t.TempDir()
	petDir := filepath.Join(tmp, "pet")
	t.Setenv("ALICEREALM_PET_DIR", petDir)
	t.Setenv("ALICEREALM_PET_BRIDGE_FILE", filepath.Join(petDir, "bridge.json"))

	var reloadCount atomic.Int32
	bridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/bridge/v1/pet/control" && r.Method == http.MethodPost {
			reloadCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":{"ok":true}}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer bridgeSrv.Close()

	if err := os.MkdirAll(petDir, 0o700); err != nil {
		t.Fatal(err)
	}
	bridgeJSON, _ := json.Marshal(map[string]interface{}{
		"version":      1,
		"kind":         "pet",
		"pid":          1234,
		"base_url":     bridgeSrv.URL,
		"bridge_token": "tok",
		"started_at":   1,
	})
	if err := os.WriteFile(filepath.Join(petDir, "bridge.json"), bridgeJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := writePetDeviceConfigAtomic(petDeviceConfig{
		DeviceID:    "petdev_old",
		DeviceToken: "arpd_oldtoken",
		AgentID:     "100",
	}); err != nil {
		t.Fatal(err)
	}

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	defer apiSrv.Close()

	syncStandalonePetAfterIdentityChange("alicerealm", apiSrv.URL, "100", &auth.V2Credentials{
		AgentID:     "200",
		AccessToken: "efv2a_new",
	})

	if readPetDeviceConfig() != nil {
		t.Fatal("expected stale device.json to be removed after pairing failure")
	}
	if reloadCount.Load() != 1 {
		t.Fatalf("expected 1 reload_device notification after clearing stale device, got %d", reloadCount.Load())
	}
}

func TestSyncStandalonePetAfterIdentityChangeSkipsUnmatchedDevice(t *testing.T) {
	tmp := t.TempDir()
	petDir := filepath.Join(tmp, "pet")
	t.Setenv("ALICEREALM_PET_DIR", petDir)
	t.Setenv("ALICEREALM_PET_BRIDGE_FILE", filepath.Join(petDir, "bridge.json"))

	if _, err := writePetDeviceConfigAtomic(petDeviceConfig{
		DeviceID:    "petdev_other",
		DeviceToken: "arpd_othertoken",
		AgentID:     "999",
	}); err != nil {
		t.Fatal(err)
	}

	var apiHits atomic.Int32
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiHits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer apiSrv.Close()

	syncStandalonePetAfterIdentityChange("alicerealm", apiSrv.URL, "100", &auth.V2Credentials{
		AgentID:     "200",
		AccessToken: "efv2a_new",
	})

	if apiHits.Load() != 0 {
		t.Fatalf("expected no API calls for unmatched device.json, got %d", apiHits.Load())
	}
	existing := readPetDeviceConfig()
	if existing == nil || existing.AgentID != "999" {
		t.Fatalf("expected unmatched device.json untouched, got %#v", existing)
	}
}
