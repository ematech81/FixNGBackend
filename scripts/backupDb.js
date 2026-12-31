'use strict';

// Run a backup right now:   node scripts/backupDb.js
// (The nightly job does the same automatically once DB_BACKUP=true is set on Railway.)

require('dotenv').config();
const mongoose = require('mongoose');
const { runBackup, listBackupDates } = require('../src/services/dbBackup');

(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  const r = await runBackup({ keepDays: parseInt(process.env.DB_BACKUP_KEEP_DAYS, 10) || 14 });
  console.log(`Backup ${r.date}: ${r.totalDocs} documents`);
  for (const [n, c] of Object.entries(r.collections)) console.log(`  ${n.padEnd(20)} ${String(c.count).padStart(6)}  (${c.parts.length} file${c.parts.length === 1 ? '' : 's'})`);
  if (r.warnings.length) console.log('WARNINGS:\n  ' + r.warnings.join('\n  '));
  if (r.pruned.length) console.log('Deleted old backups:', r.pruned.join(', '));
  console.log('Backups now stored:', (await listBackupDates()).join(', '));
  await mongoose.disconnect();
})().catch((e) => { console.error('BACKUP FAILED:', e.message); process.exit(1); });
