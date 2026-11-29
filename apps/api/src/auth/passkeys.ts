import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
} from '@simplewebauthn/server';

export interface PasskeyRelyingParty {
  origin: string;
  rpID: string;
}

export interface StoredPasskey extends WebAuthnCredential {
  userId: string;
  deviceType?: 'singleDevice' | 'multiDevice';
  backedUp?: boolean;
}

function checkRelyingParty(rp: PasskeyRelyingParty): string {
  let url: URL;
  try { url = new URL(rp.origin); }
  catch { throw new Error('Invalid passkey origin'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Passkeys require an HTTPS origin or localhost');
  }
  if (rp.rpID !== url.hostname && !url.hostname.endsWith(`.${rp.rpID}`)) {
    throw new Error('Passkey RP ID must match the configured origin');
  }
  return url.origin;
}

/** Persist this random handle with the user and reuse it for all later registrations. */
export function createPasskeyUserHandle(): string {
  return randomBytes(32).toString('base64url');
}

function parseUserHandle(encoded: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{22,86}$/.test(encoded)) throw new Error('Invalid passkey user handle');
  const handle = Buffer.from(encoded, 'base64url');
  if (handle.length < 16 || handle.length > 64 || handle.toString('base64url') !== encoded) {
    throw new Error('Invalid passkey user handle');
  }
  return new Uint8Array(handle);
}

export async function beginPasskeyRegistration(input: {
  rp: PasskeyRelyingParty;
  username: string;
  userHandle: string;
  existing: Pick<StoredPasskey, 'id' | 'transports'>[];
}): Promise<PublicKeyCredentialCreationOptionsJSON> {
  checkRelyingParty(input.rp);
  if (!input.username || input.username.length > 120) throw new Error('Invalid account name');
  return generateRegistrationOptions({
    rpName: 'Patchnest',
    rpID: input.rp.rpID,
    userName: input.username,
    userDisplayName: input.username,
    userID: parseUserHandle(input.userHandle),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: input.existing.map(({ id, transports }) => ({ id, transports })),
    timeout: 60_000,
  });
}

export async function finishPasskeyRegistration(input: {
  rp: PasskeyRelyingParty;
  expectedChallenge: string;
  response: RegistrationResponseJSON;
  userId: string;
}): Promise<StoredPasskey> {
  const origin = checkRelyingParty(input.rp);
  const verified = await verifyRegistrationResponse({
    response: input.response,
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: input.rp.rpID,
    requireUserVerification: true,
  });
  if (!verified.verified || !verified.registrationInfo?.userVerified) throw new Error('Passkey registration was not verified');
  return {
    ...verified.registrationInfo.credential,
    publicKey: new Uint8Array(verified.registrationInfo.credential.publicKey),
    userId: input.userId,
    deviceType: verified.registrationInfo.credentialDeviceType,
    backedUp: verified.registrationInfo.credentialBackedUp,
  };
}

export async function beginPasskeyAuthentication(input: {
  rp: PasskeyRelyingParty;
  passkeys: Pick<StoredPasskey, 'id' | 'transports'>[];
}): Promise<PublicKeyCredentialRequestOptionsJSON> {
  checkRelyingParty(input.rp);
  if (!input.passkeys.length) throw new Error('This account has no passkeys');
  return generateAuthenticationOptions({
    rpID: input.rp.rpID,
    allowCredentials: input.passkeys.map(({ id, transports }) => ({ id, transports })),
    userVerification: 'required',
    timeout: 60_000,
  });
}

export async function finishPasskeyAuthentication(input: {
  rp: PasskeyRelyingParty;
  expectedChallenge: string;
  response: AuthenticationResponseJSON;
  passkey: StoredPasskey;
}): Promise<{ newCounter: number; backedUp: boolean; userVerified: boolean }> {
  const origin = checkRelyingParty(input.rp);
  if (input.response.id !== input.passkey.id) throw new Error('Passkey does not belong to this account');
  const verified = await verifyAuthenticationResponse({
    response: input.response,
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: input.rp.rpID,
    credential: {
      id: input.passkey.id,
      publicKey: new Uint8Array(input.passkey.publicKey),
      counter: input.passkey.counter,
      transports: input.passkey.transports,
    },
    requireUserVerification: true,
  });
  if (!verified.verified || !verified.authenticationInfo.userVerified) throw new Error('Passkey authentication was not verified');
  return {
    newCounter: verified.authenticationInfo.newCounter,
    backedUp: verified.authenticationInfo.credentialBackedUp,
    userVerified: verified.authenticationInfo.userVerified,
  };
}
