import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { openDatabase, type PatchnestDatabase } from '../dist/db.js';
import { buildServer } from '../dist/server.js';
import { totpCode } from '../dist/auth/local.js';

const resources: Array<{ app: FastifyInstance; db: PatchnestDatabase }> = [];
async function fixture() {
  const db = openDatabase(':memory:');
  const app = await buildServer({
    db, adminToken: 'test-admin', bootstrapKey: 'test-bootstrap',
    credentialKey: 'test-credential-key-is-at-least-thirty-two-bytes',
    publicOrigin: 'https://localhost:4100', serveWeb: false,
  });
  resources.push({ app, db });
  return { app, db };
}
afterEach(async () => {
  while (resources.length) {
    const { app, db } = resources.pop()!;
    await app.close();
    db.close();
  }
});

function cookie(response: { headers: Record<string, unknown> }, name: string): string {
  const values = response.headers['set-cookie'];
  const lines = Array.isArray(values) ? values : [values];
  const line = lines.find((value) => typeof value === 'string' && value.startsWith(`${name}=`));
  assert.equal(typeof line, 'string', `Missing ${name} cookie`);
  return line.split(';', 1)[0];
}

test('local setup replaces the administrator token with a revocable browser session', async () => {
  const { app } = await fixture();
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/check' })).statusCode, 401);
  const noToken = await app.inject({
    method: 'POST', url: '/api/auth/local/setup',
    payload: { username: 'admin', password: 'a-long-private-password' },
  });
  assert.equal(noToken.statusCode, 401);

  const setup = await app.inject({
    method: 'POST', url: '/api/auth/local/setup', headers: { authorization: 'Bearer test-admin' },
    payload: { username: 'admin', password: 'a-long-private-password' },
  });
  assert.ok(setup.statusCode === 200 || setup.statusCode === 201, setup.body);
  const session = cookie(setup, 'patchnest_session');
  assert.match(String(setup.headers['set-cookie']), /HttpOnly/);
  assert.match(String(setup.headers['set-cookie']), /SameSite=Lax/);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary', headers: { cookie: session } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary', headers: { authorization: 'Bearer test-admin' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/local/setup', headers: { authorization: 'Bearer test-admin' },
    payload: { username: 'intruder', password: 'another-long-password' } })).statusCode, 403);

  const crossOrigin = await app.inject({
    method: 'POST', url: '/api/racks', headers: { cookie: session, origin: 'https://attacker.example' }, payload: { name: 'Injected' },
  });
  assert.equal(crossOrigin.statusCode, 403);
  const noOrigin = await app.inject({
    method: 'POST', url: '/api/racks', headers: { cookie: session }, payload: { name: 'No origin' },
  });
  assert.equal(noOrigin.statusCode, 403);

  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: session, origin: 'https://localhost:4100' } });
  assert.equal(logout.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary', headers: { cookie: session } })).statusCode, 401);
});

test('agent activity accepts the enrolled token after browser account setup', async () => {
  const { app } = await fixture();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
    headers: { authorization: 'Bearer test-admin' },
    payload: { username: 'admin', password: 'a-long-private-password' } });
  assert.equal(setup.statusCode, 201, setup.body);
  const session = cookie(setup, 'patchnest_session');
  const registered = await app.inject({ method: 'POST', url: '/api/agents/register',
    headers: { 'x-bootstrap-key': 'test-bootstrap' },
    payload: { name: 'probe', hostname: 'probe-1', platform: 'windows' } });
  assert.equal(registered.statusCode, 201, registered.body);
  const { agentId, token } = registered.json();
  const path = `/api/agents/${agentId}/events`;
  assert.equal((await app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${token}` },
    payload: { events: [{ at: new Date().toISOString(), level: 'info', code: 'scan_started', message: 'Scan started.' }] } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 401);
  const events = await app.inject({ method: 'GET', url: path, headers: { cookie: session } });
  assert.equal(events.statusCode, 200);
  assert.equal(events.json().items[0].code, 'scan_started');
});

test('local account settings update profile and rotate password without losing the current session', async () => {
  const { app } = await fixture();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
    headers: { authorization: 'Bearer test-admin' },
    payload: { username: 'admin', password: 'a-long-private-password' } });
  assert.equal(setup.statusCode, 201, setup.body);
  const session = cookie(setup, 'patchnest_session');
  const origin = 'https://localhost:4100';
  assert.match(String(setup.headers['set-cookie']), /Secure/);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/auth/profile',
    headers: { cookie: session }, payload: { displayName: 'Alex', email: 'alex@example.com' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/auth/profile',
    headers: { cookie: session, origin }, payload: { displayName: 'Alex', email: 'not-an-email' } })).statusCode, 400);
  const profile = await app.inject({ method: 'PATCH', url: '/api/auth/profile',
    headers: { cookie: session, origin }, payload: { displayName: 'Alex', email: 'Alex@Example.com' } });
  assert.equal(profile.statusCode, 200, profile.body);
  assert.equal(profile.json().user.displayName, 'Alex');
  assert.equal(profile.json().user.email, 'alex@example.com');
  const otherLogin = await app.inject({ method: 'POST', url: '/api/auth/local/login',
    headers: { origin }, payload: { username: 'admin', password: 'a-long-private-password' } });
  assert.equal(otherLogin.statusCode, 200, otherLogin.body);
  const otherSession = cookie(otherLogin, 'patchnest_session');
  const wrong = await app.inject({ method: 'POST', url: '/api/auth/local/password',
    headers: { cookie: session, origin },
    payload: { currentPassword: 'wrong-password', newPassword: 'a-new-long-private-password' } });
  assert.equal(wrong.statusCode, 401, wrong.body);
  const changed = await app.inject({ method: 'POST', url: '/api/auth/local/password',
    headers: { cookie: session, origin },
    payload: { currentPassword: 'a-long-private-password', newPassword: 'a-new-long-private-password' } });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/check', headers: { cookie: session } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/check', headers: { cookie: otherSession } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/local/login', headers: { origin },
    payload: { username: 'admin', password: 'a-long-private-password' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/local/login', headers: { origin },
    payload: { username: 'admin', password: 'a-new-long-private-password' } })).statusCode, 200);
});

test('TOTP enrollment gates password login and recovery codes are one use', async () => {
  const { app } = await fixture();
  const setup = await app.inject({
    method: 'POST', url: '/api/auth/local/setup', headers: { authorization: 'Bearer test-admin' },
    payload: { username: 'admin', password: 'a-long-private-password' },
  });
  assert.ok(setup.statusCode === 200 || setup.statusCode === 201, setup.body);
  const session = cookie(setup, 'patchnest_session');
  const begin = await app.inject({ method: 'POST', url: '/api/auth/local/totp/begin', headers: { cookie: session, origin: 'https://localhost:4100' } });
  assert.equal(begin.statusCode, 200, begin.body);
  const { secret, otpauthUri } = begin.json();
  assert.equal(typeof secret, 'string');
  assert.match(otpauthUri, /^otpauth:\/\/totp\//);
  const confirm = await app.inject({ method: 'POST', url: '/api/auth/local/totp/confirm',
    headers: { cookie: `${session}; ${cookie(begin, 'patchnest_totp')}`, origin: 'https://localhost:4100' },
    payload: { code: totpCode(secret) } });
  assert.equal(confirm.statusCode, 200, confirm.body);
  const recoveryCode = confirm.json().recoveryCodes[0] as string;
  assert.equal(typeof recoveryCode, 'string');
  await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: session, origin: 'https://localhost:4100' } });

  const login = await app.inject({ method: 'POST', url: '/api/auth/local/login', headers: { origin: 'https://localhost:4100' },
    payload: { username: 'admin', password: 'a-long-private-password' } });
  assert.equal(login.statusCode, 200, login.body);
  assert.equal(login.json().mfaRequired, true);
  const pending = cookie(login, 'patchnest_mfa');
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary', headers: { cookie: pending } })).statusCode, 401);
  const finish = await app.inject({ method: 'POST', url: '/api/auth/local/mfa',
    headers: { cookie: pending, origin: 'https://localhost:4100' }, payload: { code: recoveryCode } });
  assert.equal(finish.statusCode, 200, finish.body);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary', headers: { cookie: cookie(finish, 'patchnest_session') } })).statusCode, 200);

  const secondLogin = await app.inject({ method: 'POST', url: '/api/auth/local/login', headers: { origin: 'https://localhost:4100' },
    payload: { username: 'admin', password: 'a-long-private-password' } });
  const reused = await app.inject({ method: 'POST', url: '/api/auth/local/mfa',
    headers: { cookie: cookie(secondLogin, 'patchnest_mfa'), origin: 'https://localhost:4100' }, payload: { code: recoveryCode } });
  assert.equal(reused.statusCode, 401);
});

test('Entra-only installations offer provider sign-in without retaining bearer access', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({
    db, adminToken: 'test-admin', publicOrigin: 'https://patchnest.example', serveWeb: false,
    authEnv: {
      PATCHNEST_ENTRA_TENANT_ID: '11111111-1111-1111-1111-111111111111',
      PATCHNEST_ENTRA_CLIENT_ID: '22222222-2222-2222-2222-222222222222',
      PATCHNEST_ENTRA_CLIENT_SECRET: 'a-long-app-client-secret',
      PATCHNEST_ENTRA_ALLOWED_OBJECT_IDS: '33333333-3333-3333-3333-333333333333',
    },
  });
  resources.push({ app, db });
  const options = (await app.inject({ method: 'GET', url: '/api/auth/options' })).json();
  assert.equal(options.methods.entra, true);
  assert.equal(options.methods.local, false);
  assert.equal(options.setupRequired, false);
  assert.equal(options.setupAvailable, true);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary',
    headers: { authorization: 'Bearer test-admin' } })).statusCode, 401);
});

test('Entra callback consumes a browser-bound flow before issuing a session', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({
    db, adminToken: 'test-admin', publicOrigin: 'https://patchnest.example', serveWeb: false,
    authEnv: {}, ldapConfig: null,
    entraProvider: {
      async start() {
        return {
          authorizationUrl: 'https://login.microsoftonline.com/mock',
          transaction: { state: 'test-state', nonce: 'test-nonce', codeVerifier: 'v'.repeat(43), expiresAt: Date.now() + 60_000 },
        };
      },
      async complete(query, transaction) {
        assert.equal(new URLSearchParams(query).get('state'), transaction.state);
        assert.equal(new URLSearchParams(query).get('code'), 'test-code');
        return {
          subject: 'entra:tenant:user', tenantId: 'tenant', objectId: 'user',
          displayName: 'Entra Admin', email: 'admin@example.com',
        };
      },
    },
  });
  resources.push({ app, db });
  const begin = await app.inject({ method: 'GET', url: '/api/auth/entra/start' });
  assert.equal(begin.statusCode, 302);
  assert.equal(begin.headers.location, 'https://login.microsoftonline.com/mock');
  const flowCookie = cookie(begin, 'patchnest_entra');
  const callbackUrl = '/api/auth/entra/callback?state=test-state&code=test-code';
  assert.equal((await app.inject({ method: 'GET', url: callbackUrl })).statusCode, 401);
  const complete = await app.inject({ method: 'GET', url: callbackUrl, headers: { cookie: flowCookie } });
  assert.equal(complete.statusCode, 302, complete.body);
  assert.equal(complete.headers.location, 'https://patchnest.example/');
  assert.match(String(complete.headers['set-cookie']), /Secure/);
  assert.equal((await app.inject({ method: 'GET', url: callbackUrl, headers: { cookie: flowCookie } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary',
    headers: { cookie: cookie(complete, 'patchnest_session') } })).statusCode, 200);
});

test('LDAP group-approved sign-in creates a session while bad credentials stay generic', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({
    db, adminToken: 'test-admin', publicOrigin: 'https://patchnest.example', serveWeb: false,
    authEnv: {},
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
  resources.push({ app, db });
  const bad = await app.inject({ method: 'POST', url: '/api/auth/ldap/login',
    headers: { origin: 'https://patchnest.example' }, payload: { username: 'alice', password: 'wrong-password' } });
  assert.equal(bad.statusCode, 401);
  assert.equal(bad.json().error, 'Invalid username or password');
  const good = await app.inject({ method: 'POST', url: '/api/auth/ldap/login',
    headers: { origin: 'https://patchnest.example' }, payload: { username: 'alice', password: 'correct-password' } });
  assert.equal(good.statusCode, 200, good.body);
  assert.equal(good.json().user.provider, 'ldap');
  assert.equal((await app.inject({ method: 'GET', url: '/api/summary',
    headers: { cookie: cookie(good, 'patchnest_session') } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/auth/profile',
    headers: { cookie: cookie(good, 'patchnest_session'), origin: 'https://patchnest.example' },
    payload: { displayName: 'Changed locally' } })).statusCode, 403);
});
