//go:build windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const windowsUpdateMarker = ".updating"

// Windows cannot replace an executable while it is running. Start a copy of
// ourselves as a helper; the scheduled-task supervisor keeps running while the
// agent exits and restarts it after the helper clears the marker.
func applyStagedUpdate(stagedPath, targetPath, configPath, desiredVersion string) error {
	if filepath.Dir(stagedPath) != filepath.Dir(targetPath) {
		return errors.New("staged update must share the installed binary directory")
	}
	if err := checkUpdateVersion(stagedPath, desiredVersion); err != nil {
		return fmt.Errorf("validate staged agent: %w", err)
	}

	input, err := os.Open(targetPath)
	if err != nil {
		return fmt.Errorf("open installed agent: %w", err)
	}
	defer input.Close()
	helper, err := os.CreateTemp(filepath.Dir(targetPath), ".patchnest-helper-*.exe")
	if err != nil {
		return fmt.Errorf("create Windows update helper: %w", err)
	}
	helperPath := helper.Name()
	keepHelper := false
	defer func() {
		if !keepHelper {
			_ = os.Remove(helperPath)
		}
	}()
	if _, err := io.Copy(helper, input); err != nil {
		_ = helper.Close()
		return fmt.Errorf("copy Windows update helper: %w", err)
	}
	if err := helper.Sync(); err != nil {
		_ = helper.Close()
		return fmt.Errorf("flush Windows update helper: %w", err)
	}
	if err := helper.Close(); err != nil {
		return fmt.Errorf("close Windows update helper: %w", err)
	}

	marker := filepath.Join(filepath.Dir(targetPath), windowsUpdateMarker)
	if err := os.WriteFile(marker, []byte(desiredVersion), 0o600); err != nil {
		return fmt.Errorf("mark pending Windows update: %w", err)
	}
	command := exec.Command(helperPath, "-patchnest-apply-update",
		"-target", targetPath, "-staged", stagedPath,
		"-parent-pid", strconv.Itoa(os.Getpid()),
		"-config", configPath, "-version", desiredVersion)
	command.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x00000200, HideWindow: true}
	if err := command.Start(); err != nil {
		_ = os.Remove(marker)
		return fmt.Errorf("start Windows update helper: %w", err)
	}
	_ = command.Process.Release()
	keepHelper = true
	return nil
}

func runPendingUpdate(args []string) (bool, error) {
	if len(args) == 0 || args[0] != "-patchnest-apply-update" {
		return false, nil
	}
	flags := flag.NewFlagSet("patchnest-apply-update", flag.ContinueOnError)
	target := flags.String("target", "", "installed executable")
	staged := flags.String("staged", "", "verified staged executable")
	parentPID := flags.Int("parent-pid", 0, "exiting agent process")
	configPath := flags.String("config", "", "agent configuration")
	version := flags.String("version", "", "verified release version")
	if err := flags.Parse(args[1:]); err != nil {
		return true, err
	}
	if *target == "" || *staged == "" || *configPath == "" || *parentPID <= 0 || *version == "" {
		return true, errors.New("incomplete Windows update helper arguments")
	}
	if !filepath.IsAbs(*target) || !filepath.IsAbs(*staged) || !filepath.IsAbs(*configPath) ||
		filepath.Dir(*target) != filepath.Dir(*staged) || filepath.Base(*target) != "patchnest-agent.exe" {
		return true, errors.New("invalid Windows update paths")
	}
	marker := filepath.Join(filepath.Dir(*target), windowsUpdateMarker)
	defer os.Remove(marker)
	updateErr := performWindowsUpdate(*staged, *target, *version, *parentPID)
	result := struct {
		State   string `json:"state"`
		Version string `json:"version"`
		Error   string `json:"error"`
	}{State: "succeeded", Version: *version}
	if updateErr != nil {
		result.State = "failed"
		result.Error = updateErr.Error()
	}
	if err := writeWindowsUpdateResult(filepath.Join(filepath.Dir(*configPath), "update-result.json"), result); err != nil {
		return true, fmt.Errorf("write Windows update result: %w", err)
	}
	return true, updateErr
}

func checkUpdateVersion(path, wanted string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, path, "-version").Output()
	if err != nil || strings.TrimSpace(string(output)) != "patchnest-agent "+wanted {
		return errors.New("executable did not report the expected version")
	}
	return nil
}

func performWindowsUpdate(stagedPath, targetPath, wanted string, parentPID int) error {
	// The parent normally exits immediately. A finite wait also handles a
	// stalled process without leaving the scheduled task indefinitely blocked.
	if process, err := syscall.OpenProcess(0x00100000, false, uint32(parentPID)); err == nil {
		_, _ = syscall.WaitForSingleObject(process, 15_000)
		_ = syscall.CloseHandle(process)
	}
	backup := targetPath + ".previous"
	if err := os.Remove(backup); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.New("could not remove the previous update backup")
	}
	deadline := time.Now().Add(45 * time.Second)
	var moveErr error
	for {
		moveErr = os.Rename(targetPath, backup)
		if moveErr == nil {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("the previous agent did not release its executable")
		}
		time.Sleep(250 * time.Millisecond)
	}
	if err := os.Rename(stagedPath, targetPath); err != nil {
		if rollbackErr := os.Rename(backup, targetPath); rollbackErr != nil {
			return errors.New("could not install update and could not restore the previous agent")
		}
		return errors.New("could not install the staged executable; previous agent restored")
	}
	if err := checkUpdateVersion(targetPath, wanted); err != nil {
		failedPath := targetPath + ".failed"
		_ = os.Remove(failedPath)
		if os.Rename(targetPath, failedPath) != nil || os.Rename(backup, targetPath) != nil {
			return errors.New("updated executable failed validation and rollback failed")
		}
		_ = os.Remove(failedPath)
		return errors.New("updated executable failed validation; previous agent restored")
	}
	return nil
}

func writeWindowsUpdateResult(path string, result any) error {
	temporary, err := os.CreateTemp(filepath.Dir(path), ".patchnest-update-result-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if err := json.NewEncoder(temporary).Encode(result); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
}
