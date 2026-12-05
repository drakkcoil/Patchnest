import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { openDatabase, type PatchnestDatabase } from '../dist/db.js';
import { clearDemo, seedDemo } from '../dist/demo.js';
import { buildServer } from '../dist/server.js';
import { parseOfficialAgentReleases } from '../dist/releases.js';
import { recordAgentEvents } from '../dist/agent-events.js';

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

test('generic rack items are flagged, kept out of device counts, and backfilled on upgrade', async () => {
  const { app } = await fixture();
  const rackId = (await app.inject({ method: 'POST', url: '/api/racks', payload: { name: 'Rack B', heightU: 42 } })).json().id;
  const generic = await app.inject({ method: 'POST', url: '/api/devices', payload: {
    name: 'Rack server', type: 'server', rackId, rackUnit: 10, rackHeightU: 2, rackItem: true } });
  assert.equal(generic.statusCode, 201, generic.body);
  assert.equal(generic.json().rackItem, true);
  const real = (await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'web-01', ip: '10.0.0.10' } })).json();
  assert.equal(real.rackItem, false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'Bad', rackItem: 'yes' } })).statusCode, 400);

  const summary = (await app.inject({ method: 'GET', url: '/api/summary' })).json();
  assert.equal(summary.devices.total, 1);
  assert.equal(summary.racks.occupiedUnits, 2);
  const sites = (await app.inject({ method: 'GET', url: '/api/sites' })).json();
  assert.equal(sites.items.find((site: { id: string }) => site.id === real.siteId).deviceCount, 1);

  const promoted = await app.inject({ method: 'PATCH', url: `/api/devices/${generic.json().id}`, payload: { rackItem: false } });
  assert.equal(promoted.json().rackItem, false);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).json().devices.total, 2);

  const dir = mkdtempSync(join(tmpdir(), 'patchnest-rack-item-'));
  try {
    const path = join(dir, 'legacy.sqlite');
    const legacy = openDatabase(path);
    const insert = legacy.prepare(`INSERT INTO devices (id,tenant_id,site_id,name,type,ip,source,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'manual','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);
    const site = legacy.prepare('SELECT tenant_id, id FROM sites LIMIT 1').get() as { tenant_id: string; id: string };
    insert.run('blank', site.tenant_id, site.id, 'Blanking panel', 'blanking panel', '');
    insert.run('ups', site.tenant_id, site.id, 'Rackmount UPS', 'UPS', '');
    insert.run('real-ups', site.tenant_id, site.id, 'APC Smart-UPS', 'UPS', '10.0.0.5');
    insert.run('panel-with-ip', site.tenant_id, site.id, 'Managed panel', 'patch panel', '10.0.0.6');
    legacy.exec('ALTER TABLE devices DROP COLUMN rack_item');
    legacy.close();
    const upgraded = openDatabase(path);
    const flags = Object.fromEntries((upgraded.prepare('SELECT id, rack_item FROM devices').all() as Array<{ id: string; rack_item: number }>)
      .map((row) => [row.id, row.rack_item]));
    upgraded.close();
    assert.deepEqual(flags, { blank: 1, ups: 1, 'real-ups': 0, 'panel-with-ip': 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('topology layout saves device positions per site view and follows device deletion', async () => {
  const { app } = await fixture();
  const router = (await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'Router', type: 'router' } })).json();
  const host = (await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'Host' } })).json();
  const layout = (siteId?: string) => app.inject({ method: 'GET', url: `/api/topology/layout${siteId ? `?siteId=${siteId}` : ''}` });

  const initial = await layout();
  assert.equal(initial.statusCode, 200, initial.body);
  assert.deepEqual(initial.json(), { scope: 'all', positions: [], updatedAt: null });

  const saved = await app.inject({ method: 'PUT', url: '/api/topology/layout', payload: { positions: [
    { deviceId: router.id, x: 48, y: 96 }, { deviceId: host.id, x: 400, y: 96 }, { deviceId: 'not-a-device', x: 0, y: 0 },
  ] } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().scope, 'all');
  assert.deepEqual(saved.json().positions.map((item: { deviceId: string }) => item.deviceId).sort(), [router.id, host.id].sort());
  assert.equal(typeof saved.json().updatedAt, 'string');

  const moved = await app.inject({ method: 'PUT', url: '/api/topology/layout', payload: { siteId: null,
    positions: [{ deviceId: host.id, x: 640, y: 200 }] } });
  assert.equal(moved.statusCode, 200, moved.body);
  const positions = Object.fromEntries(moved.json().positions.map((item: { deviceId: string; x: number; y: number }) =>
    [item.deviceId, { x: item.x, y: item.y }]));
  assert.deepEqual(positions, { [router.id]: { x: 48, y: 96 }, [host.id]: { x: 640, y: 200 } });

  const siteView = await layout(router.siteId);
  assert.equal(siteView.json().scope, router.siteId);
  assert.deepEqual(siteView.json().positions, []);
  const siteSave = await app.inject({ method: 'PUT', url: '/api/topology/layout', payload: { siteId: router.siteId,
    positions: [{ deviceId: router.id, x: 800, y: 24 }] } });
  assert.equal(siteSave.statusCode, 200, siteSave.body);
  assert.deepEqual(siteSave.json().positions, [{ deviceId: router.id, x: 800, y: 24 }]);
  assert.equal((await layout()).json().positions.find((item: { deviceId: string }) => item.deviceId === router.id).x, 48);

  for (const payload of [
    { positions: [{ deviceId: host.id, x: -1, y: 0 }] },
    { positions: [{ deviceId: host.id, x: 1.5, y: 0 }] },
    { positions: [{ deviceId: '', x: 0, y: 0 }] },
    { positions: 'nope' },
    { positions: [], extra: true },
  ]) {
    const rejected = await app.inject({ method: 'PUT', url: '/api/topology/layout', payload });
    assert.equal(rejected.statusCode, 400, JSON.stringify(payload));
  }
  assert.equal((await layout('missing-site')).statusCode, 404);

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/devices/${host.id}` })).statusCode, 204);
  assert.deepEqual((await layout()).json().positions.map((item: { deviceId: string }) => item.deviceId), [router.id]);

  const reset = await app.inject({ method: 'DELETE', url: '/api/topology/layout' });
  assert.equal(reset.statusCode, 204);
  assert.deepEqual((await layout()).json().positions, []);
  assert.equal((await layout(router.siteId)).json().positions.length, 1);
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

test('agent activity records configuration, scans and safe diagnostics with bounded authenticated access', async () => {
  const { app, db } = await fixture();
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'closet-probe', platform: 'windows', hostname: 'probe-1' } })).json();
  const path = `/api/agents/${registration.agentId}/events`;
  const auth = { authorization: `Bearer ${registration.token}` };
  assert.equal((await app.inject({ method: 'POST', url: path,
    headers: { authorization: 'Bearer wrong' },
    payload: { events: [{ at: new Date().toISOString(), level: 'info', code: 'scan_started', message: 'Scan started.' }] } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${registration.agentId}/config`, headers: auth })).statusCode, 200);
  const deliveredCount = (db.prepare('SELECT COUNT(*) AS n FROM agent_events WHERE agent_id = ?')
    .get(registration.agentId) as { n: number }).n;
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await app.inject({ method: 'GET',
      url: `/api/agents/${registration.agentId}/config?poll=1`, headers: auth })).statusCode, 200);
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM agent_events WHERE agent_id = ?')
    .get(registration.agentId) as { n: number }).n, deliveredCount);
  const at = new Date().toISOString();
  const sent = await app.inject({ method: 'POST', url: path, headers: auth, payload: { events: [
    { at, level: 'info', code: 'scan_started', message: 'Scan started.' },
    { at, level: 'error', code: 'switch_poll', targetIp: '10.1.2.3',
      message: 'SNMP failed: community=topsecret' },
  ] } });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.equal(sent.json().count, 2);
  assert.equal((await app.inject({ method: 'POST', url: path, headers: auth,
    payload: { events: [{ at, level: 'info', code: 'arbitrary', message: 'Unapproved event' }] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: path, headers: auth,
    payload: { events: [{ at, level: 'info', code: 'constructor', message: 'Unapproved event' }] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${registration.agentId}/observations`,
    headers: auth, payload: { observedAt: at, hosts: [], switches: [] } })).statusCode, 200);
  const listed = (await app.inject({ method: 'GET', url: path })).json();
  assert.equal(listed.total, 5);
  assert.equal(listed.items[0].code, 'observation_received');
  assert.equal(listed.items[0].level, 'info');
  assert.equal(listed.items[1].code, 'switch_poll');
  assert.equal(listed.items[1].category, 'switch');
  assert.equal(listed.items[1].targetIp, '10.1.2.3');
  assert.equal(listed.items[1].message, 'Diagnostic details omitted to protect credentials.');
  assert.equal(listed.items[3].code, 'config_delivered');
  assert.match(listed.items[3].message, /SNMP disabled, 0 switch targets/);
  assert.equal((await app.inject({ method: 'GET', url: `${path}?limit=2&offset=1` })).json().items.length, 2);
  assert.equal((await app.inject({ method: 'GET', url: `${path}?limit=201` })).statusCode, 400);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM agent_events WHERE agent_id = ?').get(registration.agentId) as { n: number }).n, 5);
  const autoEvent = await app.inject({ method: 'POST', url: path, headers: auth,
    payload: { events: [{ at, level: 'warning', code: 'auto_snmp',
      message: 'Automatic SNMP: 4 of 9 eligible addresses tried, 0 usable responses.' }] } });
  assert.equal(autoEvent.statusCode, 200, autoEvent.body);
  const autoActivity = (await app.inject({ method: 'GET', url: path })).json();
  assert.equal(autoActivity.items[0].code, 'auto_snmp');
  assert.equal(autoActivity.items[0].category, 'discovery');
  db.prepare('INSERT INTO agent_configs (agent_id,revision,ciphertext,updated_at) VALUES (?,?,?,?)')
    .run(registration.agentId, 1, 'unreadable', at);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${registration.agentId}/config?poll=1`, headers: auth })).statusCode, 503);
  const afterFailure = (await app.inject({ method: 'GET', url: path })).json();
  assert.equal(afterFailure.items[0].code, 'config_fetch_failed');
  assert.doesNotMatch(afterFailure.items[0].message, /unreadable/);
  recordAgentEvents(db, registration.agentId, Array.from({ length: 1005 }, (_, index) => ({
    level: 'info', category: 'discovery', code: 'test-retention', message: `Retained event ${index}`,
  })));
  assert.equal((await app.inject({ method: 'GET', url: path })).json().total, 1000);
  db.prepare(`UPDATE agent_events SET received_at = '2020-01-01T00:00:00.000Z' WHERE id =
    (SELECT id FROM agent_events WHERE agent_id = ? LIMIT 1)`).run(registration.agentId);
  assert.equal((await app.inject({ method: 'GET', url: path })).json().total, 999);
});

test('rotating scan freshness follows the agent cycle and treats stopped or oversized scans as unknown', async () => {
  const { app, db } = await fixture();
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'wide-scope', platform: 'linux', hostname: 'wide-scope' } })).json();
  const auth = { authorization: `Bearer ${registration.token}` };
  const statusPath = `/api/agents/${registration.agentId}/status`;
  const status = { version: '0.6.0', os: 'linux', arch: 'amd64', hostname: 'wide-scope',
    installType: 'systemd', networks: ['10.20.0.0/16'], scanInterval: '15m0s',
    totalAuthorizedHosts: 65_534, maxHosts: 1024, updateEnabled: false, updateState: 'idle' };
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: auth,
    payload: { ...status, maxHosts: undefined } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: auth, payload: status })).statusCode, 200);
  const details = (await app.inject({ method: 'GET', url: `/api/agents/${registration.agentId}` })).json();
  assert.equal(details.totalAuthorizedHosts, 65_534);
  assert.equal(details.maxHosts, 1024);
  assert.ok(details.deviceFreshnessMs > 20 * 60 * 60 * 1000);
  assert.equal(details.deviceFreshnessCapped, false);

  const observation = await app.inject({ method: 'POST', url: `/api/agents/${registration.agentId}/observations`,
    headers: auth, payload: { observedAt: new Date().toISOString(), hosts: [{ ip: '10.20.1.5' }] } });
  assert.equal(observation.statusCode, 200);
  const device = (await app.inject({ method: 'GET', url: '/api/devices?source=agent' })).json().items[0];
  const backdate = (hours: number) => db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?')
    .run(new Date(Date.now() - hours * 60 * 60 * 1000).toISOString(), device.id);

  backdate(1);
  assert.equal((await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json().status, 'online');
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices?status=online' })).json().total, 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).json().devices.online, 1);

  backdate(25);
  assert.equal((await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json().status, 'offline');
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices?status=offline' })).json().total, 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).json().devices.offline, 1);

  backdate(1);
  db.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 31 * 60 * 1000).toISOString(), registration.agentId);
  const stopped = (await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json();
  assert.equal(stopped.status, 'unknown');
  assert.ok(stopped.lastSeenAt);
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices?status=unknown' })).json().total, 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).json().devices.unknown, 1);

  const hugeScope = { ...status, networks: ['10.0.0.0/8'], totalAuthorizedHosts: 16_777_214 };
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: auth, payload: hugeScope })).statusCode, 200);
  const capped = (await app.inject({ method: 'GET', url: `/api/agents/${registration.agentId}` })).json();
  assert.equal(capped.deviceFreshnessMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(capped.deviceFreshnessCapped, true);
  backdate(8 * 24);
  assert.equal((await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json().status, 'unknown');
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices?status=offline' })).json().total, 0);

  const { totalAuthorizedHosts: _total, maxHosts: _budget, ...legacyStatus } = status;
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: auth, payload: legacyStatus })).statusCode, 200);
  backdate(1);
  assert.equal((await app.inject({ method: 'GET', url: `/api/devices/${device.id}` })).json().status, 'offline');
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

test('agent status and web-managed updates use only complete official releases', async () => {
  const completeAssets = ['patchnest-agent-linux-amd64', 'patchnest-agent-linux-arm64',
    'patchnest-agent-windows-amd64.exe', 'patchnest-agent-windows-arm64.exe',
    'Patchnest-Agent-Setup-amd64.exe', 'Patchnest-Agent-Setup-arm64.exe',
    'install-linux.sh', 'SHA256SUMS'];
  const release = (tag: string, assets = completeAssets, prerelease = false) => ({
    tag_name: tag, draft: false, prerelease, published_at: '2026-11-28T10:00:00Z',
    assets: assets.map((name) => ({ name, state: 'uploaded' })),
  });
  const listed = parseOfficialAgentReleases([
    release('v0.3.0', completeAssets.slice(0, -1)),
    release('v0.3.1', completeAssets, true),
    release('v0.4.1', completeAssets.filter((asset) => asset !== 'install-linux.sh')),
    release('v0.4.0'), release('v0.2.9'), release('v0.4.0-rc.1'),
  ]);
  assert.deepEqual(listed.map((item) => item.version), ['0.4.0', '0.2.9']);
  assert.equal(listed[0].assets['install-linux.sh'],
    'https://github.com/drakkcoil/Patchnest/releases/download/v0.4.0/install-linux.sh');
  assert.equal(listed[0].assets['SHA256SUMS'],
    'https://github.com/drakkcoil/Patchnest/releases/download/v0.4.0/SHA256SUMS');
  assert.equal(parseOfficialAgentReleases([release('v0.4.2', [...completeAssets, 'LICENSE'])])[0].assets.LICENSE,
    'https://github.com/drakkcoil/Patchnest/releases/download/v0.4.2/LICENSE');

  const db = openDatabase(':memory:');
  let lookups = 0;
  const app = await buildServer({ db, bootstrapKey: 'test-bootstrap', adminToken: 'test-admin', serveWeb: false,
    releaseProvider: async () => { lookups++; return listed; } });
  open.push({ app, db });
  const first = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'rack agent', platform: 'linux', hostname: 'rack-agent', version: '0.2.0' } })).json();
  const second = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'other agent', platform: 'windows', hostname: 'other-agent', version: '0.2.0' } })).json();
  const admin = { authorization: 'Bearer test-admin' };
  const agent = { authorization: `Bearer ${first.token}` };
  const updatePath = `/api/agents/${first.agentId}/update`;
  const statusPath = `/api/agents/${first.agentId}/status`;
  assert.equal((await app.inject({ method: 'GET', url: '/api/agent-releases' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/agent-releases', headers: admin })).json().total, 2);
  assert.equal((await app.inject({ method: 'GET', url: updatePath })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: updatePath, headers: admin })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: updatePath,
    headers: { authorization: `Bearer ${second.token}` } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: updatePath, headers: agent })).json().desiredVersion, null);
  assert.equal((await app.inject({ method: 'PATCH', url: updatePath, headers: agent,
    payload: { autoUpdate: false, desiredVersion: '0.4.0' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PATCH', url: updatePath, headers: admin,
    payload: { autoUpdate: false, desiredVersion: 'https://evil.example/agent' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: updatePath, headers: admin,
    payload: { autoUpdate: false, desiredVersion: '0.3.0' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: updatePath, headers: admin,
    payload: { autoUpdate: false, desiredVersion: '0.2.9' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: updatePath, headers: agent })).json().desiredVersion, '0.2.9');
  const status = { version: '0.2.0', os: 'linux', arch: 'amd64', hostname: 'rack-agent',
    installType: 'systemd', networks: ['192.168.1.0/24'], scanInterval: '15m0s', updateCheckInterval: '2m0s',
    updateEnabled: true, updateState: 'downloading' };
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: admin, payload: status })).statusCode, 401);
  // Confirming the current release, or a manual reinstall, is not an installed update.
  for (const reported of ['0.2.0', '0.2.5']) {
    assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: agent,
      payload: { ...status, version: reported, updateState: 'succeeded' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${first.agentId}`, headers: admin })).json().lastUpdateAt, null);
  }
  const updateEvents = async () => (await app.inject({ method: 'GET', url: `/api/agents/${first.agentId}/events`, headers: admin }))
    .json().items.filter((event: { code: string }) => event.code === 'update_succeeded').length;
  assert.equal(await updateEvents(), 0);
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: agent, payload: status })).statusCode, 200);
  const details = (await app.inject({ method: 'GET', url: `/api/agents/${first.agentId}`, headers: admin })).json();
  assert.equal(details.arch, 'amd64');
  assert.equal(details.installType, 'systemd');
  assert.equal(details.updateCheckInterval, '2m0s');
  assert.deepEqual(details.networks, ['192.168.1.0/24']);
  assert.equal(details.updateState, 'downloading');
  assert.equal(details.updateEnabled, true);
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: agent,
    payload: { ...status, version: '0.2.9', updateState: 'succeeded' } })).statusCode, 200);
  assert.ok((await app.inject({ method: 'GET', url: `/api/agents/${first.agentId}`, headers: admin })).json().lastUpdateAt);
  assert.equal(await updateEvents(), 1);
  assert.equal((await app.inject({ method: 'PATCH', url: updatePath, headers: admin,
    payload: { autoUpdate: true, desiredVersion: null } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: updatePath, headers: agent })).json().desiredVersion, '0.4.0');
  assert.equal(lookups, 1, 'release catalog should be cached across update checks');
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: agent,
    payload: { ...status, os: 'windows', installType: 'windows-task', updateState: 'idle' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: statusPath, headers: agent,
    payload: { ...status, os: 'windows', installType: 'windows-service', updateState: 'idle' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${first.agentId}`, headers: admin })).json().installType,
    'windows-service');
});

test('SNMP settings are encrypted, redacted for administrators, and delivered only to the matching agent', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, bootstrapKey: 'test-bootstrap', adminToken: 'test-admin',
    credentialKey: 'test-credential-key-with-32-characters', serveWeb: false });
  open.push({ app, db });
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' }, payload: { name: 'probe', platform: 'linux', hostname: 'probe-1' } })).json();
  const agentId = registration.agentId as string;
  const agentAuth = { authorization: `Bearer ${registration.token}` };
  const adminAuth = { authorization: 'Bearer test-admin' };
  const url = `/api/agents/${agentId}/config`;
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
  assert.deepEqual((await app.inject({ method: 'GET', url, headers: adminAuth })).json(),
    { revision: 0, discovery: null,
      snmp: { enabled: false, autoDiscover: false, discoveryProfiles: [], targets: [] } });
  assert.equal((await app.inject({ method: 'PATCH', url, headers: agentAuth,
    payload: { snmp: { enabled: true, targets: [] } } })).statusCode, 401);
  const target = { host: '10.0.0.2', port: 161, version: '3', username: 'readonly',
    securityLevel: 'authPriv', authProtocol: 'SHA256', authPassword: ' auth-passphrase ',
    privProtocol: 'AES', privPassword: 'privacy-passphrase', timeoutMs: 1200, retries: 1,
    collect: { system: true, interfaces: true, lldp: true, cdp: true, fdb: false } };
  assert.equal((await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 0, snmp: { enabled: true, targets: [{ ...target,
      collect: { system: false, interfaces: false, lldp: false, cdp: false, fdb: false } }] } } })).statusCode, 400);
  const saved = await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 0, snmp: { enabled: true, targets: [target] } } });
  assert.equal(saved.statusCode, 200, saved.body);
  const redacted = saved.json();
  assert.equal(redacted.revision, 1);
  assert.equal(redacted.snmp.targets[0].hasAuthPassword, true);
  assert.equal(redacted.snmp.targets[0].hasPrivPassword, true);
  assert.equal(redacted.snmp.targets[0].authPassword, undefined);
  assert.equal(redacted.snmp.targets[0].privPassword, undefined);
  assert.equal(saved.body.includes('auth-passphrase'), false);
  const ciphertext = (db.prepare('SELECT ciphertext FROM agent_configs WHERE agent_id = ?').get(agentId) as { ciphertext: string }).ciphertext;
  assert.equal(ciphertext.includes('auth-passphrase'), false);
  assert.equal(ciphertext.includes('privacy-passphrase'), false);
  assert.equal((await app.inject({ method: 'GET', url, headers: agentAuth })).json().snmp.targets[0].authPassword, ' auth-passphrase ');
  const observation = await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`, headers: agentAuth,
    payload: { observedAt: new Date().toISOString(), hosts: [], switches: [{ ip: '10.0.0.2',
      error: 'poll failed:  auth-passphrase  / privacy-passphrase', warnings: ['community=privacy-passphrase'] }] } });
  assert.equal(observation.statusCode, 200, observation.body);
  const topology = (await app.inject({ method: 'GET', url: `/api/agents/${agentId}/topology`, headers: adminAuth })).json();
  assert.equal(topology.total, 1);
  assert.equal(JSON.stringify(topology).includes('auth-passphrase'), false);
  assert.equal(JSON.stringify(topology).includes('privacy-passphrase'), false);
  const another = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' }, payload: { name: 'other', platform: 'windows', hostname: 'other' } })).json();
  assert.equal((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${another.token}` } })).statusCode, 401);
  const update = await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 1, snmp: { enabled: true, targets: [{ ...target, id: redacted.snmp.targets[0].id,
      authPassword: '', privPassword: '', collect: { ...target.collect, fdb: true } }] } } });
  assert.equal(update.statusCode, 200, update.body);
  assert.equal((await app.inject({ method: 'GET', url, headers: agentAuth })).json().snmp.targets[0].privPassword, 'privacy-passphrase');
  assert.equal((await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 1, snmp: { enabled: false, targets: [] } } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 2, snmp: { enabled: false, targets: [] } } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${agentId}/topology`, headers: adminAuth })).json().total, 0);
});

test('automatic SNMP profiles are secret, accept generic hosts, and preserve topology across credential edits', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, bootstrapKey: 'test-bootstrap', adminToken: 'test-admin',
    credentialKey: 'test-credential-key-with-32-characters', serveWeb: false });
  open.push({ app, db });
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'probe', platform: 'linux', hostname: 'probe-1' } })).json();
  const agentId = registration.agentId as string;
  const agentAuth = { authorization: `Bearer ${registration.token}` };
  const adminAuth = { authorization: 'Bearer test-admin' };
  const url = `/api/agents/${agentId}/config`;
  const profile = { name: 'Site SNMPv3', port: 161, version: '3', username: 'observer',
    securityLevel: 'authPriv', authProtocol: 'SHA', authPassword: 'discovery-auth-secret',
    privProtocol: 'AES', privPassword: 'discovery-privacy-secret', timeoutMs: 1200, retries: 1,
    collect: { system: true, interfaces: true, lldp: true, cdp: true, fdb: true } };
  assert.equal((await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 0, snmp: { enabled: true, autoDiscover: true, discoveryProfiles: [], targets: [] } } })).statusCode, 400);
  const saved = await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 0, snmp: { enabled: true, autoDiscover: true,
      discoveryProfiles: [profile], targets: [] } } });
  assert.equal(saved.statusCode, 200, saved.body);
  const redacted = saved.json();
  const profileId = redacted.snmp.discoveryProfiles[0].id;
  assert.equal(redacted.snmp.autoDiscover, true);
  assert.equal(redacted.snmp.discoveryProfiles[0].hasAuthPassword, true);
  assert.equal(redacted.snmp.discoveryProfiles[0].hasPrivPassword, true);
  assert.equal(JSON.stringify(redacted).includes('discovery-auth-secret'), false);
  const ciphertext = (db.prepare('SELECT ciphertext FROM agent_configs WHERE agent_id = ?')
    .get(agentId) as { ciphertext: string }).ciphertext;
  assert.equal(ciphertext.includes('discovery-privacy-secret'), false);
  assert.equal((await app.inject({ method: 'GET', url, headers: agentAuth })).json()
    .snmp.discoveryProfiles[0].authPassword, 'discovery-auth-secret');

  const observedAt = new Date().toISOString();
  const observation = await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`,
    headers: agentAuth, payload: { observedAt, hosts: [], switches: [
      { ip: '10.0.0.8', discoveryMode: 'auto', deviceType: 'other',
        systemName: 'print-room', vendor: 'PrinterCo', model: 'P200',
        warnings: ['authPassword=discovery-auth-secret'],
        neighbors: [{ protocol: 'lldp', localPort: 'eth0', remoteSystemName: 'core-switch', remotePortId: 'Gi1/0/2' }] },
      { ip: '10.0.0.2', discoveryMode: 'auto', deviceType: 'switch', systemName: 'core-switch',
        fdb: [{ mac: '00:11:22:33:44:55', bridgePort: 2, ifIndex: 2 }] },
    ] } });
  assert.equal(observation.statusCode, 200, observation.body);
  const devices = (await app.inject({ method: 'GET', url: '/api/devices', headers: adminAuth })).json().items;
  assert.equal(devices.find((item: { ip: string }) => item.ip === '10.0.0.8').type, 'other');
  assert.equal(devices.find((item: { ip: string }) => item.ip === '10.0.0.2').type, 'switch');
  const topology = (await app.inject({ method: 'GET', url: `/api/agents/${agentId}/topology`,
    headers: adminAuth })).json();
  assert.equal(topology.total, 2);
  assert.equal(topology.switches.find((item: { ip: string }) => item.ip === '10.0.0.8').deviceType, 'other');
  assert.equal(JSON.stringify(topology).includes('discovery-auth-secret'), false);
  const cableEvidence = (await app.inject({ method: 'GET', url: '/api/topology/observed',
    headers: adminAuth })).json();
  assert.equal(cableEvidence.links.some((link: { sourceIp: string; localPort: string; remoteName: string }) =>
    link.sourceIp === '10.0.0.8' && link.localPort === 'eth0' && link.remoteName === 'core-switch'), true);

  const updated = await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 1, snmp: { enabled: true, autoDiscover: true, targets: [],
      discoveryProfiles: [{ ...profile, id: profileId, authPassword: '', privPassword: '', timeoutMs: 1600 }] } } });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal((await app.inject({ method: 'GET', url, headers: agentAuth })).json()
    .snmp.discoveryProfiles[0].privPassword, 'discovery-privacy-secret');
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${agentId}/topology`,
    headers: adminAuth })).json().total, 2);
  assert.equal((await app.inject({ method: 'PATCH', url, headers: adminAuth,
    payload: { revision: 2, snmp: { enabled: false, autoDiscover: false,
      discoveryProfiles: [], targets: [] } } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${agentId}/topology`,
    headers: adminAuth })).json().total, 0);
});

test('administrators can replace multi-segment scan scope without reinstalling an agent', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, bootstrapKey: 'test-bootstrap', adminToken: 'test-admin',
    credentialKey: 'test-credential-key-with-32-characters', serveWeb: false });
  open.push({ app, db });
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'vlan-probe', platform: 'windows', hostname: 'vlan-probe' } })).json();
  const id = registration.agentId as string;
  const admin = { authorization: 'Bearer test-admin' };
  const agent = { authorization: `Bearer ${registration.token}` };
  const path = `/api/agents/${id}/config`;
  const settings = { networks: ['10.12.10.0/24', '10.12.20.10-10.12.20.30', '192.168.50.5'] };
  const rejected = [
    ['8.8.8.8'], ['10.0.0.1-192.168.1.1'], ['10.12.1.0/33'],
    ['10.12.20.30-10.12.20.10'], [],
  ];
  for (const networks of rejected) {
    assert.equal((await app.inject({ method: 'PATCH', url: path, headers: admin,
      payload: { revision: 0, discovery: { networks } } })).statusCode, 400);
  }
  assert.equal((await app.inject({ method: 'PATCH', url: path, headers: agent,
    payload: { revision: 0, discovery: settings } })).statusCode, 401);
  const saved = await app.inject({ method: 'PATCH', url: path, headers: admin,
    payload: { revision: 0, discovery: settings } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().discovery, settings);
  assert.deepEqual((await app.inject({ method: 'GET', url: path, headers: agent })).json().discovery, settings);
  const before = (await app.inject({ method: 'GET', url: `/api/agents/${id}`, headers: admin })).json();
  assert.equal(before.configRevision, 1);
  assert.equal(before.appliedConfigRevision, null);

  const status = { version: '0.6.0', os: 'windows', arch: 'amd64', hostname: 'vlan-probe',
    installType: 'windows-service', networks: settings.networks, scanInterval: '15m0s',
    totalAuthorizedHosts: 276, maxHosts: 1024, updateEnabled: true, updateState: 'idle',
    appliedConfigRevision: 1 };
  assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${id}/status`, headers: agent,
    payload: status })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${id}`, headers: admin })).json()
    .appliedConfigRevision, 1);

  const expanded = { ...settings, networks: [...settings.networks, '172.20.8.0/24'], maxHosts: 2048 };
  assert.equal((await app.inject({ method: 'PATCH', url: path, headers: admin,
    payload: { revision: 0, discovery: expanded } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'PATCH', url: path, headers: admin,
    payload: { revision: 1, discovery: { ...expanded, ports: [22, 22] } } })).statusCode, 400);
  const updated = await app.inject({ method: 'PATCH', url: path, headers: admin,
    payload: { revision: 1, discovery: expanded } });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${id}`, headers: admin })).json()
    .configRevision, 2);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${id}`, headers: admin })).json()
    .appliedConfigRevision, 1);
  const preserved = await app.inject({ method: 'PATCH', url: path, headers: admin,
    payload: { revision: 2, snmp: { enabled: false, targets: [] } } });
  assert.equal(preserved.statusCode, 200, preserved.body);
  assert.deepEqual(preserved.json().discovery, expanded);
  const restored = await app.inject({ method: 'PATCH', url: path, headers: admin,
    payload: { revision: 3, discovery: null } });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().discovery, null);
});

test('switch interfaces, LLDP/CDP neighbors, FDB entries, and polling diagnostics survive ingestion', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, bootstrapKey: 'test-bootstrap', adminToken: 'test-admin', serveWeb: false });
  open.push({ app, db });
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' }, payload: { name: 'probe', platform: 'linux', hostname: 'probe-1' } })).json();
  const agentId = registration.agentId as string;
  const observedAt = new Date().toISOString();
  const payload = { observedAt, hosts: [], switches: [{ ip: '10.0.0.2', systemName: 'core-switch', systemDescription: 'Switch OS',
    vendor: 'Example Networks', model: 'EX-48', serial: 'ABC123', sysObjectId: '1.3.6.1.4.1.999',
    systemLocation: 'Rack 2', systemContact: 'ops@example.test', hardwareRevision: '1.0',
    firmwareRevision: '2.0', softwareRevision: '3.0',
    interfaces: [{ ifIndex: 7, name: 'Gi1/0/7', alias: 'Uplink', adminStatus: 'up', operStatus: 'up',
      speedBps: 1000000000, type: 6, mtu: 1500 }],
    neighbors: [{ protocol: 'lldp', localIfIndex: 7, localPort: 'Gi1/0/7', remoteSystemName: 'edge-switch',
      remotePortId: 'Eth1', remotePortDescription: 'Uplink', remoteSystemDescription: 'Edge OS' },
      { protocol: 'cdp', localIfIndex: 7, remoteChassisId: 'edge-id' }],
    fdb: [{ mac: '00:11:22:33:44:55', bridgePort: 7, ifIndex: 7, vlan: 20 }],
    warnings: ['CDP table unavailable'] }, { ip: '10.0.0.3', error: 'SNMP timeout' }] };
  assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`,
    headers: { authorization: `Bearer ${registration.token}` }, payload })).json().switchCount, 2);
  assert.equal((await app.inject({ method: 'GET', url: `/api/agents/${agentId}/topology` })).statusCode, 401);
  const topology = (await app.inject({ method: 'GET', url: `/api/agents/${agentId}/topology`,
    headers: { authorization: 'Bearer test-admin' } })).json();
  assert.equal(topology.total, 2);
  assert.equal(topology.switches[0].interfaces[0].name, 'Gi1/0/7');
  assert.equal(topology.switches[0].interfaces[0].type, 6);
  assert.equal(topology.switches[0].interfaces[0].mtu, 1500);
  assert.equal(topology.switches[0].neighbors.length, 2);
  assert.equal(topology.switches[0].neighbors[0].remotePortDescription, 'Uplink');
  assert.equal(topology.switches[0].neighbors[0].remoteSystemDescription, 'Edge OS');
  assert.equal(topology.switches[0].vendor, 'Example Networks');
  assert.equal(topology.switches[0].model, 'EX-48');
  assert.equal(topology.switches[0].serial, 'ABC123');
  assert.equal(topology.switches[0].sysObjectId, '1.3.6.1.4.1.999');
  assert.equal(topology.switches[0].systemLocation, 'Rack 2');
  assert.equal(topology.switches[0].systemContact, 'ops@example.test');
  assert.equal(topology.switches[0].hardwareRevision, '1.0');
  assert.equal(topology.switches[0].firmwareRevision, '2.0');
  assert.equal(topology.switches[0].softwareRevision, '3.0');
  assert.equal(topology.switches[0].fdb[0].vlan, 20);
  assert.deepEqual(topology.switches[0].warnings, ['CDP table unavailable']);
  assert.equal(topology.switches[1].error, 'SNMP timeout');
  const device = (await app.inject({ method: 'GET', url: '/api/devices?source=agent',
    headers: { authorization: 'Bearer test-admin' } })).json().items[0];
  assert.equal(device.vendor, 'Example Networks');
  assert.equal(device.model, 'EX-48');
  assert.equal(device.serial, 'ABC123');
  const runs = (await app.inject({ method: 'GET', url: `/api/agents/${agentId}/runs`,
    headers: { authorization: 'Bearer test-admin' } })).json();
  assert.equal(runs.items[0].switchCount, 2);
  assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`,
    headers: { authorization: `Bearer ${registration.token}` }, payload: { observedAt, hosts: [], switches: [{ ip: 'not-an-ip' }] } })).statusCode, 400);
  const manual = await app.inject({ method: 'POST', url: '/api/devices',
    headers: { authorization: 'Bearer test-admin' },
    payload: { name: 'Documented switch', type: 'switch', ip: '10.0.0.4',
      vendor: 'Documented vendor', model: 'Documented model', serial: 'Documented serial' } });
  assert.equal(manual.statusCode, 201, manual.body);
  assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${agentId}/observations`,
    headers: { authorization: `Bearer ${registration.token}` },
    payload: { observedAt: new Date().toISOString(), hosts: [], switches: [{ ip: '10.0.0.4',
      systemName: 'documented-switch', vendor: 'Observed vendor', model: 'Observed model', serial: 'Observed serial' }] } })).statusCode, 200);
  const retained = (await app.inject({ method: 'GET', url: `/api/devices/${manual.json().id}`,
    headers: { authorization: 'Bearer test-admin' } })).json();
  assert.equal(retained.vendor, 'Documented vendor');
  assert.equal(retained.model, 'Documented model');
  assert.equal(retained.serial, 'Documented serial');
});

test('observed cable evidence deduplicates neighbors and labels cautious FDB associations', async () => {
  const { app } = await fixture();
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'closet-probe', platform: 'linux', hostname: 'closet-probe' } })).json();
  const payload = { observedAt: new Date().toISOString(),
    hosts: [
      { ip: '10.0.0.20', mac: '00:11:22:33:44:20', hostname: 'server-20' },
      { ip: '10.0.0.21', mac: '00:11:22:33:44:21', hostname: 'server-21' },
    ],
    switches: [
      { ip: '10.0.0.2', systemName: 'core', interfaces: [
        { ifIndex: 1, name: 'Gi1' }, { ifIndex: 2, name: 'Gi2' }, { ifIndex: 3, name: 'Gi3' }],
      neighbors: [
        { protocol: 'lldp', localIfIndex: 1, localPort: 'Gi1', remoteMgmtIp: '10.0.0.3',
          remoteSystemName: 'edge', remotePortId: 'Eth1' },
        { protocol: 'cdp', localIfIndex: 1, localPort: 'Gi1', remoteMgmtIp: '10.0.0.3',
          remoteSystemName: 'edge', remotePortId: 'Eth1' },
      ],
      fdb: [
        { mac: '00:11:22:33:44:20', bridgePort: 2, ifIndex: 2 },
        { mac: '00:11:22:33:44:21', bridgePort: 3, ifIndex: 3 },
        { mac: '00:11:22:33:44:99', bridgePort: 3, ifIndex: 3 },
      ] },
      { ip: '10.0.0.3', systemName: 'edge', interfaces: [{ ifIndex: 1, name: 'Eth1' }],
        neighbors: [{ protocol: 'lldp', localIfIndex: 1, localPort: 'Eth1',
          remoteMgmtIp: '10.0.0.2', remoteSystemName: 'core', remotePortId: 'Gi1' }] },
    ],
  };
  const observe = () => {
    payload.observedAt = new Date().toISOString();
    return app.inject({ method: 'POST', url: `/api/agents/${registration.agentId}/observations`,
      headers: { authorization: `Bearer ${registration.token}` }, payload });
  };
  const response = await observe();
  assert.equal(response.statusCode, 200);
  const topologyResponse = await app.inject({ method: 'GET', url: '/api/topology/observed',
    headers: { authorization: 'Bearer test-admin' } });
  assert.equal(topologyResponse.statusCode, 200);
  assert.equal(topologyResponse.headers['cache-control'], 'no-store');
  const topology = topologyResponse.json();
  assert.equal(topology.total, 2);
  assert.equal(topology.linkTotal, 2);
  assert.equal(topology.switches[0].interfaceCount, 3);
  assert.equal(topology.switches[0].interfaces, undefined);
  const direct = topology.links.find((item: { confidence: string }) => item.confidence === 'neighbor');
  const possible = topology.links.find((item: { confidence: string }) => item.confidence === 'possible');
  assert.equal(direct.protocol, 'lldp');
  assert.equal(direct.localPort, 'Gi1');
  assert.equal(direct.remotePort, 'Eth1');
  assert.ok(direct.sourceDeviceId && direct.remoteDeviceId);
  assert.equal(possible.protocol, 'fdb');
  assert.equal(possible.localPort, 'Gi2');
  assert.equal(possible.remoteName, 'server-20');
  assert.equal(response.json().cablesWired, 1);
  const firstCables = (await app.inject({ method: 'GET', url: '/api/cables' })).json();
  assert.equal(firstCables.total, 1);
  const wired = firstCables.items[0];
  assert.equal(wired.source, 'agent');
  assert.equal(wired.fromDeviceId, direct.sourceDeviceId);
  assert.equal(wired.toDeviceId, direct.remoteDeviceId);
  assert.equal(wired.fromPort, 'Gi1');
  assert.equal(wired.toPort, 'Eth1');
  assert.equal((await observe()).json().cablesWired, 0);
  assert.equal((await app.inject({ method: 'GET', url: '/api/cables' })).json().total, 1);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/cables/${wired.id}` })).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: '/api/cables' })).json().total, 0);
  assert.equal((await observe()).json().cablesWired, 0);
  assert.equal((await app.inject({ method: 'GET', url: '/api/cables' })).json().total, 0);
  const manual = await app.inject({ method: 'POST', url: '/api/cables', payload: {
    fromDeviceId: direct.remoteDeviceId, fromPort: 'eth1', toDeviceId: direct.sourceDeviceId, toPort: 'gi1', label: 'Checked',
  } });
  assert.equal(manual.statusCode, 201, manual.body);
  assert.equal((await observe()).json().cablesWired, 0);
  const afterManual = (await app.inject({ method: 'GET', url: '/api/cables' })).json();
  assert.equal(afterManual.total, 1);
  assert.equal(afterManual.items[0].id, manual.json().id);
  assert.equal(afterManual.items[0].source, 'manual');
  const duplicate = await app.inject({ method: 'POST', url: '/api/cables', payload: {
    fromDeviceId: direct.sourceDeviceId, fromPort: 'Gi1', toDeviceId: direct.remoteDeviceId, toPort: 'Eth1',
  } });
  assert.equal(duplicate.statusCode, 409);
  const edited = await app.inject({ method: 'PATCH', url: `/api/cables/${manual.json().id}`, payload: { toPort: 'Gi9' } });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal((await observe()).json().cablesWired, 0);
  const afterEdit = (await app.inject({ method: 'GET', url: '/api/cables' })).json();
  assert.equal(afterEdit.total, 1);
  assert.equal(afterEdit.items[0].toPort, 'Gi9');
});

test('a cable reported by both switches is saved once even when they spell the ports differently', async () => {
  const { app, db } = await fixture();
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'closet-probe', platform: 'linux', hostname: 'closet-probe' } })).json();
  const payload = { observedAt: new Date().toISOString(), hosts: [],
    switches: [
      { ip: '10.0.0.2', systemName: 'srv', interfaces: [{ ifIndex: 2, name: 'GigabitEthernet1/0/2' }],
        neighbors: [{ protocol: 'lldp', localIfIndex: 2, localPort: 'GigabitEthernet1/0/2', remoteMgmtIp: '10.0.0.3',
          remoteSystemName: 'idf', remotePortId: '49', remotePortDescription: '49' }] },
      { ip: '10.0.0.3', systemName: 'idf', interfaces: [
        { ifIndex: 49, name: '49' }, { ifIndex: 25, name: '25' }, { ifIndex: 27, name: '27' }],
      neighbors: [
        { protocol: 'cdp', localIfIndex: 49, localPort: '49', remoteMgmtIp: '10.0.0.2',
          remoteSystemName: 'srv', remotePortId: 'GigabitEthernet1/0/2 Interface' },
        { protocol: 'lldp', localIfIndex: 25, localPort: '25', remoteMgmtIp: '10.0.0.4', remoteSystemName: 'edge', remotePortId: '25' },
        { protocol: 'lldp', localIfIndex: 27, localPort: '27', remoteMgmtIp: '10.0.0.4', remoteSystemName: 'edge', remotePortId: '26' },
      ] },
      // This switch names every local port by the same chassis MAC.
      { ip: '10.0.0.4', systemName: 'edge', neighbors: [
        { protocol: 'lldp', localPort: 'd0:67:26:fe:88:a6', remoteMgmtIp: '10.0.0.3', remoteSystemName: 'idf', remotePortId: '25' },
        { protocol: 'lldp', localPort: 'd0:67:26:fe:88:a6', remoteMgmtIp: '10.0.0.3', remoteSystemName: 'idf', remotePortId: '27' },
      ] },
    ] };
  const observe = () => {
    payload.observedAt = new Date().toISOString();
    return app.inject({ method: 'POST', url: `/api/agents/${registration.agentId}/observations`,
      headers: { authorization: `Bearer ${registration.token}` }, payload });
  };
  const cablePorts = async () => ((await app.inject({ method: 'GET', url: '/api/cables' })).json().items as
    Array<{ fromPort: string; toPort: string; source: string }>).map((cable) => `${cable.fromPort}|${cable.toPort}|${cable.source}`).sort();
  assert.equal((await observe()).json().cablesWired, 3);
  assert.deepEqual(await cablePorts(), ['25|25|agent', '27|26|agent', 'GigabitEthernet1/0/2|49|agent']);
  const topology = (await app.inject({ method: 'GET', url: '/api/topology/observed' })).json();
  assert.equal(topology.linkTotal, 3);
  assert.ok(topology.links.every((link: { cableId: string | null }) => link.cableId));

  const devices = new Map(((await app.inject({ method: 'GET', url: '/api/devices' })).json().items as
    Array<{ id: string; ip: string; siteId: string }>).map((device) => [device.ip, device]));
  const srv = devices.get('10.0.0.2')!, idf = devices.get('10.0.0.3')!;
  const tenantId = (db.prepare('SELECT tenant_id FROM devices WHERE id = ?').get(srv.id) as { tenant_id: string }).tenant_id;
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO cables (id, tenant_id, site_id, from_device_id, from_port, to_device_id, to_port, label, type, color, notes, source, created_at, updated_at)
    VALUES ('mirror', ?, ?, ?, '49', ?, 'GigabitEthernet1/0/2 Interface', '', 'ethernet', '', '', 'agent', ?, ?)`)
    .run(tenantId, srv.siteId, idf.id, srv.id, at, at);
  assert.equal((await observe()).json().cablesWired, 0);
  assert.equal((await cablePorts()).length, 3);

  const manual = await app.inject({ method: 'POST', url: '/api/cables',
    payload: { fromDeviceId: srv.id, fromPort: '2', toDeviceId: idf.id, toPort: '49', type: 'fiber' } });
  assert.equal(manual.statusCode, 201, manual.body);
  assert.equal((await observe()).json().cablesWired, 0);
  assert.deepEqual(await cablePorts(), ['25|25|agent', '27|26|agent', '2|49|manual']);
});

test('a switch that answers at its main and out-of-band addresses is one device', async () => {
  const { app, db } = await fixture();
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'closet-probe', platform: 'linux', hostname: 'closet-probe' } })).json();
  const fswTables = { systemName: 'fsw', vendor: 'Aruba', model: 'JL075A', serial: 'SG20GYY0C7',
    interfaces: [{ ifIndex: 7, name: '7' }, { ifIndex: 8, name: '8' }],
    neighbors: [{ protocol: 'lldp', localIfIndex: 7, localPort: '7', remoteMgmtIp: '10.0.0.1', remoteSystemName: 'core', remotePortId: '25' }] };
  const observation = (hosts: unknown[], withSwitches = true) => app.inject({ method: 'POST',
    url: `/api/agents/${registration.agentId}/observations`, headers: { authorization: `Bearer ${registration.token}` },
    payload: { observedAt: new Date().toISOString(), hosts, switches: withSwitches ? [
      { ip: '10.0.0.210', ...fswTables },
      { ip: '10.0.0.10', ...fswTables },
      { ip: '10.0.0.1', systemName: 'core', interfaces: [{ ifIndex: 25, name: '25' }, { ifIndex: 31, name: '31' }],
        neighbors: [
          { protocol: 'lldp', localIfIndex: 25, localPort: '25', remoteMgmtIp: '10.0.0.10', remoteSystemName: 'fsw', remotePortId: '7' },
          { protocol: 'lldp', localIfIndex: 31, localPort: '31', remoteMgmtIp: '10.0.0.210', remoteSystemName: 'fsw', remotePortId: 'OOBM' },
        ] },
      { ip: '10.0.0.2', systemName: 'idf', interfaces: [{ ifIndex: 1, name: '1' }],
        neighbors: [{ protocol: 'lldp', localIfIndex: 1, localPort: '1', remoteMgmtIp: '10.0.0.10', remoteSystemName: 'fsw', remotePortId: '8' }] },
    ] : [] } });
  const devices = async () => (await app.inject({ method: 'GET', url: '/api/devices' })).json().items as
    Array<{ id: string; name: string; ip: string; otherAddresses: string[] }>;
  const fswRecords = async () => (await devices()).filter((device) => device.name === 'fsw' || device.name.startsWith('fsw '));
  const cablePorts = async () => ((await app.inject({ method: 'GET', url: '/api/cables' })).json().items as
    Array<{ fromPort: string; toPort: string }>).map((cable) => `${cable.fromPort}|${cable.toPort}`).sort();

  assert.equal((await observation([])).statusCode, 200);
  let fsw = await fswRecords();
  assert.equal(fsw.length, 1);
  assert.equal(fsw[0].ip, '10.0.0.10');
  assert.deepEqual(fsw[0].otherAddresses, ['10.0.0.210']);
  assert.deepEqual(await cablePorts(), ['1|8', '25|7', '31|OOBM']);
  const topology = (await app.inject({ method: 'GET', url: '/api/topology/observed' })).json();
  assert.equal(topology.switches.filter((sw: { deviceId: string }) => sw.deviceId === fsw[0].id).length, 1);

  const before = (await devices()).length;
  assert.equal((await observation([{ ip: '10.0.0.210', mac: '0c:97:5f:ef:d9:01' }, { ip: '10.0.0.10', mac: '0c:97:5f:ef:d9:00' }], false)).statusCode, 200);
  assert.equal((await devices()).length, before);

  // Records created before addresses were tracked: a duplicate with its own copies of the cables.
  const { site_id: siteId, tenant_id: tenantId } = db.prepare('SELECT site_id, tenant_id FROM agents WHERE id = ?')
    .get(registration.agentId) as { site_id: string; tenant_id: string };
  const stamp = '2026-01-01T00:00:00.000Z', edited = '2026-01-02T00:00:00.000Z';
  const core = (await devices()).find((device) => device.name === 'core')!;
  const idf = (await devices()).find((device) => device.name === 'idf')!;
  db.prepare(`INSERT INTO devices (id, tenant_id, site_id, name, name_override, hostname, ip, observed_ip, mac, vendor, model, serial,
    type, status, source, agent_id, created_at, updated_at) VALUES ('dup', ?, ?, 'fsw', 'fsw (OOM)', 'fsw', '10.0.0.211', '10.0.0.211',
    '0c:97:5f:ef:d9:02', 'Aruba', 'JL075A', 'SG20GYY0C7', 'switch', 'online', 'agent', ?, ?, ?)`)
    .run(tenantId, siteId, registration.agentId, stamp, stamp);
  const cable = db.prepare(`INSERT INTO cables (id, tenant_id, site_id, from_device_id, from_port, to_device_id, to_port, label, type,
    color, notes, source, created_at, updated_at) VALUES (?, ?, ?, 'dup', ?, ?, ?, ?, 'ethernet', '', '', 'agent', ?, ?)`);
  cable.run('copy-untouched', tenantId, siteId, '8', idf.id, '1', '', stamp, stamp);
  const original = db.prepare(`SELECT label, type, color, notes FROM cables WHERE to_port = '25' OR from_port = '25'`).get() as
    { label: string; type: string; color: string; notes: string };
  db.prepare(`UPDATE cables SET updated_at = ? WHERE to_port = '25' OR from_port = '25'`).run(edited);
  db.prepare(`INSERT INTO cables (id, tenant_id, site_id, from_device_id, from_port, to_device_id, to_port, label, type, color, notes,
    source, created_at, updated_at) VALUES ('copy-edited', ?, ?, 'dup', '7', ?, '25', ?, ?, ?, ?, 'agent', ?, ?)`)
    .run(tenantId, siteId, core.id, original.label, original.type, original.color, original.notes, stamp, edited);
  cable.run('own-cable', tenantId, siteId, '9', idf.id, '2', 'Documented on the duplicate', stamp, edited);

  assert.equal((await observation([])).statusCode, 200);
  fsw = await fswRecords();
  assert.equal(fsw.length, 1);
  assert.equal(fsw[0].ip, '10.0.0.10');
  assert.equal(fsw[0].name, 'fsw');
  assert.deepEqual(fsw[0].otherAddresses, ['10.0.0.210', '10.0.0.211']);
  const ids = (db.prepare('SELECT id FROM cables').all() as Array<{ id: string }>).map((row) => row.id);
  assert.ok(!ids.includes('copy-untouched') && !ids.includes('copy-edited'));
  assert.equal((db.prepare(`SELECT from_device_id FROM cables WHERE id = 'own-cable'`).get() as { from_device_id: string }).from_device_id, fsw[0].id);
  assert.deepEqual(await cablePorts(), ['1|8', '25|7', '31|OOBM', '9|2'].sort());

  db.prepare(`UPDATE cables SET to_port = '4000', label = '31 → 4000' WHERE to_port = 'OOBM'`).run();
  assert.equal((await observation([])).statusCode, 200);
  const oobm = db.prepare(`SELECT to_port, label FROM cables WHERE from_port = '31'`).get() as { to_port: string; label: string };
  assert.deepEqual({ ...oobm }, { to_port: 'OOBM', label: '31 → OOBM' });
});

test('MAU media types mark observed cables as fiber or copper until a person edits them', async () => {
  const { app } = await fixture();
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'closet-probe', platform: 'linux', hostname: 'closet-probe' } })).json();
  const withMedia = (media: boolean) => ({ observedAt: new Date().toISOString(), hosts: [],
    switches: [
      { ip: '10.0.0.2', systemName: 'srv', interfaces: [{ ifIndex: 2, name: 'GigabitEthernet1/0/2', ...(media ? { mauType: 26 } : {}) }],
        neighbors: [{ protocol: 'lldp', localIfIndex: 2, localPort: 'GigabitEthernet1/0/2', remoteMgmtIp: '10.0.0.3',
          remoteSystemName: 'idf', remotePortId: '49' }] },
      { ip: '10.0.0.3', systemName: 'idf', interfaces: [{ ifIndex: 49, name: '49' }, { ifIndex: 1, name: '1' }],
        neighbors: [
          { protocol: 'cdp', localIfIndex: 49, localPort: '49', remoteMgmtIp: '10.0.0.2',
            remoteSystemName: 'srv', remotePortId: 'GigabitEthernet1/0/2 Interface' },
          { protocol: 'lldp', localIfIndex: 1, localPort: '1', remoteMgmtIp: '10.0.0.4', remoteSystemName: 'edge',
            remotePortId: '5', ...(media ? { localMauType: 30, remoteMauType: 30 } : {}) },
        ] },
      { ip: '10.0.0.4', systemName: 'edge' },
    ] });
  const observe = (media: boolean) => app.inject({ method: 'POST', url: `/api/agents/${registration.agentId}/observations`,
    headers: { authorization: `Bearer ${registration.token}` }, payload: withMedia(media) });
  const cableTypes = async () => Object.fromEntries(((await app.inject({ method: 'GET', url: '/api/cables' })).json().items as
    Array<{ id: string; fromPort: string; type: string }>).map((cable) => [cable.fromPort, cable]));

  assert.equal((await observe(false)).json().cablesWired, 2);
  let cables = await cableTypes();
  assert.equal(cables['GigabitEthernet1/0/2'].type, 'ethernet');
  assert.equal((await observe(true)).json().cablesWired, 0);
  cables = await cableTypes();
  assert.equal(cables['GigabitEthernet1/0/2'].type, 'Fiber');
  assert.equal(cables['1'].type, 'ethernet');
  const topology = (await app.inject({ method: 'GET', url: '/api/topology/observed' })).json();
  const fiberLink = topology.links.find((link: { localPort: string }) => link.localPort === 'GigabitEthernet1/0/2');
  assert.deepEqual([fiberLink.localMedium, fiberLink.remoteMedium, fiberLink.medium], ['fiber', null, 'fiber']);

  const edited = await app.inject({ method: 'PATCH', url: `/api/cables/${cables['GigabitEthernet1/0/2'].id}`, payload: { type: 'DAC' } });
  assert.equal(edited.statusCode, 200, edited.body);
  await observe(true);
  assert.equal((await cableTypes())['GigabitEthernet1/0/2'].type, 'DAC');
});

test('FDB-only switch polling keeps tentative ifIndex links and one current snapshot per site IP', async () => {
  const { app } = await fixture();
  const enroll = async (name: string) => (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name, platform: 'linux', hostname: name } })).json();
  const first = await enroll('first-probe');
  const second = await enroll('second-probe');
  const observedAt = new Date().toISOString();
  const upload = (agent: { agentId: string; token: string }, name: string, at: string, hosts: unknown[]) => app.inject({
    method: 'POST', url: `/api/agents/${agent.agentId}/observations`,
    headers: { authorization: `Bearer ${agent.token}` },
    payload: { observedAt: at, hosts, switches: [{ ip: '10.0.0.2', systemName: name,
      fdb: [{ mac: '00:11:22:33:44:20', bridgePort: 7, ifIndex: 7 }] }] },
  });
  assert.equal((await upload(first, 'older-switch', observedAt,
    [{ ip: '10.0.0.20', mac: '00:11:22:33:44:20', hostname: 'server-20' }])).statusCode, 200);
  assert.equal((await upload(second, 'newer-switch', new Date(Date.parse(observedAt) + 1000).toISOString(), [])).statusCode, 200);
  const topology = (await app.inject({ method: 'GET', url: '/api/topology/observed' })).json();
  assert.equal(topology.total, 1);
  assert.equal(topology.switches[0].systemName, 'newer-switch');
  assert.equal(topology.linkTotal, 1);
  assert.equal(topology.links[0].confidence, 'possible');
  assert.equal(topology.links[0].localPort, 'ifIndex 7');
  assert.equal(topology.links[0].remoteName, 'server-20');
});

test('SNMP and LLDP names reach devices while a display name override survives rescans', async () => {
  const { app } = await fixture();
  const registration = (await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'probe', platform: 'linux', hostname: 'probe-1' } })).json();
  const observe = async (systemName: string, remoteName: string, includeCore = false) => app.inject({
    method: 'POST', url: `/api/agents/${registration.agentId}/observations`,
    headers: { authorization: `Bearer ${registration.token}` },
    payload: {
      observedAt: new Date().toISOString(),
      hosts: [...(includeCore ? [{ ip: '10.0.0.2', mac: '00:11:22:33:44:55', hostname: 'reverse-dns-core' }] : []),
        { ip: '10.0.0.3', hostname: 'reverse-dns-name' }],
      switches: [{ ip: '10.0.0.2', systemName,
        neighbors: [{ protocol: 'lldp', remoteMgmtIp: '10.0.0.3', remoteSystemName: remoteName }] }],
    },
  });
  assert.equal((await observe('core-switch', 'access-switch')).statusCode, 200);
  const devices = (await app.inject({ method: 'GET', url: '/api/devices' })).json().items;
  assert.equal(devices.length, 2);
  const core = devices.find((device: { ip: string }) => device.ip === '10.0.0.2');
  const access = devices.find((device: { ip: string }) => device.ip === '10.0.0.3');
  assert.equal(core.name, 'core-switch');
  assert.equal(core.hostname, 'core-switch');
  assert.equal(core.observedHostname, 'core-switch');
  assert.equal(core.type, 'switch');
  assert.equal(core.nameOverride, null);
  assert.equal(access.hostname, 'access-switch');
  assert.equal(access.name, 'access-switch');

  for (let attempt = 0; attempt < 2; attempt++) {
    const failed = await app.inject({ method: 'POST', url: `/api/agents/${registration.agentId}/observations`,
      headers: { authorization: `Bearer ${registration.token}` }, payload: {
        observedAt: new Date().toISOString(), hosts: [{ ip: '10.0.0.2', hostname: 'reverse-dns-core' }],
        switches: [{ ip: '10.0.0.2', error: 'SNMP timeout' }],
      } });
    assert.equal(failed.statusCode, 200);
    const retained = (await app.inject({ method: 'GET', url: `/api/devices/${core.id}` })).json();
    assert.equal(retained.hostname, 'core-switch');
    assert.equal(retained.observedHostname, 'core-switch');
  }

  const renamed = await app.inject({ method: 'PATCH', url: `/api/devices/${core.id}`,
    payload: { nameOverride: 'Main core', notes: 'Rack A' } });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().source, 'agent');
  assert.equal(renamed.json().name, 'Main core');
  assert.equal(renamed.json().nameOverride, 'Main core');
  assert.equal((await observe('core-switch-2', 'access-switch-2', true)).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices' })).json().total, 2);
  const updated = (await app.inject({ method: 'GET', url: `/api/devices/${core.id}` })).json();
  assert.equal(updated.name, 'Main core');
  assert.equal(updated.nameOverride, 'Main core');
  assert.equal(updated.hostname, 'core-switch-2');
  assert.equal(updated.observedHostname, 'core-switch-2');
  assert.equal(updated.notes, 'Rack A');
  const topology = (await app.inject({ method: 'GET',
    url: `/api/agents/${registration.agentId}/topology` })).json();
  assert.equal(topology.switches[0].deviceId, core.id);
  assert.equal(topology.switches[0].displayName, 'Main core');
  assert.equal(topology.switches[0].systemName, 'core-switch-2');

  const cleared = await app.inject({ method: 'PATCH', url: `/api/devices/${core.id}`,
    payload: { nameOverride: null } });
  assert.equal(cleared.statusCode, 200);
  assert.equal(cleared.json().nameOverride, null);
  assert.equal(cleared.json().name, 'core-switch-2');
  assert.equal(cleared.json().source, 'agent');
  assert.equal((await app.inject({ method: 'GET', url: '/api/devices?q=Main%20core' })).json().total, 0);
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
  const cableMapScript = await app.inject({ method: 'GET', url: '/cable-map.js' });
  assert.equal(cableMapScript.statusCode, 200);
  assert.match(cableMapScript.headers['content-type'] ?? '', /javascript/);
  const cableMapStylesheet = await app.inject({ method: 'GET', url: '/cable-map.css' });
  assert.equal(cableMapStylesheet.statusCode, 200);
  assert.match(cableMapStylesheet.headers['content-type'] ?? '', /text\/css/);
  const observedMapScript = await app.inject({ method: 'GET', url: '/observed-map.js' });
  assert.equal(observedMapScript.statusCode, 200);
  assert.match(observedMapScript.headers['content-type'] ?? '', /javascript/);
  const healthMapScript = await app.inject({ method: 'GET', url: '/health-map.js' });
  assert.equal(healthMapScript.statusCode, 200);
  assert.match(healthMapScript.headers['content-type'] ?? '', /javascript/);
  const healthMapStylesheet = await app.inject({ method: 'GET', url: '/health-map.css' });
  assert.equal(healthMapStylesheet.statusCode, 200);
  assert.match(healthMapStylesheet.headers['content-type'] ?? '', /text\/css/);
  const passkeyBrowser = await app.inject({ method: 'GET', url: '/vendor/simplewebauthn-browser.js' });
  assert.equal(passkeyBrowser.statusCode, 200);
  assert.match(passkeyBrowser.headers['content-type'] ?? '', /javascript/);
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
