package main

import (
	"reflect"
	"testing"

	"github.com/gosnmp/gosnmp"
)

func identityPacket(oid string, value any) *gosnmp.SnmpPacket {
	return &gosnmp.SnmpPacket{Variables: []gosnmp.SnmpPDU{{
		Name: "." + oid, Type: gosnmp.OctetString, Value: value,
	}}}
}

func TestCollectSwitchIdentityUsesChassisEntity(t *testing.T) {
	const chassis = "1001"
	f := &fakeSNMPReader{
		getPackets: map[string]*gosnmp.SnmpPacket{
			oidSysName: identityPacket(oidSysName, []byte("core-switch")),
			oidSysDescription: identityPacket(oidSysDescription, []byte("Network operating system")),
			oidSysObjectID: identityPacket(oidSysObjectID, ".1.3.6.1.4.1.9.1.1234"),
			oidSysLocation: identityPacket(oidSysLocation, []byte("Toronto rack 3")),
			oidSysContact: identityPacket(oidSysContact, []byte("netops@example.com")),
			oidEntPhysicalMfgName + "." + chassis: identityPacket(oidEntPhysicalMfgName+"."+chassis, []byte("Example Networks")),
			oidEntPhysicalModelName + "." + chassis: identityPacket(oidEntPhysicalModelName+"."+chassis, []byte("EX-9600")),
			oidEntPhysicalSerial + "." + chassis: identityPacket(oidEntPhysicalSerial+"."+chassis, []byte("SN-12345")),
			oidEntPhysicalHardware + "." + chassis: identityPacket(oidEntPhysicalHardware+"."+chassis, []byte("B2")),
			oidEntPhysicalFirmware + "." + chassis: identityPacket(oidEntPhysicalFirmware+"."+chassis, []byte("2.0")),
			oidEntPhysicalSoftware + "." + chassis: identityPacket(oidEntPhysicalSoftware+"."+chassis, []byte("17.9")),
		},
		columns: map[string][]gosnmp.SnmpPDU{
			oidEntPhysicalClass: {
			pdu(oidEntPhysicalClass, "10", 9), // module is not the switch
			pdu(oidEntPhysicalClass, chassis, 3),
		},
		},
	}
	result := switchObservation{IP: "10.1.2.2"}
	collectSNMP(f, "2c", snmpCollect{System: true}, &result)
	if result.Error != "" || result.SystemName != "core-switch" ||
		result.SysObjectID != "1.3.6.1.4.1.9.1.1234" ||
		result.SystemLocation != "Toronto rack 3" || result.SystemContact != "netops@example.com" ||
		result.Vendor != "Example Networks" || result.Model != "EX-9600" || result.Serial != "SN-12345" ||
		result.HardwareRevision != "B2" || result.FirmwareRevision != "2.0" || result.SoftwareRevision != "17.9" {
		t.Fatalf("unexpected switch identity: %+v", result)
	}
}

func TestSwitchIdentityPrecedesPortAndNeighborTableWalks(t *testing.T) {
	f := &fakeSNMPReader{
		getPackets: map[string]*gosnmp.SnmpPacket{
			oidSysName: identityPacket(oidSysName, []byte("core-switch")),
			oidSysDescription: identityPacket(oidSysDescription, []byte("managed switch")),
			oidSysObjectID: identityPacket(oidSysObjectID, "1.3.6.1.4.1.9.1.1"),
			oidEntPhysicalMfgName + ".1": identityPacket(oidEntPhysicalMfgName+".1", []byte("Cisco")),
			oidEntPhysicalModelName + ".1": identityPacket(oidEntPhysicalModelName+".1", []byte("C9300-48P")),
			oidEntPhysicalSerial + ".1": identityPacket(oidEntPhysicalSerial+".1", []byte("SERIAL1")),
		},
		columns: map[string][]gosnmp.SnmpPDU{
			oidEntPhysicalClass: {pdu(oidEntPhysicalClass, "1", 3)},
			oidIfName: {pdu(oidIfName, "7", []byte("Gi1/0/1"))},
		},
	}
	result := switchObservation{IP: "10.1.2.2"}
	collectSNMP(f, "2c", snmpCollect{System: true, Interfaces: true, LLDP: true, CDP: true, FDB: true}, &result)
	if result.Model != "C9300-48P" || result.Serial != "SERIAL1" || len(result.Interfaces) != 1 {
		t.Fatalf("identity and ports were not collected together: %+v", result)
	}
	find := func(target string) int {
		for index, call := range f.trace {
			if call == target { return index }
		}
		return -1
	}
	identityWalk := find("walk:" + oidEntPhysicalClass)
	portWalk := find("walk:" + oidIfName)
	if identityWalk < 0 || portWalk < 0 || identityWalk >= portWalk {
		t.Fatalf("chassis identity should be read before port tables: %v", f.trace)
	}
}

func TestSwitchIdentityFallsBackToEnterpriseVendor(t *testing.T) {
	f := &fakeSNMPReader{
		getPackets: map[string]*gosnmp.SnmpPacket{
			oidSysName: identityPacket(oidSysName, []byte("edge-01")),
			oidSysObjectID: identityPacket(oidSysObjectID, "1.3.6.1.4.1.2636.1.1.1"),
		},
		columns: map[string][]gosnmp.SnmpPDU{},
	}
	result := switchObservation{IP: "10.1.2.3"}
	collectSNMP(f, "2c", snmpCollect{System: true}, &result)
	if result.Error != "" || result.Vendor != "Juniper Networks" || result.Model != "" || result.Serial != "" {
		t.Fatalf("missing ENTITY-MIB should not invent a model or serial: %+v", result)
	}
	if len(result.Warnings) != 1 || result.Warnings[0] != "System MIB query failed" {
		t.Fatalf("unexpected optional identity warnings: %v", result.Warnings)
	}
}

func TestSwitchIdentityUsesChassisVendorTypeWhenManufacturerMissing(t *testing.T) {
	f := &fakeSNMPReader{
		getPackets: map[string]*gosnmp.SnmpPacket{
			oidSysName: identityPacket(oidSysName, []byte("access-01")),
			oidSysDescription: identityPacket(oidSysDescription, []byte("managed switch")),
			oidEntPhysicalVendorType + ".1": identityPacket(oidEntPhysicalVendorType+".1", "1.3.6.1.4.1.30065.1"),
			oidEntPhysicalModelName + ".1": identityPacket(oidEntPhysicalModelName+".1", []byte("DCS-7050")),
		},
		columns: map[string][]gosnmp.SnmpPDU{
			oidEntPhysicalClass: {pdu(oidEntPhysicalClass, "1", 3)},
		},
	}
	result := switchObservation{IP: "10.1.2.4"}
	collectSNMP(f, "2c", snmpCollect{System: true}, &result)
	if result.Vendor != "Arista Networks" || result.Model != "DCS-7050" {
		t.Fatalf("chassis vendor OID fallback failed: %+v", result)
	}
}

func TestSwitchIdentityMultiGetFiltersUnrequestedAndMissingFields(t *testing.T) {
	requested := []string{oidEntPhysicalMfgName + ".1", oidEntPhysicalModelName + ".1"}
	f := &fakeSNMPReader{getPacket: &gosnmp.SnmpPacket{Variables: []gosnmp.SnmpPDU{
		{Name: "." + requested[0], Type: gosnmp.OctetString, Value: []byte("Vendor")},
		{Name: "." + requested[1], Type: gosnmp.NoSuchInstance},
		{Name: ".1.3.6.1.4.1.9.9.9.0", Type: gosnmp.OctetString, Value: []byte("ignore")},
	}}}
	values := readSNMPIdentityValues(f, "2c", requested)
	if !reflect.DeepEqual(values, map[string]string{requested[0]: "Vendor"}) {
		t.Fatalf("unrequested or missing MIB data entered identity: %v", values)
	}
}

func TestSwitchIdentityReadsOptionalScalarsSeparatelyForSNMPv1(t *testing.T) {
	requested := []string{oidSysObjectID, oidSysLocation}
	f := &fakeSNMPReader{getPackets: map[string]*gosnmp.SnmpPacket{
		oidSysObjectID: identityPacket(oidSysObjectID, "1.3.6.1.4.1.9.1"),
	}}
	values := readSNMPIdentityValues(f, "1", requested)
	if values[oidSysObjectID] == "" || values[oidSysLocation] != "" || !reflect.DeepEqual(f.getCalls, requested) {
		t.Fatalf("SNMPv1 optional scalar fallback failed: values=%v calls=%v", values, f.getCalls)
	}
}

func TestSwitchIdentityDescriptionFallbackIsConservative(t *testing.T) {
	if got := modelFromChassisDescription("Chassis 1", "chassis"); got != "" {
		t.Fatalf("generic description became a model: %q", got)
	}
	if got := modelFromChassisDescription("Catalyst C9300-48P", "chassis"); got != "Catalyst C9300-48P" {
		t.Fatalf("useful chassis description was ignored: %q", got)
	}
	if got := vendorFromObjectID("1.3.6.1.4.1.999999.1"); got != "" {
		t.Fatalf("unknown enterprise should not be guessed: %q", got)
	}
}
