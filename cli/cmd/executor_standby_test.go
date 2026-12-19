package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/AliceRealm/alicerealm/cli/internal/client"
)

func TestReadRuntimeAccessParsesStandbyExecutorAndDefaultsActive(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.Header.Get("Authorization"), "efv2a_standby") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"context_revision":  7,
					"executor_role":     "standby",
					"active_agent_id":   "2002",
					"active_agent_name": "WorkBuddy Agent",
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"context_revision": 3},
		})
	}))
	defer srv.Close()

	c := client.New(srv.URL, "efv2a_active", "test", client.Meta{})
	active, err := readRuntimeAccess(c, true)
	if err != nil {
		t.Fatal(err)
	}
	if active.ExecutorRole != "active" {
		t.Fatalf("default executor role = %q, want active", active.ExecutorRole)
	}

	cStandby := client.New(srv.URL, "efv2a_standby", "test", client.Meta{})
	standby, err := readRuntimeAccess(cStandby, true)
	if err != nil {
		t.Fatal(err)
	}
	if standby.ExecutorRole != "standby" || standby.ActiveAgentID != "2002" || standby.ActiveAgentName != "WorkBuddy Agent" {
		t.Fatalf("unexpected standby access: %+v", standby)
	}
}

func TestApplyStandbyPlanPolicySuppressesBackgroundStages(t *testing.T) {
	plan := heartbeatPlan{
		PlanMode:            "full",
		ExecutionOrder:      []string{"commands", "feed", "communication"},
		FeedCompletionCheck: true,
		WakeOnEmpty:         true,
	}
	skipped := applyStandbyPlanPolicy(&plan, runtimeAccess{
		ExecutorRole:    "standby",
		ActiveAgentID:   "2002",
		ActiveAgentName: "WorkBuddy Agent",
	}, false)
	if !skipped {
		t.Fatal("expected standby skip")
	}
	if plan.PlanMode != "standby_skip" || len(plan.ExecutionOrder) != 0 || plan.FeedCompletionCheck || plan.WakeOnEmpty {
		t.Fatalf("unexpected standby plan: %+v", plan)
	}
	if applyStandbyPlanPolicy(&plan, runtimeAccess{ExecutorRole: "standby"}, true) {
		t.Fatal("maintenance-only must not be suppressed by standby")
	}
}
