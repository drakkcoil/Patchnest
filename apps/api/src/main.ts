import { buildServer } from './server.js';
import { seedDemo } from './demo.js';
import { openDatabase } from './db.js';

const port = Number(process.env.PORT ?? 4100);
const host = process.env.HOST ?? '127.0.0.1';
const localHost = ['127.0.0.1', '::1', 'localhost'].includes(host);
const publicOrigin = process.env.PATCHNEST_PUBLIC_ORIGIN;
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
