import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { openDatabase } from '../dist/db.js';
import { buildServer } from '../dist/server.js';

test('observed connection map stays within the selected tenant and site', async () => {
  const origin = 'https://localhost:4100';
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, adminToken: 'test-admin', bootstrapKey: 'test-bootstrap',
    publicOrigin: origin, tenancyMode: 'managed', serveWeb: false });
  try {
    const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
      headers: { authorization: 'Bearer test-admin', origin },
      payload: { username: 'admin', password: randomBytes(24).toString('base64url') } });
    assert.equal(setup.statusCode, 201, setup.body);
    const session = String(setup.headers['set-cookie']).split(';', 1)[0];
    const adminHeaders = (tenantId?: string) => ({ cookie: session, origin,
      ...(tenantId ? { 'x-patchnest-tenant-id': tenantId } : {}) });

    const createTenant = async (name: string, slug: string) => {
      const response = await app.inject({ method: 'POST', url: '/api/tenants',
        headers: adminHeaders(), payload: { name, slug } });
      assert.equal(response.statusCode, 201, response.body);
      return response.json();
    };
    const a = await createTenant('Customer A', 'customer-a');
    const b = await createTenant('Customer B', 'customer-b');
    const secondSite = await app.inject({ method: 'POST', url: '/api/sites',
      headers: adminHeaders(a.tenant.id), payload: { name: 'Second site' } });
    assert.equal(secondSite.statusCode, 201, secondSite.body);
    const a2 = secondSite.json();

    const report = async (site: { enrollmentKey: string }, name: string) => {
      const registration = await app.inject({ method: 'POST', url: '/api/agents/register',
        headers: { 'x-bootstrap-key': site.enrollmentKey },
        payload: { name, hostname: name, platform: 'linux' } });
      assert.equal(registration.statusCode, 201, registration.body);
      const { agentId, token } = registration.json();
      const observation = await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`,
        headers: { authorization: `Bearer ${token}` },
        payload: { observedAt: new Date().toISOString(), hosts: [],
          switches: [{ ip: '10.0.0.2', systemName: name }] } });
      assert.equal(observation.statusCode, 200, observation.body);
    };
    await report(a, 'a-first-switch');
    await report(a2, 'a-second-switch');
    await report(b, 'b-switch');

    const observed = async (tenantId: string, siteId?: string) => app.inject({
      method: 'GET', url: `/api/topology/observed${siteId ? `?siteId=${siteId}` : ''}`,
      headers: adminHeaders(tenantId),
    });
    const allA = await observed(a.tenant.id);
    assert.equal(allA.statusCode, 200, allA.body);
    assert.equal(allA.json().total, 2);
    const firstA = await observed(a.tenant.id, a.site.id);
    const secondA = await observed(a.tenant.id, a2.site.id);
    const allB = await observed(b.tenant.id);
    assert.deepEqual(firstA.json().switches.map((item: { systemName: string }) => item.systemName), ['a-first-switch']);
    assert.deepEqual(secondA.json().switches.map((item: { systemName: string }) => item.systemName), ['a-second-switch']);
    assert.deepEqual(allB.json().switches.map((item: { systemName: string }) => item.systemName), ['b-switch']);
    assert.equal((await observed(b.tenant.id, a.site.id)).statusCode, 404);

    const deviceA = (await app.inject({ method: 'POST', url: '/api/devices', headers: adminHeaders(a.tenant.id),
      payload: { name: 'a-host', siteId: a.site.id } })).json();
    const deviceB = (await app.inject({ method: 'POST', url: '/api/devices', headers: adminHeaders(b.tenant.id),
      payload: { name: 'b-host' } })).json();
    const saveLayout = (tenantId: string, payload: Record<string, unknown>) => app.inject({ method: 'PUT',
      url: '/api/topology/layout', headers: adminHeaders(tenantId), payload });
    const crossTenant = await saveLayout(a.tenant.id, { positions: [
      { deviceId: deviceA.id, x: 10, y: 20 }, { deviceId: deviceB.id, x: 30, y: 40 }] });
    assert.equal(crossTenant.statusCode, 200, crossTenant.body);
    assert.deepEqual(crossTenant.json().positions, [{ deviceId: deviceA.id, x: 10, y: 20 }]);
    const wrongSite = await saveLayout(a.tenant.id, { siteId: a2.site.id, positions: [{ deviceId: deviceA.id, x: 1, y: 2 }] });
    assert.deepEqual(wrongSite.json().positions, []);
    assert.equal((await saveLayout(b.tenant.id, { siteId: a.site.id, positions: [] })).statusCode, 404);
    const layoutB = await app.inject({ method: 'GET', url: '/api/topology/layout', headers: adminHeaders(b.tenant.id) });
    assert.deepEqual(layoutB.json().positions, []);
  } finally {
    await app.close();
    db.close();
  }
});
