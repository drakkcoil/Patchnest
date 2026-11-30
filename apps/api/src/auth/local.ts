import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import qrcode from 'qrcode-generator';

const passwordParameters = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const passwordKeyBytes = 64;
const passwordSaltBytes = 16;
const totpAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const totpPeriodMs = 30_000;
const totpDigits = 6;
const recoveryCodeCount = 10;

function derivePasswordKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, passwordKeyBytes, passwordParameters, (error, derived) => {
      if (error) reject(error);
      else resolve(derived as Buffer);
    });
  });
}

function validPassword(password: string): boolean {
  return typeof password === 'string' && password.length >= 12 && password.length <= 1024 &&
    Buffer.byteLength(password, 'utf8') <= 1024 && !password.includes('\0');
}

/** A versioned, self-contained scrypt hash. Passwords are never normalized or trimmed. */
export async function hashPassword(password: string): Promise<string> {
  if (!validPassword(password)) throw new Error('Password must be 12 to 1024 characters');
  const salt = randomBytes(passwordSaltBytes);
  const hash = await derivePasswordKey(password, salt);
  return `scrypt-v1:${passwordParameters.N}:${passwordParameters.r}:${passwordParameters.p}:${salt.toString('base64url')}:${hash.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  if (typeof password !== 'string' || !validPassword(password) || typeof encoded !== 'string') return false;
  const match = /^scrypt-v1:32768:8:1:([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{86})$/.exec(encoded);
  if (!match) return false;
  const salt = Buffer.from(match[1], 'base64url');
  const wanted = Buffer.from(match[2], 'base64url');
  if (salt.length !== passwordSaltBytes || wanted.length !== passwordKeyBytes) return false;
  const actual = await derivePasswordKey(password, salt);
  return timingSafeEqual(actual, wanted);
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += totpAlphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) output += totpAlphabet[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(value: string): Buffer {
  if (!/^[A-Z2-7]{32}$/.test(value)) throw new Error('Invalid TOTP secret');
  let bits = 0;
  let accumulator = 0;
  const output: number[] = [];
  for (const character of value) {
    accumulator = (accumulator << 5) | totpAlphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      output.push((accumulator >>> (bits - 8)) & 255);
      bits -= 8;
      accumulator &= (1 << bits) - 1;
    }
  }
  if (output.length !== 20 || bits !== 0) throw new Error('Invalid TOTP secret');
  return Buffer.from(output);
}

/** RFC 6238-compatible 160-bit secret for common authenticator apps. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpUri(secret: string, accountName: string): string {
  base32Decode(secret);
  if (typeof accountName !== 'string' || !accountName.trim()) throw new Error('Account name is required');
  const url = new URL(`otpauth://totp/${encodeURIComponent(`Patchnest:${accountName}`)}`);
  url.searchParams.set('secret', secret);
  url.searchParams.set('issuer', 'Patchnest');
  url.searchParams.set('algorithm', 'SHA1');
  url.searchParams.set('digits', String(totpDigits));
  url.searchParams.set('period', '30');
  return url.toString();
}

export function totpQrCode(uri: string): string {
  const code = qrcode(0, 'M');
  code.addData(uri);
  code.make();
  const svg = code.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

export function totpCode(secret: string, atMs = Date.now(), digits = totpDigits): string {
  if (!Number.isSafeInteger(atMs) || atMs < 0 || !Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error('Invalid TOTP parameters');
  }
  const counter = Math.floor(atMs / totpPeriodMs);
  const input = Buffer.alloc(8);
  input.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secret)).update(input).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = (digest.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits);
  return String(binary).padStart(digits, '0');
}

/** Returns the accepted 30-second counter; callers must persist it atomically to reject replays. */
export function verifyTotpCode(secret: string, code: string, lastUsedStep = -1, nowMs = Date.now()): number | null {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !Number.isSafeInteger(nowMs) || nowMs < 0) return null;
  if (!Number.isSafeInteger(lastUsedStep)) return null;
  const current = Math.floor(nowMs / totpPeriodMs);
  const supplied = Buffer.from(code, 'ascii');
  let accepted: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    if (step <= lastUsedStep || step < 0) continue;
    const expected = Buffer.from(totpCode(secret, step * totpPeriodMs), 'ascii');
    if (timingSafeEqual(supplied, expected)) accepted = Math.max(accepted ?? -1, step);
  }
  return accepted;
}

function mfaEncryptionKey(credentialKey: string): Buffer {
  if (typeof credentialKey !== 'string' || credentialKey.length < 32) {
    throw new Error('PATCHNEST_CREDENTIAL_KEY must be at least 32 characters for local MFA');
  }
  return createHash('sha256').update('patchnest-local-totp-v1\0').update(credentialKey).digest();
}

export function sealTotpSecret(secret: string, credentialKey: string): string {
  base32Decode(secret);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', mfaEncryptionKey(credentialKey), nonce);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `v1.${nonce.toString('base64url')}.${ciphertext.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}`;
}

export function openTotpSecret(sealed: string, credentialKey: string): string {
  const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(sealed);
  if (!match) throw new Error('Invalid encrypted TOTP secret');
  const nonce = Buffer.from(match[1], 'base64url');
  const ciphertext = Buffer.from(match[2], 'base64url');
  const tag = Buffer.from(match[3], 'base64url');
  if (nonce.length !== 12 || tag.length !== 16 || ciphertext.length !== 32) {
    throw new Error('Invalid encrypted TOTP secret');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', mfaEncryptionKey(credentialKey), nonce);
    decipher.setAuthTag(tag);
    const secret = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    base32Decode(secret);
    return secret;
  } catch {
    throw new Error('Could not decrypt TOTP secret; check PATCHNEST_CREDENTIAL_KEY');
  }
}

function normalizeRecoveryCode(code: string): string | null {
  if (typeof code !== 'string') return null;
  const normalized = code.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-F0-9]{32}$/.test(normalized) ? normalized : null;
}

export function hashRecoveryCode(code: string): string {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) throw new Error('Invalid recovery code');
  return createHash('sha256').update('patchnest-recovery-v1\0').update(normalized, 'ascii').digest('hex');
}

export function generateRecoveryCodes(count = recoveryCodeCount): { codes: string[]; hashes: string[] } {
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error('Invalid recovery code count');
  const codes = Array.from({ length: count }, () => randomBytes(16).toString('hex').toUpperCase().match(/.{4}/g)!.join('-'));
  return { codes, hashes: codes.map(hashRecoveryCode) };
}

export function verifyRecoveryCode(code: string, storedHash: string): boolean {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized || typeof storedHash !== 'string' || !/^[a-f0-9]{64}$/.test(storedHash)) return false;
  const actual = Buffer.from(hashRecoveryCode(normalized), 'hex');
  return timingSafeEqual(actual, Buffer.from(storedHash, 'hex'));
}
