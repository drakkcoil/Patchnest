import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { openDatabase, type PatchnestDatabase } from './db.js';
import { createReleaseCatalog, isStableVersion, type AgentRelease } from './releases.js';
import { listSwitches, parseSwitches, readAgentConfig, redactAgentConfig, sanitizeSwitchDiagnostics, saveSwitches, writeAgentConfig } from './discovery.js';
import { registerAuthRoutes } from './auth/routes.js';
import type { EntraProvider } from './auth/entra.js';
import type { LdapConfig, LdapIdentity } from './auth/ldap.js';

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
  serveWeb?: boolean;
  webDist?: string;
  logger?: boolean;
  releaseProvider?: () => Promise<AgentRelease[]>;
}

const activeWindowMs = 30 * 60 * 1000;
const now = () => new Date().toISOString();
const hashToken = (value: string) => createHash('sha256').update(value).digest('hex');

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
function nullableString(value: unknown, name: string): string | null {
  if (value === null || value === '') return null;
  return stringValue(value, name, 100);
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
    id: row.id, name: row.name, site: row.site, floor: row.floor, room: row.room, heightU: row.height_u,
    powerCapacityWatts: row.power_capacity_watts, notes: row.notes, source: row.source,
    occupiedU: row.occupied_u ?? 0, deviceCount: row.device_count ?? 0,
    powerDrawWatts: row.power_draw_watts ?? 0,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapDevice(row: Row): Row {
  let status = row.status;
  if (row.agent_id && status === 'online' && !isFresh(row.last_seen_at)) status = 'offline';
  return {
    id: row.id, name: row.name, hostname: row.hostname, ip: row.ip, mac: row.mac,
    vendor: row.vendor, model: row.model, serial: row.serial, os: row.os, type: row.type,
    status, rackId: row.rack_id, rackName: row.rack_name ?? null,
    vlanId: row.vlan_id, vlanName: row.vlan_name ?? null, rackUnit: row.rack_unit,
    rackHeightU: row.rack_height_u, powerDrawWatts: row.power_draw_watts,
    ports: parseJsonList(row.ports_json), services: parseJsonList(row.services_json),
    notes: row.notes, source: row.source, agentId: row.agent_id, agentName: row.agent_name ?? null,
    observedByAgent: Boolean(row.first_seen_at), observedIp: row.observed_ip,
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
    source: row.source, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapVlan(row: Row): Row {
  return {
    id: row.id, number: row.number, name: row.name, subnet: row.subnet, gateway: row.gateway,
    site: row.site, notes: row.notes, source: row.source,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapServiceLog(row: Row): Row {
  return {
    id: row.id, deviceId: row.device_id, deviceName: row.device_name ?? null,
    title: row.title, details: row.details, performedAt: row.performed_at,
    nextDueAt: row.next_due_at, source: row.source, createdAt: row.created_at,
  };
}
function mapAgent(row: Row): Row {
  return {
    id: row.id, name: row.name, hostname: row.hostname, platform: row.platform,
    version: row.version, status: isFresh(row.last_seen_at) ? 'online' : 'offline',
    lastSeenAt: row.last_seen_at, createdAt: row.created_at, deviceCount: row.device_count ?? 0,
    arch: row.architecture || null, installType: row.install_type || null,
    networks: parseJsonList(row.configured_networks_json), scanInterval: row.scan_interval || null,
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

const deviceSelect = `SELECT d.*, r.name AS rack_name, v.name AS vlan_name, a.name AS agent_name
  FROM devices d LEFT JOIN racks r ON r.id = d.rack_id
  LEFT JOIN vlans v ON v.id = d.vlan_id LEFT JOIN agents a ON a.id = d.agent_id`;
const rackSelect = `SELECT r.*, COALESCE(SUM(d.rack_height_u), 0) AS occupied_u,
  COALESCE(SUM(d.power_draw_watts), 0) AS power_draw_watts, COUNT(d.id) AS device_count
  FROM racks r LEFT JOIN devices d ON d.rack_id = r.id`;
const cableSelect = `SELECT c.*, f.name AS from_device_name, t.name AS to_device_name FROM cables c
  LEFT JOIN devices f ON f.id = c.from_device_id LEFT JOIN devices t ON t.id = c.to_device_id`;
const logSelect = `SELECT l.*, d.name AS device_name FROM service_logs l LEFT JOIN devices d ON d.id = l.device_id`;

function readEntity(db: PatchnestDatabase, entity: Entity, id: string): Row | undefined {
  if (entity === 'devices') { const row = get(db, `${deviceSelect} WHERE d.id = ?`, id); return row && mapDevice(row); }
  if (entity === 'racks') { const row = get(db, `${rackSelect} WHERE r.id = ? GROUP BY r.id`, id); return row && mapRack(row); }
  if (entity === 'cables') { const row = get(db, `${cableSelect} WHERE c.id = ?`, id); return row && mapCable(row); }
  if (entity === 'vlans') { const row = get(db, 'SELECT * FROM vlans WHERE id = ?', id); return row && mapVlan(row); }
  const row = get(db, `${logSelect} WHERE l.id = ?`, id);
  return row && mapServiceLog(row);
}

function listEntity(db: PatchnestDatabase, entity: Entity, query: JsonObject): { items: Row[]; total: number } {
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : '';
  const source = typeof query.source === 'string' ? query.source : '';
  const where: string[] = [];
  const args: Scalar[] = [];
  let sql = '';
  let countSql = '';
  let order = '';
  let mapper: (row: Row) => Row;
  if (entity === 'devices') {
    sql = deviceSelect; countSql = 'SELECT COUNT(*) AS n FROM devices d'; order = ' ORDER BY d.name COLLATE NOCASE'; mapper = mapDevice;
    if (q) { where.push('(d.name LIKE ? OR d.hostname LIKE ? OR d.ip LIKE ? OR d.mac LIKE ?)'); args.push(...Array(4).fill(`%${q}%`)); }
    if (source) { where.push('d.source = ?'); args.push(source); }
    if (typeof query.rackId === 'string') { where.push('d.rack_id = ?'); args.push(query.rackId); }
    if (typeof query.vlanId === 'string') { where.push('d.vlan_id = ?'); args.push(query.vlanId); }
    if (typeof query.type === 'string') { where.push('d.type = ?'); args.push(query.type); }
    if (query.status === 'online') {
      where.push("(d.status = 'online' AND (d.agent_id IS NULL OR d.last_seen_at >= ?))");
      args.push(new Date(Date.now() - activeWindowMs).toISOString());
    } else if (query.status === 'offline') {
      where.push("(d.status = 'offline' OR (d.agent_id IS NOT NULL AND d.status = 'online' AND (d.last_seen_at IS NULL OR d.last_seen_at < ?)))");
      args.push(new Date(Date.now() - activeWindowMs).toISOString());
    } else if (query.status === 'unknown') {
      where.push("d.status = 'unknown'");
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
    sql = 'SELECT * FROM vlans v'; countSql = 'SELECT COUNT(*) AS n FROM vlans v'; order = ' ORDER BY v.number'; mapper = mapVlan;
    if (q) { where.push('(v.name LIKE ? OR v.subnet LIKE ? OR v.site LIKE ?)'); args.push(...Array(3).fill(`%${q}%`)); }
    if (source) { where.push('v.source = ?'); args.push(source); }
  } else {
    sql = logSelect; countSql = 'SELECT COUNT(*) AS n FROM service_logs l'; order = ' ORDER BY l.performed_at DESC'; mapper = mapServiceLog;
    if (q) { where.push('(l.title LIKE ? OR l.details LIKE ?)'); args.push(...Array(2).fill(`%${q}%`)); }
    if (source) { where.push('l.source = ?'); args.push(source); }
    if (typeof query.deviceId === 'string') { where.push('l.device_id = ?'); args.push(query.deviceId); }
  }
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const limit = query.limit === undefined ? 10_000 : integerValue(Number(query.limit), 'limit', 1, 10_000);
  const offset = query.offset === undefined ? 0 : integerValue(Number(query.offset), 'offset', 0, 1_000_000);
  const total = Number(get(db, countSql + clause, ...args)?.n ?? 0);
  if (entity === 'racks') sql += clause + ' GROUP BY r.id'; else sql += clause;
  const rows = all(db, sql + order + ' LIMIT ? OFFSET ?', ...args, limit, offset);
  return { items: rows.map(mapper), total };
}

type FieldKind = 'string' | 'nullableString' | 'int' | 'nullableInt' | 'date' | 'nullableDate';
interface Field { key: string; column: string; kind: FieldKind; required?: boolean; max?: number; min?: number; }
const fields: Record<Entity, Field[]> = {
  racks: [
    { key: 'name', column: 'name', kind: 'string', required: true, max: 120 },
    { key: 'site', column: 'site', kind: 'string', max: 120 },
    { key: 'floor', column: 'floor', kind: 'string', max: 50 },
    { key: 'room', column: 'room', kind: 'string', max: 120 },
    { key: 'heightU', column: 'height_u', kind: 'int', min: 1, max: 64 },
    { key: 'powerCapacityWatts', column: 'power_capacity_watts', kind: 'int', min: 0, max: 1_000_000 },
    { key: 'notes', column: 'notes', kind: 'string', max: 10_000 },
  ],
  devices: [
    { key: 'name', column: 'name', kind: 'string', required: true, max: 120 },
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
    { key: 'notes', column: 'notes', kind: 'string', max: 10_000 },
  ],
  cables: [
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
    { key: 'number', column: 'number', kind: 'int', required: true, min: 1, max: 4094 },
    { key: 'name', column: 'name', kind: 'string', required: true, max: 120 },
    { key: 'subnet', column: 'subnet', kind: 'string', max: 100 },
    { key: 'gateway', column: 'gateway', kind: 'string', max: 45 },
    { key: 'site', column: 'site', kind: 'string', max: 120 },
    { key: 'notes', column: 'notes', kind: 'string', max: 10_000 },
  ],
  'service-logs': [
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
      if (field.required && !parsed) fail(`${field.key} cannot be empty`);
      result[field.column] = field.key === 'mac' ? normalizeMac(parsed) : parsed;
    } else if (field.kind === 'nullableString') {
      result[field.column] = nullableString(value, field.key);
    } else if (field.kind === 'int' || field.kind === 'nullableInt') {
      result[field.column] = field.kind === 'nullableInt' && value === null ? null : integerValue(value, field.key, field.min ?? 0, field.max ?? 1_000_000);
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

function assertReferences(db: PatchnestDatabase, entity: Entity, data: Record<string, Scalar>, current?: Row): void {
  if (entity === 'racks' && current && data.height_u !== undefined) {
    const top = get(db, `SELECT MAX(rack_unit + rack_height_u - 1) AS top_unit FROM devices
      WHERE rack_id = ? AND rack_unit IS NOT NULL`, String(current.id));
    if (Number(top?.top_unit ?? 0) > Number(data.height_u)) fail('Existing devices extend beyond rack height');
  }
  if (entity === 'devices') {
    const rackId = data.rack_id === undefined ? current?.rack_id : data.rack_id;
    const rackUnit = data.rack_unit === undefined ? current?.rack_unit : data.rack_unit;
    const rackHeightU = data.rack_height_u === undefined ? current?.rack_height_u : data.rack_height_u;
    if (rackId) {
      const rack = get(db, 'SELECT height_u FROM racks WHERE id = ?', String(rackId));
      if (!rack) fail('rackId does not exist');
      if (rackUnit && Number(rackUnit) + Number(rackHeightU ?? 1) - 1 > Number(rack.height_u)) fail('Device extends beyond rack height');
      if (rackUnit) {
        const overlap = get(db, `SELECT id FROM devices WHERE rack_id = ? AND id <> ? AND rack_unit IS NOT NULL
          AND rack_unit <= ? AND rack_unit + rack_height_u - 1 >= ? LIMIT 1`,
          String(rackId), String(current?.id ?? ''), Number(rackUnit) + Number(rackHeightU ?? 1) - 1, Number(rackUnit));
        if (overlap) fail('Rack units are already occupied');
      }
    }
    const vlanId = data.vlan_id === undefined ? current?.vlan_id : data.vlan_id;
    if (vlanId && !get(db, 'SELECT id FROM vlans WHERE id = ?', String(vlanId))) fail('vlanId does not exist');
  }
  if (entity === 'cables') {
    for (const key of ['from_device_id', 'to_device_id']) {
      const id = data[key] === undefined ? current?.[key] : data[key];
      if (!id || !get(db, 'SELECT id FROM devices WHERE id = ?', String(id))) fail(`${key} does not exist`);
    }
  }
  if (entity === 'service-logs') {
    const id = data.device_id === undefined ? current?.device_id : data.device_id;
    if (!id || !get(db, 'SELECT id FROM devices WHERE id = ?', String(id))) fail('deviceId does not exist');
  }
}

function insertEntity(db: PatchnestDatabase, entity: Entity, body: JsonObject): Row {
  const data = parseFields(entity, body, true);
  assertReferences(db, entity, data);
  const id = randomUUID();
  const timestamp = now();
  const table = entity === 'service-logs' ? 'service_logs' : entity;
  const columns = ['id', ...Object.keys(data), 'source', 'created_at'];
  const values: Scalar[] = [id, ...Object.values(data), 'manual', timestamp];
  if (entity !== 'service-logs') { columns.push('updated_at'); values.push(timestamp); }
  run(db, `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, ...values);
  return readEntity(db, entity, id)!;
}

function updateEntity(db: PatchnestDatabase, entity: Entity, id: string, body: JsonObject): Row {
  if (entity === 'service-logs') fail('Service logs are immutable; add a new entry', 405);
  const table = entity;
  const current = get(db, `SELECT * FROM ${table} WHERE id = ?`, id);
  if (!current) fail('Not found', 404);
  const data = parseFields(entity, body, false);
  if (!Object.keys(data).length) fail('No fields to update');
  assertReferences(db, entity, data, current);
  if (entity === 'devices' && current.source === 'agent') data.source = 'manual';
  data.updated_at = now();
  const columns = Object.keys(data);
  run(db, `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(',')} WHERE id = ?`, ...Object.values(data), id);
  return readEntity(db, entity, id)!;
}

function deleteEntity(db: PatchnestDatabase, entity: Entity, id: string): void {
  const table = entity === 'service-logs' ? 'service_logs' : entity;
  const result = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  if (result.changes === 0) fail('Not found', 404);
}

function summary(db: PatchnestDatabase): Row {
  const devices = all(db, 'SELECT status, agent_id, last_seen_at, source FROM devices');
  const online = devices.filter((d) => d.status === 'online' && (!d.agent_id || isFresh(d.last_seen_at))).length;
  const offline = devices.filter((d) => d.status === 'offline' || (d.agent_id && d.status === 'online' && !isFresh(d.last_seen_at))).length;
  const agents = all(db, 'SELECT last_seen_at FROM agents');
  const rack = get(db, `SELECT COUNT(*) AS total, COALESCE(SUM(height_u),0) AS total_u,
    COALESCE(SUM(power_capacity_watts),0) AS power_capacity FROM racks`)!;
  const used = get(db, `SELECT COALESCE(SUM(CASE WHEN rack_id IS NOT NULL THEN rack_height_u ELSE 0 END),0) AS occupied_u,
    COALESCE(SUM(CASE WHEN rack_id IS NOT NULL THEN power_draw_watts ELSE 0 END),0) AS power_draw FROM devices`)!;
  return {
    devices: { total: devices.length, online, offline, unknown: devices.length - online - offline },
    agents: { total: agents.length, online: agents.filter((a) => isFresh(a.last_seen_at)).length },
    racks: { total: rack.total, occupiedUnits: used.occupied_u, totalUnits: rack.total_u },
    cables: { total: get(db, 'SELECT COUNT(*) AS n FROM cables')!.n },
    vlans: { total: get(db, 'SELECT COUNT(*) AS n FROM vlans')!.n },
    power: { drawWatts: used.power_draw, capacityWatts: rack.power_capacity },
    demoRecords: devices.filter((d) => d.source === 'demo').length,
    lastScanAt: get(db, 'SELECT MAX(received_at) AS value FROM agent_runs')?.value ?? null,
  };
}

function registerCrud(app: FastifyInstance, db: PatchnestDatabase, entity: Entity): void {
  const base = `/api/${entity}`;
  app.get(base, async (request) => listEntity(db, entity, request.query as JsonObject));
  app.get(`${base}/:id`, async (request) => {
    const { id } = request.params as { id: string };
    return readEntity(db, entity, id) ?? fail('Not found', 404);
  });
  app.post(base, async (request, reply) => {
    const item = insertEntity(db, entity, bodyObject(request.body));
    reply.code(201);
    return item;
  });
  if (entity !== 'service-logs') app.patch(`${base}/:id`, async (request) => {
    const { id } = request.params as { id: string };
    return updateEntity(db, entity, id, bodyObject(request.body));
  });
  app.delete(`${base}/:id`, async (request, reply) => {
    const { id } = request.params as { id: string };
    deleteEntity(db, entity, id);
    reply.code(204).send();
  });
}

function serveBuiltWeb(app: FastifyInstance, webDist: string): void {
  const root = resolve(webDist);
  if (!existsSync(join(root, 'index.html'))) return;
  const publicFiles = new Set(['index.html', 'app.js', 'core.css', 'styles.css', 'favicon.svg',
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
  const app = Fastify({
    logger: options.logger ?? false, bodyLimit: 5 * 1024 * 1024,
    trustProxy: options.trustProxy ?? process.env.PATCHNEST_TRUST_PROXY ?? false,
  });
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
    env: options.authEnv,
    entraProvider: options.entraProvider,
    ldapConfig: options.ldapConfig,
    ldapAuthenticator: options.ldapAuthenticator,
  });
  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?', 1)[0];
    if (!path.startsWith('/api/') || path === '/api/health' || path.startsWith('/api/auth/') || path === '/api/agents/register' ||
      /^\/api\/agents\/[^/]+\/observations$/.test(path) ||
      (request.method === 'GET' && /^\/api\/agents\/[^/]+\/(?:config|update)$/.test(path)) ||
      (request.method === 'POST' && /^\/api\/agents\/[^/]+\/status$/.test(path))) return;
    await auth.authorizeAdmin(request);
  });
  app.get('/api/health', async () => ({ status: 'ok', time: now() }));
  app.get('/api/summary', async () => summary(db));
  for (const entity of ['racks', 'devices', 'cables', 'vlans', 'service-logs'] as Entity[]) registerCrud(app, db, entity);
  app.get('/api/agent-releases', async () => {
    try {
      const items = await releaseCatalog.list();
      return { items, total: items.length };
    } catch {
      fail('Official Patchnest releases are temporarily unavailable', 503);
    }
  });
  app.get('/api/agents', async () => {
    const rows = all(db, `SELECT a.*, COUNT(d.id) AS device_count FROM agents a
      LEFT JOIN devices d ON d.agent_id = a.id GROUP BY a.id ORDER BY a.name COLLATE NOCASE`);
    return { items: rows.map(mapAgent), total: rows.length };
  });
  app.get('/api/agents/:id', async (request) => {
    const { id } = request.params as { id: string };
    const row = get(db, `SELECT a.*, COUNT(d.id) AS device_count FROM agents a
      LEFT JOIN devices d ON d.agent_id = a.id WHERE a.id = ? GROUP BY a.id`, id);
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
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ?', id)) fail('Agent not found', 404);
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
    run(db, 'UPDATE agents SET auto_update = ?, desired_version = ?, desired_version_at = ? WHERE id = ?',
      body.autoUpdate ? 1 : 0, desiredVersion, desiredVersion ? timestamp : null, id);
    const row = get(db, `SELECT a.*, COUNT(d.id) AS device_count FROM agents a
      LEFT JOIN devices d ON d.agent_id = a.id WHERE a.id = ? GROUP BY a.id`, id);
    return mapAgent(row!);
  });
  app.post('/api/agents/:id/status', async (request) => {
    const { id } = request.params as { id: string };
    const previous = authenticatedAgent(db, id, request.headers.authorization);
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (!['version', 'os', 'arch', 'hostname', 'installType', 'networks', 'scanInterval', 'updateCheckInterval',
        'updateEnabled', 'updateState', 'updateError'].includes(key)) fail(`Unknown field: ${key}`);
    }
    const version = stringValue(body.version, 'version', 50);
    if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,49}$/.test(version)) fail('version is invalid');
    const os = stringValue(body.os, 'os', 30);
    const arch = stringValue(body.arch, 'arch', 30);
    const hostname = stringValue(body.hostname, 'hostname', 255);
    const installType = stringValue(body.installType, 'installType', 30);
    if (!['systemd', 'windows-task', 'manual'].includes(installType)) fail('installType is invalid');
    if (!Array.isArray(body.networks) || body.networks.length > 64) fail('networks must be an array of at most 64 CIDRs');
    const networks = body.networks.map((network, index) => stringValue(network, `networks[${index}]`, 50));
    const scanInterval = stringValue(body.scanInterval, 'scanInterval', 50);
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
    const lastUpdateAt = updateState === 'succeeded' &&
      (previous.update_state !== 'succeeded' || previous.version !== version) ? timestamp : previous.last_update_at;
    run(db, `UPDATE agents SET version = ?, hostname = ?, platform = ?, architecture = ?, install_type = ?,
      configured_networks_json = ?, scan_interval = ?, update_check_interval = ?, update_enabled = ?, update_state = ?, update_error = ?,
      update_status_at = ?, last_update_at = ?, last_seen_at = ? WHERE id = ?`,
      version, hostname, os, arch, installType, JSON.stringify(networks), scanInterval, updateCheckInterval,
      body.updateEnabled ? 1 : 0, updateState, updateError, timestamp,
      lastUpdateAt ? String(lastUpdateAt) : null, timestamp, id);
    return { accepted: true, reportedAt: timestamp };
  });
  app.get('/api/agents/:id/config', async (request) => {
    const { id } = request.params as { id: string };
    const agent = get(db, 'SELECT token_hash FROM agents WHERE id = ?', id);
    if (!agent) fail('Agent not found', 404);
    const header = request.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : '';
    const agentAuthenticated = Boolean(bearer && equalSecrets(hashToken(bearer), String(agent.token_hash)));
    if (!agentAuthenticated) await auth.authorizeAdmin(request);
    const config = readAgentConfig(db, id, credentialKey);
    return agentAuthenticated ? config : redactAgentConfig(config);
  });
  app.patch('/api/agents/:id/config', async (request) => {
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ?', id)) fail('Agent not found', 404);
    return redactAgentConfig(writeAgentConfig(db, id, request.body, credentialKey));
  });
  app.get('/api/agents/:id/topology', async (request) => {
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ?', id)) fail('Agent not found', 404);
    return listSwitches(db, id);
  });
  app.delete('/api/agents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    run(db, "UPDATE devices SET status = 'offline' WHERE agent_id = ?", id);
    const result = db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    if (!result.changes) fail('Not found', 404);
    reply.code(204).send();
  });
  app.post('/api/agents/register', async (request, reply) => {
    const configuredKey = options.bootstrapKey ?? process.env.PATCHNEST_BOOTSTRAP_KEY;
    if (!configuredKey) fail('Agent registration is disabled until PATCHNEST_BOOTSTRAP_KEY is set', 503);
    const suppliedKey = request.headers['x-bootstrap-key'];
    if (typeof suppliedKey !== 'string' || !equalSecrets(suppliedKey, configuredKey)) fail('Invalid bootstrap key', 401);
    const body = bodyObject(request.body);
    const name = stringValue(body.name, 'name', 120);
    const hostname = stringValue(body.hostname, 'hostname', 255);
    const platform = stringValue(body.platform, 'platform', 50);
    const version = body.version === undefined ? '' : stringValue(body.version, 'version', 50);
    if (!name || !hostname || !platform) fail('name, hostname and platform are required');
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    run(db, `INSERT INTO agents (id,name,hostname,platform,version,token_hash,created_at)
      VALUES (?,?,?,?,?,?,?)`, id, name, hostname, platform, version, hashToken(token), now());
    reply.code(201);
    return { agentId: id, token };
  });
  app.post('/api/agents/:id/observations', async (request) => {
    const { id } = request.params as { id: string };
    const agent = get(db, 'SELECT token_hash FROM agents WHERE id = ?', id);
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
    const receivedAt = now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const host of hosts) {
        let device = host.mac ? get(db, `SELECT * FROM devices WHERE source != 'demo' AND (mac = ? OR observed_mac = ?)
          ORDER BY source = 'manual' DESC LIMIT 1`, host.mac, host.mac) : undefined;
        if (!device) device = host.mac
          ? get(db, `SELECT * FROM devices WHERE agent_id = ? AND (observed_ip = ? OR ip = ?)
              AND (mac = ? OR observed_mac = ? OR (mac = '' AND observed_mac = '')) LIMIT 1`,
              id, host.ip, host.ip, host.mac, host.mac)
          : get(db, 'SELECT * FROM devices WHERE agent_id = ? AND (observed_ip = ? OR ip = ?) LIMIT 1', id, host.ip, host.ip);
        if (!device) {
          const candidates = all(db, `SELECT * FROM devices WHERE source = 'manual' AND ip = ?
            AND mac = '' AND observed_mac = '' LIMIT 2`, host.ip);
          if (candidates.length === 1) device = candidates[0];
        }
        if (device) {
          const manual = device.source === 'manual';
          run(db, `UPDATE devices SET name = ?, hostname = ?, ip = ?, mac = ?, os = ?,
            observed_ip = ?, observed_mac = ?, observed_hostname = ?, observed_os = ?, status = 'online',
            ports_json = ?, services_json = ?, agent_id = ?, first_seen_at = COALESCE(first_seen_at, ?),
            last_seen_at = ?, updated_at = ? WHERE id = ?`,
            manual ? String(device.name) : (host.hostname || host.ip),
            manual ? String(device.hostname) : host.hostname,
            manual ? String(device.ip) : host.ip,
            manual ? String(device.mac) : (host.mac || String(device.mac ?? '')),
            manual ? String(device.os) : host.os,
            host.ip, host.mac || String(device.observed_mac ?? ''), host.hostname, host.os,
            JSON.stringify(host.ports), JSON.stringify(host.services), id, receivedAt, receivedAt, receivedAt, String(device.id));
        } else {
          run(db, `INSERT INTO devices (id,name,hostname,ip,mac,os,status,ports_json,services_json,source,
            agent_id,observed_ip,observed_mac,observed_hostname,observed_os,
            first_seen_at,last_seen_at,created_at,updated_at)
            VALUES (?,?,?,?,?,?,'online',?,?,'agent',?,?,?,?,?,?,?,?,?)`,
            randomUUID(), host.hostname || host.ip, host.hostname, host.ip, host.mac, host.os,
            JSON.stringify(host.ports), JSON.stringify(host.services), id, host.ip, host.mac, host.hostname, host.os,
            receivedAt, receivedAt, receivedAt, receivedAt);
        }
      }
      saveSwitches(db, id, observedAt, receivedAt, switches);
      run(db, 'UPDATE agents SET last_seen_at = ? WHERE id = ?', receivedAt, id);
      run(db, 'INSERT INTO agent_runs (id,agent_id,observed_at,received_at,host_count,switch_count) VALUES (?,?,?,?,?,?)',
        randomUUID(), id, observedAt, receivedAt, hosts.length, switches.length);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { accepted: true, count: hosts.length, switchCount: switches.length, observedAt };
  });
  app.get('/api/agents/:id/runs', async (request) => {
    const { id } = request.params as { id: string };
    if (!get(db, 'SELECT id FROM agents WHERE id = ?', id)) fail('Agent not found', 404);
    const rows = all(db, 'SELECT id, observed_at, received_at, host_count, switch_count FROM agent_runs WHERE agent_id = ? ORDER BY received_at DESC LIMIT 100', id);
    return { items: rows.map((r) => ({ id: r.id, observedAt: r.observed_at, receivedAt: r.received_at,
      hostCount: r.host_count, switchCount: r.switch_count })), total: rows.length };
  });
  if (options.serveWeb ?? true) serveBuiltWeb(app, options.webDist ?? resolve(fileURLToPath(new URL('.', import.meta.url)), '../../web'));
  return app;
}
