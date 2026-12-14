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
 * The mic button for the composer. `target()` returns { cid, links } for where the recording goes, or null
 * when it cannot be sent there. While recording, the form shows a bar with Cancel, the time and Send.
 */
export function micButton(M, target) {
  let session = null;
  const btn = h('button', {
    class: 'icon-btn mic', type: 'button', 'aria-label': 'Record a voice message', title: 'Record a voice message',
    onpointerdown: (e) => e.preventDefault(),
    onclick: () => start(),
  }, icon('mic'));
  btn.hidden = !canRecord();

  async function start() {
    if (session || btn.disabled) return;
    const form = btn.closest('form');
    if (!form || !target()) return;
    const time = h('span', { class: 'rec-time', role: 'timer', 'aria-live': 'off' }, '0:00');
    const live = h('span', { class: 'rec-live', 'aria-hidden': 'true' });
    const status = h('span', { class: 'rec-status', role: 'status' }, 'Recording');
    const cancelBtn = h('button', { class: 'icon-btn rec-cancel', type: 'button', 'aria-label': 'Cancel recording', title: 'Cancel', onpointerdown: (e) => e.preventDefault(), onclick: () => end(false) }, icon('trash'));
    const sendBtn = h('button', { class: 'icon-btn rec-send', type: 'button', 'aria-label': 'Send voice message', title: 'Send', onpointerdown: (e) => e.preventDefault(), onclick: () => end(true) }, icon('send'));
    const bar = h('div', { class: 'rec-bar' }, cancelBtn, h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), time, live, status, sendBtn);
    session = { bar, form, rec: null };
    form.classList.add('recording');
    form.append(bar);
    let rec;
    try {
      rec = await record({
        onLevel: (level, ms) => {
          time.textContent = voiceLabel(ms);
          live.append(h('i', { class: 'rec-lvl' }));
          live.lastChild.style.height = `${Math.round(12 + level * 88)}%`;
          while (live.childElementCount > 40) live.firstChild.remove();
          if (ms >= MAX_VOICE_MS) end(true);
        },
      });
    } catch (ex) { teardown(); toast(ex.message, 6000); return; }
    if (!session) { rec.cancel(); return; }   // cancelled while the permission prompt was up
    session.rec = rec;
    haptic('medium');
    sendBtn.focus();
  }

  function teardown() {
    session?.bar.remove();
    session?.form.classList.remove('recording');
    session = null;
  }

  async function end(send) {
    const s = session;
    if (!s || s.ending) return;
    s.ending = true;
    if (!s.rec) { teardown(); return; }
    if (!send) { await s.rec.cancel(); teardown(); return; }
    s.bar.classList.add('busy');
    s.bar.querySelector('.rec-status').textContent = 'Sending…';
    try {
      const clip = await s.rec.stop();
      if (!clip) { teardown(); toast('Too short to send. Tap the mic, speak, then tap send.'); return; }
      const where = target();
      if (!where) throw new Error('This chat cannot receive messages right now.');
      haptic('light');
      await M.sendFile(where.cid, clip, { ...where.links, onProgress: (done, total) => { if (s.bar.isConnected) s.bar.querySelector('.rec-status').textContent = `Sending… ${Math.round((done / total) * 100)}%`; } });
      where.onSent?.(where.links);
    } catch (ex) { toast(ex.message || 'The voice message could not be sent.', 6000); }
    teardown();
  }

  /** Stop a recording without sending it (the chat closed, the app locked). */
  btn.cancelRecording = () => { if (session) end(false); };
  return btn;
}

// ---------- playback ----------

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
  const playing = !!mine && !mine.audio.paused && !mine.audio.ended;
  const total = (mine && Number.isFinite(mine.audio.duration) && mine.audio.duration) || ms / 1000;
  const at = mine ? mine.audio.currentTime : 0;
  const btn = el.querySelector('.voice-play');
  if (btn && !btn.classList.contains('loading')) {
    btn.replaceChildren(icon(playing ? 'pause' : 'play', 18));
    btn.setAttribute('aria-label', playing ? 'Pause' : 'Play voice message');
  }
  const bars = el.querySelectorAll('.voice-wave i');
  const upto = total ? Math.round((at / total) * bars.length) : 0;
  bars.forEach((b, i) => b.classList.toggle('on', !!mine && i < upto));
  el.querySelector('.voice-time').textContent = voiceLabel(mine && (playing || at > 0) ? at * 1000 : ms);
  el.classList.toggle('playing', playing);
  const r = el.querySelector('.voice-rate');
  if (r) r.textContent = `${rate}×`;
}

async function toggle(M, cid, m, btn) {
  if (cur?.id === m.id) {
    if (cur.audio.paused || cur.audio.ended) await cur.audio.play().catch(() => {});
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
    for (const ev of ['play', 'pause', 'timeupdate', 'loadedmetadata']) audio.addEventListener(ev, () => paint(m.id));
    audio.addEventListener('ended', () => { audio.currentTime = 0; paint(m.id); });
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
