package main

import (
	"testing"

	"github.com/gosnmp/gosnmp"
)

func TestLLDPMapsLocalPortAndPreservesRemotePortDetails(t *testing.T) {
	f := &fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{
		oidLLDPLocPortIDSubtype: {pdu(oidLLDPLocPortIDSubtype, "7", 5)},
		oidLLDPLocPortID: {pdu(oidLLDPLocPortID, "7", []byte("GigabitEthernet1/0/1"))},
		oidLLDPLocPortDescription: {pdu(oidLLDPLocPortDescription, "7", []byte("uplink to distribution"))},
		oidLLDPRemChassisIDSubtype: {pdu(oidLLDPRemChassisIDSubtype, "100.7.1", 4)},
		oidLLDPRemChassisID: {pdu(oidLLDPRemChassisID, "100.7.1", []byte("ABCDEF"))},
		oidLLDPRemPortIDSubtype: {pdu(oidLLDPRemPortIDSubtype, "100.7.1", 3)},
		oidLLDPRemPortID: {pdu(oidLLDPRemPortID, "100.7.1", []byte("GHIJKL"))},
		oidLLDPRemPortDescription: {pdu(oidLLDPRemPortDescription, "100.7.1", []byte("Ethernet1/2"))},
		oidLLDPRemSystemName: {pdu(oidLLDPRemSystemName, "100.7.1", []byte("distribution-1"))},
		oidLLDPRemSystemDescription: {pdu(oidLLDPRemSystemDescription, "100.7.1", []byte("Network switch"))},
		oidLLDPRemManagement: {pdu(oidLLDPRemManagement, "100.7.1.1.4.10.1.2.3", 1)},
	}}
	result := switchObservation{}
	neighbors := collectLLDP(f, "2c", []snmpInterface{{IfIndex: 12, Name: "Gi1/0/1"}}, &result)
	if len(neighbors) != 1 { t.Fatalf("expected one LLDP neighbor, got %+v", neighbors) }
	n := neighbors[0]
	if n.LocalIfIndex != 12 || n.LocalPort != "Gi1/0/1" || n.RemotePortDescription != "Ethernet1/2" || n.RemoteSystemDescription != "Network switch" {
		t.Fatalf("LLDP port details were lost: %+v", n)
	}
	if n.RemoteChassisID != "41:42:43:44:45:46" || n.RemotePortID != "47:48:49:4a:4b:4c" || n.RemoteMgmtIP != "10.1.2.3" {
		t.Fatalf("LLDP subtype or management address decoded incorrectly: %+v", n)
	}
}

func TestLLDPLocalPortMatchingUsesDescriptionAliasAndMAC(t *testing.T) {
	interfaces := []snmpInterface{
		{IfIndex: 10, Name: "Gi1/0/10", Description: "GigabitEthernet1/0/10", Alias: "distribution uplink", MAC: "aa:bb:cc:dd:ee:ff"},
		{IfIndex: 11, Name: "Gi1/0/11", Description: "GigabitEthernet1/0/11"},
	}
	for _, name := range []string{"GigabitEthernet1/0/10", "distribution uplink", "aa:bb:cc:dd:ee:ff"} {
		if got := matchLocalPort(name, interfaces); got != 10 { t.Errorf("%q matched ifIndex %d, expected 10", name, got) }
	}
	if got := matchLocalPort("10", interfaces); got != 0 { t.Fatalf("LLDP local port number must not be assumed to be an ifIndex: %d", got) }
	if got := matchLocalPort("same alias", []snmpInterface{{IfIndex: 1, Alias: "same alias"}, {IfIndex: 2, Alias: "same alias"}}); got != 0 {
		t.Fatalf("ambiguous local port alias must not be mapped: %d", got)
	}
}

func TestLLDPFallsBackToLocalPortDescription(t *testing.T) {
	f := &fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{
		oidLLDPLocPortIDSubtype: {pdu(oidLLDPLocPortIDSubtype, "8", 3)},
		oidLLDPLocPortID: {pdu(oidLLDPLocPortID, "8", []byte{1, 2, 3, 4, 5, 6})},
		oidLLDPLocPortDescription: {pdu(oidLLDPLocPortDescription, "8", []byte("Ethernet1/8"))},
		oidLLDPRemSystemName: {pdu(oidLLDPRemSystemName, "0.8.1", []byte("neighbor"))},
	}}
	result := switchObservation{}
	neighbors := collectLLDP(f, "2c", []snmpInterface{{IfIndex: 22, Name: "Ethernet1/8"}}, &result)
	if len(neighbors) != 1 || neighbors[0].LocalIfIndex != 22 || neighbors[0].LocalPort != "Ethernet1/8" {
		t.Fatalf("LLDP description did not resolve local interface: %+v", neighbors)
	}
}

func TestNeighborMappingWithoutFullInterfaceCollection(t *testing.T) {
	f := &fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{
		oidIfName: {pdu(oidIfName, "53", []byte("Gi1/0/53"))},
		oidLLDPLocPortID: {pdu(oidLLDPLocPortID, "5", []byte("Gi1/0/53"))},
		oidLLDPRemSystemName: {pdu(oidLLDPRemSystemName, "0.5.1", []byte("neighbor"))},
	}}
	result := switchObservation{}
	identities := collectInterfaceNames(f, "2c", &result)
	neighbors := collectLLDP(f, "2c", identities, &result)
	if len(identities) != 1 || len(neighbors) != 1 || neighbors[0].LocalIfIndex != 53 || neighbors[0].LocalPort != "Gi1/0/53" {
		t.Fatalf("minimal mapping did not resolve LLDP local port: identities=%+v neighbors=%+v", identities, neighbors)
	}
}

func TestCDPReportsRemotePlatform(t *testing.T) {
	f := &fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{
		oidCDPDeviceID: {pdu(oidCDPDeviceID, "12.1", []byte("access-switch"))},
		oidCDPDevicePort: {pdu(oidCDPDevicePort, "12.1", []byte("Gi1/0/1"))},
		oidCDPPlatform: {pdu(oidCDPPlatform, "12.1", []byte("Cisco C9300-48P"))},
	}}
	result := switchObservation{}
	neighbors := collectCDP(f, "2c", []snmpInterface{{IfIndex: 12, Name: "Gi1/0/12"}}, &result)
	if len(neighbors) != 1 || neighbors[0].RemoteSystemDescription != "Cisco C9300-48P" || neighbors[0].LocalIfIndex != 12 {
		t.Fatalf("CDP remote platform was lost: %+v", neighbors)
	}
}

func TestInterfaceTypeAndMTU(t *testing.T) {
	f := &fakeSNMPReader{columns: map[string][]gosnmp.SnmpPDU{
		oidIfName: {pdu(oidIfName, "8", []byte("Ethernet8"))},
		oidIfType: {pdu(oidIfType, "8", 6)},
		oidIfMTU: {pdu(oidIfMTU, "8", 9000)},
	}}
	result := switchObservation{}
	ports := collectInterfaces(f, "2c", &result)
	if len(ports) != 1 || ports[0].Type != 6 || ports[0].MTU != 9000 {
		t.Fatalf("interface metadata was lost: %+v", ports)
	}
}
