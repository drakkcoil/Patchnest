package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/gosnmp/gosnmp"
)

// SNMP targets and automatic credential profiles are supplied by the web app
// on each scan. The effective discovery scope is validated before polling;
// web-managed scopes may add private/local ranges but never public ranges.
type snmpSettings struct {
	Enabled           bool                   `json:"enabled"`
	Targets           []snmpTarget           `json:"targets"`
	AutoDiscover      bool                   `json:"autoDiscover"`
	DiscoveryProfiles []snmpDiscoveryProfile `json:"discoveryProfiles"`
}

// Discovery profiles carry reusable credentials, while the authorized host
// sweep and neighbors reported by configured switches supply the addresses.
// Candidates are constrained to the agent's current effective scan scope.
type snmpDiscoveryProfile struct {
	ID            string      `json:"id"`
	Name          string      `json:"name"`
	Port          int         `json:"port"`
	Version       string      `json:"version"`
	Community     string      `json:"community,omitempty"`
	Username      string      `json:"username,omitempty"`
	SecurityLevel string      `json:"securityLevel,omitempty"`
	AuthProtocol  string      `json:"authProtocol,omitempty"`
	AuthPassword  string      `json:"authPassword,omitempty"`
	PrivProtocol  string      `json:"privProtocol,omitempty"`
	PrivPassword  string      `json:"privPassword,omitempty"`
	ContextName   string      `json:"contextName,omitempty"`
	TimeoutMs     int         `json:"timeoutMs"`
	Retries       int         `json:"retries"`
	Collect       snmpCollect `json:"collect"`
}

func (profile snmpDiscoveryProfile) targetFor(host string) snmpTarget {
	return snmpTarget{
		Host: host, Port: profile.Port, Version: profile.Version,
		Community: profile.Community, Username: profile.Username,
		SecurityLevel: profile.SecurityLevel, AuthProtocol: profile.AuthProtocol,
		AuthPassword: profile.AuthPassword, PrivProtocol: profile.PrivProtocol,
		PrivPassword: profile.PrivPassword, ContextName: profile.ContextName,
		TimeoutMs: profile.TimeoutMs, Retries: profile.Retries, Collect: profile.Collect,
	}
}

type snmpTarget struct {
	ID             string      `json:"id"`
	Host           string      `json:"host"`
	Port           int         `json:"port"`
	Version        string      `json:"version"`
	Community      string      `json:"community,omitempty"`
	Username       string      `json:"username,omitempty"`
	SecurityLevel  string      `json:"securityLevel,omitempty"`
	AuthProtocol   string      `json:"authProtocol,omitempty"`
	AuthPassword   string      `json:"authPassword,omitempty"`
	PrivProtocol   string      `json:"privProtocol,omitempty"`
	PrivPassword   string      `json:"privPassword,omitempty"`
	ContextName    string      `json:"contextName,omitempty"`
	TimeoutMs      int         `json:"timeoutMs"`
	Retries        int         `json:"retries"`
	Collect        snmpCollect `json:"collect"`
}

type snmpCollect struct {
	System     bool `json:"system"`
	Interfaces bool `json:"interfaces"`
	LLDP       bool `json:"lldp"`
	CDP        bool `json:"cdp"`
	FDB        bool `json:"fdb"`
}

type switchObservation struct {
	IP                string          `json:"ip"`
	DiscoveryMode     string          `json:"discoveryMode,omitempty"`
	DeviceType        string          `json:"deviceType,omitempty"`
	SystemName        string          `json:"systemName,omitempty"`
	SystemDescription string          `json:"systemDescription,omitempty"`
	Vendor            string          `json:"vendor,omitempty"`
	Model             string          `json:"model,omitempty"`
	Serial            string          `json:"serial,omitempty"`
	SysObjectID       string          `json:"sysObjectId,omitempty"`
	SystemLocation    string          `json:"systemLocation,omitempty"`
	SystemContact     string          `json:"systemContact,omitempty"`
	HardwareRevision  string          `json:"hardwareRevision,omitempty"`
	FirmwareRevision  string          `json:"firmwareRevision,omitempty"`
	SoftwareRevision  string          `json:"softwareRevision,omitempty"`
	Interfaces        []snmpInterface `json:"interfaces,omitempty"`
	Neighbors         []snmpNeighbor  `json:"neighbors,omitempty"`
	FDB               []snmpFDBEntry  `json:"fdb,omitempty"`
	Error             string          `json:"error,omitempty"`
	Warnings          []string        `json:"warnings,omitempty"`
}

type snmpInterface struct {
	IfIndex     int    `json:"ifIndex"`
	Name        string `json:"name,omitempty"`
	Alias       string `json:"alias,omitempty"`
	Description string `json:"description,omitempty"`
	MAC         string `json:"mac,omitempty"`
	Type        int    `json:"type,omitempty"`
	MTU         int    `json:"mtu,omitempty"`
	AdminStatus string `json:"adminStatus,omitempty"`
	OperStatus  string `json:"operStatus,omitempty"`
	SpeedBps    int64  `json:"speedBps,omitempty"`
	// MauType is the IANA dot3MauType number (for example 30 for 1000BASE-T
	// full duplex or 26 for 1000BASE-SX). It reveals copper or fiber media.
	MauType     int    `json:"mauType,omitempty"`
}

type snmpNeighbor struct {
	Protocol         string `json:"protocol"`
	LocalIfIndex     int    `json:"localIfIndex,omitempty"`
	LocalPort        string `json:"localPort,omitempty"`
	RemoteChassisID  string `json:"remoteChassisId,omitempty"`
	RemoteSystemName string `json:"remoteSystemName,omitempty"`
	RemotePortID     string `json:"remotePortId,omitempty"`
	RemotePortDescription string `json:"remotePortDescription,omitempty"`
	RemoteSystemDescription string `json:"remoteSystemDescription,omitempty"`
	RemoteMgmtIP     string `json:"remoteMgmtIp,omitempty"`
	LocalMauType     int    `json:"localMauType,omitempty"`
	RemoteMauType    int    `json:"remoteMauType,omitempty"`
}

type snmpFDBEntry struct {
	MAC        string `json:"mac"`
	BridgePort int    `json:"bridgePort"`
	IfIndex    int    `json:"ifIndex,omitempty"`
	VLAN       int    `json:"vlan,omitempty"`
}

const (
	maxSNMPTargets     = 32
	maxSNMPPollTime    = 30 * time.Second
	maxSNMPConcurrency = 4
	maxAutoSNMPCandidates = 32
	maxAutoSNMPProfiles = 4
	maxAutoSNMPConcurrency = 4
	maxAutoSNMPPollTime = 30 * time.Second
	maxAutoSNMPPhaseTime = 120 * time.Second
)

func scanSwitches(ctx context.Context, local config, settings snmpSettings) []switchObservation {
	if !settings.Enabled || len(settings.Targets) == 0 {
		return nil
	}
	targets := settings.Targets
	if len(targets) > maxSNMPTargets {
		targets = targets[:maxSNMPTargets]
	}
	result := make([]switchObservation, len(targets))
	for index, target := range targets {
		result[index] = switchObservation{IP: target.Host, DiscoveryMode: "explicit", DeviceType: "switch", Error: "SNMP scan was interrupted"}
	}
	jobs := make(chan int)
	var workers sync.WaitGroup
	for i := 0; i < maxSNMPConcurrency && i < len(targets); i++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for index := range jobs {
				target := targets[index]
				result[index] = pollSNMPTarget(ctx, local, target)
			}
		}()
	}
send:
	for index := range targets {
		select {
		case <-ctx.Done():
			break send
		case jobs <- index:
		}
	}
	close(jobs)
	workers.Wait()
	if len(settings.Targets) > maxSNMPTargets && len(result) > 0 && len(result[0].Warnings) < 16 {
		result[0].Warnings = append(result[0].Warnings, "Only the first 32 configured SNMP targets were polled")
	}
	fitSwitchPayload(result, 3*1024*1024)
	return result
}

func fitSwitchPayload(switches []switchObservation, maxBytes int) {
	for {
		encoded, err := json.Marshal(switches)
		if err != nil || len(encoded) <= maxBytes { return }
		index, kind, count := -1, "", 0
		for i := range switches {
			for _, candidate := range []struct{ kind string; count int }{
				{"fdb", len(switches[i].FDB)},
				{"neighbors", len(switches[i].Neighbors)},
				{"interfaces", len(switches[i].Interfaces)},
			} {
				if candidate.count > count { index, kind, count = i, candidate.kind, candidate.count }
			}
		}
		if index < 0 || count == 0 { return }
		keep := count / 2
		switch kind {
		case "fdb": switches[index].FDB = switches[index].FDB[:keep]
		case "neighbors": switches[index].Neighbors = switches[index].Neighbors[:keep]
		case "interfaces": switches[index].Interfaces = switches[index].Interfaces[:keep]
		}
		warning := "Topology report was shortened to fit the API request limit"
		already := false
		for _, existing := range switches[index].Warnings { if existing == warning { already = true } }
		if !already && len(switches[index].Warnings) < 16 {
			switches[index].Warnings = append(switches[index].Warnings, warning)
		}
	}
}

func pollSNMPTarget(parent context.Context, local config, target snmpTarget) switchObservation {
	result := switchObservation{IP: target.Host, DiscoveryMode: "explicit", DeviceType: "switch"}
	if err := validateSNMPTarget(local, target); err != nil {
		result.Error = err.Error()
		return result
	}
	ctx, cancel := context.WithTimeout(parent, maxSNMPPollTime)
	defer cancel()
	client, err := newSNMPClient(ctx, target)
	if err != nil {
		result.Error = "SNMP target settings are invalid"
		return result
	}
	if err := client.ConnectIPv4(); err != nil {
		result.Error = "SNMP target did not respond"
		return result
	}
	defer client.Close()
	stopClose := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer stopClose()
	collectSNMP(client, target.Version, target.Collect, &result)
	return result
}

func validateSNMPTarget(local config, target snmpTarget) error {
	ip := net.ParseIP(target.Host).To4()
	if ip == nil || target.Host != ip.String() {
		return errors.New("SNMP target must be an IPv4 address")
	}
	if !snmpHostAllowed(local, ip) {
		return errors.New("SNMP target is outside this agent's configured networks")
	}
	if target.Port < 1 || target.Port > 65535 {
		return errors.New("SNMP UDP port must be between 1 and 65535")
	}
	if target.TimeoutMs < 100 || target.TimeoutMs > 5000 || target.Retries < 0 || target.Retries > 2 {
		return errors.New("SNMP timeout or retry setting is outside allowed limits")
	}
	if !target.Collect.System && !target.Collect.Interfaces && !target.Collect.LLDP && !target.Collect.CDP && !target.Collect.FDB {
		return errors.New("SNMP target has no selected collectors")
	}
	switch target.Version {
	case "1", "2c":
		if target.Community == "" {
			return errors.New("SNMP community is required for v1/v2c")
		}
	case "3":
		if target.Username == "" {
			return errors.New("SNMPv3 username is required")
		}
		switch target.SecurityLevel {
		case "noAuthNoPriv":
		case "authNoPriv", "authPriv":
			if target.AuthPassword == "" || snmpAuthProtocol(target.AuthProtocol) == 0 {
				return errors.New("SNMPv3 authentication settings are incomplete")
			}
			if target.SecurityLevel == "authPriv" && (target.PrivPassword == "" || snmpPrivProtocol(target.PrivProtocol) == 0) {
				return errors.New("SNMPv3 privacy settings are incomplete")
			}
		default:
			return errors.New("SNMPv3 security level is invalid")
		}
	default:
		return errors.New("SNMP version must be 1, 2c, or 3")
	}
	return nil
}

func snmpHostAllowed(local config, ip net.IP) bool {
	if ip == nil || ip.To4() == nil { return false }
	allowed := false
	address := binary.BigEndian.Uint32(ip.To4())
	for _, network := range local.Networks {
		entry := strings.TrimSpace(network)
		if strings.Contains(entry, "-") {
			parts := strings.Split(entry, "-")
			if len(parts) == 2 {
				start, startOK := parseIPv4Address(strings.TrimSpace(parts[0]))
				end, endOK := parseIPv4Address(strings.TrimSpace(parts[1]))
				if startOK && endOK && start <= address && address <= end {
					allowed = true
					break
				}
			}
			continue
		}
		if strings.Contains(entry, "/") {
			_, subnet, err := net.ParseCIDR(entry)
			if err == nil && subnet.Contains(ip) { allowed = true; break }
		} else if single, ok := parseIPv4Address(entry); ok && single == address {
			allowed = true
			break
		}
	}
	return allowed
}

func newSNMPClient(ctx context.Context, target snmpTarget) (*gosnmp.GoSNMP, error) {
	client := &gosnmp.GoSNMP{
		Target: target.Host,
		Port: uint16(target.Port),
		Transport: "udp",
		Timeout: time.Duration(target.TimeoutMs) * time.Millisecond,
		Retries: target.Retries,
		ExponentialTimeout: false,
		MaxRepetitions: 10,
		Context: ctx,
	}
	switch target.Version {
	case "1":
		client.Version = gosnmp.Version1
		client.Community = target.Community
	case "2c":
		client.Version = gosnmp.Version2c
		client.Community = target.Community
	case "3":
		client.Version = gosnmp.Version3
		client.SecurityModel = gosnmp.UserSecurityModel
		client.ContextName = target.ContextName
		parameters := &gosnmp.UsmSecurityParameters{UserName: target.Username}
		switch target.SecurityLevel {
		case "noAuthNoPriv":
			client.MsgFlags = gosnmp.NoAuthNoPriv
		case "authNoPriv", "authPriv":
			parameters.AuthenticationProtocol = snmpAuthProtocol(target.AuthProtocol)
			parameters.AuthenticationPassphrase = target.AuthPassword
			if target.SecurityLevel == "authNoPriv" {
				client.MsgFlags = gosnmp.AuthNoPriv
			} else {
				client.MsgFlags = gosnmp.AuthPriv
				parameters.PrivacyProtocol = snmpPrivProtocol(target.PrivProtocol)
				parameters.PrivacyPassphrase = target.PrivPassword
			}
		default:
			return nil, errors.New("invalid SNMPv3 security level")
		}
		client.SecurityParameters = parameters
	default:
		return nil, errors.New("invalid SNMP version")
	}
	return client, nil
}

func snmpAuthProtocol(value string) gosnmp.SnmpV3AuthProtocol {
	switch value {
	case "MD5": return gosnmp.MD5
	case "SHA": return gosnmp.SHA
	case "SHA224": return gosnmp.SHA224
	case "SHA256": return gosnmp.SHA256
	case "SHA384": return gosnmp.SHA384
	case "SHA512": return gosnmp.SHA512
	default: return 0
	}
}

func snmpPrivProtocol(value string) gosnmp.SnmpV3PrivProtocol {
	switch value {
	case "DES": return gosnmp.DES
	case "AES": return gosnmp.AES
	case "AES192": return gosnmp.AES192
	case "AES256": return gosnmp.AES256
	case "AES192C": return gosnmp.AES192C
	case "AES256C": return gosnmp.AES256C
	default: return 0
	}
}

type snmpReader interface {
	Get([]string) (*gosnmp.SnmpPacket, error)
	Walk(string, gosnmp.WalkFunc) error
	BulkWalk(string, gosnmp.WalkFunc) error
}

func collectSNMP(reader snmpReader, version string, flags snmpCollect, result *switchObservation) {
	// A switch's own sysName is its best available identity. Collect it even
	// when the optional System collector is off, so port/neighbor-only scans
	// can still name their switch in the device inventory.
	var nameErr error
	result.SystemName, nameErr = readSNMPText(reader, oidSysName)
	if flags.System {
		var descriptionErr error
		result.SystemDescription, descriptionErr = readSNMPText(reader, oidSysDescription)
		// Read chassis identity before the potentially long table walks. If
		// both system requests timed out, leave the remaining poll budget for
		// interface and neighbor discovery instead.
		if nameErr == nil || descriptionErr == nil {
			collectSwitchIdentity(reader, version, result)
		}
		if nameErr != nil || descriptionErr != nil {
			result.Warnings = append(result.Warnings, "System MIB query failed")
		}
	}
	if result.SystemName == "" && flags.LLDP {
		// Some devices publish their local LLDP identity even when sysName is
		// unset or inaccessible under the selected SNMP credentials.
		result.SystemName, _ = readSNMPText(reader, oidLLDPLocSystemName)
	}
	if flags.Interfaces {
		result.Interfaces = collectInterfaces(reader, version, result)
	}
	neighborInterfaces := result.Interfaces
	if !flags.Interfaces && (flags.LLDP || flags.CDP) {
		neighborInterfaces = collectInterfaceNames(reader, version, result)
	}
	if flags.LLDP {
		result.Neighbors = append(result.Neighbors, collectLLDP(reader, version, neighborInterfaces, result)...)
	}
	if flags.CDP {
		result.Neighbors = append(result.Neighbors, collectCDP(reader, version, neighborInterfaces, result)...)
	}
	if flags.FDB {
		result.FDB = collectFDB(reader, version, result)
	}
	if len(result.Warnings) > 16 {
		result.Warnings = result.Warnings[:16]
	}
	if result.SystemName == "" && result.SystemDescription == "" && result.SysObjectID == "" && result.Model == "" && len(result.Interfaces) == 0 && len(result.Neighbors) == 0 && len(result.FDB) == 0 {
		result.Error = "SNMP did not return usable data; check access and credentials"
	}
	if result.Error == "" && result.SystemName == "" && len(result.Warnings) < 16 {
		sources := "SNMP sysName"
		if flags.LLDP { sources += " or LLDP local system name" }
		result.Warnings = append(result.Warnings, "No switch hostname was available from " + sources)
	}
}

func readSNMPText(reader snmpReader, oid string) (string, error) {
	packet, err := reader.Get([]string{oid})
	if err != nil { return "", err }
	if packet == nil || packet.Error != gosnmp.NoError {
		return "", errors.New("SNMP scalar query failed")
	}
	for _, pdu := range packet.Variables {
		if strings.TrimPrefix(pdu.Name, ".") != oid { continue }
		if pdu.Type == gosnmp.NoSuchObject || pdu.Type == gosnmp.NoSuchInstance || pdu.Type == gosnmp.EndOfMibView {
			return "", nil
		}
		return snmpText(pdu.Value), nil
	}
	return "", nil
}

var errWalkLimit = errors.New("SNMP table row limit reached")

func walkColumn(reader snmpReader, oid string, limit int, version string) ([]gosnmp.SnmpPDU, bool, error) {
	rows := make([]gosnmp.SnmpPDU, 0)
	callback := func(pdu gosnmp.SnmpPDU) error {
		if !strings.HasPrefix(strings.TrimPrefix(pdu.Name, "."), oid+".") {
			return nil
		}
		if pdu.Type == gosnmp.NoSuchObject || pdu.Type == gosnmp.NoSuchInstance || pdu.Type == gosnmp.EndOfMibView {
			return nil
		}
		if len(rows) >= limit {
			return errWalkLimit
		}
		rows = append(rows, pdu)
		return nil
	}
	var err error
	if version == "1" {
		err = reader.Walk(oid, callback)
	} else {
		err = reader.BulkWalk(oid, callback)
	}
	if errors.Is(err, errWalkLimit) {
		return rows, true, nil
	}
	return rows, false, err
}

func appendWalkWarning(result *switchObservation, label string, truncated bool, err error) {
	if len(result.Warnings) >= 16 { return }
	if err != nil {
		result.Warnings = append(result.Warnings, fmt.Sprintf("%s table query failed", label))
	} else if truncated {
		result.Warnings = append(result.Warnings, fmt.Sprintf("%s table reached the row limit", label))
	}
}
