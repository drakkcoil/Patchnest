//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func runPendingUpdate(args []string) (bool, error) {
	if len(args) > 0 && args[0] == "-patchnest-apply-update" {
		return true, errors.New("the Linux agent applies updates directly")
	}
	return false, nil
}

func copyUpdateBackup(source, destination string) error {
	input, err := os.Open(source)
	if err != nil { return err }
	defer input.Close()
	output, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o750)
	if err != nil { return err }
	remove := true
	defer func() { if remove { _ = os.Remove(destination) } }()
	if _, err := io.Copy(output, input); err != nil { _ = output.Close(); return err }
	if err := output.Sync(); err != nil { _ = output.Close(); return err }
	if err := output.Close(); err != nil { return err }
	remove = false
	return nil
}

func applyStagedUpdate(stagedPath, targetPath, configPath, desiredVersion string) error {
	if filepath.Dir(stagedPath) != filepath.Dir(targetPath) {
		return errors.New("update and installed agent must be in the same directory")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, stagedPath, "-version").Output()
	if err != nil || strings.TrimSpace(string(output)) != "patchnest-agent "+desiredVersion {
		return errors.New("verified release executable did not report the requested version")
	}
	backup := targetPath + ".previous"
	if err := os.Remove(backup); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove old update backup: %w", err)
	}
	if err := os.Link(targetPath, backup); err != nil {
		if copyErr := copyUpdateBackup(targetPath, backup); copyErr != nil {
			return fmt.Errorf("back up installed agent: %w", copyErr)
		}
	}
	if err := os.Rename(stagedPath, targetPath); err != nil {
		return fmt.Errorf("replace installed agent: %w", err)
	}
	if dir, err := os.Open(filepath.Dir(targetPath)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}
