package main

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/ssh"
)

type backupDriverSpec struct {
	pagingCommand         string
	configCommand         string
	configHeader          string
	needsPrivilegedPrompt bool
}

// Keep device commands in reviewed adapters. A server-delivered job cannot
// turn the agent into an arbitrary SSH command runner.
func backupDriver(name string) (backupDriverSpec, bool) {
	switch name {
	case "cisco_ios":
		return backupDriverSpec{"terminal length 0", "show running-config", "Current configuration", true}, true
	case "aruba_aoss":
		return backupDriverSpec{"no page", "show running-config", "Running configuration:", true}, true
	case "aruba_aoscx":
		// AOS-CX permits show running-config from an operator prompt. The
		// session's no page command may require manager rights, in which case
		// the bounded pager fallback below still captures the configuration.
		return backupDriverSpec{"no page", "show running-config", "Current configuration:", false}, true
	default:
		return backupDriverSpec{}, false
	}
}

type backupCollectionError struct {
	code    string
	message string
}

func backupProblem(code, message string) *backupCollectionError {
	return &backupCollectionError{code: code, message: message}
}

var (
	errUntrustedBackupHostKey = errors.New("untrusted backup SSH host key")
	errChangedBackupHostKey   = errors.New("changed backup SSH host key")
	errBackupOutputLimit      = errors.New("backup output exceeded limit")
	errBackupPagination       = errors.New("backup output is paginated")
	backupPromptPattern       = regexp.MustCompile("^[A-Za-z0-9_@./:()~\\[\\]-]{1,160}[#>]$")
	backupANSIPattern         = regexp.MustCompile("\\x1b\\[[0-9;?]*[A-Za-z]")
	backupPagerLinePattern    = regexp.MustCompile(`(?i)^[ \t]*-+[ \t]*more[ \t]*-+(?:,[^\r\n]*)?[ \t]*$`)
	backupPagerMarkerPattern  = regexp.MustCompile(`(?i)-+[ \t]*more[ \t]*-+`)
)

const maxBackupPagerAdvances = 4096

func backupAuthMethods(job configBackupJob) ([]ssh.AuthMethod, *backupCollectionError) {
	if job.Username == "" || len(job.Username) > 120 {
		return nil, backupProblem("invalid_job", "Backup login is incomplete")
	}
	switch job.AuthType {
	case "password":
		if job.Password == "" || len(job.Password) > 1024 {
			return nil, backupProblem("invalid_job", "Backup login is incomplete")
		}
		return []ssh.AuthMethod{ssh.Password(job.Password)}, nil
	case "privateKey":
		if len(job.PrivateKey) == 0 || len(job.PrivateKey) > 16384 || len(job.Passphrase) > 1024 {
			return nil, backupProblem("invalid_job", "Backup key is invalid")
		}
		var signer ssh.Signer
		var err error
		if job.Passphrase == "" {
			signer, err = ssh.ParsePrivateKey([]byte(job.PrivateKey))
		} else {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(job.PrivateKey), []byte(job.Passphrase))
		}
		if err != nil {
			return nil, backupProblem("invalid_job", "Backup key is invalid")
		}
		return []ssh.AuthMethod{ssh.PublicKeys(signer)}, nil
	default:
		return nil, backupProblem("invalid_job", "Backup login method is unsupported")
	}
}

func collectConfigBackup(ctx context.Context, job configBackupJob) ([]byte, string, *backupCollectionError) {
	driver, ok := backupDriver(job.Driver)
	if !ok {
		return nil, "", backupProblem("unsupported_driver", "This switch OS is not supported by the installed agent")
	}
	if job.HostKeySHA256 != "" && (!strings.HasPrefix(job.HostKeySHA256, "SHA256:") || len(job.HostKeySHA256) > 90) {
		return nil, "", backupProblem("invalid_job", "Approved SSH host key is invalid")
	}
	auth := []ssh.AuthMethod(nil)
	if job.HostKeySHA256 != "" {
		var failure *backupCollectionError
		auth, failure = backupAuthMethods(job)
		if failure != nil {
			return nil, "", failure
		}
	}
	var observed string
	sshConfig := &ssh.ClientConfig{
		User:          job.Username,
		Auth:          auth,
		ClientVersion: "SSH-2.0-PatchnestAgent",
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			observed = ssh.FingerprintSHA256(key)
			if job.HostKeySHA256 == "" {
				return errUntrustedBackupHostKey
			}
			if subtle.ConstantTimeCompare([]byte(job.HostKeySHA256), []byte(observed)) != 1 {
				return errChangedBackupHostKey
			}
			return nil
		},
	}
	address := net.JoinHostPort(job.TargetIP, fmt.Sprint(job.Port))
	var dialer net.Dialer
	connection, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, observed, backupProblem("connection_failed", "Switch SSH connection failed")
	}
	defer connection.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = connection.SetDeadline(deadline)
	}
	stopClose := context.AfterFunc(ctx, func() { _ = connection.Close() })
	defer stopClose()
	sshConnection, channels, requests, err := ssh.NewClientConn(connection, address, sshConfig)
	if err != nil {
		switch {
		case errors.Is(err, errUntrustedBackupHostKey):
			return nil, observed, backupProblem("host_key_untrusted", "Approve the switch SSH host key before backup")
		case errors.Is(err, errChangedBackupHostKey):
			return nil, observed, backupProblem("host_key_changed", "Switch SSH host key changed; review before backup")
		case ctx.Err() != nil:
			return nil, observed, backupProblem("connection_failed", "Switch SSH connection timed out")
		case observed != "":
			return nil, observed, backupProblem("auth_failed", "Switch rejected backup login")
		default:
			return nil, observed, backupProblem("connection_failed", "Switch SSH handshake failed")
		}
	}
	client := ssh.NewClient(sshConnection, channels, requests)
	defer client.Close()
	session, err := client.NewSession()
	if err != nil {
		return nil, observed, backupProblem("command_failed", "Switch SSH shell could not start")
	}
	defer session.Close()
	stdin, err := session.StdinPipe()
	if err != nil {
		return nil, observed, backupProblem("command_failed", "Switch SSH shell could not start")
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return nil, observed, backupProblem("command_failed", "Switch SSH shell could not start")
	}
	session.Stderr = io.Discard
	if err := session.RequestPty("vt100", 80, 40, ssh.TerminalModes{ssh.ECHO: 0}); err != nil {
		return nil, observed, backupProblem("command_failed", "Switch does not allow an SSH terminal")
	}
	if err := session.Shell(); err != nil {
		return nil, observed, backupProblem("command_failed", "Switch SSH shell could not start")
	}
	conversation := newBackupConversation(stdout, stdin)
	defer conversation.close()
	_, prompt, passwordPrompt, err := conversation.readUntilLogin(ctx, job.Driver == "aruba_aoss")
	if err != nil || passwordPrompt {
		return nil, observed, backupReadProblemAt(err, "login")
	}
	if driver.needsPrivilegedPrompt && strings.HasSuffix(prompt, ">") {
		if err := conversation.send("enable"); err != nil {
			return nil, observed, backupReadProblem(err)
		}
		_, prompt, passwordPrompt, err = conversation.readUntil(ctx, "", true, 64*1024, false)
		if err != nil {
			return nil, observed, backupReadProblemAt(err, "privilege")
		}
		if passwordPrompt {
			if job.EnablePassword == "" || len(job.EnablePassword) > 1024 {
				return nil, observed, backupProblem("privilege_required", "Switch requires an enable password")
			}
			if err := conversation.send(job.EnablePassword); err != nil {
				return nil, observed, backupReadProblem(err)
			}
			_, prompt, _, err = conversation.readUntil(ctx, "", false, 64*1024, false)
			if err != nil {
				return nil, observed, backupReadProblemAt(err, "privilege")
			}
		}
		if !strings.HasSuffix(prompt, "#") {
			return nil, observed, backupProblem("insufficient_privilege", "Switch account cannot enter privileged mode")
		}
	}
	if job.Driver == "aruba_aoscx" && strings.HasSuffix(prompt, ">") {
		// On AOS-CX, enable can enter manager context for an authorized user
		// without a separate password. Operator sessions may still be allowed to
		// read the running configuration, so a denied enable is not fatal.
		if err := conversation.send("enable"); err != nil {
			return nil, observed, backupReadProblem(err)
		}
		_, nextPrompt, passwordPrompt, err := conversation.readUntil(ctx, "", true, 64*1024, false)
		if err != nil {
			return nil, observed, backupReadProblemAt(err, "privilege")
		}
		if passwordPrompt {
			return nil, observed, backupProblem("insufficient_privilege", "Switch requires manager context to read its configuration")
		}
		prompt = nextPrompt
	}
	nextPrompt := prompt
	// AOS-CX no page is a manager command. In operator context, read the
	// configuration with the bounded pager continuation instead.
	if job.Driver != "aruba_aoscx" || strings.HasSuffix(prompt, "#") {
		if err := conversation.send(driver.pagingCommand); err != nil {
			return nil, observed, backupReadProblem(err)
		}
		_, nextPrompt, _, err = conversation.readUntil(ctx, prompt, false, 64*1024, false)
		if err != nil {
			return nil, observed, backupReadProblemAt(err, "paging")
		}
	}
	// Some accounts can read the configuration while command authorization
	// rejects no page. The capture remains bounded and advances known pagers.
	if err := conversation.send(driver.configCommand); err != nil {
		return nil, observed, backupReadProblem(err)
	}
	output, finalPrompt, _, err := conversation.readUntil(ctx, nextPrompt, false, maxConfigBackupBytes+64*1024, true)
	if err != nil {
		return nil, observed, backupReadProblemAt(err, "config")
	}
	if !utf8.ValidString(output) || strings.ContainsRune(output, 0) {
		return nil, observed, backupProblem("invalid_output", "Switch returned invalid configuration text")
	}
	content := stripBackupShell(output, driver.configCommand, finalPrompt)
	if len(content) > maxConfigBackupBytes {
		return nil, observed, backupProblem("output_too_large", "Switch configuration exceeds the backup size limit")
	}
	if backupPagerMarkerPattern.MatchString(content) {
		return nil, observed, backupProblem("pager_stalled", "Switch pagination could not be completed")
	}
	if backupHasTerminalControl(content) {
		return nil, observed, backupProblem("invalid_output", "Switch returned invalid configuration text")
	}
	if backupCommandRejected(content) {
		return nil, observed, backupProblem("command_rejected", "Switch rejected the configuration command")
	}
	if len(strings.TrimSpace(content)) < 20 {
		return nil, observed, backupProblem("incomplete_output", "Switch did not return a complete configuration")
	}
	if !backupHasConfigHeader(content, driver.configHeader) {
		return nil, observed, backupProblem("config_header_missing", "Switch response did not contain the expected configuration header")
	}
	return []byte(content), observed, nil
}

func backupReadProblem(err error) *backupCollectionError {
	switch {
	case errors.Is(err, errBackupOutputLimit):
		return backupProblem("output_too_large", "Switch configuration exceeds the backup size limit")
	case errors.Is(err, errBackupPagination):
		return backupProblem("pager_stalled", "Switch pagination could not be completed")
	case errors.Is(err, context.DeadlineExceeded):
		return backupProblem("prompt_timeout", "Timed out waiting for the switch CLI prompt")
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return backupProblem("connection_closed", "Switch closed the SSH shell before backup completed")
	default:
		var networkError net.Error
		if errors.As(err, &networkError) && networkError.Timeout() {
			return backupProblem("prompt_timeout", "Timed out waiting for the switch CLI prompt")
		}
		return backupProblem("incomplete_output", "Switch did not return a complete configuration")
	}
}

func backupReadProblemAt(err error, stage string) *backupCollectionError {
	problem := backupReadProblem(err)
	if problem.code != "prompt_timeout" {
		return problem
	}
	switch stage {
	case "login":
		return backupProblem("login_prompt_timeout", "Timed out waiting for the switch login prompt")
	case "privilege":
		return backupProblem("privilege_prompt_timeout", "Timed out waiting for the privileged CLI prompt")
	case "paging":
		return backupProblem("paging_prompt_timeout", "Timed out waiting for the switch after the paging command")
	default:
		return backupProblem("config_prompt_timeout", "Timed out waiting for the configuration command to finish")
	}
}

type backupReadChunk struct {
	bytes []byte
	err   error
}

type backupConversation struct {
	input  io.Writer
	chunks chan backupReadChunk
	done   chan struct{}
}

func newBackupConversation(output io.Reader, input io.Writer) *backupConversation {
	conversation := &backupConversation{input: input, chunks: make(chan backupReadChunk, 4), done: make(chan struct{})}
	go func() {
		defer close(conversation.chunks)
		buffer := make([]byte, 4096)
		for {
			count, err := output.Read(buffer)
			if count > 0 {
				chunk := append([]byte(nil), buffer[:count]...)
				select {
				case conversation.chunks <- backupReadChunk{bytes: chunk}:
				case <-conversation.done:
					return
				}
			}
			if err != nil {
				select {
				case conversation.chunks <- backupReadChunk{err: err}:
				case <-conversation.done:
				}
				return
			}
		}
	}()
	return conversation
}

func (conversation *backupConversation) close() { close(conversation.done) }

func (conversation *backupConversation) send(command string) error {
	// A PTY interprets CR as Enter. Sending CRLF can execute an additional
	// empty command on switch CLIs, leaving a stale prompt for the next read.
	_, err := io.WriteString(conversation.input, command+"\r")
	return err
}

func (conversation *backupConversation) readUntilLogin(ctx context.Context, allowAOSSBanner bool) (string, string, bool, error) {
	return conversation.readUntilOptions(ctx, "", false, 64*1024, false, allowAOSSBanner)
}

// readUntil only accepts a prompt at the end of a line. The capture stage is
// bounded independently, so an unexpected command cannot fill agent memory.
// Aruba and Cisco pagers can still appear after a session-level no page command
// (or when that command is unavailable to an operator account). In that case,
// only a documented Space continuation is sent, with a strict page bound.
func (conversation *backupConversation) readUntil(ctx context.Context, expectedPrompt string, passwordAllowed bool, limit int, advancePages bool) (string, string, bool, error) {
	return conversation.readUntilOptions(ctx, expectedPrompt, passwordAllowed, limit, advancePages, false)
}

func (conversation *backupConversation) readUntilOptions(ctx context.Context, expectedPrompt string, passwordAllowed bool, limit int, advancePages bool, allowAOSSBanner bool) (string, string, bool, error) {
	var content strings.Builder
	lastPagerOffset := -1
	pagerAdvances := 0
	bannerContinued := false
	for {
		select {
		case <-ctx.Done():
			if pagerAdvances > 0 {
				return "", "", false, errBackupPagination
			}
			return "", "", false, ctx.Err()
		case chunk, ok := <-conversation.chunks:
			if !ok {
				if pagerAdvances > 0 {
					return "", "", false, errBackupPagination
				}
				if ctx.Err() != nil {
					return "", "", false, ctx.Err()
				}
				return "", "", false, io.ErrUnexpectedEOF
			}
			if chunk.err != nil {
				if pagerAdvances > 0 {
					return "", "", false, errBackupPagination
				}
				if ctx.Err() != nil {
					return "", "", false, ctx.Err()
				}
				return "", "", false, chunk.err
			}
			if content.Len()+len(chunk.bytes) > limit {
				return "", "", false, errBackupOutputLimit
			}
			content.Write(chunk.bytes)
			tail := content.String()
			if len(tail) > 2048 {
				tail = tail[len(tail)-2048:]
			}
			lineStart := strings.LastIndexAny(tail, "\r\n") + 1
			lastLine := backupANSIPattern.ReplaceAllString(tail[lineStart:], "")
			lastLine = strings.TrimSpace(lastLine)
			if backupPagerLinePattern.MatchString(lastLine) {
				pagerOffset := content.Len() - len(tail) + lineStart
				if pagerOffset != lastPagerOffset {
					if !advancePages || pagerAdvances >= maxBackupPagerAdvances {
						return "", "", false, errBackupPagination
					}
					if _, err := io.WriteString(conversation.input, " "); err != nil {
						return "", "", false, err
					}
					lastPagerOffset = pagerOffset
					pagerAdvances++
				}
				continue
			}
			if passwordAllowed && strings.EqualFold(lastLine, "Password:") {
				return content.String(), "", true, nil
			}
			if backupPromptPattern.MatchString(lastLine) && (expectedPrompt == "" || lastLine == expectedPrompt) {
				return content.String(), lastLine, false, nil
			}
			// AOS-S can pause after its SSH login banner until a key is pressed.
			// Only the exact documented prompt, only at login, and only once is
			// answered. Never respond to arbitrary terminal text.
			bannerLine := lastLine
			if bannerLine == "" {
				// Some firmware terminates the banner line before pausing.
				beforeNewline := strings.TrimRight(tail, "\r\n")
				bannerLine = strings.TrimSpace(backupANSIPattern.ReplaceAllString(beforeNewline[strings.LastIndexAny(beforeNewline, "\r\n")+1:], ""))
			}
			if allowAOSSBanner && !bannerContinued && strings.EqualFold(strings.TrimSuffix(bannerLine, "."), "Press any key to continue") {
				if _, err := io.WriteString(conversation.input, "\r"); err != nil {
					return "", "", false, err
				}
				bannerContinued = true
				// The login banner can be cleared without a newline. Discard it so
				// the next prompt is recognized even if it starts on the same line.
				content.Reset()
			}
		}
	}
}

func stripBackupShell(output, command, prompt string) string {
	clean := backupANSIPattern.ReplaceAllString(output, "")
	clean = strings.ReplaceAll(clean, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	lines := strings.Split(clean, "\n")
	// Pager prompts are display controls, never part of the configuration.
	// AOS-S uses "-- MORE --" while AOS-CX appends instructions after it.
	withoutPager := lines[:0]
	for _, line := range lines {
		if !backupPagerLinePattern.MatchString(strings.TrimSpace(line)) {
			withoutPager = append(withoutPager, line)
		}
	}
	lines = withoutPager
	for len(lines) > 0 && strings.TrimSpace(lines[0]) == "" {
		lines = lines[1:]
	}
	if len(lines) > 0 && strings.TrimSpace(lines[0]) == command {
		lines = lines[1:]
	}
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == prompt {
		lines = lines[:len(lines)-1]
	}
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	return strings.Join(lines, "\n") + "\n"
}

func backupCommandRejected(output string) bool {
	// Rejection messages occur at the start of a command response. Configs may
	// legitimately contain a banner or comment with these words later on.
	for _, line := range strings.Split(output, "\n") {
		line = strings.ToLower(strings.TrimSpace(line))
		if line == "" || line == "building configuration..." {
			continue
		}
		for _, prefix := range []string{"% invalid", "% error", "% unknown", "% ambiguous", "invalid input", "invalid command", "unknown command", "unrecognized command", "command not found", "command authorization failed", "command not authorized", "access denied", "access is denied", "permission denied", "authorization denied", "you are not authorized", "not authorized", "not permitted", "insufficient privilege", "authorization failed", "error:"} {
			if strings.HasPrefix(line, prefix) {
				return true
			}
		}
		return false
	}
	return false
}

func backupHasConfigHeader(output, header string) bool {
	// Allow a short switch notice before the standard header without scanning
	// arbitrary configuration text for a coincidental match.
	if len(output) > 4096 {
		output = output[:4096]
	}
	for index, line := range strings.SplitN(output, "\n", 17) {
		if index == 16 {
			break
		}
		if strings.HasPrefix(strings.TrimSpace(line), header) {
			return true
		}
	}
	return false
}

func backupHasTerminalControl(output string) bool {
	for _, character := range output {
		if character < 32 && character != '\n' && character != '\t' || character == 127 {
			return true
		}
	}
	return false
}
