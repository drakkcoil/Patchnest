import { randomUUID } from 'node:crypto';
import type { PatchnestDatabase } from './db.js';
import { listObservedTopology } from './observed-topology.js';

const portLimit = 100;

type CableEndRow = {
  id?: string;
  from_device_id: string;
  from_port: string;
  to_device_id: string;
  to_port: string;
};

export function normalizeCablePort(value: string): string {
  return value.trim().toLowerCase().slice(0, portLimit);
}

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
  const ends = canonicalCableEnds(fromDeviceId, fromPort, toDeviceId, toPort);
  if (!ends.portA || !ends.portB) return;
  db.prepare(`DELETE FROM cable_suppressions WHERE tenant_id = ? AND site_id = ?
    AND device_a_id = ? AND port_a = ? AND device_b_id = ? AND port_b = ?`)
    .run(tenantId, siteId, ends.deviceAId, ends.portA, ends.deviceBId, ends.portB);
}

/** Save LLDP/CDP links that name both devices and both ports. Existing and deleted pairs are left alone. */
export function wireObservedCables(db: PatchnestDatabase, tenantId: string, siteId: string, timestamp: string): number {
  const { links } = listObservedTopology(db, tenantId, siteId);
  const existing = new Set((db.prepare(`SELECT from_device_id, from_port, to_device_id, to_port
    FROM cables WHERE tenant_id = ? AND site_id = ?`).all(tenantId, siteId) as CableEndRow[])
    .map((row) => pairToken(String(row.from_device_id), String(row.from_port), String(row.to_device_id), String(row.to_port))));
  const suppressed = new Set((db.prepare(`SELECT device_a_id, port_a, device_b_id, port_b
    FROM cable_suppressions WHERE tenant_id = ? AND site_id = ?`).all(tenantId, siteId) as Array<{
    device_a_id: string; port_a: string; device_b_id: string; port_b: string;
  }>).map((row) => `${row.device_a_id}\u0000${row.port_a}\u0000${row.device_b_id}\u0000${row.port_b}`));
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
    const token = pairToken(link.sourceDeviceId, fromPort, link.remoteDeviceId, toPort);
    if (existing.has(token) || suppressed.has(token)) continue;
    const label = `${fromPort} → ${toPort}`.slice(0, 120);
    const notes = `Observed via ${link.protocol.toUpperCase()} on ${link.sourceName || link.sourceIp}. Confirm the physical route before relying on this cable.`.slice(0, 2_000);
    insert.run(randomUUID(), tenantId, siteId, link.sourceDeviceId, fromPort, link.remoteDeviceId, toPort,
      label, 'ethernet', '', notes, 'agent', timestamp, timestamp);
    existing.add(token);
    created += 1;
  }
  return created;
}
