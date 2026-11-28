import { clearDemo, seedDemo } from './demo.js';
import { openDatabase } from './db.js';

const db = openDatabase();
try {
  if (process.argv.includes('--clear')) {
    clearDemo(db);
    process.stdout.write('Demo records removed.\n');
  } else {
    seedDemo(db);
    process.stdout.write('Demo records added.\n');
  }
} finally {
  db.close();
}
