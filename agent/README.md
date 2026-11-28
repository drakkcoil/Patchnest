# Patchnest network agent

The agent discovers responding devices on explicitly configured IPv4 networks and sends observations to a Patchnest API. It runs on Windows and Linux, uses only the Go standard library, and needs no inbound port or administrator privileges during normal operation.

It attempts TCP connections to a small configured port list. A successful connection or refusal marks an address as responsive. It also reads the local ARP/neighbor table for MAC addresses; this can identify devices whose TCP ports are filtered. Reverse DNS supplies a hostname when available. Service labels are guesses based on open port numbers, not banner or credential checks. Devices that block all probes and do not appear in the neighbor table may be absent from a scan.

## Build

Install Go 1.22 or later. From this directory:

```sh
go test ./...
./build.sh
```

`build.sh` creates Linux and Windows binaries for amd64 and arm64 in `dist/`. The binaries use no CGO or external runtime.

GitHub Actions runs the agent tests on Linux and Windows, cross compiles all four binaries, and publishes them as a workflow artifact. Pushing a `v*` tag also creates a GitHub Release containing the binaries and `SHA256SUMS`.

## Configure and run

Copy `config.example.json`, then set `server_url` to your Patchnest API origin and `networks` to CIDRs you are authorized to scan. The agent accepts private, link-local, and 100.64.0.0/10 IPv4 ranges by default. Public CIDRs require an explicit `allow_public_cidrs: true`. A single CIDR and the combined target set cannot exceed `max_hosts` (default 1,024; hard limit 4,096). The maximum concurrency is 128, and each TCP attempt has a bounded timeout.

The API administrator supplies a bootstrap key for first registration. The agent exchanges it for an agent ID and token, then stores those in `state_file`. Later runs use the token and do not need the bootstrap key. Keep the state file private; it grants write access to your network inventory. The agent requires HTTPS for non-local API origins and will not follow redirects while sending credentials.

For a local, one-time check:

```sh
cp config.example.json config.json
# Edit server_url and networks in config.json.
read -r -s -p 'Bootstrap key: ' PATCHNEST_BOOTSTRAP_KEY; echo
export PATCHNEST_BOOTSTRAP_KEY
go run . -config config.json -once
unset PATCHNEST_BOOTSTRAP_KEY
```

To keep scanning, omit `-once`. The default interval is 15 minutes. Set `scan_interval`, `dial_timeout`, `concurrency`, `max_hosts`, and `ports` in the JSON config as needed. The bootstrap key may instead be stored as `bootstrap_key` in the config, but on Linux its mode must be 0600 or 0640 with a dedicated agent group. Environment variable `PATCHNEST_BOOTSTRAP_KEY` takes precedence.

The API contract is:

```text
POST /api/agents/register
X-Bootstrap-Key: <bootstrap key>
{"name":"Office LAN","platform":"linux","hostname":"agent-host","version":"0.1.0"}

POST /api/agents/<agentId>/observations
Authorization: Bearer <agent token>
{"observedAt":"2026-11-28T12:00:00Z","hosts":[{"ip":"192.168.1.10","mac":"aa:bb:cc:dd:ee:ff","hostname":"switch.local","ports":[80,443],"services":["http","https"]}]}
```

## Install on Linux (systemd)

Create a config from `config.example.json` with `state_file` set to `/var/lib/patchnest-agent/state.json`. Build or download the matching Linux binary. Then run:

```sh
sudo ./deploy/install-linux.sh ./dist/patchnest-agent-linux-amd64 ./config.json
```

The installer creates an unprivileged `patchnest-agent` user, prompts for the bootstrap key without echoing it, registers and sends the first observation, then enables the systemd service. It places configuration in `/etc/patchnest-agent/config.json` and the token in `/var/lib/patchnest-agent/state.json`.
The installer and service set `PATCHNEST_STATE_FILE` to that writable state path even if the copied config contains a relative `state_file`.

## Install on Windows (Task Scheduler)

Build or download the matching `.exe`. In an elevated PowerShell window:

```powershell
.\deploy\install-windows.ps1 -BinaryPath .\dist\patchnest-agent-windows-amd64.exe -ServerUrl https://patchnest.example -Networks @('192.168.1.0/24')
```

The installer creates a protected config and state directory in `ProgramData`, prompts for the bootstrap key, registers and scans once, then creates a startup task under Local Service. Windows users can inspect its status in Task Scheduler. Re-running the installer keeps an existing config and token; edit the config directly to change scan settings.

## Limits and privacy

The agent sends IP addresses, MAC addresses when locally visible, reverse DNS names, and lists of open TCP ports with port-based service guesses. It does not inspect traffic, log into devices, collect files, or run remote commands. A network separated by a router may not expose MAC addresses to this agent. Install one agent on each segment where MAC coverage matters.
