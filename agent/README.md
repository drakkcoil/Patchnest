# Patchnest network agent

The agent discovers responding devices on explicitly configured IPv4 networks and sends observations to a Patchnest API. It runs on Windows and Linux and needs no inbound port or administrator privileges during normal operation. SNMP support uses [GoSNMP](https://github.com/gosnmp/gosnmp) v1.47.0.

It attempts TCP connections to a small configured port list. A successful connection or refusal marks an address as responsive. It also reads the local ARP/neighbor table for MAC addresses; this can identify devices whose TCP ports are filtered. Reverse DNS supplies a hostname when available. Service labels are guesses based on open port numbers, not banner or credential checks. Devices that block all probes and do not appear in the neighbor table may be absent from a scan.

When enabled in the web app, the agent also polls explicitly listed switches over SNMP. It reads the system and interface MIBs, LLDP and Cisco CDP neighbor tables, and standard bridge forwarding tables. SNMP polling uses read requests only.

## Build

Install Go 1.24 or later. From this directory:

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

## Configure switch discovery in the web app

After the agent registers, open **Agents**, select it, and enable SNMP discovery. Add each switch by its management IPv4 address. Each target can use SNMPv1, v2c, or v3, an alternate UDP port, a request timeout, retries, and an SNMPv3 context name. For v1/v2c, supply a community string. For v3, choose `noAuthNoPriv`, `authNoPriv`, or `authPriv` with the matching username, authentication password, and privacy password. Supported authentication algorithms are MD5, SHA, SHA224, SHA256, SHA384, and SHA512. Privacy options are DES, AES, AES192, AES256, AES192C, and AES256C. Prefer v3 with authentication and privacy where the switch supports it; older versions and algorithms are available for legacy equipment.

The System, Interfaces, LLDP, CDP, and Forwarding table switches are independent for each target. LLDP/CDP are read from the switch's SNMP MIBs; the agent does not sniff link-layer packets. Interface and bridge port indices are joined to place neighbors and learned MAC addresses on switch ports. If a switch has no Q-BRIDGE forwarding table, the agent tries BRIDGE-MIB. A shared filtering database may prevent assigning a unique VLAN to a learned MAC, so such entries omit the VLAN.

The agent fetches the latest settings from `GET /api/agents/<agentId>/config` using its own token before each scan. Credentials stay in memory and are never written to the agent's state file. If the API cannot provide settings, TCP host discovery continues. SNMP errors and truncated tables are included as target diagnostics in the web app.

The web app cannot expand the agent's locally authorized scope: each management IP must lie in a CIDR in `networks` in the local `config.json`. Add a management `/32` there for a switch outside the ordinary discovery subnet. The existing private/local address policy applies unless the local `allow_public_cidrs` option is enabled. SNMP is limited to 32 targets, four concurrent polls, 30 seconds per switch, bounded table walks, and a bounded report size. A switch that does not expose a requested MIB may return partial data.

The API contract is:

```text
POST /api/agents/register
X-Bootstrap-Key: <bootstrap key>
{"name":"Office LAN","platform":"linux","hostname":"agent-host","version":"0.2.0"}

GET /api/agents/<agentId>/config
Authorization: Bearer <agent token>
{"revision":1,"snmp":{"enabled":true,"targets":[{"id":"...","host":"192.168.1.2","port":161,"version":"3","username":"operator","securityLevel":"authPriv","authProtocol":"SHA256","authPassword":"...","privProtocol":"AES","privPassword":"...","timeoutMs":1000,"retries":1,"collect":{"system":true,"interfaces":true,"lldp":true,"cdp":true,"fdb":true}}]}}

POST /api/agents/<agentId>/observations
Authorization: Bearer <agent token>
{"observedAt":"2026-11-28T12:00:00Z","hosts":[{"ip":"192.168.1.10","mac":"aa:bb:cc:dd:ee:ff","hostname":"switch.local","ports":[80,443],"services":["http","https"]}],"switches":[{"ip":"192.168.1.2","systemName":"core-switch","interfaces":[],"neighbors":[],"fdb":[]}]}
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

The agent sends IP addresses, MAC addresses when locally visible, reverse DNS names, and lists of open TCP ports with port-based service guesses. When SNMP is enabled, it also sends switch system names and descriptions, interface metadata, LLDP/CDP neighbor identities and addresses, and forwarding-table MAC/port/VLAN mappings. It does not inspect traffic, open interactive device sessions, collect files, or run remote commands. A network separated by a router may not expose MAC addresses to this agent. Install one agent on each segment where MAC coverage matters.
