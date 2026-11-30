import { randomUUID } from 'node:crypto';
import type { PatchnestDatabase } from './db.js';
import { type CableEnds, identifiesPort, normalizeCablePort, sameCable } from './cable-ports.js';
import { listObservedTopology } from './observed-topology.js';
import { cableTypeForMedium } from './port-media.js';

const portLimit = 100;

type CableEndRow = {
  id?: string;
  from_device_id: string;
  from_port: string;
  to_device_id: string;
  to_port: string;
};
type CableRow = CableEndRow & { id: string; source: string; created_at: string; updated_at: string };

/** Undirected identity of a connection, so A:gi1 — B:eth1 matches B:ETH1 — A:Gi1. */
export function canonicalCableEnds(fromDeviceId: string, fromPort: string, toDeviceId: string, toPort: string): {
  deviceAId: string; portA: string; deviceBId: string; portB: string;
} {
  const portA = normalizeCablePort(fromPort);
  const portB = normalizeCablePort(toPort);
  const left = `${fromDeviceId}\u0000${portA}`;
  const right = `${toDeviceId}\u0000${portB}`;
  if (left <= right) return { deviceAId: fromDeviceId, portA, deviceBId: toDeviceId, portB };
  return { deviceAId: toDeviceId, portA: portB, deviceBId: fromDeviceId, portB: portA };
}

function pairToken(fromDeviceId: string, fromPort: string, toDeviceId: string, toPort: string): string {
  const ends = canonicalCableEnds(fromDeviceId, fromPort, toDeviceId, toPort);
  return `${ends.deviceAId}\u0000${ends.portA}\u0000${ends.deviceBId}\u0000${ends.portB}`;
}

function endsOf(row: CableEndRow): CableEnds {
  return { fromDeviceId: String(row.from_device_id), fromPort: String(row.from_port),
    toDeviceId: String(row.to_device_id), toPort: String(row.to_port) };
}

export function cableAlreadyExists(db: PatchnestDatabase, tenantId: string, siteId: string,
  fromDeviceId: string, fromPort: string, toDeviceId: string, toPort: string, exceptId?: string): boolean {
  if (!normalizeCablePort(fromPort) || !normalizeCablePort(toPort)) return false;
  const want = pairToken(fromDeviceId, fromPort, toDeviceId, toPort);
  const rows = db.prepare(`SELECT id, from_device_id, from_port, to_device_id, to_port
    FROM cables WHERE tenant_id = ? AND site_id = ?`).all(tenantId, siteId) as CableEndRow[];
  return rows.some((row) => row.id !== exceptId &&
    pairToken(String(row.from_device_id), String(row.from_port), String(row.to_device_id), String(row.to_port)) === want);
}

export function suppressCablePair(db: PatchnestDatabase, tenantId: string, siteId: string,
  fromDeviceId: string, fromPort: string, toDeviceId: string, toPort: string, timestamp: string): void {
  const ends = canonicalCableEnds(fromDeviceId, fromPort, toDeviceId, toPort);
  if (!ends.portA || !ends.portB) return;
  db.prepare(`INSERT OR IGNORE INTO cable_suppressions
    (tenant_id, site_id, device_a_id, port_a, device_b_id, port_b, created_at)
    VALUES (?,?,?,?,?,?,?)`).run(tenantId, siteId, ends.deviceAId, ends.portA, ends.deviceBId, ends.portB, timestamp);
}

export function clearCableSuppression(db: PatchnestDatabase, tenantId: string, siteId: string,
  fromDeviceId: string, fromPort: string, toDeviceId: string, toPort: string): void {
  if (!normalizeCablePort(fromPort) || !normalizeCablePort(toPort)) return;
  const want = pairToken(fromDeviceId, fromPort, toDeviceId, toPort);
  const remove = db.prepare(`DELETE FROM cable_suppressions WHERE tenant_id = ? AND site_id = ?
    AND device_a_id = ? AND port_a = ? AND device_b_id = ? AND port_b = ?`);
  // Older rows hold ports normalized by an earlier, simpler rule, so compare them re-normalized.
  const rows = db.prepare(`SELECT device_a_id, port_a, device_b_id, port_b FROM cable_suppressions
    WHERE tenant_id = ? AND site_id = ? AND device_a_id IN (?, ?) AND device_b_id IN (?, ?)`)
    .all(tenantId, siteId, fromDeviceId, toDeviceId, fromDeviceId, toDeviceId) as Array<{
      device_a_id: string; port_a: string; device_b_id: string; port_b: string;
    }>;
  for (const row of rows) {
    if (pairToken(row.device_a_id, row.port_a, row.device_b_id, row.port_b) === want) {
      remove.run(tenantId, siteId, row.device_a_id, row.port_a, row.device_b_id, row.port_b);
    }
  }
}

export function untouchedAgentCable(row: Pick<CableRow, 'source' | 'created_at' | 'updated_at'>): boolean {
  return row.source === 'agent' && row.updated_at === row.created_at;
}

function portNoise(row: CableRow): number {
  return [row.from_port, row.to_port].filter((port) => !identifiesPort(port) || /\s/.test(port.trim())).length;
}

/**
 * Delete agent-created cables that repeat another cable, which happens when both
 * switches report the same link. Cables a person created or edited are kept.
 */
export function mergeDuplicateCables(db: PatchnestDatabase, tenantId: string, siteId: string): number {
  const rows = (db.prepare(`SELECT id, from_device_id, from_port, to_device_id, to_port, source, created_at, updated_at
    FROM cables WHERE tenant_id = ? AND site_id = ?`).all(tenantId, siteId) as CableRow[])
    .sort((a, b) => Number(untouchedAgentCable(a)) - Number(untouchedAgentCable(b)) ||
      portNoise(a) - portNoise(b) || String(a.created_at).localeCompare(String(b.created_at)) ||
      String(a.id).localeCompare(String(b.id)));
  const kept: CableEnds[] = [];
  const remove = db.prepare('DELETE FROM cables WHERE id = ? AND tenant_id = ?');
  let removed = 0;
  for (const row of rows) {
    const ends = endsOf(row);
    if (untouchedAgentCable(row) && kept.some((other) => sameCable(other, ends))) {
      remove.run(row.id, tenantId);
      removed += 1;
    } else kept.push(ends);
  }
  return removed;
}

/** Save LLDP/CDP links that name both devices and both ports. Existing and deleted pairs are left alone. */
export function wireObservedCables(db: PatchnestDatabase, tenantId: string, siteId: string, timestamp: string): number {
  mergeDuplicateCables(db, tenantId, siteId);
  const { links } = listObservedTopology(db, tenantId, siteId);
  const rows = db.prepare(`SELECT id, from_device_id, from_port, to_device_id, to_port, label, type, source, created_at, updated_at
    FROM cables WHERE tenant_id = ? AND site_id = ?`).all(tenantId, siteId) as Array<CableRow & { label: string; type: string }>;
  const existing = rows.map(endsOf);
  // The agent keeps the media type and port names current on cables it saved until a person edits them.
  const setType = db.prepare('UPDATE cables SET type = ? WHERE id = ? AND tenant_id = ?');
  const setPorts = db.prepare('UPDATE cables SET from_port = ?, to_port = ?, label = ? WHERE id = ? AND tenant_id = ?');
  const linkByCable = new Map(links.filter((link) => link.cableId).map((link) => [link.cableId, link]));
  rows.forEach((row, index) => {
    if (!untouchedAgentCable(row)) return;
    const link = linkByCable.get(row.id);
    const type = cableTypeForMedium(link?.medium ?? null);
    if (type && type !== row.type) setType.run(type, row.id, tenantId);
    if (!link || link.confidence !== 'neighbor') return;
    const forward = link.sourceDeviceId === row.from_device_id && link.remoteDeviceId === row.to_device_id;
    if (!forward && !(link.sourceDeviceId === row.to_device_id && link.remoteDeviceId === row.from_device_id)) return;
    const fromPort = (forward ? link.localPort : link.remotePort).trim().slice(0, portLimit);
    const toPort = (forward ? link.remotePort : link.localPort).trim().slice(0, portLimit);
    if (!identifiesPort(fromPort) || !identifiesPort(toPort) ||
      (normalizeCablePort(fromPort) === normalizeCablePort(row.from_port) && normalizeCablePort(toPort) === normalizeCablePort(row.to_port))) return;
    const renamed = { ...existing[index], fromPort, toPort };
    if (existing.some((other, otherIndex) => otherIndex !== index && sameCable(other, renamed))) return;
    const label = row.label === `${row.from_port} → ${row.to_port}` ? `${fromPort} → ${toPort}`.slice(0, 120) : row.label;
    setPorts.run(fromPort, toPort, label, row.id, tenantId);
    existing[index] = renamed;
  });
  const suppressed = (db.prepare(`SELECT device_a_id, port_a, device_b_id, port_b
    FROM cable_suppressions WHERE tenant_id = ? AND site_id = ?`).all(tenantId, siteId) as Array<{
    device_a_id: string; port_a: string; device_b_id: string; port_b: string;
  }>).map((row) => ({ fromDeviceId: row.device_a_id, fromPort: row.port_a, toDeviceId: row.device_b_id, toPort: row.port_b }));
  const insert = db.prepare(`INSERT INTO cables
    (id, tenant_id, site_id, from_device_id, from_port, to_device_id, to_port, label, type, color, notes, source, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let created = 0;
  for (const link of links) {
    if (created >= 2_000) break;
    if (link.confidence !== 'neighbor' || link.stale) continue;
    if (!link.sourceDeviceId || !link.remoteDeviceId || link.sourceDeviceId === link.remoteDeviceId) continue;
    const fromPort = link.localPort.trim().slice(0, portLimit);
    const toPort = link.remotePort.trim().slice(0, portLimit);
    if (!fromPort || !toPort) continue;
    const ends = { fromDeviceId: link.sourceDeviceId, fromPort, toDeviceId: link.remoteDeviceId, toPort };
    const token = pairToken(ends.fromDeviceId, fromPort, ends.toDeviceId, toPort);
    const matches = (other: CableEnds) => sameCable(other, ends) ||
      pairToken(other.fromDeviceId, other.fromPort, other.toDeviceId, other.toPort) === token;
    if (existing.some(matches) || suppressed.some(matches)) continue;
    const label = `${fromPort} → ${toPort}`.slice(0, 120);
    const notes = `Observed via ${link.protocol.toUpperCase()} on ${link.sourceName || link.sourceIp}. Confirm the physical route before relying on this cable.`.slice(0, 2_000);
    insert.run(randomUUID(), tenantId, siteId, link.sourceDeviceId, fromPort, link.remoteDeviceId, toPort,
      label, cableTypeForMedium(link.medium) || 'ethernet', '', notes, 'agent', timestamp, timestamp);
    existing.push(ends);
    created += 1;
  }
  return created;
}
