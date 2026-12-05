package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"time"
)

var version = "0.5.16"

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
	ScanCursor uint64 `json:"scanCursor,omitempty"`
	ScanScope string `json:"scanScope,omitempty"`
	SNMPCursor uint64 `json:"snmpCursor,omitempty"`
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
	Discovery *remoteDiscoveryConfig `json:"discovery"`
	SNMP snmpSettings `json:"snmp"`
}

// A nil discovery override keeps the settings installed on this agent. An
// override replaces the network scope while omitted tuning fields retain the
// installed values. This lets the web app add private VLAN subnets without
// reinstalling or restarting the Windows service.
type remoteDiscoveryConfig struct {
	Networks []string `json:"networks"`
	Ports *[]int `json:"ports,omitempty"`
	ScanInterval *string `json:"scanInterval,omitempty"`
	MaxHosts *int `json:"maxHosts,omitempty"`
}

func newAPIClient(serverURL, caCertFile string) (*apiClient, error) {
	u, err := url.Parse(serverURL)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("Patchnest agent requires an HTTPS server origin")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	if caCertFile != "" {
		roots, err := loadCACertPool(caCertFile)
		if err != nil { return nil, err }
		transport.TLSClientConfig.RootCAs = roots
	}
	return &apiClient{
		baseURL: strings.TrimRight(serverURL, "/"),
		client: &http.Client{
			Transport: transport,
			Timeout: 20 * time.Second,
			// A redirect could disclose the enrollment key or bearer token.
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func loadCACertPool(path string) (*x509.CertPool, error) {
	info, err := os.Stat(path)
	if err != nil { return nil, fmt.Errorf("read ca_cert_file: %w", err) }
	if info.Size() > 1024*1024 { return nil, errors.New("ca_cert_file exceeds 1 MiB") }
	pemBytes, err := os.ReadFile(path)
	if err != nil { return nil, fmt.Errorf("read ca_cert_file: %w", err) }
	remaining := pemBytes
	certificates := 0
	for len(bytes.TrimSpace(remaining)) > 0 {
		block, rest := pem.Decode(remaining)
		if block == nil || block.Type != "CERTIFICATE" {
			return nil, errors.New("ca_cert_file may contain only public PEM certificates")
		}
		if _, err := x509.ParseCertificate(block.Bytes); err != nil {
			return nil, fmt.Errorf("parse ca_cert_file certificate: %w", err)
		}
		certificates++
		remaining = rest
	}
	if certificates == 0 { return nil, errors.New("ca_cert_file has no PEM certificates") }
	roots, err := x509.SystemCertPool()
	if err != nil { return nil, fmt.Errorf("load system trust store: %w", err) }
	if !roots.AppendCertsFromPEM(pemBytes) {
		return nil, errors.New("ca_cert_file must contain at least one PEM certificate")
	}
	return roots, nil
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
	if hosts == nil { hosts = []host{} }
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
	return a.fetchConfigWithPoll(ctx, registered, false)
}

func (a *apiClient) fetchConfigWithPoll(ctx context.Context, registered registration, quietPoll bool) (remoteConfig, error) {
	var result remoteConfig
	path := "/api/agents/" + url.PathEscape(registered.AgentID) + "/config"
	if quietPoll { path += "?poll=1" }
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
