package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func configuredLocalScope(t *testing.T) config {
	t.Helper()
	local := config{
		ServerURL: "https://patchnest.example",
		Networks: []string{"10.1.2.1-10.1.2.4"},
		Ports: []int{22, 443},
		ScanInterval: "15m",
		MaxHosts: 1024,
	}
	if err := local.validate(); err != nil { t.Fatal(err) }
	return local
}

func TestWebManagedScopeAddsPrivateSegmentsWithoutChangingLocalDefaults(t *testing.T) {
	local := configuredLocalScope(t)
	remote := remoteConfig{Revision: 8, Discovery: &remoteDiscoveryConfig{
		Networks: []string{"10.1.2.1-10.1.2.4", "10.2.0.0/30", "192.168.40.9-192.168.40.11"},
	}}
	effective, err := applyRemoteDiscovery(local, remote)
	if err != nil { t.Fatal(err) }
	if effective.totalHosts != 9 || effective.appliedConfigRevision != 8 {
		t.Fatalf("effective scope hosts/revision = %d/%d", effective.totalHosts, effective.appliedConfigRevision)
	}
	if effective.interval != local.interval || effective.MaxHosts != local.MaxHosts || !reflect.DeepEqual(effective.Ports, local.Ports) {
		t.Fatalf("omitted web tuning did not inherit installed defaults: %+v", effective)
	}
	if !snmpHostAllowed(effective, net.ParseIP("192.168.40.10")) || snmpHostAllowed(local, net.ParseIP("192.168.40.10")) {
		t.Fatal("web scope did not authorize the added VLAN subnet for SNMP")
	}
	if !reflect.DeepEqual(local.Networks, []string{"10.1.2.1-10.1.2.4"}) {
		t.Fatalf("installed scope was mutated: %v", local.Networks)
	}
	window, _ := networkWindow(effective.ranges, effective.totalHosts, 0, effective.MaxHosts)
	if len(window) != 9 { t.Fatalf("host sweep has %d targets, want 9", len(window)) }
}

func TestWebManagedScopeCanChangeScanCadenceAndResetsCursorOnScopeChange(t *testing.T) {
	local := configuredLocalScope(t)
	interval := "2m"
	maxHosts := 2
	ports := []int{80, 161}
	effective, err := applyRemoteDiscovery(local, remoteConfig{Revision: 9, Discovery: &remoteDiscoveryConfig{
		Networks: []string{"10.2.0.1-10.2.0.6"}, Ports: &ports, ScanInterval: &interval, MaxHosts: &maxHosts,
	}})
	if err != nil { t.Fatal(err) }
	if effective.ScanInterval != interval || effective.MaxHosts != maxHosts || !reflect.DeepEqual(effective.Ports, ports) {
		t.Fatalf("web tuning not applied: %+v", effective)
	}
	if scanScopeFingerprint(effective) == scanScopeFingerprint(local) {
		t.Fatal("different scopes have the same cursor fingerprint")
	}
	first, next := networkWindow(effective.ranges, effective.totalHosts, 0, effective.MaxHosts)
	if len(first) != 2 || first[0].String() != "10.2.0.1" || next != 2 {
		t.Fatalf("new scope did not start from the first address: %v, next %d", first, next)
	}
}

func TestInvalidWebScopeFallsBackWithoutExpandingPublicAuthorization(t *testing.T) {
	local := configuredLocalScope(t)
	local.AllowPublicCIDRs = true
	for _, networks := range [][]string{{}, {"8.8.8.1"}, {"10.1.0.0/16", "8.8.8.1"}, {"10.1.2.4-10.1.2.1"}} {
		effective, err := applyRemoteDiscovery(local, remoteConfig{Revision: 10, Discovery: &remoteDiscoveryConfig{Networks: networks}})
		if !errors.Is(err, errInvalidRemoteDiscovery) {
			t.Fatalf("invalid web scope %v returned %v", networks, err)
		}
		if !reflect.DeepEqual(effective.Networks, local.Networks) || effective.appliedConfigRevision != 0 {
			t.Fatalf("invalid web scope %v altered installed fallback: %+v", networks, effective)
		}
	}
	defaulted, err := applyRemoteDiscovery(local, remoteConfig{Revision: 11})
	if err != nil { t.Fatal(err) }
	if !reflect.DeepEqual(defaulted.Networks, local.Networks) || defaulted.appliedConfigRevision != 11 {
		t.Fatalf("null override should retain local scope and apply revision: %+v", defaulted)
	}
	if event := configEvent(remoteConfig{}, errInvalidRemoteDiscovery); event.Code != "discovery_config" ||
		event.Level != "error" || !strings.Contains(event.Message, "installed local networks") {
		t.Fatalf("invalid web scope did not produce a safe fallback event: %+v", event)
	}
	emptyPorts := []int{}
	maxHosts := 4097
	longInterval := "169h"
	for _, override := range []remoteDiscoveryConfig{
		{Networks: []string{"10.2.0.1"}, Ports: &emptyPorts},
		{Networks: []string{"10.2.0.1"}, MaxHosts: &maxHosts},
		{Networks: []string{"10.2.0.1"}, ScanInterval: &longInterval},
	} {
		if _, err := applyRemoteDiscovery(local, remoteConfig{Discovery: &override}); !errors.Is(err, errInvalidRemoteDiscovery) {
			t.Fatalf("invalid web tuning accepted: %+v, err=%v", override, err)
		}
	}
}

func TestScanUsesWebScopeAndReportsAppliedRevision(t *testing.T) {
	var mu sync.Mutex
	var status agentStatus
	var observed observation
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/agents/agent-1/config":
			_, _ = w.Write([]byte(`{"revision":12,"discovery":{"networks":["127.0.0.1-127.0.0.2"],"maxHosts":1},"snmp":{"enabled":false}}`))
		case "/api/agents/agent-1/status":
			var current agentStatus
			if err := json.NewDecoder(r.Body).Decode(&current); err != nil { t.Errorf("decode status: %v", err) }
			mu.Lock(); status = current; mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case "/api/agents/agent-1/observations":
			var current observation
			if err := json.NewDecoder(r.Body).Decode(&current); err != nil { t.Errorf("decode observations: %v", err) }
			mu.Lock(); observed = current; mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	_, portText, err := net.SplitHostPort(strings.TrimPrefix(server.URL, "https://"))
	if err != nil { t.Fatal(err) }
	port, err := strconv.Atoi(portText)
	if err != nil { t.Fatal(err) }
	local := config{ServerURL: server.URL, CACertFile: testCACertFile(t, server), Networks: []string{"127.0.0.2/32"}, Ports: []int{port}}
	if err := local.validate(); err != nil { t.Fatal(err) }
	client, err := newAPIClient(server.URL, local.CACertFile)
	if err != nil { t.Fatal(err) }
	result := scanAndReport(context.Background(), local, client, registration{
		AgentID: "agent-1", Token: "token", ScanCursor: 1, ScanScope: scanScopeFingerprint(local),
	})
	if result.err != nil { t.Fatal(result.err) }
	if result.hostCount != 1 || result.nextCursor != 1 || result.nextScope == scanScopeFingerprint(local) {
		t.Fatalf("web scope was not scanned from its beginning: %+v", result)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(observed.Hosts) != 1 || observed.Hosts[0].IP != "127.0.0.1" {
		t.Fatalf("web scope host not observed: %+v", observed.Hosts)
	}
	if status.AppliedConfigRevision != 12 || status.TotalAuthorizedHosts != 2 || status.MaxHosts != 1 ||
		!reflect.DeepEqual(status.Networks, []string{"127.0.0.1-127.0.0.2"}) {
		t.Fatalf("effective scope was not reported: %+v", status)
	}
}

func TestIdleConfigPollUsesQuietQuery(t *testing.T) {
	var ordinary, quiet atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agents/agent-1/config" { http.NotFound(w, r); return }
		switch r.URL.RawQuery {
		case "": ordinary.Add(1)
		case "poll=1": quiet.Add(1)
		default: t.Errorf("unexpected query %q", r.URL.RawQuery)
		}
		_, _ = w.Write([]byte(`{"revision":3,"snmp":{"enabled":false}}`))
	}))
	defer server.Close()
	client, err := newAPIClient(server.URL, testCACertFile(t, server))
	if err != nil { t.Fatal(err) }
	saved := registration{AgentID: "agent-1", Token: "token"}
	if _, err := client.fetchConfig(context.Background(), saved); err != nil { t.Fatal(err) }
	if _, err := client.fetchConfigWithPoll(context.Background(), saved, true); err != nil { t.Fatal(err) }
	if ordinary.Load() != 1 || quiet.Load() != 1 { t.Fatalf("ordinary/quiet config requests = %d/%d", ordinary.Load(), quiet.Load()) }
}
