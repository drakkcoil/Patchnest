package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func TestAgentEventsUseBearerAndBoundedBatches(t *testing.T) {
	var sizes []int
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agents/agent-1/events" || r.Method != http.MethodPost {
			t.Errorf("unexpected event request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer agent-token" {
			t.Error("event request did not use the agent bearer token")
		}
		var body struct { Events []agentEvent `json:"events"` }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil { t.Errorf("decode events: %v", err) }
		sizes = append(sizes, len(body.Events))
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	client, err := newAPIClient(server.URL, testCACertFile(t, server))
	if err != nil { t.Fatal(err) }
	events := make([]agentEvent, 33)
	for i := range events { events[i] = newAgentEvent("info", "switch_poll", "Switch poll completed.", "10.0.0.2") }
	if err := client.postEvents(context.Background(), registration{AgentID: "agent-1", Token: "agent-token"}, events); err != nil {
		t.Fatal(err)
	}
	if len(sizes) != 2 || sizes[0] != 20 || sizes[1] != 13 {
		t.Fatalf("event batch sizes = %v, want [20 13]", sizes)
	}
}

func TestAgentEventsIgnoreOlderServerAndNeverEchoSecrets(t *testing.T) {
	for _, oldResponse := range []struct { status int; body string }{
		{http.StatusNotFound, "Not Found"},
		{http.StatusUnauthorized, `{"error":"Authentication required"}`},
	} {
		server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(oldResponse.status)
			_, _ = io.WriteString(w, oldResponse.body)
		}))
		client, err := newAPIClient(server.URL, testCACertFile(t, server))
		if err != nil { t.Fatal(err) }
		if err := client.postEvents(context.Background(), registration{AgentID: "agent-1", Token: "secret-token"},
			[]agentEvent{newAgentEvent("info", "scan_started", "Started.", "")}); err != nil {
			t.Fatalf("older API should not block scanning (HTTP %d): %v", oldResponse.status, err)
		}
		server.Close()
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":"Invalid agent token"}`)
	}))
	defer server.Close()
	client, err := newAPIClient(server.URL, testCACertFile(t, server))
	if err != nil { t.Fatal(err) }
	if err := client.postEvents(context.Background(), registration{AgentID: "agent-1", Token: "bad-token"},
		[]agentEvent{newAgentEvent("info", "scan_started", "Started.", "")}); err == nil {
		t.Fatal("a genuine agent token failure should remain visible")
	}
	config := configEvent(remoteConfig{}, errors.New("config server returned 401 Unauthorized; password=secret-value"))
	upload := observationFailureEvent(errors.New("server returned 400 Bad Request: community=secret-value"))
	switchPoll := switchPollEvent(switchObservation{IP: "10.0.0.2", Error: "token=secret-value"})
	for _, event := range []agentEvent{config, upload, switchPoll} {
		if strings.Contains(event.Message, "secret-value") {
			t.Fatalf("event exposed an untrusted error string: %+v", event)
		}
	}
	if event := newAgentEvent("error", "switch_poll", "Failed.", "not-an-ip"); event.TargetIP != "" {
		t.Fatalf("invalid target IP was included: %+v", event)
	}
}

func TestScanReportsSwitchEvidenceBeforeHostSweep(t *testing.T) {
	switchOnly, err := boundedObservation("2026-11-28T00:00:00Z", nil, []switchObservation{{IP: "127.0.0.2"}})
	if err != nil { t.Fatal(err) }
	encoded, err := json.Marshal(switchOnly)
	if err != nil { t.Fatal(err) }
	if !strings.Contains(string(encoded), `"hosts":[]`) {
		t.Fatalf("switch-only observation must send an empty host array, got %s", encoded)
	}
	var observations []observation
	var events []agentEvent
	var eventBodies []string
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer agent-token" {
			t.Errorf("missing agent token on %s", r.URL.Path)
		}
		switch r.URL.Path {
		case "/api/agents/agent-1/config":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"revision":7,"snmp":{"enabled":true,"targets":[{"id":"switch-1","host":"127.0.0.2","port":161,"version":"2c","community":"private-community","timeoutMs":1000,"retries":0,"collect":{"system":true}}]}}`)
		case "/api/agents/agent-1/events":
			data, err := io.ReadAll(io.LimitReader(r.Body, 8192))
			if err != nil { t.Errorf("read event body: %v", err) }
			eventBodies = append(eventBodies, string(data))
			var body struct { Events []agentEvent `json:"events"` }
			if err := json.Unmarshal(data, &body); err != nil { t.Errorf("decode event body: %v", err) }
			events = append(events, body.Events...)
			w.WriteHeader(http.StatusNoContent)
		case "/api/agents/agent-1/observations":
			var body observation
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil { t.Errorf("decode observations: %v", err) }
			observations = append(observations, body)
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
	c := config{ServerURL: server.URL, CACertFile: testCACertFile(t, server), Networks: []string{"127.0.0.1/32"}, Ports: []int{port}}
	if err := c.validate(); err != nil { t.Fatal(err) }
	client, err := newAPIClient(server.URL, c.CACertFile)
	if err != nil { t.Fatal(err) }
	result := scanAndReport(context.Background(), c, client, registration{AgentID: "agent-1", Token: "agent-token"})
	if result.err != nil { t.Fatal(result.err) }
	if result.hostCount != 1 || result.switchCount != 1 { t.Fatalf("scan counts = %+v", result) }
	if len(observations) != 2 || len(observations[0].Switches) != 1 || len(observations[0].Hosts) != 0 ||
		len(observations[1].Switches) != 0 || len(observations[1].Hosts) != 1 {
		t.Fatalf("expected switch upload before host upload, got %+v", observations)
	}
	if observations[0].Switches[0].IP != "127.0.0.2" || observations[0].Switches[0].Error == "" {
		t.Fatalf("out-of-scope switch should have a diagnostic: %+v", observations[0].Switches[0])
	}
	want := []string{"scan_started", "discovery_config", "switch_poll", "observation_sent"}
	for _, code := range want {
		found := false
		for _, event := range events { if event.Code == code { found = true } }
		if !found { t.Errorf("missing %s event: %+v", code, events) }
	}
	for _, body := range eventBodies {
		if strings.Contains(body, "private-community") || strings.Contains(body, "agent-token") {
			t.Fatal("agent event request included a credential")
		}
	}
	var gotTarget bool
	for _, event := range events { if event.Code == "switch_poll" && event.TargetIP == "127.0.0.2" { gotTarget = true } }
	if !gotTarget { t.Fatalf("switch diagnostic is missing target IP: %+v", events) }
}
