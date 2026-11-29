package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestManagedUpdateOnlyAcceptsNewNumericReleases(t *testing.T) {
	tests := []struct {
		current, desired string
		newer, fail bool
	}{
		{"0.3.0", "0.3.1", true, false},
		{"0.3.0", "0.3.0", false, false},
		{"0.3.0", "0.2.9", false, true},
		{"0.3.0-dev", "0.3.0", true, false},
		{"0.3.0", "../../other", false, true},
		{"0.3.0", "v0.3.1", false, true},
	}
	for _, test := range tests {
		newer, err := updateIsNewer(test.current, test.desired)
		if newer != test.newer || (err != nil) != test.fail {
			t.Errorf("updateIsNewer(%q, %q) = %v, %v", test.current, test.desired, newer, err)
		}
	}
}

func TestReleaseChecksumRequiresExactUniqueAsset(t *testing.T) {
	digest := strings.Repeat("a", 64)
	manifest := []byte(digest + "  patchnest-agent-linux-amd64\n" + strings.Repeat("b", 64) + "  patchnest-agent-linux-arm64\n")
	got, err := checksumForAsset(manifest, "patchnest-agent-linux-amd64")
	if err != nil || got != digest { t.Fatalf("checksum = %q, %v", got, err) }
	if _, err := checksumForAsset(append(manifest, []byte(digest+"  patchnest-agent-linux-amd64\n")...), "patchnest-agent-linux-amd64"); err == nil {
		t.Fatal("duplicate checksum was accepted")
	}
	if _, err := checksumForAsset(manifest, "patchnest-agent-windows-amd64.exe"); err == nil {
		t.Fatal("missing checksum was accepted")
	}
}

func TestAgentStatusAndUpdateRequestUseBearerToken(t *testing.T) {
	var posted agentStatus
	var mu sync.Mutex
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer saved-token" { t.Errorf("missing agent token on %s", r.URL.Path) }
		switch r.URL.Path {
		case "/api/agents/agent-1/status":
			if r.Method != http.MethodPost { t.Errorf("status method: %s", r.Method) }
			mu.Lock()
			if err := json.NewDecoder(r.Body).Decode(&posted); err != nil { t.Errorf("decode status: %v", err) }
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case "/api/agents/agent-1/update":
			if r.Method != http.MethodGet { t.Errorf("update method: %s", r.Method) }
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"desiredVersion":"0.3.1"}`))
		default: http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv("PATCHNEST_INSTALL_TYPE", "systemd")
	c := config{ServerURL: server.URL, CACertFile: testCACertFile(t, server), Networks: []string{"192.168.1.0/24"}, ScanInterval: "15m", AllowRemoteUpdates: true}
	if err := c.validate(); err != nil { t.Fatal(err) }
	client, err := newAPIClient(server.URL, c.CACertFile)
	if err != nil { t.Fatal(err) }
	saved := registration{AgentID: "agent-1", Token: "saved-token", SiteID: "site-1", SiteName: "Toronto", TenantID: "tenant-1"}
	if err := client.reportStatus(context.Background(), saved, statusFor(c, "idle", "")); err != nil { t.Fatal(err) }
	desired, err := client.fetchDesiredUpdate(context.Background(), saved)
	if err != nil || desired != "0.3.1" { t.Fatalf("desired update = %q, %v", desired, err) }
	mu.Lock()
	defer mu.Unlock()
	if posted.Version != version || posted.InstallType != "systemd" || !posted.UpdateEnabled || posted.UpdateCheckInterval != "2m0s" ||
		posted.TotalAuthorizedHosts != 254 || posted.MaxHosts != defaultMaxHosts ||
		posted.SiteID != "site-1" || posted.SiteName != "Toronto" || posted.TenantID != "tenant-1" {
		t.Fatalf("wrong agent details: %+v", posted)
	}
}

func TestAgentStatusFallsBackForOlderServer(t *testing.T) {
	var mu sync.Mutex
	attempts := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agents/agent-1/status" || r.Header.Get("Authorization") != "Bearer token" {
			t.Errorf("unexpected status request %s", r.URL.Path)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil { t.Errorf("decode status: %v", err) }
		mu.Lock()
		attempts++
		mu.Unlock()
		if _, present := body["totalAuthorizedHosts"]; present {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"Unknown field: totalAuthorizedHosts"}`))
			return
		}
		if _, present := body["maxHosts"]; present { t.Error("legacy retry retained maxHosts") }
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	c := config{ServerURL: server.URL, CACertFile: testCACertFile(t, server), Networks: []string{"192.168.1.0/24"}}
	if err := c.validate(); err != nil { t.Fatal(err) }
	client, err := newAPIClient(server.URL, c.CACertFile)
	if err != nil { t.Fatal(err) }
	if err := client.reportStatus(context.Background(), registration{AgentID: "agent-1", Token: "token"}, statusFor(c, "idle", "")); err != nil { t.Fatal(err) }
	mu.Lock()
	defer mu.Unlock()
	if attempts != 2 { t.Fatalf("status attempts = %d, want metadata then legacy retry", attempts) }
}

func TestRegisterOnlyDoesNotScan(t *testing.T) {
	registrations, statuses, observations := 0, 0, 0
	var mu sync.Mutex
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.URL.Path {
		case "/api/agents/register":
			registrations++
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"agentId":"agent-1","token":"saved-token"}`))
		case "/api/agents/agent-1/status":
			statuses++
			w.WriteHeader(http.StatusNoContent)
		case "/api/agents/agent-1/observations":
			observations++
			w.WriteHeader(http.StatusNoContent)
		default: http.NotFound(w, r)
		}
	}))
	defer server.Close()
	c := config{ServerURL: server.URL, CACertFile: testCACertFile(t, server), Name: "Enrollment", Networks: []string{"127.0.0.1/32"}, StateFile: filepath.Join(t.TempDir(), "state.json"), BootstrapKey: "test-key"}
	if err := c.validate(); err != nil { t.Fatal(err) }
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := registerOnlyRun(ctx, c); err != nil { t.Fatal(err) }
	mu.Lock()
	defer mu.Unlock()
	if registrations != 1 || statuses != 1 || observations != 0 {
		t.Fatalf("calls: registration=%d status=%d observations=%d", registrations, statuses, observations)
	}
	if _, err := os.Stat(c.StateFile); err != nil { t.Fatalf("state was not saved: %v", err) }
}

func TestRegisterOnlyReportsWhichStepFailed(t *testing.T) {
	for _, test := range []struct {
		name, want string
		registrationStatus, statusStatus int
		wantSaved bool
	}{
		{"invalid site key", "agent registration failed: server returned 401 Unauthorized", http.StatusUnauthorized, 0, false},
		{"status report failure", "agent registration is saved, but initial status report failed: status server returned 503 Service Unavailable", http.StatusCreated, http.StatusServiceUnavailable, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/agents/register":
					if r.Header.Get("X-Bootstrap-Key") != "site-secret" { t.Error("missing site key") }
					w.WriteHeader(test.registrationStatus)
					if test.registrationStatus == http.StatusCreated {
						_, _ = w.Write([]byte(`{"agentId":"agent-1","token":"saved-token"}`))
					} else {
						_, _ = w.Write([]byte(`{"error":"Invalid bootstrap key"}`))
					}
				case "/api/agents/agent-1/status":
					w.WriteHeader(test.statusStatus)
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			c := config{ServerURL: server.URL, CACertFile: testCACertFile(t, server), Name: "Enrollment",
				Networks: []string{"127.0.0.1/32"}, StateFile: filepath.Join(t.TempDir(), "state.json"), BootstrapKey: "site-secret"}
			if err := c.validate(); err != nil { t.Fatal(err) }
			err := registerOnlyRun(context.Background(), c)
			if err == nil || !strings.Contains(err.Error(), test.want) || strings.Contains(err.Error(), "site-secret") {
				t.Fatalf("unexpected registration error: %v", err)
			}
			_, statErr := os.Stat(c.StateFile)
			if (statErr == nil) != test.wantSaved { t.Fatalf("registration state exists = %v, want %v", statErr == nil, test.wantSaved) }
		})
	}
}
