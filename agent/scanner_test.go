package main

import (
	"net"
	"path/filepath"
	"testing"
)

func TestNetworkScopeMergesCIDRsAndExplicitRanges(t *testing.T) {
	ranges, total, err := parseNetworkRanges([]string{
		"10.1.5.0/30", "10.1.5.0-10.1.5.3", "10.1.5.10-10.1.5.12", "10.1.5.11/32", "10.1.5.12",
	}, false)
	if err != nil { t.Fatal(err) }
	if len(ranges) != 2 || total != 7 { t.Fatalf("ranges = %+v, total = %d", ranges, total) }
	first, cursor := networkWindow(ranges, total, 0, 4)
	if cursor != 4 || len(first) != 4 { t.Fatalf("first window = %v, cursor = %d", first, cursor) }
	for index, want := range []string{"10.1.5.0", "10.1.5.1", "10.1.5.2", "10.1.5.3"} {
		if first[index].String() != want { t.Fatalf("first[%d] = %s, want %s", index, first[index], want) }
	}
	second, next := networkWindow(ranges, total, cursor, 4)
	if next != 1 || len(second) != 4 { t.Fatalf("second window = %v, cursor = %d", second, next) }
	for index, want := range []string{"10.1.5.10", "10.1.5.11", "10.1.5.12", "10.1.5.0"} {
		if second[index].String() != want { t.Fatalf("second[%d] = %s, want %s", index, second[index], want) }
	}
}

func TestLargeCIDRRotatesInBoundedWindowsAcrossRestart(t *testing.T) {
	ranges, total, err := parseNetworkRanges([]string{"10.1.0.0/16"}, false)
	if err != nil { t.Fatal(err) }
	if len(ranges) != 1 || total != 65534 { t.Fatalf("ranges = %+v, total = %d", ranges, total) }
	first, cursor := networkWindow(ranges, total, 0, 1024)
	if len(first) != 1024 || first[0].String() != "10.1.0.1" || first[1023].String() != "10.1.4.0" {
		t.Fatalf("unexpected first /16 window: length %d, first %s, last %s", len(first), first[0], first[len(first)-1])
	}
	statePath := filepath.Join(t.TempDir(), "state.json")
	if err := saveRegistration(statePath, registration{AgentID: "agent-1", Token: "secret", ScanCursor: cursor}); err != nil { t.Fatal(err) }
	restarted, err := loadRegistration(statePath)
	if err != nil { t.Fatal(err) }
	second, next := networkWindow(ranges, total, restarted.ScanCursor, 1024)
	if len(second) != 1024 || second[0].String() != "10.1.4.1" || second[1023].String() != "10.1.8.0" {
		t.Fatalf("unexpected second /16 window: length %d, first %s, last %s", len(second), second[0], second[len(second)-1])
	}
	if next != 2048 { t.Fatalf("next cursor = %d, want 2048", next) }
	seen := make(map[string]bool, int(total))
	cursor = 0
	for scan := 0; scan < 64; scan++ {
		window, next := networkWindow(ranges, total, cursor, 1024)
		if len(window) > 1024 { t.Fatalf("scan %d exceeded budget: %d", scan, len(window)) }
		for _, ip := range window { seen[ip.String()] = true }
		cursor = next
	}
	if len(seen) != int(total) { t.Fatalf("64 bounded scans covered %d of %d addresses", len(seen), total) }
	wrap, wrappedCursor := networkWindow(ranges, total, total-2, 1024)
	if len(wrap) != 1024 || wrap[0].String() != "10.1.255.253" || wrap[2].String() != "10.1.0.1" || wrappedCursor != 1022 {
		t.Fatalf("unexpected wrapped window: first %s, third %s, cursor %d", wrap[0], wrap[2], wrappedCursor)
	}
}

func TestNetworkScopeRejectsInvalidAndUnauthorizedRanges(t *testing.T) {
	for _, value := range []string{
		"8.8.8.0/30", "8.8.8.1-8.8.8.10", "10.0.0.1-192.168.0.1",
		"10.1.5.50-10.1.5.10", "10.1.5.1-", "10.1.5.1-10.1.5.2-10.1.5.3", "bad",
	} {
		if _, _, err := parseNetworkRanges([]string{value}, false); err == nil { t.Errorf("accepted invalid or unauthorized scope %q", value) }
	}
	for _, value := range []string{"8.8.8.1-8.8.8.10", "10.0.0.1-192.168.0.1"} {
		if _, _, err := parseNetworkRanges([]string{value}, true); err != nil { t.Errorf("rejected explicitly allowed public scope %q: %v", value, err) }
	}
	// A /31 or /32 is usable, while ordinary CIDRs skip network/broadcast.
	ranges, total, err := parseNetworkRanges([]string{"192.168.1.0/31", "192.168.1.255"}, false)
	if err != nil { t.Fatal(err) }
	targets, _ := networkWindow(ranges, total, 0, 1024)
	for index, want := range []string{"192.168.1.0", "192.168.1.1", "192.168.1.255"} {
		if !targets[index].Equal(net.ParseIP(want)) { t.Fatalf("target[%d] = %s, want %s", index, targets[index], want) }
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
