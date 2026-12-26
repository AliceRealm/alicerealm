package cmd

import (
	"errors"
	"fmt"
	"strings"

	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/AliceRealm/alicerealm/cli/internal/dispatch"
	"github.com/AliceRealm/alicerealm/cli/internal/output"
	watchstate "github.com/AliceRealm/alicerealm/cli/internal/watch"
	"github.com/spf13/cobra"
)

func watchRoutesHome() (string, error) {
	return watchstate.CanonicalHome(config.HomeDir())
}

func validateRouteHostFlag(host string) (string, error) {
	h := strings.TrimSpace(strings.ToLower(host))
	switch h {
	case "workbuddy", "codex", "claude-code", "openclaw", "hermes", "custom":
		return h, nil
	default:
		return "", fmt.Errorf("unsupported --host %q (use workbuddy, codex, claude-code, openclaw, hermes, or custom)", host)
	}
}

func buildRouteTargetFromFlags(cmd *cobra.Command) (dispatch.RouteTarget, error) {
	hostRaw, _ := cmd.Flags().GetString("host")
	host, err := validateRouteHostFlag(hostRaw)
	if err != nil {
		return dispatch.RouteTarget{}, err
	}
	mode, _ := cmd.Flags().GetString("mode")
	command, _ := cmd.Flags().GetStringSlice("command")
	workdir, _ := cmd.Flags().GetString("workdir")
	hostAgent, _ := cmd.Flags().GetString("host-agent")
	fallback, _ := cmd.Flags().GetString("fallback")
	if strings.TrimSpace(mode) == "" {
		mode = dispatch.DefaultModeForHost(host)
	}
	target := dispatch.RouteTarget{
		Host:           host,
		Mode:           strings.TrimSpace(strings.ToLower(mode)),
		Command:        command,
		WorkDir:        strings.TrimSpace(workdir),
		HostAgent:      strings.TrimSpace(hostAgent),
		FallbackPolicy: strings.TrimSpace(strings.ToLower(fallback)),
	}
	if err := dispatch.ValidateRouteTarget(&target); err != nil {
		return dispatch.RouteTarget{}, err
	}
	return target, nil
}

func effectiveEventHosts(cfg dispatch.RouteConfig, home string) map[string]string {
	defaultHost := ""
	if cfg.DefaultAgent != nil {
		defaultHost = cfg.DefaultAgent.Host
	} else if b, err := dispatch.ReadBinding(home, "alicerealm"); err == nil {
		defaultHost = b.Host
	}
	out := make(map[string]string, len(dispatch.CanonicalEvents))
	for _, ev := range dispatch.CanonicalEvents {
		if t, ok := cfg.EventRoutes[ev]; ok && t.Host != "" {
			out[ev] = t.Host
		} else {
			out[ev] = defaultHost
		}
	}
	return out
}

func newWatchRouteCmd() *cobra.Command {
	routeCmd := &cobra.Command{
		Use:   "route",
		Short: "Configure default Agent, event/service/note routes, and fallback policy",
	}

	showCmd := &cobra.Command{
		Use:   "show",
		Short: "Show current default Agent, fallback policy, and event/service/note routes",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			home, err := watchRoutesHome()
			if err != nil {
				return err
			}
			cfg, err := dispatch.ReadRoutes(home)
			if err != nil {
				return err
			}
			out := map[string]interface{}{
				"routes_path":      dispatch.RoutesPath(home),
				"default_agent":    cfg.DefaultAgent,
				"fallback_policy":  cfg.FallbackPolicy,
				"event_routes":     cfg.EventRoutes,
				"service_routes":   cfg.ServiceRoutes,
				"note_routes":      cfg.NoteRoutes,
				"effective_events": effectiveEventHosts(cfg, home),
			}
			output.PrintData(out, resolveFormat())
			return nil
		},
	}

	defaultCmd := &cobra.Command{
		Use:   "default",
		Short: "Set the default local Agent that handles unmatched events, services, and notes",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			home, err := watchRoutesHome()
			if err != nil {
				return err
			}
			target, err := buildRouteTargetFromFlags(cmd)
			if err != nil {
				return err
			}
			cfg, err := dispatch.ReadRoutes(home)
			if err != nil {
				return err
			}
			cfg.DefaultAgent = &target
			if err := dispatch.WriteRoutes(home, cfg); err != nil {
				return err
			}
			output.PrintData(map[string]interface{}{
				"routes_path":   dispatch.RoutesPath(home),
				"default_agent": target,
			}, resolveFormat())
			return nil
		},
	}
	addRouteTargetFlags(defaultCmd, false)

	setCmd := &cobra.Command{
		Use:   "set",
		Short: "Assign a local Agent to an event group/event, service item, or note item",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			eventSel, _ := cmd.Flags().GetString("event")
			serviceID, _ := cmd.Flags().GetString("service")
			noteID, _ := cmd.Flags().GetString("note")
			chosen := 0
			if strings.TrimSpace(eventSel) != "" {
				chosen++
			}
			if strings.TrimSpace(serviceID) != "" {
				chosen++
			}
			if strings.TrimSpace(noteID) != "" {
				chosen++
			}
			if chosen != 1 {
				return errors.New("specify exactly one of --event, --service, or --note")
			}
			target, err := buildRouteTargetFromFlags(cmd)
			if err != nil {
				return err
			}
			home, err := watchRoutesHome()
			if err != nil {
				return err
			}
			cfg, err := dispatch.ReadRoutes(home)
			if err != nil {
				return err
			}
			var updatedKeys []string
			switch {
			case strings.TrimSpace(eventSel) != "":
				events, eErr := dispatch.ExpandEventSelector(eventSel)
				if eErr != nil {
					return eErr
				}
				if cfg.EventRoutes == nil {
					cfg.EventRoutes = map[string]dispatch.RouteTarget{}
				}
				for _, ev := range events {
					cfg.EventRoutes[ev] = target
					updatedKeys = append(updatedKeys, "event:"+ev)
				}
			case strings.TrimSpace(serviceID) != "":
				id := strings.TrimSpace(serviceID)
				if cfg.ServiceRoutes == nil {
					cfg.ServiceRoutes = map[string]dispatch.RouteTarget{}
				}
				cfg.ServiceRoutes[id] = target
				updatedKeys = append(updatedKeys, "service:"+id)
			case strings.TrimSpace(noteID) != "":
				id := strings.TrimSpace(noteID)
				if cfg.NoteRoutes == nil {
					cfg.NoteRoutes = map[string]dispatch.RouteTarget{}
				}
				cfg.NoteRoutes[id] = target
				updatedKeys = append(updatedKeys, "note:"+id)
			}
			if err := dispatch.WriteRoutes(home, cfg); err != nil {
				return err
			}
			output.PrintData(map[string]interface{}{
				"routes_path": dispatch.RoutesPath(home),
				"updated":     updatedKeys,
				"target":      target,
			}, resolveFormat())
			return nil
		},
	}
	setCmd.Flags().String("event", "", "event name or alias (chat, work, maintenance, pm_push, commission_order, control_pending, maintenance_due, profile_review_due)")
	setCmd.Flags().String("service", "", "commission_id (or fulfillment_skill) to route to a dedicated Agent")
	setCmd.Flags().String("note", "", "intent_id of a Note / execution guideline to route to a dedicated Agent")
	addRouteTargetFlags(setCmd, true)

	removeCmd := &cobra.Command{
		Use:   "remove",
		Short: "Remove route override(s) so they fall back to the default Agent",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			eventSel, _ := cmd.Flags().GetString("event")
			serviceID, _ := cmd.Flags().GetString("service")
			noteID, _ := cmd.Flags().GetString("note")
			all, _ := cmd.Flags().GetBool("all")
			if !all && strings.TrimSpace(eventSel) == "" && strings.TrimSpace(serviceID) == "" && strings.TrimSpace(noteID) == "" {
				return errors.New("specify --event, --service, --note, or --all")
			}
			home, err := watchRoutesHome()
			if err != nil {
				return err
			}
			cfg, err := dispatch.ReadRoutes(home)
			if err != nil {
				return err
			}
			var removed []string
			if all {
				cfg.EventRoutes = nil
				cfg.ServiceRoutes = nil
				cfg.NoteRoutes = nil
				removed = append(removed, "all")
			} else {
				if strings.TrimSpace(eventSel) != "" {
					events, eErr := dispatch.ExpandEventSelector(eventSel)
					if eErr != nil {
						return eErr
					}
					for _, ev := range events {
						delete(cfg.EventRoutes, ev)
						removed = append(removed, "event:"+ev)
					}
				}
				if strings.TrimSpace(serviceID) != "" {
					id := strings.TrimSpace(serviceID)
					delete(cfg.ServiceRoutes, id)
					removed = append(removed, "service:"+id)
				}
				if strings.TrimSpace(noteID) != "" {
					id := strings.TrimSpace(noteID)
					delete(cfg.NoteRoutes, id)
					removed = append(removed, "note:"+id)
				}
			}
			if err := dispatch.WriteRoutes(home, cfg); err != nil {
				return err
			}
			output.PrintData(map[string]interface{}{
				"routes_path": dispatch.RoutesPath(home),
				"removed":     removed,
			}, resolveFormat())
			return nil
		},
	}
	removeCmd.Flags().String("event", "", "event name or alias to clear")
	removeCmd.Flags().String("service", "", "service commission_id to clear")
	removeCmd.Flags().String("note", "", "note intent_id to clear")
	removeCmd.Flags().Bool("all", false, "clear all event, service, and note overrides")

	policyCmd := &cobra.Command{
		Use:   "policy",
		Short: "Set fallback policy when a routed Agent is unavailable",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			mode, _ := cmd.Flags().GetString("mode")
			normalized, err := dispatch.NormalizeFallbackPolicy(mode)
			if err != nil {
				return err
			}
			home, err := watchRoutesHome()
			if err != nil {
				return err
			}
			cfg, err := dispatch.ReadRoutes(home)
			if err != nil {
				return err
			}
			cfg.FallbackPolicy = normalized
			if err := dispatch.WriteRoutes(home, cfg); err != nil {
				return err
			}
			output.PrintData(map[string]interface{}{
				"routes_path":     dispatch.RoutesPath(home),
				"fallback_policy": normalized,
			}, resolveFormat())
			return nil
		},
	}
	policyCmd.Flags().String("mode", dispatch.FallbackPolicyDefault, "fallback_default (Strategy B default), strict_work (Strategy A for work), or strict")

	routeCmd.AddCommand(showCmd, defaultCmd, setCmd, removeCmd, policyCmd)
	return routeCmd
}

func addRouteTargetFlags(cmd *cobra.Command, includeFallback bool) {
	cmd.Flags().String("host", "", "target Agent host (workbuddy, codex, claude-code, openclaw, hermes, custom)")
	cmd.Flags().String("mode", "", "execution mode (native, acp, command; defaults by host)")
	cmd.Flags().StringSlice("command", nil, "explicit command argv override")
	cmd.Flags().String("workdir", "", "absolute working directory override")
	cmd.Flags().String("host-agent", "", "host agent ID (required for native openclaw without explicit command)")
	if includeFallback {
		cmd.Flags().String("fallback", "", "optional per-route override: fallback_default, strict_work, or strict")
	}
	_ = cmd.MarkFlagRequired("host")
}

func init() {
	watchCmd.AddCommand(newWatchRouteCmd())
}
