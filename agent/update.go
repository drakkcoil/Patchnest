package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	maxReleaseAssetBytes = 64 * 1024 * 1024
	maxChecksumBytes = 32 * 1024
	maxUpdateErrorLength = 400
)

var errUpdateRestart = errors.New("agent update installed; restart required")
var releaseVersionPattern = regexp.MustCompile(`^([0-9]+)\.([0-9]+)\.([0-9]+)$`)

type agentStatus struct {
	Version string `json:"version"`
	OS string `json:"os"`
	Arch string `json:"arch"`
	Hostname string `json:"hostname"`
	InstallType string `json:"installType"`
	SiteID string `json:"siteId,omitempty"`
	SiteName string `json:"siteName,omitempty"`
	TenantID string `json:"tenantId,omitempty"`
	Networks []string `json:"networks"`
	ScanInterval string `json:"scanInterval"`
	TotalAuthorizedHosts uint64 `json:"totalAuthorizedHosts,omitempty"`
	MaxHosts int `json:"maxHosts,omitempty"`
	AppliedConfigRevision int `json:"appliedConfigRevision,omitempty"`
	UpdateCheckInterval string `json:"updateCheckInterval"`
	UpdateEnabled bool `json:"updateEnabled"`
	UpdateState string `json:"updateState"`
	UpdateError string `json:"updateError,omitempty"`
}

type updateRequest struct {
	DesiredVersion string `json:"desiredVersion"`
}

type updateResult struct {
	State string `json:"state"`
	Version string `json:"version"`
	Error string `json:"error,omitempty"`
}

type updateRuntime struct {
	retryVersion string
	retryAfter time.Time
	lastError string
}

func currentInstallType() string {
	switch os.Getenv("PATCHNEST_INSTALL_TYPE") {
	case "systemd":
		return "systemd"
	case "windows-task":
		return "windows-task"
	case "windows-service":
		return "windows-service"
	default:
		return "manual"
	}
}

func statusFor(c config, state, detail string) agentStatus {
	hostname, _ := os.Hostname()
	interval := c.ScanInterval
	if interval == "" {
		interval = defaultScanInterval.String()
	}
	updateInterval := c.UpdateCheckInterval
	if updateInterval == "" { updateInterval = defaultUpdateCheckInterval.String() }
	if len(detail) > maxUpdateErrorLength {
		detail = detail[:maxUpdateErrorLength]
	}
	return agentStatus{
		Version: version, OS: runtime.GOOS, Arch: runtime.GOARCH,
		Hostname: hostname, InstallType: currentInstallType(),
		Networks: append([]string(nil), c.Networks...), ScanInterval: interval,
		TotalAuthorizedHosts: c.totalHosts, MaxHosts: c.MaxHosts,
		AppliedConfigRevision: c.appliedConfigRevision,
		UpdateCheckInterval: updateInterval,
		UpdateEnabled: c.AllowRemoteUpdates && currentInstallType() != "manual",
		UpdateState: state, UpdateError: detail,
	}
}

func (a *apiClient) reportStatus(ctx context.Context, saved registration, status agentStatus) error {
	// The API remains authoritative for tenant and site assignment. These values
	// let it detect stale local state and show the enrolled site in diagnostics.
	status.SiteID = saved.SiteID
	status.SiteName = saved.SiteName
	status.TenantID = saved.TenantID
	path := "/api/agents/" + url.PathEscape(saved.AgentID) + "/status"
	for attempt := 0; attempt < 2; attempt++ {
		encoded, err := json.Marshal(status)
		if err != nil { return err }
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.baseURL+path, bytes.NewReader(encoded))
		if err != nil { return err }
		req.Header.Set("Authorization", "Bearer "+saved.Token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "patchnest-agent/"+version)
		response, err := a.client.Do(req)
		if err != nil { return fmt.Errorf("report agent status: %w", err) }
		if response.StatusCode == http.StatusNotFound { response.Body.Close(); return nil } // Older Patchnest API.
		if response.StatusCode >= 200 && response.StatusCode < 300 { response.Body.Close(); return nil }
		body, _ := io.ReadAll(io.LimitReader(response.Body, 1024))
		response.Body.Close()
		// A newer agent can enroll against an older server whose strict status
		// validator does not recognize the scan-cycle metadata yet.
		if attempt == 0 && response.StatusCode == http.StatusBadRequest &&
			(strings.Contains(string(body), "Unknown field: totalAuthorizedHosts") ||
				strings.Contains(string(body), "Unknown field: maxHosts")) {
			status.TotalAuthorizedHosts = 0
			status.MaxHosts = 0
			continue
		}
		return fmt.Errorf("status server returned %s", response.Status)
	}
	return nil
}

func (a *apiClient) fetchDesiredUpdate(ctx context.Context, saved registration) (string, error) {
	path := "/api/agents/" + url.PathEscape(saved.AgentID) + "/update"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.baseURL+path, nil)
	if err != nil { return "", err }
	req.Header.Set("Authorization", "Bearer "+saved.Token)
	req.Header.Set("User-Agent", "patchnest-agent/"+version)
	response, err := a.client.Do(req)
	if err != nil { return "", fmt.Errorf("fetch update request: %w", err) }
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound { return "", nil } // Older Patchnest API.
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return "", fmt.Errorf("update server returned %s", response.Status)
	}
	var request updateRequest
	if err := json.NewDecoder(io.LimitReader(response.Body, 8192)).Decode(&request); err != nil {
		return "", fmt.Errorf("decode update request: %w", err)
	}
	return request.DesiredVersion, nil
}

func releaseVersionParts(value string) ([3]uint64, bool) {
	var parts [3]uint64
	match := releaseVersionPattern.FindStringSubmatch(value)
	if match == nil { return parts, false }
	for index := range parts {
		parsed, err := strconv.ParseUint(match[index+1], 10, 32)
		if err != nil { return parts, false }
		parts[index] = parsed
	}
	return parts, true
}

func updateIsNewer(current, desired string) (bool, error) {
	wanted, ok := releaseVersionParts(desired)
	if !ok { return false, errors.New("requested update version is invalid") }
	base := strings.SplitN(current, "-", 2)[0]
	installed, valid := releaseVersionParts(base)
	if !valid { return true, nil } // Development builds can move to a stable release.
	for index := range wanted {
		if wanted[index] > installed[index] { return true, nil }
		if wanted[index] < installed[index] { return false, errors.New("requested release is older than the installed version") }
	}
	return strings.Contains(current, "-"), nil
}

func releaseAssetName() (string, error) {
	if runtime.GOOS != "linux" && runtime.GOOS != "windows" {
		return "", errors.New("managed updates support Windows and Linux agents")
	}
	if runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64" {
		return "", errors.New("managed updates support amd64 and arm64 agents")
	}
	name := "patchnest-agent-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" { name += ".exe" }
	return name, nil
}

func releaseAssetURLs(desired string) (asset, checksums string, err error) {
	if _, ok := releaseVersionParts(desired); !ok {
		return "", "", errors.New("requested update version is invalid")
	}
	name, err := releaseAssetName()
	if err != nil { return "", "", err }
	base := "https://github.com/drakkcoil/Patchnest/releases/download/v" + desired + "/"
	return base + name, base + "SHA256SUMS", nil
}

func releaseHTTPClient() *http.Client {
	return &http.Client{
		Timeout: 3 * time.Minute,
		CheckRedirect: func(request *http.Request, previous []*http.Request) error {
			if len(previous) >= 10 || request.URL.Scheme != "https" {
				return errors.New("release download redirected outside HTTPS")
			}
			return nil
		},
	}
}

func downloadReleaseBytes(ctx context.Context, client *http.Client, address string, limit int64) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil { return nil, err }
	request.Header.Set("User-Agent", "patchnest-agent/"+version)
	response, err := client.Do(request)
	if err != nil { return nil, err }
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK { return nil, fmt.Errorf("release download returned %s", response.Status) }
	data, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil { return nil, err }
	if int64(len(data)) > limit { return nil, errors.New("release file exceeds size limit") }
	return data, nil
}

func checksumForAsset(manifest []byte, name string) (string, error) {
	var found string
	for _, line := range strings.Split(string(manifest), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || fields[1] != name { continue }
		if found != "" { return "", errors.New("release checksum is duplicated") }
		if len(fields[0]) != 64 { return "", errors.New("release checksum has invalid length") }
		if _, err := hex.DecodeString(fields[0]); err != nil { return "", errors.New("release checksum is invalid") }
		found = strings.ToLower(fields[0])
	}
	if found == "" { return "", errors.New("release checksum is missing") }
	return found, nil
}

func stageRelease(ctx context.Context, desired string) (string, string, error) {
	assetURL, checksumURL, err := releaseAssetURLs(desired)
	if err != nil { return "", "", err }
	name, _ := releaseAssetName()
	client := releaseHTTPClient()
	manifest, err := downloadReleaseBytes(ctx, client, checksumURL, maxChecksumBytes)
	if err != nil { return "", "", fmt.Errorf("download release checksums: %w", err) }
	wanted, err := checksumForAsset(manifest, name)
	if err != nil { return "", "", err }
	target, err := os.Executable()
	if err != nil { return "", "", fmt.Errorf("find running agent binary: %w", err) }
	target, err = filepath.EvalSymlinks(target)
	if err != nil { return "", "", fmt.Errorf("resolve running agent binary: %w", err) }
	extension := ""
	if runtime.GOOS == "windows" { extension = ".exe" }
	staged, err := os.CreateTemp(filepath.Dir(target), ".patchnest-update-*"+extension)
	if err != nil { return "", "", fmt.Errorf("create update in agent binary directory: %w", err) }
	defer staged.Close()
	remove := true
	defer func() { if remove { _ = os.Remove(staged.Name()) } }()
	if err := staged.Chmod(0o750); err != nil { return "", "", err }
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, assetURL, nil)
	if err != nil { return "", "", err }
	request.Header.Set("User-Agent", "patchnest-agent/"+version)
	response, err := client.Do(request)
	if err != nil { return "", "", fmt.Errorf("download release binary: %w", err) }
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK { return "", "", fmt.Errorf("release binary returned %s", response.Status) }
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(staged, hash), io.LimitReader(response.Body, maxReleaseAssetBytes+1))
	if err != nil { return "", "", fmt.Errorf("write update: %w", err) }
	if size > maxReleaseAssetBytes { return "", "", errors.New("release binary exceeds size limit") }
	if hex.EncodeToString(hash.Sum(nil)) != wanted { return "", "", errors.New("release binary checksum does not match SHA256SUMS") }
	if err := staged.Sync(); err != nil { return "", "", err }
	if err := staged.Close(); err != nil { return "", "", err }
	remove = false
	return staged.Name(), target, nil
}

func updateResultPath(stateFile string) string {
	return filepath.Join(filepath.Dir(stateFile), "update-result.json")
}

func readUpdateResult(stateFile string) (updateResult, bool) {
	var result updateResult
	data, err := os.ReadFile(updateResultPath(stateFile))
	if err != nil { return result, false }
	if len(data) > 2048 || json.Unmarshal(data, &result) != nil { return updateResult{}, false }
	if result.State != "failed" && result.State != "succeeded" { return updateResult{}, false }
	if len(result.Error) > maxUpdateErrorLength { result.Error = result.Error[:maxUpdateErrorLength] }
	return result, true
}

func clearUpdateResult(stateFile string) {
	_ = os.Remove(updateResultPath(stateFile))
}

func (a *apiClient) checkManagedUpdate(ctx context.Context, saved registration, c config, runtimeState *updateRuntime) error {
	if result, ok := readUpdateResult(c.StateFile); ok {
		err := a.reportStatus(ctx, saved, statusFor(c, result.State, result.Error))
		if err == nil { clearUpdateResult(c.StateFile) }
		if result.State == "failed" {
			runtimeState.retryVersion = result.Version
			runtimeState.retryAfter = time.Now().Add(30 * time.Minute)
			runtimeState.lastError = result.Error
		}
		return err
	}
	desired, err := a.fetchDesiredUpdate(ctx, saved)
	if err != nil {
		_ = a.reportStatus(ctx, saved, statusFor(c, "failed", "Could not read the update request"))
		return err
	}
	if desired == "" {
		*runtimeState = updateRuntime{}
		return a.reportStatus(ctx, saved, statusFor(c, "idle", ""))
	}
	newer, err := updateIsNewer(version, desired)
	if err != nil {
		_ = a.reportStatus(ctx, saved, statusFor(c, "failed", err.Error()))
		return err
	}
	if !newer {
		*runtimeState = updateRuntime{}
		return a.reportStatus(ctx, saved, statusFor(c, "succeeded", ""))
	}
	if !c.AllowRemoteUpdates || currentInstallType() == "manual" {
		detail := "Remote updates are disabled in the local agent configuration"
		if currentInstallType() == "manual" {
			detail = "Install the agent as a systemd or Windows service to use managed updates"
		}
		return a.reportStatus(ctx, saved, statusFor(c, "failed", detail))
	}
	if runtimeState.retryVersion == desired && time.Now().Before(runtimeState.retryAfter) {
		return a.reportStatus(ctx, saved, statusFor(c, "failed", runtimeState.lastError))
	}
	if err := a.reportStatus(ctx, saved, statusFor(c, "downloading", "")); err != nil {
		return err
	}
	stagedPath, targetPath, err := stageRelease(ctx, desired)
	if err != nil {
		runtimeState.retryVersion = desired
		runtimeState.retryAfter = time.Now().Add(10 * time.Minute)
		runtimeState.lastError = err.Error()
		_ = a.reportStatus(ctx, saved, statusFor(c, "failed", err.Error()))
		return err
	}
	if err := a.reportStatus(ctx, saved, statusFor(c, "applying", "")); err != nil {
		_ = os.Remove(stagedPath)
		return err
	}
	if err := applyStagedUpdate(stagedPath, targetPath, c.path, desired); err != nil {
		_ = os.Remove(stagedPath)
		runtimeState.retryVersion = desired
		runtimeState.retryAfter = time.Now().Add(10 * time.Minute)
		runtimeState.lastError = err.Error()
		_ = a.reportStatus(ctx, saved, statusFor(c, "failed", err.Error()))
		return err
	}
	return errUpdateRestart
}
