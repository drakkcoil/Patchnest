package main

import (
	"os"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStateFileEnvironmentOverride(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "config.json")
	if err := os.WriteFile(configPath, []byte(`{"server_url":"https://127.0.0.1:4100","networks":["192.168.1.0/30"],"state_file":"state.json"}`), 0600); err != nil {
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

func TestHTTPServerURLRejectedIncludingLoopback(t *testing.T) {
	for _, address := range []string{"http://127.0.0.1:4100", "http://localhost:4100", "http://patchnest.example"} {
		c := config{ServerURL: address, Networks: []string{"192.168.1.0/30"}}
		if err := c.validate(); err == nil { t.Errorf("accepted insecure server URL %q", address) }
		if _, err := newAPIClient(address, ""); err == nil { t.Errorf("client accepted insecure server URL %q", address) }
	}
}

func TestPrivateCACertPathIsValidatedAndRewrittenForInstall(t *testing.T) {
	server := httptest.NewTLSServer(http.NotFoundHandler())
	defer server.Close()
	certificate, err := os.ReadFile(testCACertFile(t, server))
	if err != nil { t.Fatal(err) }
	dir := t.TempDir()
	original := filepath.Join(dir, "local-ca.pem")
	if err := os.WriteFile(original, certificate, 0600); err != nil { t.Fatal(err) }
	configPath := filepath.Join(dir, "config.json")
	configJSON := `{"server_url":"` + server.URL + `","ca_cert_file":"local-ca.pem","networks":["127.0.0.1/32"]}`
	if err := os.WriteFile(configPath, []byte(configJSON), 0600); err != nil { t.Fatal(err) }
	c, err := loadConfig(configPath)
	if err != nil { t.Fatal(err) }
	if c.CACertFile != original { t.Fatalf("resolved CA path = %q, want %q", c.CACertFile, original) }
	managed := filepath.Join(dir, "managed-ca.pem")
	if err := os.WriteFile(managed, certificate, 0600); err != nil { t.Fatal(err) }
	if err := setCACertFile(configPath, managed); err != nil { t.Fatal(err) }
	c, err = loadConfig(configPath)
	if err != nil { t.Fatal(err) }
	if c.CACertFile != managed { t.Fatalf("installed CA path = %q, want %q", c.CACertFile, managed) }
	if err := os.WriteFile(managed, []byte("not PEM"), 0600); err != nil { t.Fatal(err) }
	if _, err := loadConfig(configPath); err == nil { t.Fatal("accepted invalid CA certificate") }
	withKey := append(append([]byte(nil), certificate...), []byte("-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----\n")...)
	if err := os.WriteFile(managed, withKey, 0600); err != nil { t.Fatal(err) }
	if _, err := loadConfig(configPath); err == nil { t.Fatal("accepted a private key in ca_cert_file") }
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

func TestLargeAndExplicitNetworkScopesValidateWithinPerScanBudget(t *testing.T) {
	c := config{ServerURL: "https://patchnest.example", Networks: []string{"10.1.0.0/16", "10.2.5.10-10.2.5.50", "10.2.6.1"}}
	if err := c.validate(); err != nil { t.Fatal(err) }
	if c.totalHosts != 65534+41+1 { t.Fatalf("total authorized hosts = %d", c.totalHosts) }
	if c.MaxHosts != defaultMaxHosts { t.Fatalf("per-scan host budget = %d", c.MaxHosts) }
	tooMany := make([]string, 65)
	for index := range tooMany { tooMany[index] = "10.0.0.1" }
	c.Networks = tooMany
	if err := c.validate(); err == nil { t.Fatal("accepted more than 64 scopes") }
	c.Networks = []string{"10.0.0.1-10.0.0.2                                          "}
	if err := c.validate(); err != nil { t.Fatalf("whitespace should be trimmed before API length check: %v", err) }
	c.Networks = []string{"10.0.0.1-10.0.0.2xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}
	if err := c.validate(); err == nil || !strings.Contains(err.Error(), "50 characters") {
		t.Fatalf("expected API length limit, got %v", err)
	}
}
