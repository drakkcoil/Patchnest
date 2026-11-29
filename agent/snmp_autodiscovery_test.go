package main

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/gosnmp/gosnmp"
)

func TestAutoSNMPCandidatesStayAuthorizedAndRotate(t *testing.T) {
	local := config{Networks: []string{"10.0.0.1-10.0.1.254"}}
	hosts := make([]host, 0, 44)
	for octet := 1; octet <= 40; octet++ {
		hosts = append(hosts, host{IP: fmt.Sprintf("10.0.0.%d", octet)})
	}
	hosts = append(hosts, host{IP: "10.0.0.5"}, host{IP: "172.16.1.9"})
	explicit := []switchObservation{{IP: "10.0.0.3", Neighbors: []snmpNeighbor{
		{RemoteMgmtIP: "10.0.1.2"}, {RemoteMgmtIP: "172.16.1.10"},
	}}}
	targets := []snmpTarget{{Host: "10.0.0.3"}}
	first, total, cursor := autoSNMPCandidates(local, hosts, explicit, targets, 0)
	if total != 40 || len(first) != maxAutoSNMPCandidates || cursor != 32 {
		t.Fatalf("first window total=%d len=%d cursor=%d", total, len(first), cursor)
	}
	second, secondTotal, secondCursor := autoSNMPCandidates(local, hosts, explicit, targets, cursor)
	if secondTotal != total || len(second) != maxAutoSNMPCandidates || secondCursor != 24 {
		t.Fatalf("second window total=%d len=%d cursor=%d", secondTotal, len(second), secondCursor)
	}
	seen := make(map[string]bool)
	for _, address := range append(first, second...) {
		if address == "10.0.0.3" || strings.HasPrefix(address, "172.16.") {
			t.Fatalf("out-of-scope or explicit address selected: %s", address)
		}
		seen[address] = true
	}
	if len(seen) != total || !seen["10.0.1.2"] {
		t.Fatalf("rotating windows did not cover all eligible hosts and LLDP neighbors: %d of %d", len(seen), total)
	}
}

func TestAutoSNMPTriesProfilesInOrderAndDropsFailures(t *testing.T) {
	local := config{Networks: []string{"10.0.0.1-10.0.0.5"}}
	profile := func(id, community string) snmpDiscoveryProfile {
		return snmpDiscoveryProfile{
			ID: id, Port: 161, Version: "2c", Community: community,
			TimeoutMs: 250, Collect: snmpCollect{System: true, Interfaces: true, LLDP: true},
		}
	}
	settings := snmpSettings{
		Enabled: true, AutoDiscover: true,
		Targets: []snmpTarget{{Host: "10.0.0.1"}},
		DiscoveryProfiles: []snmpDiscoveryProfile{profile("first", "wrong"), profile("second", "right")},
	}
	var calls []string
	var callsMu sync.Mutex
	poll := func(_ context.Context, target snmpTarget) (switchObservation, bool) {
		callsMu.Lock()
		calls = append(calls, target.Host+"/"+target.Community)
		callsMu.Unlock()
		if target.Host == "10.0.0.2" && target.Community == "right" {
			return switchObservation{IP: target.Host, DiscoveryMode: "auto", SystemName: "edge-2"}, true
		}
		return switchObservation{IP: target.Host, Error: "not responding"}, false
	}
	result := scanAutoSNMPWithPoll(context.Background(), local, settings,
		[]host{{IP: "10.0.0.1"}, {IP: "10.0.0.2"}, {IP: "10.0.0.3"}}, nil, 0, poll)
	if result.candidates != 2 || result.attempted != 2 || result.profiles != 2 || result.invalid != 0 || len(result.observations) != 1 || result.observations[0].IP != "10.0.0.2" {
		t.Fatalf("unexpected auto discovery result: %+v", result)
	}
	// Different addresses run concurrently; assert the credential order within
	// each address rather than cross-address scheduling order.
	for _, address := range []string{"10.0.0.2", "10.0.0.3"} {
		var got []string
		for _, call := range calls { if strings.HasPrefix(call, address+"/") { got = append(got, call) } }
		if !reflect.DeepEqual(got, []string{address+"/wrong", address+"/right"}) {
			t.Fatalf("profile order for %s: %v", address, got)
		}
	}
	for _, call := range calls { if strings.HasPrefix(call, "10.0.0.1/") { t.Fatal("explicit target was auto-polled") } }
}

func TestAutoSNMPRejectsInvalidProfilesWithoutProbing(t *testing.T) {
	local := config{Networks: []string{"10.0.0.1-10.0.0.5"}}
	settings := snmpSettings{Enabled: true, AutoDiscover: true, DiscoveryProfiles: []snmpDiscoveryProfile{{
		Port: 161, Version: "3", Username: "operator", SecurityLevel: "authPriv", TimeoutMs: 500,
		Collect: snmpCollect{System: true},
	}}}
	result := scanAutoSNMPWithPoll(context.Background(), local, settings, []host{{IP: "10.0.0.2"}}, nil, 7,
		func(context.Context, snmpTarget) (switchObservation, bool) { t.Fatal("invalid credentials reached the network"); return switchObservation{}, false })
	if result.invalid != 1 || result.attempted != 0 || result.nextCursor != 7 {
		t.Fatalf("invalid profile should not probe or advance cursor: %+v", result)
	}
}

func TestProbeSNMPSystemRequiresUsableScalar(t *testing.T) {
	reader := &fakeSNMPReader{getPackets: map[string]*gosnmp.SnmpPacket{
		oidSysObjectID: {Variables: []gosnmp.SnmpPDU{{Name: "." + oidSysObjectID, Type: gosnmp.NoSuchInstance}}},
		oidSysName: {Variables: []gosnmp.SnmpPDU{{Name: "." + oidSysName, Type: gosnmp.OctetString, Value: []byte("switch-01")}}},
	}}
	if !probeSNMPSystem(reader) || !reflect.DeepEqual(reader.getCalls, []string{oidSysObjectID, oidSysName}) {
		t.Fatalf("SNMP sysName fallback did not work: %v", reader.getCalls)
	}
	reader.getPackets[oidSysName] = &gosnmp.SnmpPacket{Variables: []gosnmp.SnmpPDU{{Name: "." + oidSysName, Type: gosnmp.NoSuchObject}}}
	if probeSNMPSystem(reader) { t.Fatal("noSuch responses must not trigger table walks") }
	reader.getErrors = map[string]error{oidSysObjectID: fmt.Errorf("authentication failed")}
	if probeSNMPSystem(reader) { t.Fatal("failed SNMP GET must not trigger table walks") }
	reader.getPackets[oidSysName] = &gosnmp.SnmpPacket{Variables: []gosnmp.SnmpPDU{{Name: "." + oidSysName, Type: gosnmp.OctetString, Value: []byte("switch-01")}}}
	if !probeSNMPSystem(reader) { t.Fatal("sysName should work when sysObjectID is unavailable") }
}

func TestAutoSNMPEventSummarizesFailuresWithoutCredentials(t *testing.T) {
	result := autoSNMPResult{candidates: 9, attempted: 4, profiles: 2}
	event := autoSNMPEvent(result)
	if event.Code != "auto_snmp" || event.Level != "warning" || event.TargetIP != "" ||
		!strings.Contains(event.Message, "4 of 9") || !strings.Contains(event.Message, "0 usable responses") {
		t.Fatalf("unexpected aggregate event: %+v", event)
	}
}
