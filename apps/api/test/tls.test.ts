import assert from 'node:assert/strict';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { DEFAULT_TENANT_ID, openDatabase } from '../dist/db.js';
import { buildServer } from '../dist/server.js';
import { TlsManager } from '../dist/tls.js';
import selfsigned from 'selfsigned';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function fixture(origin = 'https://127.0.0.1:4100', tenancyMode: 'private' | 'managed' = 'private') {
  const dir = mkdtempSync(join(tmpdir(), 'patchnest-tls-test-'));
  const manager = await TlsManager.create({ publicOrigin: origin, dir, acmeHttpPort: 0,
    acmeHttpHost: '127.0.0.1' });
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, publicOrigin: origin, adminToken: 'test-admin', tlsManager: manager,
    tenancyMode, serveWeb: false });
  cleanup.push(async () => { await app.close(); await manager.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  return { app, manager, dir, cert: readFileSync(join(dir, config.certFile), 'utf8'),
    key: readFileSync(join(dir, config.keyFile), 'utf8') };
}

function requestWith(client: typeof http | typeof https, options: http.RequestOptions, payload?: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const request = client.request(options, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: response.headers }));
    });
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

test('the live API accepts verified HTTPS and does not serve plaintext HTTP', async () => {
  const { app, cert } = await fixture();
  const tlsErrors: string[] = [];
  app.server.on('tlsClientError', (error: NodeJS.ErrnoException) => tlsErrors.push(error.code ?? ''));
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = Number(new URL(address).port);
  const response = await requestWith(https, { hostname: '127.0.0.1', port, path: '/api/health', ca: cert });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).status, 'ok');
  await assert.rejects(requestWith(http, { hostname: '127.0.0.1', port, path: '/api/health' }));
  assert.ok(tlsErrors.includes('ERR_SSL_HTTP_REQUEST'));
});

test('live HTTPS sign-out clears the cookie and revokes the session', async () => {
  const { app, cert } = await fixture();
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = Number(new URL(address).port);
  const origin = 'https://127.0.0.1:4100';
  const base = { hostname: '127.0.0.1', port, ca: cert };
  const payload = JSON.stringify({ username: 'admin', password: 'a very strong password', token: 'test-admin' });
  const setup = await requestWith(https, { ...base, path: '/api/auth/local/setup', method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, payload);
  assert.equal(setup.status, 201, setup.body);
  const sessionCookie = setup.headers['set-cookie']?.find((line) => line.startsWith('patchnest_session='))?.split(';', 1)[0];
  assert.ok(sessionCookie);
  const logout = await requestWith(https, { ...base, path: '/api/auth/logout', method: 'POST',
    headers: { Origin: origin, Cookie: sessionCookie } });
  assert.equal(logout.status, 200, logout.body);
  assert.deepEqual(JSON.parse(logout.body), { ok: true });
  assert.equal(logout.headers['set-cookie']?.length, 1);
  assert.ok(logout.headers['set-cookie']?.some((line) => line.startsWith('patchnest_session=') && line.includes('Max-Age=0')));
  const revoked = await requestWith(https, { ...base, path: '/api/auth/check',
    headers: { Cookie: sessionCookie } });
  assert.equal(revoked.status, 401);

  const loginPayload = JSON.stringify({ username: 'admin', password: 'a very strong password' });
  const login = await requestWith(https, { ...base, path: '/api/auth/local/login', method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(loginPayload) } }, loginPayload);
  assert.equal(login.status, 200, login.body);
  const secondSession = login.headers['set-cookie']?.find((line) => line.startsWith('patchnest_session='))?.split(';', 1)[0];
  assert.ok(secondSession);
  const logoutWithFlow = await requestWith(https, { ...base, path: '/api/auth/logout', method: 'POST',
    headers: { Origin: origin, Cookie: `${secondSession}; patchnest_totp=transient-flow` } });
  assert.equal(logoutWithFlow.status, 200, logoutWithFlow.body);
  assert.equal(logoutWithFlow.headers['set-cookie']?.length, 2, JSON.stringify(logoutWithFlow.headers['set-cookie']));
  assert.ok(logoutWithFlow.headers['set-cookie']?.some((line) => line.startsWith('patchnest_totp=') && line.includes('Max-Age=0')));
});

test('TLS settings require a platform administrator and reject a mismatched key', async () => {
  const { app, manager, cert, key } = await fixture();
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = Number(new URL(address).port);
  assert.equal((await requestWith(https, { hostname: '127.0.0.1', port, path: '/api/health', ca: cert })).status, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/server/tls' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/settings/tls/certificate' })).statusCode, 401);
  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
    headers: { origin: 'https://127.0.0.1:4100' },
    payload: { username: 'platform-admin', password: 'a very strong password', token: 'test-admin' } });
  assert.equal(setup.statusCode, 201);
  const cookie = String(setup.headers['set-cookie']).split(';')[0];
  const headers = { cookie, origin: 'https://127.0.0.1:4100' };
  const status = await app.inject({ method: 'GET', url: '/api/server/tls', headers });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().mode, 'self-signed');
  assert.equal(JSON.stringify(status.json()).includes(key), false);
  const trust = await app.inject({ method: 'GET', url: '/api/settings/tls/trust', headers });
  assert.equal(trust.statusCode, 200);
  assert.equal(trust.json().downloadUrl, '/api/settings/tls/certificate');
  const downloaded = await app.inject({ method: 'GET', url: '/api/settings/tls/certificate', headers });
  assert.equal(downloaded.statusCode, 200);
  assert.equal(downloaded.headers['cache-control'], 'no-store');
  assert.match(String(downloaded.headers['content-disposition']), /^attachment; filename="patchnest-server-cert\.pem"$/);
  assert.match(downloaded.body, /^-----BEGIN CERTIFICATE-----/);
  assert.doesNotMatch(downloaded.body, /PRIVATE KEY/);
  assert.equal(new X509Certificate(downloaded.body).fingerprint256, status.json().certificate.fingerprint256);
  const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const rejected = await app.inject({ method: 'PUT', url: '/api/server/tls', headers,
    payload: { mode: 'manual', certificatePem: cert, privateKeyPem: wrongKey } });
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.json().error, /does not match/);
  const rotated = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], { algorithm: 'sha256' });
  const saved = await app.inject({ method: 'PUT', url: '/api/server/tls', headers,
    payload: { mode: 'manual', certificatePem: rotated.cert, privateKeyPem: rotated.private } });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().mode, 'manual');
  assert.notEqual(manager.status().certificate.fingerprint256, status.json().certificate.fingerprint256);
  assert.equal((await requestWith(https, { hostname: '127.0.0.1', port, path: '/api/health', ca: rotated.cert })).status, 200);
});

test('Let’s Encrypt requires explicit agreement before starting issuance', async () => {
  const origin = 'https://patchnest.example.com';
  const { app, manager } = await fixture(origin);
  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup', headers: { origin },
    payload: { username: 'platform-admin', password: 'a very strong password', token: 'test-admin' } });
  assert.equal(setup.statusCode, 201);
  const headers = { origin, cookie: String(setup.headers['set-cookie']).split(';')[0] };
  for (const termsAgreed of [undefined, false]) {
    const rejected = await app.inject({ method: 'PUT', url: '/api/server/tls', headers,
      payload: { mode: 'letsencrypt', domain: 'patchnest.example.com', email: 'admin@example.com', termsAgreed } });
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.json().error, /subscriber terms/);
  }
  const mismatch = await app.inject({ method: 'PUT', url: '/api/server/tls', headers,
    payload: { mode: 'letsencrypt', domain: 'other.example.com', email: 'admin@example.com', termsAgreed: true } });
  assert.equal(mismatch.statusCode, 400);
  assert.match(mismatch.json().error, /must match PATCHNEST_PUBLIC_ORIGIN/);
  assert.equal(manager.status().mode, 'self-signed');
});

test('pending Let’s Encrypt issuance preserves the active certificate mode across restart', async () => {
  const origin = 'https://patchnest.example.com';
  const { app, manager, dir } = await fixture(origin);
  let finishIssue!: () => void;
  const heldIssue = new Promise<void>((resolve) => { finishIssue = resolve; });
  (manager as any).issueCertificate = () => heldIssue;
  const pending = await manager.configureLetsEncrypt('patchnest.example.com', 'admin@example.com', true);
  assert.equal(pending.mode, 'letsencrypt');
  assert.equal(pending.activeMode, 'self-signed');
  assert.equal(pending.letsEncrypt.status, 'pending');

  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup', headers: { origin },
    payload: { username: 'platform-admin', password: 'a very strong password', token: 'test-admin' } });
  assert.equal(setup.statusCode, 201);
  const headers = { origin, cookie: String(setup.headers['set-cookie']).split(';')[0] };
  const trust = await app.inject({ method: 'GET', url: '/api/settings/tls/trust', headers });
  assert.equal(trust.statusCode, 200);
  assert.equal(trust.json().mode, 'letsencrypt');
  assert.equal(trust.json().activeMode, 'self-signed');

  const restarted = await TlsManager.create({ publicOrigin: origin, dir, acmeHttpPort: 0 });
  assert.equal(restarted.status().mode, 'letsencrypt');
  assert.equal(restarted.status().activeMode, 'self-signed');
  assert.equal(restarted.status().certificate.fingerprint256, pending.certificate.fingerprint256);
  await restarted.close();
  finishIssue();
  await (manager as any).renewal;
});

test('a managed workspace member cannot read or change server-wide TLS settings', async () => {
  const origin = 'https://127.0.0.1:4100';
  const { app } = await fixture(origin, 'managed');
  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup', headers: { origin },
    payload: { username: 'platform-admin', password: 'a very strong password', token: 'test-admin' } });
  assert.equal(setup.statusCode, 201);
  const adminHeaders = { origin, cookie: String(setup.headers['set-cookie']).split(';')[0] };
  const invite = await app.inject({ method: 'POST', url: `/api/tenants/${DEFAULT_TENANT_ID}/invites`,
    headers: adminHeaders, payload: { role: 'member' } });
  assert.equal(invite.statusCode, 201);
  const joined = await app.inject({ method: 'POST', url: '/api/auth/local/join', headers: { origin },
    payload: { code: invite.json().code, username: 'workspace-member', password: 'another strong password' } });
  assert.equal(joined.statusCode, 201);
  const memberHeaders = { origin, cookie: String(joined.headers['set-cookie']).split(';')[0] };
  assert.equal((await app.inject({ method: 'GET', url: '/api/server/tls', headers: memberHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/settings/tls/trust', headers: memberHeaders })).statusCode, 200);
  const memberDownload = await app.inject({ method: 'GET', url: '/api/settings/tls/certificate', headers: memberHeaders });
  assert.equal(memberDownload.statusCode, 200);
  assert.match(memberDownload.body, /^-----BEGIN CERTIFICATE-----/);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/server/tls', headers: memberHeaders,
    payload: { mode: 'letsencrypt', domain: 'example.com', email: 'member@example.com', termsAgreed: true } })).statusCode, 403);
});

test('self-signed bootstrap rotates when the configured origin changes', async () => {
  const { dir, manager } = await fixture();
  const oldFingerprint = manager.status().certificate.fingerprint256;
  const migrated = await TlsManager.create({ publicOrigin: 'https://patchnest.example.com', dir });
  assert.notEqual(migrated.status().certificate.fingerprint256, oldFingerprint);
  assert.deepEqual(migrated.status().certificate.dnsNames, ['patchnest.example.com']);
  await migrated.close();
});

test('the HTTP-01 listener serves challenge tokens and redirects GET only', async () => {
  const { manager } = await fixture('https://patchnest.example.com');
  await (manager as any).ensureChallengeServer();
  (manager as any).challenges.set('challenge_123', 'proof-value');
  const address = (manager as any).challengeServer.address();
  const port = address.port as number;
  const challenge = await requestWith(http, { hostname: '127.0.0.1', port,
    path: '/.well-known/acme-challenge/challenge_123' });
  assert.equal(challenge.status, 200);
  assert.equal(challenge.body, 'proof-value');
  const redirect = await requestWith(http, { hostname: '127.0.0.1', port, path: '/api/health' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.location, 'https://patchnest.example.com/api/health');
  const rejected = await requestWith(http, { hostname: '127.0.0.1', port, path: '/api/auth/local/login', method: 'POST' });
  assert.equal(rejected.status, 400);
});
