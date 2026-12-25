//go:build windows

package skills

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func createSkillDirLink(linkPath, targetPath string) (string, error) {
	linkAbs, err := filepath.Abs(linkPath)
	if err != nil {
		return "", err
	}
	targetAbs, err := filepath.Abs(targetPath)
	if err != nil {
		return "", err
	}
	linkAbs = filepath.Clean(linkAbs)
	targetAbs = filepath.Clean(targetAbs)

	cmd := exec.Command("cmd", "/c", "mklink", "/J", linkAbs, targetAbs)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("mklink /J %q -> %q: %w (%s)", linkAbs, targetAbs, err, strings.TrimSpace(string(out)))
	}

	ok, resolved, checkErr := isSkillDirLink(linkAbs)
	if checkErr != nil {
		return "", fmt.Errorf("verify junction %q: %w", linkAbs, checkErr)
	}
	if !ok || !sameLinkPath(resolved, targetAbs) {
		return "", fmt.Errorf("verify junction %q: expected target %q, got %q (link=%t)", linkAbs, targetAbs, resolved, ok)
	}
	return LinkModeJunction, nil
}

func isSkillDirLink(path string) (bool, string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, "", nil
		}
		return false, "", err
	}
	if info.Mode()&os.ModeSymlink == 0 && info.Mode()&os.ModeIrregular == 0 {
		return false, "", nil
	}
	target, err := os.Readlink(path)
	if err != nil {
		return false, "", nil
	}
	target = cleanWindowsLinkTarget(target)
	if !filepath.IsAbs(target) {
		target = filepath.Join(filepath.Dir(path), target)
	}
	return true, filepath.Clean(target), nil
}

func removeSkillDirLink(linkPath string) error {
	return os.Remove(linkPath)
}

func sameLinkPath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(cleanWindowsLinkTarget(a)), filepath.Clean(cleanWindowsLinkTarget(b)))
}

func cleanWindowsLinkTarget(p string) string {
	switch {
	case strings.HasPrefix(p, `\\?\UNC\`):
		return `\\` + strings.TrimPrefix(p, `\\?\UNC\`)
	case strings.HasPrefix(p, `\\?\`):
		return strings.TrimPrefix(p, `\\?\`)
	case strings.HasPrefix(p, `\??\`):
		return strings.TrimPrefix(p, `\??\`)
	default:
		return p
	}
}
