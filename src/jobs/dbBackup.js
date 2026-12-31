'use strict';

// Nightly database backup to Cloudinary. Off by default — set DB_BACKUP=true on Railway to turn it on.
// Runs daily at 02:00 Lagos time, keeps DB_BACKUP_KEEP_DAYS (default 14) days.
// Emails an alert (BACKUP_ALERT_EMAIL, falling back to BREVO_REPLY_TO) if a backup fails or looks wrong.

const cron = require('node-cron');
const { runBackup } = require('../services/dbBackup');
const { sendEmail } = require('../utils/emailService');

const alertEmail = () => process.env.BACKUP_ALERT_EMAIL || process.env.BREVO_REPLY_TO;

const alert = async (subject, lines) => {
  const to = alertEmail();
  if (!to) { console.error('[dbBackup] no alert email configured:', subject); return; }
  const text = lines.join('\n');
  const html = `<p>${lines.map((l) => l.replace(/</g, '&lt;')).join('</p><p>')}</p>`;
  try { await sendEmail({ to, subject, html, text, tags: ['db-backup-alert'], brand: false }); }
  catch (e) { console.error('[dbBackup] could not send alert:', e.message); }
};

const run = async () => {
  try {
    const keepDays = parseInt(process.env.DB_BACKUP_KEEP_DAYS, 10) || 14;
    const r = await runBackup({ keepDays });
    console.log(`[dbBackup] ${r.date}: ${r.totalDocs} documents in ${Object.keys(r.collections).length} collections; pruned ${r.pruned.length} old backup(s)`);
    if (r.warnings.length) await alert('FixNG backup: check this', ['The nightly backup finished but something looks wrong:', ...r.warnings]);
  } catch (err) {
    console.error('[dbBackup] FAILED:', err.message);
    await alert('FixNG backup FAILED', ['The nightly database backup failed.', `Reason: ${err.message}`, 'Your data is not at risk from this alone, but there is no new backup until it is fixed.']);
  }
};

module.exports = () => {
  if (process.env.DB_BACKUP !== 'true') {
    console.log('[dbBackup] disabled (set DB_BACKUP=true to enable)');
    return;
  }
  cron.schedule('0 2 * * *', run, { timezone: 'Africa/Lagos' });
  console.log('[dbBackup] scheduled — daily at 02:00 Lagos time');
};
module.exports.run = run;
