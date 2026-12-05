import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_SITE_ID, DEFAULT_TENANT_ID, openDatabase, type PatchnestDatabase } from '../dist/db.js';
import { buildServer } from '../dist/server.js';

const resources: Array<{ app: FastifyInstance; db: PatchnestDatabase }> = [];
afterEach(async () => {
  while (resources.length) {
    const { app, db } = resources.pop()!;
    await app.close();
    db.close();
  }
});

function cookie(response: { headers: Record<string, unknown> }): string {
  const values = response.headers['set-cookie'];
  const all = Array.isArray(values) ? values : [values];
  const value = all.find((item) => typeof item === 'string' && item.startsWith('patchnest_session='));
  assert.equal(typeof value, 'string');
  return value.split(';', 1)[0];
}
function addAgent(db: PatchnestDatabase, id: string, token: string, tenantId: string, siteId: string, scope: string): void {
  db.prepare('INSERT INTO agents (id,name,hostname,platform,token_hash,configured_networks_json,created_at,tenant_id,site_id) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, id, id, 'linux', createHash('sha256').update(token).digest('hex'),
      JSON.stringify([scope]), new Date().toISOString(), tenantId, siteId);
}
async function privateFixture() {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, serveWeb: false, publicOrigin: 'https://localhost:4100',
    adminToken: 'test-admin', allowLegacyBearer: true, credentialKey: 'k'.repeat(64), authEnv: {} });
  resources.push({ app, db });
  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
    headers: { origin: 'https://localhost:4100', host: 'localhost:4100', authorization: 'Bearer test-admin' },
    payload: { username: 'owner', password: 'an-adequately-long-password' } });
  assert.equal(setup.statusCode, 201, setup.body);
  const browserHeaders = { cookie: cookie(setup), origin: 'https://localhost:4100', host: 'localhost:4100' };
  addAgent(db, 'agent-one', 'token-one', DEFAULT_TENANT_ID, DEFAULT_SITE_ID, '10.1.2.0/24');
  return { app, db, browserHeaders };
}
async function configure(app: FastifyInstance, headers: Record<string, string>, driver = 'aruba_aoss') {
  const profile = await app.inject({ method: 'POST', url: '/api/config-backups/profiles', headers,
    payload: { siteId: DEFAULT_SITE_ID, name: 'Switch backup', username: 'backup', port: 22,
      authType: 'password', password: ' ssh-password-value ', enablePassword: ' enable-secret-value ' } });
  assert.equal(profile.statusCode, 201, profile.body);
  assert.equal(profile.body.includes('ssh-password-value'), false);
  const target = await app.inject({ method: 'POST', url: '/api/config-backups/targets', headers,
    payload: { agentId: 'agent-one', ip: '10.1.2.4', driver, profileId: profile.json().id,
      intervalMinutes: 60 } });
  assert.equal(target.statusCode, 201, target.body);
  return { profileId: profile.json().id as string, targetId: target.json().id as string };
}

test('AOS-CX targets wait for a v0.6.1 agent and expose only fixed capture diagnostics', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { profileId, targetId } = await configure(app, browserHeaders);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/config-backups/targets/' + targetId,
    headers: browserHeaders })).statusCode, 204);
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.0', 'agent-one');
  const payload = { agentId: 'agent-one', ip: '10.1.2.5', driver: 'aruba_aoscx', profileId,
    intervalMinutes: 60 };
  const tooOld = await app.inject({ method: 'POST', url: '/api/config-backups/targets',
    headers: browserHeaders, payload });
  assert.equal(tooOld.statusCode, 409, tooOld.body);
  assert.match(tooOld.body, /v0\.6\.1/);
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.1', 'agent-one');
  const created = await app.inject({ method: 'POST', url: '/api/config-backups/targets',
    headers: browserHeaders, payload });
  assert.equal(created.statusCode, 201, created.body);
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.0', 'agent-one');
  const jobUrl = '/api/agents/agent-one/config-backup/jobs?limit=1';
  const agentHeaders = { authorization: 'Bearer token-one' };
  const held = await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders });
  assert.deepEqual(held.json().jobs, []);
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.1', 'agent-one');
  const job = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  assert.equal(job.driver, 'aruba_aoscx');
  assert.equal(job.password, undefined);
  const failed = await app.inject({ method: 'POST',
    url: `/api/agents/agent-one/config-backup/jobs/${job.id}/result`, headers: agentHeaders,
    payload: { status: 'failed', errorCode: 'config_header_missing',
      errorMessage: 'secret running-config output that must never reach the UI' } });
  assert.equal(failed.statusCode, 200, failed.body);
  const current = (await app.inject({ method: 'GET', url: '/api/config-backups',
    headers: browserHeaders })).json().targets[0];
  assert.equal(current.lastErrorCode, 'config_header_missing');
  assert.match(current.lastErrorMessage, /running-configuration header/);
  assert.doesNotMatch(current.lastErrorMessage, /secret running-config/);
});

test('Comware targets require v0.6.4 for scheduling and leasing', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { profileId } = await configure(app, browserHeaders);
  const setVersion = (version: string) => db.prepare('UPDATE agents SET version = ? WHERE id = ?')
    .run(version, 'agent-one');
  setVersion('v0.6.3');
  const targetsUrl = '/api/config-backups/targets';
  const ip = '10.1.2.5', driver = 'hpe_comware7';
  const base = { agentId: 'agent-one', profileId };
  const payload = { ...base, ip, driver };
  const browser = { headers: browserHeaders };
  const tooOld = await app.inject({ ...browser, method: 'POST', url: targetsUrl, payload });
  assert.equal(tooOld.statusCode, 409, tooOld.body);
  assert.match(tooOld.body, /v0\.6\.4.*HPE Comware 7/);
  const bulk = await app.inject({ ...browser, method: 'POST', url: `${targetsUrl}/bulk`,
    payload: { ...base, targets: [{ ip: '10.1.2.6', driver: 'aruba_aoss' }, { ip, driver }] } });
  assert.equal(bulk.statusCode, 409, bulk.body);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM config_backup_targets').get() as { n: number }).n, 1);

  const paused = await app.inject({ ...browser, method: 'POST', url: targetsUrl,
    payload: { ...payload, enabled: false } });
  assert.equal(paused.statusCode, 201, paused.body);
  const targetId = paused.json().id;
  const edit = { ...browser, method: 'PATCH' as const, url: `${targetsUrl}/${targetId}`,
    payload: { enabled: true } };
  assert.equal((await app.inject(edit)).statusCode, 409);
  setVersion('v0.6.4');
  assert.equal((await app.inject(edit)).statusCode, 200);

  setVersion('v0.6.3');
  const getJobs = async (version?: string) => {
    const headers: Record<string, string> = { authorization: 'Bearer token-one' };
    if (version) headers['user-agent'] = `patchnest-agent/${version}`;
    const response = await app.inject({ method: 'GET', url: '/api/agents/agent-one/config-backup/jobs',
      headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().jobs;
  };
  assert.equal((await getJobs())[0].driver, 'aruba_aoss');
  assert.deepEqual(await getJobs(), []);
  const manual = { ...browser, method: 'POST' as const, url: `${targetsUrl}/${targetId}/run` };
  assert.equal((await app.inject(manual)).statusCode, 409);
  setVersion('v0.6.4');
  const queued = await app.inject(manual);
  assert.equal(queued.statusCode, 202, queued.body);
  setVersion('v0.6.3');
  assert.deepEqual(await getJobs(), []);
  const jobId = queued.json().jobId;
  assert.equal(db.prepare('SELECT state FROM config_backup_jobs WHERE id = ?').get(jobId)?.state, 'queued');
  setVersion('v0.6.4');
  assert.deepEqual(await getJobs('0.6.3'), []);
  const [job] = await getJobs('0.6.4');
  assert.equal(job.id, jobId);
  assert.equal(job.driver, driver);
  assert.equal(job.password, undefined);
});

test('an AOS-S confirmation prompt reports a fixed diagnostic without saving a configuration', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { targetId } = await configure(app, browserHeaders);
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 1).toString('base64').replace(/=+$/, '');
  db.prepare('UPDATE config_backup_targets SET host_key_sha256 = ? WHERE id = ?')
    .run(fingerprint, targetId);
  const agentHeaders = { authorization: 'Bearer token-one' };
  const jobs = await app.inject({ method: 'GET', url: '/api/agents/agent-one/config-backup/jobs',
    headers: agentHeaders });
  assert.equal(jobs.statusCode, 200, jobs.body);
  const [job] = jobs.json().jobs;
  assert.equal(job.hostKeySha256, fingerprint);
  const failed = await app.inject({ method: 'POST',
    url: `/api/agents/agent-one/config-backup/jobs/${job.id}/result`, headers: agentHeaders,
    payload: { status: 'failed', errorCode: 'config_confirmation_required',
      errorMessage: 'raw switch output containing secret values' } });
  assert.equal(failed.statusCode, 200, failed.body);
  const current = (await app.inject({ method: 'GET', url: '/api/config-backups',
    headers: browserHeaders })).json().targets[0];
  assert.equal(current.lastErrorCode, 'config_confirmation_required');
  assert.match(current.lastErrorMessage, /interactive confirmation/);
  assert.doesNotMatch(current.lastErrorMessage, /raw switch output/);
  assert.equal(current.snapshotCount, 0);
});

test('Comware interactive login confirmation reports a fixed diagnostic', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('v0.6.5', 'agent-one');
  const { targetId } = await configure(app, browserHeaders, 'hpe_comware7');
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 8).toString('base64').replace(/=+$/, '');
  db.prepare('UPDATE config_backup_targets SET host_key_sha256 = ? WHERE id = ?').run(fingerprint, targetId);
  const headers = { authorization: 'Bearer token-one' };
  const jobsUrl = '/api/agents/agent-one/config-backup/jobs';
  const jobs = await app.inject({ method: 'GET', url: jobsUrl, headers });
  assert.equal(jobs.statusCode, 200, jobs.body);
  const [job] = jobs.json().jobs;
  const failed = await app.inject({ method: 'POST', url: `${jobsUrl}/${job.id}/result`, headers,
    payload: { status: 'failed', errorCode: 'login_confirmation_required', errorMessage: 'sensitive banner text' } });
  assert.equal(failed.statusCode, 200, failed.body);
  const current = (await app.inject({ method: 'GET', url: '/api/config-backups',
    headers: browserHeaders })).json().targets[0];
  assert.equal(current.lastErrorCode, 'login_confirmation_required');
  assert.match(current.lastErrorMessage, /interactive confirmation before opening its CLI/);
  assert.doesNotMatch(current.lastErrorMessage, /sensitive banner text/);
  assert.equal(current.snapshotCount, 0);
});

test('bulk setup validates every switch before creating any backup target', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { profileId } = await configure(app, browserHeaders);
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.1', 'agent-one');
  const route = '/api/config-backups/targets/bulk';
  const base = { agentId: 'agent-one', profileId, intervalMinutes: 360 };
  const created = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { ...base, targets: [
      { ip: '10.1.2.5', driver: 'aruba_aoss' },
      { ip: '10.1.2.6', driver: 'aruba_aoscx' },
    ] } });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(created.json().created.map((item: { ip: string }) => item.ip),
    ['10.1.2.5', '10.1.2.6']);
  assert.ok(created.json().created.every((item: { nextDueAt: string }) => item.nextDueAt));
  const duplicate = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { ...base, targets: [
      { ip: '10.1.2.7', driver: 'aruba_aoss' },
      { ip: '10.1.2.4', driver: 'aruba_aoss' },
    ] } });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM config_backup_targets WHERE ip = ?')
    .get('10.1.2.7') as { n: number }).n, 0);
  const outOfScope = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { ...base, targets: [
      { ip: '10.1.2.8', driver: 'aruba_aoss' },
      { ip: '10.2.2.9', driver: 'aruba_aoss' },
    ] } });
  assert.equal(outOfScope.statusCode, 400, outOfScope.body);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM config_backup_targets WHERE ip = ?')
    .get('10.1.2.8') as { n: number }).n, 0);
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.0', 'agent-one');
  const oldAgent = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { ...base, targets: [{ ip: '10.1.2.8', driver: 'aruba_aoscx' }] } });
  assert.equal(oldAgent.statusCode, 409, oldAgent.body);
  const at = new Date().toISOString();
  db.prepare('INSERT INTO sites (id,tenant_id,name,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run('site-two', DEFAULT_TENANT_ID, 'Site Two', at, at);
  addAgent(db, 'agent-two', 'token-two', DEFAULT_TENANT_ID, 'site-two', '10.1.2.0/24');
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.1', 'agent-two');
  const crossSite = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { ...base, agentId: 'agent-two',
      targets: [{ ip: '10.1.2.8', driver: 'aruba_aoss' }] } });
  assert.equal(crossSite.statusCode, 400, crossSite.body);
  const noOwner = await app.inject({ method: 'POST', url: route,
    headers: { authorization: 'Bearer test-admin' },
    payload: { ...base, targets: [{ ip: '10.1.2.8', driver: 'aruba_aoss' }] } });
  assert.equal(noOwner.statusCode, 401, noOwner.body);
});

test('bulk SSH approval matches every first-seen fingerprint and rolls back stale or changed keys', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { profileId, targetId } = await configure(app, browserHeaders);
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('0.6.1', 'agent-one');
  const created = await app.inject({ method: 'POST', url: '/api/config-backups/targets/bulk',
    headers: browserHeaders, payload: { agentId: 'agent-one', profileId,
      targets: [{ ip: '10.1.2.5', driver: 'aruba_aoss' },
        { ip: '10.1.2.6', driver: 'aruba_aoss' }] } });
  assert.equal(created.statusCode, 201, created.body);
  const [second, changed] = created.json().created as Array<{ id: string }>;
  const fingerprint = (value: number) => 'SHA256:' + Buffer.alloc(32, value)
    .toString('base64').replace(/=+$/, '');
  const firstKey = fingerprint(1), secondKey = fingerprint(2), changedKey = fingerprint(3);
  for (const [id, key] of [[targetId, firstKey], [second.id, secondKey], [changed.id, changedKey]]) {
    db.prepare("UPDATE config_backup_targets SET status = 'pending_host_key',candidate_host_key_sha256 = ?,last_error_code = 'host_key_untrusted' WHERE id = ?")
      .run(key, id);
  }
  const route = '/api/config-backups/host-keys/approve';
  const stale = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { keys: [{ targetId, fingerprint: firstKey },
      { targetId: second.id, fingerprint: fingerprint(9) }] } });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal((db.prepare('SELECT host_key_sha256 FROM config_backup_targets WHERE id = ?')
    .get(targetId) as { host_key_sha256: string }).host_key_sha256, '');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM config_backup_audit WHERE action = 'host_key_approved'")
    .get() as { n: number }).n, 0);
  db.prepare("UPDATE config_backup_targets SET host_key_sha256 = ?,last_error_code = 'host_key_changed' WHERE id = ?")
    .run(fingerprint(8), changed.id);
  const replacement = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { keys: [{ targetId, fingerprint: firstKey },
      { targetId: changed.id, fingerprint: changedKey }] } });
  assert.equal(replacement.statusCode, 409, replacement.body);
  assert.equal((db.prepare('SELECT host_key_sha256 FROM config_backup_targets WHERE id = ?')
    .get(targetId) as { host_key_sha256: string }).host_key_sha256, '');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM config_backup_audit WHERE action = 'host_key_approved'")
    .get() as { n: number }).n, 0);
  db.prepare("UPDATE config_backup_targets SET host_key_sha256 = '' WHERE id = ?").run(changed.id);
  const clearedPin = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { keys: [{ targetId, fingerprint: firstKey },
      { targetId: changed.id, fingerprint: changedKey }] } });
  assert.equal(clearedPin.statusCode, 409, clearedPin.body);
  assert.equal((db.prepare('SELECT host_key_sha256 FROM config_backup_targets WHERE id = ?')
    .get(targetId) as { host_key_sha256: string }).host_key_sha256, '');
  const valid = await app.inject({ method: 'POST', url: route, headers: browserHeaders,
    payload: { keys: [{ targetId, fingerprint: firstKey },
      { targetId: second.id, fingerprint: secondKey }] } });
  assert.equal(valid.statusCode, 200, valid.body);
  assert.equal(valid.json().approved.length, 2);
  assert.ok(valid.json().approved.every((item: { status: string; nextDueAt: string }) =>
    item.status === 'not_started' && item.nextDueAt));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM config_backup_audit WHERE action = 'host_key_approved'")
    .get() as { n: number }).n, 2);
  const noOwner = await app.inject({ method: 'POST', url: route,
    headers: { authorization: 'Bearer test-admin' },
    payload: { keys: [{ targetId: changed.id, fingerprint: changedKey }] } });
  assert.equal(noOwner.statusCode, 401, noOwner.body);
});

test('untrusted SSH host is probed without secrets, then approved before encrypted backup upload', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { targetId } = await configure(app, browserHeaders);
  const global = await app.inject({ method: 'GET', url: '/api/config-backups', headers: browserHeaders });
  assert.equal(global.statusCode, 200, global.body);
  assert.equal(global.json().profiles.length, 1);
  assert.equal(global.json().targets.length, 1);
  const jobUrl = '/api/agents/agent-one/config-backup/jobs?limit=1';
  const resultUrl = '/api/agents/agent-one/config-backup/jobs/';
  const agentHeaders = { authorization: 'Bearer token-one' };
  const queueUrl = '/api/config-backups/targets/' + targetId + '/run';
  const summariesUrl = '/api/config-backups/targets';
  const readStatus = async () => {
    const result = await app.inject({ method: 'GET', url: summariesUrl, headers: browserHeaders });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(result.json()), ['targets']);
    return result.json().targets[0];
  };
  assert.equal((await app.inject({ method: 'GET', url: summariesUrl, headers: agentHeaders })).statusCode, 401);
  const queued = await app.inject({ method: 'POST', url: queueUrl, headers: browserHeaders });
  assert.equal(queued.statusCode, 202, queued.body);
  assert.equal((await readStatus()).status, 'queued');
  const duplicate = await app.inject({ method: 'POST', url: queueUrl, headers: browserHeaders });
  assert.equal(duplicate.json().jobId, queued.json().jobId);
  const first = await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders });
  assert.equal(first.statusCode, 200, first.body);
  const probe = first.json().jobs[0];
  assert.equal(probe.targetIp, '10.1.2.4');
  assert.equal(probe.hostKeySha256, '');
  assert.equal(probe.password, undefined);
  assert.equal(probe.enablePassword, undefined);
  const checkingKey = await readStatus();
  assert.equal(checkingKey.status, 'running');
  assert.equal(checkingKey.hostKeySha256, '');
  assert.equal((await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs.length, 0);
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 1).toString('base64').replace(/=+$/, '');
  const observed = await app.inject({ method: 'POST', url: resultUrl + probe.id + '/result',
    headers: agentHeaders, payload: { status: 'failed', errorCode: 'host_key_untrusted',
      observedHostKeySha256: fingerprint } });
  assert.equal(observed.statusCode, 200, observed.body);
  const pending = (await app.inject({ method: 'GET', url: '/api/config-backups?agentId=agent-one',
    headers: browserHeaders })).json().targets[0];
  assert.equal(pending.status, 'pending_host_key');
  assert.equal(pending.candidateHostKeySha256, fingerprint);
  assert.equal((await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs.length, 0);
  const wrongPin = await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
    headers: browserHeaders, payload: { hostKeySha256: 'SHA256:' + 'A'.repeat(43) } });
  assert.equal(wrongPin.statusCode, 409);
  const approved = await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
    headers: browserHeaders, payload: { hostKeySha256: fingerprint } });
  assert.equal(approved.statusCode, 200, approved.body);
  const claim = await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders });
  const job = claim.json().jobs[0];
  assert.equal(job.password, ' ssh-password-value ');
  assert.equal(job.enablePassword, ' enable-secret-value ');
  assert.equal(job.hostKeySha256, fingerprint);
  const collecting = await readStatus();
  assert.equal(collecting.status, 'running');
  assert.equal(collecting.hostKeySha256, fingerprint);
  const raw = 'hostname sw1\ninterface 1\npassword my-router-secret\n-----BEGIN CERTIFICATE-----\nQUJDREVGR0g=\n-----END CERTIFICATE-----\ninterface 2\n';
  const uploaded = await app.inject({ method: 'POST', url: resultUrl + job.id + '/result',
    headers: agentHeaders, payload: { status: 'success', observedHostKeySha256: fingerprint,
      contentBase64: Buffer.from(raw).toString('base64') } });
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  assert.equal(uploaded.json().changed, true);
  assert.equal((await app.inject({ method: 'POST', url: resultUrl + job.id + '/result',
    headers: agentHeaders, payload: { status: 'success', observedHostKeySha256: fingerprint,
      contentBase64: Buffer.from(raw).toString('base64') } })).json().alreadyCompleted, true);
  const stored = db.prepare('SELECT content_ciphertext FROM config_backup_snapshots').get() as { content_ciphertext: string };
  assert.ok(stored.content_ciphertext.startsWith('v1.'));
  assert.equal(stored.content_ciphertext.includes('my-router-secret'), false);
  const snapshots = (await app.inject({ method: 'GET',
    url: '/api/config-backups/targets/' + targetId + '/snapshots', headers: browserHeaders })).json().items;
  assert.equal(snapshots.length, 1);
  const completed = await readStatus();
  assert.equal(completed.status, 'healthy');
  assert.equal(completed.snapshotCount, 1);
  assert.equal(completed.lastSuccessAt, snapshots[0].capturedAt);
  const preview = await app.inject({ method: 'GET', url: '/api/config-backups/snapshots/' + snapshots[0].id,
    headers: browserHeaders });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.includes('my-router-secret'), false);
  assert.equal(preview.body.includes('QUJDREVGR0g='), false);
  assert.match(preview.json().redactedContent, /redacted sensitive configuration line/);
  assert.match(preview.json().redactedContent, /redacted sensitive configuration block/);
  assert.match(preview.json().redactedContent, /interface 2/);
  const rawDownload = await app.inject({ method: 'GET',
    url: '/api/config-backups/snapshots/' + snapshots[0].id + '/raw', headers: browserHeaders });
  assert.equal(rawDownload.statusCode, 200);
  assert.equal(rawDownload.body, raw);
  assert.equal((await app.inject({ method: 'GET',
    url: '/api/config-backups/snapshots/' + snapshots[0].id + '/raw',
    headers: { authorization: 'Bearer test-admin' } })).statusCode, 401);
  const audit = (await app.inject({ method: 'GET', url: '/api/config-backups/audit',
    headers: browserHeaders })).json().items;
  assert.ok(audit.some((entry: { action: string }) => entry.action === 'snapshot_raw_downloaded'));
  await app.inject({ method: 'POST', url: '/api/config-backups/targets/' + targetId + '/run',
    headers: browserHeaders });
  const changedKeyJob = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  const newFingerprint = 'SHA256:' + Buffer.alloc(32, 4).toString('base64').replace(/=+$/, '');
  const changedKey = await app.inject({ method: 'POST', url: resultUrl + changedKeyJob.id + '/result',
    headers: agentHeaders, payload: { status: 'failed', errorCode: 'host_key_changed',
      observedHostKeySha256: newFingerprint } });
  assert.equal(changedKey.statusCode, 200);
  const awaitingReview = (await app.inject({ method: 'GET', url: '/api/config-backups?agentId=agent-one',
    headers: browserHeaders })).json().targets[0];
  assert.equal(awaitingReview.hostKeySha256, fingerprint);
  assert.equal(awaitingReview.candidateHostKeySha256, newFingerprint);
  assert.equal(awaitingReview.status, 'pending_host_key');
  assert.equal(awaitingReview.snapshotCount, 1);
  const removedAgent = await app.inject({ method: 'DELETE', url: '/api/agents/agent-one',
    headers: browserHeaders });
  assert.equal(removedAgent.statusCode, 204, removedAgent.body);
  const preserved = (await app.inject({ method: 'GET', url: '/api/config-backups',
    headers: browserHeaders })).json().targets[0];
  assert.equal(preserved.status, 'unassigned');
  assert.equal(preserved.snapshotCount, 1);
  assert.equal((await app.inject({ method: 'GET',
    url: '/api/config-backups/snapshots/' + snapshots[0].id + '/raw',
    headers: browserHeaders })).body, raw);
});

test('Aruba SNMPv3 and AAA keys are absent from previews and diffs but preserved in audited raw downloads', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { targetId } = await configure(app, browserHeaders);
  const agentHeaders = { authorization: 'Bearer token-one' };
  const jobUrl = '/api/agents/agent-one/config-backup/jobs?limit=1';
  const resultUrl = '/api/agents/agent-one/config-backup/jobs/';
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 5).toString('base64').replace(/=+$/, '');
  const probe = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  await app.inject({ method: 'POST', url: resultUrl + probe.id + '/result', headers: agentHeaders,
    payload: { status: 'failed', errorCode: 'host_key_untrusted', observedHostKeySha256: fingerprint } });
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
    headers: browserHeaders, payload: { hostKeySha256: fingerprint } })).statusCode, 200);
  const first = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  const original = 'hostname sw1\nsnmpv3 group operatorauth user sbfoods sec-model ver3\n' +
    'snmpv3 user sbfoods auth sha auth-one priv aes priv-one\n' +
    'radius-server key plaintext radius-one\ntacacs-server key ciphertext tacacs-one\n' +
    'interface 1/1/1\n description original\n';
  assert.equal((await app.inject({ method: 'POST', url: resultUrl + first.id + '/result',
    headers: agentHeaders, payload: { status: 'success', observedHostKeySha256: fingerprint,
      contentBase64: Buffer.from(original).toString('base64') } })).statusCode, 200);
  db.prepare('UPDATE config_backup_snapshots SET captured_at = ? WHERE job_id = ?')
    .run('2026-01-01T00:00:00.000Z', first.id);
  await app.inject({ method: 'POST', url: '/api/config-backups/targets/' + targetId + '/run',
    headers: browserHeaders });
  const second = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  const changed = original.replace('auth-one', 'auth-two').replace('priv-one', 'priv-two')
    .replace('radius-one', 'radius-two').replace('tacacs-one', 'tacacs-two')
    .replace('description original', 'description updated');
  assert.equal((await app.inject({ method: 'POST', url: resultUrl + second.id + '/result',
    headers: agentHeaders, payload: { status: 'success', observedHostKeySha256: fingerprint,
      contentBase64: Buffer.from(changed).toString('base64') } })).statusCode, 200);
  const snapshotId = (db.prepare('SELECT id FROM config_backup_snapshots WHERE job_id = ?')
    .get(second.id) as { id: string }).id;
  const preview = await app.inject({ method: 'GET',
    url: '/api/config-backups/snapshots/' + snapshotId, headers: browserHeaders });
  assert.equal(preview.statusCode, 200);
  for (const secret of ['auth-one', 'auth-two', 'priv-one', 'priv-two', 'radius-one',
    'radius-two', 'tacacs-one', 'tacacs-two']) assert.equal(preview.body.includes(secret), false);
  assert.match(preview.json().redactedContent, /snmpv3 group operatorauth/);
  assert.match(preview.json().diff, /description updated/);
  const raw = await app.inject({ method: 'GET',
    url: '/api/config-backups/snapshots/' + snapshotId + '/raw', headers: browserHeaders });
  assert.equal(raw.body, changed);
  const audit = (await app.inject({ method: 'GET', url: '/api/config-backups/audit',
    headers: browserHeaders })).json().items;
  assert.ok(audit.some((entry: { action: string; targetId: string }) =>
    entry.action === 'snapshot_raw_downloaded' && entry.targetId === targetId));
});

test('Comware wrapped credential data is absent from previews and diffs but preserved in the audited original', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  db.prepare('UPDATE agents SET version = ? WHERE id = ?').run('v0.6.4', 'agent-one');
  const { targetId } = await configure(app, browserHeaders, 'hpe_comware7');
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '');
  db.prepare('UPDATE config_backup_targets SET host_key_sha256 = ? WHERE id = ?').run(fingerprint, targetId);
  const agentHeaders = { authorization: 'Bearer token-one' };
  const jobsUrl = '/api/agents/agent-one/config-backup/jobs';
  const capture = async (content: string) => {
    const claim = await app.inject({ method: 'GET', url: jobsUrl, headers: agentHeaders });
    assert.equal(claim.statusCode, 200, claim.body);
    const [job] = claim.json().jobs;
    assert.equal(job.driver, 'hpe_comware7');
    const result = await app.inject({ method: 'POST', url: `${jobsUrl}/${job.id}/result`, headers: agentHeaders,
      payload: { status: 'success', observedHostKeySha256: fingerprint,
        contentBase64: Buffer.from(content).toString('base64') } });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().changed, true);
    return job.id;
  };
  const configuration = (version: string) => [
    '#', ' version 7.1.045, Release 1000', '#', 'local-user backup class manage',
    ' password hash', `$h$6$hash-${version}`, `wrappedHash-${version}==`, ' service-type ssh',
    '#', 'radius scheme main', ` key authentication cipher inlineCipher-${version}`,
    ` wrappedCipher-${version}==`, '#', 'interface GigabitEthernet1/0/1', ` description ${version}`,
    '#', `snmp-agent usm-user v3 backup authentication-mode sha cipher auth-${version}`,
    `privacyCipher-${version}==`, '#', 'return', '',
  ].join('\n');
  const firstJob = await capture(configuration('original'));
  db.prepare('UPDATE config_backup_snapshots SET captured_at = ? WHERE job_id = ?')
    .run(new Date(Date.now() - 1000).toISOString(), firstJob);
  const changed = configuration('updated');
  const requested = await app.inject({ method: 'POST', url: `/api/config-backups/targets/${targetId}/run`,
    headers: browserHeaders });
  assert.equal(requested.statusCode, 202, requested.body);
  const secondJob = await capture(changed);
  const snapshotId = db.prepare('SELECT id FROM config_backup_snapshots WHERE job_id = ?').get(secondJob)?.id;
  assert.equal(typeof snapshotId, 'string');
  const snapshotUrl = `/api/config-backups/snapshots/${snapshotId}`;
  const preview = await app.inject({ method: 'GET', url: snapshotUrl, headers: browserHeaders });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.doesNotMatch(preview.body, /hash-(?:original|updated)|wrappedHash|inlineCipher|wrappedCipher|auth-(?:original|updated)|privacyCipher/);
  assert.match(preview.json().redactedContent, /service-type ssh[\s\S]*return/);
  assert.match(preview.json().diff, /- description original\n\+ description updated/);
  const raw = await app.inject({ method: 'GET', url: `${snapshotUrl}/raw`, headers: browserHeaders });
  assert.equal(raw.statusCode, 200, raw.body);
  assert.equal(raw.body, changed);
  const audit = (await app.inject({ method: 'GET', url: '/api/config-backups/audit', headers: browserHeaders })).json().items;
  assert.ok(audit.some((entry: { action: string; details: { snapshotId?: string } }) =>
    entry.action === 'snapshot_raw_downloaded' && entry.details.snapshotId === snapshotId));
});

test('unchanged captures deduplicate, failures preserve last good version, and oversize content is refused', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { targetId } = await configure(app, browserHeaders);
  const agentHeaders = { authorization: 'Bearer token-one' };
  const jobUrl = '/api/agents/agent-one/config-backup/jobs?limit=1';
  const resultUrl = '/api/agents/agent-one/config-backup/jobs/';
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 2).toString('base64').replace(/=+$/, '');
  const probe = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  await app.inject({ method: 'POST', url: resultUrl + probe.id + '/result', headers: agentHeaders,
    payload: { status: 'failed', errorCode: 'host_key_untrusted', observedHostKeySha256: fingerprint } });
  await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
    headers: browserHeaders, payload: { hostKeySha256: fingerprint } });
  const first = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  const content = Buffer.from('hostname sw1\ninterface 1\n');
  const success = { status: 'success', observedHostKeySha256: fingerprint,
    contentBase64: content.toString('base64') };
  assert.equal((await app.inject({ method: 'POST', url: resultUrl + first.id + '/result',
    headers: agentHeaders, payload: success })).statusCode, 200);
  await app.inject({ method: 'POST', url: '/api/config-backups/targets/' + targetId + '/run',
    headers: browserHeaders });
  const duplicate = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  const same = await app.inject({ method: 'POST', url: resultUrl + duplicate.id + '/result',
    headers: agentHeaders, payload: success });
  assert.equal(same.json().changed, false);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM config_backup_snapshots').get() as { n: number }).n, 1);
  await app.inject({ method: 'POST', url: '/api/config-backups/targets/' + targetId + '/run',
    headers: browserHeaders });
  const third = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  const oversized = await app.inject({ method: 'POST', url: resultUrl + third.id + '/result',
    headers: agentHeaders, payload: { status: 'success', observedHostKeySha256: fingerprint,
      contentBase64: Buffer.alloc(2 * 1024 * 1024 + 1, 'a').toString('base64') } });
  assert.equal(oversized.statusCode, 413, oversized.body);
  const failed = await app.inject({ method: 'POST', url: resultUrl + third.id + '/result',
    headers: agentHeaders, payload: { status: 'failed', errorCode: 'output_too_large' } });
  assert.equal(failed.statusCode, 200, failed.body);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM config_backup_snapshots').get() as { n: number }).n, 1);
  const state = (await app.inject({ method: 'GET', url: '/api/config-backups?agentId=agent-one',
    headers: browserHeaders })).json().targets[0];
  assert.equal(state.status, 'failed');
  assert.ok(state.lastSuccessAt);
  assert.equal(state.snapshotCount, 1);
});

test('backup admin routes require a named owner and agent jobs stay bound to their own site', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { targetId } = await configure(app, browserHeaders);
  const at = new Date().toISOString();
  db.prepare('INSERT INTO sites (id,tenant_id,name,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run('site-two', DEFAULT_TENANT_ID, 'Site Two', at, at);
  addAgent(db, 'agent-two', 'token-two', DEFAULT_TENANT_ID, 'site-two', '10.1.2.0/24');
  assert.equal((await app.inject({ method: 'GET', url: '/api/config-backups?agentId=agent-one',
    headers: { authorization: 'Bearer test-admin' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET',
    url: '/api/agents/agent-one/config-backup/jobs',
    headers: { authorization: 'Bearer token-two' } })).statusCode, 401);
  const outOfScope = await app.inject({ method: 'POST', url: '/api/config-backups/targets',
    headers: browserHeaders, payload: { agentId: 'agent-one', ip: '10.2.2.4', driver: 'aruba_aoss',
      profileId: (await app.inject({ method: 'GET', url: '/api/config-backups?agentId=agent-one',
        headers: browserHeaders })).json().profiles[0].id } });
  assert.equal(outOfScope.statusCode, 400);
  const crossSite = await app.inject({ method: 'POST', url: '/api/config-backups/targets',
    headers: browserHeaders, payload: { agentId: 'agent-two', ip: '10.1.2.4', driver: 'aruba_aoss',
      profileId: (await app.inject({ method: 'GET', url: '/api/config-backups?agentId=agent-one',
        headers: browserHeaders })).json().profiles[0].id } });
  assert.equal(crossSite.statusCode, 400);
  assert.ok(targetId);
});

test('managed tenant members and ungranted platform admins cannot access config backups', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, serveWeb: false, publicOrigin: 'https://localhost:4100',
    adminToken: 'test-admin', credentialKey: 'k'.repeat(64), authEnv: {}, tenancyMode: 'managed' });
  resources.push({ app, db });
  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
    headers: { origin: 'https://localhost:4100', host: 'localhost:4100', authorization: 'Bearer test-admin' },
    payload: { username: 'platform', password: 'an-adequately-long-password' } });
  assert.equal(setup.statusCode, 201, setup.body);
  const platformCookie = cookie(setup);
  const platformId = String(setup.json().user.id);
  const tenantId = '11111111-1111-1111-1111-111111111111';
  const siteId = '22222222-2222-2222-2222-222222222222';
  const at = new Date().toISOString();
  db.prepare('INSERT INTO tenants (id,slug,name,created_at) VALUES (?,?,?,?)')
    .run(tenantId, 'customer', 'Customer', at);
  db.prepare('INSERT INTO sites (id,tenant_id,name,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run(siteId, tenantId, 'Customer Site', at, at);
  addAgent(db, 'customer-agent', 'customer-token', tenantId, siteId, '10.10.0.0/24');
  const headers = { cookie: platformCookie, origin: 'https://localhost:4100',
    host: 'localhost:4100', 'x-patchnest-tenant-id': tenantId };
  const noGrant = await app.inject({ method: 'GET', url: '/api/config-backups?agentId=customer-agent', headers });
  assert.equal(noGrant.statusCode, 403, noGrant.body);
  db.prepare('INSERT INTO tenant_memberships (tenant_id,user_id,role,created_at) VALUES (?,?,?,?)')
    .run(tenantId, platformId, 'owner', at);
  const allowed = await app.inject({ method: 'GET', url: '/api/config-backups?agentId=customer-agent', headers });
  assert.equal(allowed.statusCode, 200, allowed.body);
  const inviteCode = 'pninv_' + 'm'.repeat(43);
  db.prepare('INSERT INTO tenant_invites (id,tenant_id,code_hash,role,created_at,expires_at) VALUES (?,?,?,?,?,?)')
    .run('member-invite', tenantId, createHash('sha256').update(inviteCode).digest('hex'), 'member',
      at, new Date(Date.now() + 60_000).toISOString());
  const join = await app.inject({ method: 'POST', url: '/api/auth/local/join',
    headers: { origin: 'https://localhost:4100', host: 'localhost:4100' },
    payload: { code: inviteCode, username: 'member', password: 'another-long-password' } });
  assert.equal(join.statusCode, 201, join.body);
  const memberHeaders = { cookie: cookie(join), origin: 'https://localhost:4100',
    host: 'localhost:4100', 'x-patchnest-tenant-id': tenantId };
  assert.equal((await app.inject({ method: 'GET', url: '/api/config-backups?agentId=customer-agent',
    headers: memberHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/config-backups/profiles',
    headers: memberHeaders, payload: { siteId, name: 'Illegal', username: 'admin', authType: 'password',
      password: 'not-for-members' } })).statusCode, 403);
});

test('expired agent leases are audited and cannot overwrite a later capture', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { targetId } = await configure(app, browserHeaders);
  const agentHeaders = { authorization: 'Bearer token-one' };
  const jobUrl = '/api/agents/agent-one/config-backup/jobs?limit=1';
  const first = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  db.prepare('UPDATE config_backup_jobs SET lease_until = ? WHERE id = ?')
    .run('2000-01-01T00:00:00.000Z', first.id);
  const polled = await app.inject({ method: 'GET', url: '/api/config-backups/targets', headers: browserHeaders });
  assert.equal(polled.statusCode, 200, polled.body);
  assert.equal(polled.json().targets[0].status, 'failed');
  assert.equal(polled.json().targets[0].lastErrorCode, 'timeout');
  assert.equal((db.prepare('SELECT state FROM config_backup_jobs WHERE id = ?').get(first.id) as
    { state: string }).state, 'leased');
  assert.equal((await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs.length, 0);
  const expired = db.prepare('SELECT state,error_code FROM config_backup_jobs WHERE id = ?').get(first.id) as
    { state: string; error_code: string };
  assert.equal(expired.state, 'failed');
  assert.equal(expired.error_code, 'timeout');
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 3).toString('base64').replace(/=+$/, '');
  const late = await app.inject({ method: 'POST',
    url: '/api/agents/agent-one/config-backup/jobs/' + first.id + '/result',
    headers: agentHeaders, payload: { status: 'failed', errorCode: 'host_key_untrusted',
      observedHostKeySha256: fingerprint } });
  assert.equal(late.statusCode, 409);
  const audit = (await app.inject({ method: 'GET', url: '/api/config-backups/audit',
    headers: browserHeaders })).json().items;
  assert.ok(audit.some((entry: { action: string }) => entry.action === 'lease_expired'));
  assert.equal((await app.inject({ method: 'GET', url: '/api/config-backups?agentId=agent-one',
    headers: browserHeaders })).json().targets[0].snapshotCount, 0);
  const rerun = await app.inject({ method: 'POST',
    url: '/api/config-backups/targets/' + targetId + '/run', headers: browserHeaders });
  assert.equal(rerun.statusCode, 202);
  const replacement = (await app.inject({ method: 'GET', url: jobUrl, headers: agentHeaders })).json().jobs[0];
  assert.notEqual(replacement.id, first.id);
});

test('target connection, host key, assignment, and pause edits revoke leased jobs', async () => {
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 8).toString('base64').replace(/=+$/, '');
  for (const change of ['driver', 'profile', 'hostKey', 'agent', 'disabled'] as const) {
    const { app, db, browserHeaders } = await privateFixture();
    const { targetId } = await configure(app, browserHeaders);
    const agentHeaders = { authorization: 'Bearer token-one' };
    const jobs = '/api/agents/agent-one/config-backup/jobs?limit=1';
    const resultUrl = '/api/agents/agent-one/config-backup/jobs/';
    const probe = (await app.inject({ method: 'GET', url: jobs, headers: agentHeaders })).json().jobs[0];
    assert.equal((await app.inject({ method: 'POST', url: resultUrl + probe.id + '/result',
      headers: agentHeaders, payload: { status: 'failed', errorCode: 'host_key_untrusted',
        observedHostKeySha256: fingerprint } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
      headers: browserHeaders, payload: { hostKeySha256: fingerprint } })).statusCode, 200);
    const active = (await app.inject({ method: 'GET', url: jobs, headers: agentHeaders })).json().jobs[0];
    assert.ok(active.password, change);
    let update: Record<string, unknown>;
    if (change === 'driver') update = { driver: 'cisco_ios' };
    else if (change === 'profile') {
      const replacement = await app.inject({ method: 'POST', url: '/api/config-backups/profiles',
        headers: browserHeaders, payload: { siteId: DEFAULT_SITE_ID, name: 'Replacement', username: 'backup',
          authType: 'password', password: 'replacement-secret' } });
      assert.equal(replacement.statusCode, 201, replacement.body);
      update = { profileId: replacement.json().id };
    } else if (change === 'hostKey') update = { hostKeySha256: '' };
    else if (change === 'agent') {
      addAgent(db, 'agent-two', 'token-two', DEFAULT_TENANT_ID, DEFAULT_SITE_ID, '10.1.2.0/24');
      update = { agentId: 'agent-two' };
    } else update = { enabled: false };
    const edited = await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
      headers: browserHeaders, payload: update });
    assert.equal(edited.statusCode, 200, `${change}: ${edited.body}`);
    assert.equal(db.prepare('SELECT id FROM config_backup_jobs WHERE id = ?').get(active.id), undefined, change);
    const late = await app.inject({ method: 'POST', url: resultUrl + active.id + '/result',
      headers: agentHeaders, payload: { status: 'success', observedHostKeySha256: fingerprint,
        contentBase64: Buffer.from('hostname stale\ninterface 1\n').toString('base64') } });
    assert.equal(late.statusCode, 404, `${change}: ${late.body}`);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM config_backup_snapshots WHERE target_id = ?')
      .get(targetId) as { n: number }).n, 0, change);
  }
});

test('credential rotation revokes leases and dispatches the new password', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { profileId, targetId } = await configure(app, browserHeaders);
  const agentHeaders = { authorization: 'Bearer token-one' };
  const jobs = '/api/agents/agent-one/config-backup/jobs?limit=1';
  const resultUrl = '/api/agents/agent-one/config-backup/jobs/';
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 9).toString('base64').replace(/=+$/, '');
  const probe = (await app.inject({ method: 'GET', url: jobs, headers: agentHeaders })).json().jobs[0];
  await app.inject({ method: 'POST', url: resultUrl + probe.id + '/result', headers: agentHeaders,
    payload: { status: 'failed', errorCode: 'host_key_untrusted', observedHostKeySha256: fingerprint } });
  await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
    headers: browserHeaders, payload: { hostKeySha256: fingerprint } });
  const old = (await app.inject({ method: 'GET', url: jobs, headers: agentHeaders })).json().jobs[0];
  assert.equal(old.password, ' ssh-password-value ');
  const rotated = await app.inject({ method: 'PATCH', url: '/api/config-backups/profiles/' + profileId,
    headers: browserHeaders, payload: { password: 'rotated-password' } });
  assert.equal(rotated.statusCode, 200, rotated.body);
  assert.equal(db.prepare('SELECT id FROM config_backup_jobs WHERE id = ?').get(old.id), undefined);
  assert.equal((await app.inject({ method: 'POST', url: resultUrl + old.id + '/result',
    headers: agentHeaders, payload: { status: 'success', observedHostKeySha256: fingerprint,
      contentBase64: Buffer.from('hostname stale\ninterface 1\n').toString('base64') } })).statusCode, 404);
  const fresh = (await app.inject({ method: 'GET', url: jobs, headers: agentHeaders })).json().jobs[0];
  assert.equal(fresh.password, 'rotated-password');
  assert.notEqual(fresh.id, old.id);
});

test('changing a backup interval recalculates its next due time from the last attempt', async () => {
  const { app, db, browserHeaders } = await privateFixture();
  const { targetId } = await configure(app, browserHeaders);
  const attempted = new Date(Date.now() - 30 * 60_000).toISOString();
  db.prepare('UPDATE config_backup_targets SET last_attempt_at = ?,next_due_at = ? WHERE id = ?')
    .run(attempted, new Date(Date.now() + 23 * 60 * 60_000).toISOString(), targetId);
  const changed = await app.inject({ method: 'PATCH', url: '/api/config-backups/targets/' + targetId,
    headers: browserHeaders, payload: { intervalMinutes: 120 } });
  assert.equal(changed.statusCode, 200, changed.body);
  const nextDue = Date.parse(changed.json().nextDueAt);
  const expected = Date.parse(attempted) + 120 * 60_000;
  assert.ok(Math.abs(nextDue - expected) < 1000, `${nextDue} should be near ${expected}`);
});
