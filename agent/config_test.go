package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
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

func TestUpdateCheckIntervalBounds(t *testing.T) {
	c := config{ServerURL: "https://patchnest.example", Networks: []string{"192.168.1.0/30"}}
	if err := c.validate(); err != nil { t.Fatal(err) }
	if c.updateInterval != 2*time.Minute { t.Fatalf("default update interval = %v", c.updateInterval) }
	for _, interval := range []string{"29s", "61m", "invalid"} {
		c.UpdateCheckInterval = interval
		if err := c.validate(); err == nil { t.Errorf("accepted update interval %q", interval) }
	}
	c.UpdateCheckInterval = "30s"
	if err := c.validate(); err != nil { t.Fatalf("rejected minimum update interval: %v", err) }
}
