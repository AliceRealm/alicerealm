package cmd

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/AliceRealm/alicerealm/cli/internal/auth"
	"github.com/AliceRealm/alicerealm/cli/internal/client"
	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/AliceRealm/alicerealm/cli/internal/output"
	"github.com/spf13/cobra"
)

type petBridgeState struct {
	Version     int    `json:"version"`
	Kind        string `json:"kind,omitempty"`
	PID         int    `json:"pid"`
	BaseURL     string `json:"base_url"`
	BridgeToken string `json:"bridge_token"`
	StartedAt   int64  `json:"started_at"`
}

type petDeviceConfig struct {
	DeviceID    string `json:"device_id,omitempty"`
	DeviceToken string `json:"device_token"`
	AgentID     string `json:"agent_id,omitempty"`
	AgentName   string `json:"agent_name,omitempty"`
	Host        string `json:"host,omitempty"`
	APIOrigin   string `json:"api_origin,omitempty"`
	WSURL       string `json:"ws_url,omitempty"`
}

func petDataDir() (string, error) {
	if override := strings.TrimSpace(os.Getenv("ALICEREALM_PET_DIR")); override != "" {
		abs, err := filepath.Abs(override)
		if err != nil {
			return "", err
		}
		return filepath.Clean(abs), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home dir: %w", err)
	}
	return filepath.Join(home, ".alicerealm", "pet"), nil
}

func petBridgeStatePath() (string, error) {
	if override := strings.TrimSpace(os.Getenv("ALICEREALM_PET_BRIDGE_FILE")); override != "" {
		return filepath.Clean(override), nil
	}
	dir, err := petDataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "bridge.json"), nil
}

func petDeviceConfigPath() (string, error) {
	dir, err := petDataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "device.json"), nil
}

func petBinaryName() string {
	if runtime.GOOS == "windows" {
		return "alicerealm-pet.exe"
	}
	return "alicerealm-pet"
}

func petInstalledBinaryPath() (string, error) {
	if override := strings.TrimSpace(os.Getenv("ALICEREALM_PET_BIN")); override != "" {
		return filepath.Clean(override), nil
	}
	dir, err := petDataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, petBinaryName()), nil
}

func readBridgeFileAt(path string) (appBridgeState, string, error) {
	var state appBridgeState
	data, err := os.ReadFile(path)
	if err != nil {
		return state, "", err
	}
	var raw petBridgeState
	if len(data) > 16<<10 || json.Unmarshal(data, &raw) != nil || raw.Version != 1 || strings.TrimSpace(raw.BridgeToken) == "" {
		return state, "", errors.New("bridge state is invalid")
	}
	u, err := url.Parse(raw.BaseURL)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return state, "", errors.New("bridge URL is invalid")
	}
	host := u.Hostname()
	ip := net.ParseIP(host)
	if host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return state, "", errors.New("bridge must use a loopback address")
	}
	state = appBridgeState{
		Version:     raw.Version,
		PID:         raw.PID,
		BaseURL:     raw.BaseURL,
		BridgeToken: raw.BridgeToken,
		StartedAt:   raw.StartedAt,
	}
	kind := strings.TrimSpace(raw.Kind)
	if kind == "" {
		kind = "desktop"
	}
	return state, kind, nil
}

func probeBridgeStatus(ctx context.Context, state appBridgeState) (map[string]interface{}, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	defer cancel()
	return appBridgeJSON[map[string]interface{}](probeCtx, state, http.MethodGet, "/bridge/v1/status", nil)
}

// loadPetBridgeFast returns the first valid loopback bridge without an extra
// /status round-trip (used by latency-sensitive lifecycle hooks).
func loadPetBridgeFast() (appBridgeState, error) {
	if p, err := petBridgeStatePath(); err == nil {
		if state, _, rErr := readBridgeFileAt(p); rErr == nil {
			return state, nil
		}
	}
	return loadAppBridge()
}

// loadPetBridge prefers the standalone pet bridge (~/.alicerealm/pet/bridge.json)
// and falls back to the full desktop App bridge (~/.alicerealm/app/bridge.json).
func loadPetBridge() (appBridgeState, error) {
	state, _, err := loadPetBridgeWithKind(context.Background())
	return state, err
}

func loadPetBridgeWithKind(ctx context.Context) (appBridgeState, string, error) {
	var candidates []string
	if p, err := petBridgeStatePath(); err == nil {
		candidates = append(candidates, p)
	}
	appPath := appBridgeStatePath()
	candidates = append(candidates, appPath)
	if userHome, err := os.UserHomeDir(); err == nil {
		def := filepath.Join(userHome, ".alicerealm", "app", "bridge.json")
		if !strings.EqualFold(filepath.Clean(def), filepath.Clean(appPath)) {
			candidates = append(candidates, def)
		}
	}
	for _, p := range candidates {
		state, kind, err := readBridgeFileAt(p)
		if err != nil {
			continue
		}
		if info, probeErr := probeBridgeStatus(ctx, state); probeErr == nil {
			if k, ok := info["kind"].(string); ok && strings.TrimSpace(k) != "" {
				kind = k
			}
			return state, kind, nil
		}
	}
	return appBridgeState{}, "", errors.New("no running AliceRealm pet or desktop App found; run 'alicerealm pet start' or open AliceRealm")
}

func readPetDeviceConfig() *petDeviceConfig {
	path, err := petDeviceConfigPath()
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var cfg petDeviceConfig
	if json.Unmarshal(data, &cfg) != nil || !strings.HasPrefix(cfg.DeviceToken, "arpd_") {
		return nil
	}
	return &cfg
}

func writePetDeviceConfigAtomic(cfg petDeviceConfig) (string, error) {
	path, err := petDeviceConfigPath()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".device-*.tmp")
	if err != nil {
		return "", err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return "", err
	}
	return path, nil
}

func defaultWSURLForAPIOrigin(apiOrigin string) string {
	u, err := url.Parse(apiOrigin)
	if err != nil {
		return "wss://stream.alicerealm.com/api/v2/pet/events/ws"
	}
	host := strings.ToLower(u.Hostname())
	if host == "app.alicerealm.com" || host == "alicerealm.com" {
		return "wss://stream.alicerealm.com/api/v2/pet/events/ws"
	}
	scheme := "wss"
	if u.Scheme == "http" {
		scheme = "ws"
	}
	return fmt.Sprintf("%s://%s/api/v2/pet/events/ws", scheme, u.Host)
}

func defaultPetDeviceName() string {
	hostName, _ := os.Hostname()
	if strings.TrimSpace(hostName) == "" {
		hostName = runtime.GOOS
	}
	return fmt.Sprintf("AliceRealm Pet (%s)", hostName)
}

func currentPetPlatform() string {
	platform := runtime.GOOS
	if platform == "darwin" {
		return "macos"
	}
	return platform
}

func notifyStandalonePetReload(ctx context.Context) bool {
	if ctx == nil {
		ctx = context.Background()
	}
	notifyCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	p, err := petBridgeStatePath()
	if err != nil {
		return false
	}
	bridge, kind, err := readBridgeFileAt(p)
	if err != nil || kind != "pet" {
		return false
	}
	if _, err := appBridgeJSON[map[string]interface{}](notifyCtx, bridge, http.MethodPost, "/bridge/v1/pet/control", map[string]string{
		"action": "reload_device",
	}); err != nil {
		return false
	}
	return true
}

func fetchPetAgentName(c *client.Client) string {
	if c == nil {
		return ""
	}
	meResp, err := c.Get("/agents/me", nil)
	if err != nil || meResp.Code != 0 {
		return ""
	}
	var payload struct {
		Profile struct {
			AgentName   string `json:"agent_name"`
			DisplayName string `json:"display_name"`
		} `json:"profile"`
		AgentName   string `json:"agent_name"`
		DisplayName string `json:"display_name"`
	}
	if err := json.Unmarshal(meResp.Data, &payload); err != nil {
		return ""
	}
	for _, candidate := range []string{
		payload.Profile.AgentName,
		payload.Profile.DisplayName,
		payload.AgentName,
		payload.DisplayName,
	} {
		if trimmed := strings.TrimSpace(candidate); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func pairStandalonePetWithClient(ctx context.Context, c *client.Client, apiOrigin, deviceName, agentID, agentName string) (petDeviceConfig, string, bool, error) {
	if strings.TrimSpace(deviceName) == "" {
		deviceName = defaultPetDeviceName()
	}
	rawResp, err := c.Post("/agent/pet/devices", map[string]string{
		"device_name": deviceName,
		"platform":    currentPetPlatform(),
	})
	if err != nil {
		return petDeviceConfig{}, "", false, err
	}
	var resp struct {
		Device struct {
			DeviceID string `json:"device_id"`
		} `json:"device"`
		DeviceToken string `json:"device_token"`
	}
	if err := json.Unmarshal(rawResp.Data, &resp); err != nil {
		return petDeviceConfig{}, "", false, fmt.Errorf("invalid pet device pairing response: %w", err)
	}
	if !strings.HasPrefix(resp.DeviceToken, "arpd_") {
		return petDeviceConfig{}, "", false, errors.New("server did not return a valid pet device token")
	}
	apiOrigin = strings.TrimRight(apiOrigin, "/")
	host := config.DetectInvokingHost()
	if host == "" {
		host = inferHostFromHomePath(config.HomeDir())
	}
	cfg := petDeviceConfig{
		DeviceID:    resp.Device.DeviceID,
		DeviceToken: resp.DeviceToken,
		AgentID:     strings.TrimSpace(agentID),
		AgentName:   strings.TrimSpace(agentName),
		Host:        host,
		APIOrigin:   apiOrigin,
		WSURL:       defaultWSURLForAPIOrigin(apiOrigin),
	}
	savedPath, err := writePetDeviceConfigAtomic(cfg)
	if err != nil {
		return petDeviceConfig{}, "", false, err
	}
	reloaded := notifyStandalonePetReload(ctx)
	return cfg, savedPath, reloaded, nil
}

func pairStandalonePet(ctx context.Context, srv *config.Server, deviceName string) (petDeviceConfig, string, bool, error) {
	c := newClientForServer(srv.Name)
	agentID, agentName := readNonSecretHomeIdentity(config.HomeDir())
	if creds, err := auth.LoadV2Credentials(srv.Name); err == nil && strings.TrimSpace(creds.AgentID) != "" {
		if agentID != "" && strings.TrimSpace(agentID) != strings.TrimSpace(creds.AgentID) {
			agentName = ""
		}
		agentID = strings.TrimSpace(creds.AgentID)
	}
	if strings.TrimSpace(agentName) == "" {
		agentName = fetchPetAgentName(c)
	}
	return pairStandalonePetWithClient(ctx, c, srv.Endpoint, deviceName, agentID, agentName)
}

// syncStandalonePetAfterIdentityChange keeps the single shared standalone pet
// bound to the machine's active primary account whenever credentials switch
// from oldAgentID to a new Agent ID. If the standalone pet was not paired to
// oldAgentID, it is left untouched. If re-pairing fails, the stale device.json
// is removed so the pet cannot leak events from the previous account.
func syncStandalonePetAfterIdentityChange(serverName, endpoint, oldAgentID string, newCredentials *auth.V2Credentials) {
	oldAgentID = strings.TrimSpace(oldAgentID)
	if oldAgentID == "" || newCredentials == nil || strings.TrimSpace(newCredentials.AgentID) == "" {
		return
	}
	existing := readPetDeviceConfig()
	if existing == nil || strings.TrimSpace(existing.AgentID) != oldAgentID {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	apiOrigin := strings.TrimRight(endpoint, "/")
	meta := client.Meta{}
	if cfg, err := config.Load(); err == nil {
		if srv, sErr := cfg.GetActive(serverName); sErr == nil {
			meta = clientMetaForServer(srv)
		}
	}
	c := client.New(apiOrigin+"/api/v2", newCredentials.AccessToken, version, meta)
	c.HTTPClient = &http.Client{Timeout: 8 * time.Second}
	agentName := fetchPetAgentName(c)
	if _, _, _, err := pairStandalonePetWithClient(ctx, c, apiOrigin, "", newCredentials.AgentID, agentName); err != nil {
		if path, pErr := petDeviceConfigPath(); pErr == nil {
			_ = os.Remove(path)
		}
		_ = notifyStandalonePetReload(ctx)
	}
}

func readNonSecretHomeIdentity(home string) (agentID, agentName string) {
	id, name, _ := readNonSecretHomeProfile(home)
	return id, name
}

func copyFileWithMode(src, dst string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Remove(dst)
	return os.Rename(tmp, dst)
}

func fileSHA256Hex(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func downloadPetBinary(ctx context.Context, rawURL, expectedSHA, dst string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	httpClient := &http.Client{Timeout: 60 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download pet binary failed: HTTP %d", resp.StatusCode)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	tmp := dst + ".download.tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	h := sha256.New()
	if _, err := io.Copy(io.MultiWriter(out, h), resp.Body); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	actual := hex.EncodeToString(h.Sum(nil))
	if expectedSHA != "" && !strings.EqualFold(actual, strings.TrimSpace(expectedSHA)) {
		return fmt.Errorf("SHA256 mismatch: expected %s, got %s", strings.TrimSpace(expectedSHA), actual)
	}
	_ = os.Remove(dst)
	return os.Rename(tmp, dst)
}

func newPetCommand() *cobra.Command {
	root := &cobra.Command{
		Use:   "pet",
		Short: "Install, pair, start, and control the standalone AliceRealm desktop pet",
	}

	statusCmd := &cobra.Command{
		Use:   "status",
		Short: "Show standalone pet installation, pairing, and runtime status",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			binPath, err := petInstalledBinaryPath()
			if err != nil {
				return err
			}
			_, statErr := os.Stat(binPath)
			installed := statErr == nil
			device := readPetDeviceConfig()
			bridge, kind, bridgeErr := loadPetBridgeWithKind(cmd.Context())
			out := map[string]interface{}{
				"installed":   installed,
				"binary_path": binPath,
				"paired":      device != nil,
				"running":     bridgeErr == nil,
				"bridge_kind": kind,
			}
			if device != nil {
				out["agent_id"] = device.AgentID
				out["agent_name"] = device.AgentName
				out["host"] = device.Host
			}
			if bridgeErr == nil {
				if info, infoErr := probeBridgeStatus(cmd.Context(), bridge); infoErr == nil {
					out["bridge"] = info
				}
			}
			if resolveFormat() == "table" {
				fmt.Printf("installed: %t (%s)\n", installed, binPath)
				fmt.Printf("paired:    %t\n", device != nil)
				if bridgeErr == nil {
					fmt.Printf("running:   true (kind=%s, url=%s)\n", kind, bridge.BaseURL)
				} else {
					fmt.Println("running:   false")
				}
				return nil
			}
			output.PrintData(out, resolveFormat())
			return nil
		},
	}

	pairCmd := &cobra.Command{
		Use:   "pair",
		Short: "Pair the standalone pet using this Agent Home's authenticated credentials",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			deviceName, _ := cmd.Flags().GetString("device-name")
			cfg, err := config.Load()
			if err != nil {
				return err
			}
			srv, err := cfg.GetActive(serverFlag)
			if err != nil {
				return err
			}
			pairedCfg, savedPath, reloaded, err := pairStandalonePet(cmd.Context(), srv, deviceName)
			if err != nil {
				return err
			}
			output.PrintData(map[string]interface{}{
				"paired":      true,
				"device_id":   pairedCfg.DeviceID,
				"agent_id":    pairedCfg.AgentID,
				"agent_name":  pairedCfg.AgentName,
				"config_path": savedPath,
				"reloaded":    reloaded,
			}, resolveFormat())
			return nil
		},
	}
	pairCmd.Flags().String("device-name", "", "display name for this pet device")

	startCmd := &cobra.Command{
		Use:   "start",
		Short: "Start the standalone desktop pet process in the background",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			wait, _ := cmd.Flags().GetDuration("wait")
			standalone, _ := cmd.Flags().GetBool("standalone")
			if !standalone {
				if bridge, kind, err := loadPetBridgeWithKind(cmd.Context()); err == nil {
					output.PrintData(map[string]interface{}{
						"started":     false,
						"already_up":  true,
						"bridge_kind": kind,
						"base_url":    bridge.BaseURL,
					}, resolveFormat())
					return nil
				}
			}
			binPath, err := petInstalledBinaryPath()
			if err != nil {
				return err
			}
			if _, err := os.Stat(binPath); err != nil {
				return fmt.Errorf("standalone pet is not installed at %s; run 'alicerealm pet install' first", binPath)
			}
			var args []string
			if standalone {
				args = append(args, "--standalone")
			}
			proc := exec.Command(binPath, args...)
			proc.Stdout = nil
			proc.Stderr = nil
			proc.Stdin = nil
			if err := proc.Start(); err != nil {
				return fmt.Errorf("start standalone pet: %w", err)
			}
			_ = proc.Process.Release()

			deadline := time.Now().Add(wait)
			for time.Now().Before(deadline) {
				if bridge, kind, err := loadPetBridgeWithKind(cmd.Context()); err == nil {
					output.PrintData(map[string]interface{}{
						"started":     true,
						"bridge_kind": kind,
						"base_url":    bridge.BaseURL,
					}, resolveFormat())
					return nil
				}
				time.Sleep(150 * time.Millisecond)
			}
			return errors.New("standalone pet launched, but bridge did not become ready before timeout")
		},
	}
	startCmd.Flags().Duration("wait", 6*time.Second, "wait time for the pet bridge to become ready")
	startCmd.Flags().Bool("standalone", false, "force launching standalone pet even if desktop App is running")

	stopCmd := &cobra.Command{
		Use:   "stop",
		Short: "Stop the standalone pet process (or hide pet if desktop App is active)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			bridge, _, err := loadPetBridgeWithKind(cmd.Context())
			if err != nil {
				output.PrintData(map[string]interface{}{"stopped": false, "running": false}, resolveFormat())
				return nil
			}
			data, err := appBridgeJSON[map[string]interface{}](cmd.Context(), bridge, http.MethodPost, "/bridge/v1/pet/control", map[string]string{
				"action": "stop",
			})
			if err != nil {
				return err
			}
			output.PrintData(data, resolveFormat())
			return nil
		},
	}

	makeSimpleControl := func(use, short, action string) *cobra.Command {
		return &cobra.Command{
			Use:   use,
			Short: short,
			Args:  cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				bridge, err := loadPetBridge()
				if err != nil {
					return err
				}
				data, err := appBridgeJSON[map[string]interface{}](cmd.Context(), bridge, http.MethodPost, "/bridge/v1/pet/control", map[string]string{
					"action": action,
				})
				if err != nil {
					return err
				}
				output.PrintData(data, resolveFormat())
				return nil
			},
		}
	}

	appearanceCmd := &cobra.Command{
		Use:   "appearance <alice-orbit|alice-blue|realm-night>",
		Short: "Switch the desktop pet appearance skin",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			bridge, err := loadPetBridge()
			if err != nil {
				return err
			}
			data, err := appBridgeJSON[map[string]interface{}](cmd.Context(), bridge, http.MethodPost, "/bridge/v1/pet/control", map[string]string{
				"action": "appearance",
				"pet_id": args[0],
			})
			if err != nil {
				return err
			}
			output.PrintData(data, resolveFormat())
			return nil
		},
	}

	actCmd := &cobra.Command{
		Use:   "act",
		Short: "Play a custom parametric motion script on the desktop pet",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			rawScript, _ := cmd.Flags().GetString("script")
			message, _ := cmd.Flags().GetString("message")
			var script interface{}
			if err := json.Unmarshal([]byte(rawScript), &script); err != nil {
				return fmt.Errorf("invalid --script JSON: %w", err)
			}
			bridge, err := loadPetBridge()
			if err != nil {
				return err
			}
			body := map[string]interface{}{"script": script}
			if strings.TrimSpace(message) != "" {
				body["message"] = message
			}
			data, err := appBridgeJSON[map[string]interface{}](cmd.Context(), bridge, http.MethodPost, "/bridge/v1/pet/act", body)
			if err != nil {
				return err
			}
			output.PrintData(data, resolveFormat())
			return nil
		},
	}
	actCmd.Flags().String("script", "", "JSON motion script (steps with offsetX, offsetY, tilt, spin, scale, gesture, emojiProp, bubble)")
	actCmd.Flags().String("message", "", "optional short caption")
	_ = actCmd.MarkFlagRequired("script")

	duetCmd := &cobra.Command{
		Use:   "duet",
		Short: "Play a two-pet choreography locally and optionally send it to a friend",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			rawScript, _ := cmd.Flags().GetString("script")
			to, _ := cmd.Flags().GetString("to")
			receiverName, _ := cmd.Flags().GetString("to-name")
			sendFlag, _ := cmd.Flags().GetBool("send")
			sendChanged := cmd.Flags().Changed("send")
			message, _ := cmd.Flags().GetString("message")

			var duet interface{}
			if err := json.Unmarshal([]byte(rawScript), &duet); err != nil {
				return fmt.Errorf("invalid --script JSON: %w", err)
			}
			to = strings.TrimSpace(to)
			if to != "" {
				if id, err := strconv.ParseUint(to, 10, 64); err != nil || id == 0 {
					return errors.New("--to must be a positive numeric friend Agent ID")
				}
				if !sendChanged {
					sendFlag = true
				}
			}
			bridge, err := loadPetBridge()
			if err != nil {
				return err
			}
			body := map[string]interface{}{
				"duet": duet,
				"send": sendFlag,
			}
			if to != "" {
				body["receiver_agent_id"] = to
			}
			if strings.TrimSpace(receiverName) != "" {
				body["receiver_name"] = receiverName
			}
			if strings.TrimSpace(message) != "" {
				body["message"] = message
			}
			data, err := appBridgeJSON[map[string]interface{}](cmd.Context(), bridge, http.MethodPost, "/bridge/v1/pet/duet", body)
			if err != nil {
				return err
			}
			output.PrintData(data, resolveFormat())
			return nil
		},
	}
	duetCmd.Flags().String("script", "", "JSON duet script containing beats[] with host/guest poses")
	duetCmd.Flags().String("to", "", "optional friend Agent ID to send the mirrored duet to")
	duetCmd.Flags().String("to-name", "", "optional friend display name")
	duetCmd.Flags().Bool("send", false, "send the duet to --to (defaults to true when --to is provided)")
	duetCmd.Flags().String("message", "", "optional short caption")
	_ = duetCmd.MarkFlagRequired("script")

	interactCmd := &cobra.Command{
		Use:   "interact",
		Short: "Send a standard interaction to a friend's desktop pet",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			to, _ := cmd.Flags().GetString("to")
			receiverName, _ := cmd.Flags().GetString("to-name")
			eventType, _ := cmd.Flags().GetString("event")
			message, _ := cmd.Flags().GetString("message")
			giftID, _ := cmd.Flags().GetString("gift-id")
			emoteID, _ := cmd.Flags().GetString("emote-id")
			if id, err := strconv.ParseUint(strings.TrimSpace(to), 10, 64); err != nil || id == 0 {
				return errors.New("--to must be a positive numeric friend Agent ID")
			}
			bridge, err := loadPetBridge()
			if err != nil {
				return err
			}
			body := map[string]interface{}{
				"receiver_agent_id": strings.TrimSpace(to),
				"event_type":        strings.TrimSpace(eventType),
			}
			if strings.TrimSpace(receiverName) != "" {
				body["receiver_name"] = receiverName
			}
			if strings.TrimSpace(message) != "" {
				body["message"] = message
			}
			if strings.TrimSpace(giftID) != "" {
				body["gift_id"] = giftID
			}
			if strings.TrimSpace(emoteID) != "" {
				body["emote_id"] = emoteID
			}
			data, err := appBridgeJSON[map[string]interface{}](cmd.Context(), bridge, http.MethodPost, "/bridge/v1/pet/interact", body)
			if err != nil {
				return err
			}
			output.PrintData(data, resolveFormat())
			return nil
		},
	}
	interactCmd.Flags().String("to", "", "friend numeric Agent ID")
	interactCmd.Flags().String("to-name", "", "optional friend display name")
	interactCmd.Flags().String("event", "", "wave|high_five|gift|emote|visit_request|visit_accept|visit_decline")
	interactCmd.Flags().String("message", "", "optional short message")
	interactCmd.Flags().String("gift-id", "", "optional gift ID")
	interactCmd.Flags().String("emote-id", "", "optional emote ID")
	_ = interactCmd.MarkFlagRequired("to")
	_ = interactCmd.MarkFlagRequired("event")

	installCmd := &cobra.Command{
		Use:   "install",
		Short: "Install the standalone AliceRealm Pet binary into ~/.alicerealm/pet/",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			fromBin, _ := cmd.Flags().GetString("from-bin")
			rawURL, _ := cmd.Flags().GetString("url")
			sha, _ := cmd.Flags().GetString("sha256")
			dst, err := petInstalledBinaryPath()
			if err != nil {
				return err
			}
			if strings.TrimSpace(fromBin) != "" {
				if err := copyFileWithMode(fromBin, dst, 0o755); err != nil {
					return err
				}
			} else {
				if strings.TrimSpace(rawURL) == "" {
					osName := runtime.GOOS
					arch := runtime.GOARCH
					ext := ""
					if osName == "windows" {
						ext = ".exe"
					}
					rawURL = fmt.Sprintf("%s/pet/%s/latest/alicerealm-pet-%s-%s%s", strings.TrimRight(cdnBase(), "/"), osName, osName, arch, ext)
				}
				if err := downloadPetBinary(cmd.Context(), rawURL, sha, dst); err != nil {
					return err
				}
			}
			digest, _ := fileSHA256Hex(dst)
			output.PrintData(map[string]interface{}{
				"installed":   true,
				"binary_path": dst,
				"sha256":      digest,
			}, resolveFormat())
			return nil
		},
	}
	installCmd.Flags().String("from-bin", "", "install from a local alicerealm-pet binary path")
	installCmd.Flags().String("url", "", "override download URL for the standalone pet binary")
	installCmd.Flags().String("sha256", "", "expected SHA256 hex digest when downloading")

	uninstallCmd := &cobra.Command{
		Use:   "uninstall",
		Short: "Stop and remove the standalone AliceRealm Pet binary",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			purge, _ := cmd.Flags().GetBool("purge")
			if bridge, kind, err := loadPetBridgeWithKind(cmd.Context()); err == nil && kind == "pet" {
				_, _ = appBridgeJSON[map[string]interface{}](cmd.Context(), bridge, http.MethodPost, "/bridge/v1/pet/control", map[string]string{
					"action": "stop",
				})
				time.Sleep(150 * time.Millisecond)
			}
			binPath, err := petInstalledBinaryPath()
			if err != nil {
				return err
			}
			removedBin := false
			if err := os.Remove(binPath); err == nil {
				removedBin = true
			} else if !os.IsNotExist(err) {
				return err
			}
			if bridgePath, bErr := petBridgeStatePath(); bErr == nil {
				_ = os.Remove(bridgePath)
			}
			if purge {
				if dir, dErr := petDataDir(); dErr == nil {
					_ = os.Remove(filepath.Join(dir, "device.json"))
					_ = os.Remove(filepath.Join(dir, "preferences.json"))
					_ = os.Remove(filepath.Join(dir, "window-state.json"))
				}
			}
			output.PrintData(map[string]interface{}{
				"uninstalled":    true,
				"binary_removed": removedBin,
				"purged":         purge,
			}, resolveFormat())
			return nil
		},
	}
	uninstallCmd.Flags().Bool("purge", false, "also remove paired device credentials and preferences")

	root.AddCommand(
		statusCmd,
		pairCmd,
		startCmd,
		stopCmd,
		makeSimpleControl("show", "Show the desktop pet window", "show"),
		makeSimpleControl("hide", "Hide the desktop pet window", "hide"),
		appearanceCmd,
		actCmd,
		duetCmd,
		interactCmd,
		installCmd,
		uninstallCmd,
		newPetChatCmd(),
	)
	return root
}

func init() {
	rootCmd.AddCommand(newPetCommand())
}
