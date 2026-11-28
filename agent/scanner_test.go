package main

import (
	"net"
	"testing"
)

func TestExpandNetworksBoundsAndDeduplication(t *testing.T) {
	targets, err := expandNetworks([]string{"192.168.10.0/30", "192.168.10.1/32"}, 4, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(targets) != 2 || !targets[0].Equal(net.ParseIP("192.168.10.1")) || !targets[1].Equal(net.ParseIP("192.168.10.2")) {
		t.Fatalf("unexpected targets: %v", targets)
	}
	if _, err := expandNetworks([]string{"8.8.8.0/30"}, 4, false); err == nil {
		t.Fatal("public CIDR was accepted without explicit override")
	}
	if _, err := expandNetworks([]string{"192.168.0.0/16"}, 1024, false); err == nil {
		t.Fatal("oversized CIDR was accepted")
	}
}

func TestParseNeighborsWindowsAndLinux(t *testing.T) {
	text := `Interface: 192.168.1.10 --- 0x9
  Internet Address      Physical Address      Type
  192.168.1.1           aa-bb-cc-dd-ee-ff     dynamic
IP address       HW type     Flags       HW address            Mask     Device
192.168.1.2      0x1         0x2         01:23:45:67:89:ab     *        eth0
192.168.1.3      0x1         0x0         00:00:00:00:00:00     *        eth0
`
	neighbors := parseNeighbors(text)
	if neighbors["192.168.1.1"] != "aa:bb:cc:dd:ee:ff" {
		t.Fatalf("unexpected Windows neighbor: %q", neighbors["192.168.1.1"])
	}
	if neighbors["192.168.1.2"] != "01:23:45:67:89:ab" {
		t.Fatalf("unexpected Linux neighbor: %q", neighbors["192.168.1.2"])
	}
	if _, ok := neighbors["192.168.1.3"]; ok {
		t.Fatal("incomplete neighbor was included")
	}
}
