// Deadrop Pro inside the iPhone app (loaded only there, by ui/pro.js).
//  - Buy through the App Store (the only purchase button shown everywhere).
//  - "Already have a key?": a Polar key bought on the web unlocks Pro too (App Review 3.1.3(b)).
//  - On the United States App Store only, a link to buy on the web (App Review 3.1.1(a) allows it there).
import { PERKS, FREE, isPro, viaAppStore, setAppStorePro } from './pro.js';
import { h, sheet, toast } from './dom.js';

const store = globalThis.DeadropNative.store;
const P = globalThis.ProLine || null;

export async function showProSheet(why) {
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  const body = h('div', { class: 'stack pro-native' });
  const s = sheet('Deadrop Pro', body);

  async function draw() {
    body.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
    if (isPro()) {
      const viaKey = !viaAppStore() && P?.isPro();
      body.replaceChildren(...[
        h('p', {}, 'Deadrop Pro is on. Thank you for supporting Deadrop!'),
        h('ul', { class: 'muted small pro-perks' }, PERKS.map((x) => h('li', {}, x))),
        viaKey ? h('button', { class: 'btn', type: 'button', onclick: async () => { await P.remove(); draw(); } }, 'Remove key from this device') : null].filter(Boolean));
      return;
    }
    const [product, country] = await Promise.all([store.product(), store.storefront()]);
    if (!s.el.open) return;
    const err = h('p', { class: 'error', role: 'alert' });
    const buy = h('button', { class: 'btn primary block', type: 'button', disabled: !product, onclick: async () => {
      err.textContent = ''; buy.disabled = true;
      try {
        if (await store.buy()) { setAppStorePro(true); toast('Deadrop Pro is on. Thank you!'); draw(); return; }
      } catch (ex) { err.textContent = ex.message; }
      buy.disabled = false;
    } }, product ? `Buy Deadrop Pro · ${product.price}` : 'Not available in the App Store right now');
    const restore = h('button', { class: 'btn link', type: 'button', onclick: async () => {
      restore.disabled = true;
      const owned = await store.restore();
      if (owned) { setAppStorePro(true); draw(); return; }
      restore.disabled = false; err.textContent = 'No earlier Deadrop Pro purchase was found for this Apple ID.';
    } }, 'Restore purchase');

    // replaceChildren() turns null into the text "null", so drop the parts that are off.
    body.replaceChildren(...[
      why ? h('p', { class: 'why' }, why) : null,
      h('p', {}, 'One purchase, yours to keep. Deadrop Pro adds:'),
      h('ul', { class: 'small pro-perks' }, PERKS.map((x) => h('li', {}, x))),
      h('p', { class: 'muted small' }, FREE),
      buy, restore, err,
      P ? keyBox() : null,
      P && country === 'USA' ? await webLink() : null].filter(Boolean));
  }

  function keyBox() {
    const input = h('input', { type: 'text', placeholder: 'DROP-…', maxlength: 200, 'aria-label': 'License key', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false' });
    const msg = h('p', { class: 'small', role: 'status' });
    const go = h('button', { class: 'btn', type: 'submit' }, 'Activate');
    return h('form', { class: 'stack', onsubmit: async (e) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      go.disabled = true; msg.textContent = 'Checking…';
      const r = await P.activate(input.value);
      go.disabled = false;
      if (r.ok) { toast('Deadrop Pro is on. Thank you!'); draw(); } else msg.textContent = P.err(r.error);
    } },
    h('h3', {}, 'Already have a key?'),
    h('p', { class: 'muted small' }, 'If you bought Deadrop Pro on the web, paste the key from your email.'),
    h('div', { class: 'row' }, input, go), msg);
  }

  async function webLink() {
    let plan = null;
    try { plan = (await P.plans())?.[0] || null; } catch { /* offline */ }
    if (!plan) return null;
    return h('p', { class: 'muted small' }, 'You can also ',
      h('a', { href: plan.buy, target: '_blank', rel: 'noopener noreferrer' }, `buy it on the web${P.priceLabel(plan) ? ' for ' + P.priceLabel(plan) : ''}`),
      '. The key arrives by email; paste it above.');
  }

  draw();
}
