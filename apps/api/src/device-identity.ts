import type { PatchnestDatabase } from './db.js';
import { type CableEnds, sameCable } from './cable-ports.js';
import { suppressCablePair, untouchedAgentCable } from './cable-wiring.js';

type Row = Record<string, unknown>;
type CableRow = {
  id: string; from_device_id: string; from_port: string; to_device_id: string; to_port: string;
  label: string; type: string; color: string; notes: string; source: string; created_at: string; updated_at: string;
};

const placeholderSerial = /^(?:0+|1234567890?|n\/?a|none|null|unknown|default|serial(?: ?(?:no|number))?|not ?(?:specified|available|applicable)|to be filled.*)$/i;

/** A serial that identifies one chassis. Blank, placeholder and repeated-character values do not. */
export function reliableSerial(value: unknown): string {
  const serial = typeof value === 'string' ? value.trim() : '';
  return serial.length >= 5 && !placeholderSerial.test(serial) && !/^(.)\1+$/.test(serial) ? serial : '';
}

/** The device that also answers at `ip`, such as a switch's out-of-band management port. */
export function deviceAtAddress(db: PatchnestDatabase, tenantId: string, siteId: string, ip: string):
  { deviceId: string; mac: string; serial: string } | undefined {
  const row = db.prepare(`SELECT a.device_id, a.mac, d.serial FROM device_addresses a JOIN devices d ON d.id = a.device_id
    WHERE d.tenant_id = ? AND d.site_id = ? AND a.ip = ? AND d.source != 'demo' LIMIT 1`).get(tenantId, siteId, ip) as Row | undefined;
  return row ? { deviceId: String(row.device_id), mac: String(row.mac || ''), serial: String(row.serial || '') } : undefined;
}

export function rememberAddress(db: PatchnestDatabase, deviceId: string, ip: string, mac: string, timestamp: string): void {
  if (!ip) return;
  db.prepare(`INSERT INTO device_addresses (device_id, ip, mac, last_seen_at) VALUES (?,?,?,?)
    ON CONFLICT(device_id, ip) DO UPDATE SET mac = CASE WHEN excluded.mac != '' THEN excluded.mac ELSE mac END,
    last_seen_at = excluded.last_seen_at`).run(deviceId, ip, mac, timestamp);
}

export function forgetAddress(db: PatchnestDatabase, deviceId: string, ip: string): void {
  db.prepare('DELETE FROM device_addresses WHERE device_id = ? AND ip = ?').run(deviceId, ip);
}

const primaryAddress = (row: Row): string => String(row.observed_ip || row.ip || '');
const sameModel = (left: unknown, right: unknown): boolean => {
  const a = String(left || '').trim().toLowerCase(), b = String(right || '').trim().toLowerCase();
  return !a || !b || a === b;
};

/** How often LLDP/CDP neighbors at the site advertise each management address. */
function advertisedAddresses(db: PatchnestDatabase, tenantId: string, siteId: string): Map<string, number> {
  const counts = new Map<string, number>();
  const rows = db.prepare(`SELECT s.neighbors_json FROM switch_snapshots s JOIN agents a ON a.id = s.agent_id
    WHERE a.tenant_id = ? AND a.site_id = ?`).all(tenantId, siteId) as Row[];
  for (const row of rows) {
    let neighbors: unknown;
    try { neighbors = JSON.parse(String(row.neighbors_json || '[]')); } catch { continue; }
    if (!Array.isArray(neighbors)) continue;
    for (const neighbor of neighbors) {
      const ip = typeof neighbor?.remoteMgmtIp === 'string' ? neighbor.remoteMgmtIp : '';
      if (ip) counts.set(ip, (counts.get(ip) || 0) + 1);
    }
  }
  return counts;
}

function cableEnds(row: CableRow, from: string, to: string): CableEnds {
  return { fromDeviceId: from, fromPort: row.from_port, toDeviceId: to, toPort: row.to_port };
}
const sameContent = (left: CableRow, right: CableRow): boolean =>
  left.label === right.label && left.type === right.type && left.color === right.color && left.notes === right.notes;

function mergeInto(db: PatchnestDatabase, tenantId: string, siteId: string, keeper: Row, duplicate: Row, timestamp: string): void {
  const keepId = String(keeper.id), dropId = String(duplicate.id);
  rememberAddress(db, keepId, primaryAddress(duplicate), String(duplicate.observed_mac || duplicate.mac || ''),
    String(duplicate.last_seen_at || timestamp));
  db.prepare('UPDATE OR IGNORE device_addresses SET device_id = ? WHERE device_id = ?').run(keepId, dropId);

  const cables = db.prepare(`SELECT * FROM cables WHERE tenant_id = ? AND site_id = ? AND (from_device_id IN (?, ?) OR to_device_id IN (?, ?))`)
    .all(tenantId, siteId, keepId, dropId, keepId, dropId) as CableRow[];
  const kept = cables.filter((row) => row.from_device_id !== dropId && row.to_device_id !== dropId);
  const remove = db.prepare('DELETE FROM cables WHERE id = ? AND tenant_id = ?');
  const repoint = db.prepare('UPDATE cables SET from_device_id = ?, to_device_id = ? WHERE id = ? AND tenant_id = ?');
  for (const row of cables.filter((cable) => cable.from_device_id === dropId || cable.to_device_id === dropId)) {
    const from = row.from_device_id === dropId ? keepId : row.from_device_id;
    const to = row.to_device_id === dropId ? keepId : row.to_device_id;
    const ends = cableEnds(row, from, to);
    const match = kept.find((other) => sameCable(cableEnds(other, other.from_device_id, other.to_device_id), ends));
    if ((from === to && untouchedAgentCable(row)) || (match && (untouchedAgentCable(row) || sameContent(row, match)))) {
      remove.run(row.id, tenantId);
      continue;
    }
    repoint.run(from, to, row.id, tenantId);
    kept.push({ ...row, from_device_id: from, to_device_id: to });
  }

  const suppressions = db.prepare(`SELECT * FROM cable_suppressions WHERE tenant_id = ? AND site_id = ? AND ? IN (device_a_id, device_b_id)`)
    .all(tenantId, siteId, dropId) as Row[];
  for (const row of suppressions) {
    suppressCablePair(db, tenantId, siteId, row.device_a_id === dropId ? keepId : String(row.device_a_id), String(row.port_a),
      row.device_b_id === dropId ? keepId : String(row.device_b_id), String(row.port_b), String(row.created_at));
  }
  db.prepare('DELETE FROM cable_suppressions WHERE tenant_id = ? AND site_id = ? AND ? IN (device_a_id, device_b_id)')
    .run(tenantId, siteId, dropId);
  db.prepare('UPDATE OR IGNORE topology_positions SET device_id = ? WHERE device_id = ?').run(keepId, dropId);
  db.prepare('UPDATE service_logs SET device_id = ? WHERE device_id = ?').run(keepId, dropId);
  if (!keeper.rack_id && duplicate.rack_id) {
    db.prepare('UPDATE devices SET rack_id = ?, rack_unit = ?, rack_height_u = ? WHERE id = ?')
      .run(String(duplicate.rack_id), duplicate.rack_unit as number | null, Number(duplicate.rack_height_u || 1), keepId);
    keeper.rack_id = duplicate.rack_id;
  }
  if (!String(keeper.notes || '').trim() && String(duplicate.notes || '').trim()) {
    db.prepare('UPDATE devices SET notes = ? WHERE id = ?').run(String(duplicate.notes), keepId);
  }
  db.prepare('DELETE FROM devices WHERE id = ? AND tenant_id = ?').run(dropId, tenantId);
}

/**
 * Merge records of one device that answers at several addresses, matched by serial and model.
 * The kept record uses the address its LLDP/CDP neighbors advertise; the others become its extra addresses.
 * Returns the id of the kept device.
 */
export function consolidateDevice(db: PatchnestDatabase, tenantId: string, siteId: string, deviceId: string, timestamp: string): string {
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND tenant_id = ? AND site_id = ?').get(deviceId, tenantId, siteId) as Row | undefined;
  const serial = reliableSerial(device?.serial);
  if (!device || !serial || device.source === 'demo' || Number(device.rack_item)) return deviceId;
  const group = (db.prepare(`SELECT * FROM devices WHERE tenant_id = ? AND site_id = ? AND source != 'demo' AND rack_item = 0
    AND serial = ? COLLATE NOCASE`).all(tenantId, siteId, serial) as Row[]).filter((row) => sameModel(row.model, device.model));
  if (group.length < 2 || group.filter((row) => row.source === 'manual').length > 1) return deviceId;

  const advertised = advertisedAddresses(db, tenantId, siteId);
  const ranked = [...new Set(group.map(primaryAddress).filter(Boolean))]
    .sort((a, b) => (advertised.get(b) || 0) - (advertised.get(a) || 0));
  const best = ranked.length && (advertised.get(ranked[0]) || 0) > (advertised.get(ranked[1] ?? '') || 0) ? ranked[0] : '';
  const rank = (row: Row): number[] => [Number(row.source === 'manual'), Number(Boolean(row.rack_id)),
    Number(Boolean(best) && primaryAddress(row) === best)];
  const [keeper, ...duplicates] = [...group].sort((a, b) => {
    const left = rank(a), right = rank(b);
    for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return right[index] - left[index];
    return String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id));
  });
  for (const duplicate of duplicates) mergeInto(db, tenantId, siteId, keeper, duplicate, timestamp);

  const keepId = String(keeper.id);
  if (best && keeper.source !== 'manual' && primaryAddress(keeper) !== best) {
    const owner = group.find((row) => primaryAddress(row) === best)!;
    rememberAddress(db, keepId, primaryAddress(keeper), String(keeper.observed_mac || keeper.mac || ''), timestamp);
    db.prepare('UPDATE devices SET ip = ?, observed_ip = ?, mac = ?, observed_mac = ? WHERE id = ?')
      .run(best, best, String(owner.mac || ''), String(owner.observed_mac || ''), keepId);
  }
  forgetAddress(db, keepId, primaryAddress(db.prepare('SELECT ip, observed_ip FROM devices WHERE id = ?').get(keepId) as Row));
  return keepId;
}
