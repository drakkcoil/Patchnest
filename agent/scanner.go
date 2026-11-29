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

// addressRange is an inclusive, non-overlapping range of scannable IPv4 hosts.
// Keeping ranges instead of expanded addresses lets a site authorize a broad
// subnet without allocating or probing the whole subnet in one scan.
type addressRange struct {
	start uint32
	end   uint32
}

func parseNetworkRanges(networks []string, allowPublic bool) ([]addressRange, uint64, error) {
	ranges := make([]addressRange, 0, len(networks))
	for _, value := range networks {
		entry := strings.TrimSpace(value)
		var start, end uint32
		if strings.Contains(entry, "-") {
			parts := strings.Split(entry, "-")
			if len(parts) != 2 {
				return nil, 0, fmt.Errorf("network %q must be an IPv4 CIDR, address, or start-end range", value)
			}
			first, ok := parseIPv4Address(strings.TrimSpace(parts[0]))
			if !ok { return nil, 0, fmt.Errorf("network %q has an invalid IPv4 range start", value) }
			last, ok := parseIPv4Address(strings.TrimSpace(parts[1]))
			if !ok { return nil, 0, fmt.Errorf("network %q has an invalid IPv4 range end", value) }
			if first > last { return nil, 0, fmt.Errorf("network %q has a reversed IPv4 range", value) }
			start, end = first, last
		} else if strings.Contains(entry, "/") {
			ip, subnet, err := net.ParseCIDR(entry)
			if err != nil || ip.To4() == nil {
				return nil, 0, fmt.Errorf("network %q must be an IPv4 CIDR, address, or start-end range", value)
			}
			ones, bits := subnet.Mask.Size()
			if bits != 32 || ones < 0 {
				return nil, 0, fmt.Errorf("network %q must be an IPv4 CIDR, address, or start-end range", value)
			}
			size := uint64(1) << uint(32-ones)
			start = binary.BigEndian.Uint32(subnet.IP.To4())
			end = uint32(uint64(start) + size - 1)
			// CIDR network and broadcast addresses are not probe targets.
			// Explicit ranges, including .0/.255 endpoints, remain inclusive.
			if size > 2 { start++; end-- }
		} else {
			address, ok := parseIPv4Address(entry)
			if !ok { return nil, 0, fmt.Errorf("network %q must be an IPv4 CIDR, address, or start-end range", value) }
			start, end = address, address
		}
		if !allowPublic && !isLocalIPv4Range(start, end) {
			return nil, 0, fmt.Errorf("network %q is outside private/local IPv4 ranges; use allow_public_cidrs only for a network you control", value)
		}
		ranges = append(ranges, addressRange{start: start, end: end})
	}
	sort.Slice(ranges, func(i, j int) bool {
		if ranges[i].start == ranges[j].start { return ranges[i].end < ranges[j].end }
		return ranges[i].start < ranges[j].start
	})
	merged := make([]addressRange, 0, len(ranges))
	for _, item := range ranges {
		last := len(merged) - 1
		if last >= 0 && uint64(item.start) <= uint64(merged[last].end)+1 {
			if item.end > merged[last].end { merged[last].end = item.end }
		} else {
			merged = append(merged, item)
		}
	}
	var total uint64
	for _, item := range merged { total += uint64(item.end)-uint64(item.start)+1 }
	if total == 0 { return nil, 0, errors.New("networks contain no scannable addresses") }
	return merged, total, nil
}

// networkWindow selects at most budget addresses and returns the next offset
// into the normalized scope. The caller persists the offset after a successful
// report, so a restarted agent resumes where the previous run stopped.
func networkWindow(ranges []addressRange, total, cursor uint64, budget int) ([]net.IP, uint64) {
	if total == 0 || budget <= 0 { return nil, 0 }
	count := uint64(budget)
	if count > total { count = total }
	position := cursor % total
	index := 0
	for index < len(ranges) {
		length := uint64(ranges[index].end)-uint64(ranges[index].start)+1
		if position < length { break }
		position -= length
		index++
	}
	targets := make([]net.IP, 0, int(count))
	for scanned := uint64(0); scanned < count; scanned++ {
		if index >= len(ranges) { index = 0; position = 0 }
		address := ranges[index].start + uint32(position)
		ip := make(net.IP, 4)
		binary.BigEndian.PutUint32(ip, address)
		targets = append(targets, ip)
		position++
		if position > uint64(ranges[index].end)-uint64(ranges[index].start) {
			index++
			position = 0
		}
	}
	return targets, (cursor%total + count) % total
}

func parseIPv4Address(text string) (uint32, bool) {
	ip := net.ParseIP(text)
	if ip == nil || ip.To4() == nil || ip.To4().String() != text { return 0, false }
	return binary.BigEndian.Uint32(ip.To4()), true
}

func isLocalIPv4Range(start, end uint32) bool {
	// A range must fit entirely inside one permitted block. Merely checking
	// its endpoints would allow a span from 10/8 to 192.168/16 that includes
	// public addresses between them.
	for _, block := range [...]addressRange{
		{0x0a000000, 0x0affffff}, // 10/8
		{0x64400000, 0x647fffff}, // 100.64/10 (carrier-grade NAT)
		{0x7f000000, 0x7fffffff}, // loopback
		{0xa9fe0000, 0xa9feffff}, // link-local
		{0xac100000, 0xac1fffff}, // 172.16/12
		{0xc0a80000, 0xc0a8ffff}, // 192.168/16
	} {
		if start >= block.start && end <= block.end { return true }
	}
	return false
}

func scanHosts(ctx context.Context, c config, targets []net.IP) ([]host, error) {
	jobs := make(chan net.IP)
	found := make(chan host, len(targets))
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
	for _, ip := range targets {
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
	for _, ip := range targets {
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
