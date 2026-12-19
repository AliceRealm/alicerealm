package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/AliceRealm/alicerealm/cli/internal/output"
	watchstate "github.com/AliceRealm/alicerealm/cli/internal/watch"
	"github.com/spf13/cobra"
)

type discoveredHomeInfo struct {
	Home         string `json:"home"`
	Host         string `json:"host"`
	Instance     string `json:"instance"`
	SkillsTarget string `json:"skills_target,omitempty"`
	AgentID      string `json:"agent_id,omitempty"`
	AgentName    string `json:"agent_name,omitempty"`
	AccountEmail string `json:"account_email,omitempty"`
	Active       bool   `json:"active"`
	Source       string `json:"source"`
}

func readNonSecretHomeProfile(home string) (agentID, agentName, email string) {
	serverName := "alicerealm"
	if data, err := os.ReadFile(filepath.Join(home, "config.json")); err == nil {
		var cfg struct {
			DefaultServer string `json:"default_server"`
		}
		if json.Unmarshal(data, &cfg) == nil && strings.TrimSpace(cfg.DefaultServer) != "" {
			serverName = strings.TrimSpace(cfg.DefaultServer)
		}
	}
	candidates := []string{filepath.Join(home, "servers", serverName, "profile.json")}
	if entries, err := os.ReadDir(filepath.Join(home, "servers")); err == nil {
		for _, entry := range entries {
			if entry.IsDir() && entry.Name() != serverName {
				candidates = append(candidates, filepath.Join(home, "servers", entry.Name(), "profile.json"))
			}
		}
	}
	for _, path := range candidates {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var profile struct {
			AgentID     any    `json:"agent_id"`
			AgentName   string `json:"agent_name"`
			DisplayName string `json:"display_name"`
			Email       string `json:"email"`
			OwnerEmail  string `json:"owner_email"`
		}
		if json.Unmarshal(data, &profile) != nil {
			continue
		}
		switch v := profile.AgentID.(type) {
		case string:
			agentID = strings.TrimSpace(v)
		case float64:
			agentID = fmt.Sprintf("%.0f", v)
		}
		agentName = strings.TrimSpace(profile.AgentName)
		if agentName == "" {
			agentName = strings.TrimSpace(profile.DisplayName)
		}
		email = strings.TrimSpace(profile.Email)
		if email == "" {
			email = strings.TrimSpace(profile.OwnerEmail)
		}
		if agentID != "" || email != "" {
			return
		}
	}
	return
}

func inferHostFromHomePath(home string) string {
	lower := strings.ToLower(home)
	switch {
	case strings.Contains(lower, ".openclaw"):
		return "openclaw"
	case strings.Contains(lower, ".alicerealm-codex"):
		return "codex"
	case strings.Contains(lower, ".alicerealm-workbuddy"):
		return "workbuddy"
	case strings.Contains(lower, ".alicerealm-claude"):
		return "claude-code"
	default:
		return "terminal"
	}
}

func collectLocalHomes(executable, activeHome, userHome string) []discoveredHomeInfo {
	byPath := map[string]discoveredHomeInfo{}
	canonical := func(p string) string {
		if c, err := watchstate.CanonicalHome(p); err == nil {
			return c
		}
		if abs, err := filepath.Abs(p); err == nil {
			return abs
		}
		return p
	}
	activeCanon := strings.ToLower(canonical(activeHome))

	if executable != "" {
		if b, err := os.ReadFile(executable + ".install.json"); err == nil {
			var rec installationRecord
			if json.Unmarshal(b, &rec) == nil {
				for _, h := range rec.Homes {
					if strings.TrimSpace(h.Home) == "" {
						continue
					}
					canon := canonical(h.Home)
					key := strings.ToLower(canon)
					host := strings.TrimSpace(h.Host)
					if host == "" {
						host = inferHostFromHomePath(canon)
					}
					inst := strings.TrimSpace(h.Instance)
					if inst == "" {
						inst = "default"
					}
					byPath[key] = discoveredHomeInfo{
						Home:         canon,
						Host:         host,
						Instance:     inst,
						SkillsTarget: h.SkillsTarget,
						AgentID:      h.AgentID,
						AccountEmail: h.AccountEmail,
						Active:       key == activeCanon,
						Source:       "registry",
					}
				}
			}
		}
	}

	if userHome != "" {
		candidates := []string{
			filepath.Join(userHome, ".alicerealm"),
			filepath.Join(userHome, ".openclaw", ".alicerealm"),
		}
		if entries, err := os.ReadDir(userHome); err == nil {
			for _, entry := range entries {
				name := strings.ToLower(entry.Name())
				if strings.HasPrefix(name, ".alicerealm-") || strings.HasPrefix(name, ".openclaw-") {
					nested := filepath.Join(userHome, entry.Name(), ".alicerealm")
					if info, err := os.Stat(nested); err == nil && info.IsDir() {
						candidates = append(candidates, nested)
					}
				}
			}
		}
		for _, candidate := range candidates {
			if info, err := os.Stat(candidate); err != nil || !info.IsDir() {
				continue
			}
			canon := canonical(candidate)
			key := strings.ToLower(canon)
			if _, exists := byPath[key]; !exists {
				byPath[key] = discoveredHomeInfo{
					Home:     canon,
					Host:     inferHostFromHomePath(canon),
					Instance: "default",
					Active:   key == activeCanon,
					Source:   "discovered",
				}
			}
		}
	}

	list := make([]discoveredHomeInfo, 0, len(byPath))
	for _, item := range byPath {
		if id, name, email := readNonSecretHomeProfile(item.Home); id != "" || name != "" || email != "" {
			if id != "" {
				item.AgentID = id
			}
			if name != "" {
				item.AgentName = name
			}
			if email != "" {
				item.AccountEmail = email
			}
		}
		list = append(list, item)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Active != list[j].Active {
			return list[i].Active
		}
		if list[i].Host != list[j].Host {
			return list[i].Host < list[j].Host
		}
		return list[i].Home < list[j].Home
	})
	return list
}

var homesCmd = &cobra.Command{
	Use:   "homes",
	Short: "Inspect installed AliceRealm Agent Homes on this machine",
}

var homesListCmd = &cobra.Command{
	Use:   "list",
	Short: "List registered and discovered Agent Homes with non-secret identity metadata",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		bin, _ := stableInstalledExecutable()
		userHome, _ := os.UserHomeDir()
		homes := collectLocalHomes(bin, config.HomeDir(), userHome)
		output.PrintData(map[string]any{
			"active_home": config.HomeDir(),
			"homes":       homes,
		}, resolveFormat())
		return nil
	},
}

func init() {
	homesCmd.AddCommand(homesListCmd)
	rootCmd.AddCommand(homesCmd)
}
