# Patchnest

**Know where every device and cable lives.** Patchnest is a free, open source workspace for rack elevations, device inventory, cable paths, VLANs, power estimates, service notes, and local network discovery.

It is an early, self-hosted product for homelabs and small infrastructure teams. The web app and API run on Node.js with SQLite. A small Go agent runs inside an explicitly configured Windows or Linux network and reports observed hosts back to the API.

![License: MIT](https://img.shields.io/badge/license-MIT-A9ED76) ![Status: early release](https://img.shields.io/badge/status-early%20release-7CD5D7)

## What works today

- **Rack elevations:** Create sites, floors, rooms, and racks; place devices by rack unit; see capacity and estimated power draw. The API prevents overlapping or out-of-range placements.
- **Device inventory:** Track physical metadata, IP/MAC, VLAN, ports, status, notes, and service history. Search and filter devices in the web app.
- **Cable paths:** Document the two devices and ports at each end of a labeled cable.
- **Network plan:** Record VLAN IDs, subnets, gateways, sites, and notes.
- **Local discovery:** Run a small Windows or Linux collector on chosen private CIDRs. It uses bounded TCP probes, reverse DNS, and the local neighbor table, then sends observations over an authenticated outbound connection. Manually entered names, models, rack placement, and notes survive later observations.
- **Switch discovery:** Configure each agent's SNMP targets in the web app. SNMP v1/v2c/v3 can collect system identity, interfaces, LLDP/CDP neighbors, and bridge forwarding tables, depending on what the switch exposes. View reported topology and MAC-to-port records without overwriting manually documented cables.
- **Agent management:** Install from guided Linux or Windows setup, see each agent's version and configuration in the web app, and choose automatic updates or a specific official release. Each installation controls whether remote updates are allowed.
- **Data portability:** Export the visible workspace as JSON. Sample records are clearly labeled as demo data.

Switch discovery depends on device MIB support and read-only SNMP access. Neighbor reports and learned MAC entries are observations; they do not prove a physical cable path. Floor plans, QR labels, multi-tenant access, and automated reconciliation are future work.

## Quick start

Requires Node.js **24.12+** and npm. No separate database server or frontend build is needed.

```sh
git clone https://github.com/drakkcoil/Patchnest.git
cd Patchnest
cp .env.example .env
# Edit .env: set separate, long random values for all three secrets.
npm install
npm run dev
```

Open **http://127.0.0.1:4100**. Enter the value of `PATCHNEST_ADMIN_TOKEN` from your `.env` file. The token is kept in the browser tab's session storage.

To explore with clearly labeled sample records, add `PATCHNEST_DEMO=1` to `.env` before starting. Run `npm run demo:clear` to remove those records. Patchnest stores SQLite data at `./data/patchnest.sqlite` by default.

### Connect from another machine

The API binds to `127.0.0.1` by default. For an agent on another machine, set `HOST=0.0.0.0` and keep `PATCHNEST_ADMIN_TOKEN` configured. Put a trusted TLS reverse proxy in front of the API and set the agent's `server_url` to its HTTPS origin. Do not expose port 4100 directly to the internet. The agent uses a separate bootstrap key for first enrollment and a per-agent token afterward. Set `PATCHNEST_CREDENTIAL_KEY` to a stable, separate secret to encrypt SNMP credentials stored by the server.

See [API setup](apps/api/README.md) and [agent setup](agent/README.md) for configuration, endpoints, installers, and scan limits.

### Install a network agent

Open the **Agents** page in Patchnest for the installer links. On Windows, run the matching `Patchnest-Agent-Setup-amd64.exe` or `Patchnest-Agent-Setup-arm64.exe` from the [latest release](https://github.com/drakkcoil/Patchnest/releases/latest). The setup wizard collects the Patchnest URL, allowed network ranges, agent name, scan interval, and first-use bootstrap key. On Linux, download and run `install-linux.sh` from the same release with `sudo`; it guides you through those settings and installs a systemd service.

Once enrolled, the Agents page shows reported platform, version, authorized networks, scan interval, and update status. Choose **Automatic updates** or request a specific release there. The installed agent checks periodically and only applies a newer official release when local remote updates are enabled. Release binaries are checked against `SHA256SUMS` before replacement. See [agent setup](agent/README.md) for offline installation, reconfiguration, and service details.

## Agent builds

With Go 1.24+ installed:

```sh
cd agent
go test ./...
./build.sh
```

The build script creates Windows and Linux binaries for amd64 and arm64 in `agent/dist/`. Linux systemd and Windows Task Scheduler installers live in [`agent/deploy`](agent/deploy). GitHub Actions tests the agent on both platforms, builds the Windows setup wizard, and attaches installers, binaries, and checksums to tagged releases.

After enrollment, open **Agents → Configure** in the web app. Add a switch management IPv4 address, choose its SNMP version and read-only credentials, then turn on the system, interface, LLDP, CDP, and forwarding-table collectors you need. The management address must be within a CIDR allowed by the agent's local config; add a `/32` there for a separate management subnet. Results and poll errors appear in the agent's topology panel after its next scan.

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

The agent scans only configured IPv4 CIDRs, caps the total address count and concurrency, and does not inspect traffic, collect files, or run commands remotely. SNMP polling uses only credentials and targets explicitly configured for that agent. Public CIDRs require an explicit agent setting. Remote updates require local opt-in and use fixed official release URLs with SHA-256 verification. The API stores hashes of agent tokens and encrypts SNMP credentials with `PATCHNEST_CREDENTIAL_KEY`; an administrator can revoke a token by deleting the agent. Read and write inventory endpoints require the admin token when it is configured; a non-loopback API bind refuses to start without one.

The browser uses the administrator token for API requests. Keep Patchnest behind HTTPS and restrict who can reach it. Back up the SQLite database and keep `.env`, agent `config.json`, and agent state files private. Review the [agent's limits](agent/README.md#limits-and-privacy) before scanning a network.

## Contributing

Issues and pull requests are welcome. Please run `npm test` for API changes and `go test ./...` in `agent/` for collector changes. Keep new capabilities usable without a paid service.

Patchnest is independently developed and is not affiliated with RackTrace. Licensed under [MIT](LICENSE).
