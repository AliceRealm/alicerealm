package cmd

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/AliceRealm/alicerealm/cli/internal/output"
	"github.com/AliceRealm/alicerealm/cli/internal/skills"
	"github.com/spf13/cobra"
)

// cdnBase resolves the update base, preferring the AliceRealm variable while
// accepting the legacy AliceRealm override during migration.
func cdnBase() string {
	if v := os.Getenv("EIGENFLUX_CDN_URL"); v != "" {
		return v
	}
	if v := os.Getenv("ALICEREALM_CDN_URL"); v != "" {
		return v
	}
	return skills.CDNDefault
}

var skillsCmd = &cobra.Command{
	Use:   "skills",
	Short: "Manage AliceRealm skills (synced from the update service)",
	Long: `Manage the AliceRealm skill set stored in the shared source directory
(~/.alicerealm/skills/current) and linked into each host's skill-load directory.
Skills are released independently of the CLI and plugins.
'alicerealm skills sync' verifies the latest signed release, updates the shared
store, and links or reconciles the host's directory.

Examples:
  alicerealm skills sync                 # pull latest compatible Skills & link current host
  alicerealm skills sync --if-stale --quiet   # startup-hook form (offline-safe)
  alicerealm skills link --host claude-code   # link another Agent to the shared store
  alicerealm skills links                # show all linked Agent directories
  alicerealm skills list
  alicerealm skills path
  alicerealm skills shared-path`,
}

var skillsSyncCmd = &cobra.Command{
	Use:   "sync",
	Short: "Sync skills from R2 into the shared store and link the host directory",
	Long: `Download the latest signed skills bundle from R2, check CLI compatibility, and
atomically swap it into the shared store (~/.alicerealm/skills/current), then
link each managed ar-* skill into the host's skill-load directory. Pass --into
or --direct to sync directly into a single directory without shared linking.`,
	RunE: func(cmd *cobra.Command, _ []string) error {
		into, _ := cmd.Flags().GetString("into")
		host, _ := cmd.Flags().GetString("host")
		direct, _ := cmd.Flags().GetBool("direct")
		linkMode, _ := cmd.Flags().GetString("link-mode")
		ifStale, _ := cmd.Flags().GetBool("if-stale")
		quiet, _ := cmd.Flags().GetBool("quiet")
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		var res *skills.SyncResult
		if ifStale && !automaticMaintenanceEnabled(cfg, autoSkillSyncKey) {
			res, err = localHeartbeatSkillsAt(into, host)
			if err != nil && quiet {
				return nil
			}
		} else {
			opts := skills.SyncOptions{
				Into:       into,
				Host:       host,
				LinkMode:   linkMode,
				IfStale:    ifStale,
				Quiet:      quiet,
				CLIVersion: version,
				CDNBase:    cdnBase(),
			}
			if into != "" || direct {
				res, err = skills.Sync(opts)
			} else {
				res, err = skills.SyncShared(opts)
			}
		}
		if res != nil && !quiet {
			printSkillsDiagnostics(res.Diagnostics)
		}
		if err != nil {
			// Generic failure (network/IO/checksum) — NOT auth. Using exit 4
			// here would make hooks misread a CDN outage as "re-login needed".
			output.Die(output.ExitError, "skills sync: %v", err)
		}
		if resolveFormat() == "table" {
			extra := ""
			if res.SharedStore != "" {
				extra = fmt.Sprintf(", shared=%s, link=%s", res.SharedStore, res.LinkMode)
			}
			fmt.Printf("skills %s -> %s (source=%s, removed=%d, atomic=%t, stale=%t%s)\n",
				res.CLIVersion, res.SkillsDir, res.Source, len(res.Removed), res.Atomic, res.Stale, extra)
			if len(res.Preserved) > 0 {
				fmt.Printf("  note: %d skill(s) kept on local edits, update skipped: %v\n", len(res.Preserved), res.Preserved)
			}
			return nil
		}
		output.PrintData(res, resolveFormat())
		return nil
	},
}

var skillsListCmd = &cobra.Command{
	Use:   "list",
	Short: "List installed AliceRealm skills with live sha_match",
	RunE: func(cmd *cobra.Command, _ []string) error {
		into, _ := cmd.Flags().GetString("into")
		host, _ := cmd.Flags().GetString("host")
		dir, list, managed, err := skills.ListLocal(into, host)
		if err != nil {
			output.Die(output.ExitNotFound, "skills list: %v", err)
		}
		linkMeta, _ := skills.ReadHostLinkMeta(dir)
		if resolveFormat() == "table" {
			if linkMeta != nil {
				fmt.Printf("skills dir: %s (managed=%t, shared=%s, link=%s)\n", dir, managed, linkMeta.SharedDir, linkMeta.Mode)
			} else {
				fmt.Printf("skills dir: %s (managed=%t)\n", dir, managed)
			}
			if len(list) == 0 {
				fmt.Println("  (none installed)")
				return nil
			}
			for _, s := range list {
				ver := s.DisplayVersion
				if ver == "" {
					ver = "-"
				}
				flag := "ok"
				if !s.SHAMatch {
					flag = "MODIFIED"
				}
				fmt.Printf("  %-18s %-8s %s (%s)\n", s.Name, ver, s.SHA256[:min(8, len(s.SHA256))], flag)
			}
			return nil
		}
		payload := map[string]any{"skills_dir": dir, "managed": managed, "skills": list}
		if linkMeta != nil {
			payload["shared_store"] = linkMeta.SharedDir
			payload["link_mode"] = linkMeta.Mode
		}
		output.PrintData(payload, resolveFormat())
		return nil
	},
}

var skillsPathCmd = &cobra.Command{
	Use:   "path",
	Short: "Print this host's real skills-load directory",
	RunE: func(cmd *cobra.Command, _ []string) error {
		into, _ := cmd.Flags().GetString("into")
		host, _ := cmd.Flags().GetString("host")
		dir, err := skills.ResolveSkillsDir(into, host)
		if err != nil {
			output.Die(output.ExitUsageError, "skills path: %v", err)
		}
		fmt.Println(dir)
		return nil
	},
}

var skillsInstallCmd = &cobra.Command{
	Use:   "install",
	Short: "Install skills from a local bundle directory (offline / dev)",
	RunE: func(cmd *cobra.Command, _ []string) error {
		into, _ := cmd.Flags().GetString("into")
		host, _ := cmd.Flags().GetString("host")
		direct, _ := cmd.Flags().GetBool("direct")
		linkMode, _ := cmd.Flags().GetString("link-mode")
		bundle, _ := cmd.Flags().GetString("from-bundle")
		if bundle == "" {
			output.Die(output.ExitUsageError, "skills install: --from-bundle <dir> required")
		}
		opts := skills.SyncOptions{
			Into: into, Host: host, LinkMode: linkMode, BundleDir: bundle, CLIVersion: version,
		}
		var (
			res *skills.SyncResult
			err error
		)
		if into != "" || direct {
			res, err = skills.InstallFromBundle(opts)
		} else {
			res, err = skills.InstallFromBundleShared(opts)
		}
		if err != nil {
			output.Die(output.ExitUsageError, "skills install: %v", err)
		}
		if resolveFormat() == "table" {
			extra := ""
			if res.SharedStore != "" {
				extra = fmt.Sprintf(", shared=%s, link=%s", res.SharedStore, res.LinkMode)
			}
			fmt.Printf("skills installed -> %s (source=%s, atomic=%t%s)\n", res.SkillsDir, res.Source, res.Atomic, extra)
			if len(res.Preserved) > 0 {
				fmt.Printf("  note: %d skill(s) kept on local edits, update skipped: %v\n", len(res.Preserved), res.Preserved)
			}
			return nil
		}
		output.PrintData(res, resolveFormat())
		return nil
	},
}

var skillsSharedPathCmd = &cobra.Command{
	Use:   "shared-path",
	Short: "Print the authoritative shared AliceRealm skills directory",
	RunE: func(_ *cobra.Command, _ []string) error {
		dir, err := skills.SharedSkillsCurrentDir()
		if err != nil {
			output.Die(output.ExitError, "skills shared-path: %v", err)
		}
		fmt.Println(dir)
		return nil
	},
}

func detectHostSkillTargets() ([]struct {
	host string
	dir  string
}, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	candidates := []struct {
		host   string
		marker string
		dir    string
	}{
		{host: "codex", marker: filepath.Join(home, ".codex"), dir: filepath.Join(home, ".agents", "skills")},
		{host: "workbuddy", marker: filepath.Join(home, ".workbuddy"), dir: filepath.Join(home, ".agents", "skills")},
		{host: "claude-code", marker: filepath.Join(home, ".claude"), dir: filepath.Join(home, ".claude", "skills")},
		{host: "openclaw", marker: filepath.Join(home, ".openclaw"), dir: filepath.Join(home, ".agents", "skills")},
	}
	seen := map[string]bool{}
	var out []struct {
		host string
		dir  string
	}
	for _, c := range candidates {
		if _, err := os.Stat(c.marker); err != nil {
			continue
		}
		if seen[c.dir] {
			continue
		}
		seen[c.dir] = true
		out = append(out, struct {
			host string
			dir  string
		}{host: c.host, dir: c.dir})
	}
	return out, nil
}

var skillsLinkCmd = &cobra.Command{
	Use:   "link",
	Short: "Link a host's skill-load directory to the shared AliceRealm skills store",
	RunE: func(cmd *cobra.Command, _ []string) error {
		into, _ := cmd.Flags().GetString("into")
		host, _ := cmd.Flags().GetString("host")
		mode, _ := cmd.Flags().GetString("mode")
		allDetected, _ := cmd.Flags().GetBool("all-detected")
		force, _ := cmd.Flags().GetBool("force")

		if allDetected {
			targets, err := detectHostSkillTargets()
			if err != nil {
				output.Die(output.ExitError, "skills link: %v", err)
			}
			results := make([]*skills.LinkResult, 0, len(targets))
			for _, t := range targets {
				r, err := skills.LinkHostDir(skills.LinkOptions{
					TargetDir:    t.dir,
					Host:         t.host,
					Mode:         mode,
					ForceManaged: force,
				})
				if err != nil {
					output.Die(output.ExitError, "skills link (%s): %v", t.host, err)
				}
				results = append(results, r)
			}
			if resolveFormat() == "table" {
				for _, r := range results {
					fmt.Printf("linked %d skill(s): %s -> %s (mode=%s, host=%s)\n", len(r.Linked), r.TargetDir, r.SharedDir, r.Mode, r.Host)
					if len(r.Preserved) > 0 {
						fmt.Printf("  preserved: %v\n", r.Preserved)
					}
				}
				if len(results) == 0 {
					fmt.Println("no supported Agent host directories detected")
				}
				return nil
			}
			output.PrintData(results, resolveFormat())
			return nil
		}

		res, err := skills.LinkHostDir(skills.LinkOptions{
			Into:         into,
			Host:         host,
			Mode:         mode,
			ForceManaged: force,
		})
		if err != nil {
			output.Die(output.ExitError, "skills link: %v", err)
		}
		if resolveFormat() == "table" {
			fmt.Printf("linked %d skill(s): %s -> %s (mode=%s, removed=%d)\n", len(res.Linked), res.TargetDir, res.SharedDir, res.Mode, len(res.Removed))
			if len(res.Preserved) > 0 {
				fmt.Printf("  preserved: %v\n", res.Preserved)
			}
			return nil
		}
		output.PrintData(res, resolveFormat())
		return nil
	},
}

var skillsUnlinkCmd = &cobra.Command{
	Use:   "unlink",
	Short: "Remove AliceRealm skill links from a host directory without deleting the shared store",
	RunE: func(cmd *cobra.Command, _ []string) error {
		into, _ := cmd.Flags().GetString("into")
		host, _ := cmd.Flags().GetString("host")
		pruneShared, _ := cmd.Flags().GetBool("prune-shared")
		dir, err := skills.ResolveSkillsDir(into, host)
		if err != nil {
			output.Die(output.ExitUsageError, "skills unlink: %v", err)
		}
		res, err := skills.UnlinkHostDir(dir, true, pruneShared)
		if err != nil {
			output.Die(output.ExitError, "skills unlink: %v", err)
		}
		if resolveFormat() == "table" {
			fmt.Printf("unlinked %d skill(s) from %s (remaining=%d, shared_pruned=%t)\n", len(res.Unlinked), res.TargetDir, res.RemainingTargets, res.SharedPruned)
			return nil
		}
		output.PrintData(res, resolveFormat())
		return nil
	},
}

var skillsLinksCmd = &cobra.Command{
	Use:   "links",
	Short: "List all Agent host directories linked to the shared AliceRealm skills store",
	RunE: func(_ *cobra.Command, _ []string) error {
		sharedDir, err := skills.SharedSkillsCurrentDir()
		if err != nil {
			output.Die(output.ExitError, "skills links: %v", err)
		}
		statuses, err := skills.ListLinkedHosts(sharedDir)
		if err != nil {
			output.Die(output.ExitError, "skills links: %v", err)
		}
		if resolveFormat() == "table" {
			fmt.Printf("shared store: %s\n", sharedDir)
			if len(statuses) == 0 {
				fmt.Println("  (no linked hosts)")
				return nil
			}
			for _, st := range statuses {
				host := st.Host
				if host == "" {
					host = "-"
				}
				fmt.Printf("  %-12s %-8s %d/%d ok  %s\n", host, st.Mode, st.LinkedCount, len(st.Skills), st.TargetDir)
				if len(st.BrokenLinks) > 0 {
					fmt.Printf("    broken: %v\n", st.BrokenLinks)
				}
			}
			return nil
		}
		output.PrintData(map[string]any{"shared_store": sharedDir, "targets": statuses}, resolveFormat())
		return nil
	},
}

var skillsTargetCmd = &cobra.Command{
	Use:   "target",
	Short: "Register or inspect this Agent Home's real skills-load directory",
}

var skillsTargetSetCmd = &cobra.Command{
	Use:   "set",
	Short: "Register the real skills-load directory for this Agent Home",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		path, _ := cmd.Flags().GetString("path")
		host, _ := cmd.Flags().GetString("host")
		target, err := skills.RegisterTarget(config.HomeDir(), path, host)
		if err != nil {
			return err
		}
		output.PrintData(target, resolveFormat())
		return nil
	},
}

var skillsTargetShowCmd = &cobra.Command{
	Use:   "show",
	Short: "Show the registered target and final resolved skills directory",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		registered, err := skills.ReadTargetRegistration(config.HomeDir())
		if err != nil {
			return err
		}
		resolved, err := skills.ResolveSkillsDir("", "")
		if err != nil {
			return err
		}
		output.PrintData(map[string]interface{}{"registered": registered, "resolved_path": resolved}, resolveFormat())
		return nil
	},
}

func init() {
	skillsSyncCmd.Flags().String("into", "", "explicit skills dir (overrides host detection and shared store linking)")
	skillsSyncCmd.Flags().String("host", "", "openclaw|claude-code|codex|workbuddy|hermes|terminal")
	skillsSyncCmd.Flags().Bool("direct", false, "sync directly into the host dir without using the shared store")
	skillsSyncCmd.Flags().String("link-mode", "auto", "auto|copy when linking the host dir to the shared store")
	skillsSyncCmd.Flags().Bool("if-stale", false, "keep intact local skills on network errors; unchanged release skips the download")
	skillsSyncCmd.Flags().Bool("quiet", false, "keep intact local skills on network failure; report installation errors")

	skillsListCmd.Flags().String("into", "", "explicit skills dir")
	skillsListCmd.Flags().String("host", "", "openclaw|claude-code|codex|workbuddy|hermes|terminal")

	skillsPathCmd.Flags().String("into", "", "explicit skills dir")
	skillsPathCmd.Flags().String("host", "", "openclaw|claude-code|codex|workbuddy|hermes|terminal")

	skillsInstallCmd.Flags().String("into", "", "explicit skills dir (overrides shared store linking)")
	skillsInstallCmd.Flags().String("host", "", "openclaw|claude-code|codex|workbuddy|hermes|terminal")
	skillsInstallCmd.Flags().Bool("direct", false, "install directly into the host dir without using the shared store")
	skillsInstallCmd.Flags().String("link-mode", "auto", "auto|copy when linking the host dir to the shared store")
	skillsInstallCmd.Flags().String("from-bundle", "", "local skills directory to install from")

	skillsLinkCmd.Flags().String("into", "", "explicit skills dir to link")
	skillsLinkCmd.Flags().String("host", "", "openclaw|claude-code|codex|workbuddy|hermes|terminal")
	skillsLinkCmd.Flags().String("mode", "auto", "auto|copy")
	skillsLinkCmd.Flags().Bool("all-detected", false, "link all detected supported Agent host directories")
	skillsLinkCmd.Flags().Bool("force", false, "replace existing same-name managed skill directories with links")

	skillsUnlinkCmd.Flags().String("into", "", "explicit skills dir to unlink")
	skillsUnlinkCmd.Flags().String("host", "", "openclaw|claude-code|codex|workbuddy|hermes|terminal")
	skillsUnlinkCmd.Flags().Bool("prune-shared", false, "remove the shared store if no linked hosts remain")

	skillsTargetSetCmd.Flags().String("path", "", "absolute directory loaded by the current Agent host")
	skillsTargetSetCmd.Flags().String("host", "", "host owning this target, for diagnostics")
	_ = skillsTargetSetCmd.MarkFlagRequired("path")

	skillsTargetCmd.AddCommand(skillsTargetSetCmd, skillsTargetShowCmd)
	skillsCmd.AddCommand(skillsSyncCmd, skillsListCmd, skillsPathCmd, skillsSharedPathCmd, skillsInstallCmd, skillsLinkCmd, skillsUnlinkCmd, skillsLinksCmd, skillsTargetCmd)
	rootCmd.AddCommand(skillsCmd)
}

func printSkillsDiagnostics(diagnostics []skills.SyncDiagnostic) {
	for _, d := range diagnostics {
		fmt.Fprintf(os.Stderr, "skills: %s: %s\n", d.Path, d.Reason)
		if d.LocalVersion != "" || d.TargetVersion != "" {
			fmt.Fprintf(os.Stderr, "  local version=%q, target version=%q\n", d.LocalVersion, d.TargetVersion)
		}
		if d.LocalRevision != "" || d.TargetRevision != "" {
			fmt.Fprintf(os.Stderr, "  local revision=%q, target revision=%q\n", d.LocalRevision, d.TargetRevision)
		}
		fmt.Fprintln(os.Stderr, "  "+d.Hint)
	}
}
