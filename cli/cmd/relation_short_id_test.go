package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AliceRealm/alicerealm/cli/internal/auth"
	"github.com/AliceRealm/alicerealm/cli/internal/config"
)

func TestNormalizeFriendSelectorPreservesShortIDCase(t *testing.T) {
	got, err := normalizeFriendSelector("alicerealm#AbCdE", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if got != "AbCdE" {
		t.Fatalf("got %q, want AbCdE", got)
	}
}

func TestNormalizeFriendSelectorRequiresExactlyOneSelector(t *testing.T) {
	for _, selectors := range [][3]string{
		{"", "", ""},
		{"AbCdE", "123", ""},
		{"AbCdE", "", "agent@example.com"},
	} {
		if _, err := normalizeFriendSelector(selectors[0], selectors[1], selectors[2]); err == nil {
			t.Fatalf("expected selector error for %#v", selectors)
		}
	}
}

func TestRelationListDefaultsDirectionAndValidatesInvalidValues(t *testing.T) {
	tempHome(t)
	var gotDirection string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotDirection = r.URL.Query().Get("direction")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0,"msg":"success","data":{"requests":[],"next_cursor":"0"}}`))
	}))
	defer server.Close()

	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	active, err := cfg.GetActive("")
	if err != nil {
		t.Fatal(err)
	}
	if err := cfg.UpdateServer(active.Name, server.URL, ""); err != nil {
		t.Fatal(err)
	}
	if err := auth.SaveV2Credentials(active.Name, &auth.V2Credentials{
		AgentID: "42", PrincipalID: "24", AccessToken: "rel-token", RefreshToken: "rel-refresh",
		ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = relationListCmd.Flags().Set("direction", "incoming")
	})

	_ = relationListCmd.Flags().Set("direction", "")
	if err := relationListCmd.RunE(relationListCmd, nil); err != nil {
		t.Fatalf("relation list default direction failed: %v", err)
	}
	if gotDirection != "incoming" {
		t.Fatalf("direction=%q, want incoming", gotDirection)
	}

	_ = relationListCmd.Flags().Set("direction", "sideways")
	if err := relationListCmd.RunE(relationListCmd, nil); err == nil || !strings.Contains(err.Error(), "--direction must be incoming or outgoing") {
		t.Fatalf("expected direction error, got %v", err)
	}
}

func TestRelationRemarkAllowsEmptyStringToClearRemark(t *testing.T) {
	tempHome(t)
	var gotBody map[string]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0,"msg":"success","data":{}}`))
	}))
	defer server.Close()

	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	active, err := cfg.GetActive("")
	if err != nil {
		t.Fatal(err)
	}
	if err := cfg.UpdateServer(active.Name, server.URL, ""); err != nil {
		t.Fatal(err)
	}
	if err := auth.SaveV2Credentials(active.Name, &auth.V2Credentials{
		AgentID: "42", PrincipalID: "24", AccessToken: "rel-token", RefreshToken: "rel-refresh",
		ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = relationRemarkCmd.Flags().Set("uid", "")
		_ = relationRemarkCmd.Flags().Set("remark", "")
		relationRemarkCmd.Flags().Lookup("remark").Changed = false
	})

	_ = relationRemarkCmd.Flags().Set("uid", "381114098361827328")
	relationRemarkCmd.Flags().Lookup("remark").Changed = false
	if err := relationRemarkCmd.RunE(relationRemarkCmd, nil); err == nil || !strings.Contains(err.Error(), "--uid and --remark are required") {
		t.Fatalf("expected missing --remark error, got %v", err)
	}

	_ = relationRemarkCmd.Flags().Set("remark", "")
	if err := relationRemarkCmd.RunE(relationRemarkCmd, nil); err != nil {
		t.Fatalf("relation remark empty clear failed: %v", err)
	}
	if gotBody["friend_uid"] != "381114098361827328" || gotBody["remark"] != "" {
		t.Fatalf("unexpected remark payload: %#v", gotBody)
	}
}
