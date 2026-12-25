package skills

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

func expectedPlatformLinkMode() string {
	if runtime.GOOS == "windows" {
		return LinkModeJunction
	}
	return LinkModeSymlink
}

func TestSharedStoreLinksMultipleHostsAndReconciles(t *testing.T) {
	tmp := t.TempDir()
	sharedRoot := filepath.Join(tmp, "shared-skills")
	t.Setenv("ALICEREALM_SHARED_SKILLS_DIR", sharedRoot)

	bundleV1 := stageSkills(t, map[string]map[string]string{
		"ar-broadcast": {"SKILL.md": "broadcast v1"},
		"ar-profile":   {"SKILL.md": "profile v1"},
	})
	agentsDir := filepath.Join(tmp, "home", ".agents", "skills")
	claudeDir := filepath.Join(tmp, "home", ".claude", "skills")
	if err := os.MkdirAll(agentsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Pre-populate unrelated third-party skills in both hosts.
	if err := os.MkdirAll(filepath.Join(agentsDir, "ef-broadcast"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentsDir, "ef-broadcast", "SKILL.md"), []byte("keep-ef"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(claudeDir, "my-custom-skill"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "my-custom-skill", "SKILL.md"), []byte("keep-custom"), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := InstallFromBundleShared(SyncOptions{
		Into:       agentsDir,
		Host:       "codex",
		BundleDir:  bundleV1,
		CLIVersion: "1.0.0",
	})
	if err != nil {
		t.Fatalf("InstallFromBundleShared v1: %v", err)
	}
	wantMode := expectedPlatformLinkMode()
	if res.LinkMode != wantMode {
		t.Fatalf("expected link mode %q, got %q", wantMode, res.LinkMode)
	}
	sharedCurrent := filepath.Join(sharedRoot, "current")
	if !sameLinkPath(res.SharedStore, sharedCurrent) {
		t.Fatalf("expected shared store %q, got %q", sharedCurrent, res.SharedStore)
	}

	// Link second host (claude-code).
	linkRes, err := LinkHostDir(LinkOptions{
		TargetDir: claudeDir,
		Host:      "claude-code",
	})
	if err != nil {
		t.Fatalf("LinkHostDir claude-code: %v", err)
	}
	if linkRes.Mode != wantMode {
		t.Fatalf("expected claude link mode %q, got %q", wantMode, linkRes.Mode)
	}

	// Verify both hosts link to the exact shared store dirs.
	for _, hostDir := range []string{agentsDir, claudeDir} {
		for _, skill := range []string{"ar-broadcast", "ar-profile"} {
			ok, target, err := isSkillDirLink(filepath.Join(hostDir, skill))
			if err != nil || !ok {
				t.Fatalf("expected %s/%s to be a link (ok=%t err=%v)", hostDir, skill, ok, err)
			}
			if !sameLinkPath(target, filepath.Join(sharedCurrent, skill)) {
				t.Fatalf("expected %s/%s -> %s, got %s", hostDir, skill, filepath.Join(sharedCurrent, skill), target)
			}
		}
		_, list, managed, err := ListLocal(hostDir, "")
		if err != nil || !managed || len(list) != 2 {
			t.Fatalf("ListLocal(%s): managed=%t len=%d err=%v", hostDir, managed, len(list), err)
		}
		for _, s := range list {
			if !s.SHAMatch {
				t.Fatalf("ListLocal(%s): expected sha_match=true for %s", hostDir, s.Name)
			}
		}
	}

	// Update bundle (modify ar-broadcast, add ar-pet, remove ar-profile).
	// A single sync via codex should reconcile claude-code automatically.
	bundleV2 := stageSkills(t, map[string]map[string]string{
		"ar-broadcast": {"SKILL.md": "broadcast v2"},
		"ar-pet":       {"SKILL.md": "pet v2"},
	})
	res2, err := InstallFromBundleShared(SyncOptions{
		Into:       agentsDir,
		Host:       "codex",
		BundleDir:  bundleV2,
		CLIVersion: "1.0.1",
	})
	if err != nil {
		t.Fatalf("InstallFromBundleShared v2: %v", err)
	}
	if len(res2.LinkedTargets) != 2 {
		t.Fatalf("expected 2 linked targets reconciled, got %v", res2.LinkedTargets)
	}

	for _, hostDir := range []string{agentsDir, claudeDir} {
		data, err := os.ReadFile(filepath.Join(hostDir, "ar-broadcast", "SKILL.md"))
		if err != nil || string(data) != "broadcast v2" {
			t.Fatalf("host %s ar-broadcast not updated: %q %v", hostDir, data, err)
		}
		if !dirExists(filepath.Join(hostDir, "ar-pet")) {
			t.Fatalf("host %s missing newly added ar-pet", hostDir)
		}
		if _, err := os.Lstat(filepath.Join(hostDir, "ar-profile")); !os.IsNotExist(err) {
			t.Fatalf("host %s still has removed zombie ar-profile: %v", hostDir, err)
		}
	}

	// Verify unrelated skills were never touched.
	if b, err := os.ReadFile(filepath.Join(agentsDir, "ef-broadcast", "SKILL.md")); err != nil || string(b) != "keep-ef" {
		t.Fatalf("ef-broadcast disturbed: %q %v", b, err)
	}
	if b, err := os.ReadFile(filepath.Join(claudeDir, "my-custom-skill", "SKILL.md")); err != nil || string(b) != "keep-custom" {
		t.Fatalf("my-custom-skill disturbed: %q %v", b, err)
	}

	// Uninstalling/unlinking one host must preserve the other host and shared store.
	if _, err := Uninstall(agentsDir, true); err != nil {
		t.Fatalf("Uninstall agentsDir: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(agentsDir, "ar-broadcast")); !os.IsNotExist(err) {
		t.Fatalf("agentsDir still has ar-broadcast after uninstall: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(claudeDir, "ar-broadcast", "SKILL.md")); err != nil || string(b) != "broadcast v2" {
		t.Fatalf("claudeDir or shared store damaged after uninstalling agentsDir: %q %v", b, err)
	}
	statuses, err := ListLinkedHosts(sharedCurrent)
	if err != nil || len(statuses) != 1 || statuses[0].Host != "claude-code" {
		t.Fatalf("unexpected linked hosts after uninstalling codex: %+v err=%v", statuses, err)
	}

	// Unlinking the last host with pruneShared=true cleans up the shared store.
	unres, err := UnlinkHostDir(claudeDir, true, true)
	if err != nil {
		t.Fatalf("UnlinkHostDir claudeDir: %v", err)
	}
	if !unres.SharedPruned || unres.RemainingTargets != 0 {
		t.Fatalf("expected shared store pruned, got %+v", unres)
	}
	if dirExists(sharedCurrent) {
		t.Fatalf("expected %s to be deleted after pruning last host", sharedCurrent)
	}
	// Third-party skill in claudeDir still untouched!
	if b, err := os.ReadFile(filepath.Join(claudeDir, "my-custom-skill", "SKILL.md")); err != nil || string(b) != "keep-custom" {
		t.Fatalf("my-custom-skill disturbed after unlink: %q %v", b, err)
	}
}

func TestLinkHostMigratesCleanManagedCopyAndPreservesUserEdits(t *testing.T) {
	tmp := t.TempDir()
	sharedRoot := filepath.Join(tmp, "shared-skills")
	t.Setenv("ALICEREALM_SHARED_SKILLS_DIR", sharedRoot)

	bundle := stageSkills(t, map[string]map[string]string{
		"ar-broadcast": {"SKILL.md": "clean v1"},
		"ar-profile":   {"SKILL.md": "profile v1"},
	})
	hostDir := filepath.Join(tmp, "host-skills")
	// Install directly first (simulating legacy pre-shared copy installation).
	if _, err := InstallFromBundle(SyncOptions{
		Into:       hostDir,
		BundleDir:  bundle,
		CLIVersion: "1.0.0",
	}); err != nil {
		t.Fatalf("legacy direct install: %v", err)
	}
	// User edits ar-profile locally.
	if err := os.WriteFile(filepath.Join(hostDir, "ar-profile", "SKILL.md"), []byte("user fork"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Now migrate to shared store.
	res, err := InstallFromBundleShared(SyncOptions{
		Into:       hostDir,
		Host:       "codex",
		BundleDir:  bundle,
		CLIVersion: "1.0.0",
	})
	if err != nil {
		t.Fatalf("InstallFromBundleShared migrate: %v", err)
	}
	// Clean ar-broadcast should be migrated to a link.
	ok, _, err := isSkillDirLink(filepath.Join(hostDir, "ar-broadcast"))
	if err != nil || !ok {
		t.Fatalf("expected clean ar-broadcast to be migrated to link (ok=%t err=%v)", ok, err)
	}
	// Hand-edited ar-profile must be preserved as a directory.
	if !slices.Contains(res.Preserved, "ar-profile") {
		t.Fatalf("expected ar-profile in preserved list, got %v", res.Preserved)
	}
	if ok, _, _ := isSkillDirLink(filepath.Join(hostDir, "ar-profile")); ok {
		t.Fatalf("hand-edited ar-profile should not be replaced by a link")
	}
	if b, err := os.ReadFile(filepath.Join(hostDir, "ar-profile", "SKILL.md")); err != nil || string(b) != "user fork" {
		t.Fatalf("hand-edited ar-profile lost: %q %v", b, err)
	}
}

func TestReadSignedFileThroughSharedLinkAndRejectTampering(t *testing.T) {
	tmp := t.TempDir()
	sharedRoot := filepath.Join(tmp, "shared-skills")
	t.Setenv("ALICEREALM_SHARED_SKILLS_DIR", sharedRoot)
	sharedCurrent := filepath.Join(sharedRoot, "current")
	if err := os.MkdirAll(sharedCurrent, 0o700); err != nil {
		t.Fatal(err)
	}

	// Build a signed release directly inside sharedCurrent.
	commissionDir := filepath.Join(sharedCurrent, "ar-commission")
	if err := os.MkdirAll(filepath.Join(commissionDir, "references"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(commissionDir, "SKILL.md"), []byte("Commission"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(commissionDir, "references", "dispatch.md"), []byte(signedReadRule), 0o644); err != nil {
		t.Fatal(err)
	}
	writeSignedReadManifest(t, sharedCurrent, []string{"ar-commission"})

	hostDir := filepath.Join(tmp, "host-skills")
	if _, err := LinkHostDir(LinkOptions{
		SharedDir: sharedCurrent,
		TargetDir: hostDir,
		Host:      "codex",
	}); err != nil {
		t.Fatalf("LinkHostDir: %v", err)
	}

	got, err := ReadSignedFile(hostDir, "ar-commission", "references/dispatch.md", int64(len(signedReadRule)))
	if err != nil || string(got) != signedReadRule {
		t.Fatalf("ReadSignedFile via shared link failed: %q %v", got, err)
	}

	// Tamper with shared store content -> ReadSignedFile must reject.
	if err := os.WriteFile(filepath.Join(commissionDir, "references", "dispatch.md"), []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadSignedFile(hostDir, "ar-commission", "references/dispatch.md", 1024); err == nil {
		t.Fatal("expected tampered shared skill to be rejected")
	}

	// Redirect host link to an attacker directory -> ReadSignedFile must reject.
	evilDir := filepath.Join(tmp, "evil-skill")
	if err := os.MkdirAll(filepath.Join(evilDir, "references"), 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(evilDir, "references", "dispatch.md"), []byte(signedReadRule), 0o644)
	_ = removeSkillDirLink(filepath.Join(hostDir, "ar-commission"))
	if _, err := createSkillDirLink(filepath.Join(hostDir, "ar-commission"), evilDir); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadSignedFile(hostDir, "ar-commission", "references/dispatch.md", 1024); err == nil {
		t.Fatal("expected redirected skill link to be rejected")
	}
}

func TestLinkHostCopyFallbackMode(t *testing.T) {
	tmp := t.TempDir()
	sharedRoot := filepath.Join(tmp, "shared-skills")
	t.Setenv("ALICEREALM_SHARED_SKILLS_DIR", sharedRoot)

	bundle := stageSkills(t, map[string]map[string]string{
		"ar-broadcast": {"SKILL.md": "copy mode v1"},
	})
	hostDir := filepath.Join(tmp, "copy-host")
	res, err := InstallFromBundleShared(SyncOptions{
		Into:       hostDir,
		Host:       "hermes",
		LinkMode:   LinkModeCopy,
		BundleDir:  bundle,
		CLIVersion: "1.0.0",
	})
	if err != nil {
		t.Fatalf("InstallFromBundleShared copy: %v", err)
	}
	if res.LinkMode != LinkModeCopy {
		t.Fatalf("expected copy mode, got %q", res.LinkMode)
	}
	if isLink, _, _ := isSkillDirLink(filepath.Join(hostDir, "ar-broadcast")); isLink {
		t.Fatal("expected real directory in copy mode, got link")
	}
	b, err := os.ReadFile(filepath.Join(hostDir, "ar-broadcast", "SKILL.md"))
	if err != nil || string(b) != "copy mode v1" {
		t.Fatalf("copied skill mismatch: %q %v", b, err)
	}
	if _, err := UnlinkHostDir(hostDir, true, true); err != nil {
		t.Fatalf("UnlinkHostDir copy: %v", err)
	}
	if dirExists(filepath.Join(hostDir, "ar-broadcast")) {
		t.Fatal("expected copied skill removed on unlink")
	}
}
