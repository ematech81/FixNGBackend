'use strict';

// Restore from a Cloudinary backup. SAFE BY DEFAULT: it never writes to the live database and never overwrites data.
//
//   node scripts/restoreDb.js --list                              show stored backups
//   node scripts/restoreDb.js --date 2026-12-31                   show what that backup contains
//   node scripts/restoreDb.js --date 2026-12-31 --to-uri "<mongodb uri of an EMPTY test database>" --apply
//        [--collections users,artisanprofiles]                    only these collections
//
// Restoring into the live database is refused. To recover production, restore into a separate empty
// database first, check it, and then copy what you need (or ask for help). A collection that already has
// documents in the target is skipped, never merged or overwritten.

require('dotenv').config();
const mongoose = require('mongoose');
const { listBackupDates, readManifest, readCollection } = require('../src/services/dbBackup');

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : null; };
const has = (name) => process.argv.includes(`--${name}`);

const dbName = (uri) => { try { return new URL(uri).pathname.replace('/', '') || '(default)'; } catch { return uri; } };
const sameDb = (a, b) => {
  try { const x = new URL(a); const y = new URL(b); return x.host === y.host && x.pathname === y.pathname; } catch { return a === b; }
};

(async () => {
  if (has('list')) {
    const dates = await listBackupDates();
    console.log(dates.length ? 'Stored backups (newest first):\n  ' + dates.join('\n  ') : 'No backups stored yet.');
    return;
  }

  const date = arg('date');
  if (!date) { console.log('Use --list, or --date YYYY-MM-DD (see the header of this file).'); return; }
  const manifest = await readManifest(date);
  const only = arg('collections') ? arg('collections').split(',').map((s) => s.trim()) : null;
  const names = Object.keys(manifest.collections).filter((n) => !only || only.includes(n));

  console.log(`Backup ${date} (created ${manifest.createdAt}) — ${manifest.totalDocs} documents`);
  for (const n of names) console.log(`  ${n.padEnd(20)} ${String(manifest.collections[n].count).padStart(6)}`);

  const toUri = arg('to-uri');
  if (!has('apply') || !toUri) { console.log('\nDry run — nothing was written. Add --to-uri "<empty test database>" --apply to restore.'); return; }
  if (process.env.MONGO_URI && sameDb(toUri, process.env.MONGO_URI)) {
    console.error('\nRefused: the target is the live database. Restore into a separate, empty database instead.');
    process.exit(1);
  }

  const conn = await mongoose.createConnection(toUri, { serverSelectionTimeoutMS: 15000 }).asPromise();
  console.log(`\nRestoring into database "${dbName(toUri)}" …`);
  for (const n of names) {
    const col = conn.db.collection(n);
    if (await col.estimatedDocumentCount() > 0) { console.log(`  ${n}: target not empty — skipped`); continue; }
    const docs = await readCollection(date, n);
    if (docs.length) await col.insertMany(docs, { ordered: false });
    console.log(`  ${n}: ${docs.length} restored`);
  }
  await conn.close();
  console.log('Done.');
})().catch((e) => { console.error('ERR', e.message); process.exit(1); }).finally(() => setTimeout(() => process.exit(0), 200));
