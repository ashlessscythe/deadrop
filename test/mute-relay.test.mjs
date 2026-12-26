// The real Mailbox from src/relay.js with an in-memory store and a stubbed push service: node test/mute-relay.test.mjs
// A message from a muted sender is stored but sends no push; everyone else still does.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { generateVapid } from '../src/push.js';

registerHooks({
  resolve: (spec, ctx, next) => (spec === 'cloudflare:workers'
    ? { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true }
    : next(spec, ctx)),
});
globalThis.WebSocketRequestResponsePair = class {};
const { Mailbox } = await import('../src/relay.js');

const id = (c) => c.repeat(22);
const keys = await generateVapid();
const data = new Map();
const storage = {
  get: async (k) => data.get(k),
  put: async (k, v) => { for (const [key, val] of typeof k === 'object' ? Object.entries(k) : [[k, v]]) data.set(key, val); },
  delete: async (k) => { let hit = false; for (const x of [k].flat()) hit = data.delete(x) || hit; return hit; },
  list: async ({ prefix, startAfter = '', limit = Infinity }) => new Map([...data].filter(([k]) => k.startsWith(prefix) && k > startAfter).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit)),
  getAlarm: async () => 1, setAlarm: async () => {},
};
let pushes = 0, work = [];
globalThis.fetch = async () => { pushes++; return new Response(null, { status: 201 }); };
const ctx = { storage, getWebSockets: () => [], setWebSocketAutoResponse() {}, waitUntil: (p) => work.push(p) };
const env = { PUSH_CONFIG: { idFromName: (n) => n, get: () => ({ keys: async () => keys }) } };
const box = new Mailbox(ctx, env);
const replies = [];
const ws = { deserializeAttachment: () => ({ ok: true }), send: (s) => replies.push(JSON.parse(s)) };
const owner = async (m) => { await box.webSocketMessage(ws, JSON.stringify({ rid: 1, ...m })); assert.equal(replies.pop().t, 'ok'); };

let clock = 1800000000000;
Date.now = () => clock;
/** Deliver one message a minute later (past the push throttle). Resolves to how many pushes it made. */
async function pushed(tok) {
  clock += 60e3;
  const before = pushes;
  assert.equal(await box.deliver(tok, new Uint8Array([1]), 'https://relay.example'), 202);
  await Promise.all(work.splice(0));
  return pushes - before;
}

const bob = id('b'), carol = id('c');
await owner({ t: 'grant', tok: bob });
await owner({ t: 'grant', tok: carol });
await owner({ t: 'push-set', endpoint: 'https://web.push.apple.com/x' });
assert.equal(await pushed(bob), 1, 'not muted: a push');

await owner({ t: 'mute', tok: bob, until: clock + 3600e3 });
const stored = [...data.keys()].filter((k) => k.startsWith('m:')).length;
assert.equal(await pushed(bob), 0, 'muted: no push');
assert.equal([...data.keys()].filter((k) => k.startsWith('m:')).length, stored + 1, 'but the message is stored');
assert.equal(await pushed(carol), 1, 'another sender still alerts');
await owner({ t: 'grant', tok: bob });
assert.equal(await pushed(bob), 0, 'granting the token again does not lift the mute');
clock += 3600e3;
assert.equal(await pushed(bob), 1, 'the mute ran out');

await owner({ t: 'mute', tok: bob, until: 8640000000000000 });
clock += 365 * 86400e3;
assert.equal(await pushed(bob), 0, 'always');
await owner({ t: 'mute', tok: bob, until: 0 });
assert.equal(await pushed(bob), 1, 'unmuted');
console.log('mute relay tests passed');
