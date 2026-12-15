import { $ } from '../lib/dom.js';
import { app } from './app.js';

/* ================= Audio take editor =================
 * A take is exactly one loop of mono audio. Select part of it on the waveform (snapped to 16th notes unless
 * Snap is off), then keep only that part, silence it, fade it in or out, split it onto a new track or reverse it.
 * Earlier and Later slide the whole take by a 16th note to fix its timing. Each change is heard in the loop at once.
 */
export function initTakes() {
  const dialog = $('take-dialog'), canvas = $('take-wave'), title = $('take-title'), info = $('take-info');
  const btns = { keep: $('take-keep'), silence: $('take-silence'), fin: $('take-fadein'), fout: $('take-fadeout'), split: $('take-split'), rev: $('take-reverse') };
  let id = null, work = null, orig = null, beats = 8, sel = null, snap = true, drag = null, changed = false;
  const EDGE = 0.008; // seconds of fade at every cut, so nothing clicks

  const spb = () => work.length / beats;                      // samples per beat
  const grid = () => snap ? spb() / 4 : 1;                     // a 16th note, or one sample
  const q = s => Math.max(0, Math.min(work.length, Math.round(Math.round(s / grid()) * grid())));
  const sr = () => app.looper.layerById(id)?.sr || 48000;

  function draw() {
    const dpr = devicePixelRatio || 1, W = canvas.clientWidth, H = canvas.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const g = canvas.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
    if (sel) { g.fillStyle = 'rgba(217,188,140,.14)'; g.fillRect(sel[0] / work.length * W, 0, (sel[1] - sel[0]) / work.length * W, H); }
    for (let b = 0; b <= beats; b++) { g.fillStyle = b % 4 === 0 ? 'rgba(243,239,230,.22)' : 'rgba(243,239,230,.07)'; g.fillRect(Math.min(W - 1, Math.round(b / beats * W)), 0, 1, H); }
    const mid = H / 2, step = work.length / W;
    for (let x = 0; x < W; x++) {
      let p = 0; const a = Math.floor(x * step), z = Math.min(work.length, Math.floor((x + 1) * step));
      for (let i = a; i < z; i += 4) { const v = Math.abs(work[i]); if (v > p) p = v; }
      const inSel = sel && a >= sel[0] && a < sel[1];
      g.fillStyle = inSel ? '#E9CFA2' : '#E2A27E';
      const h = Math.max(1, p * (H / 2 - 6));
      g.fillRect(x, mid - h, 1, h * 2);
    }
    if (sel) { g.fillStyle = '#D9BC8C'; for (const s of sel) g.fillRect(Math.round(s / work.length * W) - 1, 0, 2, H); }
    const ok = Boolean(sel && sel[1] - sel[0] > grid() / 2);
    for (const b of Object.values(btns)) b.disabled = !ok;
    btns.rev.disabled = false; // reverses the selection, or the whole take
    const sec = s => (s / sr()).toFixed(2) + ' s';
    info.textContent = ok ? 'Selected ' + sec(sel[1] - sel[0]) + ' (beats ' + (sel[0] / spb() + 1).toFixed(2) + '–' + (sel[1] / spb() + 1).toFixed(2) + ')'
      : 'Drag across the waveform to select part of the take.';
  }

  function commit() { changed = true; app.looper.replaceAudio(id, work.slice()); draw(); }
  const edgeFade = (pcm, at, dir) => { // fade a few ms into or out of a cut, so it never clicks
    const n = Math.min(Math.round(EDGE * sr()), pcm.length);
    for (let i = 0; i < n; i++) { const k = dir > 0 ? at + i : at - 1 - i; if (k >= 0 && k < pcm.length) pcm[k] *= i / n; }
  };
  const silence = (pcm, a, b) => { pcm.fill(0, a, b); edgeFade(pcm, a, -1); edgeFade(pcm, b, 1); };

  btns.keep.addEventListener('click', () => { const [a, b] = sel; silence(work, 0, a); silence(work, b, work.length); commit(); });
  btns.silence.addEventListener('click', () => { const [a, b] = sel; silence(work, a, b); commit(); });
  btns.fin.addEventListener('click', () => { const [a, b] = sel, n = b - a; for (let i = 0; i < n; i++) work[a + i] *= (i / n) ** 2; commit(); });
  btns.fout.addEventListener('click', () => { const [a, b] = sel, n = b - a; for (let i = 0; i < n; i++) work[a + i] *= (1 - i / n) ** 2; commit(); });
  btns.rev.addEventListener('click', () => {
    const [a, b] = sel && sel[1] - sel[0] > grid() / 2 ? sel : [0, work.length];
    work.subarray(a, b).reverse(); edgeFade(work, a, 1); edgeFade(work, b, -1); commit();
  });
  btns.split.addEventListener('click', () => {
    const [a, b] = sel, part = new Float32Array(work.length);
    part.set(work.subarray(a, b), a); edgeFade(part, a, 1); edgeFade(part, b, -1);
    silence(work, a, b);
    const l = app.looper.layerById(id);
    app.looper.addAudio((l?.name || 'Audio') + ' (part)', part, sr(), l?.vol ?? 1, id);
    commit();
    info.textContent = 'The selection is now its own track, below this one.';
  });
  const shift = d => { // slide the whole take round the loop
    const n = Math.round(spb() / 4) * d, len = work.length, out = new Float32Array(len);
    for (let i = 0; i < len; i++) out[((i + n) % len + len) % len] = work[i];
    work = out; if (sel) sel = sel.map(s => Math.max(0, Math.min(len, s + n))); commit();
  };
  $('take-earlier').addEventListener('click', () => shift(-1));
  $('take-later').addEventListener('click', () => shift(1));
  $('take-snap').addEventListener('click', e => { snap = !snap; e.currentTarget.setAttribute('aria-pressed', String(snap)); });
  $('take-revert').addEventListener('click', () => { work = orig.slice(); sel = null; app.looper.replaceAudio(id, work.slice()); changed = false; draw(); });
  $('take-done').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { if (!dialog.open) id = null; });

  const pos = ev => { const r = canvas.getBoundingClientRect(); return (ev.clientX - r.left) / r.width * work.length; };
  canvas.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return; ev.preventDefault();
    const s = q(pos(ev)); drag = { from: s }; sel = [s, s];
    canvas.setPointerCapture(ev.pointerId); draw();
  });
  canvas.addEventListener('pointermove', ev => {
    if (!drag) return;
    const s = q(pos(ev)); sel = [Math.min(drag.from, s), Math.max(drag.from, s)]; draw();
  });
  const up = () => { if (!drag) return; drag = null; if (sel && sel[1] - sel[0] < grid() / 2) sel = null; draw(); };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  new ResizeObserver(() => { if (dialog.open && work) draw(); }).observe(canvas);

  function open(layerId) {
    const l = app.looper.layerById(layerId);
    if (!l || l.kind !== 'audio' || !(l.pcm instanceof Float32Array)) return;
    id = layerId; orig = l.pcm.slice(); work = l.pcm.slice(); beats = app.looper.beats(); sel = null; changed = false;
    title.textContent = l.name;
    dialog.showModal(); draw();
  }
  app.takeEditor = { open };
}
