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
{ "name": "Closet probe", "hostname": "probe-01", "platform": "linux", "version": "0.1.0" }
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

The response is `{ "accepted": true, "count": 1, "observedAt": "..." }`. Empty `hosts` arrays are accepted. The API allows 10,000 hosts per request and a 5 MiB body. It matches devices by MAC address first, then by agent and IP address. For a manual device, discovery writes to `observed*` fields and keeps documented name, hostname, IP, MAC, OS, rack placement, model, and notes intact. Editing an agent-created device makes it a manual record with continued observations. Devices last observed more than 30 minutes ago show as offline. `GET /api/agents/:id/runs` returns recent scan history.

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
