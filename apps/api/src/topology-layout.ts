import type { PatchnestDatabase } from './db.js';

export const ALL_SITES_SCOPE = 'all';
export const maxTopologyPositions = 5000;
export const maxTopologyCoordinate = 50_000;

type Row = Record<string, unknown>;

export interface TopologyPosition {
  deviceId: string;
  x: number;
  y: number;
}

export interface TopologyLayout {
  scope: string;
  positions: TopologyPosition[];
  updatedAt: string | null;
}

class LayoutError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}
function fail(message: string): never { throw new LayoutError(message); }

export function parseTopologyPositions(value: unknown): TopologyPosition[] {
  if (!Array.isArray(value)) fail('positions must be an array');
  if (value.length > maxTopologyPositions) fail(`positions must contain ${maxTopologyPositions} items or fewer`);
  const byDevice = new Map<string, TopologyPosition>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Each position must be an object');
    const { deviceId, x, y } = item as Row;
    if (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 100) {
      fail('Each position needs a deviceId of 1 to 100 characters');
    }
    for (const [name, coordinate] of [['x', x], ['y', y]] as const) {
      if (!Number.isInteger(coordinate) || (coordinate as number) < 0 || (coordinate as number) > maxTopologyCoordinate) {
        fail(`${name} must be an integer from 0 to ${maxTopologyCoordinate}`);
      }
    }
    byDevice.set(deviceId.trim(), { deviceId: deviceId.trim(), x: x as number, y: y as number });
  }
  return [...byDevice.values()];
}

export function readTopologyLayout(db: PatchnestDatabase, tenantId: string, scope: string): TopologyLayout {
  const siteFilter = scope === ALL_SITES_SCOPE ? '' : ' AND d.site_id = ?';
  const args = scope === ALL_SITES_SCOPE ? [tenantId, scope] : [tenantId, scope, scope];
  const rows = db.prepare(`SELECT p.device_id, p.x, p.y, p.updated_at FROM topology_positions p
    JOIN devices d ON d.id = p.device_id AND d.tenant_id = p.tenant_id
    WHERE p.tenant_id = ? AND p.scope = ?${siteFilter} ORDER BY p.device_id`).all(...args) as Row[];
  let updatedAt: string | null = null;
  for (const row of rows) if (!updatedAt || String(row.updated_at) > updatedAt) updatedAt = String(row.updated_at);
  return {
    scope,
    positions: rows.map((row) => ({ deviceId: String(row.device_id), x: Number(row.x), y: Number(row.y) })),
    updatedAt,
  };
}

/** Upserts positions for devices that belong to the tenant and scope. Unknown devices are skipped. */
export function saveTopologyPositions(db: PatchnestDatabase, tenantId: string, scope: string,
  positions: TopologyPosition[], timestamp: string): number {
  if (!positions.length) return 0;
  const siteFilter = scope === ALL_SITES_SCOPE ? '' : ' AND site_id = ?';
  const owned = db.prepare(`SELECT 1 FROM devices WHERE id = ? AND tenant_id = ?${siteFilter}`);
  const upsert = db.prepare(`INSERT INTO topology_positions (tenant_id, scope, device_id, x, y, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, scope, device_id) DO UPDATE SET x = excluded.x, y = excluded.y,
      updated_at = excluded.updated_at`);
  let saved = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const position of positions) {
      const found = scope === ALL_SITES_SCOPE
        ? owned.get(position.deviceId, tenantId)
        : owned.get(position.deviceId, tenantId, scope);
      if (!found) continue;
      upsert.run(tenantId, scope, position.deviceId, position.x, position.y, timestamp);
      saved += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return saved;
}

export function clearTopologyLayout(db: PatchnestDatabase, tenantId: string, scope: string): number {
  return Number(db.prepare('DELETE FROM topology_positions WHERE tenant_id = ? AND scope = ?')
    .run(tenantId, scope).changes);
}
