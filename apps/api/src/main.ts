import { buildServer } from './server.js';
import { seedDemo } from './demo.js';
import { openDatabase } from './db.js';

const port = Number(process.env.PORT ?? 4100);
const host = process.env.HOST ?? '127.0.0.1';
const localHost = ['127.0.0.1', '::1', 'localhost'].includes(host);
const publicOrigin = process.env.PATCHNEST_PUBLIC_ORIGIN;
const tenancyMode = process.env.PATCHNEST_TENANCY_MODE ?? 'private';
if (!['private', 'managed'].includes(tenancyMode)) {
  process.stderr.write('PATCHNEST_TENANCY_MODE must be private or managed.\n');
  process.exit(1);
}
if (!process.env.PATCHNEST_ADMIN_TOKEN) {
  process.stderr.write('PATCHNEST_ADMIN_TOKEN is required to initialize Patchnest.\n');
  process.exit(1);
}
if (!localHost && !process.env.PATCHNEST_PUBLIC_ORIGIN) {
  process.stderr.write('PATCHNEST_PUBLIC_ORIGIN is required when HOST is reachable from other machines.\n');
  process.exit(1);
}
if (process.env.PATCHNEST_PUBLIC_ORIGIN) {
  let origin: URL | undefined;
  try { origin = new URL(process.env.PATCHNEST_PUBLIC_ORIGIN); }
  catch { /* Invalid input is handled below. */ }
  const localPublicHost = origin && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (!origin || origin.origin !== process.env.PATCHNEST_PUBLIC_ORIGIN ||
      (origin.protocol !== 'https:' && !(localPublicHost && origin.protocol === 'http:'))) {
    process.stderr.write('PATCHNEST_PUBLIC_ORIGIN must be an HTTPS origin (HTTP is allowed for localhost development).\n');
    process.exit(1);
  }
}
const db = openDatabase();
if (tenancyMode === 'private' &&
    Number((db.prepare('SELECT COUNT(*) AS n FROM tenants').get() as { n: number }).n) > 1) {
  process.stderr.write('This database contains managed tenants; start with PATCHNEST_TENANCY_MODE=managed.\n');
  db.close();
  process.exit(1);
}
if (process.env.PATCHNEST_DEMO === '1') seedDemo(db);
const app = await buildServer({ db, logger: true });

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  db.close();
  process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    db.close();
    process.exit(0);
  });
}
