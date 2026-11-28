import { buildServer } from './server.js';
import { seedDemo } from './demo.js';
import { openDatabase } from './db.js';

const port = Number(process.env.PORT ?? 4100);
const host = process.env.HOST ?? '127.0.0.1';
if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !process.env.PATCHNEST_ADMIN_TOKEN) {
  process.stderr.write('PATCHNEST_ADMIN_TOKEN is required when HOST is reachable from other machines.\n');
  process.exit(1);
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
