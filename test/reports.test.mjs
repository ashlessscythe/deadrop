// Unit tests for src/reports.js (abuse reports) under plain Node: node test/reports.test.mjs
import assert from 'node:assert/strict';

// src/reports.js imports cloudflare:workers for its Durable Object class; give Node a stand-in.
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(s, c, next) { return s === 'cloudflare:workers' ? { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true } : next(s, c); }`));
const { cleanReport, handleReports, MAX_REPORT, Reports, MAIL_TO, MAIL_API, PER_KEY } = await import('../src/reports.js');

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
const added = [], closed = [], closeLog = [];
const env = { REPORTS_TOKEN: 'secret', REPORTS: { idFromName: () => 1, get: () => ({ add: async (x) => { added.push(x); return 204; }, list: async () => added, remove: async () => 204, logClose: async (s, c) => { closeLog.push({ sid: s, corroboration: c }); }, closes: async () => closeLog }) } };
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
// Closing needs a corroboration: report content alone is never enough.
const op = { Authorization: 'Bearer secret' };
for (const body of [{ sid }, { sid, corroboration: '' }, { sid, corroboration: '   ' }, { sid, corroboration: 7 }, { sid, corroboration: 'x'.repeat(2001) }, { sid: 'bad', corroboration: 'ok' }]) {
  assert.equal((await call('POST', '/relay/v1/reports/close', JSON.stringify(body), op)).status, 400, JSON.stringify(body).slice(0, 60));
}
assert.deepEqual(closed, [], 'no mailbox touched without a corroboration');
assert.deepEqual(closeLog, []);
assert.equal((await call('POST', '/relay/v1/reports/close', JSON.stringify({ sid, corroboration: '  three separate reports plus a screenshot from Apple review  ' }), op)).status, 204);
assert.deepEqual(closed, [sid]);
assert.deepEqual(closeLog, [{ sid, corroboration: 'three separate reports plus a screenshot from Apple review' }]);
const closesRes = await call('GET', '/relay/v1/reports/closes', null, op);
assert.equal(closesRes.status, 200);
assert.equal((await closesRes.json())[0].sid, sid);
assert.equal((await call('GET', '/relay/v1/reports/closes')).status, 404, 'the close record needs the token');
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
const realFetch = globalThis.fetch;
let answer = () => Response.json({ id: 'x' });
globalThis.fetch = async (url, init) => { mails.push({ url, headers: new Headers(init.headers), ...JSON.parse(init.body) }); return answer(); };
const mailEnv = { RESEND_API_KEY: 'test-key' };
const box = new Reports(ctx, mailEnv);
const one = cleanReport({ ...base, messages: [{ from: 'reported', text: 'secret words', at: 1 }] });
assert.equal(await box.add(one), 204);
assert.equal(await box.add(cleanReport({ ...base, reason: 'harassment' })), 204);
await Promise.all(pending);
assert.equal(mails.length, 1, 'one email per gap');
assert.equal(mails[0].to, MAIL_TO);
assert.equal(mails[0].url, MAIL_API);
assert.equal(mails[0].headers.get('Authorization'), 'Bearer test-key');
assert.ok(mails[0].headers.get('User-Agent'), 'Resend refuses requests without one');
assert.match(mails[0].subject, /1 abuse report waiting/);
assert.ok(!/Eve|secret words|AAAA|BBBB/.test(JSON.stringify(mails[0])), 'no names, keys or messages in the email');
assert.equal((await box.list()).length, 2);
const failing = new Reports({ storage: fakeStorage(), waitUntil: (p) => pending.push(p) }, mailEnv);
const logged = [], realError = console.error;
console.error = (...a) => logged.push(a.join(' '));
for (const bad of [() => new Response('domain not verified', { status: 403 }), () => { throw new Error('offline'); }]) {
  answer = bad;
  assert.equal(await failing.add(one), 204, 'a failed email still stores the report');
  await Promise.all(pending);
}
console.error = realError;
assert.equal(mails.length, 3, 'after a failure the next report tries again');
assert.match(logged[0], /403 domain not verified/);
assert.match(logged[1], /offline/);
assert.ok(!logged.join().includes('test-key'), 'the key is never logged');
assert.equal((await failing.list()).length, 2);
// Without the key nothing is sent.
const keyless = new Reports({ storage: fakeStorage(), waitUntil: (p) => pending.push(p) }, {});
assert.equal(await keyless.add(one), 204);
await Promise.all(pending);
assert.equal(mails.length, 3);
globalThis.fetch = realFetch;

// At most PER_KEY stored reports about one identity key; the rest are answered the same and dropped.
{
  const st = fakeStorage();
  const capped = new Reports({ storage: st, waitUntil: () => {} }, {});
  const other = cleanReport({ ...base, reported: { ...base.reported, key: 'C'.repeat(43) } });
  for (let i = 0; i < PER_KEY + 10; i++) assert.equal(await capped.add(cleanReport(base)), 204, 'every answer looks accepted');
  assert.equal(await capped.add(other), 204);
  const stored = await capped.list();
  assert.equal(stored.filter((x) => x.reported.key === key).length, PER_KEY, 'capped per key');
  assert.equal(stored.length, PER_KEY + 1, 'other people are still reported');
  assert.equal(await st.get('count'), PER_KEY + 1);
  // Handling one frees a place for that person; the daily sweep recounts.
  assert.equal(await capped.remove(stored.find((x) => x.reported.key === key).id), 204);
  assert.equal(await st.get('k:' + key), PER_KEY - 1);
  await capped.add(cleanReport(base));
  assert.equal((await capped.list()).filter((x) => x.reported.key === key).length, PER_KEY);
  await st.put('k:' + key, 3);   // drifted
  await capped.alarm();
  assert.equal(await st.get('k:' + key), PER_KEY, 'alarm recounts from what is stored');
  // Close records are kept apart from reports and listed for the operator.
  await capped.logClose(sid, 'seen in Apple review too');
  assert.equal((await capped.list()).length, PER_KEY + 1, 'a close record is not a report');
  assert.deepEqual((await capped.closes()).map((c) => [c.sid, c.corroboration]), [[sid, 'seen in Apple review too']]);
}
console.log('reports tests passed');
