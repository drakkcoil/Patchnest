package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"time"
)

var version = "0.4.1"

type apiClient struct {
	baseURL string
	client  *http.Client
}

type registration struct {
	AgentID  string `json:"agentId"`
	Token    string `json:"token"`
	SiteID   string `json:"siteId,omitempty"`
	SiteName string `json:"siteName,omitempty"`
	TenantID string `json:"tenantId,omitempty"`
}

type observation struct {
	ObservedAt string `json:"observedAt"`
	Hosts      []host `json:"hosts"`
	Switches   []switchObservation `json:"switches,omitempty"`
}

const maxObservationRequestBytes = 4 * 1024 * 1024

var errObservationTooLarge = errors.New("observation exceeds request size")

type remoteConfig struct {
	Revision int `json:"revision"`
	SNMP snmpSettings `json:"snmp"`
}

func newAPIClient(serverURL string) *apiClient {
	return &apiClient{
		baseURL: strings.TrimRight(serverURL, "/"),
		client: &http.Client{
			Timeout: 20 * time.Second,
			// A redirect could disclose the enrollment key or bearer token.
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

func (a *apiClient) register(ctx context.Context, name, bootstrapKey string) (registration, error) {
	var result registration
	if bootstrapKey == "" {
		return result, fmt.Errorf("first registration requires a site enrollment key in PATCHNEST_BOOTSTRAP_KEY or bootstrap_key in config")
	}
	hostname, err := localHostname()
	if err != nil {
		return result, err
	}
	body := struct {
		Name     string `json:"name"`
		Platform string `json:"platform"`
		Hostname string `json:"hostname"`
		Version  string `json:"version"`
	}{Name: name, Platform: runtime.GOOS, Hostname: hostname, Version: version}
	if err := a.post(ctx, "/api/agents/register", map[string]string{"X-Bootstrap-Key": bootstrapKey}, body, &result); err != nil {
		return result, err
	}
	if result.AgentID == "" || result.Token == "" {
		return result, fmt.Errorf("registration response omitted agentId or token")
	}
	return result, nil
}

func (a *apiClient) submit(ctx context.Context, registration registration, hosts []host, switches []switchObservation) error {
	path := "/api/agents/" + url.PathEscape(registration.AgentID) + "/observations"
	observedAt := time.Now().UTC().Format(time.RFC3339)
	for start := 0; start < len(hosts) || (start == 0 && len(hosts) == 0); {
		batchSize := len(hosts) - start
		for {
			batchSwitches := []switchObservation(nil)
			if start == 0 { batchSwitches = switches }
			body, err := boundedObservation(observedAt, hosts[start:start+batchSize], batchSwitches)
			if errors.Is(err, errObservationTooLarge) && batchSize > 1 {
				batchSize /= 2
				continue
			}
			if err != nil { return err }
			if err := a.post(ctx, path, map[string]string{"Authorization": "Bearer " + registration.Token}, body, nil); err != nil {
				return err
			}
			start += batchSize
			break
		}
		if len(hosts) == 0 { break }
	}
	return nil
}

func boundedObservation(observedAt string, hosts []host, switches []switchObservation) (observation, error) {
	body := observation{ObservedAt: observedAt, Hosts: hosts}
	hostOnly, err := json.Marshal(body)
	if err != nil { return body, err }
	remaining := maxObservationRequestBytes - len(hostOnly) - 128
	if remaining < 0 { return body, errObservationTooLarge }
	if len(switches) > 0 {
		body.Switches = make([]switchObservation, len(switches))
		copy(body.Switches, switches)
		for index := range body.Switches {
			body.Switches[index].Warnings = append([]string(nil), switches[index].Warnings...)
		}
		fitSwitchPayload(body.Switches, remaining)
	}
	encoded, err := json.Marshal(body)
	if err != nil { return body, err }
	if len(encoded) > maxObservationRequestBytes { return body, errObservationTooLarge }
	return body, nil
}

func (a *apiClient) fetchConfig(ctx context.Context, registered registration) (remoteConfig, error) {
	var result remoteConfig
	path := "/api/agents/" + url.PathEscape(registered.AgentID) + "/config"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.baseURL+path, nil)
	if err != nil {
		return result, fmt.Errorf("create config request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+registered.Token)
	req.Header.Set("User-Agent", "patchnest-agent/"+version)
	res, err := a.client.Do(req)
	if err != nil {
		return result, fmt.Errorf("fetch config: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		// Allows an older API to continue serving ordinary host discovery.
		return result, nil
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return result, fmt.Errorf("config server returned %s", res.Status)
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 128*1024)).Decode(&result); err != nil {
		return result, fmt.Errorf("decode config: %w", err)
	}
	return result, nil
}

func (a *apiClient) post(ctx context.Context, path string, headers map[string]string, body any, response any) error {
	encoded, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("encode request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.baseURL+path, bytes.NewReader(encoded))
	if err != nil {
		return fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "patchnest-agent/"+version)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	res, err := a.client.Do(req)
	if err != nil {
		return fmt.Errorf("send request: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		message, _ := io.ReadAll(io.LimitReader(res.Body, 1024))
		return fmt.Errorf("server returned %s: %s", res.Status, strings.TrimSpace(string(message)))
	}
	if response == nil {
		return nil
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1024*1024)).Decode(response); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	return nil
}
