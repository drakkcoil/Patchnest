package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"time"
)

var version = "0.1.0"

type apiClient struct {
	baseURL string
	client  *http.Client
}

type registration struct {
	AgentID string `json:"agentId"`
	Token   string `json:"token"`
}

type observation struct {
	ObservedAt string `json:"observedAt"`
	Hosts      []host `json:"hosts"`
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
		return result, fmt.Errorf("first registration requires PATCHNEST_BOOTSTRAP_KEY or bootstrap_key in config")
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

func (a *apiClient) submit(ctx context.Context, registration registration, hosts []host) error {
	path := "/api/agents/" + url.PathEscape(registration.AgentID) + "/observations"
	body := observation{ObservedAt: time.Now().UTC().Format(time.RFC3339), Hosts: hosts}
	return a.post(ctx, path, map[string]string{"Authorization": "Bearer " + registration.Token}, body, nil)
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
