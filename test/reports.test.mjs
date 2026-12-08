// Unit tests for src/reports.js (abuse reports) under plain Node: node test/reports.test.mjs
import assert from 'node:assert/strict';

// src/reports.js imports cloudflare:workers for its Durable Object class; give Node a stand-in.
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(s, c, next) { return s === 'cloudflare:workers' ? { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true } : next(s, c); }`));
const { cleanReport, handleReports, MAX_REPORT, Reports, MAIL_TO } = await import('../src/reports.js');

const key = 'A'.repeat(43), sid = 'B'.repeat(22);
const base = { reason: 'spam', note: 'n', reported: { name: 'Eve', key, relay: 'https://deadrop.tonysapps.info/x', sid } };

assert.equal(cleanReport(null), null);
assert.equal(cleanReport({ ...base, reason: 'nope' }), null);
assert.equal(cleanReport({ ...base, reported: { name: 'Eve' } }), null, 'needs the identity key');
const r = cleanReport({ ...base, extra: 'dropped', messages: [
  ...Array.from({ length: 25 }, (_, i) => ({ from: i % 2 ? 'reporter' : 'reported', at: Date.UTC(2026, 11, 1, 13, 37), text: 'm' + i })),
  { from: 'sys', text: 'x' }] });
assert.equal(r.extra, undefined);
assert.equal(r.messages.length, 19, 'last 20 taken, the system line dropped');
assert.equal(r.messages[0].day, '2026-12-01', 'times rounded to the day');
assert.equal(r.reported.relay, 'https://deadrop.tonysapps.info');
assert.equal(cleanReport({ ...base, reported: { ...base.reported, relay: 'javascript:x', sid: '../x' } }).reported.relay, '');
assert.equal(cleanReport({ ...base, note: 'x'.repeat(5000) }).note.length, 1000);

// Routes, with a fake Reports object and mailbox.
const added = [], closed = [];
const env = { REPORTS_TOKEN: 'secret', REPORTS: { idFromName: () => 1, get: () => ({ add: async (x) => { added.push(x); return 204; }, list: async () => added, remove: async () => 204 }) } };
const mailbox = (s) => ({ close: async () => closed.push(s) });
const reply = (status, body = null) => new Response(body, { status });
const call = (method, path, body, headers = {}) => { const req = new Request('https://r.test' + path, { method, body, headers }); return handleReports(req, env, new URL(req.url), reply, mailbox); };

assert.equal((await call('POST', '/relay/v1/report', JSON.stringify(base))).status, 204);
assert.equal(added.length, 1);
assert.equal((await call('POST', '/relay/v1/report', 'not json')).status, 400);
assert.equal((await call('POST', '/relay/v1/report', 'x'.repeat(MAX_REPORT + 1))).status, 413);
assert.equal((await call('GET', '/relay/v1/report')).status, 405);
assert.equal((await call('GET', '/relay/v1/reports')).status, 404, 'operator routes need the token');
assert.equal((await call('GET', '/relay/v1/reports', null, { Authorization: 'Bearer wrong!' })).status, 404);
const list = await call('GET', '/relay/v1/reports', null, { Authorization: 'Bearer secret' });
assert.equal(list.status, 200);
assert.equal((await list.json())[0].reported.name, 'Eve');
assert.equal((await call('POST', '/relay/v1/reports/close', JSON.stringify({ sid }), { Authorization: 'Bearer secret' })).status, 204);
assert.deepEqual(closed, [sid]);
assert.equal((await call('DELETE', '/relay/v1/reports/123e4567-e89b-12d3-a456-426614174000', null, { Authorization: 'Bearer secret' })).status, 204);
delete env.REPORTS_TOKEN;
assert.equal((await call('GET', '/relay/v1/reports', null, { Authorization: 'Bearer undefined' })).status, 404, 'no secret, no operator routes');
// The operator gets a short email, at most one per gap, holding no names, keys or messages.
function fakeStorage() {
  const m = new Map(); let alarm = null;
  return {
    get: async (k) => m.get(k),
    put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix))),
    getAlarm: async () => alarm, setAlarm: async (t) => { alarm = t; },
  };
}
const mails = [], pending = [];
const ctx = { storage: fakeStorage(), waitUntil: (p) => pending.push(p) };
const box = new Reports(ctx, { REPORT_EMAIL: { send: async (m) => { mails.push(m); return { messageId: 'x' }; } } });
const one = cleanReport({ ...base, messages: [{ from: 'reported', text: 'secret words', at: 1 }] });
assert.equal(await box.add(one), 204);
assert.equal(await box.add(cleanReport({ ...base, reason: 'harassment' })), 204);
await Promise.all(pending);
assert.equal(mails.length, 1, 'one email per gap');
assert.equal(mails[0].to, MAIL_TO);
assert.match(mails[0].subject, /1 abuse report waiting/);
assert.ok(!/Eve|secret words|AAAA|BBBB/.test(JSON.stringify(mails[0])), 'no names, keys or messages in the email');
assert.equal((await box.list()).length, 2);
const failing = new Reports({ storage: fakeStorage(), waitUntil: (p) => pending.push(p) }, { REPORT_EMAIL: { send: async () => { throw Object.assign(new Error('no'), { code: 'E_SENDER_DOMAIN_NOT_AVAILABLE' }); } } });
assert.equal(await failing.add(one), 204, 'a failed email still stores the report');
await Promise.all(pending);
assert.equal((await failing.list()).length, 1);
console.log('reports tests passed');
