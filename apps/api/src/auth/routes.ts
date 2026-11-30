import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DEFAULT_TENANT_ID, type PatchnestDatabase } from '../db.js';
import {
  generateRecoveryCodes, generateTotpSecret, hashPassword, hashRecoveryCode,
  openTotpSecret, sealTotpSecret, totpQrCode, totpUri, verifyPassword, verifyTotpCode,
} from './local.js';
import { createEntraProvider, type EntraProvider, type EntraTransaction } from './entra.js';
import { authenticateLdap, readLdapConfig, type LdapConfig, type LdapIdentity } from './ldap.js';
import {
  beginPasskeyAuthentication, beginPasskeyRegistration, createPasskeyUserHandle,
  finishPasskeyAuthentication, finishPasskeyRegistration,
  type PasskeyRelyingParty, type StoredPasskey,
} from './passkeys.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

type Row = Record<string, unknown>;
type SqlValue = string | number | bigint | null | Uint8Array;
type FlowKind = 'mfa' | 'totp' | 'passkey-registration' | 'passkey-authentication' | 'entra';

export interface AuthUser {
  id: string;
  provider: 'local' | 'ldap' | 'entra';
  displayName: string;
  username: string;
  email: string | null;
  mfaEnabled: boolean;
  isPlatformAdmin: boolean;
}

export interface AuthService {
  authorizeAdmin(request: FastifyRequest): Promise<void>;
  currentUser(request: FastifyRequest): Promise<AuthUser | null>;
}

export interface AuthRouteOptions {
  db: PatchnestDatabase;
  adminToken?: string;
  credentialKey?: string;
  /** Exact HTTPS public origin, e.g. https://patchnest.example. */
  publicUrl?: string;
  allowLegacyBearer?: boolean;
  env?: NodeJS.ProcessEnv;
  entraProvider?: EntraProvider;
  ldapConfig?: LdapConfig | null;
  ldapAuthenticator?: (config: LdapConfig, username: string, password: string) => Promise<LdapIdentity | null>;
}

class AuthError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

const now = () => new Date().toISOString();
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const flowLifetimeMs = 10 * 60 * 1000;
const passkeyFlowLifetimeMs = 5 * 60 * 1000;
const loginWindowMs = 15 * 60 * 1000;
const loginAttempts = 12;
const opaquePattern = /^[A-Za-z0-9_-]{43}$/;
const flowCookies: Record<FlowKind, string> = {
  mfa: 'patchnest_mfa',
  totp: 'patchnest_totp',
  'passkey-registration': 'patchnest_passkey_registration',
  'passkey-authentication': 'patchnest_passkey_authentication',
  entra: 'patchnest_entra',
};

function fail(message: string, statusCode = 400): never { throw new AuthError(message, statusCode); }
function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('A JSON object is required');
  return value as Row;
}
function string(value: unknown, name: string, max: number, trim = true): string {
  if (typeof value !== 'string') return fail(`${name} must be a string`);
  const result = trim ? value.trim() : value;
  if (!result || result.length > max) return fail(`${name} is required and must be at most ${max} characters`);
  return result;
}
function get(db: PatchnestDatabase, sql: string, ...values: SqlValue[]): Row | undefined {
  return db.prepare(sql).get(...values) as Row | undefined;
}
function all(db: PatchnestDatabase, sql: string, ...values: SqlValue[]): Row[] {
  return db.prepare(sql).all(...values) as Row[];
}
function run(db: PatchnestDatabase, sql: string, ...values: SqlValue[]): number {
  return Number(db.prepare(sql).run(...values).changes);
}
function hashOpaque(raw: string): string {
  return createHash('sha256').update('patchnest-auth-v1\0').update(raw, 'ascii').digest('hex');
}
function secretEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}
function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : null;
}
function readCookie(request: FastifyRequest, name: string): string | null {
  const header = request.headers.cookie;
  if (!header || header.length > 8192) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}
function appendCookie(reply: FastifyReply, cookie: string): void {
  // Fastify appends Set-Cookie headers itself. Re-sending existing values duplicates them.
  reply.header('Set-Cookie', cookie);
}
function writeCookie(reply: FastifyReply, name: string, value: string, maxAge: number, secure: boolean, path: string): void {
  appendCookie(reply, `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
}
function clearCookie(reply: FastifyReply, name: string, secure: boolean, path: string): void {
  writeCookie(reply, name, '', 0, secure, path);
}
function localUsername(value: unknown): { username: string; folded: string } {
  const username = string(value, 'username', 64);
  if (username.length < 3 || !/^[A-Za-z0-9._@+-]+$/.test(username)) {
    fail('username must be 3–64 letters, numbers, or . _ @ + -');
  }
  return { username, folded: username.toLowerCase() };
}
function parsePublicOrigin(value: string | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return fail('PATCHNEST_PUBLIC_ORIGIN must be an absolute origin'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    fail('PATCHNEST_PUBLIC_ORIGIN must be an HTTPS origin with no path, query, or credentials');
  }
  return url.origin;
}
function localHost(host: string): boolean {
  return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
}
function toUser(row: Row): AuthUser {
  return {
    id: String(row.id), provider: row.provider as AuthUser['provider'],
    displayName: String(row.display_name), username: String(row.username),
    email: row.email === null || row.email === undefined ? null : String(row.email),
    mfaEnabled: Boolean(row.totp_secret_ciphertext),
    isPlatformAdmin: Boolean(row.is_platform_admin),
  };
}
function readEntraProvider(env: NodeJS.ProcessEnv, publicOrigin: string | null): EntraProvider | null {
  const prefix = 'PATCHNEST_ENTRA_';
  const configured = Object.entries(env).some(([key, value]) => key.startsWith(prefix) && Boolean(value?.trim()));
  if (!configured) return null;
  const tenantId = env.PATCHNEST_ENTRA_TENANT_ID?.trim();
  const clientId = env.PATCHNEST_ENTRA_CLIENT_ID?.trim();
  const clientSecret = env.PATCHNEST_ENTRA_CLIENT_SECRET;
  const allowedObjectIds = env.PATCHNEST_ENTRA_ALLOWED_OBJECT_IDS?.split(',').map((id) => id.trim()).filter(Boolean);
  if (!publicOrigin || !tenantId || !clientId || !clientSecret || !allowedObjectIds?.length) {
    fail('Entra sign-in requires PATCHNEST_PUBLIC_ORIGIN, TENANT_ID, CLIENT_ID, CLIENT_SECRET, and ALLOWED_OBJECT_IDS', 503);
  }
  return createEntraProvider({
    tenantId, clientId, clientSecret,
    redirectUri: `${publicOrigin}/api/auth/entra/callback`, allowedObjectIds,
  });
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRouteOptions): AuthService {
  const db = options.db;
  const adminToken = options.adminToken || undefined;
  const credentialKey = options.credentialKey || undefined;
  const publicOrigin = parsePublicOrigin(options.publicUrl);
  const env = options.env ?? process.env;
  const tenancyMode = env.PATCHNEST_TENANCY_MODE || 'private';
  if (!['private', 'managed'].includes(tenancyMode)) fail('PATCHNEST_TENANCY_MODE must be private or managed', 503);
  const ldapConfig = options.ldapConfig === undefined ? readLdapConfig(env) : options.ldapConfig;
  const ldapAuthenticator = options.ldapAuthenticator ?? authenticateLdap;
  const entra = options.entraProvider ?? readEntraProvider(env, publicOrigin);
  const dummyHash = hashPassword('this-is-a-not-real-patchnest-password');
  const attempts = new Map<string, number[]>();

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/auth/')) reply.header('Cache-Control', 'no-store');
  });

  function setupRequired(): boolean {
    return Number(get(db, 'SELECT COUNT(*) AS n FROM local_credentials')?.n ?? 0) === 0;
  }
  function secureCookie(_request: FastifyRequest): boolean {
    return true;
  }
  function acceptedOrigin(request: FastifyRequest): string | null {
    const origin = request.headers.origin;
    if (!origin || Array.isArray(origin)) return null;
    if (publicOrigin) return origin === publicOrigin ? origin : null;
    const host = request.headers.host;
    if (!host || !localHost(host)) return null;
    return origin === `https://${host}` ? origin : null;
  }
  function validateOrigin(request: FastifyRequest, requireProof = false): void {
    if (request.headers['sec-fetch-site'] === 'cross-site') fail('Cross-origin request rejected', 403);
    if (request.headers.origin && !acceptedOrigin(request)) fail('Cross-origin request rejected', 403);
    if (requireProof && !request.headers.origin && request.headers['sec-fetch-site'] !== 'same-origin') {
      fail('Origin is required for a session mutation', 403);
    }
  }
  function passkeyRp(request: FastifyRequest): PasskeyRelyingParty {
    const origin = publicOrigin ?? acceptedOrigin(request);
    if (!origin) return fail('Passkeys require a configured HTTPS public origin', 503);
    return { origin, rpID: new URL(origin).hostname };
  }
  function sessionFor(request: FastifyRequest): { user: AuthUser; hash: string; method: string } | null {
    const raw = readCookie(request, 'patchnest_session');
    if (!raw || !opaquePattern.test(raw)) return null;
    const hash = hashOpaque(raw);
    const row = get(db, `SELECT u.*, c.totp_secret_ciphertext, s.auth_method, s.last_seen_at
      FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id
      LEFT JOIN local_credentials c ON c.user_id = u.id
      WHERE s.id_hash = ? AND s.expires_at > ?`, hash, now());
    if (!row) return null;
    if (Date.now() - Date.parse(String(row.last_seen_at)) > 5 * 60 * 1000) {
      run(db, 'UPDATE auth_sessions SET last_seen_at = ? WHERE id_hash = ?', now(), hash);
    }
    return { user: toUser(row), hash, method: String(row.auth_method) };
  }
  function legacyAllowed(request: FastifyRequest): boolean {
    if (!adminToken || ((!setupRequired() || ldapConfig || entra) && !options.allowLegacyBearer)) return false;
    const token = bearer(request);
    return Boolean(token && secretEqual(token, adminToken));
  }
  function openLocalDevelopment(): boolean {
    return !adminToken && setupRequired() && !ldapConfig && !entra;
  }
  function requireSession(request: FastifyRequest): { user: AuthUser; hash: string; method: string } {
    const session = sessionFor(request);
    if (!session) return fail('Authentication required', 401);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) validateOrigin(request, true);
    else validateOrigin(request);
    return session;
  }
  function requireLocalSession(request: FastifyRequest): { user: AuthUser; hash: string; method: string } {
    const session = requireSession(request);
    if (session.user.provider !== 'local') fail('A local account is required', 403);
    return session;
  }
  function issueSession(reply: FastifyReply, request: FastifyRequest, userId: string, method: string): AuthUser {
    const token = randomBytes(32).toString('base64url');
    const timestamp = now();
    const previous = readCookie(request, 'patchnest_session');
    if (previous && opaquePattern.test(previous)) run(db, 'DELETE FROM auth_sessions WHERE id_hash = ?', hashOpaque(previous));
    run(db, 'DELETE FROM auth_sessions WHERE expires_at <= ?', timestamp);
    run(db, `INSERT INTO auth_sessions (id_hash,user_id,auth_method,created_at,expires_at,last_seen_at)
      VALUES (?,?,?,?,?,?)`, hashOpaque(token), userId, method, timestamp,
      new Date(Date.now() + sessionLifetimeMs).toISOString(), timestamp);
    run(db, 'UPDATE auth_users SET last_login_at = ? WHERE id = ?', timestamp, userId);
    writeCookie(reply, 'patchnest_session', token, Math.floor(sessionLifetimeMs / 1000), secureCookie(request), '/api');
    const row = get(db, `SELECT u.*, c.totp_secret_ciphertext FROM auth_users u
      LEFT JOIN local_credentials c ON c.user_id = u.id WHERE u.id = ?`, userId);
    return toUser(row!);
  }
  function createFlow(reply: FastifyReply, request: FastifyRequest, kind: FlowKind,
    userId: string | null, sessionHash: string | null, payload: Row, lifetimeMs = flowLifetimeMs): void {
    const token = randomBytes(32).toString('base64url');
    const timestamp = now();
    run(db, 'DELETE FROM auth_flows WHERE expires_at <= ?', timestamp);
    run(db, `INSERT INTO auth_flows (id_hash,kind,user_id,session_id_hash,payload_json,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?)`, hashOpaque(token), kind, userId, sessionHash,
      JSON.stringify(payload), timestamp, new Date(Date.now() + lifetimeMs).toISOString());
    writeCookie(reply, flowCookies[kind], token, Math.floor(lifetimeMs / 1000), secureCookie(request), '/api/auth');
  }
  function readFlow(request: FastifyRequest, kind: FlowKind, sessionHash?: string): { hash: string; row: Row; payload: Row } {
    const token = readCookie(request, flowCookies[kind]);
    if (!token || !opaquePattern.test(token)) return fail('Authentication flow expired', 401);
    const hash = hashOpaque(token);
    const row = get(db, 'SELECT * FROM auth_flows WHERE id_hash = ? AND kind = ? AND expires_at > ?', hash, kind, now());
    if (!row || (sessionHash !== undefined && row.session_id_hash !== sessionHash)) return fail('Authentication flow expired', 401);
    let payload: Row;
    try { payload = object(JSON.parse(String(row.payload_json))); }
    catch { return fail('Authentication flow expired', 401); }
    return { hash, row, payload };
  }
  function consumeFlow(reply: FastifyReply, request: FastifyRequest, kind: FlowKind, hash: string): void {
    if (run(db, 'DELETE FROM auth_flows WHERE id_hash = ?', hash) !== 1) fail('Authentication flow expired', 401);
    clearCookie(reply, flowCookies[kind], secureCookie(request), '/api/auth');
  }
  /** After a password sign-in finishes with one second factor, drop the other one it offered. */
  function dropOtherSecondFactor(reply: FastifyReply, request: FastifyRequest, userId: string,
    used: 'mfa' | 'passkey-authentication'): void {
    const other = used === 'mfa' ? 'passkey-authentication' : 'mfa';
    run(db, 'DELETE FROM auth_flows WHERE user_id = ? AND kind = ?', userId, other);
    if (readCookie(request, flowCookies[other]) !== null) clearCookie(reply, flowCookies[other], secureCookie(request), '/api/auth');
  }
  function rateKey(request: FastifyRequest, account: string, method: string): string {
    return `${method}:${request.ip}:${account.toLowerCase()}`;
  }
  function checkRate(key: string): void {
    const cutoff = Date.now() - loginWindowMs;
    const recent = (attempts.get(key) ?? []).filter((time) => time > cutoff);
    if (recent.length >= loginAttempts) fail('Too many sign-in attempts; try later', 429);
    attempts.set(key, recent);
    if (attempts.size > 5000) for (const [entry, values] of attempts) {
      if (values.every((time) => time <= cutoff)) attempts.delete(entry);
    }
  }
  function recordFailure(key: string): void { attempts.set(key, [...(attempts.get(key) ?? []), Date.now()]); }
  function clearFailures(key: string): void { attempts.delete(key); }
  function userForProvider(provider: AuthUser['provider'], subject: string,
    username: string, displayName: string, email: string | null): string {
    const id = randomUUID();
    const timestamp = now();
    run(db, `INSERT INTO auth_users (id,provider,subject,username,display_name,email,created_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider,subject) DO UPDATE SET username=excluded.username,
      display_name=excluded.display_name,email=excluded.email`,
      id, provider, subject, username, displayName, email, timestamp);
    const row = get(db, 'SELECT id FROM auth_users WHERE provider = ? AND subject = ?', provider, subject);
    if (tenancyMode === 'private') {
      run(db, `INSERT OR IGNORE INTO tenant_memberships (user_id,tenant_id,role,created_at)
        VALUES (?,?,'owner',?)`, String(row!.id), DEFAULT_TENANT_ID, timestamp);
    }
    return String(row!.id);
  }

  const auth: AuthService = {
    async authorizeAdmin(request) {
      if (sessionFor(request)) { if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) validateOrigin(request, true); return; }
      if (legacyAllowed(request) || openLocalDevelopment()) return;
      fail('Authentication required', 401);
    },
    async currentUser(request) { return sessionFor(request)?.user ?? null; },
  };

  app.get('/api/auth/options', async (request) => {
    const user = sessionFor(request)?.user ?? null;
    const passkeyCount = Number(get(db, 'SELECT COUNT(*) AS n FROM auth_passkeys')?.n ?? 0);
    const authenticated = Boolean(user || legacyAllowed(request));
    return {
      methods: { local: !setupRequired(), ldap: Boolean(ldapConfig), entra: Boolean(entra), passkeys: passkeyCount > 0 },
      setupRequired: setupRequired() && (tenancyMode === 'managed' || (!ldapConfig && !entra)),
      setupAvailable: setupRequired(), setupTokenRequired: Boolean(adminToken), authenticated, user,
      inviteJoinAvailable: tenancyMode === 'managed',
    };
  });
  app.get('/api/auth/check', async (request) => {
    const user = sessionFor(request)?.user ?? null;
    if (!user && !legacyAllowed(request)) fail('Authentication required', 401);
    return { authenticated: true, required: true, user };
  });

  app.patch('/api/auth/profile', async (request) => {
    const session = requireLocalSession(request);
    const input = object(request.body);
    const displayName = string(input.displayName, 'displayName', 120);
    let email: string | null = null;
    if (input.email !== undefined && input.email !== null && input.email !== '') {
      email = string(input.email, 'email', 254).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('email must be a valid email address');
    }
    run(db, 'UPDATE auth_users SET display_name = ?, email = ? WHERE id = ?', displayName, email, session.user.id);
    const row = get(db, `SELECT u.*, c.totp_secret_ciphertext FROM auth_users u
      LEFT JOIN local_credentials c ON c.user_id = u.id WHERE u.id = ?`, session.user.id);
    return { user: toUser(row!) };
  });

  app.post('/api/auth/local/password', async (request) => {
    const session = requireLocalSession(request);
    const input = object(request.body);
    const currentPassword = string(input.currentPassword, 'currentPassword', 1024, false);
    const newPassword = string(input.newPassword, 'newPassword', 1024, false);
    const key = rateKey(request, session.user.id, 'password-change');
    checkRate(key);
    const row = get(db, 'SELECT password_hash FROM local_credentials WHERE user_id = ?', session.user.id);
    if (!row || !await verifyPassword(currentPassword, String(row.password_hash))) {
      recordFailure(key);
      fail('Current password is incorrect', 401);
    }
    if (currentPassword === newPassword) fail('Choose a different password');
    let passwordHash: string;
    try { passwordHash = await hashPassword(newPassword); }
    catch { return fail('Password must be 12 to 1024 characters'); }
    if (run(db, 'UPDATE local_credentials SET password_hash = ? WHERE user_id = ? AND password_hash = ?',
      passwordHash, session.user.id, String(row.password_hash)) !== 1) fail('Password changed in another session', 409);
    run(db, 'DELETE FROM auth_sessions WHERE user_id = ? AND id_hash <> ?', session.user.id, session.hash);
    run(db, 'DELETE FROM auth_flows WHERE user_id = ?', session.user.id);
    clearFailures(key);
    return { ok: true };
  });

  app.post('/api/auth/local/setup', async (request, reply) => {
    if (!setupRequired()) fail('Initial setup has already been completed', 403);
    const input = object(request.body);
    const supplied = bearer(request) ?? (typeof input.token === 'string' ? input.token : null);
    if (adminToken && (!supplied || !secretEqual(supplied, adminToken))) fail('Invalid administrator token', 401);
    if (!adminToken && (ldapConfig || entra)) {
      if (!sessionFor(request)) fail('Authentication required', 401);
    }
    validateOrigin(request, !adminToken);
    const { username, folded } = localUsername(input.username);
    const password = string(input.password, 'password', 1024, false);
    let passwordHash: string;
    try { passwordHash = await hashPassword(password); }
    catch { return fail('Password must be 12 to 1024 characters'); }
    const userId = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!setupRequired()) fail('Initial setup has already been completed', 403);
      const timestamp = now();
      run(db, `INSERT INTO auth_users
        (id,provider,subject,username,display_name,email,passkey_user_handle,created_at,is_platform_admin)
        VALUES (?,'local',?,?,?,?,?,?,1)`, userId, folded, username, username, null,
        createPasskeyUserHandle(), timestamp);
      run(db, 'INSERT INTO local_credentials (user_id,username_fold,password_hash) VALUES (?,?,?)',
        userId, folded, passwordHash);
      run(db, `INSERT INTO tenant_memberships (user_id,tenant_id,role,created_at)
        VALUES (?,?,'owner',?)`, userId, DEFAULT_TENANT_ID, timestamp);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const user = issueSession(reply, request, userId, 'password');
    reply.code(201);
    return { user };
  });

  function inviteHash(code: unknown): string {
    if (typeof code !== 'string' || !/^pninv_[A-Za-z0-9_-]{43}$/.test(code)) {
      fail('Invitation is invalid or expired', 400);
    }
    return createHash('sha256').update(code, 'utf8').digest('hex');
  }
  function activeInvite(codeHash: string): Row {
    const invite = get(db, `SELECT id,tenant_id,role FROM tenant_invites
      WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`, codeHash, now());
    if (!invite) fail('Invitation is invalid or expired', 400);
    return invite;
  }

  app.post('/api/auth/invites/accept', async (request) => {
    const session = requireSession(request);
    const codeHash = inviteHash(object(request.body).code);
    db.exec('BEGIN IMMEDIATE');
    try {
      const invite = activeInvite(codeHash);
      if (get(db, 'SELECT 1 FROM tenant_memberships WHERE user_id = ? AND tenant_id = ?',
        session.user.id, String(invite.tenant_id))) fail('You already belong to this workspace', 409);
      const timestamp = now();
      run(db, `INSERT INTO tenant_memberships (user_id,tenant_id,role,created_at) VALUES (?,?,?,?)`,
        session.user.id, String(invite.tenant_id), String(invite.role), timestamp);
      if (run(db, `UPDATE tenant_invites SET used_at = ?, used_by = ?
        WHERE id = ? AND used_at IS NULL`, timestamp, session.user.id, String(invite.id)) !== 1) {
        fail('Invitation is invalid or expired', 400);
      }
      db.exec('COMMIT');
      return { tenantId: invite.tenant_id, role: invite.role };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  });

  app.post('/api/auth/local/join', async (request, reply) => {
    if (tenancyMode !== 'managed') fail('Invitations are not enabled for this server', 404);
    validateOrigin(request, true);
    const input = object(request.body);
    const codeHash = inviteHash(input.code);
    const invite = activeInvite(codeHash);
    const { username, folded } = localUsername(input.username);
    const key = rateKey(request, folded, 'join');
    checkRate(key);
    const password = string(input.password, 'password', 1024, false);
    let passwordHash: string;
    try { passwordHash = await hashPassword(password); }
    catch { return fail('Password must be 12 to 1024 characters'); }
    const userId = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = activeInvite(codeHash);
      if (current.id !== invite.id) fail('Invitation is invalid or expired', 400);
      const timestamp = now();
      run(db, `INSERT INTO auth_users
        (id,provider,subject,username,display_name,email,passkey_user_handle,created_at)
        VALUES (?,'local',?,?,?,?,?,?)`, userId, folded, username, username, null,
        createPasskeyUserHandle(), timestamp);
      run(db, 'INSERT INTO local_credentials (user_id,username_fold,password_hash) VALUES (?,?,?)',
        userId, folded, passwordHash);
      run(db, `INSERT INTO tenant_memberships (user_id,tenant_id,role,created_at) VALUES (?,?,?,?)`,
        userId, String(current.tenant_id), String(current.role), timestamp);
      if (run(db, `UPDATE tenant_invites SET used_at = ?, used_by = ?
        WHERE id = ? AND used_at IS NULL`, timestamp, userId, String(current.id)) !== 1) {
        fail('Invitation is invalid or expired', 400);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    clearFailures(key);
    reply.code(201);
    return { user: issueSession(reply, request, userId, 'password'), tenantId: invite.tenant_id };
  });

  app.post('/api/auth/local/login', async (request, reply) => {
    validateOrigin(request);
    const input = object(request.body);
    const { folded } = localUsername(input.username);
    const password = string(input.password, 'password', 1024, false);
    const key = rateKey(request, folded, 'local');
    checkRate(key);
    const row = get(db, `SELECT u.id, c.password_hash, c.totp_secret_ciphertext FROM local_credentials c
      JOIN auth_users u ON u.id = c.user_id WHERE c.username_fold = ?`, folded);
    const valid = row ? await verifyPassword(password, String(row.password_hash)) :
      await verifyPassword(password, await dummyHash);
    if (!valid) { recordFailure(key); return fail('Invalid username or password', 401); }
    clearFailures(key);
    const userId = String(row!.id);
    const mfaAvailable = Boolean(row!.totp_secret_ciphertext);
    const passkeys = passkeysFor(userId);
    if (passkeys.length) {
      let rp: PasskeyRelyingParty | null = null;
      try { rp = passkeyRp(request); } catch (error) { if (!mfaAvailable) throw error; }
      if (rp) {
        const optionsJSON = await beginPasskeyAuthentication({
          rp, passkeys: passkeys.map(({ id, transports }) => ({ id, transports })),
        });
        createFlow(reply, request, 'passkey-authentication', userId, null, {
          challenge: optionsJSON.challenge, origin: rp.origin,
          credentialIds: passkeys.map((item) => item.id), afterPassword: true,
        }, passkeyFlowLifetimeMs);
        // An authenticator app code or recovery code still works when the passkey is not at hand.
        if (mfaAvailable) createFlow(reply, request, 'mfa', userId, null, {});
        return { passkeyRequired: true, optionsJSON, mfaAvailable };
      }
    }
    if (mfaAvailable) {
      createFlow(reply, request, 'mfa', userId, null, {});
      return { mfaRequired: true };
    }
    return { user: issueSession(reply, request, userId, 'password') };
  });

  app.post('/api/auth/local/mfa', async (request, reply) => {
    validateOrigin(request, true);
    const flow = readFlow(request, 'mfa');
    const key = rateKey(request, String(flow.row.user_id), 'mfa');
    checkRate(key);
    const code = string(object(request.body).code, 'code', 100);
    const row = get(db, 'SELECT totp_secret_ciphertext, totp_last_step FROM local_credentials WHERE user_id = ?', String(flow.row.user_id));
    if (!row?.totp_secret_ciphertext || !credentialKey) fail('MFA is unavailable', 503);
    let secret: string;
    try { secret = openTotpSecret(String(row.totp_secret_ciphertext), credentialKey); }
    catch { return fail('MFA is unavailable', 503); }
    const step = /^\d{6}$/.test(code) ? verifyTotpCode(secret, code, Number(row.totp_last_step ?? -1)) : null;
    let recoveryHash: string | null = null;
    if (step === null) {
      try { recoveryHash = hashRecoveryCode(code); } catch { /* Invalid code. */ }
      if (!recoveryHash || !get(db, 'SELECT code_hash FROM auth_recovery_codes WHERE user_id = ? AND code_hash = ?',
        String(flow.row.user_id), recoveryHash)) {
        recordFailure(key);
        return fail('Invalid verification code', 401);
      }
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (step !== null && run(db, `UPDATE local_credentials SET totp_last_step = ?
        WHERE user_id = ? AND totp_last_step < ?`, step, String(flow.row.user_id), step) !== 1) {
        fail('Verification code was already used', 401);
      }
      if (recoveryHash && run(db, 'DELETE FROM auth_recovery_codes WHERE user_id = ? AND code_hash = ?',
        String(flow.row.user_id), recoveryHash) !== 1) fail('Recovery code was already used', 401);
      consumeFlow(reply, request, 'mfa', flow.hash);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    clearFailures(key);
    dropOtherSecondFactor(reply, request, String(flow.row.user_id), 'mfa');
    return { user: issueSession(reply, request, String(flow.row.user_id), step === null ? 'password+recovery' : 'password+totp') };
  });

  app.post('/api/auth/local/totp/begin', async (request, reply) => {
    const session = requireLocalSession(request);
    if (!credentialKey || credentialKey.length < 32) fail('PATCHNEST_CREDENTIAL_KEY is required for MFA', 503);
    const existing = get(db, 'SELECT totp_secret_ciphertext FROM local_credentials WHERE user_id = ?', session.user.id);
    if (existing?.totp_secret_ciphertext) fail('MFA is already enabled', 409);
    const secret = generateTotpSecret();
    createFlow(reply, request, 'totp', session.user.id, session.hash,
      { sealedSecret: sealTotpSecret(secret, credentialKey) });
    const otpauthUri = totpUri(secret, session.user.username);
    return { secret, otpauthUri, qrCode: totpQrCode(otpauthUri) };
  });

  app.post('/api/auth/local/totp/confirm', async (request, reply) => {
    const session = requireLocalSession(request);
    if (!credentialKey) fail('MFA is unavailable', 503);
    const flow = readFlow(request, 'totp', session.hash);
    if (flow.row.user_id !== session.user.id) fail('Authentication flow expired', 401);
    const code = string(object(request.body).code, 'code', 6);
    let secret: string;
    try { secret = openTotpSecret(String(flow.payload.sealedSecret), credentialKey); }
    catch { return fail('MFA is unavailable', 503); }
    const step = verifyTotpCode(secret, code);
    if (step === null) fail('Invalid verification code', 401);
    const { codes, hashes } = generateRecoveryCodes();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (run(db, `UPDATE local_credentials SET totp_secret_ciphertext = ?, totp_last_step = ?
        WHERE user_id = ? AND totp_secret_ciphertext IS NULL`, String(flow.payload.sealedSecret), step, session.user.id) !== 1) {
        fail('MFA is already enabled', 409);
      }
      for (const hash of hashes) run(db, 'INSERT INTO auth_recovery_codes (user_id,code_hash) VALUES (?,?)', session.user.id, hash);
      consumeFlow(reply, request, 'totp', flow.hash);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return { recoveryCodes: codes };
  });

  app.post('/api/auth/ldap/login', async (request, reply) => {
    validateOrigin(request);
    if (!ldapConfig) fail('Directory sign-in is not configured', 404);
    const input = object(request.body);
    const username = string(input.username, 'username', 128);
    const password = string(input.password, 'password', 1024, false);
    const key = rateKey(request, username, 'ldap');
    checkRate(key);
    let identity: LdapIdentity | null;
    try { identity = await ldapAuthenticator(ldapConfig, username, password); }
    catch { return fail('Directory sign-in is temporarily unavailable', 503); }
    if (!identity) { recordFailure(key); return fail('Invalid username or password', 401); }
    clearFailures(key);
    const userId = userForProvider('ldap', identity.subject, identity.username, identity.displayName, identity.email);
    return { user: issueSession(reply, request, userId, 'ldap') };
  });

  app.get('/api/auth/entra/start', async (request, reply) => {
    if (!entra) fail('Entra sign-in is not configured', 404);
    let challenge: Awaited<ReturnType<EntraProvider['start']>>;
    try { challenge = await entra.start(); }
    catch { return fail('Entra sign-in is temporarily unavailable', 503); }
    createFlow(reply, request, 'entra', null, null, { transaction: challenge.transaction });
    return reply.redirect(challenge.authorizationUrl);
  });

  app.get('/api/auth/entra/callback', async (request, reply) => {
    if (!entra) fail('Entra sign-in is not configured', 404);
    const flow = readFlow(request, 'entra');
    consumeFlow(reply, request, 'entra', flow.hash);
    const transaction = flow.payload.transaction as EntraTransaction;
    const query = new URL(request.url, 'https://localhost').searchParams;
    let identity: Awaited<ReturnType<EntraProvider['complete']>>;
    try { identity = await entra.complete(query, transaction); }
    catch { return fail('Entra sign-in could not be verified', 401); }
    const username = identity.email || identity.displayName;
    const userId = userForProvider('entra', identity.subject, username, identity.displayName, identity.email);
    issueSession(reply, request, userId, 'entra');
    return reply.redirect(`${publicOrigin ?? '/'}${publicOrigin ? '/' : ''}`);
  });

  function passkeysFor(userId?: string): StoredPasskey[] {
    const rows = userId
      ? all(db, 'SELECT * FROM auth_passkeys WHERE user_id = ? ORDER BY created_at DESC', userId)
      : all(db, 'SELECT * FROM auth_passkeys ORDER BY created_at DESC');
    return rows.map((row) => ({
      id: String(row.id), userId: String(row.user_id),
      publicKey: new Uint8Array(row.public_key as Uint8Array), counter: Number(row.counter),
      transports: JSON.parse(String(row.transports_json)) as StoredPasskey['transports'],
    }));
  }
  function publicPasskey(row: Row): Row {
    return { id: row.id, name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at };
  }

  app.get('/api/auth/local/passkeys', async (request) => {
    const session = requireLocalSession(request);
    const rows = all(db, 'SELECT id,name,created_at,last_used_at FROM auth_passkeys WHERE user_id = ? ORDER BY created_at DESC', session.user.id);
    return { items: rows.map(publicPasskey), total: rows.length };
  });

  app.post('/api/auth/local/passkeys/registration/options', async (request, reply) => {
    const session = requireLocalSession(request);
    const rp = passkeyRp(request);
    const row = get(db, 'SELECT passkey_user_handle FROM auth_users WHERE id = ?', session.user.id);
    let userHandle = String(row?.passkey_user_handle ?? '');
    if (!userHandle) {
      userHandle = createPasskeyUserHandle();
      run(db, 'UPDATE auth_users SET passkey_user_handle = ? WHERE id = ?', userHandle, session.user.id);
    }
    const existing = passkeysFor(session.user.id);
    const optionsJSON = await beginPasskeyRegistration({
      rp, username: session.user.username, userHandle,
      existing: existing.map(({ id, transports }) => ({ id, transports })),
    });
    createFlow(reply, request, 'passkey-registration', session.user.id, session.hash,
      { challenge: optionsJSON.challenge, origin: rp.origin }, passkeyFlowLifetimeMs);
    return { optionsJSON };
  });

  app.post('/api/auth/local/passkeys/registration/verify', async (request, reply) => {
    const session = requireLocalSession(request);
    const flow = readFlow(request, 'passkey-registration', session.hash);
    if (flow.row.user_id !== session.user.id) fail('Authentication flow expired', 401);
    const input = object(request.body);
    const response = object(input.response) as unknown as RegistrationResponseJSON;
    const name = input.name === undefined ? 'Passkey' : string(input.name, 'name', 120);
    const origin = String(flow.payload.origin);
    const rp: PasskeyRelyingParty = { origin, rpID: new URL(origin).hostname };
    let credential: StoredPasskey;
    try {
      credential = await finishPasskeyRegistration({
        rp, expectedChallenge: String(flow.payload.challenge), response, userId: session.user.id,
      });
    } catch { return fail('Passkey registration could not be verified', 400); }
    const timestamp = now();
    db.exec('BEGIN IMMEDIATE');
    try {
      run(db, `INSERT INTO auth_passkeys (id,user_id,public_key,counter,transports_json,name,created_at)
        VALUES (?,?,?,?,?,?,?)`, credential.id, session.user.id, Buffer.from(credential.publicKey),
        credential.counter, JSON.stringify(credential.transports ?? []), name, timestamp);
      consumeFlow(reply, request, 'passkey-registration', flow.hash);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return { item: { id: credential.id, name, createdAt: timestamp, lastUsedAt: null } };
  });

  app.post('/api/auth/local/passkeys/authentication/options', async (request, reply) => {
    validateOrigin(request);
    const rp = passkeyRp(request);
    const input = object(request.body);
    const { folded } = localUsername(input.username);
    const row = get(db, `SELECT user_id FROM local_credentials WHERE username_fold = ?`, folded);
    const userId = row ? String(row.user_id) : 'no-such-user';
    const passkeys = passkeysFor(userId);
    if (!passkeys.length) fail('No passkeys are available for this account', 401);
    const optionsJSON = await beginPasskeyAuthentication({
      rp, passkeys: passkeys.map(({ id, transports }) => ({ id, transports })),
    });
    createFlow(reply, request, 'passkey-authentication', userId ?? null, null,
      { challenge: optionsJSON.challenge, origin: rp.origin, credentialIds: passkeys.map((key) => key.id) },
      passkeyFlowLifetimeMs);
    return { optionsJSON };
  });

  app.post('/api/auth/local/passkeys/authentication/verify', async (request, reply) => {
    validateOrigin(request, true);
    const flow = readFlow(request, 'passkey-authentication');
    const input = object(request.body);
    const response = object(input.response) as unknown as AuthenticationResponseJSON;
    if (typeof response.id !== 'string' || !Array.isArray(flow.payload.credentialIds) ||
        !flow.payload.credentialIds.includes(response.id)) fail('Passkey authentication failed', 401);
    const key = passkeysFor().find((item) => item.id === response.id);
    if (!key || (flow.row.user_id && flow.row.user_id !== key.userId)) fail('Passkey authentication failed', 401);
    const origin = String(flow.payload.origin);
    const rp: PasskeyRelyingParty = { origin, rpID: new URL(origin).hostname };
    let verified: Awaited<ReturnType<typeof finishPasskeyAuthentication>>;
    try {
      verified = await finishPasskeyAuthentication({
        rp, expectedChallenge: String(flow.payload.challenge), response, passkey: key,
      });
    } catch { return fail('Passkey authentication failed', 401); }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (run(db, `UPDATE auth_passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter <= ?`,
        verified.newCounter, now(), key.id, verified.newCounter) !== 1) fail('Passkey authentication failed', 401);
      consumeFlow(reply, request, 'passkey-authentication', flow.hash);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const afterPassword = flow.payload.afterPassword === true;
    if (afterPassword) dropOtherSecondFactor(reply, request, key.userId, 'passkey-authentication');
    return { user: issueSession(reply, request, key.userId, afterPassword ? 'password+passkey' : 'passkey') };
  });

  app.delete('/api/auth/local/passkeys/:id', async (request, reply) => {
    const session = requireLocalSession(request);
    const { id } = request.params as { id: string };
    if (run(db, 'DELETE FROM auth_passkeys WHERE id = ? AND user_id = ?', id, session.user.id) !== 1) {
      fail('Passkey not found', 404);
    }
    return reply.code(204).send();
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const session = sessionFor(request);
    if (session) {
      validateOrigin(request, true);
      run(db, 'DELETE FROM auth_sessions WHERE id_hash = ?', session.hash);
    } else validateOrigin(request);
    clearCookie(reply, 'patchnest_session', secureCookie(request), '/api');
    for (const kind of Object.keys(flowCookies) as FlowKind[]) {
      if (readCookie(request, flowCookies[kind]) !== null) {
        clearCookie(reply, flowCookies[kind], secureCookie(request), '/api/auth');
      }
    }
    return { ok: true };
  });

  return auth;
}

