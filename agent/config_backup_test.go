package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func startBackupTestSwitch(t *testing.T) (int, string, *atomic.Int32, *atomic.Int32) {
	return startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{})
}

type backupTestSwitchOptions struct {
	shell             func(ssh.Channel)
	prompt            string
	configuration     string
	loginBanner       bool
	loginBannerDelay  time.Duration
	loginKey          *atomic.Int32
	enablePromotes    bool
	commandEnter      byte
	splitCRLF         bool
	emptyCommands     *atomic.Int32
	pagerMarker       string
	pagerFirstPage    string
	pagerSecondPage   string
	pagerLineBreak    string
	unansweredPaging  bool
	rejectPaging      bool
	rejectConfig      bool
	closeDuringConfig bool
	confirmationInput chan bool
}

func startBackupTestSwitchWithOptions(t *testing.T, options backupTestSwitchOptions) (int, string, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	if options.prompt == "" {
		options.prompt = "SB-CORE-SW1#"
	}
	if options.configuration == "" {
		options.configuration = "Building configuration...\r\nCurrent configuration : 128 bytes\r\nhostname SB-CORE-SW1\r\ninterface GigabitEthernet1/0/1\r\n description Uplink\r\n!"
	}
	if options.pagerFirstPage == "" {
		options.pagerFirstPage = "Running configuration:\r\n; JL075A Configuration Editor;"
	}
	if options.pagerSecondPage == "" {
		options.pagerSecondPage = "hostname SB-CORE-SW1\r\nvlan 1\r\n   name DEFAULT_VLAN"
	}
	if options.pagerLineBreak == "" {
		options.pagerLineBreak = "\r\n"
	}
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
			go serveBackupTestSwitch(connection, config, &noPageCommands, options)
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port, ssh.FingerprintSHA256(signer.PublicKey()), &authenticationAttempts, &noPageCommands
}

func serveBackupTestSwitch(connection net.Conn, config *ssh.ServerConfig, noPageCommands *atomic.Int32, options backupTestSwitchOptions) {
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
				if options.shell != nil {
					options.shell(stream)
					return
				}
				reader := bufio.NewReader(stream)
				prompt := options.prompt
				if options.loginBanner {
					if options.loginBannerDelay > 0 {
						_, _ = stream.Write([]byte(prompt))
						time.Sleep(options.loginBannerDelay)
						_, _ = stream.Write([]byte("\r\n"))
					}
					_, _ = stream.Write([]byte("HP Aruba Switch\r\nPress any key to continue"))
					continuation, err := reader.ReadByte()
					if options.loginKey != nil {
						options.loginKey.Store(int32(continuation))
					}
					if err != nil || continuation != '\n' {
						return
					}
					_, _ = stream.Write([]byte("\x1b[?1h\x1b="))
				}
				_, _ = stream.Write([]byte(prompt))
				skipLF := false
				for {
					line, err := readBackupTestCommand(reader, options.commandEnter, options.splitCRLF, &skipLF)
					if err != nil {
						return
					}
					if strings.TrimSpace(line) == "" {
						if options.emptyCommands != nil {
							options.emptyCommands.Add(1)
						}
						_, _ = stream.Write([]byte(prompt))
						continue
					}
					switch strings.TrimSpace(line) {
					case "terminal length 0":
						_, _ = stream.Write([]byte("terminal length 0\r\n" + prompt))
					case "no page":
						noPageCommands.Add(1)
						if options.unansweredPaging {
							continue
						}
						if options.rejectPaging {
							_, _ = stream.Write([]byte("no page\r\n% Invalid input\r\n" + prompt))
						} else {
							_, _ = stream.Write([]byte("no page\r\n" + prompt))
						}
					case "enable":
						if options.enablePromotes {
							prompt = strings.TrimSuffix(prompt, ">") + "#"
							_, _ = stream.Write([]byte("enable\r\n" + prompt))
						} else {
							_, _ = stream.Write([]byte("enable\r\n% Access denied\r\n" + prompt))
						}
					case "show running-config":
						if options.confirmationInput != nil {
							_, _ = stream.Write([]byte("show running-config\r\nDo you want to show sensitive information (y/n)?"))
							_, err := reader.ReadByte()
							options.confirmationInput <- err == nil
							return
						}
						if options.closeDuringConfig {
							_, _ = stream.Write([]byte("show running-config\r\nRunning configuration:\r\n"))
							return
						}
						if options.rejectConfig {
							_, _ = stream.Write([]byte("show running-config\r\n% Invalid input\r\n" + prompt))
							continue
						}
						if options.pagerMarker != "" {
							_, _ = stream.Write([]byte("show running-config\r\n" + options.pagerFirstPage + options.pagerLineBreak + options.pagerMarker))
							continuation, err := reader.ReadByte()
							if err != nil || continuation != ' ' {
								return
							}
							_, _ = stream.Write([]byte(options.pagerLineBreak + options.pagerSecondPage + options.pagerLineBreak + prompt))
							continue
						}
						_, _ = stream.Write([]byte("show running-config\r\n" + options.configuration + "\r\n" + prompt))
					default:
						_, _ = stream.Write([]byte("% Invalid input\r\n" + prompt))
					}
				}
			}
		}()
	}
}

func readBackupTestCommand(reader *bufio.Reader, commandEnter byte, splitCRLF bool, skipLF *bool) (string, error) {
	var command strings.Builder
	for {
		character, err := reader.ReadByte()
		if err != nil {
			return "", err
		}
		if commandEnter != 0 && (character == '\r' || character == '\n') && character != commandEnter {
			return "", errors.New("terminal did not accept that Enter key")
		}
		if *skipLF {
			*skipLF = false
			if character == '\n' {
				continue
			}
		}
		switch character {
		case '\r':
			if !splitCRLF {
				*skipLF = true
			}
			return command.String(), nil
		case '\n':
			return command.String(), nil
		default:
			command.WriteByte(character)
		}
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
	port, fingerprint, _, noPageCommands := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		configuration: "Running configuration:\r\n; JL075A Configuration Editor;\r\nhostname SB-CORE-SW1\r\nvlan 1\r\n   name DEFAULT_VLAN",
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, observed, failure := collectConfigBackup(ctx, job)
	if failure != nil {
		t.Fatalf("Aruba backup failed: %+v", failure)
	}
	if observed != fingerprint || noPageCommands.Load() != 0 {
		t.Fatalf("AOS-S capture used the paging setup command or returned the wrong fingerprint: fingerprint=%q count=%d", observed, noPageCommands.Load())
	}
	if !strings.Contains(string(content), "hostname SB-CORE-SW1") {
		t.Fatalf("missing Aruba configuration content: %q", content)
	}
}

func TestConfigBackupContinuesAOSSLoginBannerOnce(t *testing.T) {
	var loginKey atomic.Int32
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		loginBanner:   true,
		loginKey:      &loginKey,
		configuration: "Running configuration:\r\n; JL254A Configuration Editor;\r\nhostname SB-CORE-SW1\r\nvlan 1\r\n   name DEFAULT_VLAN",
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure != nil || !strings.Contains(string(content), "hostname SB-CORE-SW1") {
		t.Fatalf("AOS-S login banner prevented capture: failure=%+v content=%q loginKey=%d", failure, content, loginKey.Load())
	}
}

func TestConfigBackupWaitsForAOSSLoginBannerAfterInitialPrompt(t *testing.T) {
	var loginKey atomic.Int32
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		loginBanner:      true,
		loginBannerDelay: 40 * time.Millisecond,
		loginKey:         &loginKey,
		configuration:    "Running configuration:\r\n; JL254A Configuration Editor;\r\nhostname SB-CORE-SW1\r\nvlan 1\r\n   name DEFAULT_VLAN",
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure != nil || !strings.Contains(string(content), "hostname SB-CORE-SW1") || loginKey.Load() != '\n' {
		t.Fatalf("AOS-S banner received a command before login finished: failure=%+v content=%q loginKey=%d", failure, content, loginKey.Load())
	}
}

func TestConfigBackupAdvancesAOSSPagerWithoutPagingSetup(t *testing.T) {
	port, fingerprint, _, noPageCommands := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		prompt:           "SB-CORE-SW1>",
		enablePromotes:   true,
		commandEnter:     '\n',
		pagerMarker:      "-- MORE --, next page: Space, next line: Enter, qu",
		pagerFirstPage:   "Running configuration:\x1bE; JL254A Configuration Editor;",
		pagerSecondPage:  "hostname SB-CORE-SW1\x1b[1M\x1b[24;1H\x1b[1Lvlan 1\x1bE   name DEFAULT_VLAN",
		pagerLineBreak:   "\x1bE",
		unansweredPaging: true,
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure != nil {
		t.Fatalf("paged Aruba AOS-S backup failed: %+v", failure)
	}
	want := "Running configuration:\n; JL254A Configuration Editor;\nhostname SB-CORE-SW1\nvlan 1\n   name DEFAULT_VLAN\n"
	if noPageCommands.Load() != 0 || string(content) != want {
		t.Fatalf("AOS-S pager was not handled cleanly: command count=%d content=%q", noPageCommands.Load(), content)
	}
}

func TestConfigBackupDoesNotAnswerAOSSSensitiveInformationPrompt(t *testing.T) {
	confirmationInput := make(chan bool, 1)
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		confirmationInput: confirmationInput,
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "config_confirmation_required" || len(content) != 0 {
		t.Fatalf("AOS-S confirmation should stop capture: failure=%+v content=%q", failure, content)
	}
	select {
	case responded := <-confirmationInput:
		if responded {
			t.Fatal("agent answered the AOS-S confirmation prompt")
		}
	case <-time.After(time.Second):
		t.Fatal("SSH session stayed open after the AOS-S confirmation prompt")
	}
}

func TestConfigBackupCollectsAOSCXOperatorConfiguration(t *testing.T) {
	port, fingerprint, _, noPageCommands := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		prompt:        "switch>",
		configuration: "Current configuration:\r\n!Version AOS-CX 10.16.1000\r\nhostname SB-CORE-SW1\r\ninterface 1/1/1\r\n    description Uplink",
		rejectPaging:  true,
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoscx", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure != nil {
		t.Fatalf("Aruba AOS-CX backup failed: %+v", failure)
	}
	if noPageCommands.Load() != 0 || !strings.Contains(string(content), "!Version AOS-CX") {
		t.Fatalf("AOS-CX operator backup missed configuration: count=%d content=%q", noPageCommands.Load(), content)
	}
}

func TestConfigBackupPromotesAOSCXManagerWhenAuthorized(t *testing.T) {
	port, fingerprint, _, noPageCommands := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		prompt:         "SB-SRV-SW3>",
		enablePromotes: true,
		configuration:  "Current configuration:\r\n!Version AOS-CX 10.16.1000\r\nhostname SB-SRV-SW3\r\ninterface 1/1/1\r\n    description Uplink",
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoscx", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure != nil || !strings.Contains(string(content), "hostname SB-SRV-SW3") || noPageCommands.Load() != 1 {
		t.Fatalf("AOS-CX manager context capture failed: failure=%+v content=%q noPage=%d", failure, content, noPageCommands.Load())
	}
}

func TestBackupConversationSendsOneTerminalEnter(t *testing.T) {
	var output bytes.Buffer
	conversation := &backupConversation{input: &output}
	if err := conversation.send("show running-config"); err != nil {
		t.Fatal(err)
	}
	if got := output.String(); got != "show running-config\r" {
		t.Fatalf("interactive CLI received extra newline: %q", got)
	}
}

func TestConfigBackupAvoidsExtraPTYEnterOnAOSCX(t *testing.T) {
	var emptyCommands atomic.Int32
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		prompt:        "SB-SRV-SW3#",
		configuration: "Current configuration:\r\n!Version AOS-CX 10.17.1000\r\nhostname SB-SRV-SW3\r\ninterface 1/1/1\r\n    description Uplink",
		splitCRLF:     true,
		emptyCommands: &emptyCommands,
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoscx", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure != nil || !strings.Contains(string(content), "hostname SB-SRV-SW3") {
		t.Fatalf("AOS-CX capture failed with a CR/LF-sensitive CLI: failure=%+v content=%q", failure, content)
	}
	if got := emptyCommands.Load(); got != 0 {
		t.Fatalf("interactive shell executed %d extra empty commands", got)
	}
}

func TestBackupConversationContinuesDocumentedLoginBannerOnlyOnce(t *testing.T) {
	output, switchOutput := io.Pipe()
	var input bytes.Buffer
	conversation := newBackupConversation(output, &input)
	conversation.enter = "\n"
	defer conversation.close()
	defer switchOutput.Close()
	go func() {
		_, _ = io.WriteString(switchOutput, "HP Aruba Switch\r\nPress any key to continue\r\nPress any key to continue\r\n")
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, _, _, err := conversation.readUntilLogin(ctx, true, false)
	if failure := backupReadProblemAt(err, "login"); failure.code != "login_prompt_timeout" {
		t.Fatalf("expected login timeout after single banner continuation, got %+v from %v", failure, err)
	}
	if got := input.String(); got != "\n" {
		t.Fatalf("login banner caused repeated or unsafe keystrokes: %q", got)
	}
}

func TestConfigBackupAdvancesAOSCXPagination(t *testing.T) {
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		prompt:          "switch>",
		pagerMarker:     "-- MORE --, next page: Space, next line: Enter, quit: q",
		pagerFirstPage:  "Current configuration:\r\n!Version AOS-CX 10.16.1000",
		pagerSecondPage: "hostname SB-CORE-SW1\r\ninterface 1/1/1\r\n    description Uplink",
		rejectPaging:    true,
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoscx", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, _, failure := collectConfigBackup(ctx, job)
	if failure != nil {
		t.Fatalf("paged AOS-CX backup failed: %+v", failure)
	}
	if !strings.Contains(string(content), "!Version AOS-CX") || !strings.Contains(string(content), "interface 1/1/1") || strings.Contains(string(content), "MORE") {
		t.Fatalf("AOS-CX pager was not handled cleanly: %q", content)
	}
}

func TestBackupConversationHandlesSplitPagerAndTerminalErase(t *testing.T) {
	output, switchOutput := io.Pipe()
	switchInput, input := io.Pipe()
	conversation := newBackupConversation(output, input)
	defer conversation.close()
	defer switchOutput.Close()
	defer switchInput.Close()
	defer input.Close()
	result := make(chan error, 1)
	go func() {
		if _, err := io.WriteString(switchOutput, "show running-config\r\nCurrent configuration:\r\nhostname SB-CORE-SW1\r\n\x1b[0m-- MO"); err != nil {
			result <- err
			return
		}
		if _, err := io.WriteString(switchOutput, "RE --, next page: Space, next line: Enter, quit: q"); err != nil {
			result <- err
			return
		}
		var continuation [1]byte
		if _, err := io.ReadFull(switchInput, continuation[:]); err != nil {
			result <- err
			return
		}
		if continuation[0] != ' ' {
			result <- errors.New("pager continuation was not a space")
			return
		}
		_, err := io.WriteString(switchOutput, "\r\x1b[2Kinterface 1/1/1\r\n    description Uplink\r\nswitch#")
		result <- err
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	outputText, prompt, _, err := conversation.readUntil(ctx, "switch#", false, 64*1024, true)
	if err != nil {
		t.Fatalf("capture failed: %v", err)
	}
	if err := <-result; err != nil {
		t.Fatalf("switch transcript failed: %v", err)
	}
	content := stripBackupShell(outputText, "show running-config", prompt)
	if !strings.Contains(content, "hostname SB-CORE-SW1\n") || !strings.Contains(content, "interface 1/1/1\n") {
		t.Fatalf("capture lost configuration lines: %q", content)
	}
	if strings.Contains(content, "MORE") || strings.Contains(content, "\x1b") {
		t.Fatalf("pager control leaked into configuration: %q", content)
	}
}

const comwareTestPrompt = "<LAB-COMWARE>"
const comwareTestVersion = " version 7.1.070, Release 3507P10"
const comwareTestFramedPrompt = "\x00" + comwareTestPrompt + "\a\r\n"

func TestBackupConversationRecognizesComwareLoginPrompt(t *testing.T) {
	for _, test := range []struct {
		name   string
		chunks []string
		prompt string
		code   string
	}{
		{"combined terminal output", []string{"Authorized administrators only\r\n" + comwareTestFramedPrompt}, comwareTestPrompt, ""},
		{"split terminal output", []string{"Authorized administrators only\r\n\x00<LAB-", "COMWARE>", "\a\r", "\n"}, comwareTestPrompt, ""},
		{"legal confirmation", []string{"Authorized administrators only\r\nPress Y or ENTER to continue, N to exit.\r\n"}, "", "login_confirmation_required"},
		{"unknown menu after earlier prompt", []string{comwareTestFramedPrompt, "Choose an option [Y/N]:"}, "", "login_prompt_timeout"},
	} {
		t.Run(test.name, func(t *testing.T) {
			var input bytes.Buffer
			conversation := backupConversation{input: &input, chunks: make(chan backupReadChunk, len(test.chunks))}
			for _, chunk := range test.chunks {
				conversation.chunks <- backupReadChunk{bytes: []byte(chunk)}
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_, prompt, _, err := conversation.readUntilLogin(ctx, false, true)
			code := ""
			if err != nil {
				code = backupReadProblemAt(err, "login").code
			}
			if prompt != test.prompt || code != test.code {
				t.Fatalf("got prompt %q and code %q, want prompt %q and code %q", prompt, code, test.prompt, test.code)
			}
			if input.Len() != 0 {
				t.Fatalf("agent sent input while waiting for a login prompt: %q", input.String())
			}
		})
	}
}

func startComwareBackupTestSwitch(t *testing.T, sendConfiguration func(io.Writer, *bufio.Reader) error) (configBackupJob, <-chan error) {
	t.Helper()
	finished := make(chan error, 1)
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		shell: func(stream ssh.Channel) {
			if _, err := io.WriteString(stream, "Comware switch\r\nAuthorized administrators only\r\n"+comwareTestFramedPrompt); err != nil {
				finished <- err
				return
			}
			input := bufio.NewReader(stream)
			command, err := input.ReadString('\r')
			if err != nil {
				finished <- err
				return
			}
			if command != "display current-configuration\r" {
				finished <- fmt.Errorf("unexpected Comware command: %q", command)
				return
			}
			if _, err := io.WriteString(stream, comwareTestPrompt+strings.TrimSuffix(command, "\r")+"\r\n"); err != nil {
				finished <- err
				return
			}
			finished <- sendConfiguration(stream, input)
		},
	})
	return configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "hpe_comware7", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}, finished
}

func TestConfigBackupCollectsPagedComware7Configuration(t *testing.T) {
	pages := []string{
		"#\r\n" + comwareTestVersion + "\r\n#\r\n sysname LAB-COMWARE\r\n#\r\nvlan 1\r\n",
		"#\r\nvlan 24\r\n name LAB_NETWORK\r\n#\r\ninterface GigabitEthernet1/0/1\r\n",
		" port access vlan 24\r\n#\r\nreturn\r\n",
	}
	job, finished := startComwareBackupTestSwitch(t, func(output io.Writer, input *bufio.Reader) error {
		for i, page := range pages {
			if _, err := io.WriteString(output, page); err != nil {
				return err
			}
			if i == len(pages)-1 {
				break
			}
			const prefix, suffix = "  ---- Mo", "re ----"
			if _, err := io.WriteString(output, prefix); err != nil {
				return err
			}
			if _, err := io.WriteString(output, suffix); err != nil {
				return err
			}
			key, err := input.ReadByte()
			if err != nil {
				return err
			}
			if key != ' ' {
				return fmt.Errorf("Comware pager expected a space, got %q", key)
			}
			// The CLI clears the pager in place before continuing on the same line.
			width := len(prefix + suffix)
			cursorLeft := strings.Repeat("\b", width)
			if i == 1 {
				width = 42
				cursorLeft = "\x1b[42D"
			}
			if _, err := io.WriteString(output, cursorLeft+strings.Repeat(" ", width)); err != nil {
				return err
			}
			if _, err := io.WriteString(output, cursorLeft); err != nil {
				return err
			}
		}
		_, err := io.WriteString(output, comwareTestFramedPrompt)
		return err
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content, observed, failure := collectConfigBackup(ctx, job)
	if failure != nil {
		t.Fatalf("Comware backup failed: %+v", failure)
	}
	if err := <-finished; err != nil {
		t.Fatalf("switch transcript failed: %v", err)
	}
	if observed != job.HostKeySHA256 {
		t.Fatalf("host key mismatch: %q", observed)
	}
	want := strings.ReplaceAll(strings.Join(pages, ""), "\r\n", "\n")
	if string(content) != want {
		t.Fatalf("stored configuration differs from the paged switch output:\ngot:  %q\nwant: %q", content, want)
	}
}

func TestConfigBackupRejectsIncompleteOrWrongComwareConfiguration(t *testing.T) {
	const prefix = "#\r\n" + comwareTestVersion + "\r\n#\r\n"
	const body = " sysname LAB-COMWARE\r\n#\r\nvlan 1\r\n#\r\n"
	for _, test := range []struct {
		name, response, code string
	}{
		{"missing configuration end", prefix + body + comwareTestPrompt, "incomplete_output"},
		{"missing configuration body", prefix + "return\r\n" + comwareTestPrompt, "incomplete_output"},
		{"wrong OS version", "#\r\n version 5.20, Release 2220P02\r\n#\r\n" + body + "return\r\n" + comwareTestPrompt, "config_header_missing"},
		{"wrong decorated final prompt", prefix + body + "return\r\n\x00<OTHER-SWITCH>\a\r\n", "connection_closed"},
		{"terminal control in configuration", prefix + body + " description LAB\aNETWORK\r\nreturn\r\n" + comwareTestFramedPrompt, "invalid_output"},
		{"command rejection", "                             ^\r\n% Unrecognized command found at '^' position.\r\n" + comwareTestPrompt, "command_rejected"},
	} {
		t.Run(test.name, func(t *testing.T) {
			job, finished := startComwareBackupTestSwitch(t, func(output io.Writer, _ *bufio.Reader) error {
				_, err := io.WriteString(output, test.response)
				return err
			})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			content, _, failure := collectConfigBackup(ctx, job)
			if len(content) != 0 || failure == nil || failure.code != test.code {
				t.Fatalf("expected %s without saved content, got %q and %+v", test.code, content, failure)
			}
			if err := <-finished; err != nil {
				t.Fatalf("switch transcript failed: %v", err)
			}
		})
	}
}

func TestConfigBackupRejectsWrongDriverHeader(t *testing.T) {
	port, fingerprint, _, _ := startBackupTestSwitch(t)
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, failure := collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "config_header_missing" {
		t.Fatalf("expected config_header_missing for wrong OS driver, got %+v", failure)
	}
}

func TestConfigBackupRejectsHeaderlessAOSCXResponse(t *testing.T) {
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		prompt:        "switch#",
		configuration: "!Version AOS-CX 10.17.1000\r\nhostname switch\r\ninterface 1/1/1\r\n  description partial result",
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoscx", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, failure := collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "config_header_missing" {
		t.Fatalf("partial AOS-CX output was accepted: %+v", failure)
	}
}

func TestConfigBackupRejectsResidualPagerControls(t *testing.T) {
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{
		configuration: "Running configuration:\r\n; JL075A Configuration Editor;\r\nhostname SB-CORE-SW1\r\n-- MORE --\b\b\b\r\nvlan 1",
	})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, failure := collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "pager_stalled" {
		t.Fatalf("expected pager_stalled for residual control sequence, got %+v", failure)
	}
}

func TestBackupControlDetectionRejectsUnhandledEscape(t *testing.T) {
	if !backupHasTerminalControl("Current configuration:\n\x1b]0;switch\x07hostname switch\n") {
		t.Fatal("unhandled terminal control was accepted")
	}
	if backupHasTerminalControl("Current configuration:\nhostname switch\n") {
		t.Fatal("normal configuration was rejected")
	}
}

func TestBackupReadTimeoutReportsPromptStage(t *testing.T) {
	output, switchOutput := io.Pipe()
	conversation := newBackupConversation(output, io.Discard)
	defer conversation.close()
	defer switchOutput.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	_, _, _, err := conversation.readUntil(ctx, "switch#", false, 1024, false)
	if failure := backupReadProblem(err); failure.code != "prompt_timeout" {
		t.Fatalf("expected prompt_timeout, got %+v from %v", failure, err)
	}
}

func TestBackupReadStalledPagerIsNotSaved(t *testing.T) {
	output, switchOutput := io.Pipe()
	conversation := newBackupConversation(output, io.Discard)
	defer conversation.close()
	defer switchOutput.Close()
	go func() {
		_, _ = io.WriteString(switchOutput, "show running-config\r\nRunning configuration:\r\n-- MORE --")
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	_, _, _, err := conversation.readUntil(ctx, "switch#", false, 1024, true)
	if failure := backupReadProblem(err); failure.code != "pager_stalled" {
		t.Fatalf("expected pager_stalled, got %+v from %v", failure, err)
	}
}

func TestConfigBackupRejectsFailedConfigurationCommand(t *testing.T) {
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{rejectConfig: true})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "cisco_ios", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, failure := collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "command_rejected" {
		t.Fatalf("expected command_rejected, got %+v", failure)
	}
}

func TestConfigBackupDistinguishesClosedShell(t *testing.T) {
	port, fingerprint, _, _ := startBackupTestSwitchWithOptions(t, backupTestSwitchOptions{closeDuringConfig: true})
	job := configBackupJob{TargetIP: "127.0.0.1", Port: port, Driver: "aruba_aoss", Username: "backup", AuthType: "password", Password: "example-password", HostKeySHA256: fingerprint}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, failure := collectConfigBackup(ctx, job)
	if failure == nil || failure.code != "connection_closed" {
		t.Fatalf("expected connection_closed, got %+v", failure)
	}
}

func TestBackupCommandRejectionOnlyChecksResponseStart(t *testing.T) {
	if !backupCommandRejected("% Invalid input\n") {
		t.Fatal("command error was not recognized")
	}
	if backupCommandRejected("Current configuration:\nerror: a legitimate banner line\n") {
		t.Fatal("configuration body was mistaken for command rejection")
	}
	if !backupCommandRejected("Command authorization failed\n") {
		t.Fatal("AOS-CX authorization rejection was not recognized")
	}
}

func TestBackupHeaderAllowsShortSwitchNotice(t *testing.T) {
	output := "Notice: configuration read is audited\nWarning: credentials expire soon\n\nRunning configuration:\n; JL075A Configuration Editor;\n"
	if !backupHasConfigHeader(output, "Running configuration:") {
		t.Fatal("standard header was rejected after a short switch notice")
	}
	if backupHasConfigHeader(output, "Current configuration:") {
		t.Fatal("accepted another switch OS header")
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
	if !ok || aruba.pagingCommand != "" || aruba.configCommand != "show running-config" {
		t.Fatal("unexpected Aruba adapter")
	}
	cx, ok := backupDriver("aruba_aoscx")
	if !ok || cx.pagingCommand != "no page" || cx.configHeader != "Current configuration:" || cx.needsPrivilegedPrompt {
		t.Fatal("unexpected Aruba AOS-CX adapter")
	}
}
