import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Client, InvalidCredentialsError, escapeFilter, type Entry } from 'ldapts';

/** LDAP password sign-in uses a secure directory connection and an allowlisted group. */
export interface LdapConfig {
  url: string;
  startTLS: boolean;
  bindDN: string;
  bindPassword: string;
  userBaseDN: string;
  userAttribute: string;
  allowedGroupDN: string;
  groupMemberAttribute: string;
  displayNameAttribute: string;
  emailAttribute: string;
  ca?: Buffer;
}

export interface LdapIdentity {
  subject: string;
  username: string;
  displayName: string;
  email: string | null;
}

const prefix = 'PATCHNEST_LDAP_';
const attributeName = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
const controlCharacter = /[\u0000-\u001f\u007f]/;

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[`${prefix}${key}`]?.trim();
  if (!value) throw new Error(`${prefix}${key} is required when LDAP sign-in is configured`);
  if (controlCharacter.test(value)) throw new Error(`${prefix}${key} contains a control character`);
  return value;
}

function optionalAttribute(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const value = env[`${prefix}${key}`]?.trim() || fallback;
  if (!attributeName.test(value)) throw new Error(`${prefix}${key} must be an LDAP attribute name`);
  return value;
}

/** A configured provider never silently falls back to cleartext LDAP. */
export function readLdapConfig(env: NodeJS.ProcessEnv = process.env): LdapConfig | null {
  const configured = Object.entries(env).some(([key, value]) => key.startsWith(prefix) && Boolean(value?.trim()));
  if (!configured) return null;

  const url = required(env, 'URL');
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { throw new Error(`${prefix}URL must be an LDAP URL`); }
  if (!parsed.hostname || !['ldap:', 'ldaps:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      (parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error(`${prefix}URL must contain only an ldap(s) scheme, host, and optional port`);
  }
  const startTLSValue = env[`${prefix}STARTTLS`]?.trim() || '0';
  if (!['0', '1'].includes(startTLSValue)) throw new Error(`${prefix}STARTTLS must be 0 or 1`);
  const startTLS = startTLSValue === '1';
  if ((parsed.protocol === 'ldap:') !== startTLS) {
    throw new Error('LDAP sign-in requires ldaps:// or ldap:// with PATCHNEST_LDAP_STARTTLS=1');
  }

  const userBaseDN = required(env, 'USER_BASE_DN');
  const allowedGroupDN = required(env, 'ALLOWED_GROUP_DN');
  for (const [name, dn] of [['USER_BASE_DN', userBaseDN], ['ALLOWED_GROUP_DN', allowedGroupDN]]) {
    if (dn.length > 1024 || !dn.includes('=')) throw new Error(`${prefix}${name} must be a distinguished name`);
  }
  const bindDN = required(env, 'BIND_DN');
  if (bindDN.length > 1024 || !bindDN.includes('=')) throw new Error(`${prefix}BIND_DN must be a distinguished name`);
  const bindPassword = env[`${prefix}BIND_PASSWORD`];
  if (!bindPassword) throw new Error(`${prefix}BIND_PASSWORD is required when LDAP sign-in is configured`);

  const caFile = env[`${prefix}TLS_CA_FILE`]?.trim();
  if (caFile && !isAbsolute(caFile)) throw new Error(`${prefix}TLS_CA_FILE must be an absolute path`);
  const ca = caFile ? readFileSync(caFile) : undefined;
  return {
    url: parsed.toString(), startTLS, bindDN, bindPassword, userBaseDN, allowedGroupDN,
    userAttribute: optionalAttribute(env, 'USER_ATTRIBUTE', 'uid'),
    groupMemberAttribute: optionalAttribute(env, 'GROUP_MEMBER_ATTRIBUTE', 'member'),
    displayNameAttribute: optionalAttribute(env, 'DISPLAY_NAME_ATTRIBUTE', 'displayName'),
    emailAttribute: optionalAttribute(env, 'EMAIL_ATTRIBUTE', 'mail'),
    ca,
  };
}

export function ldapUserFilter(attribute: string, username: string): string {
  if (!attributeName.test(attribute)) throw new Error('Invalid LDAP user attribute');
  return `(${attribute}=${escapeFilter`${username}`})`;
}

function attribute(entry: Entry, name: string): string | null {
  const found = Object.entries(entry).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const value = Array.isArray(found) ? found[0] : found;
  return typeof value === 'string' && value.length <= 1024 ? value.trim() : null;
}

function clientFor(config: LdapConfig): Client {
  return new Client({
    url: config.url,
    timeout: 5_000,
    connectTimeout: 5_000,
    strictDN: true,
    autoRebind: false,
    tlsOptions: { minVersion: 'TLSv1.2', ...(config.ca ? { ca: [config.ca] } : {}) },
  });
}

async function secure(client: Client, config: LdapConfig): Promise<void> {
  if (config.startTLS) {
    await client.startTLS({ minVersion: 'TLSv1.2', ...(config.ca ? { ca: [config.ca] } : {}) });
  }
}

async function release(client: Client): Promise<void> {
  try { await client.unbind(); } catch { /* Connection may already be closed. */ }
}

/** Returns null for unknown users, invalid passwords, or users outside the allowlisted group. */
export async function authenticateLdap(config: LdapConfig, username: string, password: string): Promise<LdapIdentity | null> {
  const login = username.trim();
  if (!login || login.length > 128 || controlCharacter.test(login) || !password || password.length > 1024) return null;

  const directory = clientFor(config);
  try {
    await secure(directory, config);
    await directory.bind(config.bindDN, config.bindPassword);
    const { searchEntries } = await directory.search(config.userBaseDN, {
      scope: 'sub',
      filter: ldapUserFilter(config.userAttribute, login),
      attributes: [config.userAttribute, 'uid', config.displayNameAttribute, config.emailAttribute],
      sizeLimit: 2,
      timeLimit: 5,
      derefAliases: 'never',
    });
    if (searchEntries.length !== 1 || typeof searchEntries[0]?.dn !== 'string' || !searchEntries[0].dn) return null;
    const entry = searchEntries[0];

    const user = clientFor(config);
    try {
      await secure(user, config);
      try { await user.bind(entry.dn, password); }
      catch (error) {
        if (error instanceof InvalidCredentialsError) return null;
        throw error;
      }
    } finally {
      await release(user);
    }

    const memberValue = config.groupMemberAttribute.toLowerCase() === 'memberuid' ? (attribute(entry, 'uid') || login) : entry.dn;
    if (!await directory.compare(config.allowedGroupDN, config.groupMemberAttribute, memberValue)) return null;
    const displayName = attribute(entry, config.displayNameAttribute) || login;
    const email = attribute(entry, config.emailAttribute);
    return { subject: entry.dn, username: login, displayName, email };
  } finally {
    await release(directory);
  }
}
