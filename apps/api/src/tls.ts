import { createPrivateKey, randomUUID, X509Certificate } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { Server as HttpsServer, ServerOptions as HttpsOptions } from 'node:https';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';
import acme from 'acme-client';
import selfsigned from 'selfsigned';
import { defaultDatabasePath } from './db.js';

type TlsMode = 'self-signed' | 'manual' | 'letsencrypt';
type RenewalStatus = 'idle' | 'pending' | 'ready' | 'error';

interface StoredTlsConfig {
  mode: TlsMode;
  activeMode: TlsMode;
  certFile: string;
  keyFile: string;
  domain?: string;
  email?: string;
  termsAgreed?: boolean;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
}

export interface CertificateDetails {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  fingerprint256: string;
  dnsNames: string[];
}

export interface TlsStatus {
  mode: TlsMode;
  activeMode: TlsMode;
  publicOrigin: string;
  certificate: CertificateDetails;
  letsEncrypt: {
    domain: string;
    email: string;
    status: RenewalStatus;
    lastAttemptAt: string | null;
    lastError: string | null;
    nextRenewalAt: string | null;
  } | null;
  canManage: boolean;
}

export interface TlsManagerOptions {
  publicOrigin: string;
  dir?: string;
  certFile?: string;
  keyFile?: string;
  acmeHttpHost?: string;
  acmeHttpPort?: number;
}

const renewalWindowMs = 30 * 24 * 60 * 60 * 1000;
const maxCertificateBytes = 64 * 1024;
const maxPrivateKeyBytes = 32 * 1024;
const tokenPattern = /^\/[.]well-known\/acme-challenge\/([A-Za-z0-9_-]{1,128})$/;

export class TlsConfigurationError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

function error(message: string, statusCode = 400): never { throw new TlsConfigurationError(message, statusCode); }

function certificateDetails(pem: string): CertificateDetails {
  const cert = new X509Certificate(pem);
  return {
    subject: cert.subject,
    issuer: cert.issuer,
    validFrom: new Date(cert.validFrom).toISOString(),
    validTo: new Date(cert.validTo).toISOString(),
    fingerprint256: cert.fingerprint256,
    dnsNames: [...(cert.subjectAltName ?? '').matchAll(/(?:DNS|IP Address):([^,]+)/g)].map((match) => match[1]),
  };
}

function originHost(origin: string): string { return new URL(origin).hostname.replace(/^\[|\]$/g, ''); }

function validatePair(certPem: string, keyPem: string, host: string, allowExpired = false): CertificateDetails {
  if (!certPem.includes('-----BEGIN CERTIFICATE-----') || Buffer.byteLength(certPem) > maxCertificateBytes) {
    error('certificatePem must be a PEM certificate chain no larger than 64 KiB');
  }
  if (!keyPem.includes('-----BEGIN ') || Buffer.byteLength(keyPem) > maxPrivateKeyBytes) {
    error('privateKeyPem must be a PEM private key no larger than 32 KiB');
  }
  let cert: X509Certificate;
  try { cert = new X509Certificate(certPem); }
  catch { return error('The certificate PEM is invalid'); }
  let key;
  try { key = createPrivateKey(keyPem); }
  catch { return error('The private key PEM is invalid or encrypted'); }
  if (!cert.checkPrivateKey(key)) error('The private key does not match the certificate');
  if (!cert.subjectAltName || !(isIP(host) ? cert.checkIP(host) : cert.checkHost(host, { subject: 'never' }))) {
    error(`The certificate does not cover ${host}`);
  }
  if (!allowExpired && (Date.parse(cert.validFrom) > Date.now() || Date.parse(cert.validTo) <= Date.now())) {
    error('The certificate is not currently valid');
  }
  try { createSecureContext({ cert: certPem, key: keyPem, minVersion: 'TLSv1.2' }); }
  catch { return error('The certificate chain and key cannot be loaded by the TLS server'); }
  return certificateDetails(certPem);
}

async function bootstrapPair(host: string): Promise<{ cert: string; key: string }> {
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const names: Array<{ type: 2; value: string } | { type: 7; ip: string }> = [];
  if (local) names.push({ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, { type: 7, ip: '::1' });
  else if (isIP(host)) names.push({ type: 7, ip: host });
  else names.push({ type: 2, value: host });
  const pems = await selfsigned.generate([{ name: 'commonName', value: local ? 'localhost' : host }], {
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: names },
    ],
  });
  return { cert: pems.cert, key: pems.private };
}

function safeError(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value);
  return message.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 280);
}

function writePrivate(path: string, content: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, path); chmodSync(path, 0o600); }
  catch (cause) { try { unlinkSync(temp); } catch { /* Best effort. */ } throw cause; }
}

function validDomain(domain: string): boolean {
  return domain.length <= 253 && domain.includes('.') && !isIP(domain) &&
    domain.split('.').every((label) => label.length > 0 && label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

export class TlsManager {
  private server: HttpsServer | null = null;
  private challengeServer: HttpServer | null = null;
  private readonly challenges = new Map<string, string>();
  private renewal: Promise<void> | null = null;
  private renewalTimer: NodeJS.Timeout | null = null;
  private config: StoredTlsConfig;
  private certPem: string;
  private keyPem: string;

  private constructor(
    private readonly dir: string,
    public readonly publicOrigin: string,
    private readonly acmeHttpHost: string,
    private readonly acmeHttpPort: number,
    config: StoredTlsConfig,
    certPem: string,
    keyPem: string,
  ) {
    this.config = config;
    this.certPem = certPem;
    this.keyPem = keyPem;
  }

  static async create(options: TlsManagerOptions): Promise<TlsManager> {
    const origin = new URL(options.publicOrigin);
    if (origin.protocol !== 'https:' || origin.origin !== options.publicOrigin) {
      error('PATCHNEST_PUBLIC_ORIGIN must be an exact HTTPS origin');
    }
    const dir = resolve(options.dir ?? process.env.PATCHNEST_TLS_DIR ?? join(dirname(defaultDatabasePath), 'tls'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const configPath = join(dir, 'config.json');
    let config: StoredTlsConfig;
    if (existsSync(configPath)) {
      config = JSON.parse(readFileSync(configPath, 'utf8')) as StoredTlsConfig;
    } else if (options.certFile && options.keyFile) {
      const certPem = readFileSync(options.certFile, 'utf8');
      const keyPem = readFileSync(options.keyFile, 'utf8');
      validatePair(certPem, keyPem, originHost(options.publicOrigin));
      config = { mode: 'manual', activeMode: 'manual', certFile: `cert-${randomUUID()}.pem`, keyFile: `key-${randomUUID()}.pem` };
      writePrivate(join(dir, config.certFile), certPem);
      writePrivate(join(dir, config.keyFile), keyPem);
      writePrivate(configPath, JSON.stringify(config));
    } else {
      const pair = await bootstrapPair(originHost(options.publicOrigin));
      const certPem = pair.cert, keyPem = pair.key;
      validatePair(certPem, keyPem, originHost(options.publicOrigin));
      config = { mode: 'self-signed', activeMode: 'self-signed', certFile: `cert-${randomUUID()}.pem`, keyFile: `key-${randomUUID()}.pem` };
      writePrivate(join(dir, config.certFile), certPem);
      writePrivate(join(dir, config.keyFile), keyPem);
      writePrivate(configPath, JSON.stringify(config));
    }
    if (!/^(cert|key)-[0-9a-f-]+\.pem$/.test(config.certFile) ||
        !/^(cert|key)-[0-9a-f-]+\.pem$/.test(config.keyFile)) {
      error('Stored TLS configuration contains invalid file names', 503);
    }
    let certPem = '', keyPem = '';
    try {
      certPem = readFileSync(join(dir, config.certFile), 'utf8');
      keyPem = readFileSync(join(dir, config.keyFile), 'utf8');
      validatePair(certPem, keyPem, originHost(options.publicOrigin), config.mode === 'letsencrypt');
    }
    catch (cause) {
      if (config.mode !== 'self-signed') throw cause;
      const previous = config;
      const pair = await bootstrapPair(originHost(options.publicOrigin));
      certPem = pair.cert; keyPem = pair.key;
      config = { mode: 'self-signed', activeMode: 'self-signed', certFile: `cert-${randomUUID()}.pem`, keyFile: `key-${randomUUID()}.pem` };
      writePrivate(join(dir, config.certFile), certPem);
      writePrivate(join(dir, config.keyFile), keyPem);
      writePrivate(configPath, JSON.stringify(config));
      for (const file of [previous.certFile, previous.keyFile]) {
        try { unlinkSync(join(dir, file)); } catch { /* Best effort. */ }
      }
    }
    if (!['self-signed', 'manual', 'letsencrypt'].includes(config.activeMode)) {
      config.activeMode = config.mode === 'letsencrypt'
        ? config.lastSuccessAt ? 'letsencrypt' : new X509Certificate(certPem).subject === new X509Certificate(certPem).issuer ? 'self-signed' : 'manual'
        : config.mode;
      writePrivate(configPath, JSON.stringify(config));
    }
    return new TlsManager(dir, options.publicOrigin, options.acmeHttpHost ?? '0.0.0.0',
      options.acmeHttpPort ?? 80, config, certPem, keyPem);
  }

  httpsOptions(): HttpsOptions { return { cert: this.certPem, key: this.keyPem, minVersion: 'TLSv1.2' }; }
  attachServer(server: HttpsServer): void { this.server = server; }
  publicCertificatePem(): string {
    const leaf = this.certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    if (!leaf) error('The active server certificate is unavailable', 503);
    return `${leaf[0]}\n`;
  }
  hasPublicCertificate(): boolean {
    return this.config.activeMode === 'letsencrypt' && Boolean(this.config.lastSuccessAt) &&
      Date.parse(certificateDetails(this.certPem).validTo) > Date.now();
  }

  status(): TlsStatus {
    const cert = certificateDetails(this.certPem);
    const letsEncrypt = this.config.mode === 'letsencrypt' ? {
      domain: this.config.domain ?? '', email: this.config.email ?? '',
      status: (this.renewal ? 'pending' : this.config.lastError ? 'error' : this.config.lastSuccessAt ? 'ready' : 'idle') as RenewalStatus,
      lastAttemptAt: this.config.lastAttemptAt ?? null,
      lastError: this.config.lastError ?? null,
      nextRenewalAt: this.config.activeMode === 'letsencrypt' && this.config.lastSuccessAt
        ? new Date(Date.parse(cert.validTo) - renewalWindowMs).toISOString() : null,
    } : null;
    return { mode: this.config.mode, activeMode: this.config.activeMode,
      publicOrigin: this.publicOrigin, certificate: cert, letsEncrypt, canManage: true };
  }

  private saveConfig(config: StoredTlsConfig): void {
    writePrivate(join(this.dir, 'config.json'), JSON.stringify(config));
    this.config = config;
  }

  private installCertificate(certPem: string, keyPem: string, config: StoredTlsConfig): void {
    validatePair(certPem, keyPem, originHost(this.publicOrigin));
    const certFile = `cert-${randomUUID()}.pem`, keyFile = `key-${randomUUID()}.pem`;
    const old = this.config;
    const next = { ...config, certFile, keyFile };
    let switched = false;
    try {
      writePrivate(join(this.dir, certFile), certPem);
      writePrivate(join(this.dir, keyFile), keyPem);
      if (this.server) {
        this.server.setSecureContext({ cert: certPem, key: keyPem, minVersion: 'TLSv1.2' });
        switched = true;
      }
      this.saveConfig(next);
    } catch (cause) {
      if (switched) this.server?.setSecureContext({ cert: this.certPem, key: this.keyPem, minVersion: 'TLSv1.2' });
      for (const file of [certFile, keyFile]) {
        try { unlinkSync(join(this.dir, file)); } catch { /* Best effort. */ }
      }
      throw cause;
    }
    this.certPem = certPem;
    this.keyPem = keyPem;
    for (const file of [old.certFile, old.keyFile]) {
      try { unlinkSync(join(this.dir, file)); } catch { /* Best effort. */ }
    }
  }

  installManual(certificatePem: string, privateKeyPem: string): TlsStatus {
    validatePair(certificatePem, privateKeyPem, originHost(this.publicOrigin));
    this.installCertificate(certificatePem, privateKeyPem, { mode: 'manual', activeMode: 'manual', certFile: '', keyFile: '' });
    void this.stopChallengeServer();
    return this.status();
  }

  private async ensureChallengeServer(): Promise<void> {
    if (this.challengeServer) return;
    const origin = this.publicOrigin;
    const server = createServer((request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      const path = request.url?.split('?', 1)[0] ?? '';
      const match = path.match(tokenPattern);
      if ((request.method === 'GET' || request.method === 'HEAD') && match && this.challenges.has(match[1])) {
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end(request.method === 'HEAD' ? undefined : this.challenges.get(match[1]));
        return;
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        response.writeHead(308, { Location: `${origin}${request.url?.startsWith('/') ? request.url : '/'}` });
        response.end();
        return;
      }
      response.writeHead(400).end();
    });
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(this.acmeHttpPort, this.acmeHttpHost, resolveListen);
      });
      this.challengeServer = server;
    } catch (cause) {
      server.close();
      error(`Could not start the ACME HTTP-01 challenge listener on ${this.acmeHttpHost}:${this.acmeHttpPort}: ${safeError(cause)}`, 503);
    }
  }

  private async stopChallengeServer(): Promise<void> {
    if (!this.challengeServer) return;
    const server = this.challengeServer;
    this.challengeServer = null;
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }

  async configureLetsEncrypt(domain: string, email: string, termsAgreed: boolean): Promise<TlsStatus> {
    const requestedDomain = domain.trim().toLowerCase();
    const requestedEmail = email.trim();
    if (!validDomain(requestedDomain)) error('A public DNS domain is required for Let’s Encrypt');
    if (requestedDomain !== originHost(this.publicOrigin)) {
      error('Let’s Encrypt domain must match PATCHNEST_PUBLIC_ORIGIN hostname');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail) || requestedEmail.length > 254) {
      error('A valid contact email address is required');
    }
    if (termsAgreed !== true) error('Agree to the Let’s Encrypt subscriber terms before issuance');
    await this.ensureChallengeServer();
    if (this.renewal) error('Certificate issuance is already in progress', 409);
    this.saveConfig({ ...this.config, mode: 'letsencrypt', domain: requestedDomain, email: requestedEmail,
      termsAgreed: true, lastError: undefined,
      lastSuccessAt: this.config.activeMode === 'letsencrypt' && this.config.domain === requestedDomain
        ? this.config.lastSuccessAt : undefined });
    this.queueRenewal();
    return this.status();
  }

  queueRenewal(): TlsStatus {
    if (this.config.mode !== 'letsencrypt' || !this.config.domain || !this.config.email || !this.config.termsAgreed) {
      error('Let’s Encrypt is not configured');
    }
    if (this.renewal) error('Certificate issuance is already in progress', 409);
    this.renewal = Promise.resolve().then(() => this.issueCertificate()).finally(() => { this.renewal = null; });
    void this.renewal.catch(() => { /* The status endpoint reports issuance errors. */ });
    return this.status();
  }

  private async issueCertificate(): Promise<void> {
    const domain = this.config.domain!, email = this.config.email!;
    try {
      this.saveConfig({ ...this.config, lastAttemptAt: new Date().toISOString(), lastError: undefined });
      await this.ensureChallengeServer();
      const accountKeyPath = join(this.dir, 'acme-account-key.pem');
      if (!existsSync(accountKeyPath)) {
        writePrivate(accountKeyPath, (await acme.crypto.createPrivateKey()).toString());
      }
      const client = new acme.Client({ directoryUrl: acme.directory.letsencrypt.production,
        accountKey: readFileSync(accountKeyPath, 'utf8') });
      const [key, csr] = await acme.crypto.createCsr({ altNames: [domain] });
      const certPem = await client.auto({ csr, email, termsOfServiceAgreed: true,
        challengePriority: ['http-01'],
        challengeCreateFn: async (_authz, challenge, keyAuthorization) => {
          if (challenge.type !== 'http-01' || !challenge.token || !/^[A-Za-z0-9_-]{1,128}$/.test(challenge.token)) {
            throw new Error('The ACME server offered an unsupported challenge');
          }
          this.challenges.set(challenge.token, keyAuthorization);
        },
        challengeRemoveFn: async (_authz, challenge) => { if (challenge.token) this.challenges.delete(challenge.token); },
      });
      if (this.config.mode !== 'letsencrypt' || this.config.domain !== domain) return;
      this.installCertificate(certPem, key.toString(), { ...this.config, mode: 'letsencrypt',
        activeMode: 'letsencrypt', lastError: undefined, lastSuccessAt: new Date().toISOString() });
    } catch (cause) {
      if (this.config.mode === 'letsencrypt' && this.config.domain === domain) {
        this.saveConfig({ ...this.config, lastError: safeError(cause) });
      }
    } finally { this.challenges.clear(); }
  }

  private renewalDue(): boolean {
    if (this.config.mode !== 'letsencrypt' || this.renewal) return false;
    const due = this.config.activeMode !== 'letsencrypt' ||
      Date.parse(certificateDetails(this.certPem).validTo) - Date.now() <= renewalWindowMs;
    const retryReady = !this.config.lastAttemptAt ||
      Date.now() - Date.parse(this.config.lastAttemptAt) >= 6 * 60 * 60 * 1000;
    return due && retryReady;
  }

  async startRenewal(): Promise<void> {
    if (this.config.mode === 'letsencrypt') {
      try { await this.ensureChallengeServer(); }
      catch (cause) { this.saveConfig({ ...this.config, lastError: safeError(cause) }); }
      if (this.renewalDue()) {
        try { this.queueRenewal(); } catch { /* Status captures the active job. */ }
      }
    }
    this.renewalTimer = setInterval(() => {
      if (this.renewalDue()) {
        try { this.queueRenewal(); } catch { /* The next interval will retry. */ }
      }
    }, 60 * 60 * 1000);
    this.renewalTimer.unref();
  }

  async close(): Promise<void> {
    if (this.renewalTimer) clearInterval(this.renewalTimer);
    await this.stopChallengeServer();
  }
}
