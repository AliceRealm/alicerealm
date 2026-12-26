package cmd

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/AliceRealm/alicerealm/cli/internal/auth"
	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/AliceRealm/alicerealm/cli/internal/dispatch"
	"github.com/AliceRealm/alicerealm/cli/internal/output"
	watchstate "github.com/AliceRealm/alicerealm/cli/internal/watch"
	"github.com/AliceRealm/alicerealm/cli/internal/workbuddy"
	"github.com/spf13/cobra"
)

func resolvePetChatHostCandidates(requested string, routes dispatch.RouteConfig) []string {
	var candidates []string
	seen := map[string]bool{}
	add := func(h string) {
		h = strings.TrimSpace(strings.ToLower(h))
		if h == "" || seen[h] {
			return
		}
		seen[h] = true
		candidates = append(candidates, h)
	}
	if strings.TrimSpace(requested) != "" {
		add(requested)
		return candidates
	}
	if routes.DefaultAgent != nil {
		add(routes.DefaultAgent.Host)
	}
	for _, h := range []string{"workbuddy", "codex", "claude-code", "hermes"} {
		add(h)
	}
	return candidates
}

func resolvePetChatBinding(home, requestedHost string, routes dispatch.RouteConfig, timeout time.Duration) (dispatch.Binding, error) {
	candidates := resolvePetChatHostCandidates(requestedHost, routes)
	serverName := "alicerealm"
	endpoint := "https://alicerealm.com"
	agentID := ""
	principalID := ""
	if cfg, err := config.Load(); err == nil {
		if srv, sErr := cfg.GetActive(serverFlag); sErr == nil {
			serverName = srv.Name
			endpoint = srv.Endpoint
		}
	}
	if creds, err := auth.LoadV2Credentials(serverName); err == nil {
		agentID = creds.AgentID
		principalID = creds.PrincipalID
	}
	timeoutSeconds := int(timeout.Seconds())
	if timeoutSeconds < 10 {
		timeoutSeconds = 120
	}
	if timeoutSeconds > 600 {
		timeoutSeconds = 600
	}

	var errs []string
	for _, host := range candidates {
		workDir := filepath.Join(home, "workspaces", host)
		if err := os.MkdirAll(workDir, 0o700); err != nil {
			errs = append(errs, fmt.Sprintf("%s: create workdir: %v", host, err))
			continue
		}
		rev, _ := dispatch.NewRevision()
		base := dispatch.Binding{
			Version:        1,
			Home:           home,
			Server:         serverName,
			Endpoint:       endpoint,
			AgentID:        agentID,
			PrincipalID:    principalID,
			Scope:          watchstate.Scope(home, serverName, agentID, principalID),
			Revision:       rev,
			Host:           host,
			WorkDir:        workDir,
			TimeoutSeconds: timeoutSeconds,
			Events:         []string{"pm_push"},
		}
		switch host {
		case "workbuddy":
			wbCfg, err := workbuddy.Discover(workbuddy.Config{})
			if err != nil {
				errs = append(errs, fmt.Sprintf("workbuddy: %v", err))
				continue
			}
			exePath, err := os.Executable()
			if err != nil {
				errs = append(errs, fmt.Sprintf("workbuddy: resolve cli executable: %v", err))
				continue
			}
			cmdArgs := []string{
				exePath, "watch", "workbuddy-acp",
				"--config-dir", wbCfg.ConfigDir,
				"--cli-path", wbCfg.CLIPath,
				"--node", wbCfg.Node,
			}
			for _, tool := range workbuddy.DefaultAllowedTools() {
				cmdArgs = append(cmdArgs, "--allow-tool", tool)
			}
			base.Mode = "acp"
			base.Command = cmdArgs
			return base, nil
		case "codex", "claude-code", "hermes":
			binName := dispatch.DefaultBinaryForHost(host)
			binPath, err := exec.LookPath(binName)
			if err != nil {
				errs = append(errs, fmt.Sprintf("%s: %s not found on PATH", host, binName))
				continue
			}
			base.Mode = "native"
			base.Command = []string{binPath}
			return base, nil
		default:
			errs = append(errs, fmt.Sprintf("unsupported pet chat host %q", host))
		}
	}
	return dispatch.Binding{}, fmt.Errorf("no available local Agent found (%s)", strings.Join(errs, "; "))
}

func buildPetChatPrompt(userMessage string) string {
	return "You are replying to the owner inside the compact AliceRealm Pet mini chat window. " +
		"Respond concisely in the user's language. You may run `alicerealm` CLI commands if the owner asks to check AliceRealm messages, friends, or network status. " +
		"If the owner asks the desktop pet to perform a visible motion or play a short two-pet scene with a friend, you may append ONE `<pet-act>{...}</pet-act>` or `<pet-duet>{...}</pet-duet>` tag at the end of your reply.\n\n" +
		"Owner message:\n" + strings.TrimSpace(userMessage)
}

func reportPetChatStatus(ctx context.Context, host, status string) {
	bridge, err := loadPetBridgeFast()
	if err != nil {
		return
	}
	reportCtx, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	defer cancel()
	_, _ = appBridgeJSON[map[string]interface{}](reportCtx, bridge, http.MethodPost, "/bridge/v1/pet/status", map[string]interface{}{
		"agent_id":            host,
		"runtime_instance_id": "pet-mini:" + host,
		"agent_label":         host,
		"status":              status,
		"activity_kind":       "chat",
		"nav_target":          "agent",
	})
}

func newPetChatCmd() *cobra.Command {
	chatCmd := &cobra.Command{
		Use:   "chat",
		Short: "Send a single chat turn to the local default Agent from the pet mini window",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			message, _ := cmd.Flags().GetString("message")
			message = strings.TrimSpace(message)
			if message == "" {
				return errors.New("--message is required")
			}
			if len([]rune(message)) > 4000 {
				return errors.New("--message exceeds 4000 characters")
			}
			requestedHost, _ := cmd.Flags().GetString("host")
			sessionID, _ := cmd.Flags().GetString("session-id")
			timeout, _ := cmd.Flags().GetDuration("timeout")
			if timeout <= 0 {
				timeout = 120 * time.Second
			}

			home, err := watchstate.CanonicalHome(config.HomeDir())
			if err != nil {
				return err
			}
			routes, _ := dispatch.ReadRoutes(home)
			binding, err := resolvePetChatBinding(home, requestedHost, routes, timeout)
			if err != nil {
				return err
			}
			runCtx, cancel := context.WithTimeout(cmd.Context(), timeout)
			defer cancel()

			reportPetChatStatus(runCtx, binding.Host, "working")
			res, runErr := (dispatch.Runner{Binding: binding}).Run(runCtx, dispatch.Request{
				ID:        fmt.Sprintf("pet-mini-%d", time.Now().UnixNano()),
				Kind:      "pet_chat",
				Prompt:    buildPetChatPrompt(message),
				SessionID: strings.TrimSpace(sessionID),
			})
			if runErr != nil {
				reportPetChatStatus(context.Background(), binding.Host, "error")
				return runErr
			}
			reportPetChatStatus(context.Background(), binding.Host, "completed")
			output.PrintData(map[string]interface{}{
				"reply":           res.Text,
				"host":            binding.Host,
				"session_id":      res.SessionID,
				"fallback_used":   res.FallbackUsed,
				"fallback_reason": res.FallbackReason,
			}, resolveFormat())
			return nil
		},
	}
	chatCmd.Flags().String("message", "", "message text to send to the local Agent")
	chatCmd.Flags().String("host", "", "optional host override (workbuddy, codex, claude-code, hermes)")
	chatCmd.Flags().String("session-id", "", "optional session ID to continue an existing conversation")
	chatCmd.Flags().Duration("timeout", 120*time.Second, "maximum wait duration for the Agent reply")
	return chatCmd
}
