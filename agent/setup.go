package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// configureAgentConfig is intentionally local and interactive. Enrollment secrets
// are supplied separately and are never saved in the JSON configuration.
func configureAgentConfig(path string) error {
	absolute, err := filepath.Abs(path)
	if err != nil { return err }
	c := config{}
	if data, err := os.ReadFile(absolute); err == nil {
		if err := json.Unmarshal(data, &c); err != nil { return fmt.Errorf("read existing configuration: %w", err) }
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read existing configuration: %w", err)
	}
	if c.CACertFile != "" && !filepath.IsAbs(c.CACertFile) {
		c.CACertFile = filepath.Join(filepath.Dir(absolute), c.CACertFile)
	}
	c.BootstrapKey = ""
	if c.Name == "" { c.Name, _ = os.Hostname() }
	if c.ScanInterval == "" { c.ScanInterval = defaultScanInterval.String() }
	if c.UpdateCheckInterval == "" { c.UpdateCheckInterval = defaultUpdateCheckInterval.String() }
	if c.MaxHosts == 0 { c.MaxHosts = defaultMaxHosts }
	if len(c.Networks) == 0 { c.Networks = suggestedNetworks() }
	reader := bufio.NewReader(os.Stdin)
	fmt.Println("Patchnest agent setup")
	fmt.Println("Use IPv4 CIDRs, single addresses, or inclusive start-end ranges you are authorized to scan.")
	fmt.Println("After saving, use the enrollment key shown for this site in Patchnest.")
	for {
		if c.ServerURL, err = setupPrompt(reader, "Patchnest server URL", c.ServerURL); err != nil { return err }
		if c.CACertFile, err = setupPrompt(reader, "Private CA certificate PEM file (optional)", c.CACertFile); err != nil { return err }
		if c.CACertFile != "" && !filepath.IsAbs(c.CACertFile) {
			c.CACertFile, err = filepath.Abs(c.CACertFile)
			if err != nil { return err }
		}
		if c.Name, err = setupPrompt(reader, "Agent name", c.Name); err != nil { return err }
		var networks string
		if networks, err = setupPrompt(reader, "Allowed IPv4 CIDRs, addresses, or ranges (comma separated)", strings.Join(c.Networks, ", ")); err != nil { return err }
		c.Networks = splitCSV(networks)
		if c.ScanInterval, err = setupPrompt(reader, "Scan interval (e.g. 15m)", c.ScanInterval); err != nil { return err }
		var maxHosts string
		if maxHosts, err = setupPrompt(reader, "Maximum scanned addresses", strconv.Itoa(c.MaxHosts)); err != nil { return err }
		c.MaxHosts, err = strconv.Atoi(maxHosts)
		if err != nil { fmt.Println("Enter a whole number for maximum addresses."); c.MaxHosts = defaultMaxHosts; continue }
		if c.UpdateCheckInterval, err = setupPrompt(reader, "Update check interval (30s to 1h)", c.UpdateCheckInterval); err != nil { return err }
		var updates string
		defaultUpdates := "no"
		if c.AllowRemoteUpdates { defaultUpdates = "yes" }
		if updates, err = setupPrompt(reader, "Allow updates requested from the web app? (yes/no)", defaultUpdates); err != nil { return err }
		switch strings.ToLower(updates) {
		case "yes", "y": c.AllowRemoteUpdates = true
		case "no", "n": c.AllowRemoteUpdates = false
		default: fmt.Println("Answer yes or no."); continue
		}
		if err = c.validate(); err != nil { fmt.Printf("Configuration error: %v\nPlease try again.\n", err); continue }
		break
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil { return err }
	data = append(data, '\n')
	if err := os.MkdirAll(filepath.Dir(absolute), 0o700); err != nil { return err }
	temp, err := os.CreateTemp(filepath.Dir(absolute), ".patchnest-config-*")
	if err != nil { return err }
	defer os.Remove(temp.Name())
	if err := temp.Chmod(0o600); err != nil { temp.Close(); return err }
	if _, err := temp.Write(data); err != nil { temp.Close(); return err }
	if err := temp.Sync(); err != nil { temp.Close(); return err }
	if err := temp.Close(); err != nil { return err }
	if err := os.Rename(temp.Name(), absolute); err != nil { return err }
	fmt.Printf("Saved configuration to %s\n", absolute)
	return nil
}

func setupPrompt(reader *bufio.Reader, label, fallback string) (string, error) {
	if fallback == "" { fmt.Printf("%s: ", label) } else { fmt.Printf("%s [%s]: ", label, fallback) }
	value, err := reader.ReadString('\n')
	if err != nil { return "", fmt.Errorf("read setup input: %w", err) }
	value = strings.TrimSpace(value)
	if value == "" { return fallback, nil }
	return value, nil
}

func splitCSV(value string) []string {
	var result []string
	for _, entry := range strings.Split(value, ",") {
		if entry = strings.TrimSpace(entry); entry != "" { result = append(result, entry) }
	}
	return result
}

func suggestedNetworks() []string {
	var result []string
	seen := make(map[string]bool)
	interfaces, err := net.Interfaces()
	if err != nil { return result }
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 { continue }
		addresses, err := iface.Addrs()
		if err != nil { continue }
		for _, address := range addresses {
			ipnet, ok := address.(*net.IPNet)
			if !ok { continue }
			ip := ipnet.IP.To4()
			if ip == nil || !ip.IsPrivate() { continue }
			maskSize, _ := ipnet.Mask.Size()
			if maskSize < 24 { maskSize = 24 }
			if maskSize > 32 { continue }
			cidr := (&net.IPNet{IP: ip.Mask(net.CIDRMask(maskSize, 32)), Mask: net.CIDRMask(maskSize, 32)}).String()
			if !seen[cidr] { result = append(result, cidr); seen[cidr] = true }
		}
	}
	return result
}
