package cmd

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/spf13/cobra"
)

func TestPetStatusForHookEvent(t *testing.T) {
	want := map[string]string{
		"SessionStart": "resting", "UserPromptSubmit": "thinking", "PermissionRequest": "waiting",
		"PostToolUse": "working", "Stop": "completed", "Interrupt": "resting",
		"PostToolUseFailure": "blocked",
	}
	for event, status := range want {
		got, ok := petStatusForHookEvent(event)
		if !ok || got != status {
			t.Fatalf("event %s = %q, %v; want %q", event, got, ok, status)
		}
	}
	if _, ok := petStatusForHookEvent("UnknownFutureEvent"); ok {
		t.Fatal("unknown event was reported")
	}
}

func TestPetHookRuntimeIDUsesSessionAndHashesUnsafeValues(t *testing.T) {
	input := appPetHookInput{SessionID: "11111111-2222-3333-4444-555555555555"}
	if got := petHookRuntimeID("codex", input); got != "codex:"+input.SessionID {
		t.Fatalf("runtime ID = %q", got)
	}
	unsafe := appPetHookInput{SessionID: strings.Repeat("会话/", 100)}
	first, second := petHookRuntimeID("codex", unsafe), petHookRuntimeID("codex", unsafe)
	if first == "" || first != second || len(first) > 128 || strings.Contains(first, "/") {
		t.Fatalf("unsafe session was not deterministically bounded: %q", first)
	}
	if got := petHookRuntimeID("workbuddy", appPetHookInput{ThreadIDAlt: "thread-7"}); got != "workbuddy:thread-7" {
		t.Fatalf("camel-case fallback = %q", got)
	}
}

func TestReportAppPetHookIsAuthenticatedAndFailureIsolated(t *testing.T) {
	const token = "pet-hook-token"
	received := make(chan map[string]string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer "+token {
			response.WriteHeader(http.StatusUnauthorized)
			return
		}
		var body map[string]string
		_ = json.NewDecoder(request.Body).Decode(&body)
		received <- body
		response.Header().Set("Content-Type", "application/json")
		_, _ = response.Write([]byte(`{"data":{"enabled":true}}`))
	}))
	defer server.Close()
	restore := config.UseHomeDir(t.TempDir())
	defer restore()
	writeAppBridgeFixture(t, appBridgeState{Version: 1, BaseURL: server.URL, BridgeToken: token})

	reportAppPetHook(t.Context(), "codex", "Codex", strings.NewReader(`{"hook_event_name":"UserPromptSubmit","session_id":"session-1","turn_id":"turn-1"}`))
	body := <-received
	if body["agent_id"] != "codex" || body["runtime_instance_id"] != "codex:session-1" || body["status"] != "thinking" || body["agent_label"] != "Codex" {
		t.Fatalf("unexpected body: %#v", body)
	}

	// Malformed, oversized, unknown, and missing-App inputs are all neutral.
	reportAppPetHook(t.Context(), "codex", "Codex", strings.NewReader("not-json"))
	reportAppPetHook(t.Context(), "codex", "Codex", bytes.NewReader(bytes.Repeat([]byte("x"), appPetHookInputLimit+1)))
	_ = os.Remove(appBridgeStatePath())
	reportAppPetHook(t.Context(), "codex", "Codex", strings.NewReader(`{"hook_event_name":"Stop","session_id":"session-1"}`))
}

func TestCodexPetHookCommandsForwardStdinAndAlwaysExitZero(t *testing.T) {
	dir := t.TempDir()
	cli := filepath.Join(dir, "space's $() & % ! 中文", "alicerealm")
	posix, windows, err := codexPetHookCommands(cli, dir, "codex", "Codex")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(posix, "pet-hook") || !strings.HasSuffix(posix, "; exit 0") || !strings.HasPrefix(windows, "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ") {
		t.Fatal("wrong command shape")
	}
	raw, err := base64.StdEncoding.DecodeString(windows[strings.LastIndex(windows, " ")+1:])
	if err != nil {
		t.Fatal(err)
	}
	words := make([]uint16, len(raw)/2)
	for i := range words {
		words[i] = binary.LittleEndian.Uint16(raw[i*2:])
	}
	script := string(utf16.Decode(words))
	if !strings.Contains(script, "[Console]::In.ReadToEnd()") || !strings.HasSuffix(script, "; exit 0") {
		t.Fatalf("hook is not failure-isolated: %q", script)
	}
}

func TestPetHookCommandsNeverFlushNetworkQueues(t *testing.T) {
	for _, command := range []*cobra.Command{newAppPetHookCommand(), newAppPetHookSetupCommand()} {
		if flushesFeedQueue(command) {
			t.Fatalf("%s must remain local and failure-isolated", command.Name())
		}
	}
}

func TestInstallCodexPetHooksPreservesExistingAndIsIdempotent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "hooks.json")
	initial := `{"description":"keep","hooks":{"Stop":[{"hooks":[{"type":"command","command":"other"}]}]}}`
	if err := os.WriteFile(path, []byte(initial), 0600); err != nil {
		t.Fatal(err)
	}
	changed, err := installCodexPetHooks(dir, filepath.Join(dir, "bin", "alicerealm"), filepath.Join(dir, "agent"))
	if err != nil || !changed {
		t.Fatalf("first setup: changed=%v err=%v", changed, err)
	}
	raw, _ := os.ReadFile(path)
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if string(doc["description"]) != `"keep"` || strings.Contains(string(raw), "trusted") || strings.Contains(string(raw), "bypass") {
		t.Fatalf("metadata or trust boundary changed: %s", raw)
	}
	var hooks map[string][]struct {
		Hooks []struct {
			Command        string `json:"command"`
			CommandWindows string `json:"commandWindows"`
		} `json:"hooks"`
	}
	if err := json.Unmarshal(doc["hooks"], &hooks); err != nil {
		t.Fatal(err)
	}
	if len(hooks["Stop"]) != 2 || len(hooks["UserPromptSubmit"]) != 1 || len(hooks["PermissionRequest"]) != 1 {
		t.Fatalf("missing or replaced hooks: %s", raw)
	}
	for _, event := range codexPetHookEvents {
		last := hooks[event][len(hooks[event])-1].Hooks[0]
		if !strings.Contains(last.Command, "'app' 'pet-hook'") || !strings.Contains(last.Command, "'--host' 'codex'") || last.CommandWindows == "" {
			t.Fatalf("%s handler incomplete: %+v", event, last)
		}
	}
	changed, err = installCodexPetHooks(dir, filepath.Join(dir, "bin", "alicerealm"), filepath.Join(dir, "agent"))
	if err != nil || changed {
		t.Fatalf("repeat setup: changed=%v err=%v", changed, err)
	}
	after, _ := os.ReadFile(path)
	if string(after) != string(raw) {
		t.Fatal("idempotent setup rewrote hooks.json")
	}
}

func TestInstallCodexPetHooksRejectsInvalidFiles(t *testing.T) {
	for _, body := range []string{`null`, `{"hooks":[]}`, `{"hooks":{"Stop":{}}}`, `{"hooks":{"Stop":[{"hooks":{}}]}}`} {
		dir := t.TempDir()
		path := filepath.Join(dir, "hooks.json")
		_ = os.WriteFile(path, []byte(body), 0600)
		if _, err := installCodexPetHooks(dir, filepath.Join(dir, "cli"), filepath.Join(dir, "home")); err == nil {
			t.Fatalf("accepted invalid config %s", body)
		}
		got, _ := os.ReadFile(path)
		if string(got) != body {
			t.Fatal("invalid user config was replaced")
		}
	}
}
