// Pro for the small apps: one license key per product line, shared by every app in that line.
//   Sound Pro   (line "sound"):   Scoop, Ambient, Voidcast. $1.49/month or $8.99 lifetime.
//   Utility Pro (line "utility"): Touch the Fishy, and the utility apps that come after it. $2.99 lifetime.
//   Deadrop Pro (line "deadrop"): the Deadrop messenger only, looks only (themes, backgrounds, bubble styles). $3.99 lifetime.
//   Tally Pro   (line "tally"):   Tally only (counting people: bigger sessions, more vote options, names and CSV export). $1.25 day pass, $4.99/month, $39/year or $99 lifetime.
//   Games       (line = the game's PLANS key, e.g. "lodewalkers"): the full game after the web demo. Pay what you want,
//               one key per game. Pass init({ game: { key, name, prefix } }); shared/game-demo.js does this for the games.
// A page whose CSP forbids inline styles links pro-line.css (generated from CSS below by scripts/sync_shared.py) instead.
// Classic script (no modules), so every app loads it with <script src="pro-line.js"></script> and then calls
// ProLine.init(...). The canonical copy is shared/pro-line.js; each app's public/ holds an identical copy, and scripts/ci.py
// fails if they drift (run `python3 scripts/sync_shared.py` after editing it).
//
// What the paywall promises (keep these true):
//  - nothing that was free before Sound Pro is ever locked;
//  - a free user never touches the network (no key stored = no call);
//  - offline never locks Pro by itself: only an explicit "not valid" answer from the server does, or 14 days without one;
//  - each line is its own product: a key from another line (Language Pro, Studio Pro, the other line here) gets "wrong_product".
//
// App API (window.ProLine):
//   init({ line: 'sound' | 'utility' | 'deadrop' | 'tally', app, perks: [..], free: '..', onChange(state) })
//   init({ game: { key: 'lodewalkers', name: 'Lodewalkers', prefix: 'LODE' }, app, perks, free, onChange })   a game's full-game key
//        call once, first thing; also opens the dialog for #pro / #/pro?code=X links
//   isPro()  state()  ('none' | 'active' | 'lapsed' | 'stale')  onChange(fn)
//   open({ why, code })   the Sound Pro dialog
//   lock(what)            "<what>: part of Sound Pro." and the dialog
//   gate(what)            true when Pro is on; otherwise shows the lock and returns false
(function (root) {
  'use strict';
  let API = 'https://pro.drazenfire.workers.dev';
  const LINES = {
    sound: { name: 'Sound Pro', apps: 'Scoop, Ambient and Voidcast', count: 'all three apps', prefix: 'SOUND', order: ['sound-monthly', 'sound-lifetime'], gift: 'sound-lifetime',
      plans: { 'sound-monthly': ['Monthly', 'Cancel any time.'], 'sound-lifetime': ['Lifetime', 'Pay once, keep it forever.'] } },
    utility: { name: 'Utility Pro', apps: 'every utility app, starting with Touch the Fishy', count: 'every utility app', prefix: 'UTIL', order: ['utility-lifetime'], gift: 'utility-lifetime',
      plans: { 'utility-lifetime': ['Lifetime', 'Pay once. New utility apps are included.'] } },
    deadrop: { name: 'Deadrop Pro', apps: 'Deadrop', count: 'Deadrop', prefix: 'DROP', order: ['deadrop-lifetime'], gift: 'deadrop-lifetime', solo: true,
      plans: { 'deadrop-lifetime': ['Lifetime', 'Pay once, keep it forever.'] } },
    tally: { name: 'Tally Pro', apps: 'Tally', count: 'Tally', prefix: 'TALLY', order: ['tally-day', 'tally-monthly', 'tally-yearly', 'tally-lifetime'], gift: 'tally-lifetime', solo: true,
      plans: { 'tally-day': ['Day pass', 'For one event. Works for 24 hours from purchase.'], 'tally-monthly': ['Monthly', 'Cancel any time.'], 'tally-yearly': ['Yearly', 'For regular hosts. Best value after a few months.'], 'tally-lifetime': ['Lifetime', 'Pay once, keep it forever.'] } },
  };
  // A game is its own line, named by its PLANS key; its plan is listed under /api/plans?group=game.
  function gameLine(g) {
    return { name: g.name + ': full game', apps: g.name, count: g.name, prefix: g.prefix || 'GAME', order: [g.key], gift: g.key, solo: true, game: true, group: 'game',
      plans: { [g.key]: ['Full game', 'Pay what you want above the minimum. Includes the offline download to keep.'] } };
  }
  let LINE = 'sound', L = LINES.sound, KEY = 'sound.pro';
  const GRACE = 14 * 24 * 3600 * 1000, RECHECK = 24 * 3600 * 1000, TIMEOUT = 8000;
  const LAPSE = new Set(['revoked', 'disabled', 'expired', 'unknown_key', 'not_activated', 'bad_key']);

  // ---- storage, clock, network (swappable in tests) ----
  const mem = new Map();
  let store = {
    get: () => { try { return JSON.parse(root.localStorage.getItem(KEY) || 'null'); } catch { return mem.get(KEY) || null; } },
    set: (v) => { try { root.localStorage.setItem(KEY, JSON.stringify(v)); } catch { mem.set(KEY, v); } },
  };
  let fetchImpl = (...a) => root.fetch(...a);
  let clock = () => Date.now();
  const listeners = new Set();
  const blank = () => ({ key: '', activation: '', status: 'none', plan: '', checkedAt: 0, okAt: 0 });
  const pro = () => ({ ...blank(), ...(store.get() || {}) });
  const save = (patch) => { const before = state(); store.set({ ...pro(), ...patch }); const after = state(); if (after !== before) listeners.forEach((f) => { try { f(after); } catch (e) { setTimeout(() => { throw e; }); } }); };

  function isPro() { const p = pro(); return p.status === 'active' && !!p.key && clock() - (p.okAt || 0) < GRACE; }
  function state() { const p = pro(); if (p.status === 'active' && p.key) return isPro() ? 'active' : 'stale'; return p.status === 'lapsed' ? 'lapsed' : 'none'; }
  function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  async function call(path, { method = 'GET', body } = {}) {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctl ? setTimeout(() => ctl.abort(), TIMEOUT) : 0;
    try {
      const res = await fetchImpl(API + path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined, signal: ctl ? ctl.signal : undefined });
      if (!res.ok && res.status !== 429) return { _http: res.status };
      return await res.json();
    } catch { return null; } finally { clearTimeout(t); }
  }
  const down = (r) => !r || r._http;
  const ACT_ERR = { limit_reached: 'limit', unknown_key: 'unknown', bad_key: 'format', rate_limited: 'busy', unreachable: 'offline', wrong_product: 'wrong' };
  const err = (code) => (ERRORS[code] || ERRORS.error).replace('{name}', L.name);
  const ERRORS = {
    format: 'That does not look like a license key. Paste the whole thing from your email.',
    unknown: 'That key was not found. Check it for typos, or paste it again from your email.',
    wrong: 'That key is for another product. This app needs a {name} key.',
    limit: 'This key is already on 5 devices. Remove it from one of them ({name}, Remove key), then try again.',
    offline: 'Could not reach the server. Check your connection and try again.',
    busy: 'Too many tries. Wait a little and try again.',
    invalid: 'This key is not valid any more. It may have been cancelled or refunded.',
    expired: 'This key has expired.',
    error: 'Something went wrong. Please try again in a moment.',
  };

  async function activate(raw, label) {
    const key = String(raw || '').replace(/\s+/g, '');
    if (key.length < 8 || key.length > 200) return { ok: false, error: 'format' };
    const a = await call('/api/license/activate', { method: 'POST', body: { key, label: label || deviceLabel(), line: LINE } });
    if (down(a)) return { ok: false, error: 'offline' };
    if (!a.ok) return { ok: false, error: ACT_ERR[a.status] || 'error' };
    const v = await call('/api/license/validate', { method: 'POST', body: { key, activation_id: a.activationId, line: LINE } });
    if (down(v) || !v.valid) {
      call('/api/license/deactivate', { method: 'POST', body: { key, activation_id: a.activationId } });
      return { ok: false, error: down(v) ? 'offline' : v.status === 'expired' ? 'expired' : v.status === 'wrong_product' ? 'wrong' : 'invalid' };
    }
    save({ key, activation: a.activationId, status: 'active', plan: v.plan || '', checkedAt: clock(), okAt: clock() });
    return { ok: true };
  }
  async function recheck({ force = false } = {}) {
    const p = pro();
    if (!p.key || !p.activation) return 'none';
    if (!force && clock() - (p.checkedAt || 0) < RECHECK) return 'fresh';
    const v = await call('/api/license/validate', { method: 'POST', body: { key: p.key, activation_id: p.activation, line: LINE } });
    if (down(v)) return 'offline';
    if (v.valid) save({ status: 'active', checkedAt: clock(), okAt: clock(), plan: v.plan || p.plan });
    else if (LAPSE.has(v.status)) save({ status: 'lapsed', checkedAt: clock() });
    else return 'offline';
    return v.valid ? 'ok' : 'lapsed';
  }
  async function remove() {
    const p = pro();
    if (p.key && p.activation) await call('/api/license/deactivate', { method: 'POST', body: { key: p.key, activation_id: p.activation } });
    save(blank());
  }

  let plansCache = null;
  async function plans() {
    if (plansCache && clock() - plansCache.at < 600000) return plansCache.list;
    const r = await call('/api/plans?group=' + (L.group || LINE));
    const list = r && Array.isArray(r.plans) ? r.plans.filter((p) => p && typeof p.key === 'string' && typeof p.buy === 'string' && p.buy.startsWith('https://') && (!L.game || L.order.includes(p.key))) : null;
    if (!list) return [];
    list.sort((a, b) => (L.order.indexOf(a.key) + 1 || 99) - (L.order.indexOf(b.key) + 1 || 99));
    plansCache = { at: clock(), list };
    return list;
  }
  function money(c, cur) {
    try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(cur || 'usd').toUpperCase(), minimumFractionDigits: c % 100 ? 2 : 0 }).format(c / 100); }
    catch { return '$' + (c / 100).toFixed(c % 100 ? 2 : 0); }
  }
  function priceLabel(p) {
    if (p && p.kind === 'pwyw') return Number.isFinite(p.minimum) && p.minimum > 0 ? money(p.minimum, p.currency) + ' minimum' : 'Pay what you want';
    if (!p || p.kind !== 'fixed' || !Number.isFinite(p.amount)) return '';
    return money(p.amount, p.currency);
  }
  const cleanCode = (raw) => { const c = String(raw || '').trim(); return /^[A-Za-z0-9]{1,64}$/.test(c) ? c : ''; };
  function buyUrl(plan, code) { const c = cleanCode(code); if (!plan || !c) return plan ? plan.buy : ''; const u = new URL(plan.buy); u.searchParams.set('code', c); return u.toString(); }
  const giftPlan = (list) => (list || []).find((p) => p.key === L.gift) || null;
  function proLink(hash) { const m = String(hash || '').match(/^#\/?pro(?:\?(.*))?$/); if (!m) return null; return { code: cleanCode(new URLSearchParams(m[1] || '').get('code')) }; }
  function deviceLabel(ua) {
    ua = ua == null ? (root.navigator ? root.navigator.userAgent : '') : ua;
    const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'device';
    return `${cfg.app} on ${os}`;
  }

  // ---- the dialog ----
  const cfg = { app: 'this app', perks: [], free: '' };
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'class') e.className = v; else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : String(k));
    return e;
  }
  const CSS = `
.spro-back{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;padding:16px;font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#eceaf4;-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px)}
.spro{width:min(440px,100%);max-height:calc(100dvh - 32px);overflow:auto;background:#16141f;border:1px solid #ffffff22;border-radius:18px;padding:20px 20px 16px;box-shadow:0 20px 60px #000a}
.spro{letter-spacing:normal;text-align:left;font-weight:400;text-transform:none}
.spro h2{margin:0 0 6px;font-size:20px;letter-spacing:.02em;text-transform:none;text-align:left;color:inherit;font-weight:600}
.spro b{font-weight:600}
.spro p{margin:8px 0}.spro ul{margin:8px 0 10px;padding-left:20px}.spro li{margin:3px 0}
.spro .why{background:#ffffff10;border-radius:10px;padding:8px 10px}.spro .bad{color:#ff9a9a}
.spro .hint{font-size:13px;color:#a9a6b8;margin:6px 0}
.spro .plans{display:grid;gap:8px;margin:12px 0}
.spro .plan{display:grid;grid-template-columns:1fr auto;gap:2px 10px;padding:10px 12px;border-radius:12px;background:#ffffff0d;border:1px solid #ffffff1f;color:inherit;text-decoration:none}
.spro .plan:hover,.spro .plan:focus-visible{border-color:#c9a7ff;outline:none}
.spro .plan b{font-size:16px}.spro .plan .pr{font-weight:600;text-align:right}.spro .plan .nt{font-size:13px;color:#a9a6b8}.spro .plan .go{font-size:13px;color:#c9a7ff;text-align:right}
.spro details{margin:8px 0}.spro summary{cursor:pointer;color:#c9a7ff}
.spro .row{display:flex;gap:8px;margin:6px 0}.spro input{flex:1;min-width:0;font:16px ui-monospace,monospace;padding:8px 10px;border-radius:9px;border:1px solid #ffffff33;background:#0c0b12;color:inherit}
.spro button,.spro .btn{font:inherit;font-size:14px;padding:8px 12px;border-radius:9px;border:1px solid #ffffff33;background:#ffffff12;color:inherit;cursor:pointer;text-decoration:none;display:inline-block}
.spro button.pri{background:#8b5cf6;border-color:#8b5cf6;color:#fff}.spro button:disabled{opacity:.6}
.spro .foot{display:flex;justify-content:flex-end;margin-top:12px}
.spro-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483001;background:#2a2340;color:#fff;padding:10px 16px;border-radius:12px;font:14px system-ui,sans-serif;box-shadow:0 8px 30px #0008}
.spro-lock::after{content:" \\1F512";font-size:.8em}`;
  let cssDone = false;
  const css = () => { if (cssDone) return; cssDone = true; if (!document.querySelector('link[href$="pro-line.css"]')) document.head.append(h('style', null, CSS)); };
  function toast(msg) { css(); const t = h('div', { class: 'spro-toast', role: 'status' }, msg); document.body.append(t); setTimeout(() => t.remove(), 3200); }

  let openEl = null;
  function open({ why = '', code = '' } = {}) {
    css();
    if (openEl) openEl.remove();
    let alive = true, disc = cleanCode(code), list = [];
    const back = h('div', { class: 'spro-back', onpointerdown: (e) => { if (e.target === back) close(); } });
    const box = h('div', { class: 'spro', role: 'dialog', 'aria-modal': 'true', 'aria-label': L.name });
    back.append(box);
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    // Keys typed in the dialog (a key, a code) stay in it: games and apps listen for letters on window and document.
    const keep = (e) => { if (e.type === 'keydown' && e.key === 'Escape') close(); e.stopPropagation(); };
    ['keydown', 'keyup', 'keypress'].forEach((t) => back.addEventListener(t, keep));
    ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'click', 'wheel', 'touchstart', 'touchmove', 'touchend', 'contextmenu'].forEach((t) => back.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
    const close = () => { alive = false; off(); back.remove(); document.removeEventListener('keydown', onKey); if (openEl === back) openEl = null; };
    const off = onChange(() => { if (alive) draw(); });
    document.addEventListener('keydown', onKey);

    const planBox = h('div', { class: 'plans' }), giftBox = h('div');
    const drawPlans = () => {
      planBox.textContent = '';
      if (!list.length) { planBox.append(h('div', { class: 'hint' }, 'The plans could not be loaded. Check your connection.'), h('button', { onclick: load }, 'Try again')); return; }
      for (const p of list) {
        let [name, note] = L.plans[p.key] || [p.name, ''];
        if (p.kind === 'pwyw' && Number.isFinite(p.preset) && p.preset > 0) note = money(p.preset, p.currency) + ' suggested. ' + note;
        const price = priceLabel(p), per = p.interval === 'month' ? ' / month' : p.interval === 'year' ? ' / year' : '';
        planBox.append(h('a', { class: 'plan', href: buyUrl(p, disc), target: '_blank', rel: 'noopener noreferrer' }, h('b', null, name), h('span', { class: 'pr' }, price ? price + per : ''), h('span', { class: 'nt' }, note), h('span', { class: 'go' }, 'Choose')));
      }
    };
    const drawGift = () => {
      giftBox.textContent = '';
      const gp = giftPlan(list); if (!gp) return;
      const price = priceLabel(gp);
      giftBox.append(h('details', null, h('summary', null, L.game ? `Give ${L.apps} as a gift` : `Give ${L.name} as a gift`),
        h('div', { class: 'hint' }, (L.game ? 'Buy a copy for someone else.' : 'Buy a Lifetime key for someone else.') + ' It arrives in your email; forward it and they paste it under "Already have a key?".'),
        h('a', { class: 'btn', href: buyUrl(gp, disc), target: '_blank', rel: 'noopener noreferrer' }, 'Buy a gift key' + (price ? ' · ' + price : ''))));
    };
    async function load() { planBox.textContent = ''; planBox.append(h('div', { class: 'hint' }, 'Loading plans…')); list = await plans(); if (!alive) return; drawPlans(); drawGift(); }

    const codeBox = () => {
      const note = h('div', { class: 'hint', role: 'status' }, disc ? `Code ${disc} will be filled in at checkout.` : '');
      const input = h('input', { type: 'text', value: disc, placeholder: 'CODE', maxlength: '64', 'aria-label': 'Discount code', autocapitalize: 'characters', spellcheck: 'false' });
      const apply = () => { const raw = input.value.trim(), c = cleanCode(raw); if (raw && !c) { note.textContent = 'Codes use only letters and numbers.'; return; } disc = c; input.value = c; note.textContent = c ? `Code ${c} will be filled in at checkout.` : ''; if (list.length) { drawPlans(); drawGift(); } };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
      input.addEventListener('change', apply);
      return h('details', { open: !!disc }, h('summary', null, 'Have a discount code?'), h('div', { class: 'row' }, input, h('button', { onclick: apply }, 'Apply')), note);
    };
    const keyBox = () => {
      const msg = h('div', { class: 'hint', role: 'status' });
      const input = h('input', { type: 'text', placeholder: L.prefix + '-…', maxlength: '200', 'aria-label': 'License key', autocapitalize: 'characters', spellcheck: 'false' });
      const go = h('button', { class: 'pri' }, 'Activate');
      const submit = async () => {
        go.disabled = true; go.textContent = 'Checking…'; msg.textContent = ''; msg.classList.remove('bad');
        const r = await activate(input.value);
        if (!alive) return;
        if (r.ok) { toast(L.game ? `The full game is unlocked. Thank you!` : `${L.name} is on. Thank you!`); draw(); return; }
        go.disabled = false; go.textContent = 'Activate'; msg.textContent = err(r.error); msg.classList.add('bad');
      };
      go.addEventListener('click', submit);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      return h('div', null, h('b', null, 'Already have a key?'), h('div', { class: 'row' }, input, go), msg, h('div', { class: 'hint' }, `After you pay, your key arrives by email. It works on up to 5 devices, in ${L.count}.`));
    };

    function draw() {
      box.textContent = '';
      const st = state();
      box.append(h('h2', null, '★ ' + L.name));
      if (st === 'active') {
        const status = h('div', { class: 'hint', role: 'status' });
        const chk = h('button', { onclick: async () => { chk.disabled = true; status.textContent = 'Checking…'; const r = await recheck({ force: true }); if (!alive) return; if (r === 'lapsed') draw(); else { status.textContent = r === 'offline' ? err('offline') : 'Pro confirmed.'; chk.disabled = false; } } }, 'Check again');
        box.append(h('p', null, L.game ? `The full game is unlocked on this device. Thank you!` : L.solo ? `${L.name} is active in ${cfg.app}. Thank you!` : `${L.name} is active in ${cfg.app}. The same key works in ${L.apps}. Thank you!`),
          h('div', { class: 'row' }, chk, h('button', { onclick: async () => { if (!root.confirm('Remove the key from this device? This frees one of your 5 device slots.')) return; await remove(); if (alive) draw(); } }, 'Remove key from this device')),
          status, giftBox);
      } else {
        if (why) box.append(h('p', { class: 'why' }, why));
        if (st === 'lapsed') box.append(h('p', { class: 'why bad' }, `Your ${L.name} key is no longer valid (it may have been cancelled or refunded). ` + (L.game ? 'The demo limit applies again.' : 'Pro extras are locked; everything else works as before.')));
        if (st === 'stale') box.append(h('p', { class: 'why bad' }, `${L.name} could not be confirmed for 14 days. Connect to the internet and check again.`));
        box.append(h('p', null, L.game ? 'The full game adds:' : L.solo ? `${L.name} adds:` : `One key for ${L.apps}. In ${cfg.app}, Pro adds:`),
          h('ul', null, cfg.perks.map((b) => h('li', null, b))),
          cfg.free ? h('div', { class: 'hint' }, cfg.free) : null,
          planBox, codeBox(), keyBox(), giftBox,
          h('div', { class: 'hint' }, (L.game ? `This key unlocks ${L.apps} only; the other games and the Pro keys are sold separately.` : `${L.name} does not include ${Object.values(LINES).filter((x) => x !== L && !x.game).map((x) => x.name).concat('Language Pro', 'Studio Pro').join(', ')} or the games, which are sold separately.`) + ' Payments are handled by Polar; prices in USD. Your key stays on this device: no account, no tracking.'));
      }
      load();
      box.append(h('div', { class: 'foot' }, h('button', { class: 'pri', onclick: close }, L.game && st !== 'active' ? 'Keep playing the demo' : 'Close')));
    }
    draw();
    document.body.append(back); openEl = back;
    return close;
  }
  const lock = (what) => open({ why: `${what}: part of ${L.name}.` });
  const gate = (what) => { if (isPro()) return true; lock(what); return false; };

  function init(o = {}) {
    if (o.game && /^[a-z0-9-]{1,20}$/.test(o.game.key || '')) { LINE = o.game.key; L = gameLine(o.game); KEY = LINE + '.full'; }
    else if (o.line && LINES[o.line]) { LINE = o.line; L = LINES[o.line]; KEY = LINE + '.pro'; }
    Object.assign(cfg, o);
    if (typeof o.onChange === 'function') onChange(o.onChange);
    const fromHash = () => { const l = proLink(root.location && root.location.hash); if (!l) return; open({ code: l.code }); try { root.history.replaceState(null, '', root.location.pathname + root.location.search); } catch {} };
    if (typeof document !== 'undefined') {
      fromHash(); root.addEventListener('hashchange', fromHash);
      // Re-check the key at most once a day; only with a key stored, so free users never touch the network.
      setTimeout(() => recheck(), 4000);
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') recheck(); });
    }
  }

  root.ProLine = {
    init, isPro, state, onChange, open, lock, gate, recheck, activate, remove, plans, priceLabel, cleanCode, buyUrl, giftPlan, proLink, deviceLabel, err, toast, line: () => LINE, name: () => L.name,
    _test: { setFetch: (f) => { fetchImpl = f; }, setNow: (f) => { clock = f; }, setStore: (s) => { store = s; }, setApi: (u) => { API = u; }, resetPlans: () => { plansCache = null; } },
  };
})(typeof window !== 'undefined' ? window : globalThis);
