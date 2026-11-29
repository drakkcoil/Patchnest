package main

import (
	"context"
	"encoding/binary"
	"net"
	"sort"
	"strings"
	"sync"

	"github.com/gosnmp/gosnmp"
)

type autoSNMPResult struct {
	observations []switchObservation
	nextCursor   uint64
	candidates   int
	attempted    int
	profiles     int
	invalid      int
}

// The host sweep is already limited by max_hosts. A second, smaller budget
// prevents SNMP timeouts on ordinary endpoints from holding up a scan cycle.
// The cursor rotates through responding hosts and discovered neighbor IPs.
func autoSNMPCandidates(local config, hosts []host, explicit []switchObservation, targets []snmpTarget, cursor uint64) ([]string, int, uint64) {
	excluded := make(map[string]bool, len(targets))
	for _, target := range targets { excluded[target.Host] = true }
	seen := make(map[string]bool)
	add := func(address string) {
		ip := net.ParseIP(strings.TrimSpace(address))
		if ip == nil || ip.To4() == nil || ip.To4().String() != address || excluded[address] || seen[address] || !snmpHostAllowed(local, ip) {
			return
		}
		seen[address] = true
	}
	for _, entry := range hosts { add(entry.IP) }
	for _, sw := range explicit {
		if sw.Error != "" { continue }
		for _, neighbor := range sw.Neighbors { add(neighbor.RemoteMgmtIP) }
	}
	all := make([]string, 0, len(seen))
	for address := range seen { all = append(all, address) }
	sort.Slice(all, func(i, j int) bool {
		return binary.BigEndian.Uint32(net.ParseIP(all[i]).To4()) < binary.BigEndian.Uint32(net.ParseIP(all[j]).To4())
	})
	if len(all) == 0 { return nil, 0, cursor }
	count := len(all)
	if count > maxAutoSNMPCandidates { count = maxAutoSNMPCandidates }
	start := int(cursor % uint64(len(all)))
	selected := make([]string, count)
	for index := range selected { selected[index] = all[(start+index)%len(all)] }
	return selected, len(all), (cursor+uint64(count))%uint64(len(all))
}

func scanAutoSNMP(ctx context.Context, local config, settings snmpSettings, hosts []host, explicit []switchObservation, cursor uint64) autoSNMPResult {
	phaseCtx, cancel := context.WithTimeout(ctx, maxAutoSNMPPhaseTime)
	defer cancel()
	return scanAutoSNMPWithPoll(phaseCtx, local, settings, hosts, explicit, cursor, pollAutoSNMPTarget)
}

// poll is injected for selection/rotation tests; production probes the SNMP
// system identity before collecting any tables.
func scanAutoSNMPWithPoll(ctx context.Context, local config, settings snmpSettings, hosts []host, explicit []switchObservation, cursor uint64, poll func(context.Context, snmpTarget) (switchObservation, bool)) autoSNMPResult {
	result := autoSNMPResult{nextCursor: cursor}
	if !settings.Enabled || !settings.AutoDiscover || len(settings.DiscoveryProfiles) == 0 { return result }
	selected, total, _ := autoSNMPCandidates(local, hosts, explicit, settings.Targets, cursor)
	result.candidates = total
	if len(selected) == 0 { return result }
	profiles := settings.DiscoveryProfiles
	if len(profiles) > maxAutoSNMPProfiles { profiles = profiles[:maxAutoSNMPProfiles] }
	valid := make([]snmpDiscoveryProfile, 0, len(profiles))
	for _, profile := range profiles {
		if validateSNMPTarget(local, profile.targetFor(selected[0])) != nil {
			result.invalid++
			continue
		}
		valid = append(valid, profile)
	}
	result.profiles = len(valid)
	if len(valid) == 0 { return result }
	observed := make([]switchObservation, len(selected))
	matched := make([]bool, len(selected))
	attempted := make([]bool, len(selected))
	jobs := make(chan int)
	var workers sync.WaitGroup
	for worker := 0; worker < maxAutoSNMPConcurrency && worker < len(selected); worker++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for index := range jobs {
				for _, profile := range valid {
					if ctx.Err() != nil { break }
					target := profile.targetFor(selected[index])
					attempted[index] = true
					if sw, ok := poll(ctx, target); ok {
						observed[index], matched[index] = sw, true
						break
					}
				}
			}
		}()
	}
send:
	for index := range selected {
		select {
		case <-ctx.Done(): break send
		case jobs <- index:
		}
	}
	close(jobs)
	workers.Wait()
	advanced := 0
	for index := range observed {
		if attempted[index] { result.attempted++ }
		if attempted[index] && advanced == index { advanced++ }
		if matched[index] { result.observations = append(result.observations, observed[index]) }
	}
	result.nextCursor = (cursor+uint64(advanced))%uint64(total)
	fitSwitchPayload(result.observations, 3*1024*1024)
	return result
}

// An automatic probe must establish an authenticated SNMP response before the
// expensive interface/LLDP/CDP/FDB walks. Failed probes never create topology
// rows; an aggregate event reports their count instead.
func pollAutoSNMPTarget(parent context.Context, target snmpTarget) (switchObservation, bool) {
	result := switchObservation{IP: target.Host, DiscoveryMode: "auto", DeviceType: "other"}
	ctx, cancel := context.WithTimeout(parent, maxAutoSNMPPollTime)
	defer cancel()
	client, err := newSNMPClient(ctx, target)
	if err != nil { return result, false }
	if err := client.ConnectIPv4(); err != nil { return result, false }
	defer client.Close()
	stopClose := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer stopClose()
	if !probeSNMPSystem(client) { return result, false }
	collectSNMP(client, target.Version, target.Collect, &result)
	if result.Error != "" { return result, false }
	if len(result.FDB) > 0 { result.DeviceType = "switch" }
	return result, true
}

func probeSNMPSystem(reader snmpReader) bool {
	for _, oid := range []string{oidSysObjectID, oidSysName} {
		packet, err := reader.Get([]string{oid})
		if err != nil || packet == nil || packet.Error != gosnmp.NoError { continue }
		for _, pdu := range packet.Variables {
			if strings.TrimPrefix(pdu.Name, ".") != oid { continue }
			if pdu.Type != gosnmp.NoSuchObject && pdu.Type != gosnmp.NoSuchInstance && pdu.Type != gosnmp.EndOfMibView && pdu.Value != nil {
				return true
			}
		}
	}
	return false
}
