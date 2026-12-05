import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PatchnestDatabase } from './db.js';
import type { AuthService } from './auth/routes.js';
import type { TenancyMode, TenancyService } from './tenancy.js';

type Row = Record<string, unknown>;
type Sql = string | number | null;
type Input = Record<string, unknown>;
type BackupSecrets = { password?: string; privateKey?: string; passphrase?: string; enablePassword?: string };

const backupDrivers = {
  cisco_ios: { label: 'Cisco IOS/IOS XE', minimumPatch: 0 },
  aruba_aoss: { label: 'Aruba AOS-S', minimumPatch: 0 },
  aruba_aoscx: { label: 'Aruba AOS-CX', minimumPatch: 1 },
  hpe_comware7: { label: 'HPE Comware 7', minimumPatch: 4 },
} as const;
type BackupDriver = keyof typeof backupDrivers;
const drivers = Object.keys(backupDrivers) as BackupDriver[];
const maxConfigBytes = 2 * 1024 * 1024;
const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{32,64}$/;
const leaseExpiredMessage = 'The agent did not finish the backup before its lease expired.';
const errorDescriptions: Record<string, string> = {
  host_key_untrusted: 'SSH host key needs approval before credentials can be used.',
  host_key_changed: 'SSH host key differs from the approved fingerprint. Review the device before approving it.',
  auth_failed: 'The switch rejected the backup credentials.',
  ssh_auth_failed: 'The switch rejected the backup credentials.',
  connection_failed: 'The agent could not connect to the switch management address.',
  ssh_connect_failed: 'The agent could not connect to the switch management address.',
  timeout: 'The switch did not complete the configuration read within the time limit.',
  unsupported_driver: 'This switch operating system is not supported by the installed agent.',
  command_failed: 'The switch did not return a usable running configuration.',
  command_rejected: 'The switch rejected a backup CLI command. Check the selected switch OS and the backup account’s command permissions.',
  config_confirmation_required: 'The switch requires interactive confirmation before it will show the running configuration. Check whether your switch supports a configuration-read account or export method approved for unattended backups.',
  config_header_missing: 'The switch returned output without a recognizable running-configuration header. Check the selected switch OS and permission to read the running configuration.',
  privilege_required: 'The backup account lacks permission to read the complete running configuration.',
  insufficient_privilege: 'The backup account could not enter the privilege level needed to read the running configuration.',
  pager_stalled: 'The switch paused between pages of the running configuration. Using the backup profile’s SSH account, check which paging prompt appears when reading the configuration.',
  prompt_timeout: 'The agent did not receive a recognizable CLI prompt before the capture deadline. Check that SSH opens the switch CLI and the selected switch OS matches this device.',
  login_prompt_timeout: 'SSH connected, but the switch did not present a recognizable CLI prompt. Check whether this account opens a menu or shell before the switch CLI.',
  login_confirmation_required: 'The switch requires interactive confirmation before opening its CLI. Sign in with the backup profile’s SSH account to review the prompt and check whether the account can open the CLI unattended.',
  privilege_prompt_timeout: 'The agent did not receive a privileged CLI prompt. Check the account role and enable password if this switch requires one.',
  paging_prompt_timeout: 'The switch did not return a CLI prompt after the paging command. Check that the selected switch OS and account permissions allow this command.',
  config_prompt_timeout: 'The switch did not return to its CLI prompt after the running configuration command. Using the backup profile’s SSH account, check whether the command pauses before finishing.',
  connection_closed: 'The switch closed the SSH session during capture. Check SSH session limits and CLI access on the switch.',
  incomplete_output: 'The agent could not verify a complete running configuration. Check the selected switch OS, CLI prompt, and paging settings.',
  output_too_large: 'The switch configuration exceeded the 2 MiB capture limit.',
  scope_denied: 'The switch address is outside the agent’s authorized network scope.',
  out_of_scope: 'The switch address is outside the agent’s authorized network scope.',
  policy_unavailable: 'The agent could not confirm its current authorized network scope.',
  invalid_job: 'The agent received an invalid backup job.',
  invalid_output: 'The switch returned an invalid text configuration.',
  unknown: 'The agent could not complete this configuration backup.',
};

class BackupError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}
function fail(message: string, code = 400): never { throw new BackupError(message, code); }
function get(db: PatchnestDatabase, sql: string, ...params: Sql[]): Row | undefined {
  return db.prepare(sql).get(...params) as Row | undefined;
}
function all(db: PatchnestDatabase, sql: string, ...params: Sql[]): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}
function run(db: PatchnestDatabase, sql: string, ...params: Sql[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}
function object(input: unknown): Input {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('A JSON object is required');
  return input as Input;
}
function only(input: Input, keys: string[]): void {
  for (const key of Object.keys(input)) if (!keys.includes(key)) fail('Unknown field: ' + key);
}
function str(value: unknown, name: string, max = 255): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(name + ' is required and must be at most ' + max + ' characters');
  return value.trim();
}
function optionalString(value: unknown, name: string, max = 255): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return str(value, name, max);
}
function optionalSecret(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max) fail(name + ' must be at most ' + max + ' characters');
  return value;
}
function int(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) fail(name + ' must be an integer from ' + min + ' to ' + max);
  return value as number;
}
function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') fail(name + ' must be a boolean');
  return value;
}
function ipv4(value: unknown, name: string): string {
  const ip = str(value, name, 45);
  if (isIP(ip) !== 4) fail(name + ' must be an IPv4 address');
  return ip;
}
function timestamp(): string { return new Date().toISOString(); }
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function key(secret: string | undefined): Buffer {
  if (!secret || secret.length < 32) fail('PATCHNEST_CREDENTIAL_KEY must be set to at least 32 characters for configuration backups', 503);
  return createHash('sha256').update('patchnest-config-backup-v1\0').update(secret).digest();
}
function seal(data: string, aad: string, secret: string | undefined): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret), nonce);
  cipher.setAAD(Buffer.from(aad));
  const content = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), content.toString('base64url')].join('.');
}
function open(ciphertext: string, aad: string, secret: string | undefined): string {
  const [format, nonce, tag, data, extra] = ciphertext.split('.');
  if (format !== 'v1' || !nonce || !tag || !data || extra) fail('Stored backup has an unsupported encryption format', 503);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(secret), Buffer.from(nonce, 'base64url'));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    fail('Unable to decrypt backup data; check PATCHNEST_CREDENTIAL_KEY', 503);
  }
}
function profileAad(row: Row): string {
  return 'profile:' + row.tenant_id + ':' + row.site_id + ':' + row.id;
}
function snapshotAad(row: Row): string {
  return 'snapshot:' + row.tenant_id + ':' + row.site_id + ':' + row.target_id + ':' + row.id;
}
function profileSecrets(row: Row, secret: string | undefined): BackupSecrets {
  return JSON.parse(open(String(row.credential_ciphertext), profileAad(row), secret)) as BackupSecrets;
}
function mapProfile(row: Row, secret: string | undefined): Row {
  const stored = profileSecrets(row, secret);
  return { id: row.id, siteId: row.site_id, name: row.name, username: row.username, port: row.port,
    authType: row.auth_type, hasPassword: Boolean(stored.password), hasPrivateKey: Boolean(stored.privateKey),
    hasEnablePassword: Boolean(stored.enablePassword), createdAt: row.created_at, updatedAt: row.updated_at };
}
function mapTarget(row: Row): Row {
  const jobState = row.active_job_state;
  const expired = jobState === 'expired';
  let status = row.status;
  if (!row.agent_id) status = 'unassigned';
  else if (jobState === 'queued') status = 'queued';
  else if (jobState === 'leased') status = 'running';
  else if (expired) status = 'failed';
  else if (jobState === null && status === 'running') {
    // Older targets can retain a running status after an edit revokes their job.
    status = row.candidate_host_key_sha256 ? 'pending_host_key' :
      row.last_error_code ? 'failed' : row.last_success_at ? 'healthy' : 'not_started';
  }
  return { id: row.id, siteId: row.site_id, agentId: row.agent_id, ip: row.ip, driver: row.driver,
    profileId: row.profile_id, enabled: Boolean(row.enabled), intervalMinutes: row.interval_minutes,
    hostKeySha256: row.host_key_sha256, candidateHostKeySha256: row.candidate_host_key_sha256,
    status, lastErrorCode: expired ? 'timeout' : row.last_error_code || null,
    lastErrorMessage: expired ? leaseExpiredMessage : row.last_error_message || null, lastAttemptAt: row.last_attempt_at,
    lastSuccessAt: row.last_success_at, lastChangedAt: row.last_changed_at, nextDueAt: row.next_due_at,
    snapshotCount: row.snapshot_count ?? 0, createdAt: row.created_at, updatedAt: row.updated_at };
}
function audit(db: PatchnestDatabase, tenantId: string, siteId: string, action: string,
  actorId: string | null, agentId: string | null, targetId: string | null, details: Input = {}): void {
  const configuredDays = Number(process.env.PATCHNEST_CONFIG_BACKUP_AUDIT_DAYS ?? 730);
  const keepDays = Number.isInteger(configuredDays) ? Math.max(365, Math.min(3650, configuredDays)) : 730;
  run(db, 'DELETE FROM config_backup_audit WHERE tenant_id = ? AND at < ?',
    tenantId, new Date(Date.now() - keepDays * 86400_000).toISOString());
  run(db, 'INSERT INTO config_backup_audit (id,tenant_id,site_id,actor_user_id,agent_id,target_id,action,at,details_json) VALUES (?,?,?,?,?,?,?,?,?)',
    randomUUID(), tenantId, siteId, actorId, agentId, targetId, action, timestamp(), JSON.stringify(details));
}
function ipNumber(value: string): number {
  return value.split('.').reduce((total, part) => total * 256 + Number(part), 0);
}
function inScope(ip: string, text: unknown): boolean {
  if (typeof text !== 'string') return false;
  let networks: unknown;
  try { networks = JSON.parse(text); } catch { return false; }
  if (!Array.isArray(networks)) return false;
  const candidate = ipNumber(ip);
  for (const item of networks) {
    if (typeof item !== 'string') continue;
    if (isIP(item) === 4 && item === ip) return true;
    const range = item.split('-');
    if (range.length === 2 && isIP(range[0]) === 4 && isIP(range[1]) === 4 &&
      candidate >= ipNumber(range[0]) && candidate <= ipNumber(range[1])) return true;
    const cidr = item.split('/');
    if (cidr.length === 2 && isIP(cidr[0]) === 4 && /^\d{1,2}$/.test(cidr[1])) {
      const bits = Number(cidr[1]);
      if (bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        if (((candidate & mask) >>> 0) === ((ipNumber(cidr[0]) & mask) >>> 0)) return true;
      }
    }
  }
  return false;
}
function redacted(content: string): string {
  let inPemBlock = false;
  let inWrappedCredential = false;
  return content.split('\n').map((line) => {
    if (/-----BEGIN [A-Z0-9][A-Z0-9 ]*-----/i.test(line)) {
      inPemBlock = !/-----END [A-Z0-9][A-Z0-9 ]*-----/i.test(line);
      return '[redacted sensitive configuration block]';
    }
    if (inPemBlock) {
      if (/-----END [A-Z0-9][A-Z0-9 ]*-----/i.test(line)) inPemBlock = false;
      return null;
    }
    // Comware can print a password hash or cipher in one or more bare lines
    // after its command. Consume those lines until the next setting or section.
    const trimmed = line.trim();
    if (inWrappedCredential && (!trimmed ||
      (/^\S+$/.test(trimmed) && !/^(?:[#!]|return|quit)$/i.test(trimmed)))) return null;
    inWrappedCredential = /\bpassword\s+(?:hash|cipher|simple)(?:\s|$)/i.test(line) ||
      /\bkey\s+(?:(?:authentication|accounting)\s+)?(?:cipher|simple)(?:\s|$)/i.test(line) ||
      /^\s*snmp-agent\s+(?:community|usm-user)\b/i.test(line);
    return inWrappedCredential || /\b(password|passwd|secret|community|private.key|certificate|token|pre.shared|authentication.key|snmp-server user|snmpv3\s+(?:remote-engine-id\s+\S+\s+)?user)\b|\b(?:radius|tacacs)-server\b.*\bkey\b/i.test(line)
      ? '[redacted sensitive configuration line]' : line;
  }).filter((line) => line !== null).join('\n');
}
function diff(previous: string, current: string): string {
  const before = previous.split('\n'), after = current.split('\n');
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < before.length - start && tail < after.length - start &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const removed = before.slice(start, before.length - tail).slice(0, 500);
  const added = after.slice(start, after.length - tail).slice(0, 500);
  if (!removed.length && !added.length) return '';
  return ['--- previous', '+++ current', '@@ line ' + (start + 1) + ' @@',
    ...removed.map((line) => '-' + line), ...added.map((line) => '+' + line),
    ...(before.length - start - tail > 500 || after.length - start - tail > 500 ? ['... diff truncated ...'] : [])].join('\n');
}
function agentForToken(db: PatchnestDatabase, id: string, authorization: string | undefined): Row {
  const row = get(db, 'SELECT * FROM agents WHERE id = ?', id);
  if (!row) fail('Agent not found', 404);
  const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!bearer || !timingSafeEqual(Buffer.from(sha(bearer)), Buffer.from(String(row.token_hash)))) {
    fail('Invalid agent token', 401);
  }
  return row;
}
function supportsBackups(version: unknown, minimumPatch = 0): boolean {
  const parsed = String(version || '').match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!parsed) return false;
  const [major, minor, patch] = parsed.slice(1).map(Number);
  return major > 0 || minor > 6 || (minor === 6 && patch >= minimumPatch);
}

function parseBackupDriver(value: unknown, message = 'Unsupported switch operating system'): BackupDriver {
  const driver = str(value, 'driver', 50);
  if (!Object.hasOwn(backupDrivers, driver)) fail(message);
  return driver as BackupDriver;
}

function supportsDriver(version: unknown, driver: BackupDriver): boolean {
  const { minimumPatch } = backupDrivers[driver];
  // Keep original adapters available to capable agents with no version report.
  return minimumPatch === 0 || supportsBackups(version, minimumPatch);
}

function requireDriver(agent: Row, driver: BackupDriver, action: 'enabling' | 'running'): void {
  if (supportsDriver(agent.version, driver)) return;
  const { label, minimumPatch } = backupDrivers[driver];
  fail(`Update this site agent to v0.6.${minimumPatch} or later before ${action} ${label} backups`, 409);
}

export function registerConfigBackupRoutes(app: FastifyInstance, input: {
  db: PatchnestDatabase; auth: AuthService; tenancy: TenancyService;
  tenancyMode: TenancyMode; credentialKey: string | undefined;
}): void {
  const { db, auth, tenancy, tenancyMode, credentialKey } = input;
  async function owner(request: FastifyRequest): Promise<{ tenantId: string; actorId: string }> {
    const selected = await tenancy.select(request);
    const actor = await auth.currentUser(request);
    if (!actor) fail('A signed-in account is required for configuration backups', 401);
    // A managed platform administrator can browse tenants without being a
    // member. That generic privilege must not grant access to switch secrets.
    if (tenancyMode === 'managed') {
      const membership = get(db, 'SELECT role FROM tenant_memberships WHERE tenant_id = ? AND user_id = ?', selected.id, actor.id);
      if (membership?.role !== 'owner') fail('Workspace owner access is required for configuration backups', 403);
    } else if (selected.role !== 'owner') {
      fail('Workspace owner access is required for configuration backups', 403);
    }
    return { tenantId: selected.id, actorId: actor.id };
  }
  function profile(id: string, tenantId: string): Row {
    const row = get(db, 'SELECT * FROM config_backup_profiles WHERE id = ? AND tenant_id = ?', id, tenantId);
    if (!row) fail('Backup profile not found', 404);
    return row;
  }
  function target(id: string, tenantId: string): Row {
    const row = get(db, 'SELECT * FROM config_backup_targets WHERE id = ? AND tenant_id = ?', id, tenantId);
    if (!row) fail('Backup target not found', 404);
    return row;
  }
  function agent(id: string, tenantId: string): Row {
    const row = get(db, 'SELECT * FROM agents WHERE id = ? AND tenant_id = ?', id, tenantId);
    if (!row) fail('Agent not found', 404);
    return row;
  }
  function validateSecrets(authType: string, secrets: BackupSecrets): void {
    if (authType === 'password' && !secrets.password) fail('password is required for password authentication');
    if (authType === 'privateKey' && !secrets.privateKey) fail('privateKey is required for key authentication');
  }
  function credentials(body: Input, previous: BackupSecrets = {}): BackupSecrets {
    const result = { ...previous };
    for (const field of ['password', 'privateKey', 'passphrase', 'enablePassword'] as const) {
      const value = optionalSecret(body[field], field, field === 'privateKey' ? 16_384 : 500);
      if (value !== undefined) result[field] = value;
    }
    return result;
  }
  function profileInput(body: Input, current?: Row): { siteId: string; name: string; username: string;
    port: number; authType: string; secrets: BackupSecrets } {
    const siteId = current ? String(current.site_id) : str(body.siteId, 'siteId', 100);
    const name = body.name === undefined && current ? String(current.name) : str(body.name, 'name', 120);
    const username = body.username === undefined && current ? String(current.username) : str(body.username, 'username', 120);
    const port = body.port === undefined ? Number(current?.port ?? 22) : int(body.port, 'port', 1, 65535);
    const authType = body.authType === undefined && current ? String(current.auth_type) : str(body.authType, 'authType', 20);
    if (!['password', 'privateKey'].includes(authType)) fail('authType must be password or privateKey');
    const prior = current ? profileSecrets(current, credentialKey) : {};
    const secrets = credentials(body, prior);
    validateSecrets(authType, secrets);
    if (authType === 'password') {
      delete secrets.privateKey;
      delete secrets.passphrase;
    } else {
      delete secrets.password;
    }
    return { siteId, name, username, port, authType, secrets };
  }

  function targetSummaries(tenantId: string, agentId: string | null = null): Row[] {
    const params = agentId ? [timestamp(), tenantId, agentId] : [timestamp(), tenantId];
    const filters = agentId ? 'AND t.agent_id = ? ORDER BY t.ip' : 'ORDER BY t.site_id,t.ip';
    return all(db, `SELECT t.*,
      (SELECT COUNT(*) FROM config_backup_snapshots s WHERE s.target_id = t.id) AS snapshot_count,
      (SELECT CASE WHEN j.state = 'leased' AND (j.lease_until IS NULL OR j.lease_until < ?)
        THEN 'expired' ELSE j.state END FROM config_backup_jobs j
        WHERE j.target_id = t.id AND j.agent_id = t.agent_id AND t.enabled = 1
          AND j.state IN ('queued','leased') ORDER BY j.state LIMIT 1) AS active_job_state
      FROM config_backup_targets t WHERE t.tenant_id = ? ${filters}`, ...params).map(mapTarget);
  }

  app.get('/api/config-backups/targets', async (request, reply) => {
    const { tenantId } = await owner(request);
    reply.header('Cache-Control', 'no-store');
    return { targets: targetSummaries(tenantId) };
  });

  app.get('/api/config-backups', async (request, reply) => {
    const { tenantId } = await owner(request);
    const inputAgentId = (request.query as Input).agentId;
    const agentId = inputAgentId === undefined || inputAgentId === '' ? null : str(inputAgentId, 'agentId', 100);
    const selectedAgent = agentId ? agent(agentId, tenantId) : null;
    const profiles = (selectedAgent ?
      all(db, 'SELECT * FROM config_backup_profiles WHERE tenant_id = ? AND site_id = ? ORDER BY name COLLATE NOCASE',
        tenantId, String(selectedAgent.site_id)) :
      all(db, 'SELECT * FROM config_backup_profiles WHERE tenant_id = ? ORDER BY site_id,name COLLATE NOCASE', tenantId))
      .map((row) => mapProfile(row, credentialKey));
    reply.header('Cache-Control', 'no-store');
    return { profiles, targets: targetSummaries(tenantId, agentId) };
  });

  app.post('/api/config-backups/profiles', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const body = object(request.body);
    only(body, ['siteId', 'name', 'username', 'port', 'authType', 'password', 'privateKey', 'passphrase', 'enablePassword']);
    const parsed = profileInput(body);
    tenancy.site(tenantId, parsed.siteId);
    const id = randomUUID(), at = timestamp();
    const row: Row = { id, tenant_id: tenantId, site_id: parsed.siteId };
    const ciphertext = seal(JSON.stringify(parsed.secrets), profileAad(row), credentialKey);
    run(db, 'INSERT INTO config_backup_profiles (id,tenant_id,site_id,name,username,port,auth_type,credential_ciphertext,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, tenantId, parsed.siteId, parsed.name, parsed.username, parsed.port, parsed.authType, ciphertext, at, at);
    audit(db, tenantId, parsed.siteId, 'profile_created', actorId, null, null, { profileId: id });
    reply.code(201).header('Cache-Control', 'no-store');
    return mapProfile(profile(id, tenantId), credentialKey);
  });

  app.patch('/api/config-backups/profiles/:id', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const id = (request.params as { id: string }).id;
    const current = profile(id, tenantId);
    const body = object(request.body);
    only(body, ['name', 'username', 'port', 'authType', 'password', 'privateKey', 'passphrase', 'enablePassword']);
    const parsed = profileInput(body, current);
    const ciphertext = seal(JSON.stringify(parsed.secrets), profileAad(current), credentialKey);
    const accessChanged = parsed.username !== current.username || parsed.port !== current.port ||
      parsed.authType !== current.auth_type ||
      JSON.stringify(parsed.secrets) !== JSON.stringify(profileSecrets(current, credentialKey));
    const at = timestamp();
    db.exec('BEGIN IMMEDIATE');
    try {
      run(db, 'UPDATE config_backup_profiles SET name = ?,username = ?,port = ?,auth_type = ?,credential_ciphertext = ?,updated_at = ? WHERE id = ?',
        parsed.name, parsed.username, parsed.port, parsed.authType, ciphertext, at, id);
      if (accessChanged) {
        // A claimed job may already hold the old password or key. Reject its
        // eventual result and schedule a new job with the edited profile.
        run(db, "DELETE FROM config_backup_jobs WHERE target_id IN (SELECT id FROM config_backup_targets WHERE profile_id = ?) AND state IN ('queued','leased')", id);
        run(db, "UPDATE config_backup_targets SET status = CASE WHEN status = 'pending_host_key' THEN status ELSE 'not_started' END, next_due_at = CASE WHEN enabled = 1 AND agent_id IS NOT NULL AND status <> 'pending_host_key' THEN ? ELSE next_due_at END, updated_at = ? WHERE profile_id = ?",
          at, at, id);
      }
      audit(db, tenantId, parsed.siteId, 'profile_updated', actorId, null, null, { profileId: id, accessChanged });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    reply.header('Cache-Control', 'no-store');
    return mapProfile(profile(id, tenantId), credentialKey);
  });

  app.delete('/api/config-backups/profiles/:id', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const id = (request.params as { id: string }).id;
    const current = profile(id, tenantId);
    if (get(db, 'SELECT 1 FROM config_backup_targets WHERE profile_id = ?', id))
      fail('Remove backup targets using this profile before deleting it', 409);
    audit(db, tenantId, String(current.site_id), 'profile_deleted', actorId, null, null, { profileId: id });
    run(db, 'DELETE FROM config_backup_profiles WHERE id = ? AND tenant_id = ?', id, tenantId);
    reply.code(204).send();
  });

  app.post('/api/config-backups/targets', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const body = object(request.body);
    only(body, ['agentId', 'ip', 'driver', 'profileId', 'enabled', 'intervalMinutes']);
    const agentId = str(body.agentId, 'agentId', 100);
    const selectedAgent = agent(agentId, tenantId);
    const ip = ipv4(body.ip, 'ip');
    if (!inScope(ip, selectedAgent.configured_networks_json))
      fail('Switch address must be within the agent’s reported authorized network scope', 400);
    const driver = parseBackupDriver(body.driver);
    const profileId = str(body.profileId, 'profileId', 100);
    const selectedProfile = profile(profileId, tenantId);
    if (selectedProfile.site_id !== selectedAgent.site_id) fail('Backup profile and agent must belong to the same site');
    const enabled = body.enabled === undefined ? true : bool(body.enabled, 'enabled');
    if (enabled) requireDriver(selectedAgent, driver, 'enabling');
    const intervalMinutes = body.intervalMinutes === undefined ? 1440 : int(body.intervalMinutes, 'intervalMinutes', 60, 10080);
    const id = randomUUID(), at = timestamp();
    run(db, 'INSERT INTO config_backup_targets (id,tenant_id,site_id,agent_id,ip,driver,profile_id,enabled,interval_minutes,next_due_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      id, tenantId, String(selectedAgent.site_id), agentId, ip, driver, profileId, enabled ? 1 : 0, intervalMinutes,
      enabled ? at : null, at, at);
    audit(db, tenantId, String(selectedAgent.site_id), 'target_created', actorId, agentId, id, { ip, driver });
    reply.code(201).header('Cache-Control', 'no-store');
    return mapTarget(target(id, tenantId));
  });

  app.post('/api/config-backups/targets/bulk', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const body = object(request.body);
    only(body, ['agentId', 'profileId', 'intervalMinutes', 'targets']);
    const agentId = str(body.agentId, 'agentId', 100);
    const selectedAgent = agent(agentId, tenantId);
    if (!supportsBackups(selectedAgent.version))
      fail('Update this site agent to v0.6.0 or later before enabling switch backups', 409);
    const profileId = str(body.profileId, 'profileId', 100);
    const selectedProfile = profile(profileId, tenantId);
    if (selectedProfile.site_id !== selectedAgent.site_id)
      fail('Backup profile and agent must belong to the same site');
    const intervalMinutes = body.intervalMinutes === undefined ? 1440 :
      int(body.intervalMinutes, 'intervalMinutes', 60, 10080);
    if (!Array.isArray(body.targets) || body.targets.length < 1 || body.targets.length > 100)
      fail('targets must contain 1 to 100 switches');

    // Validate the entire batch before inserting any target. Each device can
    // use its own reviewed adapter, but all share one site agent and profile.
    const seen = new Set<string>();
    const targets = body.targets.map((value) => {
      const item = object(value);
      only(item, ['ip', 'driver']);
      const ip = ipv4(item.ip, 'ip');
      if (seen.has(ip)) fail('The same switch address cannot appear twice in one batch');
      seen.add(ip);
      if (!inScope(ip, selectedAgent.configured_networks_json))
        fail('Switch address ' + ip + ' is outside the agent’s reported authorized network scope');
      const driver = parseBackupDriver(item.driver, 'Unsupported switch operating system for ' + ip);
      requireDriver(selectedAgent, driver, 'enabling');
      return { ip, driver };
    });

    const created: Row[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of targets) {
        if (get(db, 'SELECT id FROM config_backup_targets WHERE agent_id = ? AND ip = ?', agentId, item.ip))
          fail('Backup setup already exists for switch ' + item.ip, 409);
      }
      const at = timestamp();
      for (const item of targets) {
        const id = randomUUID();
        run(db, 'INSERT INTO config_backup_targets (id,tenant_id,site_id,agent_id,ip,driver,profile_id,enabled,interval_minutes,next_due_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          id, tenantId, String(selectedAgent.site_id), agentId, item.ip, item.driver,
          profileId, 1, intervalMinutes, at, at, at);
        audit(db, tenantId, String(selectedAgent.site_id), 'target_created', actorId, agentId, id,
          { ip: item.ip, driver: item.driver, bulk: true });
        created.push(mapTarget(target(id, tenantId)));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    reply.code(201).header('Cache-Control', 'no-store');
    return { created };
  });

  app.patch('/api/config-backups/targets/:id', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const id = (request.params as { id: string }).id;
    const current = target(id, tenantId);
    const body = object(request.body);
    only(body, ['agentId', 'driver', 'profileId', 'enabled', 'intervalMinutes', 'hostKeySha256']);
    const agentId = body.agentId === undefined ? (current.agent_id ? String(current.agent_id) : null) :
      str(body.agentId, 'agentId', 100);
    const selectedAgent = agentId ? agent(agentId, tenantId) : null;
    if (selectedAgent) {
      if (selectedAgent.site_id !== current.site_id) fail('Backup agent must belong to the same site');
      if (!inScope(String(current.ip), selectedAgent.configured_networks_json))
        fail('Switch address must be within the agent’s reported authorized network scope');
    }
    const driver = parseBackupDriver(body.driver === undefined ? current.driver : body.driver);
    const profileId = body.profileId === undefined ? String(current.profile_id) : str(body.profileId, 'profileId', 100);
    const selectedProfile = profile(profileId, tenantId);
    if (selectedProfile.site_id !== current.site_id) fail('Backup profile and target must belong to the same site');
    const enabled = body.enabled === undefined ? Boolean(current.enabled) : bool(body.enabled, 'enabled');
    if (enabled && selectedAgent) requireDriver(selectedAgent, driver, 'enabling');
    const intervalMinutes = body.intervalMinutes === undefined ? Number(current.interval_minutes) :
      int(body.intervalMinutes, 'intervalMinutes', 60, 10080);
    let pinned = String(current.host_key_sha256), candidate = String(current.candidate_host_key_sha256);
    if (body.hostKeySha256 !== undefined) {
      if (body.hostKeySha256 === '') {
        pinned = '';
      } else {
        const requested = str(body.hostKeySha256, 'hostKeySha256', 100);
        if (!fingerprintPattern.test(requested) || requested !== candidate)
          fail('Host key approval must match the fingerprint reported by the agent', 409);
        pinned = requested;
        candidate = '';
        audit(db, tenantId, String(current.site_id), 'host_key_approved', actorId, String(current.agent_id), id);
      }
    }
    const changedConnection = driver !== current.driver || profileId !== current.profile_id ||
      pinned !== current.host_key_sha256 || agentId !== current.agent_id;
    const invalidatesJobs = changedConnection || enabled !== Boolean(current.enabled);
    const intervalChanged = intervalMinutes !== Number(current.interval_minutes);
    let nextDue: string | null = null;
    if (enabled && agentId) {
      if (changedConnection || !current.enabled || (!current.next_due_at && current.status !== 'pending_host_key')) {
        nextDue = timestamp();
      } else if (intervalChanged && current.status !== 'pending_host_key') {
        const attempt = current.last_attempt_at ? Date.parse(String(current.last_attempt_at)) : NaN;
        nextDue = Number.isFinite(attempt) ?
          new Date(Math.max(Date.now(), attempt + intervalMinutes * 60_000)).toISOString() :
          current.next_due_at ? String(current.next_due_at) : timestamp();
      } else if (current.next_due_at) {
        nextDue = String(current.next_due_at);
      }
    }
    const status = !agentId ? 'unassigned' : !pinned && candidate ? 'pending_host_key' : !pinned ? 'not_started' :
      changedConnection ? 'not_started' : String(current.status);
    // A leased job already contains the prior credentials and adapter. Revoke
    // it when an owner changes that connection or pauses the target, so a late
    // result cannot overwrite the newly requested state.
    if (invalidatesJobs) {
      run(db, "DELETE FROM config_backup_jobs WHERE target_id = ? AND state IN ('queued','leased')", id);
    }
    run(db, 'UPDATE config_backup_targets SET agent_id = ?,driver = ?,profile_id = ?,enabled = ?,interval_minutes = ?,host_key_sha256 = ?,candidate_host_key_sha256 = ?,status = ?,next_due_at = ?,updated_at = ? WHERE id = ?',
      agentId, driver, profileId, enabled ? 1 : 0, intervalMinutes, pinned, candidate, status,
      nextDue, timestamp(), id);
    if (!enabled) run(db, "DELETE FROM config_backup_jobs WHERE target_id = ? AND state = 'queued'", id);
    audit(db, tenantId, String(current.site_id), 'target_updated', actorId, String(current.agent_id), id);
    reply.header('Cache-Control', 'no-store');
    return mapTarget(target(id, tenantId));
  });

  app.post('/api/config-backups/host-keys/approve', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const body = object(request.body);
    only(body, ['keys']);
    if (!Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > 100)
      fail('keys must contain 1 to 100 pending fingerprints');
    const seen = new Set<string>();
    const keys = body.keys.map((value) => {
      const item = object(value);
      only(item, ['targetId', 'fingerprint']);
      const id = str(item.targetId, 'targetId', 100);
      if (seen.has(id)) fail('The same backup target cannot appear twice in one approval');
      seen.add(id);
      const fingerprint = str(item.fingerprint, 'fingerprint', 100);
      if (!fingerprintPattern.test(fingerprint)) fail('A valid SSH SHA-256 fingerprint is required');
      return { id, fingerprint };
    });

    const approved: Row[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const pending = keys.map((item) => {
        const current = target(item.id, tenantId);
        if (current.status !== 'pending_host_key' || current.host_key_sha256 ||
          current.last_error_code !== 'host_key_untrusted' ||
          !current.candidate_host_key_sha256 || current.candidate_host_key_sha256 !== item.fingerprint ||
          !current.agent_id)
          fail('A pending SSH fingerprint changed or is no longer available; refresh and review again', 409);
        return { current, fingerprint: item.fingerprint };
      });
      const at = timestamp();
      for (const item of pending) {
        const current = item.current;
        const id = String(current.id);
        run(db, "DELETE FROM config_backup_jobs WHERE target_id = ? AND state IN ('queued','leased')", id);
        run(db, "UPDATE config_backup_targets SET host_key_sha256 = ?,candidate_host_key_sha256 = '',status = 'not_started',next_due_at = ?,updated_at = ? WHERE id = ?",
          item.fingerprint, current.enabled ? at : null, at, id);
        audit(db, tenantId, String(current.site_id), 'host_key_approved', actorId,
          String(current.agent_id), id, { bulk: true });
        approved.push(mapTarget(target(id, tenantId)));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    reply.header('Cache-Control', 'no-store');
    return { approved };
  });

  app.delete('/api/config-backups/targets/:id', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const id = (request.params as { id: string }).id;
    const current = target(id, tenantId);
    audit(db, tenantId, String(current.site_id), 'target_deleted', actorId, String(current.agent_id), id,
      { ip: current.ip, deletedSnapshots: true });
    run(db, 'DELETE FROM config_backup_targets WHERE id = ? AND tenant_id = ?', id, tenantId);
    reply.code(204).send();
  });

  app.post('/api/config-backups/targets/:id/run', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const id = (request.params as { id: string }).id;
    const current = target(id, tenantId);
    if (!current.enabled) fail('Enable this backup target before running it', 409);
    if (!current.agent_id) fail('Assign a site agent before running this backup', 409);
    requireDriver(agent(String(current.agent_id), tenantId), parseBackupDriver(current.driver), 'running');
    const at = timestamp();
    const expired = all(db,
      "SELECT id FROM config_backup_jobs WHERE target_id = ? AND state = 'leased' AND lease_until < ?",
      id, at);
    for (const stale of expired) {
      run(db, "UPDATE config_backup_jobs SET state = 'failed',completed_at = ?,error_code = 'timeout' WHERE id = ?",
        at, String(stale.id));
      audit(db, tenantId, String(current.site_id), 'lease_expired', null, String(current.agent_id), id,
        { jobId: stale.id });
    }
    const existing = get(db, "SELECT id FROM config_backup_jobs WHERE target_id = ? AND state IN ('queued','leased') LIMIT 1", id);
    if (existing) return { queued: true, alreadyQueued: true, jobId: existing.id };
    const jobId = randomUUID();
    run(db, "INSERT INTO config_backup_jobs (id,target_id,agent_id,state,manual,created_at) VALUES (?,?,?,'queued',1,?)",
      jobId, id, String(current.agent_id), timestamp());
    audit(db, tenantId, String(current.site_id), 'run_requested', actorId, String(current.agent_id), id, { jobId });
    reply.code(202);
    return { queued: true, jobId };
  });

  app.get('/api/agents/:id/config-backup/jobs', async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const selectedAgent = agentForToken(db, id, request.headers.authorization);
    // An agent that has just downgraded can poll before reporting its new version.
    const clientVersion = /^patchnest-agent\/(\S*)$/.exec(request.headers['user-agent'] ?? '')?.[1];
    const supportedDrivers = drivers.filter((driver) => supportsDriver(selectedAgent.version, driver) &&
      (clientVersion === undefined || supportsDriver(clientVersion, driver)));
    const driverCondition = `t.driver IN (${supportedDrivers.map(() => '?').join(',')})`;
    const query = request.query as Input;
    if (query.limit !== undefined && query.limit !== '1') fail('limit must be 1');
    const at = timestamp();
    let claimed: Row | undefined;
    db.exec('BEGIN IMMEDIATE');
    try {
      const expired = all(db,
        "SELECT j.id,j.target_id FROM config_backup_jobs j WHERE j.agent_id = ? AND j.state = 'leased' AND j.lease_until < ?",
        id, at);
      for (const job of expired) {
        run(db, "UPDATE config_backup_jobs SET state = 'failed',completed_at = ?,error_code = 'timeout' WHERE id = ?",
          at, String(job.id));
        run(db, "UPDATE config_backup_targets SET status = 'failed',last_error_code = 'timeout',last_error_message = ?,next_due_at = ?,updated_at = ? WHERE id = ?",
          leaseExpiredMessage, new Date(Date.now() + 5 * 60_000).toISOString(), at,
          String(job.target_id));
        const expiredTarget = get(db, 'SELECT tenant_id,site_id FROM config_backup_targets WHERE id = ?', String(job.target_id));
        if (expiredTarget) audit(db, String(expiredTarget.tenant_id), String(expiredTarget.site_id), 'lease_expired',
          null, id, String(job.target_id), { jobId: job.id });
      }
      let job = get(db,
        `SELECT j.id,j.target_id FROM config_backup_jobs j JOIN config_backup_targets t ON t.id = j.target_id WHERE j.agent_id = ? AND j.state = 'queued' AND t.enabled = 1 AND ${driverCondition} ORDER BY j.created_at LIMIT 1`,
        id, ...supportedDrivers);
      if (!job) {
        const due = get(db,
          `SELECT t.* FROM config_backup_targets t WHERE t.agent_id = ? AND t.enabled = 1 AND t.next_due_at IS NOT NULL AND t.next_due_at <= ? AND ${driverCondition} AND NOT EXISTS (SELECT 1 FROM config_backup_jobs j WHERE j.target_id = t.id AND j.state IN ('queued','leased')) ORDER BY t.next_due_at LIMIT 1`,
          id, at, ...supportedDrivers);
        if (due) {
          job = { id: randomUUID(), target_id: due.id };
          run(db, "INSERT INTO config_backup_jobs (id,target_id,agent_id,state,manual,created_at) VALUES (?,?,?,'queued',0,?)",
            String(job.id), String(due.id), id, at);
        }
      }
      if (job) {
        const assigned = get(db, 'SELECT t.*,p.username,p.port,p.auth_type,p.credential_ciphertext,p.tenant_id AS profile_tenant_id,p.site_id AS profile_site_id FROM config_backup_targets t JOIN config_backup_profiles p ON p.id = t.profile_id WHERE t.id = ?',
          String(job.target_id));
        if (!assigned || assigned.agent_id !== id || assigned.tenant_id !== selectedAgent.tenant_id ||
          assigned.site_id !== selectedAgent.site_id || assigned.profile_tenant_id !== selectedAgent.tenant_id ||
          assigned.profile_site_id !== selectedAgent.site_id) {
          run(db, "UPDATE config_backup_jobs SET state = 'failed',completed_at = ?,error_code = 'invalid_job' WHERE id = ?",
            at, String(job.id));
        } else if (!inScope(String(assigned.ip), selectedAgent.configured_networks_json)) {
          run(db, "UPDATE config_backup_jobs SET state = 'failed',completed_at = ?,error_code = 'scope_denied' WHERE id = ?",
            at, String(job.id));
          run(db, "UPDATE config_backup_targets SET status = 'failed',last_error_code = 'scope_denied',last_error_message = ?,next_due_at = NULL,updated_at = ? WHERE id = ?",
            errorDescriptions.scope_denied, at, String(assigned.id));
        } else {
          const leaseUntil = new Date(Date.now() + 2 * 60_000).toISOString();
          run(db, "UPDATE config_backup_jobs SET state = 'leased',leased_at = ?,lease_until = ? WHERE id = ? AND state = 'queued'",
            at, leaseUntil, String(job.id));
          const nextDue = new Date(Date.now() + Number(assigned.interval_minutes) * 60_000).toISOString();
          run(db, 'UPDATE config_backup_targets SET status = ?,last_attempt_at = ?,next_due_at = ?,updated_at = ? WHERE id = ?',
            'running', at, nextDue, at, String(assigned.id));
          claimed = { ...assigned, job_id: job.id };
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    reply.header('Cache-Control', 'no-store');
    if (!claimed) return { jobs: [] };
    const result: Input = {
      id: claimed.job_id, targetIp: claimed.ip, port: claimed.port, driver: claimed.driver,
      username: claimed.username, authType: claimed.auth_type,
      hostKeySha256: claimed.host_key_sha256, timeoutSeconds: 45,
    };
    // The first job is a host-key probe. Do not deliver authentication material
    // until the owner has approved the observed fingerprint.
    if (claimed.host_key_sha256) {
      const profileRow: Row = { ...claimed, tenant_id: claimed.profile_tenant_id, site_id: claimed.profile_site_id,
        id: claimed.profile_id };
      Object.assign(result, profileSecrets(profileRow, credentialKey));
    }
    return { jobs: [result] };
  });

  app.post('/api/agents/:id/config-backup/jobs/:jobId/result', { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const { id, jobId } = request.params as { id: string; jobId: string };
    const selectedAgent = agentForToken(db, id, request.headers.authorization);
    const body = object(request.body);
    only(body, ['status', 'contentBase64', 'errorCode', 'errorMessage', 'observedHostKeySha256']);
    const state = str(body.status, 'status', 20);
    if (state !== 'success' && state !== 'failed') fail('status must be success or failed');
    const fingerprint = optionalString(body.observedHostKeySha256, 'observedHostKeySha256', 100) ?? '';
    if (fingerprint && !fingerprintPattern.test(fingerprint)) fail('Invalid SSH host key fingerprint');
    const job = get(db, 'SELECT j.*,t.tenant_id,t.site_id,t.ip,t.host_key_sha256,t.id AS target_id,t.agent_id AS target_agent_id,t.interval_minutes FROM config_backup_jobs j JOIN config_backup_targets t ON t.id = j.target_id WHERE j.id = ? AND j.agent_id = ?',
      jobId, id);
    if (!job || job.tenant_id !== selectedAgent.tenant_id || job.site_id !== selectedAgent.site_id ||
      job.target_agent_id !== id)
      fail('Backup job not found', 404);
    if (job.state === 'success') {
      if (state !== 'success') fail('Backup job has already completed with a different result', 409);
      return { accepted: true, alreadyCompleted: true };
    }
    if (job.state === 'failed') {
      if (state !== 'failed' || !job.leased_at || job.error_code === 'timeout')
        fail('Backup job has already completed or its lease expired', 409);
      return { accepted: true, alreadyCompleted: true };
    }
    if (job.state !== 'leased' || !job.lease_until || String(job.lease_until) < timestamp())
      fail('Backup job lease expired', 409);
    let content = '';
    let failure = '';
    if (state === 'success') {
      if (!job.host_key_sha256 || fingerprint !== job.host_key_sha256) fail('Approved SSH host key did not match', 409);
      const encoded = str(body.contentBase64, 'contentBase64', 3 * 1024 * 1024);
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
        fail('contentBase64 is invalid');
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length > maxConfigBytes) fail('Configuration exceeds the 2 MiB capture limit', 413);
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { fail('Configuration must be UTF-8 text'); }
      if (!content.trim() || content.includes('\0')) fail('Configuration is empty or contains invalid bytes');
    } else {
      if (body.contentBase64 !== undefined) fail('Failed results cannot include configuration content');
      const requested = optionalString(body.errorCode, 'errorCode', 60) ?? 'unknown';
      failure = Object.hasOwn(errorDescriptions, requested) ? requested : 'unknown';
      if ((failure === 'host_key_untrusted' || failure === 'host_key_changed') && !fingerprint)
        fail('Host key failures must report the observed fingerprint');
    }
    const at = timestamp();
    let changed = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const active = get(db, 'SELECT state FROM config_backup_jobs WHERE id = ? AND agent_id = ?', jobId, id);
      if (active?.state !== 'leased') fail('Backup job is no longer active', 409);
      if (state === 'success') {
        const digest = sha(content);
        const previous = get(db,
          'SELECT content_sha256 FROM config_backup_snapshots WHERE target_id = ? ORDER BY captured_at DESC,id DESC LIMIT 1',
          String(job.target_id));
        changed = previous?.content_sha256 !== digest;
        if (changed) {
          const snapshotId = randomUUID();
          const snapshotRow: Row = { id: snapshotId, tenant_id: job.tenant_id,
            site_id: job.site_id, target_id: job.target_id };
          const ciphertext = seal(content, snapshotAad(snapshotRow), credentialKey);
          run(db, 'INSERT INTO config_backup_snapshots (id,tenant_id,site_id,target_id,job_id,content_ciphertext,content_sha256,byte_size,captured_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
            snapshotId, String(job.tenant_id), String(job.site_id), String(job.target_id), jobId,
            ciphertext, digest, Buffer.byteLength(content, 'utf8'), at, at);
          const configuredVersions = Number(process.env.PATCHNEST_CONFIG_BACKUP_MAX_VERSIONS ?? 100);
          const keepVersions = Number.isInteger(configuredVersions) ? Math.max(1, Math.min(1000, configuredVersions)) : 100;
          db.prepare('DELETE FROM config_backup_snapshots WHERE target_id = ? AND id NOT IN (SELECT id FROM config_backup_snapshots WHERE target_id = ? ORDER BY captured_at DESC,id DESC LIMIT ?)')
            .run(String(job.target_id), String(job.target_id), keepVersions);
          const configuredDays = Number(process.env.PATCHNEST_CONFIG_BACKUP_RETENTION_DAYS ?? 365);
          const keepDays = Number.isInteger(configuredDays) ? Math.max(1, Math.min(3650, configuredDays)) : 365;
          run(db, 'DELETE FROM config_backup_snapshots WHERE target_id = ? AND captured_at < ? AND id <> (SELECT id FROM config_backup_snapshots WHERE target_id = ? ORDER BY captured_at DESC,id DESC LIMIT 1)',
            String(job.target_id), new Date(Date.now() - keepDays * 86400_000).toISOString(), String(job.target_id));
        }
        run(db, "UPDATE config_backup_jobs SET state = 'success',completed_at = ?,error_code = '' WHERE id = ?", at, jobId);
        run(db, "UPDATE config_backup_targets SET status = 'healthy',last_error_code = '',last_error_message = '',candidate_host_key_sha256 = '',last_success_at = ?,last_changed_at = CASE WHEN ? THEN ? ELSE last_changed_at END,updated_at = ? WHERE id = ?",
          at, changed ? 1 : 0, at, at, String(job.target_id));
        audit(db, String(job.tenant_id), String(job.site_id), 'capture_succeeded', null, id,
          String(job.target_id), { jobId, changed, bytes: Buffer.byteLength(content, 'utf8') });
      } else {
        const isHostKey = failure === 'host_key_untrusted' || failure === 'host_key_changed';
        run(db, 'UPDATE config_backup_jobs SET state = ?,completed_at = ?,error_code = ? WHERE id = ?',
          'failed', at, failure, jobId);
        run(db, 'UPDATE config_backup_targets SET status = ?,last_error_code = ?,last_error_message = ?,candidate_host_key_sha256 = ?,next_due_at = CASE WHEN ? THEN NULL ELSE next_due_at END,updated_at = ? WHERE id = ?',
          isHostKey ? 'pending_host_key' : 'failed', failure, errorDescriptions[failure],
          isHostKey ? fingerprint : '', isHostKey ? 1 : 0, at, String(job.target_id));
        if (failure === 'scope_denied' || failure === 'out_of_scope' || failure === 'policy_unavailable') {
          run(db, 'UPDATE config_backup_targets SET next_due_at = ? WHERE id = ?',
            new Date(Date.now() + 15 * 60_000).toISOString(), String(job.target_id));
        }
        audit(db, String(job.tenant_id), String(job.site_id), 'capture_failed', null, id,
          String(job.target_id), { jobId, errorCode: failure });
      }
      const configuredJobDays = Number(process.env.PATCHNEST_CONFIG_BACKUP_JOB_DAYS ?? 90);
      const keepJobDays = Number.isInteger(configuredJobDays) ? Math.max(7, Math.min(3650, configuredJobDays)) : 90;
      run(db, "DELETE FROM config_backup_jobs WHERE target_id = ? AND state IN ('success','failed') AND completed_at < ?",
        String(job.target_id), new Date(Date.now() - keepJobDays * 86400_000).toISOString());
      db.prepare("DELETE FROM config_backup_jobs WHERE target_id = ? AND state IN ('success','failed') AND id NOT IN (SELECT id FROM config_backup_jobs WHERE target_id = ? AND state IN ('success','failed') ORDER BY completed_at DESC,id DESC LIMIT 200)")
        .run(String(job.target_id), String(job.target_id));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    reply.header('Cache-Control', 'no-store');
    return { accepted: true, changed };
  });

  app.get('/api/config-backups/targets/:id/snapshots', async (request, reply) => {
    const { tenantId } = await owner(request);
    const id = (request.params as { id: string }).id;
    target(id, tenantId);
    const rows = all(db,
      'SELECT id,content_sha256,byte_size,captured_at FROM config_backup_snapshots WHERE tenant_id = ? AND target_id = ? ORDER BY captured_at DESC,id DESC LIMIT 100',
      tenantId, id);
    reply.header('Cache-Control', 'no-store');
    return { items: rows.map((row) => ({ id: row.id, capturedAt: row.captured_at,
      byteSize: row.byte_size, hash: row.content_sha256, changed: true })) };
  });

  function snapshot(id: string, tenantId: string): Row {
    const row = get(db, 'SELECT s.*,t.agent_id FROM config_backup_snapshots s JOIN config_backup_targets t ON t.id = s.target_id WHERE s.id = ? AND s.tenant_id = ? AND t.tenant_id = ?',
      id, tenantId, tenantId);
    if (!row) fail('Backup snapshot not found', 404);
    return row;
  }

  app.get('/api/config-backups/snapshots/:id', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const id = (request.params as { id: string }).id;
    const current = snapshot(id, tenantId);
    const previous = get(db,
      'SELECT * FROM config_backup_snapshots WHERE target_id = ? AND (captured_at < ? OR (captured_at = ? AND id < ?)) ORDER BY captured_at DESC,id DESC LIMIT 1',
      String(current.target_id), String(current.captured_at), String(current.captured_at), id);
    const currentRedacted = redacted(open(String(current.content_ciphertext), snapshotAad(current), credentialKey));
    const previousRedacted = previous ? redacted(open(String(previous.content_ciphertext), snapshotAad(previous), credentialKey)) : '';
    audit(db, tenantId, String(current.site_id), 'snapshot_previewed', actorId,
      current.agent_id ? String(current.agent_id) : null,
      String(current.target_id), { snapshotId: id });
    reply.header('Cache-Control', 'no-store');
    return { id, targetId: current.target_id, capturedAt: current.captured_at,
      previousSnapshotId: previous?.id ?? null, redactedContent: currentRedacted,
      diff: previous ? diff(previousRedacted, currentRedacted) : '' };
  });

  app.get('/api/config-backups/snapshots/:id/raw', async (request, reply) => {
    const { tenantId, actorId } = await owner(request);
    const id = (request.params as { id: string }).id;
    const current = snapshot(id, tenantId);
    const content = open(String(current.content_ciphertext), snapshotAad(current), credentialKey);
    audit(db, tenantId, String(current.site_id), 'snapshot_raw_downloaded', actorId,
      current.agent_id ? String(current.agent_id) : null,
      String(current.target_id), { snapshotId: id });
    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Disposition', 'attachment; filename="patchnest-switch-config.txt"');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.type('text/plain; charset=utf-8');
    return content;
  });

  app.get('/api/config-backups/audit', async (request, reply) => {
    const { tenantId } = await owner(request);
    const query = request.query as Input;
    const agentId = query.agentId === undefined ? null : str(query.agentId, 'agentId', 100);
    if (agentId) agent(agentId, tenantId);
    const rows = all(db,
      'SELECT a.id,a.action,a.at,a.agent_id,a.target_id,a.details_json,u.username AS actor_username FROM config_backup_audit a LEFT JOIN auth_users u ON u.id = a.actor_user_id WHERE a.tenant_id = ? AND (? IS NULL OR a.agent_id = ?) ORDER BY a.at DESC LIMIT 200',
      tenantId, agentId, agentId);
    reply.header('Cache-Control', 'no-store');
    return { items: rows.map((row) => ({ id: row.id, action: row.action, at: row.at,
      agentId: row.agent_id, targetId: row.target_id, actorUsername: row.actor_username ?? null,
      details: JSON.parse(String(row.details_json)) })) };
  });
}
