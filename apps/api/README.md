# Patchnest API

The API stores rack inventory in SQLite and accepts observations from enrolled network agents. It runs on Node.js 24.12 or newer.

## Run locally

From the repository root:

```sh
npm install
PATCHNEST_BOOTSTRAP_KEY='replace-with-a-long-random-value' npm run dev -w apps/api
```

The API listens on `127.0.0.1:4100` by default. Set `HOST=0.0.0.0` to accept connections from agents elsewhere on the LAN. `PATCHNEST_ADMIN_TOKEN` is required for any non-loopback listen address. Put TLS in front of the API when accessing it across machines. The buildless `apps/web` app is served by the API on the same origin.

| Variable | Purpose |
| --- | --- |
| `PORT` | Listen port; default `4100` |
| `HOST` | Listen address; default `127.0.0.1` |
| `PATCHNEST_DB_PATH` | SQLite file; default `<repo>/data/patchnest.sqlite`, independent of working directory |
| `PATCHNEST_BOOTSTRAP_KEY` | Required to enroll agents; enrollment is disabled when unset |
| `PATCHNEST_ADMIN_TOKEN` | When set, read and inventory mutation APIs require `Authorization: Bearer <token>` |
| `PATCHNEST_CREDENTIAL_KEY` | At least 32 random characters; encrypts SNMP credentials in SQLite. Keep it stable and back it up separately. Required before saving discovery settings. |
| `PATCHNEST_DEMO=1` | Add labeled demo records at startup |

Agent tokens are random and only their SHA-256 hashes are stored in SQLite. Remove an agent with `DELETE /api/agents/:id` to revoke its token.

## API

`GET /api/health` returns `{ "status": "ok", "time": "..." }`. `GET /api/auth/check` returns `{ "authenticated": true, "required": true|false }`; if an admin token is configured, send it as a Bearer token or the check returns 401. Agent enrollment and observations use their own credentials and do not need the admin token.

`GET /api/summary` returns counts and power/space totals:

```json
{
  "devices": { "total": 9, "online": 9, "offline": 0, "unknown": 0 },
  "agents": { "total": 0, "online": 0 },
  "racks": { "total": 2, "occupiedUnits": 12, "totalUnits": 66 },
  "cables": { "total": 6 },
  "vlans": { "total": 4 },
  "power": { "drawWatts": 2783, "capacityWatts": 9000 },
  "demoRecords": 9,
  "lastScanAt": null
}
```

The resources `racks`, `devices`, `cables`, `vlans`, and `service-logs` support `GET /api/<resource>` (returns `{items,total}`), `GET /api/<resource>/:id`, `POST /api/<resource>` (returns the created item with status 201), and `DELETE /api/<resource>/:id` (status 204). All except `service-logs` support `PATCH /api/<resource>/:id` and return the updated item. Service logs are immutable; add a new entry to correct one. Lists accept `q`, `source`, `limit`, and `offset`. Devices additionally accept `rackId`, `type`, and `status`; service logs accept `deviceId`.

Device fields are `name`, `hostname`, `ip`, `mac`, `vendor`, `model`, `serial`, `os`, `type`, `status`, `rackId`, `vlanId`, `rackUnit`, `rackHeightU`, `powerDrawWatts`, and `notes`. The API also returns discovery `ports`, `services`, `source`, `agentId`, `observedByAgent`, `observedIp`, `observedMac`, `observedHostname`, `observedOs`, and timestamps. Rack fields are `name`, `site`, `floor`, `room`, `heightU`, `powerCapacityWatts`, and `notes`. Cable fields are `fromDeviceId`, `fromPort`, `toDeviceId`, `toPort`, `label`, `type`, `color`, and `notes`. VLAN fields are `number`, `name`, `subnet`, `gateway`, `site`, and `notes`. Service log fields are `deviceId`, `title`, `details`, `performedAt`, and `nextDueAt`.

Rack positions are one based; a device occupies `rackUnit` through `rackUnit + rackHeightU - 1`. The API rejects positions outside the rack or overlapping existing devices.

## Agent enrollment and ingest

Register once with `POST /api/agents/register`, an `X-Bootstrap-Key` header, and a body such as:

```json
{ "name": "Closet probe", "hostname": "probe-01", "platform": "linux", "version": "0.2.0" }
```

The response is `{ "agentId": "...", "token": "..." }`. Store the token securely on the agent host. Send observations to `POST /api/agents/:agentId/observations` with `Authorization: Bearer <token>`:

```json
{
  "observedAt": "2026-11-28T15:00:00.000Z",
  "hosts": [
    { "ip": "192.168.1.12", "mac": "00:11:22:33:44:55", "hostname": "switch-01", "ports": [22, 443], "services": ["ssh", "https"] }
  ]
}
```

The response is `{ "accepted": true, "count": 1, "switchCount": 0, "observedAt": "..." }`. Empty `hosts` arrays are accepted. The API allows 10,000 hosts per request and a 5 MiB body. It matches devices by MAC address first, then by agent and IP address. For a manual device, discovery writes to `observed*` fields and keeps documented name, hostname, IP, MAC, OS, rack placement, model, and notes intact. Editing an agent-created device makes it a manual record with continued observations. Devices last observed more than 30 minutes ago show as offline. `GET /api/agents/:id/runs` returns recent scan history, including switch counts.

## Agent status and updates

An enrolled agent reports details to `POST /api/agents/:id/status` with its own bearer token. Example:

```json
{
  "version": "0.3.0", "os": "linux", "arch": "amd64", "hostname": "probe-01",
  "installType": "systemd", "networks": ["192.168.1.0/24"], "scanInterval": "15m0s",
  "updateCheckInterval": "2m0s",
  "updateEnabled": true, "updateState": "idle"
}
```

`installType` is `systemd`, `windows-task`, or `manual`. `updateState` is `idle`, `downloading`, `applying`, `succeeded`, or `failed`; a failed update can include `updateError`. The API records server-side heartbeat and update timestamps. Administrator `GET /api/agents` and `GET /api/agents/:id` include these details, configured networks, and update policy. Tokens and local config paths are never returned.

Administrators can list official complete stable releases with `GET /api/agent-releases`. A release is listed only after all Linux and Windows agent binaries, both Windows setup installers, and `SHA256SUMS` are uploaded to the official [Patchnest GitHub releases](https://github.com/drakkcoil/Patchnest/releases). The catalog is cached for ten minutes when populated and 30 seconds when empty; failed fetches are cached for 30 seconds. The GitHub request has a six-second timeout.

Use `PATCH /api/agents/:id/update` with an admin bearer token to set the policy. `{"autoUpdate":true,"desiredVersion":null}` tracks the newest listed stable release. `{"autoUpdate":false,"desiredVersion":"0.3.0"}` requests and pins a specific listed release. `{"autoUpdate":false,"desiredVersion":null}` turns updates off and clears a pin. Versions are plain `X.Y.Z`, without a leading `v`. Arbitrary download URLs and unlisted releases are rejected.

The agent polls `GET /api/agents/:id/update` with its own bearer token and receives `{ "desiredVersion": "0.3.0" }` or `null`. It constructs download URLs under the fixed official repository and verifies the matching `SHA256SUMS` entry before replacing its binary. The local `allow_remote_updates` setting must also be enabled; this is a separate control from the server policy. The agent reports its configured update check interval. A long scan can delay a check.

## SNMP discovery settings and switch topology

An administrator can configure each agent in the Agents page or with `GET` and `PATCH /api/agents/:id/config`. `PATCH` accepts a full `snmp` object and optional `revision`; a stale revision returns 409. Each target has a stable `id` assigned on first save. For example:

```json
{
  "revision": 0,
  "snmp": {
    "enabled": true,
    "targets": [{
      "host": "192.168.1.2", "port": 161, "version": "3",
      "username": "readonly", "securityLevel": "authPriv",
      "authProtocol": "SHA256", "authPassword": "replace-with-passphrase",
      "privProtocol": "AES", "privPassword": "replace-with-passphrase",
      "timeoutMs": 1000, "retries": 1,
      "collect": { "system": true, "interfaces": true, "lldp": true, "cdp": true, "fdb": true }
    }]
  }
}
```

Versions `1`, `2c`, and `3` are accepted. Versions 1 and 2c require `community`; version 3 supports `noAuthNoPriv`, `authNoPriv`, and `authPriv`. Authentication protocols are `MD5`, `SHA`, `SHA224`, `SHA256`, `SHA384`, and `SHA512`; privacy protocols are `DES`, `AES`, `AES192`, `AES256`, `AES192C`, and `AES256C`. MD5, DES, and SNMP v1/v2c are for legacy equipment; prefer SNMPv3 with authentication and privacy where available. Target addresses must be IPv4. The agent additionally limits targets to its locally approved CIDRs. A configuration can contain at most 32 targets.

The administrator's `GET` response omits `community`, `authPassword`, and `privPassword`, returning `hasCommunity`, `hasAuthPassword`, and `hasPrivPassword` flags instead. Omitting a secret, or sending an empty string, during a `PATCH` preserves its existing value for the same target `id` and version. The matching agent uses its own bearer token on `GET /api/agents/:id/config` to receive the full configuration over HTTPS. An agent token cannot modify settings or read another agent's settings. Credentials are encrypted with AES-256-GCM in SQLite using `PATCHNEST_CREDENTIAL_KEY`; losing this key makes stored settings unreadable.

Agents can include a `switches` array in observations. Each switch contains `ip`, optional `systemName` and `systemDescription`, interface rows (`ifIndex`, name, alias, status, speed), LLDP/CDP neighbors (local and remote port identity), and MAC forwarding table entries (`mac`, `bridgePort`, optional `ifIndex` and `vlan`). A failed poll can include `error`; partial data can include `warnings`. The API bounds array sizes and redacts configured credentials from diagnostics. `GET /api/agents/:id/topology` returns the latest switch snapshots with their `observedAt` timestamp and poll diagnostics. Removing a configured target also removes its latest snapshot.

## Demo data

```sh
npm run seed:demo -w apps/api
npm run demo:clear -w apps/api
```

Demo records carry `source: "demo"`, can be filtered in list APIs, and can be removed without deleting manual or agent records. `PATCHNEST_DEMO=1` seeds the same records at startup.

## Verify

```sh
npm test -w apps/api
```
