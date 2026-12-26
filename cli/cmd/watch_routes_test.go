package cmd

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/AliceRealm/alicerealm/cli/internal/dispatch"
)

func TestWatchRouteCommandsEndToEnd(t *testing.T) {
	home := filepath.Join(t.TempDir(), ".alicerealm")
	t.Setenv("ALICEREALM_HOME", home)

	// Default Agent
	out := runSkillsCommand(t, "watch", "route", "default", "--host", "workbuddy", "--format", "json")
	if !strings.Contains(out, `"host": "workbuddy"`) {
		t.Fatalf("unexpected default output: %s", out)
	}

	// Event alias: work -> commission_order
	out = runSkillsCommand(t, "watch", "route", "set", "--event", "work", "--host", "codex", "--format", "json")
	if !strings.Contains(out, `"event:commission_order"`) {
		t.Fatalf("unexpected event work output: %s", out)
	}

	// Event alias: maintenance -> 3 events
	out = runSkillsCommand(t, "watch", "route", "set", "--event", "maintenance", "--host", "claude-code", "--format", "json")
	for _, want := range []string{"event:control_pending", "event:maintenance_due", "event:profile_review_due"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %s in maintenance output: %s", want, out)
		}
	}

	// Service & Note item overrides (explicitly clear sibling flags on shared cobra rootCmd)
	out = runSkillsCommand(t, "watch", "route", "set", "--event", "", "--service", "4201", "--note", "", "--host", "hermes", "--fallback", "strict", "--format", "json")
	if !strings.Contains(out, `"service:4201"`) {
		t.Fatalf("unexpected service route output: %s", out)
	}
	out = runSkillsCommand(t, "watch", "route", "set", "--event", "", "--service", "", "--note", "8801", "--host", "codex", "--fallback", "", "--format", "json")
	if !strings.Contains(out, `"note:8801"`) {
		t.Fatalf("unexpected note route output: %s", out)
	}

	// Global fallback policy
	out = runSkillsCommand(t, "watch", "route", "policy", "--mode", "strict_work", "--format", "json")
	if !strings.Contains(out, `"fallback_policy": "strict_work"`) {
		t.Fatalf("unexpected policy output: %s", out)
	}

	// Show verifies combined state & effective events
	showOut := runSkillsCommand(t, "watch", "route", "show", "--format", "json")
	var shown struct {
		FallbackPolicy  string            `json:"fallback_policy"`
		EffectiveEvents map[string]string `json:"effective_events"`
		ServiceRoutes   map[string]any    `json:"service_routes"`
		NoteRoutes      map[string]any    `json:"note_routes"`
	}
	if err := json.Unmarshal([]byte(showOut), &shown); err != nil {
		t.Fatalf("invalid show json: %v\n%s", err, showOut)
	}
	if shown.FallbackPolicy != "strict_work" {
		t.Fatalf("expected strict_work, got %q", shown.FallbackPolicy)
	}
	if shown.EffectiveEvents["pm_push"] != "workbuddy" || shown.EffectiveEvents["commission_order"] != "codex" || shown.EffectiveEvents["maintenance_due"] != "claude-code" {
		t.Fatalf("unexpected effective_events: %#v", shown.EffectiveEvents)
	}
	if _, ok := shown.ServiceRoutes["4201"]; !ok {
		t.Fatalf("missing service route 4201: %#v", shown.ServiceRoutes)
	}
	if _, ok := shown.NoteRoutes["8801"]; !ok {
		t.Fatalf("missing note route 8801: %#v", shown.NoteRoutes)
	}

	// Remove service and event overrides
	_ = runSkillsCommand(t, "watch", "route", "remove", "--service", "4201", "--event", "work", "--format", "json")
	cfg, err := dispatch.ReadRoutes(home)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := cfg.ServiceRoutes["4201"]; ok {
		t.Fatalf("expected service 4201 removed")
	}
	if _, ok := cfg.EventRoutes["commission_order"]; ok {
		t.Fatalf("expected commission_order route removed")
	}
}

func TestExtractDispatchRoutingHints(t *testing.T) {
	serviceID, noteID := extractDispatchRoutingHints(dispatch.Job{
		Data: json.RawMessage(`{"payload":{"commission_id":4201,"intent_id":"8801"}}`),
	})
	if serviceID != "4201" || noteID != "8801" {
		t.Fatalf("expected 4201/8801, got %q/%q", serviceID, noteID)
	}
}
