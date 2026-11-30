package main

import (
	"fmt"
	"math/big"
	"net"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/gosnmp/gosnmp"
)

// Numeric OIDs keep MIB installation optional on Windows and Linux. Sources:
// IF-MIB (RFC 2863), BRIDGE-MIB (RFC 4188), Q-BRIDGE-MIB (RFC 4363),
// MAU-MIB (RFC 4836), IEEE LLDP-MIB with its 802.3 extension, and Cisco's
// CISCO-CDP-MIB.
const (
	oidSysDescription = "1.3.6.1.2.1.1.1.0"
	oidSysName = "1.3.6.1.2.1.1.5.0"
	oidLLDPLocSystemName = "1.0.8802.1.1.2.1.3.3.0"
	oidIfDescription = "1.3.6.1.2.1.2.2.1.2"
	oidIfType = "1.3.6.1.2.1.2.2.1.3"
	oidIfMTU = "1.3.6.1.2.1.2.2.1.4"
	oidIfSpeed = "1.3.6.1.2.1.2.2.1.5"
	oidIfMAC = "1.3.6.1.2.1.2.2.1.6"
	oidIfAdminStatus = "1.3.6.1.2.1.2.2.1.7"
	oidIfOperStatus = "1.3.6.1.2.1.2.2.1.8"
	oidIfName = "1.3.6.1.2.1.31.1.1.1.1"
	oidIfHighSpeed = "1.3.6.1.2.1.31.1.1.1.15"
	oidIfAlias = "1.3.6.1.2.1.31.1.1.1.18"
	oidLLDPLocPortID = "1.0.8802.1.1.2.1.3.7.1.3"
	oidLLDPLocPortIDSubtype = "1.0.8802.1.1.2.1.3.7.1.2"
	oidLLDPLocPortDescription = "1.0.8802.1.1.2.1.3.7.1.4"
	oidLLDPRemChassisIDSubtype = "1.0.8802.1.1.2.1.4.1.1.4"
	oidLLDPRemChassisID = "1.0.8802.1.1.2.1.4.1.1.5"
	oidLLDPRemPortIDSubtype = "1.0.8802.1.1.2.1.4.1.1.6"
	oidLLDPRemPortID = "1.0.8802.1.1.2.1.4.1.1.7"
	oidLLDPRemPortDescription = "1.0.8802.1.1.2.1.4.1.1.8"
	oidLLDPRemSystemName = "1.0.8802.1.1.2.1.4.1.1.9"
	oidLLDPRemSystemDescription = "1.0.8802.1.1.2.1.4.1.1.10"
	oidLLDPRemManagement = "1.0.8802.1.1.2.1.4.2.1.3"
	oidLLDPXdot3LocOperMauType = "1.0.8802.1.1.2.1.5.4623.1.2.1.1.4"
	oidLLDPXdot3RemOperMauType = "1.0.8802.1.1.2.1.5.4623.1.3.1.1.4"
	oidIfMauType = "1.3.6.1.2.1.26.2.1.1.3"
	oidDot3MauTypeBase = "1.3.6.1.2.1.26.4"
	oidCDPAddressType = "1.3.6.1.4.1.9.9.23.1.2.1.1.3"
	oidCDPAddress = "1.3.6.1.4.1.9.9.23.1.2.1.1.4"
	oidCDPDeviceID = "1.3.6.1.4.1.9.9.23.1.2.1.1.6"
	oidCDPDevicePort = "1.3.6.1.4.1.9.9.23.1.2.1.1.7"
	oidCDPPlatform = "1.3.6.1.4.1.9.9.23.1.2.1.1.8"
	oidCDPPrimaryMgmtType = "1.3.6.1.4.1.9.9.23.1.2.1.1.19"
	oidCDPPrimaryMgmtAddress = "1.3.6.1.4.1.9.9.23.1.2.1.1.20"
	oidBridgePortIfIndex = "1.3.6.1.2.1.17.1.4.1.2"
	oidBridgeFDBPort = "1.3.6.1.2.1.17.4.3.1.2"
	oidQBridgeFDBPort = "1.3.6.1.2.1.17.7.1.2.2.1.2"
	oidQBridgeVlanFDBID = "1.3.6.1.2.1.17.7.1.4.2.1.3"
)

const (
	maxInterfaceRows = 1024
	maxNeighborRows = 1024
	maxFDBRows = 4096
)

func readSNMPColumn(reader snmpReader, version, oid, label string, limit int, result *switchObservation) []gosnmp.SnmpPDU {
	rows, truncated, err := walkColumn(reader, oid, limit, version)
	appendWalkWarning(result, label, truncated, err)
	return rows
}

func collectInterfaces(reader snmpReader, version string, result *switchObservation) []snmpInterface {
	byIndex := make(map[int]*snmpInterface)
	columns := []struct{ oid, label string }{
		{oidIfName, "Interface names"}, {oidIfDescription, "Interface descriptions"},
		{oidIfType, "Interface types"}, {oidIfMTU, "Interface MTUs"},
		{oidIfAlias, "Interface aliases"}, {oidIfMAC, "Interface MACs"},
		{oidIfAdminStatus, "Interface admin status"}, {oidIfOperStatus, "Interface link status"},
		{oidIfSpeed, "Interface speeds"}, {oidIfHighSpeed, "High interface speeds"},
	}
	for _, column := range columns {
		for _, pdu := range readSNMPColumn(reader, version, column.oid, column.label, maxInterfaceRows, result) {
			index, ok := singleIndex(pdu.Name, column.oid)
			if !ok || index <= 0 { continue }
			item := byIndex[index]
			if item == nil {
				item = &snmpInterface{IfIndex: index}
				byIndex[index] = item
			}
			switch column.oid {
			case oidIfName: item.Name = snmpText(pdu.Value)
			case oidIfDescription: item.Description = snmpText(pdu.Value)
			case oidIfType:
				if value := snmpInteger(pdu.Value); value > 0 && value <= 2_147_483_647 { item.Type = int(value) }
			case oidIfMTU:
				if value := snmpInteger(pdu.Value); value > 0 && value <= 2_147_483_647 { item.MTU = int(value) }
			case oidIfAlias: item.Alias = snmpText(pdu.Value)
			case oidIfMAC: item.MAC = snmpMAC(pdu.Value)
			case oidIfAdminStatus: item.AdminStatus = snmpInterfaceStatus(snmpInteger(pdu.Value))
			case oidIfOperStatus: item.OperStatus = snmpInterfaceStatus(snmpInteger(pdu.Value))
			case oidIfSpeed:
				if speed := snmpInteger(pdu.Value); speed > 0 { item.SpeedBps = speed }
			case oidIfHighSpeed:
				if speed := snmpInteger(pdu.Value); speed > 0 { item.SpeedBps = speed * 1_000_000 }
			}
		}
	}
	// A port can list several MAUs; the lowest MAU index is its primary one.
	mauIndex := make(map[int]int)
	for _, pdu := range readSNMPColumn(reader, version, oidIfMauType, "Interface media types", maxInterfaceRows, result) {
		parts, ok := parseOIDParts(oidIndex(pdu.Name, oidIfMauType))
		if !ok || len(parts) != 2 { continue }
		item, mau := byIndex[parts[0]], mauTypeFromOID(pdu.Value)
		if item == nil || mau == 0 { continue }
		if previous, seen := mauIndex[parts[0]]; seen && previous < parts[1] { continue }
		item.MauType, mauIndex[parts[0]] = mau, parts[1]
	}
	indices := make([]int, 0, len(byIndex))
	for index := range byIndex { indices = append(indices, index) }
	sort.Ints(indices)
	interfaces := make([]snmpInterface, 0, len(indices))
	for _, index := range indices { interfaces = append(interfaces, *byIndex[index]) }
	return interfaces
}

// Neighbor collection needs a small local interface directory to resolve the
// LLDP local-port number to ifIndex. The two numbers are independent in the
// LLDP MIB, so never treat the local-port number as an ifIndex by itself.
func collectInterfaceNames(reader snmpReader, version string, result *switchObservation) []snmpInterface {
	byIndex := make(map[int]*snmpInterface)
	for _, column := range []struct{ oid, label string }{
		{oidIfName, "Interface names"}, {oidIfDescription, "Interface descriptions"},
		{oidIfAlias, "Interface aliases"}, {oidIfMAC, "Interface MACs"},
	} {
		for _, pdu := range readSNMPColumn(reader, version, column.oid, column.label, maxInterfaceRows, result) {
			index, ok := singleIndex(pdu.Name, column.oid)
			if !ok || index <= 0 { continue }
			item := byIndex[index]
			if item == nil { item = &snmpInterface{IfIndex: index}; byIndex[index] = item }
			switch column.oid {
			case oidIfName: item.Name = snmpText(pdu.Value)
			case oidIfDescription: item.Description = snmpText(pdu.Value)
			case oidIfAlias: item.Alias = snmpText(pdu.Value)
			case oidIfMAC: item.MAC = snmpMAC(pdu.Value)
			}
		}
	}
	indices := make([]int, 0, len(byIndex))
	for index := range byIndex { indices = append(indices, index) }
	sort.Ints(indices)
	interfaces := make([]snmpInterface, 0, len(indices))
	for _, index := range indices { interfaces = append(interfaces, *byIndex[index]) }
	return interfaces
}

func collectLLDP(reader snmpReader, version string, interfaces []snmpInterface, result *switchObservation) []snmpNeighbor {
	type localPort struct { id, description string; subtype int64; mau int }
	localPorts := make(map[int]*localPort)
	for _, column := range []struct{ oid, label string }{
		{oidLLDPLocPortIDSubtype, "LLDP local port ID types"},
		{oidLLDPLocPortID, "LLDP local port IDs"},
		{oidLLDPLocPortDescription, "LLDP local port descriptions"},
		{oidLLDPXdot3LocOperMauType, "LLDP local port media"},
	} {
		for _, pdu := range readSNMPColumn(reader, version, column.oid, column.label, maxNeighborRows, result) {
			index, ok := singleIndex(pdu.Name, column.oid)
			if !ok || index <= 0 { continue }
			item := localPorts[index]
			if item == nil { item = &localPort{}; localPorts[index] = item }
			switch column.oid {
			case oidLLDPLocPortIDSubtype: item.subtype = snmpInteger(pdu.Value)
			case oidLLDPLocPortID: item.id = snmpPortIDWithSubtype(pdu.Value, item.subtype, false)
			case oidLLDPLocPortDescription: item.description = snmpText(pdu.Value)
			case oidLLDPXdot3LocOperMauType: item.mau = mauTypeNumber(snmpInteger(pdu.Value))
			}
		}
	}
	chassisTypes := make(map[string]int64)
	portTypes := make(map[string]int64)
	for _, column := range []struct{ oid, label string }{
		{oidLLDPRemChassisIDSubtype, "LLDP chassis ID types"},
		{oidLLDPRemPortIDSubtype, "LLDP remote port ID types"},
	} {
		for _, pdu := range readSNMPColumn(reader, version, column.oid, column.label, maxNeighborRows, result) {
			index := oidIndex(pdu.Name, column.oid)
			parts, ok := parseOIDParts(index)
			if !ok || len(parts) != 3 { continue }
			if column.oid == oidLLDPRemChassisIDSubtype { chassisTypes[index] = snmpInteger(pdu.Value) } else { portTypes[index] = snmpInteger(pdu.Value) }
		}
	}
	byRow := make(map[string]*snmpNeighbor)
	for _, column := range []struct{ oid, label string }{
		{oidLLDPRemChassisID, "LLDP chassis IDs"}, {oidLLDPRemPortID, "LLDP remote ports"},
		{oidLLDPRemPortDescription, "LLDP remote port descriptions"},
		{oidLLDPRemSystemName, "LLDP system names"},
		{oidLLDPRemSystemDescription, "LLDP system descriptions"},
		{oidLLDPXdot3RemOperMauType, "LLDP remote port media"},
	} {
		for _, pdu := range readSNMPColumn(reader, version, column.oid, column.label, maxNeighborRows, result) {
			index := oidIndex(pdu.Name, column.oid)
			parts, ok := parseOIDParts(index)
			if !ok || len(parts) != 3 { continue }
			item := byRow[index]
			if item == nil {
				item = &snmpNeighbor{Protocol: "lldp"}
				if local := localPorts[parts[1]]; local != nil {
					item.LocalMauType = local.mau
					item.LocalPort = local.id
					if item.LocalPort == "" { item.LocalPort = local.description }
					item.LocalIfIndex = matchLocalPort(local.id, interfaces)
					if item.LocalIfIndex == 0 { item.LocalIfIndex = matchLocalPort(local.description, interfaces) }
					if item.LocalIfIndex != 0 {
						if canonical := interfaceName(item.LocalIfIndex, interfaces); canonical != "" { item.LocalPort = canonical }
					}
				}
				byRow[index] = item
			}
			switch column.oid {
			case oidLLDPRemChassisID: item.RemoteChassisID = snmpPortIDWithSubtype(pdu.Value, chassisTypes[index], true)
			case oidLLDPRemPortID: item.RemotePortID = snmpPortIDWithSubtype(pdu.Value, portTypes[index], false)
			case oidLLDPRemPortDescription: item.RemotePortDescription = snmpText(pdu.Value)
			case oidLLDPRemSystemName: item.RemoteSystemName = snmpText(pdu.Value)
			case oidLLDPRemSystemDescription: item.RemoteSystemDescription = snmpText(pdu.Value)
			case oidLLDPXdot3RemOperMauType: item.RemoteMauType = mauTypeNumber(snmpInteger(pdu.Value))
			}
		}
	}
	// The remote management address is encoded in the row index. Only IPv4
	// address family 1 is used; malformed or non-IPv4 values are ignored.
	for _, pdu := range readSNMPColumn(reader, version, oidLLDPRemManagement, "LLDP management addresses", maxNeighborRows, result) {
		parts, ok := parseOIDParts(oidIndex(pdu.Name, oidLLDPRemManagement))
		if !ok || len(parts) != 9 || parts[3] != 1 || parts[4] != 4 { continue }
		validIP := true
		for _, octet := range parts[5:] { if octet > 255 { validIP = false } }
		if !validIP { continue }
		ip := net.IPv4(byte(parts[5]), byte(parts[6]), byte(parts[7]), byte(parts[8])).String()
		key := fmt.Sprintf("%d.%d.%d", parts[0], parts[1], parts[2])
		if item := byRow[key]; item != nil && (item.RemoteMgmtIP == "" || ip < item.RemoteMgmtIP) { item.RemoteMgmtIP = ip }
	}
	return sortedNeighbors(byRow)
}

func collectCDP(reader snmpReader, version string, interfaces []snmpInterface, result *switchObservation) []snmpNeighbor {
	byRow := make(map[string]*snmpNeighbor)
	addressTypes := make(map[string]int64)
	addresses := make(map[string]string)
	primaryTypes := make(map[string]int64)
	primaryAddresses := make(map[string]string)
	for _, column := range []struct{ oid, label string }{
		{oidCDPDeviceID, "CDP device IDs"}, {oidCDPDevicePort, "CDP device ports"},
		{oidCDPPlatform, "CDP platform"},
		{oidCDPAddressType, "CDP address types"}, {oidCDPAddress, "CDP addresses"},
		{oidCDPPrimaryMgmtType, "CDP management address types"},
		{oidCDPPrimaryMgmtAddress, "CDP management addresses"},
	} {
		for _, pdu := range readSNMPColumn(reader, version, column.oid, column.label, maxNeighborRows, result) {
			index := oidIndex(pdu.Name, column.oid)
			parts, ok := parseOIDParts(index)
			if !ok || len(parts) != 2 { continue }
			item := byRow[index]
			if item == nil {
				item = &snmpNeighbor{Protocol: "cdp", LocalIfIndex: parts[0]}
				item.LocalPort = interfaceName(parts[0], interfaces)
				byRow[index] = item
			}
			switch column.oid {
			case oidCDPDeviceID: item.RemoteSystemName = snmpText(pdu.Value)
			case oidCDPDevicePort: item.RemotePortID = snmpPortID(pdu.Value)
			case oidCDPPlatform: item.RemoteSystemDescription = snmpText(pdu.Value)
			case oidCDPAddressType: addressTypes[index] = snmpInteger(pdu.Value)
			case oidCDPAddress: addresses[index] = snmpIPv4(pdu.Value)
			case oidCDPPrimaryMgmtType: primaryTypes[index] = snmpInteger(pdu.Value)
			case oidCDPPrimaryMgmtAddress: primaryAddresses[index] = snmpIPv4(pdu.Value)
			}
		}
	}
	for index, item := range byRow {
		if primaryTypes[index] == 1 && primaryAddresses[index] != "" && primaryAddresses[index] != "0.0.0.0" {
			item.RemoteMgmtIP = primaryAddresses[index]
		} else if addressTypes[index] == 1 && addresses[index] != "" && addresses[index] != "0.0.0.0" {
			item.RemoteMgmtIP = addresses[index]
		}
	}
	return sortedNeighbors(byRow)
}

func collectFDB(reader snmpReader, version string, result *switchObservation) []snmpFDBEntry {
	bridgeToIf := make(map[int]int)
	for _, pdu := range readSNMPColumn(reader, version, oidBridgePortIfIndex, "Bridge port mapping", maxInterfaceRows, result) {
		bridgePort, ok := singleIndex(pdu.Name, oidBridgePortIfIndex)
		if ok && bridgePort > 0 && snmpInteger(pdu.Value) > 0 {
			bridgeToIf[bridgePort] = int(snmpInteger(pdu.Value))
		}
	}
	fdbToVLAN := make(map[int]int)
	for _, pdu := range readSNMPColumn(reader, version, oidQBridgeVlanFDBID, "VLAN forwarding database mapping", maxFDBRows, result) {
		parts, ok := parseOIDParts(oidIndex(pdu.Name, oidQBridgeVlanFDBID))
		if !ok || len(parts) != 2 { continue } // time mark, VLAN ID
		fdbID := int(snmpInteger(pdu.Value))
		if fdbID > 0 && parts[1] > 0 && parts[1] <= 4094 {
			// A shared FDB can cover several VLANs; leave VLAN unset then.
			if existing := fdbToVLAN[fdbID]; existing != 0 && existing != parts[1] {
				fdbToVLAN[fdbID] = -1
			} else if existing == 0 {
				fdbToVLAN[fdbID] = parts[1]
			}
		}
	}
	entries := make([]snmpFDBEntry, 0)
	for _, pdu := range readSNMPColumn(reader, version, oidQBridgeFDBPort, "VLAN forwarding table", maxFDBRows, result) {
		parts, ok := parseOIDParts(oidIndex(pdu.Name, oidQBridgeFDBPort))
		if !ok || len(parts) != 7 { continue } // FDB ID, six MAC octets
		port := int(snmpInteger(pdu.Value))
		if port <= 0 { continue }
		mac := macFromOID(parts[1:])
		if mac == "" { continue }
		entry := snmpFDBEntry{MAC: mac, BridgePort: port, IfIndex: bridgeToIf[port]}
		if vlan := fdbToVLAN[parts[0]]; vlan > 0 { entry.VLAN = vlan }
		entries = append(entries, entry)
	}
	if len(entries) == 0 {
		for _, pdu := range readSNMPColumn(reader, version, oidBridgeFDBPort, "Bridge forwarding table", maxFDBRows, result) {
			parts, ok := parseOIDParts(oidIndex(pdu.Name, oidBridgeFDBPort))
			if !ok || len(parts) != 6 { continue }
			port := int(snmpInteger(pdu.Value))
			if port <= 0 { continue }
			mac := macFromOID(parts)
			if mac != "" { entries = append(entries, snmpFDBEntry{MAC: mac, BridgePort: port, IfIndex: bridgeToIf[port]}) }
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].VLAN != entries[j].VLAN { return entries[i].VLAN < entries[j].VLAN }
		return entries[i].MAC < entries[j].MAC
	})
	return entries
}

func sortedNeighbors(byRow map[string]*snmpNeighbor) []snmpNeighbor {
	keys := make([]string, 0, len(byRow))
	for key := range byRow { keys = append(keys, key) }
	sort.Strings(keys)
	neighbors := make([]snmpNeighbor, 0, len(keys))
	for _, key := range keys { neighbors = append(neighbors, *byRow[key]) }
	return neighbors
}

func interfaceName(index int, interfaces []snmpInterface) string {
	for _, item := range interfaces {
		if item.IfIndex == index {
			if item.Name != "" { return item.Name }
			return item.Description
		}
	}
	return ""
}

func matchLocalPort(port string, interfaces []snmpInterface) int {
	if port == "" { return 0 }
	portName := normalizeInterfaceName(port)
	portMAC := snmpMAC(port)
	index := 0
	for _, item := range interfaces {
		matches := false
		for _, candidate := range []string{item.Name, item.Description, item.Alias} {
			if candidate != "" && (strings.EqualFold(port, candidate) || portName == normalizeInterfaceName(candidate)) {
				matches = true
			}
		}
		if portMAC != "" && strings.EqualFold(portMAC, item.MAC) { matches = true }
		if matches {
			if index != 0 && index != item.IfIndex { return 0 } // ambiguous
			index = item.IfIndex
		}
	}
	return index
}

func normalizeInterfaceName(value string) string {
	value = strings.ToLower(strings.ReplaceAll(strings.TrimSpace(value), " ", ""))
	for _, prefix := range []struct{ full, short string }{
		{"hundredgigabitethernet", "hu"},
		{"fortygigabitethernet", "fo"},
		{"tengigabitethernet", "te"},
		{"gigabitethernet", "gi"},
		{"fastethernet", "fa"},
		{"ethernet", "eth"},
	} {
		if strings.HasPrefix(value, prefix.full) { return prefix.short + strings.TrimPrefix(value, prefix.full) }
	}
	return value
}

func singleIndex(name, base string) (int, bool) {
	parts, ok := parseOIDParts(oidIndex(name, base))
	return firstIndex(parts, ok)
}

func firstIndex(parts []int, ok bool) (int, bool) {
	return firstIndexLength(parts, ok, 1)
}

func firstIndexLength(parts []int, ok bool, length int) (int, bool) {
	if !ok || len(parts) != length { return 0, false }
	return parts[0], true
}

func oidIndex(name, base string) string {
	name = strings.TrimPrefix(name, ".")
	if !strings.HasPrefix(name, base+".") { return "" }
	return strings.TrimPrefix(name, base+".")
}

func parseOIDParts(index string) ([]int, bool) {
	if index == "" { return nil, false }
	fields := strings.Split(index, ".")
	parts := make([]int, 0, len(fields))
	for _, field := range fields {
		value, err := strconv.Atoi(field)
		if err != nil || value < 0 { return nil, false }
		parts = append(parts, value)
	}
	return parts, true
}

func snmpInteger(value any) int64 {
	switch v := value.(type) {
	case int: return int64(v)
	case int32: return int64(v)
	case int64: return v
	case uint: return int64(v)
	case uint32: return int64(v)
	case uint64:
		if v <= 1<<63-1 { return int64(v) }
	case *big.Int:
		if v.IsInt64() { return v.Int64() }
	}
	return 0
}

func snmpText(value any) string {
	var raw string
	switch v := value.(type) {
	case []byte: raw = string(v)
	case string: raw = v
	default: return ""
	}
	raw = strings.ToValidUTF8(raw, "")
	raw = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == '\t' { return ' ' }
		if unicode.IsControl(r) { return -1 }
		return r
	}, raw)
	raw = strings.TrimSpace(raw)
	if len(raw) > 255 { raw = strings.ToValidUTF8(raw[:255], "") }
	return raw
}

func snmpPortID(value any) string {
	if bytes, ok := value.([]byte); ok && len(bytes) == 6 {
		// A six-octet port/chassis identifier is often a MAC address.
		if allPrintable(bytes) { return snmpText(bytes) }
		return net.HardwareAddr(bytes).String()
	}
	return snmpText(value)
}

func snmpPortIDWithSubtype(value any, subtype int64, chassis bool) string {
	// LLDP marks a six-octet MAC explicitly. Without the subtype, a MAC made
	// entirely of printable ASCII octets can be mistaken for a text port ID.
	if (chassis && subtype == 4) || (!chassis && subtype == 3) {
		if mac := snmpMAC(value); mac != "" { return mac }
	}
	return snmpPortID(value)
}

func allPrintable(value []byte) bool {
	for _, b := range value { if b < 32 || b > 126 { return false } }
	return true
}

func snmpMAC(value any) string {
	if bytes, ok := value.([]byte); ok && len(bytes) == 6 {
		return net.HardwareAddr(bytes).String()
	}
	if text := snmpText(value); text != "" {
		if mac, err := net.ParseMAC(text); err == nil && len(mac) == 6 { return mac.String() }
	}
	return ""
}

func snmpIPv4(value any) string {
	if bytes, ok := value.([]byte); ok && len(bytes) == 4 {
		return net.IP(bytes).String()
	}
	if text := snmpText(value); text != "" {
		if ip := net.ParseIP(text).To4(); ip != nil { return ip.String() }
	}
	return ""
}

func macFromOID(parts []int) string {
	if len(parts) != 6 { return "" }
	bytes := make([]byte, 6)
	for i, value := range parts {
		if value < 0 || value > 255 { return "" }
		bytes[i] = byte(value)
	}
	return net.HardwareAddr(bytes).String()
}

// mauTypeNumber keeps a plausible IANA dot3MauType number; 0 means unknown.
func mauTypeNumber(value int64) int {
	if value <= 0 || value > 10_000 { return 0 }
	return int(value)
}

// mauTypeFromOID reads MAU-MIB's ifMauType, an OID under dot3MauType.
func mauTypeFromOID(value any) int {
	text, ok := value.(string)
	if !ok { return 0 }
	parts, ok := parseOIDParts(oidIndex(text, oidDot3MauTypeBase))
	if !ok || len(parts) != 1 { return 0 }
	return mauTypeNumber(int64(parts[0]))
}

func snmpInterfaceStatus(value int64) string {
	switch value {
	case 1: return "up"
	case 2: return "down"
	case 3: return "testing"
	case 4: return "unknown"
	case 5: return "dormant"
	case 6: return "notPresent"
	case 7: return "lowerLayerDown"
	default: return ""
	}
}
