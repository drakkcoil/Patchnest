# Patchnest

**Know where every device and cable lives.** Patchnest is a free, open source workspace for rack elevations, device inventory, cable paths, VLANs, power estimates, service notes, and local network discovery.

It is an early, self-hosted product for homelabs and small infrastructure teams. The web app and API run on Node.js with SQLite. A small Go agent runs inside an explicitly configured Windows or Linux network and reports observed hosts back to the API.

![License: AGPLv3](https://img.shields.io/badge/license-AGPLv3-A9ED76) ![Status: early release](https://img.shields.io/badge/status-early%20release-7CD5D7)

See screenshots and a feature tour at **[patchnest.io](https://patchnest.io)**.

## What works today

- **Rack studio:** Create sites, floors, rooms, and racks; place devices and common rack accessories by rack unit in a visual elevation. Accessory presets include cable managers and can be named and sized before placement. See capacity, estimated power draw, and documented cable paths. The API prevents overlapping or out-of-range placements.
- **Device inventory:** Track physical metadata, IP/MAC, VLAN, ports, status, notes, and service history. Search and filter devices in the web app.
- **Cable paths:** See an automatically built map of observed switch neighbors and possible endpoints. When a neighbor report names both devices and both ports, that cable is saved without duplicating an existing connection. A cable reported by the switches at both ends is saved once, even when they spell the ports differently (for example `Gi1/0/2` and `GigabitEthernet1/0/2 Interface`). Delete any cable, including one the agent saved; that port pair is not created again on the next scan. Trace saved connections in a separate interactive diagram with port labels and cable details.
- **Topology:** View documented connections on one page and filter the map by device type, configured subnet or agent scan range, and VLAN. Unassigned devices match a VLAN by its documented subnet; links stay visible only when both endpoints match. Drag devices into place and the layout is saved for each site view and shared with the workspace. Zoom with the mouse wheel or the zoom controls, drag the background to pan, switch to full screen for a larger view, nudge devices with the arrow keys, and export the current map as a vector PDF.
- **Health map:** See every monitored device as one tile on a heatmap, colored by status and shaded by how recently discovery saw it. Group the map by VLAN, site, type, or rack; highlight offline or silent devices; and hover a tile for its details or click it to open the device. A health score, the devices that need attention, last-seen freshness, and collector heartbeats sit beside the map, which refreshes every minute.
- **Network plan:** Record VLAN IDs, subnets, gateways, sites, and notes. Each VLAN shows how many devices at its site have an address inside its subnet.
- **Local discovery:** Run a small Windows or Linux collector across multiple private IPv4 subnets, CIDRs, or explicit address ranges. Configure its scan scope in the web app after enrollment, including subnets documented for different VLANs; the running service picks up changes without reinstalling. It rotates through large scopes in bounded scan batches, uses TCP probes, reverse DNS, and the local neighbor table, then sends observations over an authenticated outbound connection. Manually entered names, models, rack placement, and notes survive later observations.
- **SNMP discovery:** Give each agent up to four ordered SNMP credential profiles in the web app, and it can query devices found during its normal authorized scan. Specific switch targets remain available for devices missed by the scan or needing separate credentials. SNMP v1/v2c/v3 can collect device hostnames and identity, interfaces, LLDP/CDP neighbors, and bridge forwarding tables, depending on what the device exposes. Discovered identity appears in inventory, while a per-device display name override stays in place across later scans. A switch reached at both its main and out-of-band management addresses appears once, matched by serial number. The Cables page maps observed port connections and saves a cable when both ends and both ports are known, without duplicating or overwriting a connection that is already documented. When a switch reports its ports' MAU types, the map labels a link as copper, fiber or DAC, and the saved cable gets that type.
- **Agent management:** Enroll a Windows or Linux agent at each site with that site's key, configure its private network scan scope in the web app, see its applied settings and version, and choose automatic updates or a specific official release. Each installation controls whether remote updates are allowed, and on Windows the Installed Apps entry follows the version the agent is running.
- **Workspaces and sites:** Private hosting uses one workspace with as many sites as needed. Managed hosting can separate customer workspaces, members, inventory, and site-bound agents in one deployment.
- **Administrator sign-in:** Create the first local account with a one-time server token, then sign in with a password and an HttpOnly browser session. Add an authenticator app or passkeys from account settings. Once you add a passkey, signing in with your password also asks for the passkey. Microsoft Entra ID and LDAP are optional providers.
- **HTTPS and certificates:** The app and API use HTTPS from first setup. Platform administrators can install a certificate in Settings or configure automatic Let's Encrypt issuance and renewal for a public domain. Agents can trust a private CA without disabling certificate checks.
- **Data portability:** Export the visible workspace as JSON. Sample records are clearly labeled as demo data.

SNMP discovery depends on device MIB support and read-only access. LLDP/CDP reports provide observed adjacency, though a physical path may pass through patch panels. Learned MAC entries can indicate a possible endpoint on a port, but do not prove a direct cable. Rack accessories are saved as inventory records and appear in Devices. They currently occupy at least 1U; vertical 0U accessories and shared shelf positions are not modeled. Floor plans and QR labels are future work.

## Quick start

Requires Node.js **24.12+** and npm. No separate database server or frontend build is needed.

```sh
git clone https://github.com/drakkcoil/Patchnest.git
cd Patchnest
cp .env.example .env
# Edit .env: set separate long random secrets for the admin token,
# default-site bootstrap key, and credential key (at least 32 characters).
npm install
npm run dev
```

Open **https://127.0.0.1:4100**. Patchnest creates a persistent, self-signed bootstrap certificate for the first local visit; your browser will warn until you trust that certificate or configure one signed by a trusted authority. At first setup, enter `PATCHNEST_ADMIN_TOKEN` from `.env` and choose a local administrator username and password. The token is used to create that account; subsequent browser visits use account sign-in and an HttpOnly, Secure session cookie. In Settings, you can edit your local profile, change your password, add an authenticator app, and add passkeys. Save one-time recovery codes separately. Keep `PATCHNEST_CREDENTIAL_KEY` stable so existing authenticator secrets, saved SNMP credentials, and configuration backups remain readable.

`PATCHNEST_BOOTSTRAP_KEY` is separate. In private hosting, it enrolls agents into the default site. For additional sites, create a site and use its enrollment key. Managed multi-tenant hosting accepts site keys only. Once enrolled, each agent has its own token. Once a local administrator exists or an SSO provider is configured, the admin bearer token no longer opens the dashboard API by default. Existing token-based integrations can opt back in with `PATCHNEST_ENABLE_LEGACY_TOKEN_AUTH=1`; that mode bypasses account MFA, so use it only during a planned migration.

To explore with clearly labeled sample records, add `PATCHNEST_DEMO=1` to `.env` before starting. Run `npm run demo:clear` to remove those records. Patchnest stores SQLite data at `./data/patchnest.sqlite` by default.

### Private or managed hosting

`PATCHNEST_TENANCY_MODE=private` is the default. It keeps one workspace and lets you create multiple sites from the web app. Deploy one agent at each site that needs network discovery, using the enrollment key shown when that site is created or rotated. The key can enroll more than one agent until you rotate it; rotation does not revoke agents that already have their own tokens. Existing inventory and old free-text site labels are migrated into the default workspace and site records.

Set `PATCHNEST_TENANCY_MODE=managed` before onboarding customers to enable separate workspaces in one deployment. The first local account becomes the platform administrator and can create customer workspaces. Workspace owners can create sites and one-use invitations; invited people can create a local account or join after Entra/LDAP sign-in. A signed-in user can select only workspaces where they have membership, and the API scopes inventory and agents to the selected workspace. Managed agent enrollment accepts site keys only. A database containing multiple workspaces cannot start in private mode, which prevents accidentally hiding customer data.

Managed mode currently uses one server-wide Entra configuration and one LDAP directory configuration. Customer access is granted through workspace invitations. The SQLite database and encryption key are shared across workspaces, so back up and protect the whole deployment as one service.

### Connect from another machine

The API binds to `127.0.0.1` by default and requires `PATCHNEST_ADMIN_TOKEN` for every startup. Set `PATCHNEST_PUBLIC_ORIGIN` to the exact public HTTPS origin (for example, `https://patchnest.example.com`), then open **Settings → HTTPS** as the platform administrator to install a PEM certificate and private key or configure automatic Let's Encrypt certificates. Route public port 443 to Patchnest's HTTPS listener. If a reverse proxy is used, keep TLS on its connection to Patchnest too; do not expose an unencrypted backend. Keep `HOST=127.0.0.1` when the proxy runs on the same machine. If the proxy runs elsewhere, bind the API to a reachable address and restrict direct access to its port. Set `PATCHNEST_TRUST_PROXY` to the proxy's exact source IP or CIDR so login throttling uses client addresses; leave it unset without a proxy. Set each agent's `server_url` to the public HTTPS origin. The public origin contains no path or trailing slash.

**After upgrading from an HTTP release**, update the reverse proxy's upstream to `https://127.0.0.1:4100` (or your configured host and port), and configure it to verify Patchnest's backend certificate using its issuing CA or the exported public certificate for a self-signed setup. Preserve the public `Host` header and use the public hostname for upstream TLS certificate verification. An upstream still using `http://` cannot speak to Patchnest's HTTPS listener and may show 502 errors on API requests. If only one action fails, check that request's path and the proxy error log before changing the shared upstream. See the upstream TLS settings for [NGINX](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) or [Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy).

Let's Encrypt HTTP-01 validation needs a public DNS name and inbound port 80. Patchnest serves only the ACME challenge there; other HTTP requests redirect to HTTPS. Let's Encrypt cannot issue a certificate for `localhost` or a private-only host name. For a private deployment, install a certificate from your own trusted CA in Settings and configure each agent to trust that CA. If you use Patchnest's self-signed bootstrap certificate for a small private deployment, set `PATCHNEST_PUBLIC_ORIGIN` to the HTTPS hostname or IP that agents will use before starting the server, and bind `HOST` to a reachable interface or use a TLS-protected proxy. A signed-in user can download the active public certificate from **Agents → Download agent** and select that PEM in the Windows installer's CA certificate field (or provide it to the Linux installer). Verify its fingerprint through a trusted channel before trusting it. Replacing or regenerating a self-signed certificate requires updating that PEM on remote agents.

### Optional sign-in providers

Local account sign-in works without a directory or identity provider. To enable **Microsoft Entra ID**, set `PATCHNEST_ENTRA_TENANT_ID`, `PATCHNEST_ENTRA_CLIENT_ID`, `PATCHNEST_ENTRA_CLIENT_SECRET`, and `PATCHNEST_ENTRA_ALLOWED_OBJECT_IDS` in `.env`. The last value is a comma-separated allowlist of user object IDs, not group IDs. Configure the Entra app registration's redirect URI as your exact `PATCHNEST_PUBLIC_ORIGIN` plus `/api/auth/entra/callback`. Patchnest accepts users from the configured tenant only when their object ID is on that allowlist.

To enable **LDAP**, set the `PATCHNEST_LDAP_*` variables shown in [.env.example](.env.example): server URL, service bind DN and password, user base DN, and allowed group DN. Use `ldaps://` or `ldap://` with `PATCHNEST_LDAP_STARTTLS=1`; plain LDAP is rejected. The optional CA file path must be absolute. Set the user and group attribute names if your directory differs from the defaults.

Passkeys require a browser secure context. Use HTTPS for every deployment and keep the browser address consistent with `PATCHNEST_PUBLIC_ORIGIN` because passkeys are bound to that origin.

See [API setup](apps/api/README.md) and [agent setup](agent/README.md) for configuration, endpoints, installers, and scan limits.

### Install a network agent

Create the destination site in Patchnest and copy its enrollment key when it is shown. Open **Agents** and use the **Download the agent** section to download a Windows installer or the Linux installer and binary for your machine. On Windows, run the matching x64 or ARM64 setup program. Its wizard collects the Patchnest URL, allowed network scope, agent name, scan interval, and site enrollment key. Scope entries can mix CIDRs such as `10.1.0.0/16`, inclusive IPv4 ranges such as `10.1.5.10-10.1.5.50`, and individual addresses such as `10.1.5.60`. Large scopes are scanned in rotating batches of up to 1,024 addresses by default. If Patchnest uses its self-signed certificate, download the public certificate from the same page and select its PEM file with the installer's **Browse** control on the **Secure connection** step. On Linux, run `install-linux.sh` with `sudo`; it guides you through those settings and installs a systemd service. Deploy an agent on a host at each site whose networks you want to discover.

If Windows enrollment fails because the server address was mistyped, rerun setup with the correct HTTPS URL and the site's enrollment key. An unfinished installation is reconfigured rather than treated as an enrolled agent. For an existing enrolled agent, entering a new server URL or selecting a new PEM certificate updates that setting while other saved settings stay in place; a server change requires the site key to enroll with the new address.

Windows installer 0.5.2 can show **Installation Aborted** after its log says the agent is installed and the Windows service is running. The service may be active, but setup stopped before writing the uninstaller and Installed Apps entry. Check the service or agent status, then rerun installer 0.5.3 or later to finish Windows registration.

Linux hosts can also fetch the installer with `wget` from the [latest release](https://github.com/drakkcoil/Patchnest/releases/latest):

```sh
wget -O install-linux.sh https://github.com/drakkcoil/Patchnest/releases/latest/download/install-linux.sh
wget -O SHA256SUMS https://github.com/drakkcoil/Patchnest/releases/latest/download/SHA256SUMS
awk '$2 == "install-linux.sh" { print }' SHA256SUMS | sha256sum -c - && sudo bash ./install-linux.sh
```

The guided installer downloads and verifies the matching agent binary. This path requires `curl` and `sha256sum` on the Linux host. For a host without `curl`, the [agent guide](agent/README.md#install-on-linux-systemd) shows how to fetch the installer, matching binary, and checksums with `wget`, verify both files, and install from the local binary. The same local-binary path works with files downloaded from the web app.

Once enrolled, the Agents page shows reported platform, version, active networks, scan interval, and update status. Open **Configure** to add or remove private subnet scopes for this agent; the Windows service and Linux service check for changes on their regular update interval (two minutes by default) and start a scan when idle, without an installer run. Choose **Automatic updates** or request a specific release there. The installed agent checks periodically and only applies a newer official release when local remote updates are enabled. Release binaries are checked against `SHA256SUMS` before replacement. See [agent setup](agent/README.md) for offline installation, reconfiguration, and service details.

## Agent builds

With Go 1.24+ installed:

```sh
cd agent
go test ./...
./build.sh
```

The build script creates Windows and Linux binaries for amd64 and arm64 in `agent/dist/`. Linux systemd and Windows service installers live in [`agent/deploy`](agent/deploy). GitHub Actions tests the agent on both platforms, builds the Windows setup wizard, and attaches installers, binaries, the project license, and checksums to tagged releases.

After enrollment, open **Agents → Configure** in the web app. Add the private subnets or ranges the agent should scan, including a separate entry for each reachable VLAN subnet. Add a `/32` for a management address outside those subnets. A VLAN ID alone does not make its subnet reachable: the agent host needs a route to that subnet, and one agent per segment may still be useful for local MAC visibility. Then enable SNMP discovery and automatic device probing, and add a read-only credential profile. Add up to four profiles when devices use different credentials; the agent tries them in order on hosts found by its normal scan. System, interface, LLDP, CDP, and forwarding-table collection can be set for each profile. Specific switch targets are optional overrides for nonresponsive devices or devices needing different credentials. Every queried address must be inside the agent's active CIDRs or ranges. Older installed agents need an update before they can use web-managed scan scopes or automatic SNMP polling. Results and poll errors appear in the agent's topology panel after its next scan. Make, model, serial, firmware, and location appear when a device's MIB exposes them. The **Cables** page builds an observed connection map from reported neighbors and tentative MAC table associations. **Agent activity** shows configuration delivery, SNMP poll outcomes, report uploads, and recent failures. A green heartbeat shows that the service can check in; use activity and report history to verify discovery itself.

### Switch configuration backups (v0.6)

The **Backups** page collects running configurations from selected switches through a site agent. Create a site-scoped SSH credential profile, then configure one switch or select up to 100 discovered switches at once, review each suggested operating system, and assign the profile. A profile supplies SSH credentials and port; each switch's operating system selects its command adapter. The management IPs must be reachable from that agent and inside its authorized networks. Patchnest checks each switch's SSH host-key fingerprint first; compare the pending fingerprints with trusted records before approving selected keys together. Backup credentials are not used until their key is approved. Once approved, use **Run now** or the scheduled interval. The page shows the last attempt, last successful backup, history, and configuration differences. Supported command adapters are Cisco IOS/IOS-XE, Aruba AOS-S, Aruba AOS-CX (agent v0.6.1 or later), and HPE Comware 7 (agent v0.6.4 or later). Other switch families are reported as unsupported until a tested adapter is available.

Backups are opt-in and run separately from SNMP discovery. The agent performs only the adapter's fixed read commands; it does not accept arbitrary commands from the web app or restore configurations to switches. Snapshot contents can include passwords, hashes, and keys. Patchnest encrypts stored backups with `PATCHNEST_CREDENTIAL_KEY`, restricts backup administration and raw downloads to signed-in workspace owners, and records access in a separate audit trail. Keep the database and credential key backed up together. Managed-hosting operators who control the server and its key can decrypt stored backups.

Removing a site agent keeps existing backup history visible. Assign another agent at the same site to resume collection. Removing a switch's backup setup deletes its snapshots.

## Project layout

```text
apps/web/       Buildless responsive web UI
apps/api/       Fastify API, SQLite schema, validation, and tests
agent/          Go network collector, tests, installers, and build script
```

## Development

```sh
npm run build       # Type-check and compile the API
npm test            # API integration tests
node --check apps/web/app.js
```

The web UI is served directly from `apps/web`, so refresh the browser after changing its HTML, CSS, or JavaScript. `npm run dev` builds and starts the API without a file watcher, which also works in synced folders. Restart it after API changes.

## Security and privacy

The agent scans only configured IPv4 CIDRs and explicit ranges, caps addresses scanned per pass and concurrency, and does not inspect traffic. Web-managed settings may expand an enrolled agent's scan to private/local IPv4 networks it can reach; public IPv4 scopes remain local-only and require an explicit agent setting. Automatic SNMP polling uses explicitly configured credential profiles only on hosts found inside the active scan scope; specific targets are also bounded by that scope. Opt-in switch backups use fixed read commands over SSH only on selected addresses inside that same scope, after the switch host key is approved. Remote binary updates require local opt-in and use fixed official release URLs with SHA-256 verification. The API stores hashes of agent tokens and encrypts SNMP credentials, SSH credentials, switch backups, and local authenticator secrets with `PATCHNEST_CREDENTIAL_KEY`; an administrator can revoke an agent token by deleting the agent. Inventory endpoints require an authenticated browser session after local setup or when SSO is configured. Before either, the administrator token continues to authorize existing API clients; the optional legacy bearer mode can preserve that behavior afterward. Backup administration and raw backup access require a named, signed-in workspace owner.

Keep Patchnest's HTTPS endpoint restricted to the users and agents who need it. Back up the SQLite database and the TLS certificate directory; keep `.env`, private keys, agent `config.json`, and agent state files private. Save local account recovery codes separately. Review the [agent's limits](agent/README.md#limits-and-privacy) before scanning a network.

## Contributing

Issues and pull requests are welcome. Please run `npm test` for API changes and `go test ./...` in `agent/` for collector changes. Keep new capabilities usable without a paid service.

## License

Patchnest is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). Modified versions served over a network must offer their users the corresponding source, as described in section 13 of the license. Earlier tagged releases retain the license under which they were published. The vendored [SimpleWebAuthn browser bundle](apps/web/vendor/simplewebauthn-LICENSE.md) and the agent's [third-party dependencies](agent/THIRD_PARTY_NOTICES.txt) retain their own licenses.
