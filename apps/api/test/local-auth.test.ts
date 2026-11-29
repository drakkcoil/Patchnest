import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  hashRecoveryCode,
  openTotpSecret,
  sealTotpSecret,
  totpCode,
  totpUri,
  verifyPassword,
  verifyRecoveryCode,
  verifyTotpCode,
} from '../src/auth/local.ts';

test('password hashes use random salts and reject wrong passwords', async () => {
  const password = 'a long unique password 123!';
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  assert.notEqual(first, second);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword('wrong password 123!', first), false);
  assert.equal(await verifyPassword(password, 'malformed'), false);
  await assert.rejects(hashPassword('too short'));
});

test('TOTP follows RFC 6238 and rejects replayed counters', () => {
  // RFC 6238 SHA-1 test secret and the T=59s expected 8-digit code.
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totpCode(secret, 59_000, 8), '94287082');
  const step = verifyTotpCode(secret, '287082', -1, 59_000);
  assert.equal(step, 1);
  assert.equal(verifyTotpCode(secret, '287082', step!, 59_000), null);
  assert.equal(verifyTotpCode(secret, '000000', -1, 59_000), null);
  const generated = generateTotpSecret();
  assert.match(generated, /^[A-Z2-7]{32}$/);
  assert.match(totpUri(generated, 'admin@example.test'), /^otpauth:\/\/totp\//);
});

test('TOTP secrets are encrypted and recovery codes are one-time ready', () => {
  const secret = generateTotpSecret();
  const key = 'a-very-long-independent-credential-key-for-this-test';
  const sealed = sealTotpSecret(secret, key);
  assert.notEqual(sealed, secret);
  assert.equal(openTotpSecret(sealed, key), secret);
  assert.throws(() => openTotpSecret(sealed, 'another-very-long-independent-credential-key'));
  const { codes, hashes } = generateRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  assert.equal(hashes[0], hashRecoveryCode(codes[0]));
  assert.equal(verifyRecoveryCode(codes[0], hashes[0]), true);
  assert.equal(verifyRecoveryCode(codes[1], hashes[0]), false);
  assert.equal(verifyRecoveryCode('invalid', hashes[0]), false);
});
