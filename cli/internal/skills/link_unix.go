//go:build !windows

package skills

import (
	"os"
	"path/filepath"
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
	if err := os.Symlink(filepath.Clean(targetAbs), filepath.Clean(linkAbs)); err != nil {
		return "", err
	}
	return LinkModeSymlink, nil
}

func isSkillDirLink(path string) (bool, string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, "", nil
		}
		return false, "", err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return false, "", nil
	}
	target, err := os.Readlink(path)
	if err != nil {
		return false, "", err
	}
	if !filepath.IsAbs(target) {
		target = filepath.Join(filepath.Dir(path), target)
	}
	return true, filepath.Clean(target), nil
}

func removeSkillDirLink(linkPath string) error {
	return os.Remove(linkPath)
}

func sameLinkPath(a, b string) bool {
	return filepath.Clean(a) == filepath.Clean(b)
}
