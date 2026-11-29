import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { openDatabase } from '../dist/db.js';
import { buildServer } from '../dist/server.js';
import { registerAuthRoutes } from '../dist/auth/routes.js';

function cookie(response: { headers: Record<string, unknown> }, name: string): string {
  const header = response.headers['set-cookie'];
  const values = Array.isArray(header) ? header : [header];
  const line = values.find((value) => typeof value === 'string' && value.startsWith(`${name}=`));
  assert.equal(typeof line, 'string');
  return line.split(';', 1)[0];
}

test('fresh local setup has no token prompt, then requires a session', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, serveWeb: false });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/check' })).statusCode, 401);
    const options = (await app.inject({ method: 'GET', url: '/api/auth/options' })).json();
    assert.equal(options.setupRequired, true);
    assert.equal(options.setupTokenRequired, false);
    assert.equal(options.methods.local, false);
    assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/local/setup',
      payload: { username: 'admin', password: 'an-adequately-long-password' } })).statusCode, 403);
    const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
      headers: { host: 'localhost:4100', origin: 'https://localhost:4100' },
      payload: { username: 'admin', password: 'an-adequately-long-password' } });
    assert.equal(setup.statusCode, 201, setup.body);
    assert.equal((await app.inject({ method: 'GET', url: '/api/summary' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/api/summary',
      headers: { cookie: cookie(setup, 'patchnest_session') } })).statusCode, 200);
  } finally { await app.close(); db.close(); }
});

test('session mutation requires an exact local Origin or same-origin fetch metadata', async () => {
  const db = openDatabase(':memory:');
  const app = await buildServer({ db, serveWeb: false });
  try {
    const setup = await app.inject({ method: 'POST', url: '/api/auth/local/setup',
      headers: { host: 'localhost:4100', origin: 'https://localhost:4100' },
      payload: { username: 'admin', password: 'an-adequately-long-password' } });
    const session = cookie(setup, 'patchnest_session');
    const base = { cookie: session, host: 'localhost:4100' };
    assert.equal((await app.inject({ method: 'POST', url: '/api/racks',
      headers: { ...base, origin: 'https://localhost:5173' }, payload: { name: 'Blocked' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/racks',
      headers: base, payload: { name: 'Missing origin' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/racks',
      headers: { ...base, origin: 'https://localhost:4100' }, payload: { name: 'Allowed' } })).statusCode, 201);
  } finally { await app.close(); db.close(); }
});

test('an external-only provider does not force local setup or allow anonymous inventory', async () => {
  const db = openDatabase(':memory:');
  const app = Fastify();
  const auth = registerAuthRoutes(app, { db, publicUrl: 'https://localhost:4100',
    entraProvider: {
      async start() { throw new Error('not used'); },
      async complete() { throw new Error('not used'); },
    },
  });
  app.get('/api/secure-test', async (request) => { await auth.authorizeAdmin(request); return { ok: true }; });
  try {
    const options = (await app.inject({ method: 'GET', url: '/api/auth/options' })).json();
    assert.equal(options.setupRequired, false);
    assert.equal(options.setupAvailable, true);
    assert.equal(options.methods.local, false);
    assert.equal(options.methods.entra, true);
    assert.equal((await app.inject({ method: 'GET', url: '/api/secure-test' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/local/setup',
      payload: { username: 'intruder', password: 'an-adequately-long-password' } })).statusCode, 401);
  } finally { await app.close(); db.close(); }
});
