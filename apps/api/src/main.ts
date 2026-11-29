import { buildServer } from './server.js';
import { seedDemo } from './demo.js';
import { openDatabase } from './db.js';
import { TlsManager } from './tls.js';

const port = Number(process.env.PORT ?? 4100);
const host = process.env.HOST ?? '127.0.0.1';
const localHost = ['127.0.0.1', '::1', 'localhost'].includes(host);
const publicOrigin = process.env.PATCHNEST_PUBLIC_ORIGIN ??
  (localHost ? `https://${host === '::1' ? '[::1]' : host}:${port}` : undefined);
const tenancyMode = process.env.PATCHNEST_TENANCY_MODE ?? 'private';
if (!['private', 'managed'].includes(tenancyMode)) {
  process.stderr.write('PATCHNEST_TENANCY_MODE must be private or managed.\n');
  process.exit(1);
}
if (!process.env.PATCHNEST_ADMIN_TOKEN) {
  process.stderr.write('PATCHNEST_ADMIN_TOKEN is required to initialize Patchnest.\n');
  process.exit(1);
}
if (!localHost && !publicOrigin) {
  process.stderr.write('PATCHNEST_PUBLIC_ORIGIN is required when HOST is reachable from other machines.\n');
  process.exit(1);
}
if (publicOrigin) {
  let origin: URL | undefined;
  try { origin = new URL(publicOrigin); }
  catch { /* Invalid input is handled below. */ }
  if (!origin || origin.origin !== publicOrigin || origin.protocol !== 'https:') {
    process.stderr.write('PATCHNEST_PUBLIC_ORIGIN must be an exact HTTPS origin.\n');
    process.exit(1);
  }
}
if (Boolean(process.env.PATCHNEST_TLS_CERT_FILE) !== Boolean(process.env.PATCHNEST_TLS_KEY_FILE)) {
  process.stderr.write('Set both PATCHNEST_TLS_CERT_FILE and PATCHNEST_TLS_KEY_FILE, or neither.\n');
  process.exit(1);
}
const acmeHttpPort = Number(process.env.PATCHNEST_ACME_HTTP_PORT ?? 80);
if (!Number.isInteger(acmeHttpPort) || acmeHttpPort < 1 || acmeHttpPort > 65535) {
  process.stderr.write('PATCHNEST_ACME_HTTP_PORT must be a port from 1 to 65535.\n');
  process.exit(1);
}
const db = openDatabase();
if (tenancyMode === 'private' &&
    Number((db.prepare('SELECT COUNT(*) AS n FROM tenants').get() as { n: number }).n) > 1) {
  process.stderr.write('This database contains managed tenants; start with PATCHNEST_TENANCY_MODE=managed.\n');
  db.close();
  process.exit(1);
}
if (process.env.PATCHNEST_DEMO === '1') seedDemo(db);
const tlsManager = await TlsManager.create({ publicOrigin: publicOrigin!,
  certFile: process.env.PATCHNEST_TLS_CERT_FILE, keyFile: process.env.PATCHNEST_TLS_KEY_FILE,
  acmeHttpHost: process.env.PATCHNEST_ACME_HTTP_HOST,
  acmeHttpPort });
const app = await buildServer({ db, logger: true, publicOrigin, tlsManager });

try {
  await app.listen({ port, host });
  await tlsManager.startRenewal();
} catch (error) {
  app.log.error(error);
  await tlsManager.close();
  db.close();
  process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    await tlsManager.close();
    db.close();
    process.exit(0);
  });
}
