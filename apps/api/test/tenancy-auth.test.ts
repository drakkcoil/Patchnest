import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { openDatabase, type PatchnestDatabase } from '../dist/db.js';
import { buildServer } from '../dist/server.js';

const resources: Array<{ app: FastifyInstance; db: PatchnestDatabase }> = [];
afterEach(async () => {
  while (resources.length) {
    const { app, db } = resources.pop()!;
    await app.close();
    db.close();
  }
});

function sessionCookie(headers: Record<string, unknown>): string {
  const value = headers['set-cookie'];
  const lines = Array.isArray(value) ? value : [value];
  const line = lines.find((item) => typeof item === 'string' && item.startsWith('patchnest_session='));
  assert.equal(typeof line, 'string');
  return line.split(';', 1)[0];
}

test('managed invite creates a scoped local user and cannot be reused', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({
    db, adminToken: 'test-admin', publicOrigin: 'https://localhost:4100', serveWeb: false,
    tenancyMode: 'managed', authEnv: {},
  });
  resources.push({ app, db });
  const setup = await app.inject({
    method: 'POST', url: '/api/auth/local/setup', headers: { authorization: 'Bearer test-admin' },
    payload: { username: 'operator', password: 'a-long-private-password' },
  });
  assert.equal(setup.statusCode, 201, setup.body);
  const operator = db.prepare('SELECT id,is_platform_admin FROM auth_users WHERE username = ?').get('operator') as
    { id: string; is_platform_admin: number };
  assert.equal(operator.is_platform_admin, 1);

  const tenantId = '11111111-1111-1111-1111-111111111111';
  const inviteCode = `pninv_${'a'.repeat(43)}`;
  const codeHash = createHash('sha256').update(inviteCode, 'utf8').digest('hex');
  const timestamp = new Date().toISOString();
  db.prepare('INSERT INTO tenants (id,slug,name,created_at) VALUES (?,?,?,?)')
    .run(tenantId, 'customer-one', 'Customer One', timestamp);
  db.prepare(`INSERT INTO tenant_invites
    (id,tenant_id,code_hash,role,created_at,expires_at,created_by) VALUES (?,?,?,?,?,?,?)`)
    .run('invite-1', tenantId, codeHash, 'member', timestamp, new Date(Date.now() + 60_000).toISOString(), operator.id);

  const join = await app.inject({
    method: 'POST', url: '/api/auth/local/join', headers: { origin: 'https://localhost:4100' },
    payload: { code: inviteCode, username: 'alice', password: 'another-long-password' },
  });
  assert.equal(join.statusCode, 201, join.body);
  assert.equal(join.json().tenantId, tenantId);
  assert.equal(join.json().user.isPlatformAdmin, false);
  const aliceId = String(join.json().user.id);
  const memberships = db.prepare('SELECT tenant_id,role FROM tenant_memberships WHERE user_id = ?').all(aliceId) as
    Array<{ tenant_id: string; role: string }>;
  assert.deepEqual(memberships.map((item) => [item.tenant_id, item.role]), [[tenantId, 'member']]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/check',
    headers: { cookie: sessionCookie(join.headers) } })).statusCode, 200);

  const reused = await app.inject({
    method: 'POST', url: '/api/auth/local/join', headers: { origin: 'https://localhost:4100' },
    payload: { code: inviteCode, username: 'bob', password: 'another-long-password' },
  });
  assert.equal(reused.statusCode, 400);
});

test('managed directory user has no tenant until accepting an invitation', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({
    db, adminToken: 'test-admin', publicOrigin: 'https://patchnest.example', serveWeb: false,
    tenancyMode: 'managed', authEnv: {},
    ldapConfig: {
      url: 'ldaps://directory.example:636/', startTLS: false,
      bindDN: 'cn=reader,dc=example,dc=com', bindPassword: 'reader-secret',
      userBaseDN: 'ou=users,dc=example,dc=com', userAttribute: 'uid',
      allowedGroupDN: 'cn=admins,dc=example,dc=com', groupMemberAttribute: 'member',
      displayNameAttribute: 'displayName', emailAttribute: 'mail',
    },
    ldapAuthenticator: async () => ({
      subject: 'uid=alice,ou=users,dc=example,dc=com', username: 'alice',
      displayName: 'Alice', email: 'alice@example.com',
    }),
  });
  resources.push({ app, db });
  const login = await app.inject({ method: 'POST', url: '/api/auth/ldap/login',
    headers: { origin: 'https://patchnest.example' },
    payload: { username: 'alice', password: 'any-directory-password' } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = sessionCookie(login.headers);
  const userId = String(login.json().user.id);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tenant_memberships WHERE user_id = ?').get(userId) as { n: number }).n, 0);
  const context = await app.inject({ method: 'GET', url: '/api/tenancy/context', headers: { cookie } });
  assert.equal(context.statusCode, 200, context.body);
  assert.deepEqual(context.json().tenants, []);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary', headers: { cookie } })).statusCode, 403);

  const tenantId = '11111111-1111-1111-1111-111111111111';
  const inviteCode = `pninv_${'b'.repeat(43)}`;
  const timestamp = new Date().toISOString();
  db.prepare('INSERT INTO tenants (id,slug,name,created_at) VALUES (?,?,?,?)')
    .run(tenantId, 'customer-two', 'Customer Two', timestamp);
  db.prepare('INSERT INTO sites (id,tenant_id,name,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run('site-two', tenantId, 'Main site', timestamp, timestamp);
  db.prepare(`INSERT INTO tenant_invites
    (id,tenant_id,code_hash,role,created_at,expires_at) VALUES (?,?,?,?,?,?)`)
    .run('invite-2', tenantId, createHash('sha256').update(inviteCode).digest('hex'), 'member',
      timestamp, new Date(Date.now() + 60_000).toISOString());
  const accept = await app.inject({ method: 'POST', url: '/api/auth/invites/accept',
    headers: { cookie, origin: 'https://patchnest.example' }, payload: { code: inviteCode } });
  assert.equal(accept.statusCode, 200, accept.body);
  const selected = await app.inject({ method: 'GET', url: '/api/summary',
    headers: { cookie, 'x-patchnest-tenant-id': tenantId } });
  assert.equal(selected.statusCode, 200, selected.body);
});
