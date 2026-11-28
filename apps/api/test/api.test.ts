import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { openDatabase, type PatchnestDatabase } from '../dist/db.js';
import { clearDemo, seedDemo } from '../dist/demo.js';
import { buildServer } from '../dist/server.js';

const open: Array<{ app: FastifyInstance; db: PatchnestDatabase }> = [];
async function fixture() {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, bootstrapKey: 'test-bootstrap', serveWeb: false });
  open.push({ app, db });
  return { app, db };
}
afterEach(async () => {
  while (open.length) {
    const { app, db } = open.pop()!;
    await app.close();
    db.close();
  }
});

test('manual rack, device, cable and VLAN CRUD is persistent', async () => {
  const { app } = await fixture();
  const rack = await app.inject({ method: 'POST', url: '/api/racks', payload: { name: 'Rack A', site: 'HQ', floor: 'B1', heightU: 42, powerCapacityWatts: 3000 } });
  assert.equal(rack.statusCode, 201);
  assert.equal(rack.json().floor, 'B1');
  const rackId = rack.json().id;
  const first = await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'Core switch', ip: '10.0.0.2', rackId, rackUnit: 41, rackHeightU: 1 } });
  assert.equal(first.statusCode, 201);
  const second = await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'Firewall', ip: '10.0.0.1', rackId, rackUnit: 40 } });
  assert.equal(second.statusCode, 201);
  const badPlacement = await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'Too tall', rackId, rackUnit: 42, rackHeightU: 2 } });
  assert.equal(badPlacement.statusCode, 400);
  const overlap = await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'Overlap', rackId, rackUnit: 41 } });
  assert.equal(overlap.statusCode, 400);
  const cable = await app.inject({ method: 'POST', url: '/api/cables', payload: { fromDeviceId: first.json().id, fromPort: 'Gi1/1', toDeviceId: second.json().id, toPort: 'wan0' } });
  assert.equal(cable.statusCode, 201);
  const vlan = await app.inject({ method: 'POST', url: '/api/vlans', payload: { number: 20, name: 'Servers', subnet: '10.20.0.0/24' } });
  assert.equal(vlan.statusCode, 201);
  const summary = await app.inject({ method: 'GET', url: '/api/summary' });
  assert.equal(summary.json().devices.total, 2);
  assert.equal(summary.json().racks.occupiedUnits, 2);
  assert.equal(summary.json().cables.total, 1);
  assert.equal(summary.json().vlans.total, 1);
  const updated = await app.inject({ method: 'PATCH', url: `/api/devices/${first.json().id}`, payload: { powerDrawWatts: 500 } });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().powerDrawWatts, 500);
  const deleted = await app.inject({ method: 'DELETE', url: `/api/devices/${first.json().id}` });
  assert.equal(deleted.statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: '/api/cables' })).json().total, 0);
});

test('agent token is required and observations preserve manual rack metadata', async () => {
  const { app, db } = await fixture();
  const rack = (await app.inject({ method: 'POST', url: '/api/racks', payload: { name: 'Main' } })).json();
  const device = (await app.inject({ method: 'POST', url: '/api/devices', payload: {
    name: 'Annotated server', ip: '10.0.0.8', mac: '00:11:22:33:44:55', rackId: rack.id,
    rackUnit: 10, notes: 'Keep this note', model: 'Custom model',
  } })).json();
  const denied = await app.inject({ method: 'POST', url: '/api/agents/register', headers: { 'x-bootstrap-key': 'wrong' }, payload: { name: 'probe', platform: 'linux', hostname: 'probe-1' } });
  assert.equal(denied.statusCode, 401);
  const registered = await app.inject({ method: 'POST', url: '/api/agents/register', headers: { 'x-bootstrap-key': 'test-bootstrap' }, payload: { name: 'probe', platform: 'linux', hostname: 'probe-1' } });
  assert.equal(registered.statusCode, 201);
  const { agentId, token } = registered.json();
  const observation = { observedAt: new Date().toISOString(), hosts: [
    { ip: '10.0.0.9', mac: '00-11-22-33-44-55', hostname: 'server-new', os: 'Linux', ports: [22, 443], services: ['ssh'] },
    { ip: '10.0.0.10', hostname: 'new-host', ports: [], services: [] },
  ] };
  const unauthorized = await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`, headers: { authorization: 'Bearer wrong' }, payload: observation });
  assert.equal(unauthorized.statusCode, 401);
  const accepted = await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`, headers: { authorization: `Bearer ${token}` }, payload: observation });
  assert.equal(accepted.statusCode, 200);
  assert.equal(accepted.json().count, 2);
  const merged = (await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json();
  assert.equal(merged.name, 'Annotated server');
  assert.equal(merged.rackId, rack.id);
  assert.equal(merged.rackUnit, 10);
  assert.equal(merged.notes, 'Keep this note');
  assert.equal(merged.model, 'Custom model');
  assert.equal(merged.ip, '10.0.0.8');
  assert.equal(merged.observedIp, '10.0.0.9');
  assert.equal(merged.observedHostname, 'server-new');
  assert.equal(merged.observedOs, 'Linux');
  assert.equal(merged.observedByAgent, true);
  assert.deepEqual(merged.ports, [22, 443]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices' })).json().total, 2);
  assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`, headers: { authorization: `Bearer ${token}` }, payload: observation })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices' })).json().total, 2);
  const discovered = (await app.inject({ method: 'GET', url: '/api/devices?source=agent' })).json().items[0];
  const renamed = await app.inject({ method: 'PATCH', url: `/api/devices/${discovered.id}`, payload: { name: 'Documented host' } });
  assert.equal(renamed.json().source, 'manual');
  assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`, headers: { authorization: `Bearer ${token}` }, payload: observation })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/devices/${discovered.id}` })).json().name, 'Documented host');
  assert.equal((await app.inject({ method: 'GET', url: '/api/agents' })).json().items[0].status, 'online');
  db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', device.id);
  assert.equal((await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json().status, 'offline');
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices?status=offline' })).json().total, 1);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/agents/${agentId}` })).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json().observedByAgent, true);
});

test('admin token protects inventory while health and agent enrollment stay separately authenticated', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, bootstrapKey: 'test-bootstrap', adminToken: 'test-admin', serveWeb: false });
  open.push({ app, db });
  assert.equal((await app.inject({ method: 'GET', url: '/api/health' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/check' })).statusCode, 401);
  const auth = { authorization: 'Bearer test-admin' };
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/check', headers: auth })).json().required, true);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary', headers: auth })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/racks', payload: { name: 'Blocked' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/agents/register', headers: { 'x-bootstrap-key': 'test-bootstrap' }, payload: { name: 'probe', platform: 'linux', hostname: 'probe-1' } })).statusCode, 201);
});

test('demo data stays labeled and can be cleared without deleting manual records', async () => {
  const { app, db } = await fixture();
  await app.inject({ method: 'POST', url: '/api/racks', payload: { name: 'Real rack' } });
  seedDemo(db);
  seedDemo(db);
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices?source=demo' })).json().total, 9);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).json().demoRecords, 9);
  clearDemo(db);
  assert.equal((await app.inject({ method: 'GET', url: '/api/racks' })).json().total, 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices' })).json().total, 0);
});

test('the API serves the buildless web app without masking unknown API routes', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, serveWeb: true });
  open.push({ app, db });
  const page = await app.inject({ method: 'GET', url: '/' });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'] ?? '', /text\/html/);
  const script = await app.inject({ method: 'GET', url: '/app.js' });
  assert.equal(script.statusCode, 200);
  assert.match(script.headers['content-type'] ?? '', /javascript/);
  const stylesheet = await app.inject({ method: 'GET', url: '/core.css' });
  assert.equal(stylesheet.statusCode, 200);
  assert.match(stylesheet.headers['content-type'] ?? '', /text\/css/);
  assert.equal((await app.inject({ method: 'GET', url: '/api/does-not-exist' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/package.json' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/.env' })).statusCode, 404);
});

test('non-loopback startup requires an admin token', () => {
  const result = spawnSync(process.execPath, ['dist/main.js'], {
    cwd: process.cwd(), encoding: 'utf8',
    env: { ...process.env, HOST: '0.0.0.0', PATCHNEST_ADMIN_TOKEN: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PATCHNEST_ADMIN_TOKEN is required/);
});
