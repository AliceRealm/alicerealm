package dispatch

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	FallbackPolicyDefault    = "fallback_default"
	FallbackPolicyStrictWork = "strict_work"
	FallbackPolicyStrict     = "strict"
)

var ErrRoutedAgentUnavailable = errors.New("routed_agent_unavailable")

var CanonicalEvents = []string{
	"pm_push",
	"commission_order",
	"control_pending",
	"maintenance_due",
	"profile_review_due",
}

// RouteConfig persists the default Agent, fallback policy, and event/service/note
// routing overrides independently of binding.json so users can configure routing
// from CLI or desktop UI before or after starting watch.
type RouteConfig struct {
	Version        int                    `json:"version"`
	DefaultAgent   *RouteTarget           `json:"default_agent,omitempty"`
	FallbackPolicy string                 `json:"fallback_policy"`
	EventRoutes    map[string]RouteTarget `json:"event_routes,omitempty"`
	ServiceRoutes  map[string]RouteTarget `json:"service_routes,omitempty"`
	NoteRoutes     map[string]RouteTarget `json:"note_routes,omitempty"`
}

// ResolvedRoute captures the selected target binding and the routing rule that matched.
type ResolvedRoute struct {
	Source  string
	Target  RouteTarget
	Binding Binding
}

func RoutesPath(home string) string {
	return filepath.Join(home, "watch", "routes.json")
}

func DefaultRouteConfig() RouteConfig {
	return RouteConfig{
		Version:        1,
		FallbackPolicy: FallbackPolicyDefault,
	}
}

func ReadRoutes(home string) (RouteConfig, error) {
	path := RoutesPath(home)
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return DefaultRouteConfig(), nil
		}
		return RouteConfig{}, err
	}
	defer f.Close()
	raw := make([]byte, 0, 4096)
	buf := make([]byte, 4096)
	total := 0
	for {
		n, rErr := f.Read(buf)
		if n > 0 {
			total += n
			if total > maxBindingBytes {
				return RouteConfig{}, errors.New("routes config exceeds size limit")
			}
			raw = append(raw, buf[:n]...)
		}
		if rErr != nil {
			if rErr.Error() == "EOF" {
				break
			}
			return RouteConfig{}, rErr
		}
	}
	var cfg RouteConfig
	if err := decodeStrictObject(raw, &cfg); err != nil {
		return RouteConfig{}, fmt.Errorf("invalid routes config: %w", err)
	}
	if cfg.Version == 0 {
		cfg.Version = 1
	}
	if cfg.FallbackPolicy == "" {
		cfg.FallbackPolicy = FallbackPolicyDefault
	}
	if err := ValidateRouteConfig(&cfg); err != nil {
		return RouteConfig{}, err
	}
	return cfg, nil
}

func WriteRoutes(home string, cfg RouteConfig) error {
	if cfg.Version == 0 {
		cfg.Version = 1
	}
	if cfg.FallbackPolicy == "" {
		cfg.FallbackPolicy = FallbackPolicyDefault
	}
	if err := ValidateRouteConfig(&cfg); err != nil {
		return err
	}
	return WriteJSON(RoutesPath(home), cfg)
}

func NormalizeFallbackPolicy(policy string) (string, error) {
	p := strings.TrimSpace(strings.ToLower(policy))
	if p == "" {
		return FallbackPolicyDefault, nil
	}
	switch p {
	case FallbackPolicyDefault, FallbackPolicyStrictWork, FallbackPolicyStrict:
		return p, nil
	default:
		return "", fmt.Errorf("unsupported fallback_policy %q (want fallback_default, strict_work, or strict)", policy)
	}
}

func NormalizeEventKind(kind string) string {
	switch strings.TrimSpace(strings.ToLower(kind)) {
	case "commission_intake", "commission_fulfillment", "commission_clarification", "commission_order":
		return "commission_order"
	default:
		return strings.TrimSpace(strings.ToLower(kind))
	}
}

func ExpandEventSelector(selector string) ([]string, error) {
	switch strings.TrimSpace(strings.ToLower(selector)) {
	case "chat":
		return []string{"pm_push"}, nil
	case "work":
		return []string{"commission_order"}, nil
	case "maintenance":
		return []string{"control_pending", "maintenance_due", "profile_review_due"}, nil
	case "pm_push", "commission_order", "control_pending", "maintenance_due", "profile_review_due":
		return []string{strings.TrimSpace(strings.ToLower(selector))}, nil
	default:
		return nil, fmt.Errorf("unsupported event or alias %q (use chat, work, maintenance, pm_push, commission_order, control_pending, maintenance_due, or profile_review_due)", selector)
	}
}

func DefaultModeForHost(host string) string {
	switch strings.TrimSpace(strings.ToLower(host)) {
	case "workbuddy":
		return "acp"
	case "codex", "claude-code", "hermes", "openclaw":
		return "native"
	default:
		return "command"
	}
}

func DefaultBinaryForHost(host string) string {
	switch strings.TrimSpace(strings.ToLower(host)) {
	case "claude-code":
		return "claude"
	case "codex", "hermes", "openclaw":
		return strings.TrimSpace(strings.ToLower(host))
	default:
		return ""
	}
}

func ValidateRouteConfig(cfg *RouteConfig) error {
	if cfg == nil {
		return errors.New("nil routes config")
	}
	if cfg.Version != 1 {
		return fmt.Errorf("unsupported routes version %d", cfg.Version)
	}
	policy, err := NormalizeFallbackPolicy(cfg.FallbackPolicy)
	if err != nil {
		return err
	}
	cfg.FallbackPolicy = policy
	if cfg.DefaultAgent != nil {
		if err := ValidateRouteTarget(cfg.DefaultAgent); err != nil {
			return fmt.Errorf("default_agent: %w", err)
		}
	}
	for k, t := range cfg.EventRoutes {
		if _, err := ExpandEventSelector(k); err != nil || k == "chat" || k == "work" || k == "maintenance" {
			return fmt.Errorf("event_routes key %q must be a canonical event name", k)
		}
		cp := t
		if err := ValidateRouteTarget(&cp); err != nil {
			return fmt.Errorf("event_routes[%s]: %w", k, err)
		}
		cfg.EventRoutes[k] = cp
	}
	for k, t := range cfg.ServiceRoutes {
		if err := validateRouteItemKey(k); err != nil {
			return fmt.Errorf("service_routes key %q: %w", k, err)
		}
		cp := t
		if err := ValidateRouteTarget(&cp); err != nil {
			return fmt.Errorf("service_routes[%s]: %w", k, err)
		}
		cfg.ServiceRoutes[k] = cp
	}
	for k, t := range cfg.NoteRoutes {
		if err := validateRouteItemKey(k); err != nil {
			return fmt.Errorf("note_routes key %q: %w", k, err)
		}
		cp := t
		if err := ValidateRouteTarget(&cp); err != nil {
			return fmt.Errorf("note_routes[%s]: %w", k, err)
		}
		cfg.NoteRoutes[k] = cp
	}
	return nil
}

func validateRouteItemKey(key string) error {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" || len(trimmed) > 128 || strings.ContainsAny(trimmed, "\x00\r\n/\\") {
		return errors.New("invalid route item key")
	}
	return nil
}

// ValidateRouteTarget checks syntax, security boundaries, and policy without
// rejecting uninstalled executables so fallback_default (Strategy B) works.
func ValidateRouteTarget(t *RouteTarget) error {
	if t == nil {
		return errors.New("route target is required")
	}
	t.Host = strings.TrimSpace(strings.ToLower(t.Host))
	if t.Host == "" || strings.ContainsAny(t.Host, "\x00\r\n ") {
		return errors.New("invalid route host")
	}
	if t.Mode == "" {
		t.Mode = DefaultModeForHost(t.Host)
	}
	switch t.Mode {
	case "native", "acp", "command":
	default:
		return fmt.Errorf("unsupported route mode %q", t.Mode)
	}
	if t.Mode == "native" && t.Host == "openclaw" && strings.TrimSpace(t.HostAgent) == "" {
		// Allow openclaw route without host_agent only when explicit command is given;
		// otherwise note that host_agent will be needed at runtime.
		if len(t.Command) == 0 {
			return errors.New("openclaw native route requires host_agent or explicit command")
		}
	}
	for _, v := range append(append(append([]string{}, t.Command...), t.Args...), t.MainCommand...) {
		if strings.ContainsRune(v, 0) {
			return errors.New("NUL in route command argv")
		}
	}
	if len(t.Command) > 0 {
		switch strings.ToLower(filepath.Ext(t.Command[0])) {
		case ".cmd", ".bat", ".ps1":
			return errors.New("bind a native executable or explicit interpreter and script argv, not a shell shim")
		}
	}
	if len(t.MainCommand) > 0 {
		switch strings.ToLower(filepath.Ext(t.MainCommand[0])) {
		case ".cmd", ".bat", ".ps1":
			return errors.New("bind a native main bridge executable or explicit interpreter and script argv, not a shell shim")
		}
	}
	if t.WorkDir != "" && (!filepath.IsAbs(t.WorkDir) || strings.ContainsRune(t.WorkDir, 0)) {
		return errors.New("route workdir must be absolute")
	}
	if t.SkillsDir != "" && (!filepath.IsAbs(t.SkillsDir) || strings.ContainsRune(t.SkillsDir, 0)) {
		return errors.New("route skills_dir must be absolute")
	}
	if strings.ContainsRune(t.HostAgent, 0) || strings.HasPrefix(t.HostAgent, "-") {
		return errors.New("invalid route host_agent")
	}
	for k, v := range t.Env {
		if k == "" || strings.ContainsAny(k, "=\x00") || strings.ContainsRune(v, 0) || strings.HasPrefix(strings.ToUpper(k), "ALICEREALM_") {
			return errors.New("route env must not override AliceRealm routing")
		}
	}
	if t.TimeoutSeconds != 0 && (t.TimeoutSeconds < 1 || t.TimeoutSeconds > 3600) {
		return errors.New("route timeout_seconds must be 1..3600")
	}
	if t.FallbackPolicy != "" {
		normalized, err := NormalizeFallbackPolicy(t.FallbackPolicy)
		if err != nil {
			return err
		}
		t.FallbackPolicy = normalized
	}
	return nil
}

// ApplyRoutes overlays routes.json onto a loaded Binding.
func ApplyRoutes(b *Binding, cfg RouteConfig) {
	if b == nil {
		return
	}
	if cfg.FallbackPolicy != "" {
		b.FallbackPolicy = cfg.FallbackPolicy
	}
	if len(cfg.EventRoutes) > 0 {
		b.EventRoutes = cloneRouteMap(cfg.EventRoutes)
	}
	if len(cfg.ServiceRoutes) > 0 {
		b.ServiceRoutes = cloneRouteMap(cfg.ServiceRoutes)
	}
	if len(cfg.NoteRoutes) > 0 {
		b.NoteRoutes = cloneRouteMap(cfg.NoteRoutes)
	}
}

func cloneRouteMap(src map[string]RouteTarget) map[string]RouteTarget {
	dst := make(map[string]RouteTarget, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func (b Binding) EffectiveFallbackPolicy() string {
	if p, err := NormalizeFallbackPolicy(b.FallbackPolicy); err == nil {
		return p
	}
	return FallbackPolicyDefault
}

func (b Binding) ResolveTarget(req Request) ResolvedRoute {
	noteID := strings.TrimSpace(req.NoteID)
	if noteID != "" && len(b.NoteRoutes) > 0 {
		if t, ok := b.NoteRoutes[noteID]; ok {
			return ResolvedRoute{Source: "note:" + noteID, Target: t, Binding: t.ToBinding(b)}
		}
	}
	serviceID := strings.TrimSpace(req.ServiceID)
	if serviceID != "" && len(b.ServiceRoutes) > 0 {
		if t, ok := b.ServiceRoutes[serviceID]; ok {
			return ResolvedRoute{Source: "service:" + serviceID, Target: t, Binding: t.ToBinding(b)}
		}
	}
	eventKind := NormalizeEventKind(req.Kind)
	if eventKind != "" && len(b.EventRoutes) > 0 {
		if t, ok := b.EventRoutes[eventKind]; ok {
			return ResolvedRoute{Source: "event:" + eventKind, Target: t, Binding: t.ToBinding(b)}
		}
	}
	return ResolvedRoute{Source: "default", Binding: b}
}

func (t RouteTarget) ToBinding(base Binding) Binding {
	out := base
	out.Host = strings.TrimSpace(strings.ToLower(t.Host))
	if t.Mode != "" {
		out.Mode = t.Mode
	} else {
		out.Mode = DefaultModeForHost(out.Host)
	}
	if len(t.Command) > 0 {
		out.Command = append([]string{}, t.Command...)
	} else if out.Mode == "native" {
		if bin := DefaultBinaryForHost(out.Host); bin != "" {
			out.Command = []string{bin}
		} else {
			out.Command = nil
		}
	} else {
		out.Command = nil
	}
	out.Args = append([]string{}, t.Args...)
	if t.WorkDir != "" {
		out.WorkDir = t.WorkDir
	} else if base.Home != "" {
		candidate := filepath.Join(base.Home, "workspaces", out.Host)
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			out.WorkDir = candidate
		}
	}
	if t.SkillsDir != "" {
		out.SkillsDir = t.SkillsDir
	}
	if t.Env != nil {
		envCopy := make(map[string]string, len(t.Env))
		for k, v := range t.Env {
			envCopy[k] = v
		}
		out.Env = envCopy
	} else {
		out.Env = nil
	}
	out.HostAgent = t.HostAgent
	out.MainSessionID = t.MainSessionID
	out.MainCommand = append([]string{}, t.MainCommand...)
	if t.TimeoutSeconds > 0 {
		out.TimeoutSeconds = t.TimeoutSeconds
	}
	// Clear nested routes so Runner executes this target directly without recursing.
	out.EventRoutes = nil
	out.ServiceRoutes = nil
	out.NoteRoutes = nil
	return out
}

func ShouldFallbackToDefault(base Binding, resolved ResolvedRoute, req Request) bool {
	if resolved.Source == "default" {
		return false
	}
	policy := base.EffectiveFallbackPolicy()
	if strings.TrimSpace(resolved.Target.FallbackPolicy) != "" {
		if override, err := NormalizeFallbackPolicy(resolved.Target.FallbackPolicy); err == nil {
			policy = override
		}
	}
	switch policy {
	case FallbackPolicyStrict:
		return false
	case FallbackPolicyStrictWork:
		if NormalizeEventKind(req.Kind) == "commission_order" || strings.HasPrefix(resolved.Source, "service:") {
			return false
		}
		return true
	default:
		return true
	}
}
