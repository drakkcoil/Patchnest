# Patchnest network agent

The agent discovers responding devices on explicitly configured IPv4 networks and sends observations to a Patchnest API. It runs on Windows and Linux and needs no inbound port or administrator privileges during normal operation. SNMP support uses [GoSNMP](https://github.com/gosnmp/gosnmp) v1.47.0.

It attempts TCP connections to a small configured port list. A successful connection or refusal marks an address as responsive. It also reads the local ARP/neighbor table for MAC addresses; this can identify devices whose TCP ports are filtered. Reverse DNS supplies a hostname when available. Service labels are guesses based on open port numbers, not banner or credential checks. Devices that block all probes and do not appear in the neighbor table may be absent from a scan.

When enabled in the web app, the agent polls explicitly listed switches and can automatically try reusable SNMP credential profiles on discovered devices. It reads the system, ENTITY and interface MIBs, LLDP and Cisco CDP neighbor tables, and standard bridge forwarding tables. To tell copper from fiber, it also reads each port's operational MAU type from MAU-MIB and the LLDP IEEE 802.3 extension, when the switch exposes them. SNMP polling uses read requests only.

## Build

Install Go 1.24 or later. From this directory:

```sh
go test ./...
./build.sh
```

`build.sh` creates Linux and Windows binaries for amd64 and arm64 in `dist/`. The binaries use no CGO or external runtime.

GitHub Actions runs the agent tests on Linux and Windows, cross compiles all four binaries, and publishes them as a workflow artifact. Pushing a `v*` tag also creates a GitHub Release containing the binaries and `SHA256SUMS`.

## Configure and run

Copy `config.example.json`, then set `server_url` to your Patchnest HTTPS origin and `networks` to the IPv4 scope you are authorized to scan. Each entry can be a CIDR (`10.1.0.0/16`), an inclusive range (`10.1.5.10-10.1.5.50`), or a single address (`10.1.5.60` or `10.1.5.60/32`); you can mix these in one list. Up to 64 entries of at most 50 characters each are accepted. HTTP is rejected, including on localhost. The agent verifies the server certificate and never disables TLS verification. Publicly trusted certificates, including Let's Encrypt, use the operating system trust store. For a privately issued or self-signed certificate, set `ca_cert_file` to its public PEM certificate path; do not supply a private key. For Patchnest's self-signed bootstrap certificate, a signed-in user can download the public PEM from **Agents → Download agent**. The HTTPS origin must use a hostname or IP covered by that certificate and be reachable from the agent's site. Verify the certificate fingerprint through a trusted channel before installing it. When using private PKI, install the issuing CA certificate so ordinary server certificate renewals do not require agent reconfiguration. The agent accepts private, link-local, and 100.64.0.0/10 IPv4 ranges by default. Public scopes require an explicit `allow_public_cidrs: true`. `max_hosts` is the number of addresses scanned per pass (default 1,024; hard limit 4,096), not the maximum authorized scope. Broad scopes rotate through consecutive batches and resume from a protected cursor across service restarts. A `/16` takes about 64 passes at the default budget; choose explicit ranges when you want only part of it scanned. The maximum concurrency is 128, and each TCP attempt has a bounded timeout.

Create a site in Patchnest, then copy its **site enrollment key** when it is shown on the Sites page. Install an agent on a Windows or Linux host at that site and enter the key during first registration. The key binds new agents to that tenant and site; the agent exchanges it for its own ID and token and stores those, plus the returned site identity, in `state_file`. The site key can enroll more agents until an owner rotates it. Rotation stops new registrations with the old key but does not revoke already enrolled agents; revoke those individually in Patchnest if needed. Later runs use each agent's token and do not need the enrollment key. The server owns the assignment: editing the local state file or status payload cannot move an agent to another site. A privately hosted instance may also use `PATCHNEST_BOOTSTRAP_KEY` to enroll agents into its default site. Managed multi-tenant instances require a site key. Keep the state file private; its token grants write access to that site's observed inventory. The agent requires HTTPS for every API origin and will not follow redirects while sending credentials.

For a local, one-time check:

```sh
cp config.example.json config.json
# Edit server_url and networks in config.json.
read -r -s -p 'Site enrollment key: ' PATCHNEST_BOOTSTRAP_KEY; echo
export PATCHNEST_BOOTSTRAP_KEY
go run . -config config.json -once
unset PATCHNEST_BOOTSTRAP_KEY
```

To keep scanning, omit `-once`. The default interval is 15 minutes. Set `scan_interval`, `dial_timeout`, `concurrency`, `max_hosts`, and `ports` in the JSON config as needed. Use `-check-config` to validate settings without connecting or scanning. Use `-register-only` to enroll and report agent details without waiting for a scan. For compatibility, the environment variable is still named `PATCHNEST_BOOTSTRAP_KEY`, and the config field is `bootstrap_key`; supply the **site enrollment key** as their value. A key in the config requires mode 0600 or 0640 on Linux with a dedicated agent group. The environment variable takes precedence and avoids storing the key. Existing agent state files without site metadata continue to work; the server associates those agents with the migrated default site.

## Change scan networks in the web app

The local `networks` list is the initial scan scope and a fallback if the agent cannot fetch web settings. After enrollment, open **Agents → Configure → Subnets & VLANs** to add or remove private/local IPv4 subnets, inclusive ranges, and individual addresses. You can select subnets documented for the agent's site on the **Networks & VLANs** page. A web-managed list replaces the local list for scans and SNMP address checks; saving it does not edit `config.json`. The running Windows service or Linux service checks for a new revision on its update interval (two minutes by default) and starts a scan when idle, so no installer run or service restart is needed. The Agents page shows the active scope and whether the saved revision has been applied. Switch back to installed settings in the same form to restore the local list.

Web-managed scope may include additional private/local networks beyond those entered during installation. It accepts up to 64 entries, each at most 50 characters, and retains the per-scan `max_hosts` limit (default 1,024; maximum 4,096). Public IPv4 scopes cannot be added from the web app, even when `allow_public_cidrs` permits them in the local file. The agent still needs a route to each subnet; a VLAN ID does not grant IP reachability. Placing an agent on each network can improve local MAC address collection when routing separates VLANs. Older agents need an update to apply web-managed scan scopes.

## Configure SNMP discovery in the web app

After the agent registers, open **Agents**, select it, and enable SNMP discovery. Turn on **Discover devices automatically** and add up to four ordered credential profiles. The agent tries those profiles on responding hosts from its ordinary TCP/ARP sweep and on LLDP/CDP management IPs learned from explicitly configured switches. It stops at the first profile that returns usable SNMP data. A device with no response to the host sweep and no LLDP/CDP management IP hint is not automatically probed. Add a switch as an explicit target by management IPv4 address when it must be polled every cycle or needs its own credentials; explicit targets take precedence over automatic profiles for the same address.

Each profile and explicit target can use SNMPv1, v2c, or v3, an alternate UDP port, a request timeout, retries, and an SNMPv3 context name. For v1/v2c, supply a community string. For v3, choose `noAuthNoPriv`, `authNoPriv`, or `authPriv` with the matching username, authentication password, and privacy password. Supported authentication algorithms are MD5, SHA, SHA224, SHA256, SHA384, and SHA512. Privacy options are DES, AES, AES192, AES256, AES192C, and AES256C. Prefer v3 with authentication and privacy where the device supports it; older versions and algorithms are available for legacy equipment.

The agent queries the switch's SNMP `sysName.0` for its hostname on every target. If it is unavailable and LLDP collection is enabled, it tries the local LLDP system name. The System option also reads `sysDescr`, `sysObjectID`, location and contact, plus ENTITY-MIB chassis manufacturer, model, serial, and hardware, firmware and software revisions. Make, model, and serial remain empty when the switch does not expose them. Interfaces adds port names, aliases, status, speed, type and MTU; LLDP and CDP add local and remote port identities and neighbor descriptions. LLDP/CDP are read from the switch's SNMP MIBs; the agent does not sniff link-layer packets. Interface and bridge port indices are joined to place neighbors and learned MAC addresses on switch ports even when full interface inventory is disabled. If a switch has no Q-BRIDGE forwarding table, the agent tries BRIDGE-MIB. A shared filtering database may prevent assigning a unique VLAN to a learned MAC, so such entries omit the VLAN.

The agent fetches the latest settings from `GET /api/agents/<agentId>/config` using its own token before each scan. It applies a valid web-managed scan scope, polls explicit targets and sends their observations first. It then uploads responding hosts promptly, before starting automatic SNMP probes. Automatic discovery requires a genuine SNMP response before the agent reads tables; failed probes do not create topology rows. Successful results are uploaded separately, and an aggregate activity event reports how many addresses were tried and how many returned usable data. Credentials stay in memory and are never written to the agent's state file. If the API cannot provide settings or the remote scope fails validation, TCP host discovery continues with the installed local settings. SNMP errors and truncated tables on explicit targets are included as diagnostics in the web app. The agent also sends short, structured activity events for scan stages, configuration fetches, switch poll outcomes, and upload failures. The Agents page combines these with server-side events and report history; an online heartbeat alone does not confirm a completed discovery scan. Activity messages do not include SNMP credentials or agent tokens.

Each explicit target or automatically selected management IP must lie in the active scan scope: the web-managed list when configured, otherwise `networks` in local `config.json`. Add a management `/32` for a switch outside ordinary discovery subnets. The private/local address policy applies to web-managed scope; public ranges require local configuration with `allow_public_cidrs`. Explicit SNMP is limited to 32 targets, four concurrent polls, and 30 seconds per target. Automatic SNMP tries at most 32 eligible addresses per cycle with four concurrent polls and a 120-second phase limit; a protected cursor rotates through larger discovered sets across cycles. Each automatic target has a 30-second limit and honors the configured request timeout and retries within that limit. Table walks and report size are bounded. A device that does not expose a requested MIB may return partial data.

## Back up switch running configurations

Version 0.6 adds an opt-in backup worker that is independent of host and SNMP discovery. In **Backups**, a workspace owner creates an SSH access profile for a site, selects one or more discovered switches, reviews their supported operating systems, and assigns the profile. The agent first reads each SSH host-key fingerprint without sending credentials. Compare pending fingerprints with trusted switch records before approving selected keys together in the web app. A changed fingerprint stops later backups until an owner investigates and approves the new key. The agent handles SSH jobs sequentially, in batches of four. When a batch fills, it checks for more work after 10 seconds; otherwise it uses the normal update interval.

The fixed adapters support Cisco IOS/IOS-XE, Aruba AOS-S, Aruba AOS-CX (v0.6.1 or later), and HPE Comware 7 (v0.6.4 or later). Comware 7 reads `display current-configuration` from the SSH user view and follows its pager. Each uses fixed read commands, requests unpaged output when permitted, and advances known CLI pagers within strict limits; the API cannot send an arbitrary command to the agent. AOS-CX accounts need permission to run `show running-config`; its `no page` command may require manager access. The switch management IPv4 address must be inside the agent's currently effective network scope. A backup job has a timeout and a 2 MiB output limit. Credentials are delivered to the assigned agent for a leased job, used in memory, and never stored in its state file or activity log. The agent sends successful captures over HTTPS to Patchnest, where encrypted, versioned snapshots are stored and differences can be reviewed. Failed captures keep the last good snapshot. This feature does not push or restore configurations to switches.

The API contract is:

```text
POST /api/agents/register
X-Bootstrap-Key: <site enrollment key>
{"name":"Office LAN","platform":"linux","hostname":"agent-host","version":"0.6.2"}
{"agentId":"...","token":"...","siteId":"...","siteName":"Toronto","tenantId":"..."}

GET /api/agents/<agentId>/config
Authorization: Bearer <agent token>
{"revision":1,"snmp":{"enabled":true,"autoDiscover":true,"discoveryProfiles":[{"id":"...","name":"Site SNMPv3","port":161,"version":"3","username":"operator","securityLevel":"authPriv","authProtocol":"SHA","authPassword":"...","privProtocol":"AES","privPassword":"...","timeoutMs":1000,"retries":1,"collect":{"system":true,"interfaces":true,"lldp":true,"cdp":true,"fdb":true}}],"targets":[]}}

POST /api/agents/<agentId>/observations
Authorization: Bearer <agent token>
{"observedAt":"2026-11-28T12:00:00Z","hosts":[],"switches":[{"ip":"192.168.1.2","discoveryMode":"auto","deviceType":"switch","systemName":"core-switch","interfaces":[],"neighbors":[],"fdb":[]}]}

POST /api/agents/<agentId>/events
Authorization: Bearer <agent token>
{"events":[{"at":"2026-11-28T12:00:00Z","level":"info","code":"switch_poll","message":"Switch poll completed: hostname found, 24 interfaces, 2 neighbors, 86 MAC entries, 0 warnings.","targetIp":"192.168.1.2"}]}

POST /api/agents/<agentId>/status
Authorization: Bearer <agent token>
{"version":"0.6.2","os":"linux","arch":"amd64","hostname":"agent-host","installType":"systemd","siteId":"...","siteName":"Toronto","tenantId":"...","networks":["192.168.1.0/24"],"scanInterval":"15m0s","totalAuthorizedHosts":254,"maxHosts":1024,"updateCheckInterval":"2m0s","updateEnabled":true,"updateState":"idle"}

GET /api/agents/<agentId>/update
Authorization: Bearer <agent token>
{"desiredVersion":"0.6.2"}
```

## Install on Linux (systemd)

On a systemd host, open **Agents** in Patchnest and use **Download the agent** to save `install-linux.sh`, the binary for your architecture, `LICENSE`, and `SHA256SUMS`. You can also fetch the installer with `wget`:

```sh
wget -O install-linux.sh https://github.com/drakkcoil/Patchnest/releases/latest/download/install-linux.sh
wget -O SHA256SUMS https://github.com/drakkcoil/Patchnest/releases/latest/download/SHA256SUMS
awk '$2 == "install-linux.sh" { print }' SHA256SUMS | sha256sum -c - && sudo bash ./install-linux.sh
```

The last command runs the installer only after its checksum matches. The installer then downloads the matching binary and project license, verifies both against `SHA256SUMS`, and installs a license copy under `/usr/share/doc/patchnest-agent/`; this guided path needs `curl` and `sha256sum` on the host. On ARM64, it selects the ARM64 binary automatically.

For a host with `wget` but no `curl`, download the installer, binary, license, and checksums from one pinned release. Change `v0.6.2` to the version shown on **Agents** when a newer release is available:

```sh
patchnest_arch="$(uname -m)"
case "$patchnest_arch" in
  x86_64) patchnest_arch=amd64 ;;
  aarch64|arm64) patchnest_arch=arm64 ;;
  *) echo 'Unsupported Linux architecture' >&2; false ;;
esac &&
patchnest_base='https://github.com/drakkcoil/Patchnest/releases/download/v0.6.2' &&
wget -O install-linux.sh "$patchnest_base/install-linux.sh" &&
wget -O "patchnest-agent-linux-$patchnest_arch" "$patchnest_base/patchnest-agent-linux-$patchnest_arch" &&
wget -O LICENSE "$patchnest_base/LICENSE" &&
wget -O SHA256SUMS "$patchnest_base/SHA256SUMS" &&
awk -v binary="patchnest-agent-linux-$patchnest_arch" 'NF == 2 && ($2 == "install-linux.sh" || $2 == binary || $2 == "LICENSE") { print; seen[$2]++ } END { if (seen["install-linux.sh"] != 1 || seen[binary] != 1 || seen["LICENSE"] != 1) exit 1 }' SHA256SUMS > patchnest-selected.sha256 &&
sha256sum -c patchnest-selected.sha256 &&
sudo bash ./install-linux.sh "./patchnest-agent-linux-$patchnest_arch"
```

All three checksum checks must pass before the installer runs. If you downloaded the same files from the web app, skip the `wget` lines and run the checksum checks and final install command. Passing a local binary lets the installer run without `curl`. From a repository checkout, use `sudo ./deploy/install-linux.sh` instead.

When no local binary is supplied, the installer downloads the latest official Linux amd64 or arm64 binary and `SHA256SUMS` over HTTPS and verifies the binary. It prompts for the Patchnest HTTPS URL, an optional private CA PEM file, agent name, allowed CIDRs or IPv4 ranges, scan interval, maximum addresses per scan, update check interval, and web-managed update opt-in. If supplied, it stores a service-readable certificate at `/etc/patchnest-agent/server-ca.pem`. It prompts for the site's enrollment key without echoing it, enrolls and reports status immediately, then starts the service. The first network scan runs in the background. For an offline install, pass a local binary and optionally a config: `sudo ./deploy/install-linux.sh ./dist/patchnest-agent-linux-amd64 ./config.json`. Re-running the installer keeps the existing config and enrollment; use `--reconfigure` to edit settings. If the server URL changes, it enrolls with the new server before stopping the existing service.

The agent runs as the unprivileged `patchnest-agent` user. Its config is `/etc/patchnest-agent/config.json`, its token is `/var/lib/patchnest-agent/state.json`, and its executable is `/var/lib/patchnest-agent/bin/patchnest-agent`. The binary directory is writable only by the dedicated agent account and root so a verified update can atomically replace the executable; systemd restarts it. The service sets `PATCHNEST_STATE_FILE` to its protected state path even if the copied config contains a relative `state_file`. For an offline install, keep `LICENSE` beside the installer script so it can install that copy too.

## Install on Windows (service)

Download `Patchnest-Agent-Setup-amd64.exe` (x64) or `Patchnest-Agent-Setup-arm64.exe` (Windows on ARM) from the [latest release](https://github.com/drakkcoil/Patchnest/releases/latest). Run the setup program as an administrator. Its wizard collects the HTTPS server URL, an optional private CA PEM file (choose it with **Browse** or enter its path), allowed CIDRs or inclusive IPv4 ranges, agent name, scan interval, and site enrollment key, and lets you enable web-managed updates. It copies a selected CA certificate to the protected agent data directory. It installs `PatchnestAgent` as an automatically starting Windows service under Local Service, reports status immediately, and starts the first scan in the background. Re-running setup can preserve the existing registration and settings or reconfigure the agent. Windows lists the uninstaller in Installed Apps; it can keep or remove registration data. Setup also registers a `Patchnest Agent version sync` scheduled task that runs as SYSTEM. Each time the service starts, the agent asks this task to copy its version into the Installed Apps entry, so the entry stays current after web-managed updates. The agent account can start the task but cannot change it, and the task accepts only a version number. Agents installed with setup 0.5.10 or earlier lack the task; run setup 0.5.13 or later once on those machines, choosing **Keep existing settings**.

If the first enrollment fails, rerun setup with the corrected HTTPS URL and the site enrollment key. The wizard treats a saved configuration without registration state as unfinished, so it uses the new entries. For an enrolled agent, **Keep existing settings** preserves the scan scope, budget, name, interval, and update preference, while a newly entered server URL or selected PEM certificate replaces its saved value. Changing the server URL requires the site's enrollment key for a new registration. Setup reports the effective URL before enrollment so you can catch a wrong address in the installation log.

Installer 0.5.2 can show **Installation Aborted** even after its log says the Windows service is running. The service may already be active, but setup stopped before writing the uninstaller and Installed Apps entry. Check the agent in Patchnest or run `Get-Service PatchnestAgent`, then rerun installer 0.5.3 or later to complete Windows registration.

For an offline or scripted installation, build or download the matching agent `.exe` and keep `install-windows.ps1` and `LICENSE` beside it. In an elevated PowerShell window:

```powershell
.\deploy\install-windows.ps1 -BinaryPath .\dist\patchnest-agent-windows-amd64.exe -ServerUrl https://patchnest.example -Networks @('192.168.1.0/24')
```

The PowerShell installer creates protected config, state, and executable directories in `ProgramData`, prompts for the site enrollment key, and registers the same service. Windows users can inspect it in the Services app or with `Get-Service PatchnestAgent`. Re-running the script keeps an existing config and token; use `-Reconfigure` to edit settings. The installer migrates an older Patchnest scheduled task to the service. A web-managed binary update alone cannot change the startup method of an existing scheduled task; rerun the Windows installer on that machine to migrate it. To move an existing installation to another tenant or site, remove its saved registration and enroll again with a key from the destination site; then revoke the old agent from the original site in Patchnest.

## Web-managed updates and agent details

The agent reports its version, OS, architecture, hostname, install type, local authorized scope, scan interval, update check interval, and update state to the web app. The API can select an official Patchnest release version for an agent. The local `allow_remote_updates` setting is the final opt-in: it defaults to `false` in a hand-written config, and the installers offer to enable it during setup. Manual runs cannot be updated remotely. SNMP credentials and scan scope are separate from this option.

When enabled, the agent checks for a requested release every `update_check_interval` (default 2 minutes, allowed 30 seconds to 1 hour), independently of the scan interval. It accepts only a numeric `major.minor.patch` version newer than its own, builds the download URLs for the official `drakkcoil/Patchnest` GitHub Release, downloads the binary and `SHA256SUMS` over HTTPS, verifies the SHA-256 digest and reported executable version, then applies the update. The API cannot provide a download URL. The agent reports downloading, applying, success, or failure back to the web app. Failed attempts pause briefly before retrying. On Linux, systemd restarts the replaced executable; on Windows, the updater helper swaps binaries after the service stops and the Service Control Manager restarts it, and the restarted agent updates the version in Installed Apps. The previous binary is retained as `.previous` for recovery.

## Limits and privacy

The agent sends IP addresses, MAC addresses when locally visible, reverse DNS names, and lists of open TCP ports with port-based service guesses. When SNMP is enabled, it also sends switch system names and descriptions, available chassis identity, interface metadata, LLDP/CDP neighbor identities and addresses, and forwarding-table MAC/port/VLAN mappings. LLDP/CDP can reveal observed adjacency for a cable map. Forwarding entries only suggest where a device may be reached and do not confirm a direct physical cable. The agent does not inspect traffic. When a workspace owner enables switch backups, it opens bounded SSH sessions to selected switches and runs only its tested read commands. It does not run arbitrary commands or restore a switch configuration. A network separated by a router may not expose MAC addresses to this agent. Install one agent on each segment where MAC coverage matters.

## License

The Patchnest agent is licensed under [GNU AGPLv3 only](../LICENSE) (`AGPL-3.0-only`). Its Go dependencies retain the licenses listed in [third-party notices](THIRD_PARTY_NOTICES.txt).
