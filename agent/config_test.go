package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStateFileEnvironmentOverride(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "config.json")
	if err := os.WriteFile(configPath, []byte(`{"server_url":"http://127.0.0.1:4100","networks":["192.168.1.0/30"],"state_file":"state.json"}`), 0600); err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(dir, "service-state.json")
	t.Setenv("PATCHNEST_STATE_FILE", statePath)
	c, err := loadConfig(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if c.StateFile != statePath {
		t.Fatalf("state file = %q, want %q", c.StateFile, statePath)
	}
}
