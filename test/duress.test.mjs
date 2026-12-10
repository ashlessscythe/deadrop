// node test/duress.test.mjs
// Which entries count as a duress PIN (docs/SPEC.md, D2 and D3). No browser needed.
import assert from 'node:assert/strict';
import { PIN_RE, NEW_PIN_RE } from '../public/core/store.js';

for (const pin of ['1234', '12345', '123456', '12345678']) assert.ok(PIN_RE.test(pin), `${pin} should still open a decoy`);
for (const pin of ['123', '123456789', '12a4', ' 1234', '１２３４']) assert.ok(!PIN_RE.test(pin), `${pin} should not be tried as a PIN`);
for (const pin of ['123456', '1234567', '12345678']) assert.ok(NEW_PIN_RE.test(pin), `${pin} should be allowed as a new PIN`);
for (const pin of ['1234', '12345', '123456789']) assert.ok(!NEW_PIN_RE.test(pin), `${pin} should be refused as a new PIN`);
console.log('ok  a new PIN needs 6 to 8 digits; 4 to 8 still unlock');
