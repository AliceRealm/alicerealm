package cmd

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/AliceRealm/alicerealm/cli/internal/dispatch"
	watchstate "github.com/AliceRealm/alicerealm/cli/internal/watch"
	"github.com/spf13/cobra"
)

const appPetHookInputLimit = 64 << 10

var codexPetHookEvents = []string{
	"SessionStart",
	"SessionEnd",
	"UserPromptSubmit",
	"PermissionRequest",
	"PostToolUse",
	"SubagentStart",
	"SubagentStop",
	"Stop",
	"Interrupt",
}

type appPetHookInput struct {
	HookEventName string `json:"hook_event_name"`
	SessionID     string `json:"session_id"`
	SessionIDAlt  string `json:"sessionId"`
	ThreadID      string `json:"thread_id"`
	ThreadIDAlt   string `json:"threadId"`
	Conversation  string `json:"conversation_id"`
	Conversation2 string `json:"conversationId"`
}

func petStatusForHookEvent(event string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(event)) {
	case "sessionstart", "sessionend", "interrupt":
		return "resting", true
	case "userpromptsubmit":
		return "thinking", true
	case "subagentstart", "subagentstop", "posttooluse", "pretooluse":
		return "working", true
	case "permissionrequest", "notification":
		return "waiting", true
	case "stop":
		return "completed", true
	case "posttoolusefailure", "stopfailure":
		return "blocked", true
	default:
		return "", false
	}
}

func petHookRuntimeID(host string, input appPetHookInput) string {
	session := input.SessionID
	for _, candidate := range []string{input.SessionIDAlt, input.ThreadID, input.ThreadIDAlt, input.Conversation, input.Conversation2} {
		if strings.TrimSpace(session) == "" {
			session = candidate
		}
	}
	session = strings.TrimSpace(session)
	if session == "" {
		return ""
	}
	cleanHost := strings.ToLower(strings.TrimSpace(host))
	if cleanHost == "" {
		cleanHost = "agent"
	}
	candidate := cleanHost + ":" + session
	valid := len(candidate) <= 128
	for _, character := range candidate {
		if !(character >= 'a' && character <= 'z') && !(character >= 'A' && character <= 'Z') && !(character >= '0' && character <= '9') && !strings.ContainsRune("-_.:", character) {
			valid = false
			break
		}
	}
	if valid {
		return candidate
	}
	digest := sha256.Sum256([]byte(session))
	return cleanHost + ":" + hex.EncodeToString(digest[:16])
}

func readAppPetHookInput(reader io.Reader) (appPetHookInput, error) {
	var input appPetHookInput
	data, err := io.ReadAll(io.LimitReader(reader, appPetHookInputLimit+1))
	if err != nil {
		return input, err
	}
	if len(data) > appPetHookInputLimit {
		return input, fmt.Errorf("hook input exceeds size limit")
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return input, fmt.Errorf("hook input is empty")
	}
	if err := json.Unmarshal(data, &input); err != nil {
		return input, fmt.Errorf("invalid hook input: %w", err)
	}
	return input, nil
}

// reportAppPetHook is deliberately best-effort. A missing or unhealthy desktop
// App must never delay, fail, or change the behavior of the host Agent.
func reportAppPetHook(parent context.Context, host, label string, reader io.Reader) {
	input, err := readAppPetHookInput(reader)
	if err != nil {
		return
	}
	status, ok := petStatusForHookEvent(input.HookEventName)
	if !ok {
		return
	}
	runtimeID := petHookRuntimeID(host, input)
	if runtimeID == "" {
		return
	}
	state, err := loadPetBridgeFast()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(parent, 750*time.Millisecond)
	defer cancel()
	_, _ = appBridgeJSON[map[string]interface{}](ctx, state, "POST", "/bridge/v1/pet/status", map[string]string{
		"agent_id": strings.ToLower(strings.TrimSpace(host)), "runtime_instance_id": runtimeID, "status": status, "agent_label": label,
	})
}

func codexPetHookCommands(cli, home, host, label string) (string, string, error) {
	if !filepath.IsAbs(cli) || !filepath.IsAbs(home) || strings.TrimSpace(host) == "" || strings.ContainsAny(host+label, "\r\n\x00") {
		return "", "", fmt.Errorf("pet hook requires absolute CLI/Home and a valid host")
	}
	args := []string{cli, "--homedir", home, "app", "pet-hook", "--host", host, "--agent-label", label}
	posix, ps := make([]string, len(args)), make([]string, len(args))
	for i, arg := range args {
		posix[i] = shellQuote(arg)
		ps[i] = "'" + strings.ReplaceAll(arg, "'", "''") + "'"
	}
	script := "$OutputEncoding = New-Object System.Text.UTF8Encoding($false); " +
		"[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false); " +
		"[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); " +
		"$hookInput = [Console]::In.ReadToEnd(); $hookInput | & " + strings.Join(ps, " ") + "; exit 0"
	units := utf16.Encode([]rune(script))
	raw := make([]byte, 2*len(units))
	for i, unit := range units {
		binary.LittleEndian.PutUint16(raw[i*2:], unit)
	}
	windows := "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + base64.StdEncoding.EncodeToString(raw)
	return strings.Join(posix, " ") + "; exit 0", windows, nil
}

// installCodexPetHooks appends AliceRealm's optional handlers without changing
// Codex trust state or replacing any existing user, project, or plugin hooks.
func installCodexPetHooks(codexHome, cli, home string) (bool, error) {
	if !filepath.IsAbs(codexHome) {
		return false, fmt.Errorf("--codex-home must be absolute")
	}
	if info, err := os.Lstat(codexHome); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("Codex Home must not be a symlink")
	} else if err != nil && !os.IsNotExist(err) {
		return false, err
	}
	if err := os.MkdirAll(codexHome, 0700); err != nil {
		return false, err
	}
	path := filepath.Join(codexHome, "hooks.json")
	if info, err := os.Lstat(path); err == nil && (info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular()) {
		return false, fmt.Errorf("hooks.json must be a regular file")
	} else if err != nil && !os.IsNotExist(err) {
		return false, err
	}
	unlock, err := watchstate.AcquirePath(path + ".alicerealm.lock")
	if err != nil {
		return false, err
	}
	defer unlock()
	doc := map[string]json.RawMessage{}
	if raw, err := os.ReadFile(path); err == nil {
		if len(raw) > 1<<20 {
			return false, fmt.Errorf("hooks.json exceeds size limit")
		}
		if err = json.Unmarshal(raw, &doc); err != nil || doc == nil {
			return false, fmt.Errorf("invalid hooks.json object")
		}
	} else if !os.IsNotExist(err) {
		return false, err
	}
	hooks := map[string]json.RawMessage{}
	if raw, ok := doc["hooks"]; ok {
		if err = json.Unmarshal(raw, &hooks); err != nil || hooks == nil {
			return false, fmt.Errorf("invalid hooks object")
		}
	}
	posix, windows, err := codexPetHookCommands(cli, home, "codex", "Codex")
	if err != nil {
		return false, err
	}
	changed := false
	for _, event := range codexPetHookEvents {
		handler := map[string]any{"type": "command", "command": posix, "commandWindows": windows, "timeout": 2}
		var groups []map[string]json.RawMessage
		if raw, ok := hooks[event]; ok {
			if err = json.Unmarshal(raw, &groups); err != nil || groups == nil {
				return false, fmt.Errorf("invalid %s hooks", event)
			}
		}
		exists := false
		for _, group := range groups {
			var handlers []map[string]json.RawMessage
			if err = json.Unmarshal(group["hooks"], &handlers); err != nil || handlers == nil {
				return false, fmt.Errorf("invalid %s handlers", event)
			}
			for _, existing := range handlers {
				var command, commandWindows, kind string
				_ = json.Unmarshal(existing["command"], &command)
				_ = json.Unmarshal(existing["commandWindows"], &commandWindows)
				_ = json.Unmarshal(existing["type"], &kind)
				if kind == "command" && command == posix && commandWindows == windows {
					exists = true
				}
			}
		}
		if !exists {
			raw, _ := json.Marshal([]map[string]any{handler})
			groups = append(groups, map[string]json.RawMessage{"hooks": raw})
			raw, _ = json.Marshal(groups)
			hooks[event] = raw
			changed = true
		}
	}
	if !changed {
		return false, nil
	}
	raw, err := json.Marshal(hooks)
	if err != nil {
		return false, err
	}
	doc["hooks"] = raw
	if err := dispatch.WriteJSON(path, doc); err != nil {
		return false, err
	}
	return true, nil
}

func newAppPetHookCommand() *cobra.Command {
	command := &cobra.Command{
		Use:           "pet-hook",
		Short:         "Best-effort host lifecycle bridge for the local desktop pet",
		Args:          cobra.NoArgs,
		SilenceErrors: true,
		SilenceUsage:  true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			host, _ := cmd.Flags().GetString("host")
			label, _ := cmd.Flags().GetString("agent-label")
			reportAppPetHook(cmd.Context(), host, label, cmd.InOrStdin())
			return nil
		},
	}
	command.Flags().String("host", "agent", "host identifier, such as codex or claude-code")
	command.Flags().String("agent-label", "Agent", "short user-visible Agent label")
	return command
}

func newAppPetHookSetupCommand() *cobra.Command {
	command := &cobra.Command{
		Use:   "pet-hook-setup",
		Short: "Append optional Codex desktop-pet hooks; Codex review is still required",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			host, _ := cmd.Flags().GetString("host")
			if host != "codex" {
				return fmt.Errorf("automatic setup currently supports only codex; other hosts can call app pet-hook from their own lifecycle adapter")
			}
			codexHome, _ := cmd.Flags().GetString("codex-home")
			cli, err := stableInstalledExecutable()
			if err != nil {
				return err
			}
			changed, err := installCodexPetHooks(codexHome, cli, config.HomeDir())
			if err != nil {
				return err
			}
			return json.NewEncoder(cmd.OutOrStdout()).Encode(map[string]interface{}{
				"status": "configured", "changed": changed, "host": host, "trust_state": "trust_pending",
				"hooks_file":  filepath.Join(codexHome, "hooks.json"),
				"next_action": "Review and trust the AliceRealm pet hooks in Codex /hooks or Settings > Hooks.",
			})
		},
	}
	command.Flags().String("host", "codex", "Agent host to configure")
	command.Flags().String("codex-home", "", "absolute Codex configuration directory")
	_ = command.MarkFlagRequired("codex-home")
	return command
}
