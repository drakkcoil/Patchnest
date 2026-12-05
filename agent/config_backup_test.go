package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func startBackupTestSwitch(t *testing.T) (int, string, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{}
	var authenticationAttempts atomic.Int32
	var noPageCommands atomic.Int32
	config.PasswordCallback = func(metadata ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
		authenticationAttempts.Add(1)
		if metadata.User() == "backup" && string(password) == "example-password" {
			return nil, nil
		}
		return nil, errors.New("invalid password")
	}
	config.AddHostKey(signer)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			go serveBackupTestSwitch(connection, config, &noPageCommands)
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port, ssh.FingerprintSHA256(signer.PublicKey()), &authenticationAttempts, &noPageCommands
}

func serveBackupTestSwitch(connection net.Conn, config *ssh.ServerConfig, noPageCommands *atomic.Int32) {
	defer connection.Close()
	_, channels, requests, err := ssh.NewServerConn(connection, config)
	if err != nil {
		return
	}
	go ssh.DiscardRequests(requests)
	for channel := range channels {
		if channel.ChannelType() != "session" {
			_ = channel.Reject(ssh.UnknownChannelType, "session only")
			continue
		}
		stream, requests, err := channel.Accept()
		if err != nil {
			return
		}
		go func() {
			defer stream.Close()
			for request := range requests {
				if request.Type == "pty-req" {
					_ = request.Reply(true, nil)
					continue
				}
				if request.Type != "shell" {
					_ = request.Reply(false, nil)
					continue
				}
				_ = request.Reply(true, nil)
				_, _ = stream.Write([]byte("SB-CORE-SW1#"))
				reader := bufio.NewReader(stream)
				for {
					line, err := reader.ReadString('\n')
					if err != nil {
						return
					}
					switch strings.TrimSpace(line) {
					case "terminal length 0":
						_, _ = stream.Write([]byte("terminal length 0\r\nSB-CORE-SW1#"))
					case "no page":
						noPageCommands.Add(1)
						_, _ = stream.Write([]byte("no page\r\nSB-CORE-SW1#"))
					case "show running-config":
						_, _ = stream.Write([]byte("show running-config\r\nBuilding configuration...\r\nCurrent configuration : 128 bytes\r\nhostname SB-CORE-SW1\r\ninterface GigabitEthernet1/0/1\r\n description Uplink\r\n!\r\nSB-CORE-SW1#"))
					default:
						_, _ = stream.Write([]byte("% Invalid input\r\nSB-CORE-SW1#"))
					}
				}
			}
		}()
	}
}

func TestConfigBackupRequiresHostKeyApprovalBeforeAuthentication(t *testing.T) {
	port, fingerprint, attempts, _ := startBackupTestSwitch(t)
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "cisco_ios", Username: "backup", AuthType: "password", Password: "example-password"}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, observed, failure := collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "host_key_untrusted" {
		t.Fatalf("expected host-key probe, got %+v", failure)
	}
	if observed != fingerprint {
		t.Fatalf("fingerprint mismatch: %q != %q", observed, fingerprint)
	}
	if attempts.Load() != 0 {
		t.Fatalf("probe attempted authentication %d times", attempts.Load())
	}

	job.HostKeySHA256 = "SHA256:wrongfingerprint"
	_, observed, failure = collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "host_key_changed" || observed != fingerprint {
		t.Fatalf("expected changed-host-key result, got %q %+v", observed, failure)
	}
	if attempts.Load() != 0 {
		t.Fatalf("mismatched pin attempted authentication %d times", attempts.Load())
	}
}

func TestConfigBackupCollectsPinnedCiscoConfiguration(t *testing.T) {
	port, fingerprint, attempts, _ := startBackupTestSwitch(t)
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "cisco_ios", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, observed, failure := collectConfigBackup(ctx, job)
	if failure != nil {
		t.Fatalf("backup failed: %+v", failure)
	}
	if observed != fingerprint || attempts.Load() != 1 {
		t.Fatalf("pin/auth mismatch: %q / %d", observed, attempts.Load())
	}
	text := string(content)
	if !strings.Contains(text, "hostname SB-CORE-SW1") || !strings.Contains(text, "interface GigabitEthernet1/0/1") {
		t.Fatalf("missing configuration content: %q", text)
	}
	if strings.Contains(text, "show running-config") || strings.HasSuffix(strings.TrimSpace(text), "SB-CORE-SW1#") {
		t.Fatalf("shell prompt or echo leaked into configuration: %q", text)
	}
}

func TestConfigBackupCollectsPinnedArubaAOSSConfiguration(t *testing.T) {
	port, fingerprint, _, noPageCommands := startBackupTestSwitch(t)
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, observed, failure := collectConfigBackup(ctx, job)
	if failure != nil {
		t.Fatalf("Aruba backup failed: %+v", failure)
	}
	if observed != fingerprint || noPageCommands.Load() != 1 {
		t.Fatalf("Aruba paging command was not sent; fingerprint=%q count=%d", observed, noPageCommands.Load())
	}
	if !strings.Contains(string(content), "hostname SB-CORE-SW1") {
		t.Fatalf("missing Aruba configuration content: %q", content)
	}
}

func TestBackupDriverIsReviewedAndClosedToArbitraryCommands(t *testing.T) {
	if _, ok := backupDriver("custom_command"); ok {
		t.Fatal("accepted arbitrary command driver")
	}
	cisco, ok := backupDriver("cisco_ios")
	if !ok || cisco.pagingCommand != "terminal length 0" || cisco.configCommand != "show running-config" {
		t.Fatal("unexpected Cisco adapter")
	}
	aruba, ok := backupDriver("aruba_aoss")
	if !ok || aruba.pagingCommand != "no page" {
		t.Fatal("unexpected Aruba adapter")
	}
}
