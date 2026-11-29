import assert from 'node:assert/strict';
import test from 'node:test';
import { createEntraProvider, type EntraOptions } from '../dist/auth/entra.js';

const options: EntraOptions = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  clientId: '22222222-2222-4222-8222-222222222222',
  clientSecret: 'long-test-secret',
  redirectUri: 'https://patchnest.example/api/auth/entra/callback',
  allowedObjectIds: ['33333333-3333-4333-8333-333333333333'],
};

test('Entra configuration requires one tenant and explicit allowed user IDs', () => {
  assert.throws(() => createEntraProvider({ ...options, tenantId: 'common' }), /tenantId/);
  assert.throws(() => createEntraProvider({ ...options, allowedObjectIds: [] }), /allowedObjectIds/);
  assert.throws(() => createEntraProvider({ ...options, allowedObjectIds: ['all'] }), /allowed object ID/);
  assert.throws(() => createEntraProvider({ ...options, redirectUri: 'http://patchnest.example/callback' }), /HTTPS/);
  assert.throws(() => createEntraProvider({ ...options, redirectUri: 'http://localhost/callback' }), /HTTPS/);
  assert.throws(() => createEntraProvider({ ...options, redirectUri: 'https://patchnest.example/callback?next=evil' }), /HTTPS/);
  assert.doesNotThrow(() => createEntraProvider(options));
});

test('Entra callback rejects expired, duplicated, and mismatched state before code exchange', async () => {
  const provider = createEntraProvider(options);
  const transaction = {
    state: 'expected-state', nonce: 'expected-nonce', codeVerifier: 'x'.repeat(43),
    expiresAt: Date.now() + 60_000,
  };
  await assert.rejects(provider.complete('state=wrong&code=code', transaction), /state mismatch/);
  await assert.rejects(provider.complete('state=expected-state&state=other&code=code', transaction), /callback parameters/);
  await assert.rejects(provider.complete('state=expected-state&code=code', { ...transaction, expiresAt: 0 }), /expired or invalid/);
});
