import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { PatchnestDatabase } from './db.js';

type Row = Record<string, unknown>;
type Device = {
  id: string;
  siteId: string;
  name: string;
  ip: string;
  observedIp: string;
  mac: string;
  observedMac: string;
  hostname: string;
  observedHostname: string;
};
type Neighbor = {
  protocol?: string;
  localIfIndex?: number;
  localPort?: string;
  remoteChassisId?: string;
  remoteSystemName?: string;
  remotePortId?: string;
  remotePortDescription?: string;
  remoteMgmtIp?: string;
};
type Interface = { ifIndex?: number; name?: string; alias?: string; description?: string };
type FdbEntry = { mac?: string; ifIndex?: number; bridgePort?: number };
type Switch = {
  agentId: string;
  agentName: string;
  siteId: string;
  ip: string;
  systemName: string;
  displayName: string;
  deviceId: string | null;
  interfaces: Interface[];
  neighbors: Neighbor[];
  fdb: FdbEntry[];
  observedAt: string;
  [key: string]: unknown;
};
export type ObservedLink = {
  id: string;
  siteId: string;
  sourceIp: string;
  sourceName: string;
  sourceDeviceId: string | null;
  localPort: string;
  remoteName: string;
  remoteMgmtIp: string;
  remotePort: string;
  remoteDeviceId: string | null;
  protocol: 'lldp' | 'cdp' | 'fdb';
  confidence: 'neighbor' | 'possible';
  observedAt: string;
  stale: boolean;
};

function jsonObject(value: unknown): Row {
  try {
    const parsed: unknown = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Row : {};
  } catch { return {}; }
}
function jsonArray<T>(value: unknown): T[] {
  try {
    const parsed: unknown = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch { return []; }
}
function normalizeMac(value: string): string {
  return value.replace(/[^a-f\d]/gi, '').toLowerCase();
}
function chassisMac(value: string): string {
  return /^([\da-f]{2}[:-]){5}[\da-f]{2}$/i.test(value) ? normalizeMac(value) : '';
}
function key(value: string): string { return value.trim().toLowerCase(); }
function nameOf(device: Device): string { return device.name || device.observedHostname || device.hostname || device.observedIp || device.ip; }
function uniqueMatch(devices: Device[], matches: (device: Device) => boolean): Device | undefined {
  const found = devices.filter(matches);
  return found.length === 1 ? found[0] : undefined;
}
function linkId(value: string): string {
  return `observed-${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}
function staleAt(value: string): boolean {
  const at = Date.parse(value);
  return !Number.isFinite(at) || Date.now() - at > 24 * 60 * 60 * 1000;
}

/** Current switch snapshots and inferred links. This never writes to documented cables. */
export function listObservedTopology(db: PatchnestDatabase, tenantId: string, siteId?: string): {
  switches: Row[]; links: ObservedLink[]; total: number; linkTotal: number; truncated: boolean;
} {
  const siteClause = siteId ? ' AND a.site_id = ?' : '';
  const args = siteId ? [tenantId, siteId] : [tenantId];
  const allRows = db.prepare(`SELECT s.*, a.name AS agent_name, a.site_id FROM switch_snapshots s
    JOIN agents a ON a.id = s.agent_id WHERE a.tenant_id = ?${siteClause} ORDER BY a.site_id, s.ip`)
    .all(...args) as Row[];
  const latestBySiteIp = new Map<string, Row>();
  for (const row of allRows) {
    const address = `${row.site_id}|${row.ip}`;
    const previous = latestBySiteIp.get(address);
    if (!previous) { latestBySiteIp.set(address, row); continue; }
    const successful = !row.error, previousSuccessful = !previous.error;
    if (successful !== previousSuccessful ? successful :
      (Date.parse(String(row.observed_at)) > Date.parse(String(previous.observed_at)) ||
        (row.observed_at === previous.observed_at &&
          Date.parse(String(row.received_at)) > Date.parse(String(previous.received_at))))) {
      latestBySiteIp.set(address, row);
    }
  }
  const rows = [...latestBySiteIp.values()];
  const deviceRows = db.prepare(`SELECT id,site_id,name,name_override,ip,observed_ip,mac,observed_mac,hostname,observed_hostname
    FROM devices WHERE tenant_id = ? AND source != 'demo' AND rack_item = 0${siteId ? ' AND site_id = ?' : ''}`)
    .all(...args) as Row[];
  const devices: Device[] = deviceRows.map((row) => ({
    id: String(row.id), siteId: String(row.site_id), name: String(row.name_override || row.name || ''),
    ip: String(row.ip || ''), observedIp: String(row.observed_ip || ''),
    mac: String(row.mac || ''), observedMac: String(row.observed_mac || ''),
    hostname: String(row.hostname || ''), observedHostname: String(row.observed_hostname || ''),
  }));
  const bySite = new Map<string, Device[]>();
  const macBySite = new Map<string, Map<string, Device | null>>();
  for (const device of devices) {
    const siteDevices = bySite.get(device.siteId) || [];
    siteDevices.push(device);
    bySite.set(device.siteId, siteDevices);
    const mac = normalizeMac(device.observedMac || device.mac);
    if (mac.length !== 12) continue;
    const index = macBySite.get(device.siteId) || new Map<string, Device | null>();
    const previous = index.get(mac);
    index.set(mac, previous && previous.id !== device.id ? null : (previous === null ? null : device));
    macBySite.set(device.siteId, index);
  }
  const switches: Switch[] = rows.map((row) => {
    const site = String(row.site_id);
    const ip = String(row.ip);
    const source = uniqueMatch(bySite.get(site) || [], (device) => device.observedIp === ip || device.ip === ip);
    return {
      agentId: String(row.agent_id), agentName: String(row.agent_name), siteId: site, ip,
      deviceId: source?.id || null, displayName: source ? nameOf(source) : String(row.system_name || ip),
      systemName: String(row.system_name || ''), systemDescription: String(row.system_description || ''),
      ...jsonObject(row.identity_json),
      error: row.error || null, warnings: jsonArray<string>(row.warnings_json),
      interfaces: jsonArray<Interface>(row.interfaces_json), neighbors: jsonArray<Neighbor>(row.neighbors_json),
      fdb: jsonArray<FdbEntry>(row.fdb_json), observedAt: String(row.observed_at), receivedAt: String(row.received_at),
    };
  });
  const links = new Map<string, ObservedLink>();
  const neighborPorts = new Set<string>();
  const maxLinks = 2_000;
  let truncated = false;
  neighborCollection: for (const sw of switches) {
    const siteDevices = bySite.get(sw.siteId) || [];
    const interfaces = new Map(sw.interfaces.map((item) => [item.ifIndex, item]));
    const portFor = (index: number | undefined, fallback = ''): string => {
      const iface = interfaces.get(index);
      return fallback || iface?.name || iface?.alias || iface?.description || (index ? `ifIndex ${index}` : '');
    };
    for (const neighbor of sw.neighbors) {
      if (links.size >= maxLinks) { truncated = true; break neighborCollection; }
      if (neighbor.protocol !== 'lldp' && neighbor.protocol !== 'cdp') continue;
      const localPort = portFor(neighbor.localIfIndex, neighbor.localPort);
      const remoteIp = isIP(neighbor.remoteMgmtIp || '') ? String(neighbor.remoteMgmtIp) : '';
      const remoteMac = chassisMac(neighbor.remoteChassisId || '');
      const remoteLabel = neighbor.remoteSystemName || remoteIp || neighbor.remoteChassisId || '';
      if (!localPort || !remoteLabel) continue;
      const remote = (remoteIp ? uniqueMatch(siteDevices, (device) => device.observedIp === remoteIp || device.ip === remoteIp) : undefined)
        || (remoteMac ? macBySite.get(sw.siteId)?.get(remoteMac) || undefined : undefined)
        || (neighbor.remoteSystemName ? uniqueMatch(siteDevices, (device) =>
          key(device.observedHostname || device.hostname) === key(neighbor.remoteSystemName || '')) : undefined);
      const remotePortId = neighbor.remotePortId || '';
      const remotePort = neighbor.remotePortDescription || remotePortId;
      const dedupeRemotePort = chassisMac(remotePortId) && neighbor.remotePortDescription
        ? neighbor.remotePortDescription : (remotePortId || remotePort);
      const endpoints = sw.deviceId && remote && dedupeRemotePort
        ? [`${sw.deviceId}|${key(localPort)}`, `${remote.id}|${key(dedupeRemotePort)}`].sort().join('::')
        : `${sw.ip}|${key(localPort)}|${remote?.id || key(remoteIp || remoteLabel)}|${key(remotePortId || remotePort)}`;
      const dedupeKey = `${sw.siteId}|neighbor|${endpoints}`;
      neighborPorts.add(`${sw.siteId}|${sw.ip}|${key(localPort)}`);
      const candidate: ObservedLink = {
        id: linkId(dedupeKey), siteId: sw.siteId, sourceIp: sw.ip, sourceName: sw.displayName,
        sourceDeviceId: sw.deviceId, localPort, remoteName: remote ? nameOf(remote) : remoteLabel,
        remoteMgmtIp: remoteIp, remotePort, remoteDeviceId: remote?.id || null,
        protocol: neighbor.protocol, confidence: 'neighbor', observedAt: sw.observedAt, stale: staleAt(sw.observedAt),
      };
      const prior = links.get(dedupeKey);
      if (!prior || (candidate.protocol === 'lldp' && prior.protocol === 'cdp') ||
          Date.parse(candidate.observedAt) > Date.parse(prior.observedAt)) links.set(dedupeKey, candidate);
    }
  }
  for (const sw of switches) {
    if (links.size >= maxLinks) { truncated = true; break; }
    const interfaces = new Map(sw.interfaces.map((item) => [item.ifIndex, item]));
    const candidates = new Map<string, { localPort: string; macs: Set<string>; matches: Map<string, Device> }>();
    for (const entry of sw.fdb) {
      const normalized = normalizeMac(entry.mac || '');
      if (normalized.length !== 12) continue;
      const iface = interfaces.get(entry.ifIndex);
      const localPort = iface?.name || iface?.alias || iface?.description ||
        (entry.ifIndex ? `ifIndex ${entry.ifIndex}` : '');
      if (!localPort || neighborPorts.has(`${sw.siteId}|${sw.ip}|${key(localPort)}`)) continue;
      const portKey = `${sw.siteId}|${sw.ip}|${key(localPort)}`;
      const atPort = candidates.get(portKey) || { localPort, macs: new Set<string>(), matches: new Map<string, Device>() };
      atPort.macs.add(normalized);
      const remote = macBySite.get(sw.siteId)?.get(normalized);
      if (remote && remote.id !== sw.deviceId) atPort.matches.set(remote.id, remote);
      candidates.set(portKey, atPort);
    }
    for (const [portKey, atPort] of candidates) {
      // A forwarding table reports reachability. Multiple devices on a port
      // usually indicate an uplink, so do not suggest a direct cable for it.
      if (atPort.macs.size !== 1 || atPort.matches.size !== 1) continue;
      const remote = [...atPort.matches.values()][0];
      const dedupeKey = `${portKey}|${remote.id}|fdb`;
      links.set(dedupeKey, {
        id: linkId(dedupeKey), siteId: sw.siteId, sourceIp: sw.ip, sourceName: sw.displayName,
        sourceDeviceId: sw.deviceId, localPort: atPort.localPort, remoteName: nameOf(remote),
        remoteMgmtIp: remote.observedIp || remote.ip, remotePort: '', remoteDeviceId: remote.id,
        protocol: 'fdb', confidence: 'possible', observedAt: sw.observedAt, stale: staleAt(sw.observedAt),
      });
      if (links.size >= maxLinks) { truncated = true; break; }
    }
  }
  const items = [...links.values()];
  const summaries = switches.map(({ interfaces, neighbors, fdb, ...item }) => ({
    ...item, interfaceCount: interfaces.length, neighborCount: neighbors.length, fdbCount: fdb.length,
  }));
  return { switches: summaries, links: items, total: switches.length, linkTotal: items.length, truncated };
}
