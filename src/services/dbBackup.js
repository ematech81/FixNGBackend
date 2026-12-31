'use strict';

// Daily MongoDB backup to Cloudinary (private "authenticated" raw files — not reachable without a signed URL).
//
// Layout in Cloudinary:   fixng-backups/<YYYY-MM-DD>/<collection>.partN.ndjson   +   fixng-backups/<YYYY-MM-DD>/manifest.json
// Documents are written as Extended JSON (one per line) so ObjectIds and Dates restore exactly.
// Old backups are deleted after `keepDays`. Restore with scripts/restoreDb.js.

const axios = require('axios');
const mongoose = require('mongoose');
const cloudinary = require('../config/cloudinary');

const { EJSON } = mongoose.mongo.BSON;

const ROOT = 'fixng-backups';
const SKIP = new Set(['otps']);                 // short-lived codes, no value in a backup
// Plain text, split into ~8 MB parts (under Cloudinary's 10 MB raw-file limit). Not gzipped on purpose:
// Cloudinary refuses to deliver .gz/.zip files on this account ("Untrusted File Access"); .ndjson/.json are fine.
const PART_BYTES = 8 * 1024 * 1024;
const RAW = { resource_type: 'raw', type: 'authenticated' };

const today = () => new Date().toISOString().slice(0, 10);

const uploadBuffer = (buf, publicId) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { ...RAW, public_id: publicId, overwrite: true, invalidate: true },
      (err, res) => (err ? reject(err) : resolve(res))
    );
    stream.end(buf);
  });

/** Every backup folder (dates) currently stored, newest first. */
const listBackupDates = async () => {
  const dates = new Set();
  let cursor;
  do {
    const res = await cloudinary.api.resources({ ...RAW, prefix: `${ROOT}/`, max_results: 500, next_cursor: cursor });
    for (const r of res.resources) {
      const m = r.public_id.match(new RegExp(`^${ROOT}/(\\d{4}-\\d{2}-\\d{2})/`));
      if (m) dates.add(m[1]);
    }
    cursor = res.next_cursor;
  } while (cursor);
  return [...dates].sort().reverse();
};

const signedUrl = (publicId, version) =>
  cloudinary.url(publicId, { ...RAW, sign_url: true, secure: true, ...(version ? { version } : {}) });

// Look up the file's current version first: a backup re-run on the same day overwrites files, and the CDN
// may still hold the old copy under the old version. Asking for the current version always gets the new one.
const downloadBuffer = async (publicId) => {
  const { version } = await cloudinary.api.resource(publicId, RAW);
  const res = await axios.get(signedUrl(publicId, version), { responseType: 'arraybuffer', timeout: 60000 });
  return Buffer.from(res.data);
};

const readManifest = async (date) => JSON.parse((await downloadBuffer(`${ROOT}/${date}/manifest.json`)).toString('utf8'));

/** Delete backup folders older than keepDays (only ever touches fixng-backups/). */
const prune = async (keepDays) => {
  const cutoff = new Date(Date.now() - keepDays * 86400000).toISOString().slice(0, 10);
  const old = (await listBackupDates()).filter((d) => d < cutoff);
  for (const d of old) {
    await cloudinary.api.delete_resources_by_prefix(`${ROOT}/${d}/`, RAW);
  }
  return old;
};

/**
 * Export every collection and upload it. Returns { date, totalDocs, collections, warnings, pruned }.
 * Throws if anything fails (the caller alerts).
 */
const runBackup = async ({ keepDays = 14 } = {}) => {
  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY) throw new Error('Cloudinary is not configured');
  const db = mongoose.connection.db;
  if (!db) throw new Error('Database is not connected');

  const date = today();
  const previousDates = (await listBackupDates()).filter((d) => d < date);
  const names = (await db.listCollections().toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.') && !SKIP.has(n));

  const manifest = { date, createdAt: new Date().toISOString(), collections: {}, totalDocs: 0 };

  for (const name of names) {
    const parts = [];
    let lines = [];
    let bytes = 0;
    let count = 0;

    const flush = async () => {
      if (!lines.length) return;
      const publicId = `${ROOT}/${date}/${name}.part${parts.length + 1}.ndjson`;
      await uploadBuffer(Buffer.from(lines.join('\n'), 'utf8'), publicId);
      parts.push(publicId);
      lines = []; bytes = 0;
    };

    for await (const doc of db.collection(name).find({})) {
      const line = EJSON.stringify(doc, { relaxed: false });
      lines.push(line); bytes += line.length + 1; count += 1;
      if (bytes >= PART_BYTES) await flush();
    }
    await flush();
    manifest.collections[name] = { count, parts };
    manifest.totalDocs += count;
  }

  // Sanity check against yesterday: a big drop usually means something went wrong (or data was lost)
  const warnings = [];
  if (previousDates[0]) {
    try {
      const prev = await readManifest(previousDates[0]);
      if (prev.totalDocs > 50 && manifest.totalDocs < prev.totalDocs * 0.8) {
        warnings.push(`Document count dropped from ${prev.totalDocs} (${previousDates[0]}) to ${manifest.totalDocs} (${date}).`);
      }
      for (const [n, c] of Object.entries(prev.collections)) {
        if (c.count >= 20 && (manifest.collections[n]?.count ?? 0) < c.count * 0.7) {
          warnings.push(`Collection "${n}" dropped from ${c.count} to ${manifest.collections[n]?.count ?? 0}.`);
        }
      }
    } catch { /* previous manifest unreadable — not fatal */ }
  }
  manifest.warnings = warnings;

  await uploadBuffer(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), `${ROOT}/${date}/manifest.json`);
  const pruned = await prune(keepDays);

  return { date, totalDocs: manifest.totalDocs, collections: manifest.collections, warnings, pruned };
};

/** Read one collection of a stored backup back into an array of documents. */
const readCollection = async (date, name) => {
  const manifest = await readManifest(date);
  const info = manifest.collections[name];
  if (!info) throw new Error(`No collection "${name}" in backup ${date}`);
  const docs = [];
  for (const part of info.parts) {
    const text = (await downloadBuffer(part)).toString('utf8');
    for (const line of text.split('\n')) if (line) docs.push(EJSON.parse(line, { relaxed: false }));
  }
  return docs;
};

module.exports = { runBackup, listBackupDates, readManifest, readCollection, signedUrl };
