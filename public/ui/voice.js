// Voice messages: recording in the composer, and the player inside a bubble.
//
// A recording is sent as an ordinary file (encrypted per recipient like any other, docs/SPEC.md A3)
// with a `voice` note: its length and a small waveform. Apps without voice messages show it as a file
// to save. Only audio from a voice message is ever played, from a blob: URL in an <audio> element that
// is never put in the page; nothing plays by itself.
//
// Format: AAC in MP4 where the browser can record it (Safari, the iOS and Mac apps, Chrome 126+),
// because every platform plays it. Otherwise Opus in WebM (Firefox, older Chrome); Safari plays that too.

import { h, icon, toast, haptic } from './dom.js';
import { MAX_VOICE_MS, VOICE_TYPES, voiceLabel, waveform } from '../core/files.js';
import { native } from '../core/platform.js';
import { save } from './files.js';

const FORMATS = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/aac', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
const EXT = { 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3' };
const MIN_MS = 700;
const RATES = [1, 1.5, 2];

export const canRecord = () => !!(globalThis.MediaRecorder && navigator.mediaDevices?.getUserMedia);

function recordFormat() {
  for (const f of FORMATS) { try { if (MediaRecorder.isTypeSupported(f)) return f; } catch { /* old browser */ } }
  return '';
}
/** The plain audio type of what was recorded: Chrome may say video/webm for an audio-only recording. */
function audioType(t) {
  const base = String(t || '').split(';')[0].trim().toLowerCase().replace(/^video\//, 'audio/');
  return VOICE_TYPES.includes(base) ? base : null;
}

function micError(ex) {
  if (ex?.name === 'NotAllowedError' || ex?.name === 'SecurityError') {
    return native ? 'Deadrop is not allowed to use the microphone. Turn it on in Settings > Deadrop.' : 'The microphone is blocked for this site. Allow it in the browser\'s site settings and try again.';
  }
  if (ex?.name === 'NotFoundError' || ex?.name === 'OverconstrainedError') return 'No microphone was found.';
  if (ex?.name === 'NotReadableError') return 'The microphone is in use by another app.';
  return 'Recording could not start on this device.';
}

/**
 * Start recording. `onLevel(level 0..1, ms)` runs about ten times a second. Returns
 * { stop() -> Promise<{ bytes, name, type, voice } | null>, cancel() }. Throws a readable Error if the
 * microphone cannot be used.
 */
export async function record({ onLevel } = {}) {
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }); }
  catch (ex) { throw new Error(micError(ex)); }
  const fmt = recordFormat();
  let rec;
  try { rec = fmt ? new MediaRecorder(stream, { mimeType: fmt, audioBitsPerSecond: 48000 }) : new MediaRecorder(stream); }
  catch { try { rec = new MediaRecorder(stream); } catch { stream.getTracks().forEach((t) => t.stop()); throw new Error('Recording is not supported here.'); } }
  const chunks = [];
  rec.addEventListener('dataavailable', (e) => { if (e.data?.size) chunks.push(e.data); });
  const stopped = new Promise((resolve) => rec.addEventListener('stop', resolve, { once: true }));
  // Levels for the waveform. If audio processing is unavailable the bars stay flat; the recording still works.
  const levels = [];
  let ctx = null, analyser = null, buf = null;
  try {
    ctx = new (globalThis.AudioContext || globalThis.webkitAudioContext)();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    buf = new Float32Array(analyser.fftSize);
    ctx.resume?.().catch(() => {});
  } catch { ctx = null; analyser = null; }
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  rec.start(1000);
  let ended = false;
  const timer = setInterval(() => {
    let level = 0;
    if (analyser) {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      level = Math.min(1, Math.sqrt(sum / buf.length) * 4);
    }
    levels.push(level);
    onLevel?.(level, elapsed());
  }, 100);
  const finish = async () => {
    if (ended) return false;
    ended = true;
    clearInterval(timer);
    if (rec.state !== 'inactive') { try { rec.requestData?.(); } catch { /* not recording */ } rec.stop(); await stopped; }
    stream.getTracks().forEach((t) => t.stop());   // lets go of the mic (and, on iOS, the record audio route)
    ctx?.close().catch(() => {});
    return true;
  };
  return {
    elapsed,
    async stop() {
      const ms = Math.min(elapsed(), MAX_VOICE_MS);
      if (!(await finish())) return null;
      const type = audioType(rec.mimeType) || audioType(chunks[0]?.type) || audioType(fmt);
      if (!type) throw new Error('This device recorded in a format Deadrop cannot send.');
      if (ms < MIN_MS) return null;
      const bytes = new Uint8Array(await new Blob(chunks, { type }).arrayBuffer());
      if (!bytes.length) throw new Error('Nothing was recorded. Check the microphone and try again.');
      const d = new Date();
      const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
      return { bytes, type, name: `Voice message ${stamp}.${EXT[type]}`, voice: { ms, w: waveform(levels) } };
    },
    cancel: () => finish(),
  };
}

/**
 * The mic button for the composer. `target()` returns { cid, links, onSent } for where the recording goes, or
 * null when it cannot be sent there.
 *
 * Touch (WhatsApp-style): hold to record, release to send. While holding, slide left to lock the recording
 * so the finger can come off, or slide up to throw it away. A locked recording has Delete, Stop and Send;
 * Stop shows a preview to play back before sending or deleting it. A mouse click or the keyboard starts a
 * locked recording straight away, since there is nothing to hold.
 */
const LOCK_PX = 70, CANCEL_PX = 70, TAP_MS = 350;

export function micButton(M, target) {
  let lastPointer = '';
  let s = null;   // { mode: 'hold'|'locked'|'preview', bar, form, rec, startX, startY, pointerId, down, clip, audio, url }
  const btn = h('button', {
    class: 'icon-btn mic', type: 'button', 'aria-label': 'Record a voice message (hold to record, release to send)', title: 'Hold to record',
    oncontextmenu: (e) => e.preventDefault(),   // no long-press menu or text selection
    onpointerdown: (e) => {
      e.preventDefault();   // keeps the keyboard up and stops the long-press magnifier
      lastPointer = e.pointerType;
      if (e.button !== 0 || s || btn.disabled) return;
      if (e.pointerType === 'mouse') return;   // a click starts a locked recording (below)
      start('hold', e);
    },
    onclick: (e) => {
      // Mouse clicks and Enter/Space (detail 0): nothing to hold, so record locked. A touch's own click is ignored:
      // the hold already did the work (and some browsers report it without a pointer type).
      const keyboard = e.detail === 0;
      if (s || btn.disabled || (!keyboard && lastPointer !== 'mouse')) return;
      start('locked');
    },
  }, icon('mic'));
  btn.hidden = !canRecord();

  const els = {};
  function bar() {
    els.time = h('span', { class: 'rec-time', role: 'timer', 'aria-live': 'off' }, '0:00');
    els.live = h('span', { class: 'rec-live', 'aria-hidden': 'true' });
    els.status = h('span', { class: 'rec-status', role: 'status' }, 'Recording');
    // Hints while holding: "slide to lock" with arrows running left, and a small "cancel" tab above the mic.
    els.hint = h('span', { class: 'rec-hint', 'aria-hidden': 'true' },
      h('span', { class: 'rec-arrows' }, h('i', {}, '‹'), h('i', {}, '‹'), h('i', {}, '‹')), h('span', {}, 'Slide to lock'), icon('lock', 14));
    els.lock = h('span', { class: 'rec-up', 'aria-hidden': 'true' }, h('span', { class: 'rec-up-arrow' }, '⌃'), h('span', {}, 'Cancel'));
    els.del = h('button', { class: 'icon-btn rec-cancel', type: 'button', 'aria-label': 'Delete recording', title: 'Delete', onpointerdown: (e) => e.preventDefault(), onclick: () => finish('cancel') }, icon('trash'));
    els.stop = h('button', { class: 'icon-btn rec-stop', type: 'button', 'aria-label': 'Stop and listen', title: 'Stop and listen', onpointerdown: (e) => e.preventDefault(), onclick: () => finish('preview') }, icon('stop'));
    els.send = h('button', { class: 'icon-btn rec-send', type: 'button', 'aria-label': 'Send voice message', title: 'Send', onpointerdown: (e) => e.preventDefault(), onclick: () => finish('send') }, icon('send'));
    return h('div', { class: 'rec-bar' }, els.del, h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), els.time, els.live, els.hint, els.lock, els.status, els.stop, els.send);
  }
  const setMode = (mode) => {
    s.mode = mode;
    s.form.dataset.rec = mode;
    if (mode === 'locked') { els.status.textContent = 'Recording, locked'; haptic('light'); els.send.focus(); }
  };

  async function start(mode, e) {
    const form = btn.closest('form');
    if (!form || !target()) return;
    s = { form, bar: bar(), rec: null, down: performance.now() };
    if (e) { s.startX = e.clientX; s.startY = e.clientY; s.pointerId = e.pointerId; watch(true); }
    form.classList.add('recording');
    form.append(s.bar);
    setMode(mode);
    const me = s;
    let rec;
    try {
      rec = await record({
        onLevel: (level, ms) => {
          els.time.textContent = voiceLabel(ms);
          const b = h('i', { class: 'rec-lvl' });
          b.style.height = `${Math.round(12 + level * 88)}%`;
          els.live.append(b);
          while (els.live.childElementCount > 40) els.live.firstChild.remove();
          if (ms >= MAX_VOICE_MS) finish(s?.mode === 'locked' ? 'preview' : 'send');
        },
      });
    } catch (ex) { if (s === me) teardown(); toast(ex.message, 6000); return; }
    if (s !== me) { rec.cancel(); return; }   // let go (or cancelled) while the mic was starting, e.g. at the permission prompt
    s.rec = rec;
    haptic('medium');
  }

  // While holding: follow the finger anywhere on screen.
  const move = (e) => {
    if (!s || s.mode !== 'hold' || e.pointerId !== s.pointerId) return;
    const dx = s.startX - e.clientX, dy = s.startY - e.clientY;
    s.bar.style.setProperty('--drag', `${Math.max(0, Math.min(dx, LOCK_PX))}px`);
    if (dx >= LOCK_PX) { watch(false); setMode('locked'); }
    else if (dy >= CANCEL_PX) finish('cancel');
  };
  const up = (e) => {
    if (!s || s.mode !== 'hold' || e.pointerId !== s.pointerId) return;
    watch(false);
    if (e.type === 'pointercancel') return finish('cancel');
    if (performance.now() - s.down < TAP_MS || !s.rec) { finish('cancel'); toast('Hold the mic to record, and let go to send.'); return; }
    finish('send');
  };
  function watch(on) {
    const f = on ? addEventListener : removeEventListener;
    f('pointermove', move, true); f('pointerup', up, true); f('pointercancel', up, true);
  }

  function teardown() {
    watch(false);
    if (s?.audio) { s.audio.pause(); URL.revokeObjectURL(s.url); }
    s?.bar.remove();
    if (s) { s.form.classList.remove('recording'); delete s.form.dataset.rec; }
    s = null;
  }

  async function finish(how) {
    const cur = s;
    if (!cur || cur.ending) return;
    if (how === 'cancel') { cur.ending = true; await cur.rec?.cancel(); if (s === cur) teardown(); return; }
    if (cur.mode === 'preview') return how === 'send' ? sendClip(cur, cur.clip) : undefined;
    if (!cur.rec) { cur.ending = true; teardown(); return; }   // the mic never started
    cur.ending = true;
    let clip;
    try { clip = await cur.rec.stop(); } catch (ex) { teardown(); toast(ex.message, 6000); return; }
    if (s !== cur) return;
    if (!clip) { teardown(); toast('Too short to send.'); return; }
    if (how === 'send') return sendClip(cur, clip);
    preview(cur, clip);
  }

  /** After a locked recording is stopped: play it back, then send or delete it. */
  function preview(cur, clip) {
    cur.ending = false;
    cur.clip = clip;
    cur.url = URL.createObjectURL(new Blob([clip.bytes], { type: clip.type }));
    cur.audio = new Audio(cur.url);
    const play = h('button', { class: 'voice-play rec-play', type: 'button', 'aria-label': 'Play recording', onpointerdown: (e) => e.preventDefault() }, icon('play', 18));
    const bars = Array.from(clip.voice.w, (v) => { const b = h('i', {}); b.style.height = `${Math.round(14 + (v / 255) * 86)}%`; return b; });
    const wave = h('div', { class: 'voice-wave', 'aria-hidden': 'true' }, bars);
    const time = h('span', { class: 'voice-time' }, voiceLabel(clip.voice.ms));
    const paint = () => {
      const a = cur.audio, total = Number.isFinite(a.duration) && a.duration ? a.duration : clip.voice.ms / 1000;
      const on = isOn(a);
      play.replaceChildren(icon(on ? 'pause' : 'play', 18));
      play.setAttribute('aria-label', on ? 'Pause' : 'Play recording');
      const upto = Math.round((Math.min(a.currentTime, total) / total) * bars.length);
      bars.forEach((b, i) => b.classList.toggle('on', (on || a.currentTime > 0.3) && i < upto));
      time.textContent = voiceLabel(shownMs(a, clip.voice.ms, on));
    };
    track(cur.audio, paint);
    cur.audio.addEventListener('error', () => toast('This recording cannot be played back here, but it can still be sent.', 5000));
    play.addEventListener('click', () => { if (!isOn(cur.audio)) { stopVoice(); cur.audio.play().catch(() => {}); } else cur.audio.pause(); });
    wave.addEventListener('click', (e) => {
      if (!Number.isFinite(cur.audio.duration)) return;
      const r = wave.getBoundingClientRect();
      cur.audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * cur.audio.duration;
      paint();
    });
    els.status.textContent = 'Recording ready to send';
    cur.bar.replaceChildren(els.del, h('div', { class: 'voice rec-preview' }, play, wave, time), els.status, els.send);
    setMode('preview');
    els.send.focus();
  }

  async function sendClip(cur, clip) {
    cur.ending = true;
    cur.audio?.pause();
    cur.bar.classList.add('busy');
    els.status.textContent = 'Sending…';
    try {
      const where = target();
      if (!where) throw new Error('This chat cannot receive messages right now.');
      haptic('light');
      await M.sendFile(where.cid, clip, { ...where.links, onProgress: (done, total) => { if (cur.bar.isConnected) els.status.textContent = `Sending… ${Math.round((done / total) * 100)}%`; } });
      where.onSent?.(where.links);
    } catch (ex) { toast(ex.message || 'The voice message could not be sent.', 6000); }
    if (s === cur) teardown();
  }

  /** Stop a recording without sending it (the chat closed, the app locked). */
  btn.cancelRecording = () => { if (s) finish('cancel'); };
  return btn;
}

// ---------- playback ----------

/**
 * Track whether an <audio> is really playing from its events, not from `paused`: WebKit can report a recording
 * from MediaRecorder as not paused (or never ended) at its end, because such files often carry no duration.
 */
function track(a, onChange) {
  a.dataset.on = '';
  const set = (on) => { a.dataset.on = on ? '1' : ''; onChange(); };
  a.addEventListener('playing', () => set(true));
  a.addEventListener('pause', () => set(false));
  a.addEventListener('error', () => set(false));
  a.addEventListener('ended', () => { a.pause(); a.currentTime = 0; set(false); });
  a.addEventListener('timeupdate', onChange);
  a.addEventListener('loadedmetadata', onChange);
}
const isOn = (a) => a?.dataset.on === '1';
/** The time to show: the position while playing or paused part-way, otherwise the recording's length. */
function shownMs(a, ms, on) {
  const at = Number.isFinite(a?.currentTime) ? a.currentTime * 1000 : 0;
  if (on) return Math.min(at, ms);
  return at > 300 && at < ms - 250 ? at : ms;   // a tiny offset at the start (WebKit recordings can begin past 0) is not "part-way"
}

let cur = null;   // { id, cid, audio, url }
let rate = 1;
const failed = new Set();

/** Stop whatever is playing (the chat closed or the app locked). */
export function stopVoice() {
  if (!cur) return;
  const id = cur.id;
  cur.audio.pause();
  cur.audio.removeAttribute('src');
  URL.revokeObjectURL(cur.url);
  cur = null;
  paint(id);
}

function paint(id) {
  for (const el of document.querySelectorAll('.voice')) if (el.dataset.voice === id) fill(el);
}

/** Bring one player's button, progress and time up to date with what is playing. */
function fill(el) {
  const id = el.dataset.voice;
  const ms = Number(el.dataset.ms);
  const mine = cur?.id === id ? cur : null;
  const playing = !!mine && isOn(mine.audio);
  const total = (mine && Number.isFinite(mine.audio.duration) && mine.audio.duration) || ms / 1000;
  const at = mine ? mine.audio.currentTime : 0;
  const btn = el.querySelector('.voice-play');
  if (btn && !btn.classList.contains('loading')) {
    btn.replaceChildren(icon(playing ? 'pause' : 'play', 18));
    btn.setAttribute('aria-label', playing ? 'Pause' : 'Play voice message');
  }
  const bars = el.querySelectorAll('.voice-wave i');
  const upto = total ? Math.round((Math.min(at, total) / total) * bars.length) : 0;
  bars.forEach((b, i) => b.classList.toggle('on', !!mine && (playing || at > 0.3) && i < upto));
  el.querySelector('.voice-time').textContent = voiceLabel(mine ? shownMs(mine.audio, ms, playing) : ms);
  el.classList.toggle('playing', playing);
  const r = el.querySelector('.voice-rate');
  if (r) r.textContent = `${rate}×`;
}

async function toggle(M, cid, m, btn) {
  if (cur?.id === m.id) {
    if (!isOn(cur.audio)) await cur.audio.play().catch(() => {});
    else cur.audio.pause();
    return paint(m.id);
  }
  stopVoice();
  btn.classList.add('loading');
  btn.disabled = true;
  btn.replaceChildren(h('span', { class: 'voice-spin', 'aria-hidden': 'true' }));
  btn.setAttribute('aria-label', 'Loading');
  try {
    if (m.file.state === 'remote') await M.downloadFile(cid, m.id);
    const bytes = await M.readFile(cid, m.id);
    const url = URL.createObjectURL(new Blob([bytes], { type: m.file.type }));
    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = url;
    audio.playbackRate = rate;
    cur = { id: m.id, cid, audio, url };
    track(audio, () => paint(m.id));
    audio.addEventListener('error', () => { if (cur?.audio === audio) { failed.add(m.id); stopVoice(); toast('This voice message cannot be played on this device. You can save it instead.', 6000); } });
    try { await audio.play(); } catch (ex) {
      // A browser that wants a fresh tap after the download: the next tap plays it.
      if (ex?.name !== 'NotAllowedError' && ex?.name !== 'AbortError' && cur?.audio === audio) {
        failed.add(m.id); stopVoice();
        toast('This voice message cannot be played on this device. You can save it instead.', 6000);
      }
    }
  } catch (ex) { toast(ex.message || 'The voice message could not be opened.', 5000); }
  btn.classList.remove('loading');
  btn.disabled = false;
  paint(m.id);
  // The bubble may have been redrawn while this ran (a download changes the message), so look it up again.
  if (failed.has(m.id)) {
    for (const el of document.querySelectorAll('.voice')) {
      if (el.dataset.voice !== m.id || el.parentElement.querySelector('.voice-save')) continue;
      el.after(saveLink(M, cid, m));
    }
  }
}

const saveLink = (M, cid, m) => h('button', { class: 'btn link small voice-save', type: 'button', onclick: (e) => { e.stopPropagation(); M.readFile(cid, m.id).then((b) => save(b, m.file.name), (ex) => toast(ex.message)); } }, 'Save the recording');

/** The voice part of a message bubble. */
export function voiceBlock(M, cid, m) {
  const f = m.file, v = f.voice;
  const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };
  const here = f.state === 'local' || f.state === 'remote';
  const bars = Array.from({ length: Math.max(v.w.length, 1) }, (_, i) => {
    const b = h('i', {});
    b.style.height = `${Math.round(14 + ((v.w[i] || 0) / 255) * 86)}%`;
    return b;
  });
  const wave = h('div', { class: 'voice-wave', 'aria-hidden': 'true', onclick: stop((e) => {
    if (cur?.id !== m.id || !Number.isFinite(cur.audio.duration)) return;
    const r = wave.getBoundingClientRect();
    cur.audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * cur.audio.duration;
    paint(m.id);
  }) }, bars);
  const el = h('div', { class: 'voice', 'data-voice': m.id, 'data-ms': String(v.ms) },
    here ? h('button', { class: 'voice-play', type: 'button', 'aria-label': 'Play voice message', onclick: stop((e) => toggle(M, cid, m, e.currentTarget)) }, icon('play', 18))
      : h('span', { class: 'voice-play off', 'aria-hidden': 'true' }, icon('mic', 18)),
    wave,
    h('span', { class: 'voice-time' }, voiceLabel(v.ms)),
    here ? h('button', { class: 'voice-rate', type: 'button', 'aria-label': 'Playback speed', onclick: stop(() => {
      rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length];
      if (cur) cur.audio.playbackRate = rate;
      for (const x of document.querySelectorAll('.voice')) fill(x);
    }) }, `${rate}×`) : null);
  const extra = !here ? h('span', { class: 'muted small' }, f.gone ? 'Voice message, not on this device' : 'No longer available')
    : failed.has(m.id) && f.state === 'local' ? saveLink(M, cid, m) : null;
  fill(el);
  return h('div', { class: 'voice-wrap' }, el, extra);
}
