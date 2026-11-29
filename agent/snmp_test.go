package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"reflect"
	"strings"
	"testing"

	"github.com/gosnmp/gosnmp"
)

type fakeSNMPReader struct {
	getPacket *gosnmp.SnmpPacket
	getPackets map[string]*gosnmp.SnmpPacket
	getErrors map[string]error
	getCalls []string
	trace []string
	columns map[string][]gosnmp.SnmpPDU
	walkCalls int
	bulkCalls int
}

func (f *fakeSNMPReader) Get(oids []string) (*gosnmp.SnmpPacket, error) {
	f.trace = append(f.trace, "get:"+strings.Join(oids, ","))
	if len(oids) == 1 {
		f.getCalls = append(f.getCalls, oids[0])
		if err := f.getErrors[oids[0]]; err != nil { return nil, err }
		if f.getPackets != nil { return f.getPackets[oids[0]], nil }
	}
	if len(oids) > 1 && f.getPackets != nil {
		variables := make([]gosnmp.SnmpPDU, 0, len(oids))
		for _, oid := range oids {
			if err := f.getErrors[oid]; err != nil { return nil, err }
			if packet := f.getPackets[oid]; packet != nil {
				variables = append(variables, packet.Variables...)
			} else {
				variables = append(variables, gosnmp.SnmpPDU{Name: "." + oid, Type: gosnmp.NoSuchInstance})
			}
		}
		return &gosnmp.SnmpPacket{Variables: variables}, nil
	}
	if f.getPacket == nil { return nil, errors.New("unavailable") }
	return f.getPacket, nil
}

func (f *fakeSNMPReader) Walk(oid string, callback gosnmp.WalkFunc) error {
	f.trace = append(f.trace, "walk:"+oid)
	f.walkCalls++
	return f.walkRows(oid, callback)
}

func (f *fakeSNMPReader) BulkWalk(oid string, callback gosnmp.WalkFunc) error {
	f.trace = append(f.trace, "walk:"+oid)
	f.bulkCalls++
	return f.walkRows(oid, callback)
}

func (f *fakeSNMPReader) walkRows(oid string, callback gosnmp.WalkFunc) error {
	for _, pdu := range f.columns[oid] {
		if err := callback(pdu); err != nil { return err }
	}
	return nil
}

func pdu(oid, index string, value any) gosnmp.SnmpPDU {
	return gosnmp.SnmpPDU{Name: "." + oid + "." + index, Type: gosnmp.OctetString, Value: value}
}

func TestSNMPSettingsRespectLocalTargetScope(t *testing.T) {
	local := config{Networks: []string{"192.168.40.0/24"}}
	target := snmpTarget{
		Host: "192.168.40.2", Port: 161, Version: "2c", Community: "secret",
		TimeoutMs: 1000, Retries: 1, Collect: snmpCollect{LLDP: true},
	}
	if err := validateSNMPTarget(local, target); err != nil { t.Fatal(err) }
	target.Host = "192.168.41.2"
	if err := validateSNMPTarget(local, target); err == nil || !strings.Contains(err.Error(), "outside") {
		t.Fatalf("expected local CIDR refusal, got %v", err)
	}
	target.Host = "evil.example"
	if err := validateSNMPTarget(local, target); err == nil || !strings.Contains(err.Error(), "IPv4") {
		t.Fatalf("expected literal IPv4 refusal, got %v", err)
	}
	target.Host = "192.168.40.2"
	target.Version = "3"
	target.Community = ""
	target.SecurityLevel = "authPriv"
	target.Username = "operator"
	target.AuthProtocol = "SHA256"
	target.AuthPassword = "auth-password"
	target.PrivProtocol = "AES256C"
	target.PrivPassword = "priv-password"
	if err := validateSNMPTarget(local, target); err != nil { t.Fatal(err) }
	target.PrivPassword = ""
	if err := validateSNMPTarget(local, target); err == nil { t.Fatal("expected missing privacy password refusal") }
}

func TestSNMPTargetCanUseExplicitRange(t *testing.T) {
	local := config{Networks: []string{"10.1.5.10-10.1.5.50", "192.168.40.0/24", "10.1.6.0"}}
	target := snmpTarget{Host: "10.1.5.10", Port: 161, Version: "2c", Community: "secret",
		TimeoutMs: 1000, Collect: snmpCollect{System: true}}
	for _, address := range []string{"10.1.5.10", "10.1.5.50", "192.168.40.2", "10.1.6.0"} {
		target.Host = address
		if err := validateSNMPTarget(local, target); err != nil { t.Errorf("range target %s rejected: %v", address, err) }
	}
	for _, address := range []string{"10.1.5.9", "10.1.5.51"} {
		target.Host = address
		if err := validateSNMPTarget(local, target); err == nil { t.Errorf("out-of-range target %s accepted", address) }
	}
}

func TestSNMPv3ClientUsesConfiguredAlgorithms(t *testing.T) {
	target := snmpTarget{
		Host: "192.168.1.1", Port: 1161, Version: "3", Username: "operator",
		SecurityLevel: "authPriv", AuthProtocol: "SHA256", AuthPassword: "auth-secret",
		PrivProtocol: "AES256C", PrivPassword: "priv-secret", ContextName: "vlan20",
		TimeoutMs: 750, Retries: 2,
	}
	client, err := newSNMPClient(context.Background(), target)
	if err != nil { t.Fatal(err) }
	if client.Version != gosnmp.Version3 || client.MsgFlags != gosnmp.AuthPriv || client.ContextName != "vlan20" {
		t.Fatalf("unexpected v3 settings: version=%v flags=%v context=%q", client.Version, client.MsgFlags, client.ContextName)
	}
	usm, ok := client.SecurityParameters.(*gosnmp.UsmSecurityParameters)
	if !ok || usm.AuthenticationProtocol != gosnmp.SHA256 || usm.PrivacyProtocol != gosnmp.AES256C {
		t.Fatal("SNMPv3 algorithms were not applied")
	}
}

func TestCollectSwitchTablesAndPortMappings(t *testing.T) {
	f := &fakeSNMPReader{
		getPacket: &gosnmp.SnmpPacket{Variables: []gosnmp.SnmpPDU{
			{Name: "." + oidSysName, Value: []byte("core-switch")},
			{Name: "." + oidSysDescription, Value: []byte("Switch OS")},
		}},
		columns: map[string][]gosnmp.SnmpPDU{
			oidIfName: {pdu(oidIfName, "12", []byte("Gi1/0/1"))},
			oidIfOperStatus: {pdu(oidIfOperStatus, "12", 1)},
			oidIfHighSpeed: {pdu(oidIfHighSpeed, "12", 10000)},
			oidLLDPLocPortID: {pdu(oidLLDPLocPortID, "7", []byte("Gi1/0/1"))},
			oidLLDPRemChassisID: {pdu(oidLLDPRemChassisID, "100.7.1", []byte{0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff})},
			oidLLDPRemPortID: {pdu(oidLLDPRemPortID, "100.7.1", []byte("Ethernet1"))},
			oidLLDPRemSystemName: {pdu(oidLLDPRemSystemName, "100.7.1", []byte("edge-switch"))},
			oidLLDPRemManagement: {pdu(oidLLDPRemManagement, "100.7.1.1.4.10.0.0.20", 1)},
			oidCDPDeviceID: {pdu(oidCDPDeviceID, "12.1", []byte("router.example"))},
			oidCDPDevicePort: {pdu(oidCDPDevicePort, "12.1", []byte("Gi0/0"))},
			oidCDPAddressType: {pdu(oidCDPAddressType, "12.1", 1)},
			oidCDPAddress: {pdu(oidCDPAddress, "12.1", []byte{10, 0, 0, 1})},
			oidBridgePortIfIndex: {pdu(oidBridgePortIfIndex, "5", 12)},
			oidQBridgeVlanFDBID: {pdu(oidQBridgeVlanFDBID, "0.20", 7)},
			oidQBridgeFDBPort: {pdu(oidQBridgeFDBPort, "7.170.187.204.221.238.255", 5)},
		},
	}
	result := switchObservation{IP: "192.168.40.2"}
	collectSNMP(f, "2c", snmpCollect{System: true, Interfaces: true, LLDP: true, CDP: true, FDB: true}, &result)
	if result.Error != "" || result.SystemName != "core-switch" { t.Fatalf("unexpected switch: %+v", result) }
	if len(result.Interfaces) != 1 || result.Interfaces[0].IfIndex != 12 || result.Interfaces[0].SpeedBps != 10_000_000_000 {
		t.Fatalf("unexpected interfaces: %+v", result.Interfaces)
	}
	if len(result.Neighbors) != 2 { t.Fatalf("expected LLDP and CDP: %+v", result.Neighbors) }
	if result.Neighbors[0].LocalIfIndex != 12 || result.Neighbors[0].LocalPort != "Gi1/0/1" || result.Neighbors[0].RemoteMgmtIP != "10.0.0.20" {
		t.Fatalf("LLDP port mapping incorrect: %+v", result.Neighbors[0])
	}
	if result.Neighbors[1].LocalIfIndex != 12 || result.Neighbors[1].RemoteMgmtIP != "10.0.0.1" {
		t.Fatalf("CDP port mapping incorrect: %+v", result.Neighbors[1])
	}
	if !reflect.DeepEqual(result.FDB, []snmpFDBEntry{{MAC: "aa:bb:cc:dd:ee:ff", BridgePort: 5, IfIndex: 12, VLAN: 20}}) {
		t.Fatalf("unexpected VLAN-aware FDB: %+v", result.FDB)
	}
}

func TestCollectSwitchHostnameWithoutSystemDescription(t *testing.T) {
	f := &fakeSNMPReader{
		getPackets: map[string]*gosnmp.SnmpPacket{
			oidSysName: {Variables: []gosnmp.SnmpPDU{{Name: "." + oidSysName, Type: gosnmp.OctetString, Value: []byte("edge-switch-3.example")}}},
		},
		getErrors: map[string]error{oidSysDescription: errors.New("sysDescr unavailable")},
		columns: map[string][]gosnmp.SnmpPDU{},
	}
	withoutSystem := switchObservation{IP: "192.168.40.3"}
	collectSNMP(f, "2c", snmpCollect{LLDP: true}, &withoutSystem)
	if withoutSystem.SystemName != "edge-switch-3.example" || withoutSystem.Error != "" {
		t.Fatalf("hostname should be reported for neighbor-only scans: %+v", withoutSystem)
	}
	if !reflect.DeepEqual(f.getCalls, []string{oidSysName}) {
		t.Fatalf("unexpected SNMP queries with system collection off: %v", f.getCalls)
	}
	f.getCalls = nil
	withSystem := switchObservation{IP: "192.168.40.3"}
	collectSNMP(f, "2c", snmpCollect{System: true}, &withSystem)
	if withSystem.SystemName != "edge-switch-3.example" || withSystem.Error != "" || len(withSystem.Warnings) != 1 {
		t.Fatalf("a failed description lookup should not discard the hostname: %+v", withSystem)
	}
	if !reflect.DeepEqual(f.getCalls, []string{oidSysName, oidSysDescription}) {
		t.Fatalf("unexpected system identity queries: %v", f.getCalls)
	}
}

func TestCollectSwitchHostnameFallsBackToLocalLLDPName(t *testing.T) {
	f := &fakeSNMPReader{
		getPackets: map[string]*gosnmp.SnmpPacket{
			oidSysName: {Variables: []gosnmp.SnmpPDU{{Name: "." + oidSysName, Type: gosnmp.NoSuchInstance}}},
			oidLLDPLocSystemName: {Variables: []gosnmp.SnmpPDU{{Name: "." + oidLLDPLocSystemName, Type: gosnmp.OctetString, Value: []byte("distribution-01")}}},
		},
		columns: map[string][]gosnmp.SnmpPDU{},
	}
	result := switchObservation{IP: "192.168.40.4"}
	collectSNMP(f, "2c", snmpCollect{LLDP: true}, &result)
	if result.SystemName != "distribution-01" || result.Error != "" {
		t.Fatalf("local LLDP name should identify the polled switch: %+v", result)
	}
	if !reflect.DeepEqual(f.getCalls, []string{oidSysName, oidLLDPLocSystemName}) {
		t.Fatalf("unexpected identity queries: %v", f.getCalls)
	}
}

func TestSuccessfulSwitchPollWarnsWhenHostnameUnavailable(t *testing.T) {
	f := &fakeSNMPReader{
		getPackets: map[string]*gosnmp.SnmpPacket{
			oidSysName: {Variables: []gosnmp.SnmpPDU{{Name: "." + oidSysName, Type: gosnmp.NoSuchInstance}}},
			oidLLDPLocSystemName: {Variables: []gosnmp.SnmpPDU{{Name: "." + oidLLDPLocSystemName, Type: gosnmp.NoSuchInstance}}},
		},
		columns: map[string][]gosnmp.SnmpPDU{oidIfName: {pdu(oidIfName, "7", []byte("Gi1/0/7"))}},
	}
	result := switchObservation{IP: "192.168.40.5"}
	collectSNMP(f, "2c", snmpCollect{Interfaces: true, LLDP: true}, &result)
	if result.Error != "" || len(result.Interfaces) != 1 || result.SystemName != "" {
		t.Fatalf("expected a successful interface poll without a hostname: %+v", result)
	}
	if !reflect.DeepEqual(result.Warnings, []string{"No switch hostname was available from SNMP sysName or LLDP local system name"}) {
		t.Fatalf("missing or unexpected hostname warning: %v", result.Warnings)
	}
	f.getCalls = nil
	bounded := switchObservation{IP: "192.168.40.5", Warnings: make([]string, 16)}
	collectSNMP(f, "2c", snmpCollect{Interfaces: true, LLDP: true}, &bounded)
	if len(bounded.Warnings) != 16 { t.Fatalf("warning limit exceeded: %d", len(bounded.Warnings)) }
}

func TestFDBFallsBackToBridgeMIB(t *testing.T) {
	f := &fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{
		oidBridgePortIfIndex: {pdu(oidBridgePortIfIndex, "3", 19)},
		oidBridgeFDBPort: {pdu(oidBridgeFDBPort, "1.2.3.4.5.6", 3)},
	}}
	result := switchObservation{}
	fdb := collectFDB(f, "1", &result)
	if len(fdb) != 1 || fdb[0].IfIndex != 19 || fdb[0].MAC != (net.HardwareAddr{1, 2, 3, 4, 5, 6}).String() {
		t.Fatalf("bridge FDB fallback failed: %+v", fdb)
	}
	if f.walkCalls == 0 || f.bulkCalls != 0 { t.Fatal("SNMPv1 must use GETNEXT walks") }
}

func TestSNMPWalkIsBoundedAndEmptyResponseIsVisible(t *testing.T) {
	f := &fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{
		oidIfName: {
			pdu(oidIfName, "1", []byte("one")), pdu(oidIfName, "2", []byte("two")), pdu(oidIfName, "3", []byte("three")),
		},
	}}
	rows, truncated, err := walkColumn(f, oidIfName, 2, "2c")
	if err != nil || !truncated || len(rows) != 2 { t.Fatalf("walk not bounded: rows=%d truncated=%t err=%v", len(rows), truncated, err) }
	empty := switchObservation{IP: "192.168.40.2"}
	collectSNMP(&fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{}}, "2c", snmpCollect{LLDP: true}, &empty)
	if empty.Error == "" { t.Fatal("empty SNMP response should show a target error") }
}

func TestSwitchReportFitsUploadBudget(t *testing.T) {
	entries := make([]snmpFDBEntry, 4000)
	for index := range entries {
		entries[index] = snmpFDBEntry{MAC: "aa:bb:cc:dd:ee:ff", BridgePort: 28, IfIndex: 4096, VLAN: 200}
	}
	switches := make([]switchObservation, 20)
	for index := range switches {
		switches[index] = switchObservation{IP: "192.168.1.2", FDB: append([]snmpFDBEntry(nil), entries...)}
	}
	fitSwitchPayload(switches, 3*1024*1024)
	encoded, err := json.Marshal(switches)
	if err != nil { t.Fatal(err) }
	if len(encoded) > 3*1024*1024 { t.Fatalf("switch payload exceeded budget: %d bytes", len(encoded)) }
	warned := false
	for _, item := range switches { if len(item.Warnings) > 0 { warned = true } }
	if !warned { t.Fatal("truncated report did not include a warning") }
	before, err := json.Marshal(switches)
	if err != nil { t.Fatal(err) }
	ports := make([]int, 32)
	for index := range ports { ports[index] = index + 1 }
	services := make([]string, 20)
	for index := range services { services[index] = "detected-service" }
	hosts := make([]host, 3000)
	for index := range hosts {
		hosts[index] = host{IP: "10.0.0.1", Hostname: strings.Repeat("h", 200), Ports: ports, Services: services}
	}
	bounded, err := boundedObservation("2026-11-28T12:00:00Z", hosts, switches)
	if err != nil { t.Fatal(err) }
	encoded, err = json.Marshal(bounded)
	if err != nil { t.Fatal(err) }
	if len(encoded) > maxObservationRequestBytes { t.Fatalf("combined report exceeded budget: %d bytes", len(encoded)) }
	after, err := json.Marshal(switches)
	if err != nil { t.Fatal(err) }
	if !reflect.DeepEqual(before, after) { t.Fatal("request budgeting mutated original switch observations") }
}
