import { timingSafeEqual } from 'node:crypto';
import * as oidc from 'openid-client';

const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const transactionLifetimeMs = 10 * 60 * 1000;

export interface EntraOptions {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  allowedObjectIds: string[];
}

export interface EntraTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  expiresAt: number;
}

export interface EntraChallenge {
  authorizationUrl: string;
  transaction: EntraTransaction;
}

export interface EntraIdentity {
  subject: string;
  tenantId: string;
  objectId: string;
  displayName: string;
  email: string | null;
}

export interface EntraProvider {
  start(): Promise<EntraChallenge>;
  complete(callbackQuery: string | URLSearchParams, transaction: EntraTransaction): Promise<EntraIdentity>;
}

function cleanGuid(value: string, name: string): string {
  if (typeof value !== 'string' || !guid.test(value)) throw new Error(`${name} must be a GUID`);
  return value.toLowerCase();
}

function cleanRedirectUri(value: string): string {
  let uri: URL;
  try { uri = new URL(value); }
  catch { throw new Error('Entra redirectUri must be an absolute URL'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(uri.hostname);
  if ((uri.protocol !== 'https:' && !(local && uri.protocol === 'http:')) ||
      uri.username || uri.password || uri.search || uri.hash || !uri.hostname) {
    throw new Error('Entra redirectUri must be an HTTPS URL without credentials, query, or fragment');
  }
  if (value.length > 2048) throw new Error('Entra redirectUri is too long');
  return uri.href;
}

function equalSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cleanQuery(value: string | URLSearchParams): URLSearchParams {
  if (typeof value === 'string' && (value.length > 8192 || value.includes('#'))) {
    throw new Error('Invalid Entra callback query');
  }
  const query = value instanceof URLSearchParams ? new URLSearchParams(value) :
    new URLSearchParams(value.startsWith('?') ? value.slice(1) : value);
  if (query.toString().length > 8192 || query.getAll('state').length !== 1 ||
      query.getAll('code').length !== 1 || query.has('error')) {
    throw new Error('Invalid Entra callback parameters');
  }
  return query;
}

function claimString(claims: Record<string, unknown>, key: string): string | null {
  const value = claims[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Only configure this provider with a single tenant and explicit user object IDs.
 * The caller must persist each transaction for one use and bind it to the browser
 * with a short-lived HttpOnly SameSite=Lax cookie before redirecting to Entra.
 */
export function createEntraProvider(options: EntraOptions): EntraProvider {
  const tenantId = cleanGuid(options.tenantId, 'Entra tenantId');
  const clientId = cleanGuid(options.clientId, 'Entra clientId');
  if (typeof options.clientSecret !== 'string' || options.clientSecret.length < 8 ||
      options.clientSecret.length > 2048) throw new Error('Entra clientSecret is invalid');
  const redirectUri = cleanRedirectUri(options.redirectUri);
  if (!Array.isArray(options.allowedObjectIds) || options.allowedObjectIds.length === 0 ||
      options.allowedObjectIds.length > 1000) {
    throw new Error('Entra allowedObjectIds must contain at least one user object ID');
  }
  const allowedObjectIds = new Set(options.allowedObjectIds.map((id) => cleanGuid(id, 'Entra allowed object ID')));
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  let configuration: Promise<oidc.Configuration> | undefined;
  const getConfiguration = () => {
    configuration ??= oidc.discovery(new URL(issuer), clientId, options.clientSecret,
      undefined, { timeout: 8 }).catch((error: unknown) => {
      configuration = undefined;
      throw error;
    });
    return configuration;
  };

  return {
    async start(): Promise<EntraChallenge> {
      const config = await getConfiguration();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
      const authorizationUrl = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: 'openid profile email',
        response_mode: 'query',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      return {
        authorizationUrl: authorizationUrl.href,
        transaction: { state, nonce, codeVerifier, expiresAt: Date.now() + transactionLifetimeMs },
      };
    },

    async complete(callbackQuery: string | URLSearchParams, transaction: EntraTransaction): Promise<EntraIdentity> {
      if (!transaction || !Number.isFinite(transaction.expiresAt) || transaction.expiresAt <= Date.now() ||
          typeof transaction.state !== 'string' || typeof transaction.nonce !== 'string' ||
          typeof transaction.codeVerifier !== 'string' || transaction.codeVerifier.length < 32) {
        throw new Error('Entra sign-in transaction expired or invalid');
      }
      const query = cleanQuery(callbackQuery);
      if (!equalSecret(query.get('state') ?? '', transaction.state)) {
        throw new Error('Entra sign-in state mismatch');
      }
      const config = await getConfiguration();
      // Rebuild from the configured URI; never use a Host header or caller URL.
      const callback = new URL(redirectUri);
      callback.search = query.toString();
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.codeVerifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims() as Record<string, unknown> | undefined;
      if (!claims) throw new Error('Entra did not return an ID token');
      const claimTenant = claimString(claims, 'tid');
      const claimObject = claimString(claims, 'oid');
      if (!claimTenant || !guid.test(claimTenant) || claimTenant.toLowerCase() !== tenantId ||
          !claimObject || !guid.test(claimObject) || !allowedObjectIds.has(claimObject.toLowerCase())) {
        throw new Error('Entra account is not allowed to access Patchnest');
      }
      // openid-client verifies the ID token signature, issuer, audience, nonce,
      // and lifetime. Keep this explicit tenant check as an additional boundary.
      if (claimString(claims, 'iss') !== issuer) throw new Error('Unexpected Entra token issuer');
      const objectId = claimObject.toLowerCase();
      const displayName = claimString(claims, 'name') ??
        claimString(claims, 'preferred_username') ?? 'Entra user';
      const email = claimString(claims, 'email');
      return {
        subject: `entra:${tenantId}:${objectId}`,
        tenantId,
        objectId,
        displayName: displayName.slice(0, 200),
        email: email?.slice(0, 320) ?? null,
      };
    },
  };
}
