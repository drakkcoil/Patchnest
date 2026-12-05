import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_SITE_ID, DEFAULT_TENANT_ID, openDatabase, type PatchnestDatabase } from './db.js';
import { createReleaseCatalog, isStableVersion, type AgentRelease } from './releases.js';
import { listSwitches, parseSwitches, readAgentConfig, redactAgentConfig, sanitizeSwitchDiagnostics, saveSwitches, writeAgentConfig } from './discovery.js';
import { listObservedTopology } from './observed-topology.js';
import { cableAlreadyExists, clearCableSuppression, suppressCablePair, wireObservedCables } from './cable-wiring.js';
import { consolidateDevice, deviceAtAddress, forgetAddress, rememberAddress, reliableSerial } from './device-identity.js';
import { ALL_SITES_SCOPE, clearTopologyLayout, parseTopologyPositions, readTopologyLayout,
  saveTopologyPositions } from './topology-layout.js';
import { registerAuthRoutes } from './auth/routes.js';
import type { EntraProvider } from './auth/entra.js';
import type { LdapConfig, LdapIdentity } from './auth/ldap.js';
import { registerTenancyRoutes, type TenantSelection, type TenancyMode, type TenancyService } from './tenancy.js';
import { TlsManager } from './tls.js';
import { agentEventCategories, listAgentEvents, recordAgentEvents, type AgentEventInput,
  type AgentEventLevel } from './agent-events.js';
import { registerConfigBackupRoutes } from './config-backups.js';

type Row = Record<string, unknown>;
type JsonObject = Record<string, unknown>;
type Scalar = string | number | null;
type Entity = 'racks' | 'devices' | 'cables' | 'vlans' | 'service-logs';

export interface ServerOptions {
  db?: PatchnestDatabase;
  dbPath?: string;
  bootstrapKey?: string;
  adminToken?: string;
  credentialKey?: string;
  publicOrigin?: string;
  allowLegacyBearer?: boolean;
  authEnv?: NodeJS.ProcessEnv;
  trustProxy?: string;
  entraProvider?: EntraProvider;
  ldapConfig?: LdapConfig | null;
  ldapAuthenticator?: (config: LdapConfig, username: string, password: string) => Promise<LdapIdentity | null>;
  tenancyMode?: TenancyMode;
  serveWeb?: boolean;
  webDist?: string;
  logger?: boolean;
  releaseProvider?: () => Promise<AgentRelease[]>;
  tlsManager?: TlsManager;
}

const activeWindowMs = 30 * 60 * 1000;
const maxDeviceFreshnessMs = 7 * 24 * 60 * 60 * 1000;
const scanRuntimeAllowanceMs = 5 * 60 * 1000;
const now = () => new Date().toISOString();
const hashToken = (value: string) => createHash('sha256').update(value).digest('hex');

function readAppVersion(): string | null {
  try {
    const manifest = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8');
    const { version } = JSON.parse(manifest) as { version?: unknown };
    return (typeof version === 'string' && version.trim()) || null;
  } catch {
    return null;
  }
}

class ApiError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

function fail(message: string, statusCode = 400): never { throw new ApiError(message, statusCode); }
function bodyObject(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('A JSON object is required');
  return value as JsonObject;
}
function stringValue(value: unknown, name: string, max = 255): string {
  if (typeof value !== 'string') return fail(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) return fail(`${name} must be ${max} characters or fewer`);
  return trimmed;
}
function integerValue(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    return fail(`${name} must be an integer from ${min} to ${max}`);
  }
  return value as number;
}
function nullableString(value: unknown, name: string, max = 100): string | null {
  if (value === null || value === '') return null;
  const parsed = stringValue(value, name, max);
  return parsed || null;
}
function optionalDate(value: unknown, name: string): string | null {
  if (value === null || value === '') return null;
  const text = stringValue(value, name, 50);
  if (!Number.isFinite(Date.parse(text))) return fail(`${name} must be an ISO date`);
  return new Date(text).toISOString();
}
function equalSecrets(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}
function parseJsonList(value: unknown): unknown[] {
  try { return Array.isArray(value) ? value : JSON.parse(String(value ?? '[]')); }
  catch { return []; }
}
function isFresh(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.now() - Date.parse(value) < activeWindowMs;
}
function scanIntervalMs(value: string): number | null {
  const units: Record<string, number> = { ns: 0.000001, us: 0.001, 'µs': 0.001, 'μs': 0.001,
    ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  let matched = '', duration = 0;
  for (const part of value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g)) {
    matched += part[0];
    duration += Number(part[1]) * units[part[2]];
  }
  return matched === value && Number.isFinite(duration) && duration >= 60_000 ? duration : null;
}
function deviceFreshness(totalHosts: number, maxHosts: number, interval: string): { windowMs: number; capped: boolean } {
  const intervalMs = scanIntervalMs(interval);
  if (intervalMs === null) fail('scanInterval is invalid');
  // The agent waits scanInterval after each scan completes. Leave time for each pass to run.
  const expectedMs = (Math.ceil(totalHosts / maxHosts) + 1) * (intervalMs + scanRuntimeAllowanceMs);
  return { windowMs: Math.max(activeWindowMs, Math.min(expectedMs, maxDeviceFreshnessMs)),
    capped: expectedMs > maxDeviceFreshnessMs };
}
function effectiveDeviceStatus(row: Row): unknown {
  if (row.status !== 'online' || !row.agent_id) return row.status;
  if (!isFresh(row.agent_last_seen_at)) return 'unknown';
  const seen = typeof row.last_seen_at === 'string' ? Date.parse(row.last_seen_at) : NaN;
  const windowMs = typeof row.device_freshness_ms === 'number' ? row.device_freshness_ms : activeWindowMs;
  if (Number.isFinite(seen) && Date.now() - seen < windowMs) return 'online';
  return row.device_freshness_capped ? 'unknown' : 'offline';
}
const effectiveDeviceStatusSql = `CASE
  WHEN d.status != 'online' OR d.agent_id IS NULL THEN d.status
  WHEN a.last_seen_at IS NULL OR julianday(a.last_seen_at) IS NULL OR
    (julianday(?) - julianday(a.last_seen_at)) * 86400000 >= ? THEN 'unknown'
  WHEN d.last_seen_at IS NOT NULL AND
    (julianday(?) - julianday(d.last_seen_at)) * 86400000 < COALESCE(a.device_freshness_ms, ?) THEN 'online'
  WHEN COALESCE(a.device_freshness_capped, 0) = 1 THEN 'unknown'
  ELSE 'offline' END`;
function get(db: PatchnestDatabase, sql: string, ...args: Scalar[]): Row | undefined {
  return db.prepare(sql).get(...args) as Row | undefined;
}
function all(db: PatchnestDatabase, sql: string, ...args: Scalar[]): Row[] {
  return db.prepare(sql).all(...args) as Row[];
}
function run(db: PatchnestDatabase, sql: string, ...args: Scalar[]): void {
  db.prepare(sql).run(...args);
}
function mapRack(row: Row): Row {
  return {
    id: row.id, name: row.name, site: row.site_name ?? row.site, siteId: row.site_id,
    siteName: row.site_name ?? row.site, floor: row.floor, room: row.room, heightU: row.height_u,
    powerCapacityWatts: row.power_capacity_watts, notes: row.notes, source: row.source,
    occupiedU: row.occupied_u ?? 0, deviceCount: row.device_count ?? 0,
    powerDrawWatts: row.power_draw_watts ?? 0,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapDevice(row: Row): Row {
  const status = effectiveDeviceStatus(row);
  return {
    id: row.id, name: row.name_override || row.name, nameOverride: row.name_override ?? null,
    hostname: row.hostname, ip: row.ip, mac: row.mac,
    vendor: row.vendor, model: row.model, serial: row.serial, os: row.os, type: row.type,
    status, siteId: row.site_id, siteName: row.site_name ?? null, rackId: row.rack_id, rackName: row.rack_name ?? null,
    vlanId: row.vlan_id, vlanName: row.vlan_name ?? null, rackUnit: row.rack_unit,
    rackHeightU: row.rack_height_u, powerDrawWatts: row.power_draw_watts, rackItem: Number(row.rack_item) === 1,
    ports: parseJsonList(row.ports_json), services: parseJsonList(row.services_json),
    notes: row.notes, source: row.source, agentId: row.agent_id, agentName: row.agent_name ?? null,
    observedByAgent: Boolean(row.first_seen_at), observedIp: row.observed_ip,
    otherAddresses: parseJsonList(row.other_addresses_json),
    observedMac: row.observed_mac, observedHostname: row.observed_hostname, observedOs: row.observed_os,
    firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapCable(row: Row): Row {
  return {
    id: row.id, fromDeviceId: row.from_device_id, fromDeviceName: row.from_device_name ?? null,
    fromPort: row.from_port, toDeviceId: row.to_device_id, toDeviceName: row.to_device_name ?? null,
    toPort: row.to_port, label: row.label, type: row.type, color: row.color, notes: row.notes,
    source: row.source, siteId: row.site_id, siteName: row.site_name ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapVlan(row: Row): Row {
  return {
    id: row.id, number: row.number, name: row.name, subnet: row.subnet, gateway: row.gateway,
    site: row.site_name ?? row.site, siteId: row.site_id, siteName: row.site_name ?? row.site,
    notes: row.notes, source: row.source,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapServiceLog(row: Row): Row {
  return {
    id: row.id, deviceId: row.device_id, deviceName: row.device_name ?? null,
    title: row.title, details: row.details, performedAt: row.performed_at,
    nextDueAt: row.next_due_at, source: row.source, siteId: row.site_id,
    siteName: row.site_name ?? null, createdAt: row.created_at,
  };
}
function mapAgent(row: Row): Row {
  return {
    id: row.id, name: row.name, hostname: row.hostname, platform: row.platform,
    tenantId: row.tenant_id, siteId: row.site_id, siteName: row.site_name ?? null,
    version: row.version, status: isFresh(row.last_seen_at) ? 'online' : 'offline',
    lastSeenAt: row.last_seen_at, createdAt: row.created_at, deviceCount: row.device_count ?? 0,
    arch: row.architecture || null, installType: row.install_type || null,
    networks: parseJsonList(row.configured_networks_json), scanInterval: row.scan_interval || null,
    configRevision: row.config_revision ?? 0,
    appliedConfigRevision: row.applied_config_revision ?? null,
    totalAuthorizedHosts: row.total_authorized_hosts ?? null, maxHosts: row.max_hosts ?? null,
    deviceFreshnessMs: row.device_freshness_ms ?? activeWindowMs,
    deviceFreshnessCapped: Boolean(row.device_freshness_capped),
    updateCheckInterval: row.update_check_interval || null,
    updateEnabled: Boolean(row.update_enabled), updateState: row.update_state || 'idle',
    updateError: row.update_error || null, updateStatusAt: row.update_status_at || null,
    lastUpdateAt: row.last_update_at || null, autoUpdate: Boolean(row.auto_update),
    desiredVersion: row.desired_version || null, desiredVersionAt: row.desired_version_at || null,
  };
}

function authenticatedAgent(db: PatchnestDatabase, id: string, authorization: string | undefined): Row {
  const agent = get(db, 'SELECT * FROM agents WHERE id = ?', id);
  if (!agent) fail('Agent not found', 404);
  const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token || !equalSecrets(hashToken(token), String(agent.token_hash))) fail('Invalid agent token', 401);
  return agent;
}

function safeUpdateError(value: string): string {
  return value.replace(/((?:token|password|passphrase|secret|community|key)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500);
}

const deviceSelect = `SELECT d.*, r.name AS rack_name, v.name AS vlan_name, a.name AS agent_name,
  a.last_seen_at AS agent_last_seen_at, a.device_freshness_ms, a.device_freshness_capped, s.name AS site_name,
  (SELECT json_group_array(ip) FROM (SELECT ip FROM device_addresses WHERE device_id = d.id ORDER BY ip)) AS other_addresses_json
  FROM devices d LEFT JOIN racks r ON r.id = d.rack_id
  LEFT JOIN vlans v ON v.id = d.vlan_id LEFT JOIN agents a ON a.id = d.agent_id
  LEFT JOIN sites s ON s.id = d.site_id`;
const rackSelect = `SELECT r.*, s.name AS site_name, COALESCE(SUM(d.rack_height_u), 0) AS occupied_u,
  COALESCE(SUM(d.power_draw_watts), 0) AS power_draw_watts, COUNT(d.id) AS device_count
  FROM racks r LEFT JOIN devices d ON d.rack_id = r.id AND d.tenant_id = r.tenant_id
  LEFT JOIN sites s ON s.id = r.site_id`;
const cableSelect = `SELECT c.*, COALESCE(f.name_override, f.name) AS from_device_name,
  COALESCE(t.name_override, t.name) AS to_device_name, s.name AS site_name FROM cables c
  LEFT JOIN devices f ON f.id = c.from_device_id AND f.tenant_id = c.tenant_id
  LEFT JOIN devices t ON t.id = c.to_device_id AND t.tenant_id = c.tenant_id
  LEFT JOIN sites s ON s.id = c.site_id`;
const logSelect = `SELECT l.*, COALESCE(d.name_override, d.name) AS device_name, s.name AS site_name FROM service_logs l
  LEFT JOIN devices d ON d.id = l.device_id AND d.tenant_id = l.tenant_id
  LEFT JOIN sites s ON s.id = l.site_id`;

function readEntity(db: PatchnestDatabase, entity: Entity, id: string, tenantId: string): Row | undefined {
  if (entity === 'devices') { const row = get(db, `${deviceSelect} WHERE d.id = ? AND d.tenant_id = ?`, id, tenantId); return row && mapDevice(row); }
  if (entity === 'racks') { const row = get(db, `${rackSelect} WHERE r.id = ? AND r.tenant_id = ? GROUP BY r.id`, id, tenantId); return row && mapRack(row); }
  if (entity === 'cables') { const row = get(db, `${cableSelect} WHERE c.id = ? AND c.tenant_id = ?`, id, tenantId); return row && mapCable(row); }
  if (entity === 'vlans') {
    const row = get(db, `SELECT v.*,s.name AS site_name FROM vlans v
      LEFT JOIN sites s ON s.id = v.site_id WHERE v.id = ? AND v.tenant_id = ?`, id, tenantId);
    return row && mapVlan(row);
  }
  const row = get(db, `${logSelect} WHERE l.id = ? AND l.tenant_id = ?`, id, tenantId);
  return row && mapServiceLog(row);
}

function listEntity(db: PatchnestDatabase, entity: Entity, query: JsonObject,
  tenant: TenantSelection, tenancy: TenancyService): { items: Row[]; total: number } {
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : '';
  const source = typeof query.source === 'string' ? query.source : '';
  const where: string[] = [];
  const args: Scalar[] = [];
  let sql = '';
  let countSql = '';
  let order = '';
  let mapper: (row: Row) => Row;
  if (entity === 'devices') {
    sql = deviceSelect; countSql = 'SELECT COUNT(*) AS n FROM devices d LEFT JOIN agents a ON a.id = d.agent_id';
    order = ' ORDER BY COALESCE(d.name_override, d.name) COLLATE NOCASE'; mapper = mapDevice;
    if (q) { where.push('(d.name LIKE ? OR d.name_override LIKE ? OR d.hostname LIKE ? OR d.ip LIKE ? OR d.mac LIKE ?)'); args.push(...Array(5).fill(`%${q}%`)); }
    if (source) { where.push('d.source = ?'); args.push(source); }
    if (typeof query.rackId === 'string') { where.push('d.rack_id = ?'); args.push(query.rackId); }
    if (typeof query.vlanId === 'string') { where.push('d.vlan_id = ?'); args.push(query.vlanId); }
    if (typeof query.type === 'string') { where.push('d.type = ?'); args.push(query.type); }
    if (query.status === 'online' || query.status === 'offline' || query.status === 'unknown') {
      const timestamp = now();
      where.push(`(${effectiveDeviceStatusSql}) = ?`);
      args.push(timestamp, activeWindowMs, timestamp, activeWindowMs, query.status);
    }
  } else if (entity === 'racks') {
    sql = rackSelect; countSql = 'SELECT COUNT(*) AS n FROM racks r'; order = ' ORDER BY r.name COLLATE NOCASE'; mapper = mapRack;
    if (q) { where.push('(r.name LIKE ? OR r.site LIKE ? OR r.room LIKE ?)'); args.push(...Array(3).fill(`%${q}%`)); }
    if (source) { where.push('r.source = ?'); args.push(source); }
  } else if (entity === 'cables') {
    sql = cableSelect; countSql = 'SELECT COUNT(*) AS n FROM cables c'; order = ' ORDER BY c.created_at DESC'; mapper = mapCable;
    if (q) { where.push('(c.label LIKE ? OR c.from_port LIKE ? OR c.to_port LIKE ?)'); args.push(...Array(3).fill(`%${q}%`)); }
    if (source) { where.push('c.source = ?'); args.push(source); }
  } else if (entity === 'vlans') {
    sql = 'SELECT v.*,s.name AS site_name FROM vlans v LEFT JOIN sites s ON s.id = v.site_id';
    countSql = 'SELECT COUNT(*) AS n FROM vlans v'; order = ' ORDER BY v.number'; mapper = mapVlan;
    if (q) { where.push('(v.name LIKE ? OR v.subnet LIKE ? OR v.site LIKE ?)'); args.push(...Array(3).fill(`%${q}%`)); }
    if (source) { where.push('v.source = ?'); args.push(source); }
  } else {
    sql = logSelect; countSql = 'SELECT COUNT(*) AS n FROM service_logs l'; order = ' ORDER BY l.performed_at DESC'; mapper = mapServiceLog;
    if (q) { where.push('(l.title LIKE ? OR l.details LIKE ?)'); args.push(...Array(2).fill(`%${q}%`)); }
    if (source) { where.push('l.source = ?'); args.push(source); }
    if (typeof query.deviceId === 'string') { where.push('l.device_id = ?'); args.push(query.deviceId); }
  }
  const alias = entity === 'devices' ? 'd' : entity === 'racks' ? 'r' :
    entity === 'cables' ? 'c' : entity === 'vlans' ? 'v' : 'l';
  where.unshift(`${alias}.tenant_id = ?`); args.unshift(tenant.id);
  if (query.siteId !== undefined && query.siteId !== '') {
    if (typeof query.siteId !== 'string') fail('siteId must be a string');
    const siteId = tenancy.site(tenant.id, query.siteId).id;
    where.push(`${alias}.site_id = ?`); args.push(siteId);
  }
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const limit = query.limit === undefined ? 10_000 : integerValue(Number(query.limit), 'limit', 1, 10_000);
  const offset = query.offset === undefined ? 0 : integerValue(Number(query.offset), 'offset', 0, 1_000_000);
  const total = Number(get(db, countSql + clause, ...args)?.n ?? 0);
  if (entity === 'racks') sql += clause + ' GROUP BY r.id'; else sql += clause;
  const rows = all(db, sql + order + ' LIMIT ? OFFSET ?', ...args, limit, offset);
  return { items: rows.map(mapper), total };
}

type FieldKind = 'string' | 'nullableString' | 'int' | 'nullableInt' | 'boolean' | 'date' | 'nullableDate';
interface Field { key: string; column: string; kind: FieldKind; required?: boolean; max?: number; min?: number; }
const fields: Record<Entity, Field[]> = {
  racks: [
    { key: 'name', column: 'name', kind: 'string', required: true, max: 120 },
    { key: 'siteId', column: 'site_id', kind: 'string', max: 100 },
    { key: 'site', column: 'site', kind: 'string', max: 120 },
    { key: 'floor', column: 'floor', kind: 'string', max: 50 },
    { key: 'room', column: 'room', kind: 'string', max: 120 },
    { key: 'heightU', column: 'height_u', kind: 'int', min: 1, max: 64 },
    { key: 'powerCapacityWatts', column: 'power_capacity_watts', kind: 'int', min: 0, max: 1_000_000 },
    { key: 'notes', column: 'notes', kind: 'string', max: 10_000 },
  ],
  devices: [
    { key: 'name', column: 'name', kind: 'string', required: true, max: 120 },
    { key: 'nameOverride', column: 'name_override', kind: 'nullableString', max: 120 },
    { key: 'siteId', column: 'site_id', kind: 'string', max: 100 },
    { key: 'hostname', column: 'hostname', kind: 'string', max: 255 },
    { key: 'ip', column: 'ip', kind: 'string', max: 45 },
    { key: 'mac', column: 'mac', kind: 'string', max: 17 },
    { key: 'vendor', column: 'vendor', kind: 'string', max: 120 },
    { key: 'model', column: 'model', kind: 'string', max: 120 },
    { key: 'serial', column: 'serial', kind: 'string', max: 120 },
    { key: 'os', column: 'os', kind: 'string', max: 120 },
    { key: 'type', column: 'type', kind: 'string', max: 60 },
    { key: 'status', column: 'status', kind: 'string', max: 20 },
    { key: 'rackId', column: 'rack_id', kind: 'nullableString' },
    { key: 'vlanId', column: 'vlan_id', kind: 'nullableString' },
    { key: 'rackUnit', column: 'rack_unit', kind: 'nullableInt', min: 1, max: 64 },
    { key: 'rackHeightU', column: 'rack_height_u', kind: 'int', min: 1, max: 64 },
    { key: 'powerDrawWatts', column: 'power_draw_watts', kind: 'int', min: 0, max: 1_000_000 },
    { key: 'rackItem', column: 'rack_item', kind: 'boolean' },
    { key: 'notes', column: 'notes', kind: 'string', max: 10_000 },
  ],
  cables: [
    { key: 'siteId', column: 'site_id', kind: 'string', max: 100 },
    { key: 'fromDeviceId', column: 'from_device_id', kind: 'string', required: true, max: 100 },
    { key: 'fromPort', column: 'from_port', kind: 'string', required: true, max: 100 },
    { key: 'toDeviceId', column: 'to_device_id', kind: 'string', required: true, max: 100 },
    { key: 'toPort', column: 'to_port', kind: 'string', required: true, max: 100 },
    { key: 'label', column: 'label', kind: 'string', max: 120 },
    { key: 'type', column: 'type', kind: 'string', max: 50 },
    { key: 'color', column: 'color', kind: 'string', max: 30 },
    { key: 'notes', column: 'notes', kind: 'string', max: 10_000 },
  ],
  vlans: [
    { key: 'siteId', column: 'site_id', kind: 'string', max: 100 },
    { key: 'number', column: 'number', kind: 'int', required: true, min: 1, max: 4094 },
    { key: 'name', column: 'name', kind: 'string', required: true, max: 120 },
    { key: 'subnet', column: 'subnet', kind: 'string', max: 100 },
    { key: 'gateway', column: 'gateway', kind: 'string', max: 45 },
    { key: 'site', column: 'site', kind: 'string', max: 120 },
    { key: 'notes', column: 'notes', kind: 'string', max: 10_000 },
  ],
  'service-logs': [
    { key: 'siteId', column: 'site_id', kind: 'string', max: 100 },
    { key: 'deviceId', column: 'device_id', kind: 'string', required: true, max: 100 },
    { key: 'title', column: 'title', kind: 'string', required: true, max: 160 },
    { key: 'details', column: 'details', kind: 'string', max: 10_000 },
    { key: 'performedAt', column: 'performed_at', kind: 'date', required: true },
    { key: 'nextDueAt', column: 'next_due_at', kind: 'nullableDate' },
  ],
};

function parseFields(entity: Entity, body: JsonObject, create: boolean): Record<string, Scalar> {
  const allowed = new Set(fields[entity].map((field) => field.key));
  for (const key of Object.keys(body)) if (!allowed.has(key)) fail(`Unknown field: ${key}`);
  const result: Record<string, Scalar> = {};
  for (const field of fields[entity]) {
    const value = body[field.key];
    if (value === undefined) {
      if (create && field.required) fail(`${field.key} is required`);
      continue;
    }
    if (field.kind === 'string') {
      const parsed = stringValue(value, field.key, field.max);
      if ((field.required || field.key === 'siteId') && !parsed) fail(`${field.key} cannot be empty`);
      result[field.column] = field.key === 'mac' ? normalizeMac(parsed) : parsed;
    } else if (field.kind === 'nullableString') {
      result[field.column] = nullableString(value, field.key, field.max);
    } else if (field.kind === 'int' || field.kind === 'nullableInt') {
      result[field.column] = field.kind === 'nullableInt' && value === null ? null : integerValue(value, field.key, field.min ?? 0, field.max ?? 1_000_000);
    } else if (field.kind === 'boolean') {
      if (typeof value !== 'boolean') fail(`${field.key} must be true or false`);
      result[field.column] = value ? 1 : 0;
    } else {
      result[field.column] = optionalDate(value, field.key);
      if (field.kind === 'date' && result[field.column] === null) fail(`${field.key} cannot be empty`);
    }
  }
  if (entity === 'devices') {
    if (result.status && !['online', 'offline', 'unknown'].includes(String(result.status))) fail('Invalid status');
    if (result.ip && !isIP(String(result.ip))) fail('ip must be an IPv4 or IPv6 address');
  }
  return result;
}

function normalizeMac(value: string): string {
  if (!value) return '';
  const hex = value.replace(/[:-]/g, '').toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(hex)) return fail('mac must contain 12 hexadecimal digits');
  return hex.match(/.{2}/g)!.join(':');
}

function assertReferences(db: PatchnestDatabase, entity: Entity, data: Record<string, Scalar>,
  tenantId: string, siteId: string, current?: Row): void {
  if (entity === 'racks' && current && data.height_u !== undefined) {
    const top = get(db, `SELECT MAX(rack_unit + rack_height_u - 1) AS top_unit FROM devices
      WHERE rack_id = ? AND tenant_id = ? AND rack_unit IS NOT NULL`, String(current.id), tenantId);
    if (Number(top?.top_unit ?? 0) > Number(data.height_u)) fail('Existing devices extend beyond rack height');
  }
  if (entity === 'devices') {
    const rackId = data.rack_id === undefined ? current?.rack_id : data.rack_id;
    const rackUnit = data.rack_unit === undefined ? current?.rack_unit : data.rack_unit;
    const rackHeightU = data.rack_height_u === undefined ? current?.rack_height_u : data.rack_height_u;
    if (rackId) {
      const rack = get(db, 'SELECT height_u,site_id FROM racks WHERE id = ? AND tenant_id = ?', String(rackId), tenantId);
      if (!rack) fail('rackId does not exist');
      if (rack.site_id !== siteId) fail('rackId belongs to another site');
      if (rackUnit && Number(rackUnit) + Number(rackHeightU ?? 1) - 1 > Number(rack.height_u)) fail('Device extends beyond rack height');
      if (rackUnit) {
        const overlap = get(db, `SELECT id FROM devices WHERE rack_id = ? AND id <> ? AND rack_unit IS NOT NULL
          AND tenant_id = ? AND rack_unit <= ? AND rack_unit + rack_height_u - 1 >= ? LIMIT 1`,
          String(rackId), String(current?.id ?? ''), tenantId,
          Number(rackUnit) + Number(rackHeightU ?? 1) - 1, Number(rackUnit));
        if (overlap) fail('Rack units are already occupied');
      }
    }
    const vlanId = data.vlan_id === undefined ? current?.vlan_id : data.vlan_id;
    if (vlanId) {
      const vlan = get(db, 'SELECT site_id FROM vlans WHERE id = ? AND tenant_id = ?', String(vlanId), tenantId);
      if (!vlan) fail('vlanId does not exist');
    }
  }
  if (entity === 'cables') {
    for (const key of ['from_device_id', 'to_device_id']) {
      const id = data[key] === undefined ? current?.[key] : data[key];
      const device = id ? get(db, 'SELECT site_id FROM devices WHERE id = ? AND tenant_id = ?', String(id), tenantId) : undefined;
      if (!device) fail(`${key} does not exist`);
      if (device.site_id !== siteId) fail(`${key} belongs to another site`);
    }
    const fromId = String(data.from_device_id === undefined ? current?.from_device_id : data.from_device_id);
    const toId = String(data.to_device_id === undefined ? current?.to_device_id : data.to_device_id);
    const fromPort = String(data.from_port === undefined ? current?.from_port : data.from_port);
    const toPort = String(data.to_port === undefined ? current?.to_port : data.to_port);
    if (cableAlreadyExists(db, tenantId, siteId, fromId, fromPort, toId, toPort,
      current?.id ? String(current.id) : undefined)) fail('A cable already connects those ports', 409);
  }
  if (entity === 'vlans') {
    const number = data.number === undefined ? current?.number : data.number;
    if (number !== undefined) {
      const duplicate = get(db, `SELECT id FROM vlans WHERE tenant_id = ? AND site_id = ?
        AND number = ? AND id <> ? LIMIT 1`, tenantId, siteId, Number(number), String(current?.id ?? ''));
      if (duplicate) fail('VLAN number is already used at this site', 409);
    }
  }
  if (entity === 'service-logs') {
    const id = data.device_id === undefined ? current?.device_id : data.device_id;
    const device = id ? get(db, 'SELECT site_id FROM devices WHERE id = ? AND tenant_id = ?', String(id), tenantId) : undefined;
    if (!device) fail('deviceId does not exist');
    if (device.site_id !== siteId) fail('deviceId belongs to another site');
  }
}

function recordSite(db: PatchnestDatabase, tenancy: TenancyService, tenant: TenantSelection,
  entity: Entity, data: Record<string, Scalar>, current?: Row): { id: string; name: string } {
  if (data.site_id) {
    const site = tenancy.site(tenant.id, String(data.site_id));
    return { id: site.id, name: site.name };
  }
  if (data.site && (entity === 'racks' || entity === 'vlans')) {
    const name = String(data.site);
    const found = get(db, 'SELECT id,name FROM sites WHERE tenant_id = ? AND name = ? COLLATE NOCASE', tenant.id, name);
    if (found) return { id: String(found.id), name: String(found.name) };
    if (tenancy.mode !== 'private') fail('Create the site before assigning inventory to it');
    const id = randomUUID(), timestamp = now();
    run(db, `INSERT INTO sites (id,tenant_id,name,location,enrollment_key_hash,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`, id, tenant.id, name, '', hashToken(randomBytes(32).toString('base64url')), timestamp, timestamp);
    return { id, name };
  }
  if (current?.site_id) {
    const site = tenancy.site(tenant.id, String(current.site_id));
    return { id: site.id, name: site.name };
  }
  const relatedId = entity === 'devices' ? (data.rack_id || data.vlan_id) :
    entity === 'cables' ? data.from_device_id : entity === 'service-logs' ? data.device_id : null;
  if (relatedId) {
    const table = entity === 'devices' ? (data.rack_id ? 'racks' : 'vlans') : 'devices';
    const related = get(db, `SELECT site_id FROM ${table} WHERE id = ? AND tenant_id = ?`, String(relatedId), tenant.id);
    if (related?.site_id) {
      const site = tenancy.site(tenant.id, String(related.site_id));
      return { id: site.id, name: site.name };
    }
  }
  const site = tenancy.site(tenant.id);
  return { id: site.id, name: site.name };
}

function insertEntity(db: PatchnestDatabase, entity: Entity, body: JsonObject,
  tenant: TenantSelection, tenancy: TenancyService): Row {
  const data = parseFields(entity, body, true);
  const site = recordSite(db, tenancy, tenant, entity, data);
  data.site_id = site.id;
  if (entity === 'racks') data.site = site.name;
  if (entity === 'vlans') data.site = site.id;
  assertReferences(db, entity, data, tenant.id, site.id);
  const id = randomUUID();
  const timestamp = now();
  const table = entity === 'service-logs' ? 'service_logs' : entity;
  const columns = ['id', 'tenant_id', ...Object.keys(data), 'source', 'created_at'];
  const values: Scalar[] = [id, tenant.id, ...Object.values(data), 'manual', timestamp];
  if (entity !== 'service-logs') { columns.push('updated_at'); values.push(timestamp); }
  run(db, `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, ...values);
  if (entity === 'cables') clearCableSuppression(db, tenant.id, site.id,
    String(data.from_device_id), String(data.from_port), String(data.to_device_id), String(data.to_port));
  return readEntity(db, entity, id, tenant.id)!;
}

function updateEntity(db: PatchnestDatabase, entity: Entity, id: string, body: JsonObject,
  tenant: TenantSelection, tenancy: TenancyService): Row {
  if (entity === 'service-logs') fail('Service logs are immutable; add a new entry', 405);
  const table = entity;
  const current = get(db, `SELECT * FROM ${table} WHERE id = ? AND tenant_id = ?`, id, tenant.id);
  if (!current) fail('Not found', 404);
  const data = parseFields(entity, body, false);
  if (!Object.keys(data).length) fail('No fields to update');
  const site = recordSite(db, tenancy, tenant, entity, data, current);
  if (site.id !== current.site_id) {
    const dependent = entity === 'racks' ? get(db, 'SELECT 1 AS x FROM devices WHERE rack_id = ? AND tenant_id = ? LIMIT 1', id, tenant.id) :
      entity === 'vlans' ? get(db, 'SELECT 1 AS x FROM devices WHERE vlan_id = ? AND tenant_id = ? LIMIT 1', id, tenant.id) :
      entity === 'devices' ? (current.agent_id ? { x: 1 } : undefined) ||
        get(db, `SELECT 1 AS x FROM cables WHERE tenant_id = ? AND (from_device_id = ? OR to_device_id = ?) LIMIT 1`, tenant.id, id, id) ||
        get(db, 'SELECT 1 AS x FROM service_logs WHERE device_id = ? AND tenant_id = ? LIMIT 1', id, tenant.id) : undefined;
    if (dependent) fail('Remove linked records before moving this item to another site', 409);
    data.site_id = site.id;
  }
  if (entity === 'racks' && (data.site_id || data.site)) data.site = site.name;
  if (entity === 'vlans' && (data.site_id || data.site)) data.site = site.id;
  assertReferences(db, entity, data, tenant.id, site.id, current);
  if (entity === 'devices' && current.source === 'agent' &&
    ['name', 'hostname', 'ip', 'mac', 'os'].some((column) =>
      data[column] !== undefined && data[column] !== current[column])) data.source = 'manual';
  data.updated_at = now();
  const columns = Object.keys(data);
  run(db, `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(',')} WHERE id = ? AND tenant_id = ?`,
    ...Object.values(data), id, tenant.id);
  if (entity === 'cables') {
    const nextFrom = String(data.from_device_id ?? current.from_device_id);
    const nextTo = String(data.to_device_id ?? current.to_device_id);
    const nextFromPort = String(data.from_port ?? current.from_port);
    const nextToPort = String(data.to_port ?? current.to_port);
    const previousSite = String(current.site_id);
    const previousToken = `${current.from_device_id}\u0000${current.from_port}\u0000${current.to_device_id}\u0000${current.to_port}`;
    const nextToken = `${nextFrom}\u0000${nextFromPort}\u0000${nextTo}\u0000${nextToPort}`;
    if (previousToken !== nextToken || previousSite !== site.id) {
      suppressCablePair(db, tenant.id, previousSite, String(current.from_device_id), String(current.from_port),
        String(current.to_device_id), String(current.to_port), now());
    }
    clearCableSuppression(db, tenant.id, site.id, nextFrom, nextFromPort, nextTo, nextToPort);
  }
  return readEntity(db, entity, id, tenant.id)!;
}

function deleteEntity(db: PatchnestDatabase, entity: Entity, id: string, tenantId: string): void {
  const table = entity === 'service-logs' ? 'service_logs' : entity;
  if (entity === 'cables') {
    const current = get(db, 'SELECT * FROM cables WHERE id = ? AND tenant_id = ?', id, tenantId);
    if (!current) fail('Not found', 404);
    suppressCablePair(db, tenantId, String(current.site_id), String(current.from_device_id), String(current.from_port),
      String(current.to_device_id), String(current.to_port), now());
  }
  const result = db.prepare(`DELETE FROM ${table} WHERE id = ? AND tenant_id = ?`).run(id, tenantId);
  if (result.changes === 0) fail('Not found', 404);
}

function summary(db: PatchnestDatabase, tenantId: string, siteId: string | null): Row {
  const scope = (alias: string) => `${alias}.tenant_id = ?${siteId ? ` AND ${alias}.site_id = ?` : ''}`;
  const args: Scalar[] = siteId ? [tenantId, siteId] : [tenantId];
  const devices = all(db, `SELECT d.status, d.agent_id, d.last_seen_at, d.source,
    a.last_seen_at AS agent_last_seen_at, a.device_freshness_ms, a.device_freshness_capped
    FROM devices d LEFT JOIN agents a ON a.id = d.agent_id WHERE ${scope('d')} AND d.rack_item = 0`, ...args);
  const online = devices.filter((d) => effectiveDeviceStatus(d) === 'online').length;
  const offline = devices.filter((d) => effectiveDeviceStatus(d) === 'offline').length;
  const agents = all(db, `SELECT last_seen_at FROM agents a WHERE ${scope('a')}`, ...args);
  const rack = get(db, `SELECT COUNT(*) AS total, COALESCE(SUM(height_u),0) AS total_u,
    COALESCE(SUM(power_capacity_watts),0) AS power_capacity FROM racks r WHERE ${scope('r')}`, ...args)!;
  const used = get(db, `SELECT COALESCE(SUM(CASE WHEN rack_id IS NOT NULL THEN rack_height_u ELSE 0 END),0) AS occupied_u,
    COALESCE(SUM(CASE WHEN rack_id IS NOT NULL THEN power_draw_watts ELSE 0 END),0) AS power_draw
    FROM devices d WHERE ${scope('d')}`, ...args)!;
  return {
    devices: { total: devices.length, online, offline, unknown: devices.length - online - offline },
    agents: { total: agents.length, online: agents.filter((a) => isFresh(a.last_seen_at)).length },
    racks: { total: rack.total, occupiedUnits: used.occupied_u, totalUnits: rack.total_u },
    cables: { total: get(db, `SELECT COUNT(*) AS n FROM cables c WHERE ${scope('c')}`, ...args)!.n },
    vlans: { total: get(db, `SELECT COUNT(*) AS n FROM vlans v WHERE ${scope('v')}`, ...args)!.n },
    power: { drawWatts: used.power_draw, capacityWatts: rack.power_capacity },
    demoRecords: devices.filter((d) => d.source === 'demo').length,
    lastScanAt: get(db, `SELECT MAX(ar.received_at) AS value FROM agent_runs ar
      JOIN agents a ON a.id = ar.agent_id WHERE ${scope('a')}`, ...args)?.value ?? null,
  };
}

function registerCrud(app: FastifyInstance, db: PatchnestDatabase, entity: Entity,
  tenancy: TenancyService): void {
  const base = `/api/${entity}`;
  app.get(base, async (request) => listEntity(db, entity, request.query as JsonObject,
    await tenancy.select(request), tenancy));
  app.get(`${base}/:id`, async (request) => {
    const { id } = request.params as { id: string };
    const tenant = await tenancy.select(request);
    return readEntity(db, entity, id, tenant.id) ?? fail('Not found', 404);
  });
  app.post(base, async (request, reply) => {
    const tenant = await tenancy.select(request);
    if (tenant.role === 'member' || tenant.role === 'owner') {
      const item = insertEntity(db, entity, bodyObject(request.body), tenant, tenancy);
      reply.code(201);
      return item;
    }
    fail('Workspace write access is required', 403);
  });
  if (entity !== 'service-logs') app.patch(`${base}/:id`, async (request) => {
    const { id } = request.params as { id: string };
    const tenant = await tenancy.select(request);
    return updateEntity(db, entity, id, bodyObject(request.body), tenant, tenancy);
  });
  app.delete(`${base}/:id`, async (request, reply) => {
    const { id } = request.params as { id: string };
    const tenant = await tenancy.select(request);
    deleteEntity(db, entity, id, tenant.id);
    reply.code(204).send();
  });
}

function serveBuiltWeb(app: FastifyInstance, webDist: string): void {
  const root = resolve(webDist);
  if (!existsSync(join(root, 'index.html'))) return;
  const publicFiles = new Set(['index.html', 'app.js', 'core.css', 'styles.css', 'cable-map.js', 'cable-map.css', 'observed-map.js',
    'health-map.js', 'health-map.css', 'topology-map.js', 'topology-map.css', 'topology-pdf.js', 'favicon.svg',
    'vendor/simplewebauthn-browser.js', 'vendor/simplewebauthn-LICENSE.md']);
  const mimes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
  };
  app.get('/*', async (request, reply) => {
    const path = (request.params as { '*': string })['*'];
    if (path === 'api' || path.startsWith('api/')) return reply.code(404).send({ error: 'Not Found' });
    if (path.split('/').some((part) => part.startsWith('.')) || (extname(path) && !publicFiles.has(path))) {
      return reply.code(404).send({ error: 'Not Found' });
    }
    const file = publicFiles.has(path) ? join(root, path) : join(root, 'index.html');
    if (!existsSync(file)) return reply.code(404).send({ error: 'Not Found' });
    reply.type(mimes[extname(file)] ?? 'application/octet-stream');
    return reply.send(createReadStream(file));
  });
}

export async function buildServer(options: ServerOptions = {}): Promise<FastifyInstance> {
  const ownedDb = !options.db;
  const db = options.db ?? openDatabase(options.dbPath);
  const tenancyMode = options.tenancyMode ?? process.env.PATCHNEST_TENANCY_MODE ?? 'private';
  if (tenancyMode !== 'private' && tenancyMode !== 'managed') throw new Error('PATCHNEST_TENANCY_MODE must be private or managed');
  if (tenancyMode === 'private' && Number(get(db, 'SELECT COUNT(*) AS n FROM tenants')?.n ?? 0) > 1) {
    throw new Error('Multiple tenants exist; start with PATCHNEST_TENANCY_MODE=managed');
  }
  const app = Fastify({
    logger: options.logger ?? false, bodyLimit: 5 * 1024 * 1024,
    trustProxy: options.trustProxy ?? process.env.PATCHNEST_TRUST_PROXY ?? false,
    ...(options.tlsManager ? { https: options.tlsManager.httpsOptions() } : {}),
  });
  const recordServerEvents = (agentId: string, events: AgentEventInput[]) => {
    try { recordAgentEvents(db, agentId, events); }
    catch { app.log.warn({ agentId }, 'Unable to store agent activity event'); }
  };
  if (options.tlsManager) {
    options.tlsManager.attachServer(app.server as import('node:https').Server);
    let reportedPlainHttp = false;
    app.server.on('tlsClientError', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ERR_SSL_HTTP_REQUEST' && !reportedPlainHttp) {
        reportedPlainHttp = true;
        app.log.warn('Plain HTTP reached the Patchnest HTTPS listener. Update the reverse proxy upstream from http:// to https:// and configure upstream certificate trust.');
      }
    });
    app.addHook('onSend', async (_request, reply) => {
      if (options.tlsManager?.hasPublicCertificate()) {
        reply.header('Strict-Transport-Security', 'max-age=31536000');
      }
    });
  }
  if (ownedDb) app.addHook('onClose', async () => db.close());
  app.setErrorHandler((error, _request, reply) => {
    const message = error instanceof Error ? error.message : 'Internal Server Error';
    const status = error instanceof ApiError ? error.statusCode :
      (typeof error === 'object' && error && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500);
    const sqliteConstraint = /constraint failed|UNIQUE constraint/i.test(message);
    const code = sqliteConstraint ? 409 : status;
    reply.code(code).send({ error: code === 500 ? 'Internal Server Error' : message });
  });
  await app.register(cors, {
    credentials: true,
    origin(origin, callback) {
      const publicOrigin = options.publicOrigin ?? process.env.PATCHNEST_PUBLIC_ORIGIN;
      callback(null, Boolean(origin && publicOrigin && origin === publicOrigin));
    },
  });
  const adminToken = options.adminToken ?? process.env.PATCHNEST_ADMIN_TOKEN;
  const credentialKey = options.credentialKey ?? process.env.PATCHNEST_CREDENTIAL_KEY;
  const releaseCatalog = createReleaseCatalog(options.releaseProvider);
  const auth = registerAuthRoutes(app, {
    db, adminToken, credentialKey,
    publicUrl: options.publicOrigin ?? process.env.PATCHNEST_PUBLIC_ORIGIN,
    allowLegacyBearer: options.allowLegacyBearer ?? process.env.PATCHNEST_ENABLE_LEGACY_TOKEN_AUTH === '1',
    env: { ...(options.authEnv ?? process.env), PATCHNEST_TENANCY_MODE: tenancyMode },
    entraProvider: options.entraProvider,
    ldapConfig: options.ldapConfig,
    ldapAuthenticator: options.ldapAuthenticator,
  });
  const tenancy = registerTenancyRoutes(app, { db, auth, mode: tenancyMode, version: readAppVersion() });
  if (options.tlsManager) {
    const tlsManager = options.tlsManager;
    async function requireWorkspaceSession(request: import('fastify').FastifyRequest): Promise<void> {
      await tenancy.select(request);
      if (!await auth.currentUser(request)) fail('A signed-in account is required', 401);
    }
    async function requirePlatformAdmin(request: import('fastify').FastifyRequest): Promise<void> {
      await auth.authorizeAdmin(request);
      const user = await auth.currentUser(request);
      if (!user) fail('A signed-in account is required', 401);
      if (!user.isPlatformAdmin) fail('Platform administrator access is required', 403);
    }
    app.get('/api/settings/tls/trust', async (request, reply) => {
      await requireWorkspaceSession(request);
      reply.header('Cache-Control', 'no-store');
      const { mode, activeMode, publicOrigin, certificate } = tlsManager.status();
      return { mode, activeMode, publicOrigin,
        certificate: { subject: certificate.subject, issuer: certificate.issuer,
          validTo: certificate.validTo, fingerprint256: certificate.fingerprint256,
          dnsNames: certificate.dnsNames },
        downloadUrl: '/api/settings/tls/certificate' };
    });
    app.get('/api/settings/tls/certificate', async (request, reply) => {
      await requireWorkspaceSession(request);
      reply.header('Cache-Control', 'no-store');
      reply.header('Content-Disposition', 'attachment; filename="patchnest-server-cert.pem"');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.type('application/x-pem-file');
      return tlsManager.publicCertificatePem();
    });
    app.get('/api/server/tls', async (request) => {
      await requirePlatformAdmin(request);
      return tlsManager.status();
    });
    app.put('/api/server/tls', async (request, reply) => {
      await requirePlatformAdmin(request);
      const input = bodyObject(request.body);
      if (input.mode === 'manual') {
        for (const key of Object.keys(input)) if (!['mode', 'certificatePem', 'privateKeyPem'].includes(key)) fail(`Unknown field: ${key}`);
        return tlsManager.installManual(stringValue(input.certificatePem, 'certificatePem', 65536),
          stringValue(input.privateKeyPem, 'privateKeyPem', 32768));
      }
      if (input.mode === 'letsencrypt') {
        for (const key of Object.keys(input)) if (!['mode', 'domain', 'email', 'termsAgreed'].includes(key)) fail(`Unknown field: ${key}`);
        const result = await tlsManager.configureLetsEncrypt(stringValue(input.domain, 'domain', 253),
          stringValue(input.email, 'email', 254), input.termsAgreed === true);
        reply.code(202);
        return result;
      }
      fail('mode must be manual or letsencrypt');
    });
    app.post('/api/server/tls/renew', async (request, reply) => {
      await requirePlatformAdmin(request);
      reply.code(202);
      return tlsManager.queueRenewal();
    });
  }
  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?', 1)[0];
    if (!path.startsWith('/api/') || path === '/api/health' || path.startsWith('/api/auth/') || path === '/api/agents/register' ||
      /^\/api\/agents\/[^/]+\/observations$/.test(path) ||
      (request.method === 'GET' && /^\/api\/agents\/[^/]+\/(?:config|update)$/.test(path)) ||
      (request.method === 'GET' && /^\/api\/agents\/[^/]+\/config-backup\/jobs$/.test(path)) ||
      (request.method === 'POST' && /^\/api\/agents\/[^/]+\/config-backup\/jobs\/[^/]+\/result$/.test(path)) ||
      (request.method === 'POST' && /^\/api\/agents\/[^/]+\/(?:status|events)$/.test(path))) return;
    await auth.authorizeAdmin(request);
  });
  app.get('/api/health', async () => ({ status: 'ok', time: now() }));
  registerConfigBackupRoutes(app, { db, auth, tenancy, tenancyMode, credentialKey });
  app.get('/api/summary', async (request) => {
    const tenant = await tenancy.select(request);
    const query = request.query as JsonObject;
    const siteId = query.siteId === undefined || query.siteId === '' ? null :
      tenancy.site(tenant.id, stringValue(query.siteId, 'siteId', 100)).id;
    return summary(db, tenant.id, siteId);
  });
  for (const entity of ['racks', 'devices', 'cables', 'vlans', 'service-logs'] as Entity[]) registerCrud(app, db, entity, tenancy);
  app.get('/api/agent-releases', async () => {
    try {
      const items = await releaseCatalog.list();
      return { items, total: items.length };
    } catch {
      fail('Official Patchnest releases are temporarily unavailable', 503);
    }
  });
  app.get('/api/agents', async (request) => {
    const tenant = await tenancy.select(request);
    const query = request.query as JsonObject;
    const siteId = query.siteId === undefined || query.siteId === '' ? null :
      tenancy.site(tenant.id, stringValue(query.siteId, 'siteId', 100)).id;
    const rows = all(db, `SELECT a.*,s.name AS site_name,ac.revision AS config_revision,COUNT(d.id) AS device_count FROM agents a
      LEFT JOIN devices d ON d.agent_id = a.id AND d.tenant_id = a.tenant_id
      LEFT JOIN agent_configs ac ON ac.agent_id = a.id
      LEFT JOIN sites s ON s.id = a.site_id WHERE a.tenant_id = ?
      ${siteId ? 'AND a.site_id = ?' : ''} GROUP BY a.id ORDER BY a.name COLLATE NOCASE`,
    ...(siteId ? [tenant.id, siteId] : [tenant.id]));
    return { items: rows.map(mapAgent), total: rows.length };
  });
  app.get('/api/agents/:id', async (request) => {
    const tenant = await tenancy.select(request);
    const { id } = request.params as { id: string };
    const row = get(db, `SELECT a.*,s.name AS site_name,ac.revision AS config_revision,COUNT(d.id) AS device_count FROM agents a
      LEFT JOIN devices d ON d.agent_id = a.id AND d.tenant_id = a.tenant_id
      LEFT JOIN agent_configs ac ON ac.agent_id = a.id
      LEFT JOIN sites s ON s.id = a.site_id WHERE a.id = ? AND a.tenant_id = ? GROUP BY a.id`, id, tenant.id);
    return row ? mapAgent(row) : fail('Not found', 404);
  });
  app.get('/api/agents/:id/update', async (request, reply) => {
    const { id } = request.params as { id: string };
    const agent = authenticatedAgent(db, id, request.headers.authorization);
    let desiredVersion = String(agent.desired_version || '') || null;
    if (!desiredVersion && agent.auto_update) {
      try {
        desiredVersion = (await releaseCatalog.list())[0]?.version ?? null;
      } catch {
        fail('Official Patchnest releases are temporarily unavailable', 503);
      }
    }
    reply.header('Cache-Control', 'no-store');
    return { desiredVersion };
  });
  app.patch('/api/agents/:id/update', async (request) => {
    const tenant = await tenancy.select(request);
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ? AND tenant_id = ?', id, tenant.id)) fail('Agent not found', 404);
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) if (!['autoUpdate', 'desiredVersion'].includes(key)) fail(`Unknown field: ${key}`);
    if (typeof body.autoUpdate !== 'boolean') fail('autoUpdate must be a boolean');
    const desiredVersion = body.desiredVersion === null ? '' : stringValue(body.desiredVersion, 'desiredVersion', 40);
    if (body.autoUpdate && desiredVersion) fail('Choose automatic updates or a specific release');
    if (desiredVersion) {
      if (!isStableVersion(desiredVersion)) fail('desiredVersion must be a stable X.Y.Z version');
      let releases: AgentRelease[];
      try { releases = await releaseCatalog.list(); }
      catch { fail('Official Patchnest releases are temporarily unavailable', 503); }
      if (!releases.some((release) => release.version === desiredVersion)) fail('Release is not available with all agent binaries and checksums');
    }
    const timestamp = now();
    run(db, 'UPDATE agents SET auto_update = ?, desired_version = ?, desired_version_at = ? WHERE id = ? AND tenant_id = ?',
      body.autoUpdate ? 1 : 0, desiredVersion, desiredVersion ? timestamp : null, id, tenant.id);
    const row = get(db, `SELECT a.*,s.name AS site_name,ac.revision AS config_revision,COUNT(d.id) AS device_count FROM agents a
      LEFT JOIN devices d ON d.agent_id = a.id AND d.tenant_id = a.tenant_id
      LEFT JOIN agent_configs ac ON ac.agent_id = a.id
      LEFT JOIN sites s ON s.id = a.site_id WHERE a.id = ? AND a.tenant_id = ? GROUP BY a.id`, id, tenant.id);
    return mapAgent(row!);
  });
  app.post('/api/agents/:id/status', async (request) => {
    const { id } = request.params as { id: string };
    const previous = authenticatedAgent(db, id, request.headers.authorization);
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (!['version', 'os', 'arch', 'hostname', 'installType', 'networks', 'scanInterval', 'appliedConfigRevision',
        'totalAuthorizedHosts', 'maxHosts', 'updateCheckInterval',
        'updateEnabled', 'updateState', 'updateError', 'siteId', 'siteName', 'tenantId'].includes(key)) fail(`Unknown field: ${key}`);
    }
    if (body.siteId !== undefined && body.siteId !== previous.site_id) fail('Agent site does not match enrollment', 409);
    if (body.tenantId !== undefined && body.tenantId !== previous.tenant_id) fail('Agent tenant does not match enrollment', 409);
    const version = stringValue(body.version, 'version', 50);
    if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,49}$/.test(version)) fail('version is invalid');
    const os = stringValue(body.os, 'os', 30);
    const arch = stringValue(body.arch, 'arch', 30);
    const hostname = stringValue(body.hostname, 'hostname', 255);
    const installType = stringValue(body.installType, 'installType', 30);
    if (!['systemd', 'windows-service', 'windows-task', 'manual'].includes(installType)) fail('installType is invalid');
    if (!Array.isArray(body.networks) || body.networks.length > 64) fail('networks must be an array of at most 64 IPv4 CIDRs, ranges, or addresses');
    const networks = body.networks.map((network, index) => stringValue(network, `networks[${index}]`, 50));
    const scanInterval = stringValue(body.scanInterval, 'scanInterval', 50);
    const appliedConfigRevision = body.appliedConfigRevision === undefined || body.appliedConfigRevision === null ? null :
      integerValue(body.appliedConfigRevision, 'appliedConfigRevision', 0, 2_147_483_647);
    const hasScopeMetadata = body.totalAuthorizedHosts !== undefined || body.maxHosts !== undefined;
    const totalAuthorizedHosts = hasScopeMetadata ? integerValue(body.totalAuthorizedHosts, 'totalAuthorizedHosts', 1, 2 ** 32) : null;
    const maxHosts = hasScopeMetadata ? integerValue(body.maxHosts, 'maxHosts', 1, 4096) : null;
    const freshness = hasScopeMetadata ? deviceFreshness(totalAuthorizedHosts!, maxHosts!, scanInterval) :
      { windowMs: activeWindowMs, capped: false };
    const updateCheckInterval = body.updateCheckInterval === undefined ? String(previous.update_check_interval || '') :
      stringValue(body.updateCheckInterval, 'updateCheckInterval', 50);
    if (updateCheckInterval && !/^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/.test(updateCheckInterval))
      fail('updateCheckInterval is invalid');
    if (typeof body.updateEnabled !== 'boolean') fail('updateEnabled must be a boolean');
    const updateState = stringValue(body.updateState, 'updateState', 20);
    if (!['idle', 'downloading', 'applying', 'succeeded', 'failed'].includes(updateState)) fail('updateState is invalid');
    const updateError = body.updateError === undefined || body.updateError === null ? '' :
      safeUpdateError(stringValue(body.updateError, 'updateError', 500));
    const timestamp = now();
    // An agent also reports "succeeded" when it already runs the requested
    // release, and a manual reinstall changes the version without an update.
    const updateInstalled = updateState === 'succeeded' && previous.version !== version &&
      ['downloading', 'applying'].includes(String(previous.update_state));
    const lastUpdateAt = updateInstalled ? timestamp : previous.last_update_at;
    run(db, `UPDATE agents SET version = ?, hostname = ?, platform = ?, architecture = ?, install_type = ?,
      configured_networks_json = ?, scan_interval = ?, applied_config_revision = ?, total_authorized_hosts = ?, max_hosts = ?,
      device_freshness_ms = ?, device_freshness_capped = ?, update_check_interval = ?, update_enabled = ?, update_state = ?, update_error = ?,
      update_status_at = ?, last_update_at = ?, last_seen_at = ? WHERE id = ?`,
      version, hostname, os, arch, installType, JSON.stringify(networks), scanInterval, appliedConfigRevision,
      totalAuthorizedHosts, maxHosts, freshness.windowMs, freshness.capped ? 1 : 0, updateCheckInterval,
      body.updateEnabled ? 1 : 0, updateState, updateError, timestamp,
      lastUpdateAt ? String(lastUpdateAt) : null, timestamp, id);
    if (updateState === 'failed' && (previous.update_state !== 'failed' || previous.update_error !== updateError)) {
      recordServerEvents(id, [{ level: 'error', category: 'update', code: 'update_failed',
        message: updateError ? `Agent update failed: ${updateError}` : 'Agent update failed.' }]);
    } else if (updateInstalled) {
      recordServerEvents(id, [{ level: 'info', category: 'update', code: 'update_succeeded',
        message: `Agent updated to version ${version}.` }]);
    }
    return { accepted: true, reportedAt: timestamp };
  });
  app.post('/api/agents/:id/events', { bodyLimit: 16 * 1024 }, async (request) => {
    const { id } = request.params as { id: string };
    authenticatedAgent(db, id, request.headers.authorization);
    const body = bodyObject(request.body);
    if (Object.keys(body).some((key) => key !== 'events')) fail('Unknown event field');
    if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > 20)
      fail('events must contain 1 to 20 items');
    const events: AgentEventInput[] = body.events.map((item, index) => {
      const event = bodyObject(item);
      if (Object.keys(event).some((key) => !['at', 'level', 'code', 'message', 'targetIp'].includes(key)))
        fail(`events[${index}] has an unknown field`);
      const level = stringValue(event.level, `events[${index}].level`, 10) as AgentEventLevel;
      if (!['info', 'warning', 'error'].includes(level)) fail(`events[${index}].level is invalid`);
      const code = stringValue(event.code, `events[${index}].code`, 40);
      if (!Object.hasOwn(agentEventCategories, code)) fail(`events[${index}].code is invalid`);
      const category = agentEventCategories[code];
      const message = stringValue(event.message, `events[${index}].message`, 300);
      if (!message) fail(`events[${index}].message cannot be empty`);
      const at = optionalDate(event.at, `events[${index}].at`);
      if (!at) fail(`events[${index}].at is required`);
      const targetIp = event.targetIp === undefined || event.targetIp === null ? undefined :
        stringValue(event.targetIp, `events[${index}].targetIp`, 45);
      if (targetIp && isIP(targetIp) !== 4) fail(`events[${index}].targetIp must be IPv4`);
      return { at, level, category, code, message, targetIp };
    });
    recordAgentEvents(db, id, events);
    return { accepted: true, count: events.length };
  });
  app.get('/api/agents/:id/events', async (request, reply) => {
    const tenant = await tenancy.select(request);
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ? AND tenant_id = ?', id, tenant.id)) fail('Agent not found', 404);
    const query = request.query as JsonObject;
    const limit = query.limit === undefined ? 100 : integerValue(Number(query.limit), 'limit', 1, 200);
    const offset = query.offset === undefined ? 0 : integerValue(Number(query.offset), 'offset', 0, 100_000);
    reply.header('Cache-Control', 'no-store');
    return listAgentEvents(db, id, limit, offset);
  });
  app.get('/api/agents/:id/config', async (request) => {
    const { id } = request.params as { id: string };
    const agent = get(db, 'SELECT token_hash,tenant_id FROM agents WHERE id = ?', id);
    if (!agent) fail('Agent not found', 404);
    const header = request.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : '';
    const agentAuthenticated = Boolean(bearer && equalSecrets(hashToken(bearer), String(agent.token_hash)));
    if (!agentAuthenticated) {
      const tenant = await tenancy.select(request);
      if (agent.tenant_id !== tenant.id) fail('Agent not found', 404);
    }
    let config: ReturnType<typeof readAgentConfig>;
    try { config = readAgentConfig(db, id, credentialKey); }
    catch (error) {
      if (agentAuthenticated) recordServerEvents(id, [{ level: 'error', category: 'configuration',
        code: 'config_fetch_failed',
        message: 'The server could not deliver discovery settings. Check PATCHNEST_CREDENTIAL_KEY and stored agent configuration.' }]);
      throw error;
    }
    // Idle checks happen more often than scans. Keep their successful delivery
    // out of the bounded activity history; failures must still be visible.
    const quietPoll = (request.query as { poll?: unknown }).poll === '1';
    if (agentAuthenticated && !quietPoll) recordServerEvents(id, [{ level: 'info', category: 'configuration',
      code: 'config_delivered', message: `Discovery settings delivered: revision ${config.revision}, scan scope ${config.discovery ? `${config.discovery.networks.length} segments` : 'installed local settings'}, SNMP ${config.snmp.enabled ? 'enabled' : 'disabled'}, ${config.snmp.targets.length} switch targets, automatic discovery ${config.snmp.autoDiscover ? 'enabled' : 'disabled'} (${config.snmp.discoveryProfiles.length} profiles).` }]);
    return agentAuthenticated ? config : redactAgentConfig(config);
  });
  app.patch('/api/agents/:id/config', async (request) => {
    const tenant = await tenancy.select(request);
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ? AND tenant_id = ?', id, tenant.id)) fail('Agent not found', 404);
    const config = writeAgentConfig(db, id, request.body, credentialKey);
    recordServerEvents(id, [{ level: 'info', category: 'configuration', code: 'config_saved',
      message: `Discovery settings saved: revision ${config.revision}, scan scope ${config.discovery ? `${config.discovery.networks.length} segments` : 'installed local settings'}, SNMP ${config.snmp.enabled ? 'enabled' : 'disabled'}, ${config.snmp.targets.length} switch targets, automatic discovery ${config.snmp.autoDiscover ? 'enabled' : 'disabled'} (${config.snmp.discoveryProfiles.length} profiles).` }]);
    return redactAgentConfig(config);
  });
  app.get('/api/agents/:id/topology', async (request) => {
    const tenant = await tenancy.select(request);
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ? AND tenant_id = ?', id, tenant.id)) fail('Agent not found', 404);
    return listSwitches(db, id);
  });
  app.get('/api/topology/observed', async (request, reply) => {
    const tenant = await tenancy.select(request);
    const query = request.query as { siteId?: unknown };
    const siteId = query.siteId;
    if (siteId !== undefined && (typeof siteId !== 'string' || !siteId.trim())) fail('siteId must be a nonempty string');
    if (typeof siteId === 'string') tenancy.site(tenant.id, siteId);
    reply.header('Cache-Control', 'no-store');
    return listObservedTopology(db, tenant.id, siteId as string | undefined);
  });
  const layoutScope = (tenantId: string, siteId: unknown): string => {
    if (siteId === undefined || siteId === null || siteId === '' || siteId === ALL_SITES_SCOPE) return ALL_SITES_SCOPE;
    return tenancy.site(tenantId, stringValue(siteId, 'siteId', 100)).id;
  };
  const requireWorkspaceWrite = (tenant: TenantSelection): void => {
    if (tenant.role !== 'member' && tenant.role !== 'owner') fail('Workspace write access is required', 403);
  };
  app.get('/api/topology/layout', async (request, reply) => {
    const tenant = await tenancy.select(request);
    const scope = layoutScope(tenant.id, (request.query as JsonObject).siteId);
    reply.header('Cache-Control', 'no-store');
    return readTopologyLayout(db, tenant.id, scope);
  });
  app.put('/api/topology/layout', async (request) => {
    const tenant = await tenancy.select(request);
    requireWorkspaceWrite(tenant);
    const input = bodyObject(request.body);
    for (const key of Object.keys(input)) if (!['siteId', 'positions'].includes(key)) fail(`Unknown field: ${key}`);
    const scope = layoutScope(tenant.id, input.siteId);
    saveTopologyPositions(db, tenant.id, scope, parseTopologyPositions(input.positions), now());
    return readTopologyLayout(db, tenant.id, scope);
  });
  app.delete('/api/topology/layout', async (request, reply) => {
    const tenant = await tenancy.select(request);
    requireWorkspaceWrite(tenant);
    clearTopologyLayout(db, tenant.id, layoutScope(tenant.id, (request.query as JsonObject).siteId));
    reply.code(204).send();
  });
  app.delete('/api/agents/:id', async (request, reply) => {
    const tenant = await tenancy.select(request);
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ? AND tenant_id = ?', id, tenant.id)) fail('Not found', 404);
    run(db, "UPDATE devices SET status = 'offline' WHERE agent_id = ? AND tenant_id = ?", id, tenant.id);
    const result = db.prepare('DELETE FROM agents WHERE id = ? AND tenant_id = ?').run(id, tenant.id);
    if (!result.changes) fail('Not found', 404);
    reply.code(204).send();
  });
  app.post('/api/agents/register', async (request, reply) => {
    const configuredKey = options.bootstrapKey ?? process.env.PATCHNEST_BOOTSTRAP_KEY;
    const suppliedKey = request.headers['x-bootstrap-key'];
    if (typeof suppliedKey !== 'string' || !suppliedKey) fail('Invalid bootstrap key', 401);
    const site = get(db, `SELECT id,tenant_id,name FROM sites WHERE enrollment_key_hash = ?`, hashToken(suppliedKey));
    const legacy = tenancyMode === 'private' && Boolean(configuredKey && equalSecrets(suppliedKey, configuredKey));
    const enrollment = site ?? (legacy ? get(db, 'SELECT id,tenant_id,name FROM sites WHERE id = ? AND tenant_id = ?',
      DEFAULT_SITE_ID, DEFAULT_TENANT_ID) : undefined);
    if (!enrollment) fail('Invalid bootstrap key', 401);
    const body = bodyObject(request.body);
    const name = stringValue(body.name, 'name', 120);
    const hostname = stringValue(body.hostname, 'hostname', 255);
    const platform = stringValue(body.platform, 'platform', 50);
    const version = body.version === undefined ? '' : stringValue(body.version, 'version', 50);
    if (!name || !hostname || !platform) fail('name, hostname and platform are required');
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    run(db, `INSERT INTO agents (id,tenant_id,site_id,name,hostname,platform,version,token_hash,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, id, String(enrollment.tenant_id), String(enrollment.id), name, hostname, platform,
      version, hashToken(token), now());
    recordServerEvents(id, [{ level: 'info', category: 'agent', code: 'agent_enrolled',
      message: 'Agent enrolled and is ready to report its first scan.' }]);
    reply.code(201);
    return { agentId: id, token, siteId: enrollment.id, siteName: enrollment.name, tenantId: enrollment.tenant_id };
  });
  app.post('/api/agents/:id/observations', async (request) => {
    const { id } = request.params as { id: string };
    const agent = get(db, 'SELECT token_hash,tenant_id,site_id FROM agents WHERE id = ?', id);
    if (!agent) fail('Agent not found', 404);
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer ') || !equalSecrets(hashToken(authorization.slice(7)), String(agent.token_hash))) {
      fail('Invalid agent token', 401);
    }
    const body = bodyObject(request.body);
    const observedAt = optionalDate(body.observedAt, 'observedAt');
    if (!observedAt) fail('observedAt is required');
    if (!Array.isArray(body.hosts) || body.hosts.length > 10_000) fail('hosts must be an array with at most 10,000 items');
    const switches = sanitizeSwitchDiagnostics(db, id, credentialKey, parseSwitches(body.switches));
    const hosts = body.hosts.map((item, index) => {
      const host = bodyObject(item);
      const ip = stringValue(host.ip, `hosts[${index}].ip`, 45);
      if (!isIP(ip)) fail(`hosts[${index}].ip must be an IPv4 or IPv6 address`);
      const mac = host.mac === undefined || host.mac === null ? '' : normalizeMac(stringValue(host.mac, `hosts[${index}].mac`, 30));
      const hostname = host.hostname === undefined || host.hostname === null ? '' : stringValue(host.hostname, `hosts[${index}].hostname`, 255);
      const os = host.os === undefined || host.os === null ? '' : stringValue(host.os, `hosts[${index}].os`, 120);
      const ports = host.ports === undefined || host.ports === null ? [] : host.ports;
      const services = host.services === undefined || host.services === null ? [] : host.services;
      if (!Array.isArray(ports) || ports.length > 1024) fail(`hosts[${index}].ports must be an array of at most 1,024 ports`);
      if (!Array.isArray(services) || services.length > 1024) fail(`hosts[${index}].services must be an array of at most 1,024 strings`);
      return {
        ip, mac, hostname, os,
        ports: [...new Set(ports.map((port) => integerValue(port, 'port', 1, 65535)))].sort((a, b) => a - b),
        services: [...new Set(services.map((service) => stringValue(service, 'service', 100)))],
      };
    });
    const observedNames = new Map<string, string>();
    for (const item of switches) {
      for (const neighbor of item.neighbors) {
        const ip = neighbor.remoteMgmtIp;
        const name = neighbor.remoteSystemName;
        if (typeof ip === 'string' && isIP(ip) && typeof name === 'string' && name && !observedNames.has(ip)) {
          observedNames.set(ip, name);
        }
      }
    }
    // The switch's own SNMP sysName takes precedence over a neighbor's LLDP/CDP label.
    for (const item of switches) if (item.systemName) observedNames.set(item.ip, item.systemName);
    const receivedAt = now();
    const tenantId = String(agent.tenant_id), siteId = String(agent.site_id);
    let cablesWired = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const previousSwitchName = db.prepare('SELECT system_name FROM switch_snapshots WHERE agent_id = ? AND ip = ?');
      const lastKnownSwitchName = db.prepare(`SELECT observed_hostname FROM devices WHERE agent_id = ?
        AND (observed_ip = ? OR ip = ?) AND type = 'switch' AND observed_hostname != '' LIMIT 1`);
      const switchByIp = new Map(switches.map((item) => [item.ip, item]));
      const hostnameFor = (ip: string, hostName = ''): string => {
        const previous = previousSwitchName.get(id, ip) as { system_name: string } | undefined;
        const known = lastKnownSwitchName.get(id, ip, ip) as { observed_hostname: string } | undefined;
        return switchByIp.get(ip)?.systemName || observedNames.get(ip) || previous?.system_name ||
          known?.observed_hostname || hostName;
      };
      const markSeen = db.prepare(`UPDATE devices SET status = 'online', agent_id = ?, first_seen_at = COALESCE(first_seen_at, ?),
        last_seen_at = ? WHERE id = ? AND tenant_id = ? AND site_id = ?`);
      for (const host of hosts) {
        const extra = deviceAtAddress(db, tenantId, siteId, host.ip);
        if (extra && (!host.mac || !extra.mac || extra.mac === host.mac)) {
          rememberAddress(db, extra.deviceId, host.ip, host.mac, receivedAt);
          markSeen.run(id, receivedAt, receivedAt, extra.deviceId, tenantId, siteId);
          continue;
        }
        if (extra) forgetAddress(db, extra.deviceId, host.ip);
        const discoveredHostname = hostnameFor(host.ip, host.hostname);
        let device = host.mac ? get(db, `SELECT * FROM devices WHERE tenant_id = ? AND site_id = ?
          AND source != 'demo' AND (mac = ? OR observed_mac = ?)
          ORDER BY source = 'manual' DESC LIMIT 1`, tenantId, siteId, host.mac, host.mac) : undefined;
        if (!device) device = host.mac
          ? get(db, `SELECT * FROM devices WHERE tenant_id = ? AND site_id = ? AND agent_id = ? AND (observed_ip = ? OR ip = ?)
              AND (mac = ? OR observed_mac = ? OR (mac = '' AND observed_mac = '')) LIMIT 1`,
              tenantId, siteId, id, host.ip, host.ip, host.mac, host.mac)
          : get(db, `SELECT * FROM devices WHERE tenant_id = ? AND site_id = ? AND agent_id = ?
              AND (observed_ip = ? OR ip = ?) LIMIT 1`, tenantId, siteId, id, host.ip, host.ip);
        if (!device) {
          const candidates = all(db, `SELECT * FROM devices WHERE tenant_id = ? AND site_id = ?
            AND source = 'manual' AND ip = ? AND mac = '' AND observed_mac = '' LIMIT 2`,
          tenantId, siteId, host.ip);
          if (candidates.length === 1) device = candidates[0];
        }
        if (device) {
          const manual = device.source === 'manual';
          run(db, `UPDATE devices SET name = ?, hostname = ?, ip = ?, mac = ?, os = ?,
            observed_ip = ?, observed_mac = ?, observed_hostname = ?, observed_os = ?, status = 'online',
            ports_json = ?, services_json = ?, agent_id = ?, first_seen_at = COALESCE(first_seen_at, ?),
            last_seen_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND site_id = ?`,
            manual ? String(device.name) : (discoveredHostname || host.ip),
            manual ? String(device.hostname) : discoveredHostname,
            manual ? String(device.ip) : host.ip,
            manual ? String(device.mac) : (host.mac || String(device.mac ?? '')),
            manual ? String(device.os) : host.os,
            host.ip, host.mac || String(device.observed_mac ?? ''), discoveredHostname, host.os,
            JSON.stringify(host.ports), JSON.stringify(host.services), id, receivedAt, receivedAt, receivedAt,
            String(device.id), tenantId, siteId);
        } else {
          run(db, `INSERT INTO devices (id,tenant_id,site_id,name,hostname,ip,mac,os,status,ports_json,services_json,source,
            agent_id,observed_ip,observed_mac,observed_hostname,observed_os,
            first_seen_at,last_seen_at,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,'online',?,?,'agent',?,?,?,?,?,?,?,?,?)`,
            randomUUID(), tenantId, siteId, discoveredHostname || host.ip, discoveredHostname, host.ip, host.mac, host.os,
            JSON.stringify(host.ports), JSON.stringify(host.services), id, host.ip, host.mac, discoveredHostname, host.os,
            receivedAt, receivedAt, receivedAt, receivedAt);
        }
      }
      saveSwitches(db, id, observedAt, receivedAt, switches);
      for (const item of switches) {
        if (!item.systemName && !item.systemDescription && !item.interfaces.length &&
          !item.neighbors.length && !item.fdb.length && !item.vendor && !item.model &&
          !item.serial && !item.sysObjectId && !item.systemLocation) continue;
        const extra = deviceAtAddress(db, tenantId, siteId, item.ip);
        const itemSerial = reliableSerial(item.serial), extraSerial = reliableSerial(extra?.serial);
        if (extra && (!itemSerial || !extraSerial || itemSerial.toLowerCase() === extraSerial.toLowerCase())) {
          rememberAddress(db, extra.deviceId, item.ip, '', receivedAt);
          markSeen.run(id, receivedAt, receivedAt, extra.deviceId, tenantId, siteId);
          continue;
        }
        if (extra) forgetAddress(db, extra.deviceId, item.ip);
        const discoveredHostname = hostnameFor(item.ip);
        let device = get(db, `SELECT * FROM devices WHERE tenant_id = ? AND site_id = ? AND agent_id = ?
          AND (observed_ip = ? OR ip = ?) AND source != 'demo' LIMIT 1`,
        tenantId, siteId, id, item.ip, item.ip);
        if (!device) {
          const candidates = all(db, `SELECT * FROM devices WHERE tenant_id = ? AND site_id = ?
            AND source = 'manual' AND ip = ? LIMIT 2`, tenantId, siteId, item.ip);
          if (candidates.length === 1) device = candidates[0];
        }
        const recognizedSwitch = item.deviceType === 'switch' &&
          (item.discoveryMode === 'explicit' || item.fdb.length > 0);
        if (device) {
          const manual = device.source === 'manual';
          run(db, `UPDATE devices SET name = ?, hostname = ?, type = ?, vendor = ?, model = ?, serial = ?,
            observed_ip = ?, observed_hostname = ?,
            status = 'online', agent_id = ?, first_seen_at = COALESCE(first_seen_at, ?),
            last_seen_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND site_id = ?`,
          manual ? String(device.name) : (discoveredHostname || String(device.name)),
          manual ? String(device.hostname) : (discoveredHostname || String(device.hostname)),
          !manual && recognizedSwitch && device.type === 'other' ? 'switch' : String(device.type),
          manual ? String(device.vendor) : (item.vendor || String(device.vendor)),
          manual ? String(device.model) : (item.model || String(device.model)),
          manual ? String(device.serial) : (item.serial || String(device.serial)), item.ip,
          discoveredHostname || String(device.observed_hostname ?? ''),
          id, receivedAt, receivedAt, receivedAt, String(device.id), tenantId, siteId);
        } else {
          device = { id: randomUUID() };
          run(db, `INSERT INTO devices (id,tenant_id,site_id,name,hostname,ip,vendor,model,serial,type,status,source,agent_id,
            observed_ip,observed_hostname,first_seen_at,last_seen_at,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,'online','agent',?,?,?,?,?,?,?)`,
          String(device.id), tenantId, siteId, discoveredHostname || item.ip, discoveredHostname, item.ip,
          item.vendor, item.model, item.serial, recognizedSwitch ? 'switch' : 'other',
          id, item.ip, discoveredHostname, receivedAt, receivedAt, receivedAt, receivedAt);
        }
        consolidateDevice(db, tenantId, siteId, String(device.id), receivedAt);
      }
      cablesWired = wireObservedCables(db, tenantId, siteId, receivedAt);
      run(db, 'UPDATE agents SET last_seen_at = ? WHERE id = ? AND tenant_id = ? AND site_id = ?',
        receivedAt, id, tenantId, siteId);
      run(db, 'INSERT INTO agent_runs (id,agent_id,observed_at,received_at,host_count,switch_count) VALUES (?,?,?,?,?,?)',
        randomUUID(), id, observedAt, receivedAt, hosts.length, switches.length);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const observationEvents: AgentEventInput[] = [{ level: 'info',
      category: 'discovery', code: 'observation_received',
      message: `Observation accepted: ${hosts.length} hosts and ${switches.length} switch reports.` }];
    for (const item of switches) {
      if (item.error) observationEvents.push({ level: 'error', category: 'switch', code: 'switch_poll_failed',
        message: item.error, targetIp: item.ip });
      else if (item.warnings.length) observationEvents.push({ level: 'warning', category: 'switch', code: 'switch_poll_warning',
        message: item.warnings.join(' · '), targetIp: item.ip });
    }
    recordServerEvents(id, observationEvents);
    return { accepted: true, count: hosts.length, switchCount: switches.length, cablesWired, observedAt };
  });
  app.get('/api/agents/:id/runs', async (request) => {
    const tenant = await tenancy.select(request);
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ? AND tenant_id = ?', id, tenant.id)) fail('Agent not found', 404);
    const rows = all(db, 'SELECT id, observed_at, received_at, host_count, switch_count FROM agent_runs WHERE agent_id = ? ORDER BY received_at DESC LIMIT 100', id);
    return { items: rows.map((r) => ({ id: r.id, observedAt: r.observed_at, receivedAt: r.received_at,
      hostCount: r.host_count, switchCount: r.switch_count })), total: rows.length };
  });
  if (options.serveWeb ?? true) serveBuiltWeb(app, options.webDist ?? resolve(fileURLToPath(new URL('.', import.meta.url)), '../../web'));
  return app;
}
