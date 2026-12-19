package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestDefaultHomeForHostAndInstances(t *testing.T) {
	userHome := filepath.Join(t.TempDir(), "owner")
	cases := []struct {
		host     string
		instance string
		want     string
	}{
		{"openclaw", "", filepath.Join(userHome, ".openclaw", ".alicerealm")},
		{"codex", "", filepath.Join(userHome, ".alicerealm-codex", ".alicerealm")},
		{"codex", "work", filepath.Join(userHome, ".alicerealm-codex-work", ".alicerealm")},
		{"workbuddy", "", filepath.Join(userHome, ".alicerealm-workbuddy", ".alicerealm")},
		{"claude-code", "", filepath.Join(userHome, ".alicerealm-claude", ".alicerealm")},
		{"terminal", "", filepath.Join(userHome, ".alicerealm")},
		{"terminal", "dev2", filepath.Join(userHome, ".alicerealm-dev2", ".alicerealm")},
	}
	for _, tc := range cases {
		if got := DefaultHomeForHost(userHome, tc.host, tc.instance); got != tc.want {
			t.Fatalf("DefaultHomeForHost(%q, %q) = %q, want %q", tc.host, tc.instance, got, tc.want)
		}
	}
}

func TestHomeDirInfoResolvesHostRegistryBeforeHostDefault(t *testing.T) {
	origOverride := homeDirOverride
	origRecord := installRecordPathOverride
	t.Cleanup(func() {
		homeDirOverride = origOverride
		installRecordPathOverride = origRecord
	})
	homeDirOverride = ""
	t.Setenv("ALICEREALM_HOME", "")
	t.Setenv("EIGENFLUX_HOME", "")
	t.Setenv("INVOKING_HOST", "workbuddy")
	t.Setenv("ALICEREALM_HOST", "")
	t.Setenv("CLAUDECODE", "")
	t.Setenv("CODEX_THREAD_ID", "")
	t.Setenv("CODEX_SANDBOX", "")

	base := t.TempDir()
	regHome := filepath.Join(base, "custom-wb", ".alicerealm")
	recPath := filepath.Join(base, "alicerealm.exe.install.json")
	payload, _ := json.Marshal(map[string]any{
		"version":    1,
		"executable": "alicerealm.exe",
		"homes": []map[string]any{
			{"home": regHome, "host": "workbuddy", "instance": "default"},
			{"home": filepath.Join(base, "other-wb", ".alicerealm"), "host": "workbuddy", "instance": "alt"},
		},
	})
	if err := os.WriteFile(recPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	installRecordPathOverride = recPath

	got, source := HomeDirInfo()
	if source != HomeDirFromHostRegistry || got != regHome {
		t.Fatalf("HomeDirInfo() = (%q, %q), want (%q, %q)", got, source, regHome, HomeDirFromHostRegistry)
	}
}
