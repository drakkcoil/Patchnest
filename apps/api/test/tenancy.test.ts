import assert from 'node:assert/strict';
import { test } from 'node:test';
import manifest from '../../../package.json' with { type: 'json' };
import { openDatabase } from '../dist/db.js';
import { buildServer } from '../dist/server.js';

const origin = 'https://localhost:4100';
function cookie(response: { headers: Record<string, unknown> }, name = 'patchnest_session'): string {
  const header = response.headers['set-cookie'];
  const values = Array.isArray(header) ? header : [header];
  const value = values.find((item) => typeof item === 'string' && item.startsWith(`${name}=`));
  assert.equal(typeof value, 'string', `missing ${name} cookie`);
  return value.split(';', 1)[0];
}
function headers(session: string, tenantId?: string): Record<string, string> {
  return { cookie: session, origin, ...(tenantId ? { 'x-patchnest-tenant-id': tenantId } : {}) };
}
async function setup(app: Awaited<ReturnType<typeof buildServer>>): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
    headers: { authorization: 'Bearer test-admin', origin },
    payload: { username: 'admin', password: 'a-long-private-password' } });
  assert.equal(response.statusCode, 201, response.body);
  return cookie(response);
}

test('site keys enroll agents into separate sites and duplicate network identities stay separate', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, adminToken: 'test-admin', bootstrapKey: 'legacy-bootstrap',
    publicOrigin: origin, tenancyMode: 'private', serveWeb: false });
  try {
    const session = await setup(app);
    const unauthenticated = await app.inject({ method: 'GET', url: '/api/tenancy/context' });
    assert.equal(unauthenticated.statusCode, 401);
    const context = await app.inject({ method: 'GET', url: '/api/tenancy/context', headers: headers(session) });
    assert.equal(context.statusCode, 200, context.body);
    assert.equal(context.json().version, manifest.version);
    assert.equal(context.headers['cache-control'], 'no-store');
    const siteA = await app.inject({ method: 'POST', url: '/api/sites', headers: headers(session),
      payload: { name: 'East office', location: 'Toronto' } });
    const siteB = await app.inject({ method: 'POST', url: '/api/sites', headers: headers(session),
      payload: { name: 'West office', location: 'Vancouver' } });
    assert.equal(siteA.statusCode, 201, siteA.body);
    assert.equal(siteB.statusCode, 201, siteB.body);
    const a = siteA.json(), b = siteB.json();
    assert.notEqual(a.enrollmentKey, b.enrollmentKey);
    for (const [site, name] of [[a, 'east-probe'], [b, 'west-probe']] as const) {
      const registration = await app.inject({ method: 'POST', url: '/api/agents/register',
        headers: { 'x-bootstrap-key': site.enrollmentKey },
        payload: { name, hostname: name, platform: 'linux' } });
      assert.equal(registration.statusCode, 201, registration.body);
      assert.equal(registration.json().siteId, site.site.id);
      const { agentId, token } = registration.json();
      const observation = await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`,
        headers: { authorization: `Bearer ${token}` }, payload: { observedAt: new Date().toISOString(), hosts: [
          { ip: '10.0.0.5', mac: '00:11:22:33:44:55', hostname: name, ports: [], services: [] },
        ] } });
      assert.equal(observation.statusCode, 200, observation.body);
    }
    const east = (await app.inject({ method: 'GET', url: `/api/devices?siteId=${a.site.id}`,
      headers: { cookie: session } })).json();
    const west = (await app.inject({ method: 'GET', url: `/api/devices?siteId=${b.site.id}`,
      headers: { cookie: session } })).json();
    assert.equal(east.total, 1);
    assert.equal(west.total, 1);
    assert.notEqual(east.items[0].id, west.items[0].id);
    assert.equal(east.items[0].siteId, a.site.id);
    assert.equal(west.items[0].siteId, b.site.id);
    assert.equal((await app.inject({ method: 'GET', url: `/api/summary?siteId=${a.site.id}`,
      headers: { cookie: session } })).json().devices.total, 1);
    const wrongSite = await app.inject({ method: 'POST', url: '/api/cables', headers: headers(session),
      payload: { fromDeviceId: east.items[0].id, toDeviceId: west.items[0].id,
        fromPort: '1', toPort: '1', siteId: a.site.id } });
    assert.equal(wrongSite.statusCode, 400);
    const rotated = await app.inject({ method: 'POST', url: `/api/sites/${a.site.id}/enrollment-key`,
      headers: headers(session) });
    assert.equal(rotated.statusCode, 200, rotated.body);
    assert.notEqual(rotated.json().enrollmentKey, a.enrollmentKey);
    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/register',
      headers: { 'x-bootstrap-key': a.enrollmentKey },
      payload: { name: 'old-key', hostname: 'old-key', platform: 'linux' } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/register',
      headers: { 'x-bootstrap-key': rotated.json().enrollmentKey },
      payload: { name: 'new-key', hostname: 'new-key', platform: 'linux' } })).statusCode, 201);
  } finally { await app.close(); db.close(); }
});

test('managed tenants isolate inventory and require membership for directory users', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, adminToken: 'test-admin', bootstrapKey: 'legacy-bootstrap',
    publicOrigin: origin, tenancyMode: 'managed', serveWeb: false,
    ldapConfig: {
      url: 'ldaps://directory.example:636/', startTLS: false,
      bindDN: 'cn=reader,dc=example,dc=com', bindPassword: 'reader-secret',
      userBaseDN: 'ou=users,dc=example,dc=com', userAttribute: 'uid',
      allowedGroupDN: 'cn=admins,dc=example,dc=com', groupMemberAttribute: 'member',
      displayNameAttribute: 'displayName', emailAttribute: 'mail',
    },
    ldapAuthenticator: async (_config, username, password) => username === 'alice' && password === 'correct-password'
      ? { subject: 'uid=alice,ou=users,dc=example,dc=com', username: 'alice', displayName: 'Alice', email: 'alice@example.com' }
      : null,
  });
  try {
    const admin = await setup(app);
    const createdA = await app.inject({ method: 'POST', url: '/api/tenants', headers: headers(admin),
      payload: { name: 'Customer A', slug: 'customer-a' } });
    const createdB = await app.inject({ method: 'POST', url: '/api/tenants', headers: headers(admin),
      payload: { name: 'Customer B', slug: 'customer-b' } });
    assert.equal(createdA.statusCode, 201, createdA.body);
    assert.equal(createdB.statusCode, 201, createdB.body);
    const a = createdA.json(), b = createdB.json();
    const invite = await app.inject({ method: 'POST', url: `/api/tenants/${a.tenant.id}/invites`,
      headers: headers(admin, a.tenant.id), payload: { role: 'member' } });
    assert.equal(invite.statusCode, 201, invite.body);
    assert.match(invite.json().code, /^pninv_[A-Za-z0-9_-]{43}$/);
    const activeInvites = (await app.inject({ method: 'GET', url: `/api/tenants/${a.tenant.id}/invites`,
      headers: { cookie: admin, 'x-patchnest-tenant-id': a.tenant.id } })).json();
    assert.equal(activeInvites.total, 1);
    assert.equal(activeInvites.items[0].code, undefined);
    const rackA = await app.inject({ method: 'POST', url: '/api/racks', headers: headers(admin, a.tenant.id),
      payload: { name: 'A rack', siteId: a.site.id } });
    assert.equal(rackA.statusCode, 201, rackA.body);
    const rackId = rackA.json().id;
    assert.equal((await app.inject({ method: 'GET', url: `/api/racks/${rackId}`,
      headers: { cookie: admin, 'x-patchnest-tenant-id': b.tenant.id } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: '/api/racks',
      headers: { cookie: admin, 'x-patchnest-tenant-id': b.tenant.id } })).json().total, 0);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/racks/${rackId}`,
      headers: headers(admin, b.tenant.id), payload: { name: 'hijacked' } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/register',
      headers: { 'x-bootstrap-key': 'legacy-bootstrap' },
      payload: { name: 'probe', hostname: 'probe', platform: 'linux' } })).statusCode, 401);
    const agentA = await app.inject({ method: 'POST', url: '/api/agents/register',
      headers: { 'x-bootstrap-key': a.enrollmentKey },
      payload: { name: 'agent-a', hostname: 'agent-a', platform: 'linux' } });
    const agentB = await app.inject({ method: 'POST', url: '/api/agents/register',
      headers: { 'x-bootstrap-key': b.enrollmentKey },
      payload: { name: 'agent-b', hostname: 'agent-b', platform: 'linux' } });
    assert.equal(agentA.statusCode, 201, agentA.body);
    assert.equal(agentB.statusCode, 201, agentB.body);
    const aAgent = agentA.json(), bAgent = agentB.json();
    for (const suffix of ['config', 'topology', 'runs']) {
      assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${aAgent.agentId}/${suffix}`,
        headers: { cookie: admin, 'x-patchnest-tenant-id': b.tenant.id } })).statusCode, 404);
    }
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/agents/${aAgent.agentId}/update`,
      headers: headers(admin, b.tenant.id), payload: { autoUpdate: false, desiredVersion: null } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${aAgent.agentId}/config`,
      headers: { authorization: `Bearer ${bAgent.token}` } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${aAgent.agentId}/update`,
      headers: { authorization: `Bearer ${bAgent.token}` } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${aAgent.agentId}/observations`,
      headers: { authorization: `Bearer ${bAgent.token}` },
      payload: { observedAt: new Date().toISOString(), hosts: [] } })).statusCode, 401);
    const status = { version: '0.3.0', os: 'linux', arch: 'amd64', hostname: 'agent-a',
      installType: 'systemd', networks: [], scanInterval: '15m0s', updateEnabled: false, updateState: 'idle' };
    assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${aAgent.agentId}/status`,
      headers: { authorization: `Bearer ${aAgent.token}` }, payload: { ...status, siteId: b.site.id } })).statusCode, 409);
    assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${aAgent.agentId}/status`,
      headers: { authorization: `Bearer ${aAgent.token}` }, payload: status })).statusCode, 200);

    const login = await app.inject({ method: 'POST', url: '/api/auth/ldap/login', headers: { origin },
      payload: { username: 'alice', password: 'correct-password' } });
    assert.equal(login.statusCode, 200, login.body);
    const member = cookie(login);
    assert.equal((await app.inject({ method: 'GET', url: '/api/racks',
      headers: { cookie: member } })).statusCode, 403);
    const context = await app.inject({ method: 'GET', url: '/api/tenancy/context', headers: { cookie: member } });
    assert.equal(context.statusCode, 200, context.body);
    assert.equal(context.json().tenant, null);
    assert.equal(context.json().version, manifest.version);
    const assigned = await app.inject({ method: 'POST', url: `/api/tenants/${a.tenant.id}/members`,
      headers: headers(admin, a.tenant.id), payload: { userId: login.json().user.id, role: 'member' } });
    assert.equal(assigned.statusCode, 201, assigned.body);
    assert.equal((await app.inject({ method: 'GET', url: '/api/racks',
      headers: { cookie: member, 'x-patchnest-tenant-id': a.tenant.id } })).json().total, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/api/racks',
      headers: { cookie: member, 'x-patchnest-tenant-id': b.tenant.id } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/sites',
      headers: headers(member, a.tenant.id), payload: { name: 'Forbidden site' } })).statusCode, 403);
  } finally { await app.close(); db.close(); }
});
