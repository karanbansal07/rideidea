import path from 'node:path';
import fs from 'node:fs';
import { loadConfig } from '../src/config.js';
import { backupDatabase, initDatabase } from '../src/db.js';

const config = loadConfig();
const db = initDatabase(config.dbPath, { seedDemoData: false, busyTimeoutMs: config.jobs.dbBusyTimeoutMs });

try {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(config.backupDir, `autoshare-backup-${stamp}.db`);
  backupDatabase(db, dest);
  const sizeBytes = fs.statSync(dest).size;
  console.log(JSON.stringify({ ok: true, backupPath: dest, sizeBytes, timestamp: new Date().toISOString() }));
} finally {
  db.close();
}
