package main

import (
	"context"
	"encoding/pem"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func testCACertFile(t *testing.T, server *httptest.Server) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "server-ca.pem")
	certificate := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(path, certificate, 0600); err != nil { t.Fatal(err) }
	return path
}

func TestPrivateCATrustRequiresExplicitCertificate(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"revision":1,"snmp":{"enabled":false}}`))
	}))
	defer server.Close()
	untrusted, err := newAPIClient(server.URL, "")
	if err != nil { t.Fatal(err) }
	identity := registration{AgentID: "agent-1", Token: "token"}
	if _, err := untrusted.fetchConfig(context.Background(), identity); err == nil {
		t.Fatal("accepted a certificate outside the system trust store")
	}
	trusted, err := newAPIClient(server.URL, testCACertFile(t, server))
	if err != nil { t.Fatal(err) }
	if _, err := trusted.fetchConfig(context.Background(), identity); err != nil {
		t.Fatalf("rejected explicitly trusted certificate: %v", err)
	}
}

func TestRegistrationObservationAndSavedToken(t *testing.T) {
	var mu sync.Mutex
	registrations := 0
	observations := 0
	var received observation
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/agents/register":
			if r.Header.Get("X-Bootstrap-Key") != "test-bootstrap" {
				t.Errorf("missing bootstrap key")
			}
			var payload struct {
				Name     string `json:"name"`
				Platform string `json:"platform"`
				Version  string `json:"version"`
			}
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode registration: %v", err)
			}
			if payload.Name != "Test Agent" || payload.Platform != runtime.GOOS || payload.Version == "" {
				t.Errorf("unexpected registration: %+v", payload)
			}
			mu.Lock()
			registrations++
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"agentId":"agent-1","token":"test-token","siteId":"site-1","siteName":"Toronto","tenantId":"tenant-1"}`))
		case "/api/agents/agent-1/observations":
			if r.Header.Get("Authorization") != "Bearer test-token" {
				t.Errorf("missing bearer token")
			}
			var current observation
			if err := json.NewDecoder(r.Body).Decode(&current); err != nil {
				t.Errorf("decode observation: %v", err)
			}
			mu.Lock()
			received = current
			observations++
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"accepted":true,"count":1}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	_, portText, err := net.SplitHostPort(strings.TrimPrefix(server.URL, "https://"))
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	c := config{
		ServerURL:    server.URL,
		CACertFile:   testCACertFile(t, server),
		Name:         "Test Agent",
		Networks:     []string{"127.0.0.1/32"},
		Ports:        []int{port},
		StateFile:    filepath.Join(t.TempDir(), "state.json"),
		BootstrapKey: "test-bootstrap",
	}
	if err := c.validate(); err != nil {
		t.Fatal(err)
	}
	if err := run(context.Background(), c, true); err != nil {
		t.Fatal(err)
	}
	saved, err := loadRegistration(c.StateFile)
	if err != nil { t.Fatal(err) }
	if saved.SiteID != "site-1" || saved.SiteName != "Toronto" || saved.TenantID != "tenant-1" {
		t.Fatalf("site binding was not saved: %+v", saved)
	}
	mu.Lock()
	first := received
	mu.Unlock()
	if len(first.Hosts) != 1 || first.Hosts[0].IP != "127.0.0.1" || len(first.Hosts[0].Ports) != 1 || first.Hosts[0].Ports[0] != port {
		t.Fatalf("unexpected observation: %+v", first)
	}
	if first.ObservedAt == "" {
		t.Fatal("observation timestamp was empty")
	}
	c.BootstrapKey = ""
	if err := run(context.Background(), c, true); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if registrations != 1 || observations != 2 {
		t.Fatalf("registration count %d, observation count %d", registrations, observations)
	}
}

func TestFetchWebManagedSNMPConfig(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/agents/agent-1/config" {
			t.Errorf("unexpected config request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer agent-token" {
			t.Error("config request did not use the agent token")
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"revision":4,"snmp":{"enabled":true,"targets":[{"id":"switch-1","host":"192.168.1.2","port":161,"version":"3","username":"operator","securityLevel":"authPriv","authProtocol":"SHA256","authPassword":"auth-secret","privProtocol":"AES","privPassword":"priv-secret","timeoutMs":1000,"retries":1,"collect":{"system":true,"interfaces":true,"lldp":true,"cdp":true,"fdb":true}}]}}`))
	}))
	defer server.Close()
	client, err := newAPIClient(server.URL, testCACertFile(t, server))
	if err != nil { t.Fatal(err) }
	config, err := client.fetchConfig(context.Background(), registration{AgentID: "agent-1", Token: "agent-token"})
	if err != nil { t.Fatal(err) }
	if config.Revision != 4 || !config.SNMP.Enabled || len(config.SNMP.Targets) != 1 || config.SNMP.Targets[0].AuthProtocol != "SHA256" {
		t.Fatalf("unexpected remote config: %+v", config)
	}
}
