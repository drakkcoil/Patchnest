import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  createPasskeyUserHandle,
  finishPasskeyAuthentication,
} from '../src/auth/passkeys.ts';

const rp = { origin: 'https://patchnest.example', rpID: 'patchnest.example' };

test('passkey options bind to a stable binary user handle and require user verification', async () => {
  const userHandle = createPasskeyUserHandle();
  const registration = await beginPasskeyRegistration({ rp, username: 'admin', userHandle, existing: [] });
  assert.equal(registration.rp.id, rp.rpID);
  assert.equal(registration.user.id, userHandle);
  assert.equal(registration.authenticatorSelection?.residentKey, 'required');
  assert.equal(registration.authenticatorSelection?.userVerification, 'required');
  const authentication = await beginPasskeyAuthentication({
    rp,
    passkeys: [{ id: 'credential-id', transports: ['internal'] }],
  });
  assert.equal(authentication.rpId, rp.rpID);
  assert.equal(authentication.userVerification, 'required');
  assert.equal(authentication.allowCredentials?.[0]?.id, 'credential-id');
});

test('passkey helpers reject unsafe origins and mismatched credentials', async () => {
  const userHandle = createPasskeyUserHandle();
  await assert.rejects(beginPasskeyRegistration({
    rp: { origin: 'http://patchnest.example', rpID: 'patchnest.example' },
    username: 'admin', userHandle, existing: [],
  }));
  await assert.rejects(beginPasskeyRegistration({
    rp: { origin: 'http://localhost:4100', rpID: 'localhost' },
    username: 'admin', userHandle, existing: [],
  }));
  await assert.rejects(beginPasskeyAuthentication({ rp, passkeys: [] }));
  await assert.rejects(finishPasskeyAuthentication({
    rp,
    expectedChallenge: 'challenge',
    response: { id: 'a-different-credential' } as AuthenticationResponseJSON,
    passkey: { id: 'credential-id', userId: 'user-1', publicKey: new Uint8Array(), counter: 0 },
  }));
});
