package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// Agent events are deliberately structured summaries, not copies of the local
// service log. SNMP credentials and bearer tokens must never reach this API.
type agentEvent struct {
	At       string `json:"at"`
	Level    string `json:"level"`
	Code     string `json:"code"`
	Message  string `json:"message"`
	TargetIP string `json:"targetIp,omitempty"`
}

const (
	maxEventsPerRequest = 20
	eventRequestTimeout = 2 * time.Second
)

var serverStatusPattern = regexp.MustCompile(`server returned ([1-5][0-9]{2})`)

func newAgentEvent(level, code, message, targetIP string) agentEvent {
	if len(message) > 300 { message = message[:300] }
	if ip := net.ParseIP(targetIP); ip == nil || ip.To4() == nil || ip.To4().String() != targetIP {
		targetIP = ""
	}
	return agentEvent{
		At: time.Now().UTC().Format(time.RFC3339),
		Level: level, Code: code, Message: message, TargetIP: targetIP,
	}
}

func (a *apiClient) postEvents(ctx context.Context, registered registration, events []agentEvent) error {
	if len(events) == 0 { return nil }
	path := "/api/agents/" + url.PathEscape(registered.AgentID) + "/events"
	for start := 0; start < len(events); start += maxEventsPerRequest {
		end := start + maxEventsPerRequest
		if end > len(events) { end = len(events) }
		body, err := json.Marshal(struct {
			Events []agentEvent `json:"events"`
		}{Events: events[start:end]})
		if err != nil { return fmt.Errorf("encode agent events: %w", err) }
		requestCtx, cancel := context.WithTimeout(ctx, eventRequestTimeout)
		req, err := http.NewRequestWithContext(requestCtx, http.MethodPost, a.baseURL+path, bytes.NewReader(body))
		if err != nil { cancel(); return fmt.Errorf("create agent event request: %w", err) }
		req.Header.Set("Authorization", "Bearer "+registered.Token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "patchnest-agent/"+version)
		response, err := a.client.Do(req)
		if err != nil { cancel(); return fmt.Errorf("send agent events: %w", err) }
		responseBody, _ := io.ReadAll(io.LimitReader(response.Body, 1024))
		response.Body.Close()
		cancel()
		if response.StatusCode == http.StatusNotFound { return nil } // Older API.
		// Before /events existed, Patchnest's global browser-admin hook returned
		// 401 instead of 404 for this unknown route. A current API uses the
		// distinct "Invalid agent token" message for a real auth failure.
		if response.StatusCode == http.StatusUnauthorized && strings.Contains(string(responseBody), "Authentication required") {
			return nil
		}
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return fmt.Errorf("event server returned HTTP %d", response.StatusCode)
		}
	}
	return nil
}

func (a *apiClient) reportEventsBestEffort(ctx context.Context, registered registration, events ...agentEvent) {
	if err := a.postEvents(ctx, registered, events); err != nil && !errors.Is(err, context.Canceled) {
		log.Printf("agent activity report unavailable: %v", err)
	}
}

func configEvent(remote remoteConfig, err error) agentEvent {
	if err != nil {
		if errors.Is(err, errInvalidRemoteDiscovery) {
			return newAgentEvent("error", "discovery_config", "Web-managed scan scope is invalid; using the installed local networks.", "")
		}
		message := "Could not fetch discovery settings; check the API connection and agent authorization."
		if match := serverStatusPattern.FindStringSubmatch(err.Error()); match != nil {
			message = "Could not fetch discovery settings (HTTP " + match[1] + ")."
		}
		return newAgentEvent("error", "discovery_config", message, "")
	}
	if !remote.SNMP.Enabled {
		return newAgentEvent("info", "discovery_config", fmt.Sprintf(
			"Discovery settings revision %d loaded; SNMP is disabled.", remote.Revision), "")
	}
	if len(remote.SNMP.Targets) == 0 && (!remote.SNMP.AutoDiscover || len(remote.SNMP.DiscoveryProfiles) == 0) {
		return newAgentEvent("warning", "discovery_config", fmt.Sprintf(
			"Discovery settings revision %d loaded; SNMP is enabled but no targets or automatic discovery profiles are configured.", remote.Revision), "")
	}
	if remote.SNMP.AutoDiscover && len(remote.SNMP.DiscoveryProfiles) == 0 {
		return newAgentEvent("warning", "discovery_config", fmt.Sprintf(
			"Discovery settings revision %d loaded; automatic SNMP discovery needs a credential profile.", remote.Revision), "")
	}
	if remote.SNMP.AutoDiscover {
		return newAgentEvent("info", "discovery_config", fmt.Sprintf(
			"Discovery settings revision %d loaded; %d explicit switch targets and %d automatic SNMP profiles.",
			remote.Revision, len(remote.SNMP.Targets), len(remote.SNMP.DiscoveryProfiles)), "")
	}
	return newAgentEvent("info", "discovery_config", fmt.Sprintf(
		"Discovery settings revision %d loaded; SNMP is enabled for %d switch targets.", remote.Revision, len(remote.SNMP.Targets)), "")
}

func autoSNMPEvent(result autoSNMPResult) agentEvent {
	level := "info"
	if result.invalid > 0 || (result.attempted > 0 && len(result.observations) == 0) { level = "warning" }
	return newAgentEvent(level, "auto_snmp", fmt.Sprintf(
		"Automatic SNMP: %d of %d eligible addresses tried, %d usable responses, %d valid profiles, %d invalid profiles.",
		result.attempted, result.candidates, len(result.observations), result.profiles, result.invalid), "")
}

func switchPollEvent(result switchObservation) agentEvent {
	if result.Error != "" {
		message := "Switch poll failed; check the target address, credentials, and enabled collectors."
		switch result.Error {
		case "SNMP target did not respond":
			message = "Switch did not respond to SNMP; check UDP reachability, version, and credentials."
		case "SNMP target is outside this agent's configured networks":
			message = "Switch target is outside this agent's locally authorized networks."
		case "SNMP target has no selected collectors":
			message = "Switch target has no selected SNMP collectors."
		case "SNMP did not return usable data; check access and credentials":
			message = "Switch responded but returned no usable SNMP data; check access and credentials."
		case "SNMP target settings are invalid":
			message = "Switch SNMP settings are invalid; review this target's configuration."
		}
		return newAgentEvent("error", "switch_poll", message, result.IP)
	}
	level := "info"
	if len(result.Warnings) > 0 { level = "warning" }
	name := "hostname found"
	if result.SystemName == "" { name = "no hostname returned" }
	return newAgentEvent(level, "switch_poll", fmt.Sprintf(
		"Switch poll completed: %s, %d interfaces, %d neighbors, %d MAC entries, %d warnings.",
		name, len(result.Interfaces), len(result.Neighbors), len(result.FDB), len(result.Warnings)), result.IP)
}

func observationFailureEvent(err error) agentEvent {
	message := "Observation upload failed; check the API connection and server logs."
	if errors.Is(err, errObservationTooLarge) {
		message = "Observation upload failed because its request exceeded the size limit."
	} else if match := serverStatusPattern.FindStringSubmatch(err.Error()); match != nil {
		message = "Observation upload failed (HTTP " + match[1] + "); check the API logs."
	}
	return newAgentEvent("error", "observation_failed", message, "")
}

func updateFailureEvent(err error) agentEvent {
	message := "Agent update check failed; check the API or release connection."
	if match := serverStatusPattern.FindStringSubmatch(err.Error()); match != nil {
		message = "Agent update check failed (HTTP " + match[1] + ")."
	} else if strings.Contains(err.Error(), "checksum") {
		message = "Agent update check failed checksum verification."
	}
	return newAgentEvent("warning", "update_failed", message, "")
}
