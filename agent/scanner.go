package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

type host struct {
	IP       string   `json:"ip"`
	MAC      string   `json:"mac,omitempty"`
	Hostname string   `json:"hostname,omitempty"`
	Ports    []int    `json:"ports,omitempty"`
	Services []string `json:"services,omitempty"`
}

var knownServices = map[int]string{
	21: "ftp", 22: "ssh", 23: "telnet", 53: "dns", 80: "http",
	139: "netbios", 443: "https", 445: "smb", 631: "ipp",
	3389: "rdp", 8080: "http-alt", 8443: "https-alt", 9100: "printer",
}

func expandNetworks(cidrs []string, maxHosts int, allowPublic bool) ([]net.IP, error) {
	seen := make(map[uint32]bool)
	targets := make([]net.IP, 0)
	for _, value := range cidrs {
		ip, subnet, err := net.ParseCIDR(strings.TrimSpace(value))
		if err != nil || ip.To4() == nil {
			return nil, fmt.Errorf("network %q must be an IPv4 CIDR", value)
		}
		ones, bits := subnet.Mask.Size()
		if bits != 32 || ones < 0 {
			return nil, fmt.Errorf("network %q must be an IPv4 CIDR", value)
		}
		size := uint64(1) << uint(32-ones)
		if size > uint64(maxHosts)+2 {
			return nil, fmt.Errorf("network %q exceeds max_hosts (%d)", value, maxHosts)
		}
		start := binary.BigEndian.Uint32(subnet.IP.To4())
		end := start + uint32(size-1)
		if !allowPublic && (!isLocalIPv4(start) || !isLocalIPv4(end)) {
			return nil, fmt.Errorf("network %q is outside private/local IPv4 ranges; use allow_public_cidrs only for a network you control", value)
		}
		for offset := uint64(0); offset < size; offset++ {
			// Exclude the network and broadcast addresses for ordinary subnets.
			if size > 2 && (offset == 0 || offset == size-1) {
				continue
			}
			address := start + uint32(offset)
			if seen[address] {
				continue
			}
			seen[address] = true
			if len(targets) >= maxHosts {
				return nil, fmt.Errorf("configured networks exceed max_hosts (%d)", maxHosts)
			}
			v := make(net.IP, 4)
			binary.BigEndian.PutUint32(v, address)
			targets = append(targets, v)
		}
	}
	if len(targets) == 0 {
		return nil, errors.New("networks contain no scannable addresses")
	}
	return targets, nil
}

func isLocalIPv4(value uint32) bool {
	ip := make(net.IP, 4)
	binary.BigEndian.PutUint32(ip, value)
	if ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLoopback() {
		return true
	}
	// Carrier-grade NAT is common on managed private networks and VPNs.
	return value&0xffc00000 == 0x64400000 // 100.64.0.0/10
}

func scanHosts(ctx context.Context, c config) ([]host, error) {
	jobs := make(chan net.IP)
	found := make(chan host, len(c.targets))
	var workers sync.WaitGroup
	for i := 0; i < c.Concurrency; i++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for ip := range jobs {
				if ctx.Err() != nil {
					return
				}
				if result, ok := scanHost(ctx, ip, c.Ports, c.timeout); ok {
					found <- result
				}
			}
		}()
	}
sendJobs:
	for _, ip := range c.targets {
		select {
		case <-ctx.Done():
			break sendJobs
		case jobs <- ip:
		}
	}
	close(jobs)
	workers.Wait()
	close(found)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	neighbors := readNeighbors(ctx)
	hosts := make([]host, 0, len(found))
	seen := make(map[string]bool)
	for result := range found {
		result.MAC = neighbors[result.IP]
		hosts = append(hosts, result)
		seen[result.IP] = true
	}
	// A valid neighbor entry also proves the host answered on the local link,
	// even when all configured TCP ports are filtered.
	for _, ip := range c.targets {
		address := ip.String()
		if mac := neighbors[address]; mac != "" && !seen[address] {
			hosts = append(hosts, host{IP: address, MAC: mac})
		}
	}
	sort.Slice(hosts, func(i, j int) bool {
		return bytes.Compare(net.ParseIP(hosts[i].IP).To4(), net.ParseIP(hosts[j].IP).To4()) < 0
	})
	return hosts, nil
}

func scanHost(ctx context.Context, ip net.IP, ports []int, timeout time.Duration) (host, bool) {
	result := host{IP: ip.String()}
	alive := false
	dialer := net.Dialer{}
	for _, port := range ports {
		if ctx.Err() != nil {
			return host{}, false
		}
		portCtx, cancel := context.WithTimeout(ctx, timeout)
		address := net.JoinHostPort(result.IP, fmt.Sprint(port))
		conn, err := dialer.DialContext(portCtx, "tcp", address)
		cancel()
		if err == nil {
			alive = true
			result.Ports = append(result.Ports, port)
			if service := knownServices[port]; service != "" {
				result.Services = append(result.Services, service)
			}
			conn.Close()
		} else if connectionRefused(err) {
			alive = true
		}
	}
	if !alive {
		return host{}, false
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 600*time.Millisecond)
	defer cancel()
	if names, err := net.DefaultResolver.LookupAddr(lookupCtx, result.IP); err == nil && len(names) > 0 {
		result.Hostname = strings.TrimSuffix(names[0], ".")
	}
	return result, true
}

func connectionRefused(err error) bool {
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		return false
	}
	// Linux, macOS (for development), and Windows respectively.
	return errno == 111 || errno == 61 || errno == 10061
}

var macPattern = regexp.MustCompile(`(?i)\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b`)

func readNeighbors(ctx context.Context) map[string]string {
	if runtime.GOOS == "linux" {
		if data, err := os.ReadFile("/proc/net/arp"); err == nil {
			return parseNeighbors(string(data))
		}
	}
	commandCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	output, err := exec.CommandContext(commandCtx, "arp", "-a").Output()
	if err != nil {
		return map[string]string{}
	}
	return parseNeighbors(string(output))
}

func parseNeighbors(output string) map[string]string {
	result := make(map[string]string)
	for _, line := range strings.Split(output, "\n") {
		macText := macPattern.FindString(line)
		if macText == "" {
			continue
		}
		mac, err := net.ParseMAC(macText)
		if err != nil || mac.String() == "00:00:00:00:00:00" {
			continue
		}
		for _, field := range strings.Fields(line) {
			ip := net.ParseIP(strings.Trim(field, "(),"))
			if ip != nil && ip.To4() != nil {
				result[ip.String()] = mac.String()
				break
			}
		}
	}
	return result
}
