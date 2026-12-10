// Automatic encrypted backups (Deadrop Pro): the stored settings, when one is due, file names, and which old files go.
//
// Turning them on asks for a backup passphrase once. Its Argon2id key (with the salt it was made with) is kept in
// the encrypted store, under kv `autobackup`, so a backup can be made later without asking again. Each file is
// an ordinary .deadrop backup (core/backup.js): the header names the salt, so "Restore a backup" opens it with
// that passphrase. The key never leaves the device; only the encrypted file goes to the folder the person chose.
//
// Backups run only while Deadrop is open and unlocked (the store, and so the key, is closed otherwise).

import { backupKey, encryptBackupWithKey, backupContents, readForBackup, BackupError } from './backup.js';

export const AUTO_KEY = 'autobackup';
export const AUTO_PREFIX = 'deadrop-auto-';
export const AUTO_KEEP = 5;   // the newest five automatic backups stay in the folder; older ones are deleted
const HOUR = 3600e3, DAY = 24 * HOUR;
export const SCHEDULES = [['daily', 'Every day', DAY], ['weekly', 'Every week', 7 * DAY]];
const RETRY = 6 * HOUR;       // after a failed try, wait this long before trying again on its own

const NAME_RE = /^deadrop-auto-\d{4}-\d{2}-\d{2}-\d{4}\.deadrop$/;

/** A new settings record. `folder` is { name, ref, icloud? } from the destination's pick(). */
export async function newAutoBackup(passphrase, every, folder) {
  if (!SCHEDULES.some(([id]) => id === every)) throw new BackupError('Choose how often to back up.');
  if (!folder || typeof folder.name !== 'string') throw new BackupError('Choose a folder for the backups.');
  const { key, salt, kdf } = await backupKey(passphrase);
  return { every, key, salt, kdf, folder: { name: folder.name, ref: folder.ref ?? null, icloud: !!folder.icloud }, last: 0, tried: 0, error: '', createdAt: Date.now() };
}

export const interval = (rec) => (SCHEDULES.find(([id]) => id === rec?.every) || SCHEDULES[0])[2];

/** True when a backup should be made now: none yet, or the last is older than the schedule. Failures back off. */
export function isDue(rec, now = Date.now()) {
  if (!rec?.key) return false;
  if (rec.error && rec.tried && now - rec.tried < RETRY) return false;
  return !rec.last || now - rec.last >= interval(rec) - 5 * 60e3;   // a few minutes early is fine: opening the app at the same time each day
}

/** When the next one is due (ms since epoch), or null when off. */
export const nextDue = (rec) => (rec?.key ? (rec.last ? rec.last + interval(rec) : Date.now()) : null);

export function autoFileName(d = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  return `${AUTO_PREFIX}${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}.deadrop`;
}

export const isAutoFile = (name) => NAME_RE.test(name);

/** Of the names in the backup folder, the automatic backups to delete so that only the newest `keep` stay. Other files are never touched. */
export function toPrune(names, keep = AUTO_KEEP) {
  return names.filter(isAutoFile).sort().reverse().slice(Math.max(1, keep));
}

/** Make one automatic backup from an unlocked store. Returns the file's bytes. */
export async function makeAutoBackup(store, rec) {
  return encryptBackupWithKey(backupContents(await readForBackup(store)), rec);
}
