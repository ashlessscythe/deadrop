// node test/mute.test.mjs
// Muted chats: how long a mute lasts and when it stops counting (docs/SYNC.md, O11).
import assert from 'node:assert/strict';
import { FOREVER, MUTE_CHOICES, isMuted, muteUntil, nextMuteEnd, validMute } from '../public/core/mute.js';

const now = 1700000012345, HOUR = 3600e3;
assert.deepEqual(MUTE_CHOICES.map((m) => m.label), ['1 hour', '1 day', 'Always']);

const hour = muteUntil(HOUR, now);
assert.ok(hour >= now + HOUR && hour < now + HOUR + 60e3, 'at least the time asked for, under a minute more');
assert.equal(hour % 60e3, 0, 'a whole minute');
assert.equal(muteUntil(0, now), FOREVER);
assert.ok(!Number.isNaN(new Date(FOREVER).getTime()));

assert.ok(isMuted({ mute: hour }, now));
assert.ok(!isMuted({ mute: hour }, hour), 'over when the time comes');
assert.ok(isMuted({ mute: FOREVER }, now + 1e13));
for (const c of [null, undefined, {}, { mute: 0 }, { mute: 'soon' }, { mute: Infinity }, { mute: -1 }]) assert.ok(!isMuted(c, now));
for (const v of [-1, 1.5, '5', null, NaN, FOREVER + 1]) assert.ok(!validMute(v), String(v));
assert.ok(validMute(0) && validMute(FOREVER));

assert.equal(nextMuteEnd([{ mute: FOREVER }, {}, { mute: now - 1 }], now), null, 'nothing to wait for');
assert.equal(nextMuteEnd([{ mute: now + 900 }, { mute: now + 300 }, { mute: FOREVER }], now), 300);
console.log('mute tests passed');
