import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { PatchnestDatabase } from './db.js';

type JsonObject = Record<string, unknown>;
type SnmpVersion = '1' | '2c' | '3';
type SecurityLevel = 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
type AuthProtocol = 'MD5' | 'SHA' | 'SHA224' | 'SHA256' | 'SHA384' | 'SHA512';
type PrivProtocol = 'DES' | 'AES' | 'AES192' | 'AES256' | 'AES192C' | 'AES256C';

interface CollectOptions {
  system: boolean;
  interfaces: boolean;
  lldp: boolean;
  cdp: boolean;
  fdb: boolean;
}

interface SnmpSettings {
  port: number;
  version: SnmpVersion;
  community?: string;
  username?: string;
  securityLevel?: SecurityLevel;
  authProtocol?: AuthProtocol;
  authPassword?: string;
  privProtocol?: PrivProtocol;
  privPassword?: string;
  contextName?: string;
  timeoutMs: number;
  retries: number;
  collect: CollectOptions;
}

interface SnmpTarget extends SnmpSettings {
  id: string;
  host: string;
}

interface DiscoveryProfile extends SnmpSettings {
  id: string;
  name: string;
}

interface ScanSettings {
  networks: string[];
  ports?: number[];
  scanInterval?: string;
  maxHosts?: number;
}

export interface AgentDiscoveryConfig {
  revision: number;
  discovery: ScanSettings | null;
  snmp: { enabled: boolean; autoDiscover: boolean; discoveryProfiles: DiscoveryProfile[]; targets: SnmpTarget[] };
}

export class DiscoveryError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

function fail(message: string, statusCode = 400): never { throw new DiscoveryError(message, statusCode); }
function object(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(`${name} must be an object`);
  return value as JsonObject;
}
function str(value: unknown, name: string, max: number, required = false): string {
  if (typeof value !== 'string') return fail(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max || (required && !trimmed)) return fail(`${name} must contain 1 to ${max} characters`);
  return trimmed;
}
function int(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    return fail(`${name} must be an integer from ${min} to ${max}`);
  }
  return value as number;
}
function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') return fail(`${name} must be a boolean`);
  return value;
}
function choice<T extends string>(value: unknown, name: string, options: readonly T[]): T {
  if (typeof value !== 'string' || !options.includes(value as T)) return fail(`${name} must be one of ${options.join(', ')}`);
  return value as T;
}

const authProtocols = ['MD5', 'SHA', 'SHA224', 'SHA256', 'SHA384', 'SHA512'] as const;
const privProtocols = ['DES', 'AES', 'AES192', 'AES256', 'AES192C', 'AES256C'] as const;
const collectKeys = ['system', 'interfaces', 'lldp', 'cdp', 'fdb'] as const;

export function emptyAgentConfig(): AgentDiscoveryConfig {
  return { revision: 0, discovery: null,
    snmp: { enabled: false, autoDiscover: false, discoveryProfiles: [], targets: [] } };
}

function encryptionKey(secret: string | undefined): Buffer {
  if (!secret || secret.length < 32) {
    return fail('PATCHNEST_CREDENTIAL_KEY must be set to at least 32 characters to save or read discovery credentials', 503);
  }
  return createHash('sha256').update(secret).digest();
}

function encrypt(value: AgentDiscoveryConfig, secret: string | undefined): string {
  const key = encryptionKey(secret);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const payload = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), payload.toString('base64url')].join('.');
}

function decrypt(value: string, secret: string | undefined): AgentDiscoveryConfig {
  const key = encryptionKey(secret);
  const [format, nonceText, tagText, payloadText, extra] = value.split('.');
  if (format !== 'v1' || !nonceText || !tagText || !payloadText || extra) return fail('Stored discovery configuration has an unsupported format', 503);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonceText, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(payloadText, 'base64url')), decipher.final()]).toString('utf8')) as AgentDiscoveryConfig;
  } catch {
    return fail('Unable to decrypt discovery configuration; check PATCHNEST_CREDENTIAL_KEY', 503);
  }
}

export function readAgentConfig(db: PatchnestDatabase, agentId: string, secret: string | undefined): AgentDiscoveryConfig {
  const row = db.prepare('SELECT ciphertext FROM agent_configs WHERE agent_id = ?').get(agentId) as { ciphertext: string } | undefined;
  if (!row) return emptyAgentConfig();
  const config = decrypt(row.ciphertext, secret);
  // Configurations saved before automatic discovery existed remain usable by
  // both older agents and the current web application.
  return { ...config, discovery: config.discovery ?? null, snmp: { ...config.snmp,
    autoDiscover: config.snmp.autoDiscover ?? false,
    discoveryProfiles: config.snmp.discoveryProfiles ?? [],
  } };
}

function ipv4Number(value: string): number | null {
  if (isIP(value) !== 4) return null;
  return value.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
}

function scanRange(value: string): [number, number] | null {
  if (value.includes('-')) {
    const parts = value.split('-');
    if (parts.length !== 2) return null;
    const start = ipv4Number(parts[0].trim());
    const end = ipv4Number(parts[1].trim());
    return start !== null && end !== null && start <= end ? [start, end] : null;
  }
  if (value.includes('/')) {
    const parts = value.split('/');
    if (parts.length !== 2 || !/^(?:0|[1-9]|[12][0-9]|3[0-2])$/.test(parts[1])) return null;
    const address = ipv4Number(parts[0]);
    if (address === null) return null;
    const size = 2 ** (32 - Number(parts[1]));
    const network = Math.floor(address / size) * size;
    // Match the agent: CIDRs larger than /31 omit network and broadcast addresses.
    return size > 2 ? [network + 1, network + size - 2] : [network, network + size - 1];
  }
  const address = ipv4Number(value);
  return address === null ? null : [address, address];
}

const localIPv4Blocks: [number, number][] = [
  ['10.0.0.0', '10.255.255.255'], ['100.64.0.0', '100.127.255.255'],
  ['127.0.0.0', '127.255.255.255'], ['169.254.0.0', '169.254.255.255'],
  ['172.16.0.0', '172.31.255.255'], ['192.168.0.0', '192.168.255.255'],
].map(([start, end]) => [ipv4Number(start)!, ipv4Number(end)!]);

function parseScanSettings(value: unknown): ScanSettings | null {
  if (value === null) return null;
  const input = object(value, 'discovery');
  for (const key of Object.keys(input)) {
    if (!['networks', 'ports', 'scanInterval', 'maxHosts'].includes(key)) fail(`discovery.${key} is not supported`);
  }
  if (!Array.isArray(input.networks) || input.networks.length < 1 || input.networks.length > 64)
    fail('discovery.networks must contain 1 to 64 IPv4 CIDRs, addresses, or ranges');
  const networks = input.networks.map((network, index) => {
    const entry = str(network, `discovery.networks[${index}]`, 50, true);
    const bounds = scanRange(entry);
    if (!bounds) fail(`discovery.networks[${index}] must be an IPv4 CIDR, address, or inclusive start-end range`);
    if (!localIPv4Blocks.some(([start, end]) => bounds[0] >= start && bounds[1] <= end))
      fail(`discovery.networks[${index}] must stay within a private or local IPv4 block`);
    return entry;
  });
  if (new Set(networks).size !== networks.length) fail('discovery.networks must not contain duplicate entries');
  const result: ScanSettings = { networks };
  if (input.ports !== undefined) {
    if (!Array.isArray(input.ports) || input.ports.length < 1 || input.ports.length > 32)
      fail('discovery.ports must contain 1 to 32 TCP ports');
    result.ports = input.ports.map((port, index) => int(port, `discovery.ports[${index}]`, 1, 65535));
    if (new Set(result.ports).size !== result.ports.length) fail('discovery.ports must be unique');
  }
  if (input.scanInterval !== undefined) {
    const interval = str(input.scanInterval, 'discovery.scanInterval', 50, true);
    if (!/^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(interval))
      fail('discovery.scanInterval must be a duration such as 15m or 1h30m');
    const parts = interval.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g);
    let milliseconds = 0;
    for (const [, amount, unit] of parts) milliseconds += Number(amount) *
      ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as Record<string, number>)[unit];
    if (!Number.isFinite(milliseconds) || milliseconds < 60_000 || milliseconds > 7 * 24 * 3_600_000)
      fail('discovery.scanInterval must be between 1m and 168h');
    result.scanInterval = interval;
  }
  if (input.maxHosts !== undefined) result.maxHosts = int(input.maxHosts, 'discovery.maxHosts', 1, 4096);
  return result;
}

function preservedSecret(input: JsonObject, key: 'community' | 'authPassword' | 'privPassword', previous: SnmpSettings | undefined, name: string): string {
  if (input[key] === undefined || input[key] === '') return previous?.[key] ?? '';
  // SNMP secrets are byte strings. Whitespace can be intentional and must survive a round trip.
  if (typeof input[key] !== 'string' || input[key].length > 255) return fail(`${name} must contain 1 to 255 characters`);
  return input[key];
}

function parseSettings(input: JsonObject, name: string, previous: SnmpSettings | undefined): SnmpSettings {
  const port = input.port === undefined ? (previous?.port ?? 161) : int(input.port, `${name}.port`, 1, 65535);
  const version = input.version === undefined && previous ? previous.version :
    choice(input.version, `${name}.version`, ['1', '2c', '3'] as const);
  // A new SNMP version must never inherit credentials saved for another mode.
  if (previous?.version !== version) previous = undefined;
  const collectInput = input.collect === undefined ? {} : object(input.collect, `${name}.collect`);
  const collect = {} as CollectOptions;
  for (const key of collectKeys) collect[key] = collectInput[key] === undefined ? (previous?.collect[key] ?? true) : bool(collectInput[key], `${name}.collect.${key}`);
  if (!Object.values(collect).some(Boolean)) fail(`${name}.collect must enable at least one source`);
  const settings: SnmpSettings = {
    port, version,
    timeoutMs: input.timeoutMs === undefined ? (previous?.timeoutMs ?? 1000) : int(input.timeoutMs, `${name}.timeoutMs`, 100, 5000),
    retries: input.retries === undefined ? (previous?.retries ?? 1) : int(input.retries, `${name}.retries`, 0, 2),
    collect,
  };
  if (version === '3') {
    settings.username = str(input.username ?? previous?.username, `${name}.username`, 100, true);
    settings.securityLevel = input.securityLevel === undefined ? (previous?.securityLevel ?? 'noAuthNoPriv') : choice(input.securityLevel, `${name}.securityLevel`, ['noAuthNoPriv', 'authNoPriv', 'authPriv'] as const);
    settings.contextName = input.contextName === undefined ? (previous?.contextName ?? '') : str(input.contextName, `${name}.contextName`, 100);
    if (settings.securityLevel !== 'noAuthNoPriv') {
      settings.authProtocol = input.authProtocol === undefined ? (previous?.authProtocol ?? 'SHA') : choice(input.authProtocol, `${name}.authProtocol`, authProtocols);
      settings.authPassword = preservedSecret(input, 'authPassword', previous, `${name}.authPassword`);
      if (settings.authPassword.length < 8) fail(`${name}.authPassword must contain at least 8 characters`);
    }
    if (settings.securityLevel === 'authPriv') {
      settings.privProtocol = input.privProtocol === undefined ? (previous?.privProtocol ?? 'AES') : choice(input.privProtocol, `${name}.privProtocol`, privProtocols);
      settings.privPassword = preservedSecret(input, 'privPassword', previous, `${name}.privPassword`);
      if (settings.privPassword.length < 8) fail(`${name}.privPassword must contain at least 8 characters`);
    }
  } else {
    settings.community = preservedSecret(input, 'community', previous, `${name}.community`);
    if (!settings.community) fail(`${name}.community is required`);
  }
  return settings;
}

function parseTarget(value: unknown, index: number, prior: SnmpTarget[]): SnmpTarget {
  const name = `targets[${index}]`;
  const input = object(value, name);
  const id = input.id === undefined || input.id === '' ? randomUUID() : str(input.id, `${name}.id`, 100, true);
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(id)) fail(`${name}.id contains invalid characters`);
  const host = str(input.host, `${name}.host`, 45, true);
  if (isIP(host) !== 4) fail(`${name}.host must be an IPv4 address`);
  const previous = prior.find((target) => target.id === id);
  return { id, host, ...parseSettings(input, name, previous) };
}

function parseProfile(value: unknown, index: number, prior: DiscoveryProfile[]): DiscoveryProfile {
  const label = `discoveryProfiles[${index}]`;
  const input = object(value, label);
  const id = input.id === undefined || input.id === '' ? randomUUID() : str(input.id, `${label}.id`, 100, true);
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(id)) fail(`${label}.id contains invalid characters`);
  const name = str(input.name, `${label}.name`, 120, true);
  return { id, name, ...parseSettings(input, label, prior.find((profile) => profile.id === id)) };
}

export function writeAgentConfig(db: PatchnestDatabase, agentId: string, body: unknown, secret: string | undefined): AgentDiscoveryConfig {
  const input = object(body, 'config');
  const current = readAgentConfig(db, agentId, secret);
  if (input.revision !== undefined && int(input.revision, 'revision', 0, 2_147_483_647) !== current.revision) {
    fail('Discovery configuration changed; reload before saving', 409);
  }
  const snmp = input.snmp === undefined ? current.snmp as unknown as JsonObject : object(input.snmp, 'snmp');
  const enabled = bool(snmp.enabled, 'snmp.enabled');
  const values = snmp.targets;
  if (!Array.isArray(values) || values.length > 32) fail('snmp.targets must be an array of at most 32 targets');
  const targets = values.map((target, index) => parseTarget(target, index, current.snmp.targets));
  const ids = new Set(targets.map((target) => target.id));
  const addresses = new Set(targets.map((target) => `${target.host}:${target.port}`));
  if (ids.size !== targets.length || addresses.size !== targets.length) fail('SNMP targets must have unique IDs and host/port pairs');
  const autoDiscover = snmp.autoDiscover === undefined ? current.snmp.autoDiscover :
    bool(snmp.autoDiscover, 'snmp.autoDiscover');
  const rawProfiles = snmp.discoveryProfiles === undefined ? current.snmp.discoveryProfiles : snmp.discoveryProfiles;
  if (!Array.isArray(rawProfiles) || rawProfiles.length > 4)
    fail('snmp.discoveryProfiles must be an array of at most 4 profiles');
  const discoveryProfiles = rawProfiles.map((profile, index) => parseProfile(profile, index, current.snmp.discoveryProfiles));
  if (new Set(discoveryProfiles.map((profile) => profile.id)).size !== discoveryProfiles.length)
    fail('Discovery profiles must have unique IDs');
  if (autoDiscover && !enabled) fail('Enable SNMP to use automatic discovery');
  if (autoDiscover && !discoveryProfiles.length) fail('Automatic discovery requires at least one SNMP credential profile');
  const discovery = input.discovery === undefined ? current.discovery : parseScanSettings(input.discovery);
  const config: AgentDiscoveryConfig = { revision: current.revision + 1, discovery,
    snmp: { enabled, autoDiscover, discoveryProfiles, targets } };
  const ciphertext = encrypt(config, secret);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO agent_configs (agent_id,revision,ciphertext,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET revision=excluded.revision,ciphertext=excluded.ciphertext,updated_at=excluded.updated_at`)
      .run(agentId, config.revision, ciphertext, new Date().toISOString());
    const activeHosts = enabled ? targets.map((target) => target.host) : [];
    if (enabled && autoDiscover) {
      // Automatic snapshots have no explicit target ID. Keep them across
      // credential edits; subsequent polls refresh their evidence.
    } else if (activeHosts.length) {
      db.prepare(`DELETE FROM switch_snapshots WHERE agent_id = ? AND ip NOT IN (${activeHosts.map(() => '?').join(',')})`)
        .run(agentId, ...activeHosts);
    } else {
      db.prepare('DELETE FROM switch_snapshots WHERE agent_id = ?').run(agentId);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return config;
}

export function redactAgentConfig(config: AgentDiscoveryConfig): JsonObject {
  return {
    revision: config.revision,
    discovery: config.discovery,
    snmp: {
      enabled: config.snmp.enabled,
      autoDiscover: config.snmp.autoDiscover,
      discoveryProfiles: config.snmp.discoveryProfiles.map(({ community, authPassword, privPassword, ...profile }) => ({
        ...profile,
        hasCommunity: Boolean(community),
        hasAuthPassword: Boolean(authPassword),
        hasPrivPassword: Boolean(privPassword),
      })),
      targets: config.snmp.targets.map(({ community, authPassword, privPassword, ...target }) => ({
        ...target,
        hasCommunity: Boolean(community),
        hasAuthPassword: Boolean(authPassword),
        hasPrivPassword: Boolean(privPassword),
      })),
    },
  };
}

type SwitchSnapshot = {
  ip: string;
  discoveryMode: 'auto' | 'explicit';
  deviceType: 'switch' | 'other';
  systemName: string;
  systemDescription: string;
  vendor: string;
  model: string;
  serial: string;
  sysObjectId: string;
  systemLocation: string;
  systemContact: string;
  hardwareRevision: string;
  firmwareRevision: string;
  softwareRevision: string;
  error: string;
  warnings: string[];
  interfaces: JsonObject[];
  neighbors: JsonObject[];
  fdb: JsonObject[];
};

function optionalText(value: unknown, name: string, max: number): string {
  return value === undefined || value === null ? '' : str(value, name, max);
}
function optionalIndex(value: unknown, name: string): number | undefined {
  return value === undefined || value === null ? undefined : int(value, name, 0, 2_147_483_647);
}
function validateList(value: unknown, name: string, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) return fail(`${name} must be an array of at most ${max} items`);
  return value;
}

export function parseSwitches(value: unknown): SwitchSnapshot[] {
  const raw = validateList(value, 'switches', 64);
  const switches = raw.map((entry, switchIndex) => {
    const prefix = `switches[${switchIndex}]`;
    const row = object(entry, prefix);
    const ip = str(row.ip, `${prefix}.ip`, 45, true);
    if (isIP(ip) !== 4) fail(`${prefix}.ip must be an IPv4 address`);
    const interfaces = validateList(row.interfaces, `${prefix}.interfaces`, 4096).map((entry, index) => {
      const item = object(entry, `${prefix}.interfaces[${index}]`);
      const at = `${prefix}.interfaces[${index}]`;
      return {
        ifIndex: int(item.ifIndex, `${at}.ifIndex`, 1, 2_147_483_647),
        name: optionalText(item.name, `${at}.name`, 255),
        alias: optionalText(item.alias, `${at}.alias`, 255),
        description: optionalText(item.description, `${at}.description`, 255),
        mac: optionalText(item.mac, `${at}.mac`, 64),
        adminStatus: optionalText(item.adminStatus, `${at}.adminStatus`, 32),
        operStatus: optionalText(item.operStatus, `${at}.operStatus`, 32),
        speedBps: item.speedBps === undefined || item.speedBps === null ? undefined : int(item.speedBps, `${at}.speedBps`, 0, Number.MAX_SAFE_INTEGER),
        type: optionalIndex(item.type, `${at}.type`),
        mtu: optionalIndex(item.mtu, `${at}.mtu`),
        mauType: optionalIndex(item.mauType, `${at}.mauType`),
      };
    });
    const neighbors = validateList(row.neighbors, `${prefix}.neighbors`, 4096).map((entry, index) => {
      const item = object(entry, `${prefix}.neighbors[${index}]`);
      const at = `${prefix}.neighbors[${index}]`;
      return {
        protocol: choice(item.protocol, `${at}.protocol`, ['lldp', 'cdp'] as const),
        localIfIndex: optionalIndex(item.localIfIndex, `${at}.localIfIndex`),
        localPort: optionalText(item.localPort, `${at}.localPort`, 255),
        remoteChassisId: optionalText(item.remoteChassisId, `${at}.remoteChassisId`, 255),
        remoteSystemName: optionalText(item.remoteSystemName, `${at}.remoteSystemName`, 255),
        remotePortId: optionalText(item.remotePortId, `${at}.remotePortId`, 255),
        remotePortDescription: optionalText(item.remotePortDescription, `${at}.remotePortDescription`, 255),
        remoteSystemDescription: optionalText(item.remoteSystemDescription, `${at}.remoteSystemDescription`, 1024),
        remoteMgmtIp: optionalText(item.remoteMgmtIp, `${at}.remoteMgmtIp`, 45),
        localMauType: optionalIndex(item.localMauType, `${at}.localMauType`),
        remoteMauType: optionalIndex(item.remoteMauType, `${at}.remoteMauType`),
      };
    });
    const fdb = validateList(row.fdb, `${prefix}.fdb`, 10_000).map((entry, index) => {
      const item = object(entry, `${prefix}.fdb[${index}]`);
      const at = `${prefix}.fdb[${index}]`;
      return {
        mac: str(item.mac, `${at}.mac`, 64, true),
        bridgePort: int(item.bridgePort, `${at}.bridgePort`, 0, 2_147_483_647),
        ifIndex: optionalIndex(item.ifIndex, `${at}.ifIndex`),
        vlan: optionalIndex(item.vlan, `${at}.vlan`),
      };
    });
    const warnings = validateList(row.warnings, `${prefix}.warnings`, 16).map((warning, index) => str(warning, `${prefix}.warnings[${index}]`, 200));
    return {
      ip,
      discoveryMode: row.discoveryMode === undefined ? 'explicit' :
        choice(row.discoveryMode, `${prefix}.discoveryMode`, ['auto', 'explicit'] as const),
      deviceType: row.deviceType === undefined ? 'switch' :
        choice(row.deviceType, `${prefix}.deviceType`, ['switch', 'other'] as const),
      systemName: optionalText(row.systemName, `${prefix}.systemName`, 255),
      systemDescription: optionalText(row.systemDescription, `${prefix}.systemDescription`, 1024),
      vendor: optionalText(row.vendor, `${prefix}.vendor`, 120),
      model: optionalText(row.model, `${prefix}.model`, 120),
      serial: optionalText(row.serial, `${prefix}.serial`, 120),
      sysObjectId: optionalText(row.sysObjectId, `${prefix}.sysObjectId`, 255),
      systemLocation: optionalText(row.systemLocation, `${prefix}.systemLocation`, 255),
      systemContact: optionalText(row.systemContact, `${prefix}.systemContact`, 255),
      hardwareRevision: optionalText(row.hardwareRevision, `${prefix}.hardwareRevision`, 120),
      firmwareRevision: optionalText(row.firmwareRevision, `${prefix}.firmwareRevision`, 120),
      softwareRevision: optionalText(row.softwareRevision, `${prefix}.softwareRevision`, 120),
      error: optionalText(row.error, `${prefix}.error`, 500),
      warnings,
      interfaces, neighbors, fdb,
    };
  });
  if (new Set(switches.map((item) => item.ip)).size !== switches.length) fail('switches must have unique IP addresses');
  return switches;
}

export function sanitizeSwitchDiagnostics(db: PatchnestDatabase, agentId: string, secret: string | undefined,
  switches: SwitchSnapshot[]): SwitchSnapshot[] {
  let sensitive: string[] = [];
  try {
    const config = readAgentConfig(db, agentId, secret);
    sensitive = [...config.snmp.targets, ...config.snmp.discoveryProfiles]
      .flatMap((target) => [target.community, target.authPassword, target.privPassword])
      .filter((value): value is string => Boolean(value));
  } catch {
    // Continue accepting observations if a server operator is repairing the encryption key.
  }
  function clean(value: string): string {
    let result = value.replace(/((?:community|auth(?:entication)?password|priv(?:acy)?password|passphrase|password|secret|token)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]');
    for (const credential of sensitive) result = result.replaceAll(credential, '[redacted]');
    return result.replace(/[\u0000-\u001f\u007f]/g, ' ');
  }
  return switches.map((item) => ({ ...item, error: clean(item.error), warnings: item.warnings.map(clean) }));
}

export function saveSwitches(db: PatchnestDatabase, agentId: string, observedAt: string, receivedAt: string, switches: SwitchSnapshot[]): void {
  const statement = db.prepare(`INSERT INTO switch_snapshots
    (agent_id,ip,system_name,system_description,identity_json,error,warnings_json,interfaces_json,neighbors_json,fdb_json,observed_at,received_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(agent_id,ip) DO UPDATE SET
    system_name=CASE WHEN excluded.error <> '' THEN switch_snapshots.system_name ELSE excluded.system_name END,
    system_description=CASE WHEN excluded.error <> '' THEN switch_snapshots.system_description ELSE excluded.system_description END,
    identity_json=CASE WHEN excluded.error <> '' THEN switch_snapshots.identity_json ELSE excluded.identity_json END,
    error=excluded.error,warnings_json=excluded.warnings_json,
    interfaces_json=CASE WHEN excluded.error <> '' THEN switch_snapshots.interfaces_json ELSE excluded.interfaces_json END,
    neighbors_json=CASE WHEN excluded.error <> '' THEN switch_snapshots.neighbors_json ELSE excluded.neighbors_json END,
    fdb_json=CASE WHEN excluded.error <> '' THEN switch_snapshots.fdb_json ELSE excluded.fdb_json END,
    observed_at=CASE WHEN excluded.error <> '' THEN switch_snapshots.observed_at ELSE excluded.observed_at END,
    received_at=excluded.received_at`);
  for (const item of switches) {
    const identity = Object.fromEntries((['vendor', 'model', 'serial', 'sysObjectId', 'systemLocation', 'systemContact',
      'hardwareRevision', 'firmwareRevision', 'softwareRevision', 'discoveryMode', 'deviceType'] as const)
      .map((key) => [key, item[key]]));
    statement.run(agentId, item.ip, item.systemName, item.systemDescription, JSON.stringify(identity), item.error,
      JSON.stringify(item.warnings), JSON.stringify(item.interfaces), JSON.stringify(item.neighbors), JSON.stringify(item.fdb), observedAt, receivedAt);
  }
  // Automatic discovery can visit a different slice of a large authorized
  // network on every scan. Bound its stored topology independently of the
  // stable, manually selected switch targets.
  const oldestAuto = new Date(Date.parse(receivedAt) - 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`DELETE FROM switch_snapshots WHERE agent_id = ?
    AND json_extract(identity_json, '$.discoveryMode') = 'auto' AND received_at < ?`)
    .run(agentId, oldestAuto);
  db.prepare(`DELETE FROM switch_snapshots WHERE agent_id = ?
    AND json_extract(identity_json, '$.discoveryMode') = 'auto' AND rowid NOT IN
    (SELECT rowid FROM switch_snapshots WHERE agent_id = ?
      AND json_extract(identity_json, '$.discoveryMode') = 'auto'
      ORDER BY received_at DESC, rowid DESC LIMIT 4096)`)
    .run(agentId, agentId);
}

export function listSwitches(db: PatchnestDatabase, agentId: string): { switches: JsonObject[]; total: number } {
  const rows = db.prepare(`SELECT s.*, a.name AS agent_name FROM switch_snapshots s
    JOIN agents a ON a.id = s.agent_id WHERE s.agent_id = ? ORDER BY s.ip`).all(agentId) as Array<Record<string, unknown>>;
  const deviceForIp = db.prepare(`SELECT id, COALESCE(name_override, name) AS display_name FROM devices d
    WHERE agent_id = ? AND (observed_ip = ? OR ip = ? OR EXISTS (SELECT 1 FROM device_addresses a WHERE a.device_id = d.id AND a.ip = ?))
    AND source != 'demo' ORDER BY (observed_ip = ? OR ip = ?) DESC, source = 'manual' DESC LIMIT 1`);
  return {
    switches: rows.map((row) => {
      const device = deviceForIp.get(agentId, String(row.ip), String(row.ip), String(row.ip), String(row.ip), String(row.ip)) as
        { id: string; display_name: string } | undefined;
      return {
        agentId: row.agent_id, agentName: row.agent_name, ip: row.ip,
        deviceId: device?.id ?? null, displayName: device?.display_name || row.system_name || row.ip,
        systemName: row.system_name, systemDescription: row.system_description,
        ...JSON.parse(String(row.identity_json || '{}')) as JsonObject,
        error: row.error || null, warnings: JSON.parse(String(row.warnings_json)),
        interfaces: JSON.parse(String(row.interfaces_json)), neighbors: JSON.parse(String(row.neighbors_json)),
        fdb: JSON.parse(String(row.fdb_json)), observedAt: row.observed_at, receivedAt: row.received_at,
      };
    }),
    total: rows.length,
  };
}
