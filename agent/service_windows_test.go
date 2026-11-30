//go:build windows

package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows/svc"
)

func TestAgentVersionFileReplacesPreviousVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent-version.txt")
	if err := os.WriteFile(path, []byte("0.0.1"), 0o600); err != nil { t.Fatal(err) }
	if err := writeAgentVersionFile(path); err != nil { t.Fatal(err) }
	data, err := os.ReadFile(path)
	if err != nil { t.Fatal(err) }
	if string(data) != version { t.Fatalf("version file = %q, want %q", data, version) }
	leftovers, err := filepath.Glob(filepath.Join(filepath.Dir(path), ".agent-version-*"))
	if err != nil || len(leftovers) != 0 { t.Fatalf("temporary version files remain: %v %v", leftovers, err) }
}

func TestWindowsServiceStopCancelsAgent(t *testing.T) {
	requests := make(chan svc.ChangeRequest, 1)
	changes := make(chan svc.Status, 3)
	started := make(chan struct{})
	returned := make(chan uint32, 1)
	handler := windowsAgentService{
		runAgent: func(ctx context.Context) error {
			close(started)
			<-ctx.Done()
			return ctx.Err()
		},
		fatalExit: func(int) { t.Error("normal Stop must not trigger SCM recovery") },
	}
	go func() { _, code := handler.Execute(nil, requests, changes); returned <- code }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("service did not start")
	}
	requests <- svc.ChangeRequest{Cmd: svc.Stop}
	select {
	case code := <-returned:
		if code != 0 { t.Fatalf("normal Stop returned exit code %d", code) }
	case <-time.After(5 * time.Second):
		t.Fatal("service did not stop after cancellation")
	}
	for _, want := range []svc.State{svc.StartPending, svc.Running, svc.StopPending} {
		select {
		case status := <-changes:
			if status.State != want { t.Fatalf("status = %v, want %v", status.State, want) }
		default:
			t.Fatalf("missing service status %v", want)
		}
	}
}

func TestWindowsServiceUpdateTriggersSCMRecovery(t *testing.T) {
	changes := make(chan svc.Status, 2)
	requests := make(chan svc.ChangeRequest)
	exitCode := 0
	handler := windowsAgentService{
		runAgent: func(context.Context) error { return errUpdateRestart },
		fatalExit: func(code int) { exitCode = code },
	}
	_, code := handler.Execute(nil, requests, changes)
	if code != 1 || exitCode != 1 { t.Fatalf("update exit = (%d, %d), want (1, 1)", code, exitCode) }
	if len(changes) != 2 { t.Fatalf("service reported %d statuses; update must not report Stopped", len(changes)) }
}

func TestWindowsUpdateMarkerWaitAndStaleRecovery(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, windowsUpdateMarker)
	result := filepath.Join(dir, "update-result.json")
	if pending, err := waitForWindowsUpdateMarker(context.Background(), marker, result, time.Second); pending || err != nil {
		t.Fatalf("without marker: pending=%t, err=%v", pending, err)
	}
	if err := os.WriteFile(marker, []byte("0.4.1"), 0o600); err != nil { t.Fatal(err) }
	go func() {
		time.Sleep(30 * time.Millisecond)
		_ = os.Remove(marker)
	}()
	if pending, err := waitForWindowsUpdateMarker(context.Background(), marker, result, time.Second); !pending || err != nil {
		t.Fatalf("cleared marker: pending=%t, err=%v", pending, err)
	}
	if err := os.WriteFile(marker, []byte("0.4.1"), 0o600); err != nil { t.Fatal(err) }
	if pending, err := waitForWindowsUpdateMarker(context.Background(), marker, result, 10*time.Millisecond); !pending || err != nil {
		t.Fatalf("stale marker: pending=%t, err=%v", pending, err)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) { t.Fatalf("stale marker remains: %v", err) }
	data, err := os.ReadFile(result)
	if err != nil { t.Fatal(err) }
	if len(data) == 0 { t.Fatal("stale helper failure was not recorded") }
}

func TestWindowsUpdateHelperCleanupRespectsMarker(t *testing.T) {
	dir := t.TempDir()
	helper := filepath.Join(dir, ".patchnest-helper-123.exe")
	unrelated := filepath.Join(dir, "patchnest-agent.exe")
	marker := filepath.Join(dir, windowsUpdateMarker)
	for _, path := range []string{helper, unrelated, marker} {
		if err := os.WriteFile(path, []byte("test"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := cleanupStaleWindowsUpdateHelpersInDir(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(helper); err != nil {
		t.Fatalf("active update helper was removed: %v", err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := cleanupStaleWindowsUpdateHelpersInDir(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(helper); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale update helper remains: %v", err)
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Fatalf("installed executable was removed: %v", err)
	}
}
