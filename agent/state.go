package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

func loadRegistration(path string) (registration, error) {
	var saved registration
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return saved, nil
	}
	if err != nil {
		return saved, fmt.Errorf("stat state file: %w", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return saved, fmt.Errorf("state file %q is readable by other users; set mode 0600", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return saved, fmt.Errorf("read state file: %w", err)
	}
	if err := json.Unmarshal(data, &saved); err != nil {
		return saved, fmt.Errorf("parse state file: %w", err)
	}
	if saved.AgentID == "" || saved.Token == "" {
		return saved, fmt.Errorf("state file is missing agentId or token")
	}
	return saved, nil
}

func saveRegistration(path string, saved registration) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}
	f, err := os.CreateTemp(dir, ".patchnest-agent-*")
	if err != nil {
		return fmt.Errorf("create state file: %w", err)
	}
	defer os.Remove(f.Name())
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return fmt.Errorf("protect state file: %w", err)
	}
	if err := json.NewEncoder(f).Encode(saved); err != nil {
		f.Close()
		return fmt.Errorf("write state file: %w", err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return fmt.Errorf("sync state file: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close state file: %w", err)
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return fmt.Errorf("install state file: %w", err)
	}
	return nil
}
