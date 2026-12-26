package dispatch

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRoutingHelperProcess(t *testing.T) {
	if os.Getenv("ROUTE_TEST_HELPER") != "1" {
		return
	}
	fmt.Print(os.Getenv("ROUTE_TEST_OUTPUT"))
	os.Exit(0)
}

func testHelperCommand(t *testing.T, output string) ([]string, map[string]string) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return []string{exe, "-test.run=TestRoutingHelperProcess"}, map[string]string{
		"ROUTE_TEST_HELPER": "1",
		"ROUTE_TEST_OUTPUT": output,
	}
}

func TestExpandEventSelector(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"chat", []string{"pm_push"}},
		{"work", []string{"commission_order"}},
		{"maintenance", []string{"control_pending", "maintenance_due", "profile_review_due"}},
		{"pm_push", []string{"pm_push"}},
		{"commission_order", []string{"commission_order"}},
		{"control_pending", []string{"control_pending"}},
		{"maintenance_due", []string{"maintenance_due"}},
		{"profile_review_due", []string{"profile_review_due"}},
	}
	for _, tc := range cases {
		got, err := ExpandEventSelector(tc.in)
		if err != nil {
			t.Fatalf("ExpandEventSelector(%q) unexpected err: %v", tc.in, err)
		}
		if strings.Join(got, ",") != strings.Join(tc.want, ",") {
			t.Fatalf("ExpandEventSelector(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
	if _, err := ExpandEventSelector("unknown_event"); err == nil {
		t.Fatal("expected error for unknown event selector")
	}
}

func TestResolveTargetPrecedence(t *testing.T) {
	b := Binding{
		Host:    "workbuddy",
		Mode:    "acp",
		Command: []string{"wb"},
		EventRoutes: map[string]RouteTarget{
			"commission_order": {Host: "codex"},
			"pm_push":          {Host: "claude-code"},
		},
		ServiceRoutes: map[string]RouteTarget{
			"4201": {Host: "hermes"},
		},
		NoteRoutes: map[string]RouteTarget{
			"8801": {Host: "openclaw", HostAgent: "notes-agent"},
		},
	}

	// Note route beats service, event, and default.
	r := b.ResolveTarget(Request{Kind: "commission_intake", ServiceID: "4201", NoteID: "8801"})
	if r.Source != "note:8801" || r.Binding.Host != "openclaw" {
		t.Fatalf("expected note:8801 -> openclaw, got %s -> %s", r.Source, r.Binding.Host)
	}
	// Service route beats event and default.
	r = b.ResolveTarget(Request{Kind: "commission_fulfillment", ServiceID: "4201"})
	if r.Source != "service:4201" || r.Binding.Host != "hermes" {
		t.Fatalf("expected service:4201 -> hermes, got %s -> %s", r.Source, r.Binding.Host)
	}
	// Event route beats default (including commission_* normalization).
	r = b.ResolveTarget(Request{Kind: "commission_intake", ServiceID: "9999"})
	if r.Source != "event:commission_order" || r.Binding.Host != "codex" {
		t.Fatalf("expected event:commission_order -> codex, got %s -> %s", r.Source, r.Binding.Host)
	}
	// Default used when no override matches.
	r = b.ResolveTarget(Request{Kind: "maintenance_due"})
	if r.Source != "default" || r.Binding.Host != "workbuddy" {
		t.Fatalf("expected default -> workbuddy, got %s -> %s", r.Source, r.Binding.Host)
	}
}

func TestRunnerFallbackPolicies(t *testing.T) {
	workDir := t.TempDir()
	defaultCmd, defaultEnv := testHelperCommand(t, "from-default")
	// Note: ALICEREALM_* env vars are disallowed by ValidateRouteTarget, so run
	// Runner directly with a helper binary that exits cleanly or a missing binary.
	missingBin := filepath.Join(workDir, "does-not-exist-agent")
	if runtime.GOOS == "windows" {
		missingBin += ".exe"
	}

	base := Binding{
		Host:    "custom",
		Mode:    "command",
		Command: defaultCmd,
		Env:     defaultEnv,
		WorkDir: workDir,
		EventRoutes: map[string]RouteTarget{
			"commission_order": {Host: "codex", Mode: "command", Command: []string{missingBin}},
			"pm_push":          {Host: "claude-code", Mode: "command", Command: []string{missingBin}},
		},
	}

	// Strategy B (default when FallbackPolicy is empty): falls back to default Agent.
	res, err := (Runner{Binding: base}).Run(context.Background(), Request{ID: "r1", Kind: "commission_order", Prompt: "hello"})
	if err != nil {
		t.Fatalf("fallback_default should succeed via default Agent, got err: %v", err)
	}
	if res.Text != "from-default" || !res.FallbackUsed || res.RouteSource != FallbackPolicyDefault || res.FallbackReason == "" {
		t.Fatalf("unexpected fallback result: %#v", res)
	}

	// Strategy A (strict_work): commission_order fails with ErrRoutedAgentUnavailable; pm_push still falls back.
	strictWork := base
	strictWork.FallbackPolicy = FallbackPolicyStrictWork
	if _, err := (Runner{Binding: strictWork}).Run(context.Background(), Request{ID: "r2", Kind: "commission_order", Prompt: "hello"}); !errors.Is(err, ErrRoutedAgentUnavailable) {
		t.Fatalf("strict_work commission_order expected ErrRoutedAgentUnavailable, got %v", err)
	}
	res, err = (Runner{Binding: strictWork}).Run(context.Background(), Request{ID: "r3", Kind: "pm_push", Prompt: "hello"})
	if err != nil || !res.FallbackUsed {
		t.Fatalf("strict_work pm_push should fall back, got res=%#v err=%v", res, err)
	}

	// Strict Strategy A (strict): all routed events fail with ErrRoutedAgentUnavailable.
	strictAll := base
	strictAll.FallbackPolicy = FallbackPolicyStrict
	if _, err := (Runner{Binding: strictAll}).Run(context.Background(), Request{ID: "r4", Kind: "pm_push", Prompt: "hello"}); !errors.Is(err, ErrRoutedAgentUnavailable) {
		t.Fatalf("strict pm_push expected ErrRoutedAgentUnavailable, got %v", err)
	}

	// Per-route fallback_policy overrides global policy.
	override := strictAll
	override.EventRoutes = map[string]RouteTarget{
		"pm_push": {Host: "claude-code", Mode: "command", Command: []string{missingBin}, FallbackPolicy: FallbackPolicyDefault},
	}
	res, err = (Runner{Binding: override}).Run(context.Background(), Request{ID: "r5", Kind: "pm_push", Prompt: "hello"})
	if err != nil || !res.FallbackUsed {
		t.Fatalf("per-route fallback_default override should fall back, got res=%#v err=%v", res, err)
	}
}

func TestReadWriteRoutesAndValidation(t *testing.T) {
	home := t.TempDir()
	// Missing file returns default config with fallback_default.
	cfg, err := ReadRoutes(home)
	if err != nil || cfg.FallbackPolicy != FallbackPolicyDefault {
		t.Fatalf("expected default routes config, got cfg=%#v err=%v", cfg, err)
	}

	cfg.DefaultAgent = &RouteTarget{Host: "workbuddy"}
	cfg.FallbackPolicy = FallbackPolicyStrictWork
	cfg.EventRoutes = map[string]RouteTarget{"commission_order": {Host: "codex"}}
	cfg.ServiceRoutes = map[string]RouteTarget{"4201": {Host: "claude-code"}}
	cfg.NoteRoutes = map[string]RouteTarget{"8801": {Host: "hermes"}}
	if err := WriteRoutes(home, cfg); err != nil {
		t.Fatalf("WriteRoutes failed: %v", err)
	}
	loaded, err := ReadRoutes(home)
	if err != nil {
		t.Fatalf("ReadRoutes failed: %v", err)
	}
	if loaded.FallbackPolicy != FallbackPolicyStrictWork || loaded.DefaultAgent == nil || loaded.DefaultAgent.Host != "workbuddy" {
		t.Fatalf("unexpected loaded routes: %#v", loaded)
	}
	if loaded.ServiceRoutes["4201"].Host != "claude-code" || loaded.NoteRoutes["8801"].Host != "hermes" {
		t.Fatalf("unexpected item routes: %#v", loaded)
	}

	// Reject ALICEREALM_* env override.
	badEnv := DefaultRouteConfig()
	badEnv.EventRoutes = map[string]RouteTarget{"pm_push": {Host: "codex", Env: map[string]string{"ALICEREALM_HOME": "/tmp"}}}
	if err := WriteRoutes(home, badEnv); err == nil {
		t.Fatal("expected error for ALICEREALM_* env override")
	}
	// Reject shell shim.
	badShim := DefaultRouteConfig()
	badShim.EventRoutes = map[string]RouteTarget{"pm_push": {Host: "custom", Command: []string{"run.bat"}}}
	if err := WriteRoutes(home, badShim); err == nil {
		t.Fatal("expected error for .bat shell shim")
	}
	// Reject alias key inside event_routes (must be canonical).
	badKey := DefaultRouteConfig()
	badKey.EventRoutes = map[string]RouteTarget{"work": {Host: "codex"}}
	if err := WriteRoutes(home, badKey); err == nil {
		t.Fatal("expected error for non-canonical alias key in event_routes")
	}
}
