package main

import (
	"strconv"
	"strings"

	"github.com/gosnmp/gosnmp"
)

// System and ENTITY-MIB are standard sources for switch identity. The
// chassis row is used instead of a module or port row so a component serial
// number is not mistaken for the switch serial number.
const (
	oidSysObjectID           = "1.3.6.1.2.1.1.2.0"
	oidSysContact            = "1.3.6.1.2.1.1.4.0"
	oidSysLocation           = "1.3.6.1.2.1.1.6.0"
	oidEntPhysicalClass      = "1.3.6.1.2.1.47.1.1.1.1.5"
	oidEntPhysicalDescription = "1.3.6.1.2.1.47.1.1.1.1.2"
	oidEntPhysicalVendorType = "1.3.6.1.2.1.47.1.1.1.1.3"
	oidEntPhysicalName       = "1.3.6.1.2.1.47.1.1.1.1.7"
	oidEntPhysicalHardware   = "1.3.6.1.2.1.47.1.1.1.1.8"
	oidEntPhysicalFirmware   = "1.3.6.1.2.1.47.1.1.1.1.9"
	oidEntPhysicalSoftware   = "1.3.6.1.2.1.47.1.1.1.1.10"
	oidEntPhysicalSerial     = "1.3.6.1.2.1.47.1.1.1.1.11"
	oidEntPhysicalMfgName    = "1.3.6.1.2.1.47.1.1.1.1.12"
	oidEntPhysicalModelName  = "1.3.6.1.2.1.47.1.1.1.1.13"
	maxChassisRows           = 256
)

func collectSwitchIdentity(reader snmpReader, version string, result *switchObservation) {
	scalars := readSNMPIdentityValues(reader, version, []string{oidSysObjectID, oidSysLocation, oidSysContact})
	result.SysObjectID = normalizedSNMPObjectID(scalars[oidSysObjectID])
	result.SystemLocation = boundedIdentityText(scalars[oidSysLocation], 120)
	result.SystemContact = boundedIdentityText(scalars[oidSysContact], 120)

	rows, truncated, err := walkColumn(reader, oidEntPhysicalClass, maxChassisRows, version)
	if truncated && len(result.Warnings) < 16 {
		result.Warnings = append(result.Warnings, "Chassis inventory reached the row limit")
	}
	if err == nil {
		for _, row := range rows {
			if snmpInteger(row.Value) != 3 { // entPhysicalClass chassis(3)
				continue
			}
			index, ok := singleIndex(row.Name, oidEntPhysicalClass)
			if !ok || index <= 0 {
				continue
			}
			collectChassisIdentity(reader, version, index, result)
			break
		}
	}
	if result.Vendor == "" {
		result.Vendor = vendorFromObjectID(result.SysObjectID)
	}
}

func collectChassisIdentity(reader snmpReader, version string, index int, result *switchObservation) {
	columns := []string{
		oidEntPhysicalMfgName, oidEntPhysicalVendorType,
		oidEntPhysicalModelName, oidEntPhysicalSerial,
		oidEntPhysicalHardware, oidEntPhysicalFirmware, oidEntPhysicalSoftware,
		oidEntPhysicalDescription, oidEntPhysicalName,
	}
	requested := make([]string, len(columns))
	for i, column := range columns {
		requested[i] = column + "." + strconv.Itoa(index)
	}
	values := readSNMPIdentityValues(reader, version, requested)
	field := func(column string) string { return values[column+"."+strconv.Itoa(index)] }
	result.Vendor = boundedIdentityText(field(oidEntPhysicalMfgName), 120)
	if result.Vendor == "" {
		result.Vendor = vendorFromObjectID(normalizedSNMPObjectID(field(oidEntPhysicalVendorType)))
	}
	result.Model = boundedIdentityText(field(oidEntPhysicalModelName), 120)
	result.Serial = boundedIdentityText(field(oidEntPhysicalSerial), 120)
	result.HardwareRevision = boundedIdentityText(field(oidEntPhysicalHardware), 120)
	result.FirmwareRevision = boundedIdentityText(field(oidEntPhysicalFirmware), 120)
	result.SoftwareRevision = boundedIdentityText(field(oidEntPhysicalSoftware), 120)
	if result.Model == "" {
		result.Model = modelFromChassisDescription(field(oidEntPhysicalDescription), field(oidEntPhysicalName))
	}
}

func readSNMPIdentityValues(reader snmpReader, version string, requested []string) map[string]string {
	values := make(map[string]string)
	if version != "1" {
		packet, err := reader.Get(requested)
		if err != nil {
			return values
		}
		if packet == nil {
			return values
		}
		if packet.Error == gosnmp.NoError {
			for _, pdu := range packet.Variables {
				name := strings.TrimPrefix(pdu.Name, ".")
				if !containsSNMPOID(requested, name) || isMissingSNMPPDU(pdu) {
					continue
				}
				values[name] = snmpText(pdu.Value)
			}
			return values
		}
	}
	// SNMPv1 rejects an entire GET when any one optional scalar is absent.
	// Fall back to single-OID requests for v1 and v2c/v3 error packets.
	for _, oid := range requested {
		values[oid], _ = readSNMPText(reader, oid)
	}
	return values
}

func containsSNMPOID(requested []string, oid string) bool {
	for _, item := range requested {
		if item == oid {
			return true
		}
	}
	return false
}

func isMissingSNMPPDU(pdu gosnmp.SnmpPDU) bool {
	return pdu.Type == gosnmp.NoSuchObject || pdu.Type == gosnmp.NoSuchInstance || pdu.Type == gosnmp.EndOfMibView
}

func normalizedSNMPObjectID(value string) string {
	value = strings.TrimPrefix(strings.TrimSpace(value), ".")
	parts, ok := parseOIDParts(value)
	if !ok || len(parts) < 2 {
		return ""
	}
	return value
}

func vendorFromObjectID(oid string) string {
	const prefix = "1.3.6.1.4.1."
	if !strings.HasPrefix(oid, prefix) {
		return ""
	}
	parts, ok := parseOIDParts(strings.TrimPrefix(oid, prefix))
	if !ok || len(parts) == 0 {
		return ""
	}
	switch parts[0] {
	case 9:
		return "Cisco"
	case 11:
		return "HPE"
	case 171:
		return "D-Link"
	case 674:
		return "Dell"
	case 1916:
		return "Extreme Networks"
	case 2011:
		return "Huawei"
	case 2636:
		return "Juniper Networks"
	case 4526:
		return "NETGEAR"
	case 12356:
		return "Fortinet"
	case 14823, 47196:
		return "Aruba"
	case 14988:
		return "MikroTik"
	case 30065:
		return "Arista Networks"
	case 41112:
		return "Ubiquiti"
	case 11863:
		return "TP-Link"
	default:
		return ""
	}
}

func modelFromChassisDescription(description, name string) string {
	for _, candidate := range []string{description, name} {
		candidate = boundedIdentityText(candidate, 120)
		lower := strings.ToLower(candidate)
		if candidate == "" || lower == "chassis" || lower == "stack" ||
			lower == "switch" || lower == "physical chassis" ||
			strings.HasPrefix(lower, "chassis ") || strings.HasPrefix(lower, "module ") {
			continue
		}
		return candidate
	}
	return ""
}

func boundedIdentityText(value string, maxBytes int) string {
	value = strings.TrimSpace(value)
	if len(value) > maxBytes {
		value = strings.ToValidUTF8(value[:maxBytes], "")
	}
	return strings.TrimSpace(value)
}
