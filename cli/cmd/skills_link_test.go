package cmd

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/AliceRealm/alicerealm/cli/internal/skills"
)

func runSkillsCommand(t *testing.T, args ...string) string {
	t.Helper()
	var buf bytes.Buffer
	origOut := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	rootCmd.SetArgs(args)
	runErr := rootCmd.Execute()
	_ = w.Close()
	os.Stdout = origOut
	_, _ = buf.ReadFrom(r)
	_ = r.Close()
	if runErr != nil {
		t.Fatalf("command %v failed: %v\noutput: %s", args, runErr, buf.String())
	}
	return buf.String()
}

func TestSkillsSharedLinkCLICommands(t *testing.T) {
	tmp := t.TempDir()
	sharedRoot := filepath.Join(tmp, "shared-skills")
	t.Setenv("ALICEREALM_SHARED_SKILLS_DIR", sharedRoot)
	t.Setenv("ALICEREALM_HOME", filepath.Join(tmp, "agent-home"))
	t.Setenv("ALICEREALM_SKILLS_DIR", "")
	t.Setenv("EIGENFLUX_SKILLS_DIR", "")

	bundle := filepath.Join(tmp, "bundle")
	if err := os.MkdirAll(filepath.Join(bundle, "ar-broadcast"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bundle, "ar-broadcast", "SKILL.md"), []byte("---\nname: ar-broadcast\nmetadata:\n  version: \"1.0.0\"\n---\nhello\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	sharedPathOut := strings.TrimSpace(runSkillsCommand(t, "skills", "shared-path"))
	wantShared := filepath.Join(sharedRoot, "current")
	if !strings.EqualFold(filepath.Clean(sharedPathOut), filepath.Clean(wantShared)) {
		t.Fatalf("skills shared-path = %q, want %q", sharedPathOut, wantShared)
	}

	// Install into shared store via explicit shared dir (--into sharedCurrent matches direct install).
	hostA := filepath.Join(tmp, "host-a")
	hostB := filepath.Join(tmp, "host-b")
	if _, err := skills.InstallFromBundle(skills.SyncOptions{
		Into:       wantShared,
		BundleDir:  bundle,
		CLIVersion: "1.0.0",
	}); err != nil {
		t.Fatal(err)
	}

	runSkillsCommand(t, "skills", "link", "--into", hostA, "--host", "codex", "--format", "json")
	runSkillsCommand(t, "skills", "link", "--into", hostB, "--host", "claude-code", "--format", "json")

	linksOut := runSkillsCommand(t, "skills", "links", "--format", "json")
	var parsed struct {
		SharedStore string                    `json:"shared_store"`
		Targets     []skills.LinkedHostStatus `json:"targets"`
	}
	if err := json.Unmarshal([]byte(linksOut), &parsed); err != nil {
		t.Fatalf("parse links json: %v\nraw: %s", err, linksOut)
	}
	if len(parsed.Targets) != 2 {
		t.Fatalf("expected 2 linked hosts, got %+v", parsed.Targets)
	}

	listOut := runSkillsCommand(t, "skills", "list", "--into", hostA, "--format", "json")
	if !strings.Contains(listOut, `"shared_store"`) || !strings.Contains(listOut, `"sha_match": true`) {
		t.Fatalf("unexpected skills list json for linked host: %s", listOut)
	}

	runSkillsCommand(t, "skills", "unlink", "--into", hostA, "--format", "json")
	if _, err := os.Lstat(filepath.Join(hostA, "ar-broadcast")); !os.IsNotExist(err) {
		t.Fatalf("hostA link should be removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(hostB, "ar-broadcast", "SKILL.md")); err != nil {
		t.Fatalf("hostB should still work after unlinking hostA: %v", err)
	}

	runSkillsCommand(t, "skills", "unlink", "--into", hostB, "--prune-shared", "--format", "json")
	if _, err := os.Stat(wantShared); !os.IsNotExist(err) {
		t.Fatalf("shared store should be pruned after unlinking last host: %v", err)
	}
}
