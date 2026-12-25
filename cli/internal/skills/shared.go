package skills

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	// SharedLinksFileName tracks every host directory linked to the shared store.
	SharedLinksFileName = "links.json"
	// HostLinkMetaFileName marks a host skills directory as linked to the shared store.
	HostLinkMetaFileName = ".ef-shared-link.json"

	LinkModeAuto     = "auto"
	LinkModeJunction = "junction"
	LinkModeSymlink  = "symlink"
	LinkModeCopy     = "copy"

	sharedStoreSchemaVersion = 1
)

// LinkRegistry lives at <sharedRoot>/links.json.
type LinkRegistry struct {
	Version int          `json:"version"`
	Store   string       `json:"store"`
	Targets []LinkedHost `json:"targets"`
}

// LinkedHost records one Agent host skills directory linked to the shared store.
type LinkedHost struct {
	TargetDir string   `json:"target_dir"`
	Host      string   `json:"host,omitempty"`
	Mode      string   `json:"mode"`
	Skills    []string `json:"skills,omitempty"`
	UpdatedAt int64    `json:"updated_at"`
}

// LinkedHostStatus adds live filesystem health checks for display.
type LinkedHostStatus struct {
	TargetDir   string   `json:"target_dir"`
	Host        string   `json:"host,omitempty"`
	Mode        string   `json:"mode"`
	Skills      []string `json:"skills,omitempty"`
	UpdatedAt   int64    `json:"updated_at"`
	Exists      bool     `json:"exists"`
	LinkedCount int      `json:"linked_count"`
	BrokenLinks []string `json:"broken_links,omitempty"`
}

// HostLinkMeta lives at <hostSkillsDir>/.ef-shared-link.json.
type HostLinkMeta struct {
	Version   int      `json:"version"`
	SharedDir string   `json:"shared_dir"`
	Host      string   `json:"host,omitempty"`
	Mode      string   `json:"mode"`
	Skills    []string `json:"skills,omitempty"`
	UpdatedAt int64    `json:"updated_at"`
}

// LinkOptions configures LinkHostDir.
type LinkOptions struct {
	SharedDir    string
	TargetDir    string
	Into         string
	Host         string
	Mode         string
	ForceManaged bool
}

// LinkResult summarizes linking or reconciling one host skills directory.
type LinkResult struct {
	SharedDir    string   `json:"shared_dir"`
	TargetDir    string   `json:"target_dir"`
	Host         string   `json:"host,omitempty"`
	Mode         string   `json:"mode"`
	Linked       []string `json:"linked,omitempty"`
	Removed      []string `json:"removed,omitempty"`
	Preserved    []string `json:"preserved,omitempty"`
	FallbackCopy bool     `json:"fallback_copy,omitempty"`
}

// UnlinkResult summarizes removing AliceRealm links from one host skills directory.
type UnlinkResult struct {
	SharedDir        string   `json:"shared_dir,omitempty"`
	TargetDir        string   `json:"target_dir"`
	Unlinked         []string `json:"unlinked,omitempty"`
	Preserved        []string `json:"preserved,omitempty"`
	SharedPruned     bool     `json:"shared_pruned,omitempty"`
	RemainingTargets int      `json:"remaining_targets"`
	Apply            bool     `json:"apply"`
}

// SharedSkillsRoot resolves the parent directory holding the shared store (`current` and `links.json`).
func SharedSkillsRoot() (string, error) {
	if override := strings.TrimSpace(os.Getenv("ALICEREALM_SHARED_SKILLS_DIR")); override != "" {
		abs, err := filepath.Abs(override)
		if err != nil {
			return "", fmt.Errorf("resolve ALICEREALM_SHARED_SKILLS_DIR: %w", err)
		}
		return filepath.Clean(abs), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home dir: %w", err)
	}
	return filepath.Clean(filepath.Join(home, ".alicerealm", "skills")), nil
}

// SharedSkillsCurrentDir resolves the authoritative shared skills directory (`~/.alicerealm/skills/current`).
func SharedSkillsCurrentDir() (string, error) {
	root, err := SharedSkillsRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "current"), nil
}

func resolveSharedDir(override string) (string, error) {
	if strings.TrimSpace(override) != "" {
		abs, err := filepath.Abs(override)
		if err != nil {
			return "", err
		}
		return filepath.Clean(abs), nil
	}
	return SharedSkillsCurrentDir()
}

func normalizeLinkMode(mode string) (string, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	if m == "" {
		m = strings.ToLower(strings.TrimSpace(os.Getenv("ALICEREALM_SKILLS_LINK_MODE")))
	}
	switch m {
	case "", LinkModeAuto:
		return LinkModeAuto, nil
	case LinkModeCopy:
		return LinkModeCopy, nil
	default:
		return "", fmt.Errorf("unsupported skills link mode %q (expected auto or copy)", mode)
	}
}

// ReadHostLinkMeta reads <dir>/.ef-shared-link.json; returns (nil, nil) if absent.
func ReadHostLinkMeta(dir string) (*HostLinkMeta, error) {
	data, err := os.ReadFile(filepath.Join(dir, HostLinkMetaFileName))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var meta HostLinkMeta
	if err := json.Unmarshal(data, &meta); err != nil {
		return nil, fmt.Errorf("read %s: %w", HostLinkMetaFileName, err)
	}
	if strings.TrimSpace(meta.SharedDir) == "" || !filepath.IsAbs(meta.SharedDir) {
		return nil, fmt.Errorf("invalid %s: shared_dir must be absolute", HostLinkMetaFileName)
	}
	return &meta, nil
}

func writeHostLinkMetaAtomic(dir string, meta *HostLinkMeta) error {
	data, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, HostLinkMetaFileName), ".ef-shared-link-*.tmp", data, manifestFilePerm)
}

func writeFileAtomic(destPath, tmpPattern string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, dirPerm); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, tmpPattern)
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, destPath)
}

// ReadLinkRegistry reads <sharedRoot>/links.json; returns an empty registry when missing.
func ReadLinkRegistry(sharedRoot string) (*LinkRegistry, error) {
	path := filepath.Join(sharedRoot, SharedLinksFileName)
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return &LinkRegistry{
				Version: sharedStoreSchemaVersion,
				Store:   filepath.Join(sharedRoot, "current"),
				Targets: []LinkedHost{},
			}, nil
		}
		return nil, err
	}
	var reg LinkRegistry
	if err := json.Unmarshal(data, &reg); err != nil {
		return nil, fmt.Errorf("read %s: %w", SharedLinksFileName, err)
	}
	if reg.Version == 0 {
		reg.Version = sharedStoreSchemaVersion
	}
	if reg.Store == "" {
		reg.Store = filepath.Join(sharedRoot, "current")
	}
	if reg.Targets == nil {
		reg.Targets = []LinkedHost{}
	}
	return &reg, nil
}

func writeLinkRegistryAtomic(sharedRoot string, reg *LinkRegistry) error {
	reg.Version = sharedStoreSchemaVersion
	if reg.Store == "" {
		reg.Store = filepath.Join(sharedRoot, "current")
	}
	if reg.Targets == nil {
		reg.Targets = []LinkedHost{}
	}
	data, err := json.MarshalIndent(reg, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(sharedRoot, SharedLinksFileName), ".ef-links-*.tmp", data, manifestFilePerm)
}

func registerLinkedHost(sharedDir string, entry LinkedHost) error {
	sharedRoot := filepath.Dir(sharedDir)
	if err := os.MkdirAll(sharedRoot, dirPerm); err != nil {
		return err
	}
	lock, locked, err := acquireLock(sharedRoot)
	if err != nil {
		return err
	}
	if !locked {
		return fmt.Errorf("skills link registry is busy; retry")
	}
	defer lock.Release()

	reg, err := ReadLinkRegistry(sharedRoot)
	if err != nil {
		return err
	}
	reg.Store = sharedDir
	replaced := false
	for i := range reg.Targets {
		if sameLinkPath(reg.Targets[i].TargetDir, entry.TargetDir) {
			if entry.Host == "" {
				entry.Host = reg.Targets[i].Host
			}
			reg.Targets[i] = entry
			replaced = true
			break
		}
	}
	if !replaced {
		reg.Targets = append(reg.Targets, entry)
	}
	sort.Slice(reg.Targets, func(i, j int) bool {
		return strings.ToLower(reg.Targets[i].TargetDir) < strings.ToLower(reg.Targets[j].TargetDir)
	})
	return writeLinkRegistryAtomic(sharedRoot, reg)
}

func unregisterLinkedHost(sharedRoot, targetDir string) (int, error) {
	if _, err := os.Stat(sharedRoot); os.IsNotExist(err) {
		return 0, nil
	}
	lock, locked, err := acquireLock(sharedRoot)
	if err != nil {
		return 0, err
	}
	if !locked {
		return 0, fmt.Errorf("skills link registry is busy; retry")
	}
	defer lock.Release()

	reg, err := ReadLinkRegistry(sharedRoot)
	if err != nil {
		return 0, err
	}
	kept := make([]LinkedHost, 0, len(reg.Targets))
	for _, t := range reg.Targets {
		if sameLinkPath(t.TargetDir, targetDir) {
			continue
		}
		kept = append(kept, t)
	}
	reg.Targets = kept
	if err := writeLinkRegistryAtomic(sharedRoot, reg); err != nil {
		return len(kept), err
	}
	return len(kept), nil
}

// ListLinkedHosts inspects every host registered in <sharedRoot>/links.json.
func ListLinkedHosts(sharedDir string) ([]LinkedHostStatus, error) {
	resolved, err := resolveSharedDir(sharedDir)
	if err != nil {
		return nil, err
	}
	sharedRoot := filepath.Dir(resolved)
	reg, err := ReadLinkRegistry(sharedRoot)
	if err != nil {
		return nil, err
	}
	statuses := make([]LinkedHostStatus, 0, len(reg.Targets))
	for _, t := range reg.Targets {
		st := LinkedHostStatus{
			TargetDir: t.TargetDir,
			Host:      t.Host,
			Mode:      t.Mode,
			Skills:    append([]string(nil), t.Skills...),
			UpdatedAt: t.UpdatedAt,
		}
		info, statErr := os.Stat(t.TargetDir)
		if statErr == nil && info.IsDir() {
			st.Exists = true
		}
		for _, name := range t.Skills {
			skillPath := filepath.Join(t.TargetDir, name)
			expected := filepath.Join(resolved, name)
			if st.Mode == LinkModeCopy {
				if dirExists(skillPath) {
					st.LinkedCount++
				} else {
					st.BrokenLinks = append(st.BrokenLinks, name)
				}
				continue
			}
			isLink, target, linkErr := isSkillDirLink(skillPath)
			if linkErr == nil && isLink && sameLinkPath(target, expected) && dirExists(skillPath) {
				st.LinkedCount++
			} else if sameLinkPath(t.TargetDir, resolved) && dirExists(skillPath) {
				st.LinkedCount++
			} else {
				st.BrokenLinks = append(st.BrokenLinks, name)
			}
		}
		statuses = append(statuses, st)
	}
	return statuses, nil
}

// LinkHostDir links each managed ar-* skill in the shared store into a host's skill-load directory.
// Existing unrelated skills in targetDir are never touched. Hand-edited managed copies are preserved.
func LinkHostDir(opts LinkOptions) (*LinkResult, error) {
	sharedDir, err := resolveSharedDir(opts.SharedDir)
	if err != nil {
		return nil, err
	}
	targetDir := strings.TrimSpace(opts.TargetDir)
	if targetDir == "" {
		targetDir, err = ResolveSkillsDir(opts.Into, opts.Host)
		if err != nil {
			return nil, err
		}
	}
	targetDir, err = filepath.Abs(targetDir)
	if err != nil {
		return nil, err
	}
	targetDir = filepath.Clean(targetDir)

	modePref, err := normalizeLinkMode(opts.Mode)
	if err != nil {
		return nil, err
	}
	manifest, err := ReadLocalManifest(sharedDir)
	if err != nil {
		return nil, err
	}
	if manifest == nil || manifest.ManagedBy != ManagedByValue {
		return nil, fmt.Errorf("shared skills store at %s has no managed manifest", sharedDir)
	}

	host := strings.ToLower(strings.TrimSpace(opts.Host))
	if host == "" {
		host = autodetectHost()
	}

	names := make([]string, 0, len(manifest.Skills))
	for _, s := range manifest.Skills {
		names = append(names, s.Name)
	}
	sort.Strings(names)

	if sameLinkPath(targetDir, sharedDir) {
		entry := LinkedHost{
			TargetDir: targetDir,
			Host:      host,
			Mode:      "direct",
			Skills:    names,
			UpdatedAt: time.Now().UnixMilli(),
		}
		if err := registerLinkedHost(sharedDir, entry); err != nil {
			return nil, err
		}
		return &LinkResult{
			SharedDir: sharedDir,
			TargetDir: targetDir,
			Host:      host,
			Mode:      "direct",
			Linked:    names,
		}, nil
	}

	if err := os.MkdirAll(targetDir, dirPerm); err != nil {
		return nil, permissionFailure(err, "install")
	}

	prevMeta, err := ReadHostLinkMeta(targetDir)
	if err != nil {
		// Corrupted metadata should not block repair when manifest exists, treat as absent.
		prevMeta = nil
	}
	oldManifest, _ := ReadLocalManifest(targetDir)
	oldRecorded := map[string]string{}
	if oldManifest != nil && oldManifest.ManagedBy == ManagedByValue {
		for _, s := range oldManifest.Skills {
			oldRecorded[s.Name] = s.SHA256
		}
	}
	prevLinkedSet := map[string]bool{}
	prevWasCopy := false
	if prevMeta != nil {
		prevWasCopy = prevMeta.Mode == LinkModeCopy
		for _, n := range prevMeta.Skills {
			prevLinkedSet[n] = true
		}
	}

	res := &LinkResult{
		SharedDir: sharedDir,
		TargetDir: targetDir,
		Host:      host,
	}
	inNew := manifest.names()
	usedLink := false
	usedCopy := false
	linkedNames := make([]string, 0, len(names))

	for _, name := range names {
		src := filepath.Join(sharedDir, name)
		dst := filepath.Join(targetDir, name)
		if !dirExists(src) {
			return nil, fmt.Errorf("shared skill %q missing at %s", name, src)
		}

		isLink, curTarget, linkErr := isSkillDirLink(dst)
		if linkErr != nil {
			return nil, linkErr
		}
		if isLink {
			if modePref != LinkModeCopy && sameLinkPath(curTarget, src) {
				usedLink = true
				linkedNames = append(linkedNames, name)
				res.Linked = append(res.Linked, name)
				continue
			}
			if err := removeSkillDirLink(dst); err != nil {
				return nil, err
			}
		} else if info, statErr := os.Lstat(dst); statErr == nil {
			if !info.IsDir() {
				res.Preserved = append(res.Preserved, name)
				continue
			}
			canReplace := opts.ForceManaged
			if !canReplace && prevWasCopy && prevLinkedSet[name] {
				if wantSHA, ok := oldRecorded[name]; ok {
					if curSHA, shaErr := dirSHA256(dst); shaErr == nil && curSHA == wantSHA {
						canReplace = true
					}
				}
			}
			if !canReplace {
				if wantSHA, ok := oldRecorded[name]; ok {
					if curSHA, shaErr := dirSHA256(dst); shaErr == nil && curSHA == wantSHA {
						canReplace = true
					}
				}
			}
			if !canReplace {
				res.Preserved = append(res.Preserved, name)
				continue
			}
			if err := os.RemoveAll(dst); err != nil {
				return nil, err
			}
		} else if !os.IsNotExist(statErr) {
			return nil, statErr
		}

		if modePref == LinkModeCopy {
			if err := copyDir(src, dst); err != nil {
				return nil, err
			}
			usedCopy = true
		} else {
			if _, err := createSkillDirLink(dst, src); err != nil {
				// Fallback gracefully for environments where junctions/symlinks are disallowed.
				if copyErr := copyDir(src, dst); copyErr != nil {
					return nil, errors.Join(err, copyErr)
				}
				usedCopy = true
				res.FallbackCopy = true
			} else {
				usedLink = true
			}
		}
		linkedNames = append(linkedNames, name)
		res.Linked = append(res.Linked, name)
	}

	// Remove zombies previously managed by us (via link meta or managed manifest) that left the manifest.
	zombieCandidates := map[string]bool{}
	for name := range prevLinkedSet {
		if _, ok := inNew[name]; !ok && productionSkillName.MatchString(name) {
			zombieCandidates[name] = true
		}
	}
	for name := range oldRecorded {
		if _, ok := inNew[name]; !ok && productionSkillName.MatchString(name) {
			zombieCandidates[name] = true
		}
	}
	var zombies []string
	for name := range zombieCandidates {
		zombies = append(zombies, name)
	}
	sort.Strings(zombies)
	for _, name := range zombies {
		dst := filepath.Join(targetDir, name)
		isLink, _, linkErr := isSkillDirLink(dst)
		if linkErr != nil {
			return nil, linkErr
		}
		if isLink {
			if err := removeSkillDirLink(dst); err != nil && !os.IsNotExist(err) {
				return nil, err
			}
			res.Removed = append(res.Removed, name)
			continue
		}
		if info, statErr := os.Lstat(dst); statErr == nil && info.IsDir() {
			if err := os.RemoveAll(dst); err != nil {
				return nil, err
			}
			res.Removed = append(res.Removed, name)
		}
	}

	mode := defaultPlatformLinkMode()
	if usedCopy && !usedLink {
		mode = LinkModeCopy
	} else if usedCopy && usedLink {
		mode = LinkModeCopy
	} else if modePref == LinkModeCopy {
		mode = LinkModeCopy
	}
	res.Mode = mode

	now := time.Now().UnixMilli()
	meta := &HostLinkMeta{
		Version:   sharedStoreSchemaVersion,
		SharedDir: sharedDir,
		Host:      host,
		Mode:      mode,
		Skills:    linkedNames,
		UpdatedAt: now,
	}
	if err := writeHostLinkMetaAtomic(targetDir, meta); err != nil {
		return nil, err
	}
	mirrored := *manifest
	mirrored.ManagedBy = ManagedByValue
	if err := WriteManifestAtomic(targetDir, &mirrored); err != nil {
		return nil, err
	}
	if err := registerLinkedHost(sharedDir, LinkedHost{
		TargetDir: targetDir,
		Host:      host,
		Mode:      mode,
		Skills:    linkedNames,
		UpdatedAt: now,
	}); err != nil {
		return nil, err
	}
	return res, nil
}

func defaultPlatformLinkMode() string {
	if filepath.Separator == '\\' {
		return LinkModeJunction
	}
	return LinkModeSymlink
}

// ReconcileLinkedHosts refreshes all previously registered host link directories
// after the shared store changes.
func ReconcileLinkedHosts(sharedDir string, forceManaged bool) ([]*LinkResult, error) {
	resolved, err := resolveSharedDir(sharedDir)
	if err != nil {
		return nil, err
	}
	reg, err := ReadLinkRegistry(filepath.Dir(resolved))
	if err != nil {
		return nil, err
	}
	results := make([]*LinkResult, 0, len(reg.Targets))
	for _, t := range reg.Targets {
		if sameLinkPath(t.TargetDir, resolved) {
			continue
		}
		if _, statErr := os.Stat(filepath.Dir(t.TargetDir)); os.IsNotExist(statErr) {
			continue
		}
		mode := LinkModeAuto
		if t.Mode == LinkModeCopy {
			mode = LinkModeCopy
		}
		r, linkErr := LinkHostDir(LinkOptions{
			SharedDir:    resolved,
			TargetDir:    t.TargetDir,
			Host:         t.Host,
			Mode:         mode,
			ForceManaged: forceManaged,
		})
		if linkErr != nil {
			return results, linkErr
		}
		results = append(results, r)
	}
	return results, nil
}

// UnlinkHostDir removes AliceRealm links/managed copies from targetDir without ever
// deleting content inside the shared store. When pruneShared is true and no linked
// hosts remain, the shared store directory and registry are also removed.
func UnlinkHostDir(targetDir string, apply bool, pruneShared bool) (*UnlinkResult, error) {
	abs, err := filepath.Abs(targetDir)
	if err != nil {
		return nil, err
	}
	abs = filepath.Clean(abs)
	res := &UnlinkResult{
		TargetDir: abs,
		Unlinked:  []string{},
		Preserved: []string{},
		Apply:     apply,
	}

	meta, metaErr := ReadHostLinkMeta(abs)
	if metaErr != nil {
		meta = nil
	}
	localManifest, _ := ReadLocalManifest(abs)
	var sharedDir string
	if meta != nil {
		sharedDir = meta.SharedDir
	} else if def, err := SharedSkillsCurrentDir(); err == nil {
		sharedDir = def
	}
	res.SharedDir = sharedDir

	skillSet := map[string]bool{}
	if meta != nil {
		for _, n := range meta.Skills {
			if productionSkillName.MatchString(n) {
				skillSet[n] = true
			}
		}
	}
	if localManifest != nil && localManifest.ManagedBy == ManagedByValue {
		for _, s := range localManifest.Skills {
			if productionSkillName.MatchString(s.Name) {
				skillSet[s.Name] = true
			}
		}
	}
	names := make([]string, 0, len(skillSet))
	for n := range skillSet {
		names = append(names, n)
	}
	sort.Strings(names)

	for _, name := range names {
		p := filepath.Join(abs, name)
		isLink, _, linkErr := isSkillDirLink(p)
		if linkErr != nil {
			return res, linkErr
		}
		if isLink {
			if apply {
				if err := removeSkillDirLink(p); err != nil && !os.IsNotExist(err) {
					return res, err
				}
			}
			res.Unlinked = append(res.Unlinked, name)
			continue
		}
		info, statErr := os.Lstat(p)
		if os.IsNotExist(statErr) {
			continue
		}
		if statErr != nil {
			return res, statErr
		}
		if info.IsDir() {
			if apply {
				if err := os.RemoveAll(p); err != nil {
					return res, err
				}
			}
			res.Unlinked = append(res.Unlinked, name)
		} else {
			res.Preserved = append(res.Preserved, name)
		}
	}

	if apply {
		_ = os.Remove(filepath.Join(abs, HostLinkMetaFileName))
		if meta != nil || (localManifest != nil && localManifest.ManagedBy == ManagedByValue) {
			_ = os.Remove(filepath.Join(abs, ManifestFileName))
		}
		if sharedDir != "" {
			sharedRoot := filepath.Dir(sharedDir)
			remaining, err := unregisterLinkedHost(sharedRoot, abs)
			if err != nil {
				return res, err
			}
			res.RemainingTargets = remaining
			if pruneShared && remaining == 0 {
				if err := removeInstallTree(sharedDir); err != nil {
					return res, err
				}
				_ = os.Remove(filepath.Join(sharedRoot, SharedLinksFileName))
				res.SharedPruned = true
			}
		}
	} else if sharedDir != "" {
		if reg, err := ReadLinkRegistry(filepath.Dir(sharedDir)); err == nil {
			count := 0
			for _, t := range reg.Targets {
				if !sameLinkPath(t.TargetDir, abs) {
					count++
				}
			}
			res.RemainingTargets = count
		}
	}
	return res, nil
}

// PruneSharedStore removes removedTargets from the shared link registry and deletes
// the shared store directory when no registered host targets remain and the store is
// confirmed to carry an AliceRealm-managed manifest.
func PruneSharedStore(sharedDir string, removedTargets []string) (bool, error) {
	resolved, err := resolveSharedDir(sharedDir)
	if err != nil {
		return false, err
	}
	sharedRoot := filepath.Dir(resolved)
	if _, err := os.Stat(sharedRoot); os.IsNotExist(err) {
		return false, nil
	}
	lock, locked, err := acquireLock(sharedRoot)
	if err != nil {
		return false, err
	}
	if !locked {
		return false, fmt.Errorf("skills link registry is busy; retry")
	}
	defer lock.Release()

	reg, err := ReadLinkRegistry(sharedRoot)
	if err != nil {
		return false, err
	}
	kept := make([]LinkedHost, 0, len(reg.Targets))
	for _, t := range reg.Targets {
		drop := false
		for _, rem := range removedTargets {
			if sameLinkPath(t.TargetDir, rem) {
				drop = true
				break
			}
		}
		if !drop {
			kept = append(kept, t)
		}
	}
	reg.Targets = kept
	if len(kept) > 0 {
		if err := writeLinkRegistryAtomic(sharedRoot, reg); err != nil {
			return false, err
		}
		return false, nil
	}
	m, err := ReadLocalManifest(resolved)
	if err != nil || m == nil || m.ManagedBy != ManagedByValue {
		return false, nil
	}
	if err := removeInstallTree(resolved); err != nil {
		return false, err
	}
	_ = os.Remove(filepath.Join(sharedRoot, SharedLinksFileName))
	return true, nil
}

// SyncShared updates the authoritative shared store and links the requested host directory
// plus reconciles every other registered host directory.
func SyncShared(opts SyncOptions) (*SyncResult, error) {
	sharedDir, err := resolveSharedDir(opts.SharedDir)
	if err != nil {
		return nil, permissionFailure(err, "read")
	}
	hostDir, err := ResolveSkillsDir(opts.Into, opts.Host)
	if err != nil {
		return nil, permissionFailure(err, "read")
	}
	hostDir, err = filepath.Abs(hostDir)
	if err != nil {
		return nil, err
	}
	hostDir = filepath.Clean(hostDir)

	syncOpts := opts
	syncOpts.Into = sharedDir
	res, err := Sync(syncOpts)
	if err != nil {
		return res, err
	}
	if res == nil {
		return nil, nil
	}
	res.SharedStore = sharedDir
	// Ensure manifest exists in sharedDir (it may be absent only when offline with no local copy).
	if m, mErr := ReadLocalManifest(sharedDir); mErr != nil || m == nil {
		return res, nil
	}
	return finishSharedLink(res, sharedDir, hostDir, opts.Host, opts.LinkMode, opts.ForceManaged)
}

// InstallFromBundleShared installs a local skills bundle into the shared store and links
// the target host directory plus reconciles every other registered host directory.
func InstallFromBundleShared(opts SyncOptions) (*SyncResult, error) {
	sharedDir, err := resolveSharedDir(opts.SharedDir)
	if err != nil {
		return nil, permissionFailure(err, "read")
	}
	hostDir, err := ResolveSkillsDir(opts.Into, opts.Host)
	if err != nil {
		return nil, permissionFailure(err, "read")
	}
	hostDir, err = filepath.Abs(hostDir)
	if err != nil {
		return nil, err
	}
	hostDir = filepath.Clean(hostDir)

	installOpts := opts
	installOpts.Into = sharedDir
	res, err := InstallFromBundle(installOpts)
	if err != nil {
		return res, err
	}
	if res == nil {
		return nil, nil
	}
	res.SharedStore = sharedDir
	return finishSharedLink(res, sharedDir, hostDir, opts.Host, opts.LinkMode, opts.ForceManaged)
}

func finishSharedLink(res *SyncResult, sharedDir, hostDir, host, linkMode string, forceManaged bool) (*SyncResult, error) {
	linkRes, err := LinkHostDir(LinkOptions{
		SharedDir:    sharedDir,
		TargetDir:    hostDir,
		Host:         host,
		Mode:         linkMode,
		ForceManaged: forceManaged,
	})
	if err != nil {
		return res, err
	}
	res.SkillsDir = linkRes.TargetDir
	res.SharedStore = sharedDir
	res.LinkMode = linkRes.Mode
	res.Preserved = mergeUniqueStrings(res.Preserved, linkRes.Preserved)
	res.Removed = mergeUniqueStrings(res.Removed, linkRes.Removed)
	if len(linkRes.Preserved) > 0 {
		res.VerifiedManifest = false
	}

	reconciled, recErr := ReconcileLinkedHosts(sharedDir, forceManaged)
	linkedTargets := []string{linkRes.TargetDir}
	for _, r := range reconciled {
		if !sameLinkPath(r.TargetDir, linkRes.TargetDir) {
			linkedTargets = append(linkedTargets, r.TargetDir)
		}
	}
	res.LinkedTargets = linkedTargets
	if recErr != nil {
		return res, recErr
	}
	return res, nil
}

func mergeUniqueStrings(a, b []string) []string {
	if len(b) == 0 {
		return a
	}
	seen := make(map[string]bool, len(a)+len(b))
	out := make([]string, 0, len(a)+len(b))
	for _, s := range a {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	for _, s := range b {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}
