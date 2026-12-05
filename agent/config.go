package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	defaultScanInterval = 15 * time.Minute
	defaultUpdateCheckInterval = 2 * time.Minute
	defaultDialTimeout  = 350 * time.Millisecond
	defaultConcurrency  = 48
	defaultMaxHosts     = 1024
	absoluteMaxHosts    = 4096
)

var defaultPorts = []int{22, 80, 443, 445, 3389, 8080, 9100}

type config struct {
	ServerURL        string   `json:"server_url"`
	CACertFile       string   `json:"ca_cert_file,omitempty"`
	Name             string   `json:"name"`
	Networks         []string `json:"networks"`
	Ports            []int    `json:"ports"`
	ScanInterval     string   `json:"scan_interval"`
	DialTimeout      string   `json:"dial_timeout"`
	Concurrency      int      `json:"concurrency"`
	MaxHosts         int      `json:"max_hosts"`
	StateFile        string   `json:"state_file"`
	BootstrapKey     string   `json:"bootstrap_key"`
	AllowPublicCIDRs bool     `json:"allow_public_cidrs"`
	AllowRemoteUpdates bool   `json:"allow_remote_updates"`
	UpdateCheckInterval string `json:"update_check_interval"`

	interval time.Duration
	updateInterval time.Duration
	timeout  time.Duration
	ranges   []addressRange
	totalHosts uint64
	path string
	appliedConfigRevision int
}

func loadConfig(path string) (config, error) {
	var c config
	absPath, err := filepath.Abs(path)
	if err != nil {
		return c, fmt.Errorf("resolve config path: %w", err)
	}
	data, err := os.ReadFile(absPath)
	if err != nil {
		return c, fmt.Errorf("read config %q: %w", absPath, err)
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&c); err != nil {
		return c, fmt.Errorf("parse config: %w", err)
	}
	c.path = absPath
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return c, errors.New("config must contain exactly one JSON object")
	}
	if c.BootstrapKey != "" && runtime.GOOS != "windows" {
		info, err := os.Stat(absPath)
		if err != nil {
			return c, fmt.Errorf("stat config: %w", err)
		}
		if info.Mode().Perm()&0o037 != 0 {
			return c, errors.New("config contains a bootstrap_key and must have mode 0600 or 0640 with a dedicated group")
		}
	}
	if c.StateFile == "" {
		c.StateFile = filepath.Join(filepath.Dir(absPath), "state.json")
	} else if !filepath.IsAbs(c.StateFile) {
		c.StateFile = filepath.Join(filepath.Dir(absPath), c.StateFile)
	}
	if c.CACertFile != "" && !filepath.IsAbs(c.CACertFile) {
		c.CACertFile = filepath.Join(filepath.Dir(absPath), c.CACertFile)
	}
	if stateFile := os.Getenv("PATCHNEST_STATE_FILE"); stateFile != "" {
		if !filepath.IsAbs(stateFile) {
			return c, errors.New("PATCHNEST_STATE_FILE must be an absolute path")
		}
		c.StateFile = stateFile
	}
	if key := os.Getenv("PATCHNEST_BOOTSTRAP_KEY"); key != "" {
		c.BootstrapKey = key
	}
	if err := c.validate(); err != nil {
		return c, err
	}
	return c, nil
}

// setCACertFile updates the installer candidate without changing other settings.
// The installer validates the staged certificate before calling this helper.
func setCACertFile(path, certPath string) error {
	if !filepath.IsAbs(certPath) { return errors.New("ca_cert_file must be an absolute path") }
	info, err := os.Stat(path)
	if err != nil { return err }
	data, err := os.ReadFile(path)
	if err != nil { return err }
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil { return err }
	if fields == nil { return errors.New("config must be a JSON object") }
	fields["ca_cert_file"], err = json.Marshal(certPath)
	if err != nil { return err }
	updated, err := json.MarshalIndent(fields, "", "  ")
	if err != nil { return err }
	updated = append(updated, '\n')
	temp, err := os.CreateTemp(filepath.Dir(path), ".patchnest-config-*")
	if err != nil { return err }
	defer os.Remove(temp.Name())
	if err := temp.Chmod(info.Mode().Perm()); err != nil { temp.Close(); return err }
	if _, err := temp.Write(updated); err != nil { temp.Close(); return err }
	if err := temp.Sync(); err != nil { temp.Close(); return err }
	if err := temp.Close(); err != nil { return err }
	return os.Rename(temp.Name(), path)
}

func (c *config) validate() error {
	if c.ServerURL == "" {
		return errors.New("server_url is required")
	}
	if c.CACertFile != "" {
		if _, err := loadCACertPool(c.CACertFile); err != nil { return err }
	}
	u, err := url.Parse(c.ServerURL)
	if err != nil || u.Host == "" || u.Scheme != "https" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return errors.New("server_url must be an HTTPS origin such as https://patchnest.example")
	}
	if c.Name == "" {
		c.Name, err = os.Hostname()
		if err != nil {
			return fmt.Errorf("read local hostname: %w", err)
		}
	}
	c.Name = strings.TrimSpace(c.Name)
	if c.Name == "" {
		return errors.New("name cannot be empty")
	}
	if len(c.Name) > 120 {
		return errors.New("name must be at most 120 characters")
	}
	if len(c.Networks) == 0 {
		return errors.New("networks must contain at least one explicit IPv4 CIDR, address, or range")
	}
	if len(c.Networks) > 64 {
		return errors.New("networks may contain at most 64 IPv4 CIDRs, addresses, or ranges")
	}
	for index, network := range c.Networks {
		c.Networks[index] = strings.TrimSpace(network)
		if len(c.Networks[index]) > 50 {
			return fmt.Errorf("networks[%d] must be at most 50 characters", index)
		}
	}
	if len(c.Ports) == 0 {
		c.Ports = append([]int(nil), defaultPorts...)
	}
	if len(c.Ports) > 32 {
		return errors.New("ports may contain at most 32 entries")
	}
	seenPorts := make(map[int]bool)
	for _, port := range c.Ports {
		if port < 1 || port > 65535 || seenPorts[port] {
			return fmt.Errorf("ports must be unique integers between 1 and 65535: %d", port)
		}
		seenPorts[port] = true
	}
	if c.Concurrency == 0 {
		c.Concurrency = defaultConcurrency
	}
	if c.Concurrency < 1 || c.Concurrency > 128 {
		return errors.New("concurrency must be between 1 and 128")
	}
	if c.MaxHosts == 0 {
		c.MaxHosts = defaultMaxHosts
	}
	if c.MaxHosts < 1 || c.MaxHosts > absoluteMaxHosts {
		return fmt.Errorf("max_hosts must be between 1 and %d", absoluteMaxHosts)
	}
	if c.ScanInterval == "" {
		c.interval = defaultScanInterval
	} else {
		c.interval, err = time.ParseDuration(c.ScanInterval)
		if err != nil || c.interval < time.Minute {
			return errors.New("scan_interval must be a duration of at least 1m")
		}
	}
	if c.UpdateCheckInterval == "" {
		c.updateInterval = defaultUpdateCheckInterval
	} else {
		c.updateInterval, err = time.ParseDuration(c.UpdateCheckInterval)
		if err != nil || c.updateInterval < 30*time.Second || c.updateInterval > time.Hour {
			return errors.New("update_check_interval must be between 30s and 1h")
		}
	}
	if c.DialTimeout == "" {
		c.timeout = defaultDialTimeout
	} else {
		c.timeout, err = time.ParseDuration(c.DialTimeout)
		if err != nil || c.timeout < 50*time.Millisecond || c.timeout > 5*time.Second {
			return errors.New("dial_timeout must be between 50ms and 5s")
		}
	}
	c.ranges, c.totalHosts, err = parseNetworkRanges(c.Networks, c.AllowPublicCIDRs)
	return err
}
