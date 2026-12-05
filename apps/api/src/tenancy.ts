import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DEFAULT_TENANT_ID, DEFAULT_SITE_ID, type PatchnestDatabase } from './db.js';
import type { AuthService } from './auth/routes.js';

type Row = Record<string, unknown>;
type SqlValue = string | number | null;
export type TenancyMode = 'private' | 'managed';

export interface TenantSelection {
  id: string;
  name: string;
  role: 'owner' | 'member';
  isPlatformAdmin: boolean;
}

export interface SiteRecord {
  id: string;
  tenantId: string;
  name: string;
  location: string;
}

export interface TenancyService {
  mode: TenancyMode;
  select(request: FastifyRequest): Promise<TenantSelection>;
  site(tenantId: string, siteId?: string | null): SiteRecord;
}

class TenancyError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}
function fail(message: string, statusCode = 400): never { throw new TenancyError(message, statusCode); }
function get(db: PatchnestDatabase, sql: string, ...values: SqlValue[]): Row | undefined {
  return db.prepare(sql).get(...values) as Row | undefined;
}
function all(db: PatchnestDatabase, sql: string, ...values: SqlValue[]): Row[] {
  return db.prepare(sql).all(...values) as Row[];
}
function run(db: PatchnestDatabase, sql: string, ...values: SqlValue[]): number {
  return Number(db.prepare(sql).run(...values).changes);
}
function body(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('A JSON object is required');
  return value as Row;
}
function str(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(`${name} must contain 1 to ${max} characters`);
  }
  return value.trim();
}
function optionalStr(value: unknown, name: string, max: number): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.trim().length > max) fail(`${name} must be ${max} characters or fewer`);
  return value.trim();
}
function hashCode(code: string): string { return createHash('sha256').update(code, 'utf8').digest('hex'); }
function newSiteKey(): string { return `pnsite_${randomBytes(32).toString('base64url')}`; }
function mapSite(row: Row): SiteRecord {
  return { id: String(row.id), tenantId: String(row.tenant_id), name: String(row.name), location: String(row.location ?? '') };
}
function siteItems(db: PatchnestDatabase, tenantId: string): Row[] {
  return all(db, `SELECT s.id,s.tenant_id,s.name,s.location,s.created_at,s.updated_at,
    (SELECT COUNT(*) FROM agents a WHERE a.site_id = s.id AND a.tenant_id = s.tenant_id) AS agent_count,
    (SELECT COUNT(*) FROM devices d WHERE d.site_id = s.id AND d.tenant_id = s.tenant_id AND d.rack_item = 0) AS device_count,
    (SELECT COUNT(*) FROM racks r WHERE r.site_id = s.id AND r.tenant_id = s.tenant_id) AS rack_count
    FROM sites s WHERE s.tenant_id = ? ORDER BY s.name COLLATE NOCASE`, tenantId)
    .map((row) => ({ id: row.id, tenantId: row.tenant_id, name: row.name,
      location: row.location, agentCount: row.agent_count, deviceCount: row.device_count,
      rackCount: row.rack_count, createdAt: row.created_at, updatedAt: row.updated_at }));
}

export function registerTenancyRoutes(app: FastifyInstance, input: {
  db: PatchnestDatabase; auth: AuthService; mode: TenancyMode; version: string | null;
}): TenancyService {
  const { db, auth, mode, version } = input;
  async function sessionUser(request: FastifyRequest): Promise<{ id: string; isPlatformAdmin: boolean } | null> {
    const user = await auth.currentUser(request);
    if (!user) return null;
    const row = get(db, 'SELECT is_platform_admin FROM auth_users WHERE id = ?', user.id);
    return row ? { id: user.id, isPlatformAdmin: Boolean(row.is_platform_admin) } : null;
  }
  async function available(request: FastifyRequest): Promise<{
    user: { id: string; isPlatformAdmin: boolean } | null;
    tenants: Array<{ id: string; name: string; role: 'owner' | 'member' }>;
  }> {
    await auth.authorizeAdmin(request);
    const user = await sessionUser(request);
    if (mode === 'private') {
      const row = get(db, 'SELECT id,name FROM tenants WHERE id = ?', DEFAULT_TENANT_ID);
      if (!row) fail('Default workspace is missing', 503);
      return { user, tenants: [{ id: String(row.id), name: String(row.name), role: 'owner' }] };
    }
    if (!user) fail('A signed-in account is required', 401);
    const rows = user.isPlatformAdmin
      ? all(db, 'SELECT id,name FROM tenants ORDER BY name COLLATE NOCASE')
      : all(db, `SELECT t.id,t.name,m.role FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id
          WHERE m.user_id = ? ORDER BY t.name COLLATE NOCASE`, user.id);
    return { user, tenants: rows.map((row) => ({ id: String(row.id), name: String(row.name),
      role: user.isPlatformAdmin ? 'owner' : (row.role as 'owner' | 'member') })) };
  }
  async function select(request: FastifyRequest): Promise<TenantSelection> {
    const { user, tenants } = await available(request);
    const header = request.headers['x-patchnest-tenant-id'];
    if (header !== undefined && (typeof header !== 'string' || !header.trim())) fail('Invalid tenant selection', 400);
    const selected = header ? tenants.find((tenant) => tenant.id === header) : tenants[0];
    if (!selected) fail('Workspace access denied', 403);
    return { ...selected, isPlatformAdmin: Boolean(user?.isPlatformAdmin) };
  }
  function site(tenantId: string, siteId?: string | null): SiteRecord {
    const requested = siteId || (mode === 'private' ? DEFAULT_SITE_ID : undefined);
    const row = requested
      ? get(db, 'SELECT id,tenant_id,name,location FROM sites WHERE id = ? AND tenant_id = ?', requested, tenantId)
      : get(db, 'SELECT id,tenant_id,name,location FROM sites WHERE tenant_id = ? ORDER BY created_at,id LIMIT 1', tenantId);
    if (!row) fail('Site not found', 404);
    return mapSite(row);
  }
  function owner(selection: TenantSelection): void {
    if (selection.role !== 'owner' && !selection.isPlatformAdmin) fail('Workspace owner access is required', 403);
  }

  app.get('/api/tenancy/context', async (request, reply) => {
    const { user, tenants } = await available(request);
    const header = request.headers['x-patchnest-tenant-id'];
    if (header !== undefined && (typeof header !== 'string' || !header.trim())) fail('Invalid tenant selection');
    const selected = header ? tenants.find((tenant) => tenant.id === header) : tenants[0];
    if (header && !selected) fail('Workspace access denied', 403);
    reply.header('Cache-Control', 'no-store');
    return { mode, version, tenant: selected ? { id: selected.id, name: selected.name, role: selected.role } : null,
      tenants, sites: selected ? siteItems(db, selected.id) : [],
      canCreateTenant: mode === 'managed' && Boolean(user?.isPlatformAdmin),
      canManageSites: Boolean(selected && (selected.role === 'owner' || user?.isPlatformAdmin)) };
  });
  app.get('/api/sites', async (request) => {
    const selected = await select(request);
    const items = siteItems(db, selected.id);
    return { items, total: items.length };
  });
  app.post('/api/sites', async (request, reply) => {
    const selected = await select(request); owner(selected);
    const data = body(request.body);
    const name = str(data.name, 'name', 120);
    const location = optionalStr(data.location, 'location', 255);
    for (const key of Object.keys(data)) if (!['name', 'location'].includes(key)) fail(`Unknown field: ${key}`);
    if (get(db, 'SELECT id FROM sites WHERE tenant_id = ? AND name = ? COLLATE NOCASE', selected.id, name)) {
      fail('A site with this name already exists', 409);
    }
    const id = randomUUID(), key = newSiteKey(), timestamp = new Date().toISOString();
    run(db, `INSERT INTO sites (id,tenant_id,name,location,enrollment_key_hash,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`, id, selected.id, name, location, hashCode(key), timestamp, timestamp);
    reply.code(201);
    return { site: siteItems(db, selected.id).find((item) => item.id === id), enrollmentKey: key };
  });
  app.patch('/api/sites/:id', async (request) => {
    const selected = await select(request); owner(selected);
    const { id } = request.params as { id: string };
    site(selected.id, id);
    const data = body(request.body);
    for (const key of Object.keys(data)) if (!['name', 'location'].includes(key)) fail(`Unknown field: ${key}`);
    if (!Object.keys(data).length) fail('No fields to update');
    const updates: string[] = [], values: SqlValue[] = [];
    if (data.name !== undefined) {
      const name = str(data.name, 'name', 120);
      if (get(db, 'SELECT id FROM sites WHERE tenant_id = ? AND name = ? COLLATE NOCASE AND id <> ?',
        selected.id, name, id)) fail('A site with this name already exists', 409);
      updates.push('name = ?'); values.push(name);
    }
    if (data.location !== undefined) { updates.push('location = ?'); values.push(optionalStr(data.location, 'location', 255)); }
    updates.push('updated_at = ?'); values.push(new Date().toISOString());
    run(db, `UPDATE sites SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ?`, ...values, id, selected.id);
    return siteItems(db, selected.id).find((item) => item.id === id);
  });
  app.post('/api/sites/:id/enrollment-key', async (request) => {
    const selected = await select(request); owner(selected);
    const { id } = request.params as { id: string };
    site(selected.id, id);
    const key = newSiteKey();
    run(db, 'UPDATE sites SET enrollment_key_hash = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
      hashCode(key), new Date().toISOString(), id, selected.id);
    return { enrollmentKey: key };
  });
  app.delete('/api/sites/:id', async (request, reply) => {
    const selected = await select(request); owner(selected);
    const { id } = request.params as { id: string };
    site(selected.id, id);
    if (id === DEFAULT_SITE_ID) fail('The default site cannot be removed', 409);
    for (const table of ['agents', 'devices', 'racks', 'vlans', 'cables', 'service_logs']) {
      if (get(db, `SELECT 1 AS present FROM ${table} WHERE tenant_id = ? AND site_id = ? LIMIT 1`, selected.id, id)) {
        fail('Move or remove this site’s inventory and agents before deleting it', 409);
      }
    }
    run(db, 'DELETE FROM sites WHERE id = ? AND tenant_id = ?', id, selected.id);
    reply.code(204).send();
  });

  async function selectedOwner(request: FastifyRequest, tenantId: string): Promise<TenantSelection> {
    const selected = await select(request);
    if (selected.id !== tenantId) fail('Workspace not found', 404);
    owner(selected);
    return selected;
  }
  app.post('/api/tenants', async (request, reply) => {
    if (mode !== 'managed') fail('Managed tenancy is disabled', 404);
    await auth.authorizeAdmin(request);
    const user = await sessionUser(request);
    if (!user?.isPlatformAdmin) fail('Platform administrator access is required', 403);
    const data = body(request.body);
    for (const key of Object.keys(data)) if (!['name', 'slug'].includes(key)) fail(`Unknown field: ${key}`);
    const name = str(data.name, 'name', 120);
    const slug = data.slug === undefined ? name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64)
      : str(data.slug, 'slug', 64).toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) fail('slug must contain 1–64 lowercase letters, numbers, or hyphens');
    const id = randomUUID(), siteId = randomUUID(), key = newSiteKey(), timestamp = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      run(db, 'INSERT INTO tenants (id,slug,name,created_at) VALUES (?,?,?,?)', id, slug, name, timestamp);
      run(db, `INSERT INTO sites (id,tenant_id,name,location,enrollment_key_hash,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`, siteId, id, 'Main site', '', hashCode(key), timestamp, timestamp);
      run(db, `INSERT INTO tenant_memberships (user_id,tenant_id,role,created_at) VALUES (?,?,?,?)
        ON CONFLICT(user_id,tenant_id) DO UPDATE SET role = 'owner'`, user.id, id, 'owner', timestamp);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    reply.code(201);
    return { tenant: { id, name, slug, role: 'owner' }, site: { id: siteId, tenantId: id, name: 'Main site', location: '' }, enrollmentKey: key };
  });
  app.get('/api/tenants/:id/members', async (request) => {
    const { id } = request.params as { id: string };
    await selectedOwner(request, id);
    const items = all(db, `SELECT m.user_id,m.role,u.username,u.display_name,u.email,u.provider
      FROM tenant_memberships m JOIN auth_users u ON u.id = m.user_id WHERE m.tenant_id = ?
      ORDER BY u.display_name COLLATE NOCASE`, id).map((row) => ({
      userId: row.user_id, role: row.role, username: row.username, displayName: row.display_name,
      email: row.email, provider: row.provider,
    }));
    return { items, total: items.length };
  });
  app.post('/api/tenants/:id/members', async (request, reply) => {
    const { id } = request.params as { id: string };
    await selectedOwner(request, id);
    const data = body(request.body);
    for (const key of Object.keys(data)) if (!['userId', 'role'].includes(key)) fail(`Unknown field: ${key}`);
    const userId = str(data.userId, 'userId', 100);
    const role = data.role === undefined ? 'member' : data.role;
    if (role !== 'owner' && role !== 'member') fail('role must be owner or member');
    if (!get(db, 'SELECT id FROM auth_users WHERE id = ?', userId)) fail('User not found', 404);
    run(db, `INSERT INTO tenant_memberships (user_id,tenant_id,role,created_at) VALUES (?,?,?,?)
      ON CONFLICT(user_id,tenant_id) DO UPDATE SET role=excluded.role`, userId, id, role, new Date().toISOString());
    reply.code(201);
    return { userId, tenantId: id, role };
  });
  app.delete('/api/tenants/:id/members/:userId', async (request, reply) => {
    const { id, userId } = request.params as { id: string; userId: string };
    await selectedOwner(request, id);
    const row = get(db, 'SELECT role FROM tenant_memberships WHERE user_id = ? AND tenant_id = ?', userId, id);
    if (!row) fail('Membership not found', 404);
    if (row.role === 'owner' && Number(get(db, `SELECT COUNT(*) AS n FROM tenant_memberships
      WHERE tenant_id = ? AND role = 'owner'`, id)?.n ?? 0) <= 1) fail('A workspace needs at least one owner', 409);
    run(db, 'DELETE FROM tenant_memberships WHERE user_id = ? AND tenant_id = ?', userId, id);
    reply.code(204).send();
  });
  app.get('/api/tenants/:id/invites', async (request) => {
    if (mode !== 'managed') fail('Managed invitations are disabled', 404);
    const { id } = request.params as { id: string };
    await selectedOwner(request, id);
    const items = all(db, `SELECT id,role,created_at,expires_at,used_at,used_by,created_by FROM tenant_invites
      WHERE tenant_id = ? AND expires_at > ? AND used_at IS NULL ORDER BY created_at DESC`,
    id, new Date().toISOString()).map((row) => ({ id: row.id, role: row.role,
      createdAt: row.created_at, expiresAt: row.expires_at, createdBy: row.created_by }));
    return { items, total: items.length };
  });
  app.post('/api/tenants/:id/invites', async (request, reply) => {
    if (mode !== 'managed') fail('Managed invitations are disabled', 404);
    const { id } = request.params as { id: string };
    await selectedOwner(request, id);
    const user = await sessionUser(request);
    const data = request.body === undefined ? {} : body(request.body);
    for (const key of Object.keys(data)) if (key !== 'role') fail(`Unknown field: ${key}`);
    const role = data.role === undefined ? 'member' : data.role;
    if (role !== 'owner' && role !== 'member') fail('role must be owner or member');
    const code = `pninv_${randomBytes(32).toString('base64url')}`;
    const idValue = randomUUID(), createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    run(db, `INSERT INTO tenant_invites
      (id,tenant_id,code_hash,role,created_at,expires_at,created_by) VALUES (?,?,?,?,?,?,?)`,
      idValue, id, hashCode(code), role, createdAt, expiresAt, user?.id ?? null);
    reply.code(201);
    return { id: idValue, code, role, expiresAt };
  });
  return { mode, select, site };
}
