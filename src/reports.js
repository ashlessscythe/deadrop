// Abuse reports. Messages are end-to-end encrypted, so the relay can never read a chat; a report is
// what the reporting person chooses to hand over from their own device: a reason, an optional note,
// optionally the last messages of that chat, and who they are reporting (name, identity key, and
// mailbox address, so an operator can close that mailbox). Nothing about the reporter is stored:
// no mailbox id, no IP address (this file must not read one; a test enforces it), and times are
// rounded to the day. Reports are erased after REPORT_TTL.
//
//   POST   /relay/v1/report                 anyone: JSON report, answered 204
//   GET    /relay/v1/reports                operator: all stored reports (Authorization: Bearer REPORTS_TOKEN)
//   DELETE /relay/v1/reports/<id>           operator: remove one report once handled
//   POST   /relay/v1/reports/close          operator: body {"sid":"<mailbox id>","corroboration":"<why>"} erases that mailbox on this relay
//   GET    /relay/v1/reports/closes         operator: the record of mailboxes closed, with the corroboration given
// Without the REPORTS_TOKEN secret the operator routes answer 404.
//
// Report content is an unverified lead. It is never, by itself, grounds for closing a mailbox. Anyone can
// send a report about any identity key, and the messages in it are typed by the reporter: nothing proves the
// reporter ever talked to that person or that the messages are real (docs/REPORTS.md). So closing takes a
// `corroboration`: what independent evidence, outside the report content, justifies it. It is kept with the
// close in its own record (not with the reports) for CLOSE_TTL.
//
// At most PER_KEY reports about one identity key are stored at once. Past that a report is answered as if it
// were stored (204) but dropped, so a flood about one person neither piles up nor learns what landed.
//
// New reports also send the operator a short email through Resend (RESEND_API_KEY secret; without it no
// email is sent), at most one per MAIL_GAP. It says only how many reports are waiting and their reasons: no names,
// keys or messages travel by email. If sending fails the report is still
// stored, the reason goes to the Worker's log, and the next report tries again.

import { DurableObject } from 'cloudflare:workers';

const DAY = 86400e3;
export const REPORT_TTL = 90 * DAY;
export const MAX_REPORT = 64 * 1024;     // bytes of JSON per report
export const MAX_REPORTS = 10000;        // stored at once; past this new reports are refused (507)
export const PER_KEY = 25;               // stored reports about one identity key; more are answered 204 and dropped
export const CLOSE_TTL = 365 * DAY;      // how long the record of a close is kept
export const MAX_CORROBORATION = 2000;
export const REASONS = ['spam', 'harassment', 'sexual', 'violence', 'illegal', 'other'];
const MAX_MESSAGES = 20, MAX_TEXT = 2000, MAX_NOTE = 1000, MAX_NAME = 48;
const SID = /^[A-Za-z0-9_-]{22}$/;
const KEY = /^[A-Za-z0-9_-]{40,64}$/;

export const MAIL_TO = 'support@notice.tonysapps.info';
export const MAIL_FROM = 'Deadrop relay <relay@notice.tonysapps.info>';
export const MAIL_API = 'https://api.resend.com/emails';
export const MAIL_GAP = 15 * 60e3;

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Keeps only the fields a report may hold, trimmed to their limits. Returns null when it is not a report. */
export function cleanReport(r) {
  if (!r || typeof r !== 'object' || !REASONS.includes(r.reason)) return null;
  const who = r.reported && typeof r.reported === 'object' ? r.reported : {};
  if (!KEY.test(who.key || '')) return null;
  let relay = '';
  try { const u = new URL(who.relay); if (u.protocol === 'https:') relay = u.origin; } catch { /* left out */ }
  const messages = (Array.isArray(r.messages) ? r.messages : []).slice(-MAX_MESSAGES)
    .filter((m) => m && typeof m === 'object' && (m.from === 'reporter' || m.from === 'reported'))
    .map((m) => ({ from: m.from, day: typeof m.at === 'number' ? new Date(Math.floor(m.at / DAY) * DAY).toISOString().slice(0, 10) : '', text: str(m.text, MAX_TEXT), file: str(m.file, 200) || undefined }));
  return {
    reason: r.reason,
    note: str(r.note, MAX_NOTE),
    reported: { name: str(who.name, MAX_NAME), key: who.key, relay, sid: SID.test(who.sid || '') ? who.sid : '' },
    messages,
  };
}

export class Reports extends DurableObject {
  async add(report) {
    const store = this.ctx.storage;
    const count = (await store.get('count')) || 0;
    if (count >= MAX_REPORTS) return 507;
    const about = 'k:' + report.reported.key;
    const n = (await store.get(about)) || 0;
    if (n >= PER_KEY) return 204;   // same answer as a stored report: a flooder cannot tell
    const day = Math.floor(Date.now() / DAY) * DAY;
    const id = crypto.randomUUID();
    await store.put({ count: count + 1, [about]: n + 1, ['r:' + id]: { id, day: new Date(day).toISOString().slice(0, 10), at: day, ...report } });
    if ((await store.getAlarm()) === null) await store.setAlarm(Date.now() + DAY);
    this.ctx.waitUntil(this.#mail());
    return 204;
  }
  /** Tell the operator that reports are waiting. Never throws; the report is already stored. */
  async #mail() {
    const store = this.ctx.storage;
    if (!this.env.RESEND_API_KEY) return;
    const now = Date.now();
    if (now - ((await store.get('mailedAt')) || 0) < MAIL_GAP) return;
    await store.put('mailedAt', now);
    const waiting = [...(await store.list({ prefix: 'r:' })).values()];
    const reasons = {};
    for (const r of waiting) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
    const lines = Object.entries(reasons).map(([k, n]) => `  ${k}: ${n}`).join('\n');
    try {
      // Resend refuses requests without a User-Agent, and Workers' fetch sends none by default.
      const res = await fetch(MAIL_API, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'deadrop-relay' },
        signal: AbortSignal.timeout(10e3),
        body: JSON.stringify({
          to: MAIL_TO, from: MAIL_FROM,
          subject: `Deadrop: ${waiting.length} abuse report${waiting.length === 1 ? '' : 's'} waiting`,
          text: `There ${waiting.length === 1 ? 'is 1 report' : `are ${waiting.length} reports`} waiting on the relay.\n\n${lines}\n\nRead them with the REPORTS_TOKEN (see README.md, "Abuse reports"):\ncurl -H "Authorization: Bearer $REPORTS_TOKEN" https://deadrop.tonysapps.info/relay/v1/reports\n\nThis email holds no names, keys or messages.\n`,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    } catch (e) {   // the reports are still there
      console.error('report email not sent:', e?.message);
      await store.delete('mailedAt');
    }
  }
  async list() {
    return [...(await this.ctx.storage.list({ prefix: 'r:' })).values()].sort((a, b) => b.at - a.at).map(({ at, ...r }) => r);
  }
  async remove(id) {
    const store = this.ctx.storage;
    const r = await store.get('r:' + id);
    if (!r) return 404;
    await store.delete('r:' + id);
    await store.put('count', Math.max(0, ((await store.get('count')) || 1) - 1));
    const about = 'k:' + r.reported?.key, n = (await store.get(about)) || 0;
    if (n > 1) await store.put(about, n - 1); else await store.delete(about);
    return 204;
  }
  /** Keep the operator's record of a close: when, which mailbox, and the corroboration they gave. */
  async logClose(sid, corroboration) {
    const store = this.ctx.storage;
    const day = Math.floor(Date.now() / DAY) * DAY;
    const id = crypto.randomUUID();
    await store.put('c:' + id, { id, day: new Date(day).toISOString().slice(0, 10), at: day, sid, corroboration });
    if ((await store.getAlarm()) === null) await store.setAlarm(Date.now() + DAY);
  }
  async closes() {
    return [...(await this.ctx.storage.list({ prefix: 'c:' })).values()].sort((a, b) => b.at - a.at).map(({ at, ...c }) => c);
  }
  async alarm() {
    const store = this.ctx.storage;
    const now = Date.now();
    const old = [
      ...[...(await store.list({ prefix: 'r:' }))].filter(([, r]) => now - r.at > REPORT_TTL),
      ...[...(await store.list({ prefix: 'c:' }))].filter(([, c]) => now - c.at > CLOSE_TTL),
      ...(await store.list({ prefix: 'k:' })),   // recounted below from the reports that are left
    ].map(([k]) => k);
    for (let i = 0; i < old.length; i += 128) await store.delete(old.slice(i, i + 128));
    const left = [...(await store.list({ prefix: 'r:' })).values()];
    const per = {};
    for (const r of left) if (r.reported?.key) per['k:' + r.reported.key] = (per['k:' + r.reported.key] || 0) + 1;
    const counts = Object.entries(per);
    for (let i = 0; i < counts.length; i += 128) await store.put(Object.fromEntries(counts.slice(i, i + 128)));
    await store.put('count', left.length);
    if (left.length || (await store.list({ prefix: 'c:', limit: 1 })).size) await store.setAlarm(now + DAY);
  }
}

async function allowed(limiter, key) {
  if (!limiter) return true;
  try { return (await limiter.limit({ key })).success; } catch { return true; }
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Handles /relay/v1/report and /relay/v1/reports*. `reply(status, body?)` adds the relay's headers. */
export async function handleReports(request, env, url, reply, mailbox) {
  const reports = () => env.REPORTS.get(env.REPORTS.idFromName('v1'));
  if (url.pathname === '/relay/v1/report') {
    if (request.method !== 'POST') return reply(405);
    if (Number(request.headers.get('Content-Length') || 0) > MAX_REPORT) return reply(413);
    const text = await request.text();
    if (text.length > MAX_REPORT) return reply(413);
    let report;
    try { report = cleanReport(JSON.parse(text)); } catch { report = null; }
    if (!report) return reply(400);
    // A flood of reports must not crowd out real ones: a few a minute about any one person, and a
    // modest number a minute in all (per Cloudflare location). Busy answers 429; the app says to try later.
    if (!(await allowed(env.REPORT_LIMIT, 'about:' + report.reported.key)) || !(await allowed(env.REPORT_LIMIT, 'all'))) return reply(429);
    return reply(await reports().add(report));
  }
  // Operator routes.
  if (!env.REPORTS_TOKEN || !sameSecret(request.headers.get('Authorization') || '', 'Bearer ' + env.REPORTS_TOKEN)) return reply(404);
  if (url.pathname === '/relay/v1/reports' && request.method === 'GET') {
    return new Response(JSON.stringify(await reports().list(), null, 2), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }
  if (url.pathname === '/relay/v1/reports/closes' && request.method === 'GET') {
    return new Response(JSON.stringify(await reports().closes(), null, 2), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }
  if (url.pathname === '/relay/v1/reports/close' && request.method === 'POST') {
    // A report alone never closes a mailbox: the operator must say what else backs it up (see the top of this file).
    let body;
    try { body = await request.json(); } catch { /* bad body */ }
    const sid = body?.sid;
    const why = typeof body?.corroboration === 'string' ? body.corroboration.trim() : '';
    if (!SID.test(sid || '') || !why || why.length > MAX_CORROBORATION) return reply(400);
    await reports().logClose(sid, why);
    await mailbox(sid).close();
    return reply(204);
  }
  const m = /^\/relay\/v1\/reports\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (m && request.method === 'DELETE') return reply(await reports().remove(m[1]));
  return reply(404);
}
