# Patchnest API

The API stores rack inventory in SQLite and accepts observations from enrolled network agents. It runs on Node.js 24.12 or newer.

## Run locally

From the repository root:

```sh
npm install
cp .env.example .env
# Set separate long random values for the admin token, agent bootstrap key,
# and credential key before starting.
npm run dev
```

The API listens with HTTPS on `127.0.0.1:4100` by default and serves the buildless `apps/web` app on the same origin. Open `https://127.0.0.1:4100`, enter the configured admin token once to create the first local administrator, then use that account to sign in. A persistent self-signed certificate supports initial setup; replace or trust it before regular use. Local accounts can edit their profile, change their password, add an authenticator app, and add passkeys. The browser uses an HttpOnly, Secure session cookie after sign-in.

For access from another machine, set `PATCHNEST_PUBLIC_ORIGIN` to the exact HTTPS browser origin and configure a trusted certificate in **Settings → HTTPS**. Route public port 443 to Patchnest's HTTPS listener. If a reverse proxy is used, preserve TLS on its connection to Patchnest: after upgrading from an HTTP release, change its upstream scheme from `http://` to `https://`, and enable upstream certificate verification with the issuing CA or the exported public self-signed certificate. Keep `HOST=127.0.0.1` if the proxy runs on the API host. If the proxy runs elsewhere, bind the API to a reachable address and restrict direct access to its port. Set `PATCHNEST_TRUST_PROXY` to the proxy's exact source IP or CIDR so login throttling uses the forwarded client address. Leave it unset without a proxy; never trust all forwarded addresses on an exposed API. `PATCHNEST_ADMIN_TOKEN` is required for every startup, including loopback development. A non-loopback bind also requires `PATCHNEST_PUBLIC_ORIGIN`.

| Variable | Purpose |
| --- | --- |
| `PORT` | Listen port; default `4100` |
| `HOST` | Listen address; default `127.0.0.1` |
| `PATCHNEST_TLS_DIR` | Persistent certificate and ACME account directory; default `<repo>/data/tls`. Back it up and keep private keys readable only by the service account. |
| `PATCHNEST_TLS_CERT_FILE`, `PATCHNEST_TLS_KEY_FILE` | Optional matching PEM certificate chain and private key for the first start. A platform administrator can later replace them in Settings. |
| `PATCHNEST_ACME_HTTP_HOST`, `PATCHNEST_ACME_HTTP_PORT` | Let's Encrypt HTTP-01 challenge listener; defaults `0.0.0.0:80`. Forward public port 80 here if a reverse proxy or container is used. |
| `PATCHNEST_DB_PATH` | SQLite file; default `<repo>/data/patchnest.sqlite`, independent of working directory |
| `PATCHNEST_TENANCY_MODE` | `private` (default) for one workspace; `managed` for separate customer workspaces. A database with multiple workspaces refuses to start in private mode. |
| `PATCHNEST_BOOTSTRAP_KEY` | In private mode, enrolls agents into the default site. Other sites and all managed workspaces use site enrollment keys. |
| `PATCHNEST_ADMIN_TOKEN` | Long random token required at startup and used for first local administrator setup. Before local setup and without SSO, existing token-based API access remains available. After setup or when SSO is configured, bearer access is disabled unless legacy mode is enabled. |
| `PATCHNEST_CREDENTIAL_KEY` | At least 32 random characters; encrypts SNMP/SSH credentials, switch configuration backups, and local TOTP secrets in SQLite. Keep it stable and back it up separately. Required for authenticator setup and saving discovery settings. |
| `PATCHNEST_CONFIG_BACKUP_MAX_VERSIONS` | Maximum changed snapshots per switch; default 100 (1–1,000). |
| `PATCHNEST_CONFIG_BACKUP_RETENTION_DAYS` | Snapshot age limit in days; default 365 (1–3,650). The latest successful snapshot is retained. |
| `PATCHNEST_CONFIG_BACKUP_JOB_DAYS` | Completed backup job retention in days; default 90, also capped at 200 per target. |
| `PATCHNEST_CONFIG_BACKUP_AUDIT_DAYS` | Backup audit retention in days; default 730, minimum 365. |
| `PATCHNEST_PUBLIC_ORIGIN` | Exact HTTPS browser origin, such as `https://patchnest.example.com` or local `https://127.0.0.1:4100`. No path, query, or trailing slash. Required for a non-loopback bind. |
| `PATCHNEST_TRUST_PROXY` | Optional exact source IP or CIDR of your reverse proxy (for example, `127.0.0.1` when it runs on the same host). Enables per-client login throttling from forwarded addresses. Leave unset without a proxy; do not trust all clients. |
| `PATCHNEST_ENABLE_LEGACY_TOKEN_AUTH=1` | Re-enables admin bearer-token access after local setup or alongside SSO for older API clients. This bypasses account MFA; leave unset unless needed during migration. |
| `PATCHNEST_DEMO=1` | Add labeled demo records at startup |

The agent bootstrap key is independent of the admin token. Each enrolled agent receives a random token; only its SHA-256 hash is stored in SQLite. Remove an agent with `DELETE /api/agents/:id` to revoke that token.

### HTTPS certificates

Patchnest always serves the app and API over HTTPS. For first setup it generates a persistent self-signed certificate, suitable for a local bootstrap visit only. Trust that certificate locally or install a trusted one before connecting remote browsers or agents. A platform administrator can open **Settings → HTTPS** to paste a PEM certificate chain and matching private key. Patchnest validates the pair and switches the live TLS context without a restart. The private key is never returned by the settings API.

For automatic Let's Encrypt certificates, first set `PATCHNEST_PUBLIC_ORIGIN` to the public HTTPS name and arrange for public ports 443 and 80 to reach Patchnest. Port 443 carries the app and API. Port 80 serves only the HTTP-01 challenge and redirects ordinary GET/HEAD traffic to HTTPS; it never serves account or inventory data. If the service cannot bind privileged port 80, set `PATCHNEST_ACME_HTTP_PORT` to an unprivileged local port and forward public port 80 to it. The name must resolve publicly to this deployment and match the configured public origin. Let's Encrypt cannot issue certificates for `localhost` or private-only host names; use a certificate from your own trusted CA for those. The browser asks for explicit acceptance of the Let's Encrypt subscriber agreement before requesting a certificate. Patchnest renews managed certificates automatically and shows issuance/renewal status in Settings.

`GET /api/server/tls` returns the active mode, public origin, certificate subject, issuer, validity dates, fingerprint, DNS names, and Let's Encrypt status. A signed-in platform administrator can `PUT /api/server/tls` with `{ "mode": "manual", "certificatePem": "...", "privateKeyPem": "..." }` to install a certificate, or `{ "mode": "letsencrypt", "domain": "patchnest.example.com", "email": "admin@example.com", "termsAgreed": true }` to start issuance. Let's Encrypt requests return 202 while issuance runs; `POST /api/server/tls/renew` requests a renewal. These endpoints require the normal same-origin browser session and do not accept an agent token. Any signed-in workspace user can call `GET /api/settings/tls/trust` for the public certificate fingerprint and `GET /api/settings/tls/certificate` to download the active public leaf certificate PEM for agent trust. The download never contains a private key. For private PKI, agents should normally trust the issuing CA rather than a renewable leaf certificate.

### Workspaces and sites

Private mode has one workspace and can have many sites. Managed mode starts with a platform administrator created during first local setup. That administrator can create customer workspaces; each workspace has its own sites, members, inventory, and agents. Existing rack/VLAN site labels are migrated into site records. Keep `PATCHNEST_TENANCY_MODE=managed` after adding a second workspace.

`GET /api/tenancy/context` returns the hosting mode, workspaces available to the signed-in user, the selected workspace, sites, and management capabilities. Managed requests use `X-Patchnest-Tenant-ID: <workspace-id>` to select one of those workspaces. The header is a selector, not proof of access: the API checks current membership on every request. Inventory, summaries, and agent lists can be filtered with `?siteId=<site-id>`. Records returned by the API include `siteId`; rack, device, and VLAN forms can set it when creating records. References to racks, devices, or agents in another workspace are rejected.

Workspace owners can `POST /api/sites` with `{ "name": "Toronto", "location": "..." }`, `PATCH` or `DELETE /api/sites/:id`, and rotate a site's key with `POST /api/sites/:id/enrollment-key`. Creation and rotation return the enrollment key once. It remains usable for multiple agents until rotation; already enrolled agent tokens remain valid. In managed mode, a platform administrator can `POST /api/tenants` with `{ "name": "Customer" }`; the response includes the workspace, its first site, and that site's enrollment key. Agents enroll with the site key in the existing `X-Bootstrap-Key` header and receive `tenantId`, `siteId`, and `siteName` with their agent token. Managed mode rejects the global bootstrap key.

Workspace owners can create one-use, 24-hour invitations with `POST /api/tenants/:id/invites` and list active invitations with `GET /api/tenants/:id/invites`. An invited person can create a local account with `POST /api/auth/local/join` (`code`, `username`, `password`) or, after Entra/LDAP sign-in, join with `POST /api/auth/invites/accept` (`code`). Membership can be listed and managed through `/api/tenants/:id/members`. Entra and LDAP identities receive no managed workspace access until membership is granted. The Entra and LDAP provider configurations are server-wide in this version; workspace membership controls which customer data each account can access.

### Optional Microsoft Entra ID

Set all four variables to enable one tenant and a specific list of allowed people:

| Variable | Value |
| --- | --- |
| `PATCHNEST_ENTRA_TENANT_ID` | Tenant GUID |
| `PATCHNEST_ENTRA_CLIENT_ID` | Application (client) GUID |
| `PATCHNEST_ENTRA_CLIENT_SECRET` | Application client secret |
| `PATCHNEST_ENTRA_ALLOWED_OBJECT_IDS` | Comma-separated Entra **user object IDs** (GUIDs); at least one is required |

Register the redirect URI as the exact `PATCHNEST_PUBLIC_ORIGIN` plus `/api/auth/entra/callback`. For example, `https://patchnest.example.com/api/auth/entra/callback`. The provider checks the tenant and user object ID; an email address or group membership alone does not grant access. HTTPS is required everywhere, including localhost.

### Optional LDAP

Any nonempty `PATCHNEST_LDAP_*` setting enables LDAP configuration validation. Supply the URL, service bind credentials, search base, and allowed group:

| Variable | Value |
| --- | --- |
| `PATCHNEST_LDAP_URL` | `ldaps://host:636`, or `ldap://host:389` with `PATCHNEST_LDAP_STARTTLS=1` |
| `PATCHNEST_LDAP_STARTTLS` | `1` for `ldap://`; `0` or unset for `ldaps://` |
| `PATCHNEST_LDAP_BIND_DN` | Service account distinguished name used to search users |
| `PATCHNEST_LDAP_BIND_PASSWORD` | Service account password |
| `PATCHNEST_LDAP_USER_BASE_DN` | Distinguished name below which users are searched |
| `PATCHNEST_LDAP_ALLOWED_GROUP_DN` | Distinguished name of the group allowed to sign in |
| `PATCHNEST_LDAP_USER_ATTRIBUTE` | Login attribute; default `uid` |
| `PATCHNEST_LDAP_GROUP_MEMBER_ATTRIBUTE` | Group member attribute; default `member` (`memberUid` is supported) |
| `PATCHNEST_LDAP_DISPLAY_NAME_ATTRIBUTE` | Display name attribute; default `displayName` |
| `PATCHNEST_LDAP_EMAIL_ATTRIBUTE` | Email attribute; default `mail` |
| `PATCHNEST_LDAP_TLS_CA_FILE` | Optional absolute path to a trusted directory CA certificate |

The directory connection must be TLS-protected; the API rejects cleartext LDAP. A user must authenticate with their own password and be present in the configured allowed group. Configure the optional attribute names to match your directory schema.

## API

`GET /api/health` returns `{ "status": "ok", "time": "..." }`. `GET /api/auth/options` tells the browser whether first-time setup is required and which sign-in methods are configured. `GET /api/auth/check` checks the current signed-in browser session. Agent enrollment and observations use their own credentials and do not need an administrator session.

The first local account requires the configured admin token plus a username and password of at least 12 characters. Passwords are stored as scrypt hashes. Signed-in local users can `PATCH /api/auth/profile` with `displayName` and optional `email`, or `POST /api/auth/local/password` with `currentPassword` and `newPassword`. Password changes revoke the account's other sessions. SSO profile and password changes stay with the identity provider. An enabled authenticator uses six-digit, 30-second TOTP codes. Setup shows a QR code, generated on the server, along with the setup key and `otpauth://` link; save the one-time recovery codes when they are shown. `PATCHNEST_CREDENTIAL_KEY` protects the stored TOTP secret. Passkeys require HTTPS and are bound to the configured public origin. When an account has a passkey, a correct password on `POST /api/auth/local/login` returns `{ passkeyRequired: true, optionsJSON, mfaAvailable }` instead of a session; finish with `POST /api/auth/local/passkeys/authentication/verify`. If the account also has an authenticator, `POST /api/auth/local/mfa` with a TOTP or recovery code finishes the same sign-in instead. Without an authenticator, a password alone no longer signs in to an account that has a passkey. Keep the same browser hostname when registering and using a passkey; `localhost` and `127.0.0.1` are distinct origins.

After local setup or when SSO is configured, normal inventory requests use a signed-in session. The original admin bearer token stops authorizing dashboard APIs by default. Set `PATCHNEST_ENABLE_LEGACY_TOKEN_AUTH=1` only while migrating integrations that still need it, because bearer access skips MFA.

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

Device fields are `name`, `nameOverride`, `hostname`, `ip`, `mac`, `vendor`, `model`, `serial`, `os`, `type`, `status`, `rackId`, `vlanId`, `rackUnit`, `rackHeightU`, `powerDrawWatts`, and `notes`. `name` in responses is the effective display name. `PATCH /api/devices/:id` with `{ "nameOverride": "Rack A core" }` sets a persistent label, and `{ "nameOverride": null }` restores the discovered or documented name. The API also returns discovery `ports`, `services`, `source`, `agentId`, `observedByAgent`, `observedIp`, `observedMac`, `observedHostname`, `observedOs`, and timestamps. Rack fields are `name`, `site`, `floor`, `room`, `heightU`, `powerCapacityWatts`, and `notes`. Cable fields are `fromDeviceId`, `fromPort`, `toDeviceId`, `toPort`, `label`, `type`, `color`, and `notes`. VLAN fields are `number`, `name`, `subnet`, `gateway`, `site`, and `notes`. Service log fields are `deviceId`, `title`, `details`, `performedAt`, and `nextDueAt`.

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

The response is `{ "accepted": true, "count": 1, "switchCount": 0, "cablesWired": 0, "observedAt": "..." }`. When an LLDP or CDP neighbor names both devices and both ports, the observation saves that cable. An existing connection on the same ports, in either direction, is left unchanged. Deleting a cable keeps that port pair from being saved again. A learned MAC entry is not saved as a cable. Empty `hosts` arrays are accepted. The API allows 10,000 hosts per request and a 5 MiB body. It matches devices by MAC address first, then by agent and IP address. A device that answers at more than one address, such as a switch with an out-of-band management port, stays one record: records whose SNMP serial number and model match are merged. The kept record uses the address its LLDP/CDP neighbors advertise, and the others are listed in the device's `otherAddresses`. Their cables, map positions and service notes move to the kept record. A cable repeated on both records is removed when the agent saved it or when both copies match. Switch SNMP `sysName` updates the matching discovered device's hostname; a switch target can also create an inventory device when ordinary host probes miss it. LLDP/CDP remote system names can identify devices with matching management IPs. A display name override remains separate from these observations. For a manual device, discovery writes to `observed*` fields and keeps documented name, hostname, IP, MAC, OS, rack placement, model, and notes intact. Editing an agent-created device's documented fields makes it a manual record with continued observations; setting only `nameOverride` leaves discovery active. Device freshness follows the reporting agent's authorized address count, per-scan budget, and scan interval. It allows one full rotation plus scan-runtime margin (at least 30 minutes, capped at seven days). If a healthy agent has not seen a device within that window, the device shows offline. If the agent has not reported for 30 minutes, or its expected rotation exceeds seven days and the last observation is older than that cap, the device shows unknown while retaining `lastSeenAt`. Older agents without scope metadata keep the 30-minute device window. `GET /api/agents/:id/runs` returns recent report batches, including host and switch counts. Agents may send switch and host batches separately so a slow host sweep does not delay topology evidence.

## Agent activity

An enrolled agent can send bounded diagnostic summaries to `POST /api/agents/:id/events` with its own bearer token. The body is `{ "events": [{ "at": "2026-11-28T12:00:00Z", "level": "warning", "code": "switch_poll", "message": "Switch did not respond to SNMP.", "targetIp": "192.168.1.2" }] }`. The server also records configuration delivery, configuration changes, accepted observation batches, and relevant failures, so older agents provide some activity even before upgrading. `GET /api/agents/:id/events?limit=100&offset=0` requires an authenticated workspace session and returns newest-first `{ items, total }`. Each item includes its source category and server receive time. Messages are bounded and scrubbed for credential patterns; credentials and tokens must never be sent as events. Activity is limited to 1,000 entries per agent; entries older than 30 days are pruned when that agent's events are read or written. The Agents page presents this timeline alongside recent report batches to distinguish an online heartbeat from a successful discovery run.

## Agent status and updates

An enrolled agent reports details to `POST /api/agents/:id/status` with its own bearer token. Example:

```json
{
  "version": "0.6.0", "os": "linux", "arch": "amd64", "hostname": "probe-01",
  "installType": "systemd", "networks": ["192.168.1.0/24"], "scanInterval": "15m0s",
  "totalAuthorizedHosts": 254, "maxHosts": 1024,
  "updateCheckInterval": "2m0s",
  "updateEnabled": true, "updateState": "idle"
}
```

`totalAuthorizedHosts` is the unique scannable IPv4 address count after overlapping scopes are merged; `maxHosts` is the per-pass address budget. Both fields are required together when provided. `installType` is `systemd`, `windows-service`, legacy `windows-task`, or `manual`. `updateState` is `idle`, `downloading`, `applying`, `succeeded`, or `failed`; a failed update can include `updateError`. The API records server-side heartbeat and update timestamps. Administrator `GET /api/agents` and `GET /api/agents/:id` include these details, configured networks, computed device freshness, and update policy. Tokens and local config paths are never returned.

Signed-in administrators can list official complete stable releases with `GET /api/agent-releases`. A release is listed only after all Linux and Windows agent binaries, both Windows setup installers, the Linux `install-linux.sh` script, and `SHA256SUMS` are uploaded to the official [Patchnest GitHub releases](https://github.com/drakkcoil/Patchnest/releases). The response includes their fixed official download URLs for the web app. The catalog is cached for ten minutes when populated and 30 seconds when empty; failed fetches are cached for 30 seconds. The GitHub request has a six-second timeout.

Use `PATCH /api/agents/:id/update` with an authenticated administrator session to set the policy. `{"autoUpdate":true,"desiredVersion":null}` tracks the newest listed stable release. `{"autoUpdate":false,"desiredVersion":"0.6.0"}` requests and pins a specific listed release. `{"autoUpdate":false,"desiredVersion":null}` turns updates off and clears a pin. Versions are plain `X.Y.Z`, without a leading `v`. Arbitrary download URLs and unlisted releases are rejected.

The agent polls `GET /api/agents/:id/update` with its own bearer token and receives `{ "desiredVersion": "0.6.0" }` or `null`. It constructs download URLs under the fixed official repository and verifies the matching `SHA256SUMS` entry before replacing its binary. The local `allow_remote_updates` setting must also be enabled; this is a separate control from the server policy. The agent reports its configured update check interval. A long scan can delay a check.

## Agent scan scope and SNMP discovery

An authenticated administrator can configure each agent in the Agents page or with `GET` and `PATCH /api/agents/:id/config`. `PATCH` accepts a full `snmp` object, an optional `discovery` object for web-managed network scope, and optional `revision`; a stale revision returns 409. To scan several reachable VLAN subnets, set `discovery.networks` to a list of private/local IPv4 CIDRs, inclusive ranges, or individual addresses. The agent checks for a new revision on its update interval (two minutes by default), starts a scan when idle, and applies a valid new scope without reinstalling or restarting its Windows or Linux service. Setting `discovery` to `null` restores the installed local scan settings. Optional `ports`, `scanInterval`, and `maxHosts` override their local counterparts when supplied; omitted fields retain local values. For example:

```json
{"revision":0,"discovery":{"networks":["10.1.10.0/24","10.1.20.0/24","10.1.30.10-10.1.30.50"]}}
```

The API and agent both validate web-managed scope. It accepts at most 64 entries, each at most 50 characters, and rejects public IPv4 addresses; public scope remains a local agent setting. `maxHosts` is capped at 4,096 addresses per scan, while larger authorized scopes rotate over later scans. An agent must have IP reachability to a VLAN subnet for its hosts to respond; a VLAN number by itself does not provide a route. A separately placed agent can improve MAC visibility on a segment. The agent reports its active scope and applied configuration revision so a saved change can be distinguished from one it has actually fetched. Older agents continue using their installed scope until updated.

Automatic SNMP discovery uses up to four ordered credential profiles on responsive hosts and authorized LLDP/CDP management addresses. Explicit targets take precedence and are polled every cycle. Profiles and targets receive stable IDs on first save. For example:

```json
{
  "revision": 0,
  "snmp": {
    "enabled": true,
    "autoDiscover": true,
    "discoveryProfiles": [{
      "name": "Site switches", "port": 161, "version": "3",
      "username": "readonly", "securityLevel": "authPriv",
      "authProtocol": "SHA", "authPassword": "replace-with-passphrase",
      "privProtocol": "AES", "privPassword": "replace-with-passphrase",
      "timeoutMs": 1000, "retries": 1,
      "collect": { "system": true, "interfaces": true, "lldp": true, "cdp": true, "fdb": true }
    }],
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

Versions `1`, `2c`, and `3` are accepted. Versions 1 and 2c require `community`; version 3 supports `noAuthNoPriv`, `authNoPriv`, and `authPriv`. Authentication protocols are `MD5`, `SHA`, `SHA224`, `SHA256`, `SHA384`, and `SHA512`; privacy protocols are `DES`, `AES`, `AES192`, `AES256`, `AES192C`, and `AES256C`. MD5, DES, and SNMP v1/v2c are for legacy equipment; prefer SNMPv3 with authentication and privacy where available. `SHA` means SHA-1, while `SHA256` is a separate option. Explicit target addresses must be IPv4. The agent limits all SNMP probes to its active CIDRs, explicit ranges, and individual addresses. A configuration can contain at most 32 explicit targets and four profiles; automatic polling tries up to 32 eligible addresses per cycle and rotates through larger sets.

The administrator's `GET` response omits `community`, `authPassword`, and `privPassword`, returning `hasCommunity`, `hasAuthPassword`, and `hasPrivPassword` flags instead. Omitting a secret, or sending an empty string, during a `PATCH` preserves its existing value for the same profile or target `id` and version. The matching agent uses its own bearer token on `GET /api/agents/:id/config` to receive the full configuration over HTTPS. An agent token cannot modify settings or read another agent's settings. Credentials are encrypted with AES-256-GCM in SQLite using `PATCHNEST_CREDENTIAL_KEY`; losing this key makes stored settings unreadable.

An idle agent can check `GET /api/agents/:id/config?poll=1` without adding a successful delivery event to Agent Activity. A normal scan fetch still records delivery, and configuration fetch failures are logged for either form.

Agents can include a `switches` array of SNMP observations. Each record contains `ip`, optional `systemName` and `systemDescription`, plus vendor, model, serial, sysObjectId, location, contact, and hardware, firmware and software revisions when its MIB supports them. New agents identify automatic records with `discoveryMode: "auto"` and classify devices conservatively; a printer or server with SNMP is not automatically labeled a switch. Interface rows include `ifIndex`, name, alias, MAC, admin and operational state, speed, type, MTU and optional `mauType`, the IANA dot3MauType number of the port's operational medium. LLDP/CDP neighbor rows include local and remote port identity, optional remote port/system descriptions, and optional `localMauType` and `remoteMauType` from the LLDP 802.3 extension; forwarding rows include `mac`, `bridgePort`, optional `ifIndex` and `vlan`. A failed explicit poll can include `error`; partial data can include `warnings`. The API bounds array sizes and redacts configured credentials from diagnostics. `GET /api/agents/:id/topology` returns the latest SNMP snapshots with raw `systemName`, inventory `displayName` when matched, identity fields, `observedAt`, and poll diagnostics. Automatic snapshots survive credential edits, are retained for at most 30 days, and are capped at 4,096 per agent; disabling automatic discovery removes those without explicit targets.

### Switch configuration backups (v0.6)

Backup routes require a named, signed-in workspace owner. Agent bearer tokens cannot manage profiles or read snapshots, and a legacy administrator bearer token does not grant raw backup access. A backup profile belongs to one site and contains an SSH username, port, password or PEM private key, and optional enable password. Secrets are encrypted with a separate purpose-derived AES-256-GCM key based on `PATCHNEST_CREDENTIAL_KEY` and never returned to the browser; the browser receives `hasPassword`, `hasPrivateKey`, and `hasEnablePassword` flags. Keep the key stable and back it up separately from the SQLite database.

| Route | Purpose |
| --- | --- |
| `GET /api/config-backups` (optional `?agentId=<id>`) | List tenant profiles and backup targets, optionally scoped to one agent and its site. |
| `POST /api/config-backups/profiles`, `PATCH/DELETE /api/config-backups/profiles/:id` | Create, edit, or remove a reusable site SSH profile. |
| `POST /api/config-backups/targets`, `PATCH/DELETE /api/config-backups/targets/:id` | Enable a selected switch management IP, choose `cisco_ios`, `aruba_aoss`, `aruba_aoscx`, or `hpe_comware7`, assign a profile, set a 60–10,080 minute interval, and approve its observed host key. Aruba AOS-CX requires agent v0.6.1 or later. HPE Comware 7 requires v0.6.4 or later. |
| `POST /api/config-backups/targets/bulk` | Create 1–100 targets for one site agent and SSH profile. Send `agentId`, `profileId`, an optional `intervalMinutes`, and `targets: [{ ip, driver }]`. Every address must be in that agent's reported scope; duplicate or invalid entries reject the entire batch. Each target waits for its own credential-free SSH host-key probe. The agent must report v0.6.0 or later. |
| `POST /api/config-backups/host-keys/approve` | After reviewing displayed first-seen fingerprints, send `keys: [{ targetId, fingerprint }]` for 1–100 targets. Every fingerprint must exactly match its current pending candidate; a stale, changed-key, or invalid entry rejects the entire batch. Each approval is audited and schedules a capture. Changed SSH keys require individual review. |
| `POST /api/config-backups/targets/:id/run` | Queue an on-demand job without duplicating a pending job. |
| `GET /api/config-backups/targets/:id/snapshots`, `GET /api/config-backups/snapshots/:id` | List changed versions and read a masked preview and difference. |
| `GET /api/config-backups/snapshots/:id/raw` | Download the original configuration; this action is audited. |
| `GET /api/config-backups/audit` | Read the tenant's separate backup audit trail. |

The site agent polls `GET /api/agents/:id/config-backup/jobs?limit=1` using its own bearer token and posts a result to `POST /api/agents/:id/config-backup/jobs/:jobId/result`. Only that agent can claim its jobs. The first job for a switch is an unauthenticated SSH host-key probe; the server omits SSH secrets until an owner confirms the observed SHA-256 fingerprint in the web app. The agent independently checks the target against its current authorized network scope, uses fixed read commands for the selected adapter, and enforces a timeout and 2 MiB output limit. Results are uploaded over HTTPS. A failed capture keeps the last good snapshot and records a specific, fixed description of its failed stage; raw CLI output and agent-supplied error text are never stored as a backup failure message. Unchanged successful captures update the last-success time without creating duplicate snapshots. The server encrypts versioned snapshots at rest and audits capture, preview, and raw-download actions. Configuration restore and arbitrary remote commands are not part of this release.

Deleting an agent leaves its backup targets unassigned and preserves their snapshots. A workspace owner can assign another agent from the same site to resume collection. Deleting the backup target removes its snapshots.

`GET /api/topology/observed` returns a tenant-scoped, site-filterable `{ switches, links, total, linkTotal, truncated }` view for the Cables page. `?siteId=<id>` restricts it to one site. `switches` contains lightweight identity summaries; `links` contains normalized port-to-neighbor evidence. LLDP/CDP links have `confidence: "neighbor"`. A forwarding-table link is emitted only for a uniquely resolved endpoint on a port and has `confidence: "possible"`; a learned MAC does not establish a direct physical cable. Reports of one cable from both switches, or over both LLDP and CDP, are merged into one link. Two reports are the same cable when they join the same two devices and name the same port at either end. Port names are compared after case, interface-type abbreviations (`Gi`, `GE`, `GigabitEthernet`, `Te`, `XGE` and similar) and a trailing ` Interface` are normalized. MAC addresses and free-text descriptions reported in place of a port never decide a match. Each end of a merged link uses the name its own switch reports. Each link carries `cableId`, the documented cable it matches, or `null`. `localMedium`, `remoteMedium` and `medium` are `copper`, `fiber`, `twinax` or `null`. They come from the reported MAU types; `medium` is `null` when the two ends disagree. MAU types that do not name a medium, such as 1000BASE-X, leave it unknown. Stale observations are flagged, and the response is capped at 2,000 links. This endpoint never creates or changes documented cable records. Neighbor links with both ports are saved when an observation is accepted, using the same matching against existing and deleted cables. Accepting an observation also removes agent-saved cables that repeat another cable at the site; cables created or edited by a person are kept. An agent-saved cable takes type `Fiber` for a fiber link, `DAC` for twinax, or `ethernet` otherwise. Its type and port names follow later observations until a person edits it. The Cables page can still prefill a cable for a link that was not saved.

`GET /api/topology/layout` returns `{ scope, positions, updatedAt }` for the Topology page. `scope` is `all` or the site ID passed as `?siteId=<id>`, so each site view keeps its own arrangement. `PUT /api/topology/layout` with `{ siteId?, positions: [{ deviceId, x, y }] }` saves positions. Coordinates are integers from 0 to 50,000, and up to 5,000 positions are accepted per request. Positions are merged into the saved layout. Devices outside the tenant or site are ignored. `DELETE /api/topology/layout?siteId=<id>` clears a view so it is arranged automatically again. Saving or clearing requires workspace write access. Deleting a device removes its saved positions.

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
