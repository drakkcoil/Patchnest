package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Configuration backups are independent of the discovery sweep. A slow or
// inaccessible switch must not delay host and topology observations.
const (
	maxConfigBackupBytes   = 2 * 1024 * 1024
	maxBackupJobsPerCycle  = 4
	backupBacklogPollDelay = 10 * time.Second
)

type configBackupJob struct {
	ID             string `json:"id"`
	TargetIP       string `json:"targetIp"`
	Port           int    `json:"port"`
	Driver         string `json:"driver"`
	Username       string `json:"username"`
	AuthType       string `json:"authType"`
	Password       string `json:"password,omitempty"`
	PrivateKey     string `json:"privateKey,omitempty"`
	Passphrase     string `json:"passphrase,omitempty"`
	EnablePassword string `json:"enablePassword,omitempty"`
	HostKeySHA256  string `json:"hostKeySha256"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
}

type configBackupJobs struct {
	Jobs []configBackupJob `json:"jobs"`
}

type configBackupResult struct {
	Status                string `json:"status"`
	ContentBase64         string `json:"contentBase64,omitempty"`
	ErrorCode             string `json:"errorCode,omitempty"`
	ErrorMessage          string `json:"errorMessage,omitempty"`
	ObservedHostKeySHA256 string `json:"observedHostKeySha256,omitempty"`
}

type backupUploadHTTPError struct{ status int }

func (e backupUploadHTTPError) Error() string {
	return fmt.Sprintf("backup result server returned HTTP %d", e.status)
}

func backupFailure(code, message, fingerprint string) configBackupResult {
	return configBackupResult{Status: "failed", ErrorCode: code, ErrorMessage: message, ObservedHostKeySHA256: fingerprint}
}

func (a *apiClient) fetchConfigBackupJobs(ctx context.Context, saved registration) ([]configBackupJob, error) {
	path := "/api/agents/" + url.PathEscape(saved.AgentID) + "/config-backup/jobs?limit=1"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.baseURL+path, nil)
	if err != nil {
		return nil, errors.New("create backup job request")
	}
	req.Header.Set("Authorization", "Bearer "+saved.Token)
	req.Header.Set("User-Agent", "patchnest-agent/"+version)
	res, err := a.client.Do(req)
	if err != nil {
		return nil, errors.New("request backup job")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return nil, nil
	} // older server
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("backup job server returned HTTP %d", res.StatusCode)
	}
	var response configBackupJobs
	if err := json.NewDecoder(io.LimitReader(res.Body, 256*1024)).Decode(&response); err != nil {
		return nil, errors.New("decode backup job response")
	}
	if len(response.Jobs) > 1 {
		return nil, errors.New("backup job response exceeded requested limit")
	}
	return response.Jobs, nil
}

func (a *apiClient) submitConfigBackupResult(ctx context.Context, saved registration, jobID string, result configBackupResult) error {
	if jobID == "" || len(jobID) > 128 {
		return errors.New("invalid backup job identifier")
	}
	path := "/api/agents/" + url.PathEscape(saved.AgentID) + "/config-backup/jobs/" + url.PathEscape(jobID) + "/result"
	// Unlike the generic post helper, this path never incorporates an API error
	// body into logs: it could contain configuration data or credentials.
	encoded, err := json.Marshal(result)
	if err != nil {
		return errors.New("encode backup result")
	}
	if len(encoded) > 4*1024*1024 {
		return errors.New("backup result exceeds API limit")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.baseURL+path, strings.NewReader(string(encoded)))
	if err != nil {
		return errors.New("create backup result request")
	}
	req.Header.Set("Authorization", "Bearer "+saved.Token)
	req.Header.Set("User-Agent", "patchnest-agent/"+version)
	req.Header.Set("Content-Type", "application/json")
	res, err := a.client.Do(req)
	if err != nil {
		return errors.New("send backup result")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return backupUploadHTTPError{status: res.StatusCode}
	}
	return nil
}

// runConfigBackupLoop never persists credentials. Each job is claimed by the
// server, validated against the current effective scan scope and handled once.
func runConfigBackupLoop(ctx context.Context, local config, api *apiClient, saved registration) {
	interval := local.updateInterval
	if interval <= 0 {
		interval = defaultUpdateCheckInterval
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		completed := 0
		for attempt := 0; attempt < maxBackupJobsPerCycle && ctx.Err() == nil; attempt++ {
			jobs, err := api.fetchConfigBackupJobs(ctx, saved)
			if err != nil {
				log.Printf("configuration backup job poll failed: %v", err)
				break
			}
			if len(jobs) == 0 {
				break
			}
			job := jobs[0]
			result := runConfigBackupJob(ctx, local, api, saved, job)
			if err := submitBackupResultWithRetry(ctx, api, saved, job.ID, result); err != nil {
				log.Printf("configuration backup result upload failed: %v", err)
				break
			}
			completed++
		}
		// A full batch suggests more queued work, including first SSH identity
		// probes after bulk setup. Drain the backlog promptly without starting
		// concurrent SSH sessions or busy polling an empty queue.
		if completed == maxBackupJobsPerCycle {
			timer.Reset(backupBacklogPollDelay)
		} else {
			timer.Reset(interval)
		}
	}
}

// Retry a transient upload using the captured bytes already in memory. This
// avoids running the switch command twice when a proxy briefly returns 502.
func submitBackupResultWithRetry(ctx context.Context, api *apiClient, saved registration, jobID string, result configBackupResult) error {
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			if waitErr := waitForNextScan(ctx, time.Duration(attempt)*time.Second); waitErr != nil {
				return waitErr
			}
		}
		err = api.submitConfigBackupResult(ctx, saved, jobID, result)
		if err == nil {
			return nil
		}
		var httpError backupUploadHTTPError
		if errors.As(err, &httpError) && httpError.status < 500 && httpError.status != http.StatusTooManyRequests {
			return err
		}
	}
	return err
}

func runConfigBackupJob(ctx context.Context, local config, api *apiClient, saved registration, job configBackupJob) configBackupResult {
	if job.ID == "" || len(job.ID) > 128 {
		return backupFailure("invalid_job", "Backup job is invalid", "")
	}
	if net.ParseIP(job.TargetIP).To4() == nil || net.ParseIP(job.TargetIP).String() != job.TargetIP || job.Port < 1 || job.Port > 65535 {
		return backupFailure("invalid_job", "Backup target is invalid", "")
	}
	if job.TimeoutSeconds < 10 || job.TimeoutSeconds > 180 {
		return backupFailure("invalid_job", "Backup timeout is invalid", "")
	}
	if _, ok := backupDriver(job.Driver); !ok {
		return backupFailure("unsupported_driver", "This switch OS is not supported by the installed agent", "")
	}
	_, effective, err := fetchEffectiveConfigWithPoll(ctx, local, api, saved, true)
	if err != nil {
		return backupFailure("policy_unavailable", "Agent could not validate its current network scope", "")
	}
	if !snmpHostAllowed(effective, net.ParseIP(job.TargetIP)) {
		return backupFailure("scope_denied", "Switch is outside the agent's authorized networks", "")
	}
	jobCtx, cancel := context.WithTimeout(ctx, time.Duration(job.TimeoutSeconds)*time.Second)
	defer cancel()
	content, fingerprint, failure := collectConfigBackup(jobCtx, job)
	if failure != nil {
		return backupFailure(failure.code, failure.message, fingerprint)
	}
	if len(content) == 0 || len(content) > maxConfigBackupBytes {
		return backupFailure("incomplete_output", "Switch returned no complete configuration", fingerprint)
	}
	return configBackupResult{Status: "success", ContentBase64: base64.StdEncoding.EncodeToString(content), ObservedHostKeySHA256: fingerprint}
}
