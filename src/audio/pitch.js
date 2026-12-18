import { stretchPair } from './stretch.js';
/* ================= Pitch: shifting and auto-tune for recorded audio =================
 * Works on a take's samples (Float32Array, mono) and returns new samples of the same length, so timing never moves.
 *   detect()  — the pitch every few milliseconds (YIN on a 4×-decimated copy: fast enough for minutes of audio)
 *   shift()   — moves the pitch, frame by frame, by a ratio you choose:
 *               voiced audio (voice, bass, guitar lines) uses pitch-synchronous overlap-add (TD-PSOLA), which keeps the
 *               voice's character; noisy or chordal audio uses short overlapping grains instead.
 *   tune()    — auto-tune: each moment's pitch pulled towards the nearest note of a key, with an amount and a speed.
 */
const HOP = 512;

// The pitch (Hz) of each HOP-long frame, or 0 where there isn't a clear one
export function detect(pcm, sr, th = 0.14) {
  const D = 4, rate = sr / D, n = Math.floor(pcm.length / D), x = new Float32Array(n);
  for (let i = 0; i < n; i++) { const j = i * D; x[i] = (pcm[j] + (pcm[j + 1] || 0) + (pcm[j + 2] || 0) + (pcm[j + 3] || 0)) / 4; }
  const W = 512, minLag = Math.floor(rate / 1000), maxLag = Math.min(W - 1, Math.ceil(rate / 38)); // 38 Hz (low bass) to 1 kHz
  const frames = Math.ceil(pcm.length / HOP), f0 = new Float32Array(frames), d = new Float32Array(maxLag + 1);
  for (let f = 0; f < frames; f++) {
    const c = Math.floor(f * HOP / D) - (W >> 1); if (c < 0 || c + W + maxLag >= n) continue;
    let e = 0; for (let i = 0; i < W; i++) e += x[c + i] * x[c + i];
    if (e / W < 1e-6) continue; // silence
    let run = 0, best = -1; d[0] = 1;
    for (let tau = 1; tau <= maxLag; tau++) {
      let s = 0; for (let i = 0; i < W; i++) { const v = x[c + i] - x[c + i + tau]; s += v * v; }
      run += s; d[tau] = run ? s * tau / run : 1;
      if (tau > minLag && d[tau] < th && d[tau] < d[tau - 1] && (tau === maxLag || true)) {
        // walk to the bottom of this dip
        let t = tau; while (t + 1 <= maxLag) { let s2 = 0; for (let i = 0; i < W; i++) { const v = x[c + i] - x[c + i + t + 1]; s2 += v * v; } run += s2; d[t + 1] = s2 * (t + 1) / run; if (d[t + 1] < d[t]) t++; else break; }
        best = t; break;
      }
    }
    if (best > 0) {
      const a = d[best - 1], b = d[best], cc = d[best + 1] ?? b, den = a - 2 * b + cc, off = den ? (a - cc) / (2 * den) : 0;
      f0[f] = rate / (best + Math.max(-1, Math.min(1, off)));
    }
  }
  // tidy: drop single-frame blips
  for (let f = 1; f < frames - 1; f++) if (f0[f] && !f0[f - 1] && !f0[f + 1]) f0[f] = 0;
  return f0;
}

const hann = n => { const w = new Float32Array(n); for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / n); return w; };

// Move the pitch: ratioAt(frame) gives the pitch ratio for each HOP frame (2 = an octave up)
export function shift(pcm, sr, f0, ratioAt) {
  const voiced = f0.reduce((n, v) => n + (v > 0 ? 1 : 0), 0) / Math.max(1, f0.length);
  return voiced > 0.35 ? psola(pcm, sr, f0, ratioAt) : grains(pcm, sr, ratioAt);
}

function psola(pcm, sr, f0, ratioAt) {
  const N = pcm.length, out = new Float32Array(N), wsum = new Float32Array(N);
  const periodAt = s => { const f = Math.min(f0.length - 1, Math.floor(s / HOP)); return f0[f] > 0 ? sr / f0[f] : 0; };
  // analysis marks, one per period (a steady 5 ms step where there's no pitch), nudged to the nearest peak
  const marks = [];
  for (let t = 0; t < N;) {
    const P = periodAt(t), step = P || Math.round(sr * 0.005);
    let m = t;
    if (P) { const r = Math.floor(P / 4); let best = -1; for (let i = Math.max(0, t - r); i < Math.min(N, t + r); i++) { const v = Math.abs(pcm[i]); if (v > best) { best = v; m = i; } } }
    if (!marks.length || m > marks[marks.length - 1].t) marks.push({ t: m, P: P || step, voiced: Boolean(P) });
    t = Math.max(m, t) + Math.max(16, Math.round(step));
  }
  let k = 0;
  for (let ts = 0; ts < N;) {
    while (k + 1 < marks.length && Math.abs(marks[k + 1].t - ts) <= Math.abs(marks[k].t - ts)) k++;
    const m = marks[k], P = Math.round(m.P), r = m.voiced ? ratioAt(Math.min(f0.length - 1, Math.floor(ts / HOP))) : 1;
    const L = 2 * P, w = hann(L);
    for (let i = 0; i < L; i++) {
      const src = m.t - P + i, dst = ts - P + i;
      if (src < 0 || src >= N || dst < 0 || dst >= N) continue;
      out[dst] += pcm[src] * w[i]; wsum[dst] += w[i];
    }
    ts += Math.max(8, Math.round(m.voiced ? P / r : P));
  }
  for (let i = 0; i < N; i++) if (wsum[i] > 0.05) out[i] /= wsum[i]; else out[i] = pcm[i] * 0; // gaps stay silent
  return out;
}

function grains(pcm, sr, ratioAt) {
  const N = pcm.length, G = 2048, H = G / 4, w = hann(G), out = new Float32Array(N), wsum = new Float32Array(N);
  for (let s = -G / 2; s < N; s += H) {
    const r = ratioAt(Math.max(0, Math.min(Math.ceil(N / HOP) - 1, Math.floor((s + G / 2) / HOP))));
    for (let i = 0; i < G; i++) {
      const dst = s + i; if (dst < 0 || dst >= N) continue;
      const pos = s + G / 2 + (i - G / 2) * r, i0 = Math.floor(pos), fr = pos - i0;
      const a = pcm[i0] ?? 0, b = pcm[i0 + 1] ?? 0;
      out[dst] += (a + (b - a) * fr) * w[i]; wsum[dst] += w[i];
    }
  }
  for (let i = 0; i < N; i++) if (wsum[i] > 0.05) out[i] /= wsum[i];
  return out;
}

/* Auto-tune and transpose together.
 *   semi:   semitones to move everything (+12 = an octave up)
 *   tune:   null, or { key: 0–11, scale: [intervals], amount: 0–1 (natural → hard), speed: 0–1 (instant → slow) }
 */
// edits: [{ a, b (seconds), d (semitones) }]: move single notes of the take up or down
export function process(pcm, sr, { semi = 0, tune = null, edits = null, fix = null } = {}) {
  if (!semi && !tune && !(edits && edits.length) && !fix) return pcm;
  if (!tune && !fix && !(edits && edits.length)) return transpose(pcm, sr, semi); // a plain shift (octaves, semitones): the clean way

  const f0 = detect(pcm, sr), frames = f0.length, corr = new Float32Array(frames);
  if (tune) {
    const pcs = new Set(tune.scale.map(i => (i + tune.key) % 12));
    const nearest = m => { let best = Math.round(m), dist = 99; for (let n = Math.floor(m) - 2; n <= Math.ceil(m) + 2; n++) if (pcs.has(((n % 12) + 12) % 12) && Math.abs(n - m) < dist) { dist = Math.abs(n - m); best = n; } return best; };
    const tc = Math.max(0.0005, tune.speed * 0.25) * sr / HOP; // frames
    const a = Math.exp(-1 / tc);
    let target = null, c = 0;
    for (let f = 0; f < frames; f++) {
      if (!f0[f]) { target = null; c *= a; corr[f] = 0; continue; }
      const m = 69 + 12 * Math.log2(f0[f] / 440);
      const near = nearest(m);
      if (target == null || Math.abs(m - target) > 0.65) target = near; // hold a note until you clearly move off it
      const want = (target - m) * tune.amount;
      c = tune.speed <= 0.02 ? want : a * c + (1 - a) * want;
      corr[f] = c;
    }
  }
  if (fix) correctNotes(f0, corr, fix);
  if (edits && edits.length) { // each edited note, with a 15 ms glide in and out so its edges don't click
    const ramp = 0.015, midi = f => (f0[f] > 0 ? 69 + 12 * Math.log2(f0[f] / 440) : NaN);
    for (const e of edits) {
      if (!e.d && !e.dr) continue;
      const fa = Math.max(0, Math.floor((e.a - ramp) * sr / HOP)), fb = Math.min(frames - 1, Math.ceil((e.b + ramp) * sr / HOP));
      // dr (0–1): this note's wandering steadied towards its own average (the per-note Pitch drift)
      let mid = NaN;
      if (e.dr) { const v = []; for (let f = fa; f <= fb; f++) { const x = midi(f); if (!isNaN(x)) v.push(x); } v.sort((p, q) => p - q); mid = v.length ? v[v.length >> 1] : NaN; }
      for (let f = fa; f <= fb; f++) {
        const t = f * HOP / sr, w = t < e.a ? Math.max(0, 1 - (e.a - t) / ramp) : t > e.b ? Math.max(0, 1 - (t - e.b) / ramp) : 1;
        corr[f] += (e.d || 0) * w;
        if (e.dr && !isNaN(mid)) { const x = midi(f); if (!isNaN(x)) corr[f] += (mid - x) * e.dr * w; }
      }
    }
  }
  return shift(pcm, sr, f0, f => Math.pow(2, (semi + corr[f]) / 12));
}
export const _test = { detect, HOP };
export const PITCH_HOP = HOP;

/* ================= Voice to notes: sing a line, get it back as notes (pitch, start and length), not audio =================
 * spb: seconds per beat. grid: the beat grid starts and lengths land on (0.25 = sixteenths, 0 = as sung).
 * Returns [{ b, n, d }] in beats and MIDI note numbers.
 */
// opts: { key, scale: [pitch classes from the key] } — the key set in the app; it's used if the singing fits it
export function toNotes(pcm, sr, spb, grid = 0.25, opts = {}) {
  const f0 = detect(pcm, sr, 0.2), F = f0.length, fs = HOP / sr; // seconds per frame; a voice needs a looser pitch test than an instrument
  // loudness per frame, to split a note sung twice on the same pitch
  const rms = new Float32Array(F);
  for (let f = 0; f < F; f++) { let s = 0; const a = f * HOP, b = Math.min(pcm.length, a + HOP); for (let i = a; i < b; i++) s += pcm[i] * pcm[i]; rms[f] = Math.sqrt(s / Math.max(1, b - a)); }
  let loud = 0; for (let f = 0; f < F; f++) loud = Math.max(loud, rms[f]);
  const floor = loud * 0.06; // quieter than this is breath or room noise
  const m = new Float32Array(F); // MIDI pitch per frame, 0 = none
  for (let f = 0; f < F; f++) m[f] = f0[f] > 0 && rms[f] > floor ? 69 + 12 * Math.log2(f0[f] / 440) : 0;
  // smooth: the median of 5 voiced neighbours (irons out wobble and single octave slips)
  const sm = new Float32Array(F);
  for (let f = 0; f < F; f++) {
    if (!m[f]) continue;
    const w = []; for (let k = -2; k <= 2; k++) if (m[f + k]) w.push(m[f + k]);
    w.sort((a, b) => a - b); sm[f] = w[w.length >> 1];
  }
  const notes = [];
  let cur = null, gap = 0, jump = 0;
  const close = endF => {
    if (!cur) return;
    const len = (endF - cur.f) * fs;
    if (len >= 0.03) {
      // the note's pitch from its steady middle: a voice scoops into a note and falls off at the end
      const ps = cur.ps, a = Math.floor(ps.length * 0.25), b = Math.max(a + 1, Math.ceil(ps.length * 0.85));
      const mid = ps.slice(a, b).sort((x, y) => x - y), p = mid[mid.length >> 1];
      notes.push({ t: cur.f * fs, len, p, end: endF * fs });
    }
    cur = null;
  };
  for (let f = 0; f < F; f++) {
    const v = sm[f];
    if (!v) { if (cur && ++gap >= 3) close(f - gap + 1); continue; }
    gap = 0;
    if (!cur) { cur = { f, ps: [v], peak: rms[f] }; jump = 0; continue; }
    const recent = cur.ps.slice(-8), centre = recent.reduce((a, b) => a + b, 0) / recent.length;
    let d = v - centre; if (Math.abs(Math.abs(d) - 12) < 0.7) d = 0; // an octave slip, not a new note
    const reattack = rms[f] > cur.peak * 0.2 && f > 2 && rms[f - 2] < cur.peak * 0.3 && rms[f] > rms[f - 2] * 2.2; // the same note, sung again
    if (Math.abs(d) > 0.75 || reattack) {
      if (reattack || ++jump >= 3) { const at = reattack ? f : f - jump + 1; close(at); cur = { f: at, ps: reattack ? [v] : Array.from(sm.slice(at, f + 1)).filter(Boolean), peak: rms[f] }; jump = 0; }
      continue;
    }
    jump = 0; cur.ps.push(v); cur.peak = Math.max(cur.peak, rms[f]);
  }
  close(F);
  // a quick scoop (or a consonant) leading straight into a note is part of that note
  for (let i = notes.length - 2; i >= 0; i--) {
    const x = notes[i], y = notes[i + 1];
    if (x.len < 0.14 && y.t - x.end < 0.035 && Math.abs(y.p - x.p) < 4) { y.len += y.t - x.t; y.t = x.t; notes.splice(i, 1); }
  }
  for (let i = notes.length - 1; i >= 0; i--) if (notes[i].len < 0.09) notes.splice(i, 1); // shorter is a slide or a breath, not a note
  // how sharp or flat the singing sits overall (most people are off by a few tens of cents): take it out before naming notes
  let sx = 0, sy = 0;
  for (const x of notes) { const a = 2 * Math.PI * x.p; sx += Math.cos(a) * x.len; sy += Math.sin(a) * x.len; }
  const offset = notes.length ? Math.atan2(sy, sx) / (2 * Math.PI) : 0; // semitones, -0.5..0.5
  for (const x of notes) x.c = x.p - offset;
  // the key: the app's own if the singing fits it, else the one the singing sounds like
  const weightIn = (key, pcs) => { let w = 0, all = 0; for (const x of notes) { all += x.len; if (pcs.includes((((Math.round(x.c) - key) % 12) + 12) % 12)) w += x.len; } return all ? w / all : 0; };
  let key = null, pcs = null, fromApp = false, mode = null;
  const appScale = Array.isArray(opts.scale) ? opts.scale : null;
  if (appScale && appScale.length === 12) { pcs = null; } // "No scale": every note allowed
  else if (appScale && Number.isInteger(opts.key) && weightIn(opts.key, appScale) >= 0.8) { key = opts.key; pcs = appScale; fromApp = true; }
  else if (notes.length >= 3) {
    const k = keyOf(notes.map(x => ({ n: Math.round(x.c), d: x.len })));
    if (k) { key = k.key; mode = k.mode; pcs = k.mode === 'major' ? [0, 2, 4, 5, 7, 9, 11] : [0, 2, 3, 5, 7, 8, 10]; }
  }
  // each note: the nearest note of the key (so a slightly-off note lands on the right one, not the one beside it)
  for (const x of notes) {
    if (!pcs) { x.n = Math.round(x.c); continue; }
    let best = Math.round(x.c);
    for (let m = Math.round(x.c) - 2; m <= Math.round(x.c) + 2; m++) {
      if (!pcs.includes((((m - key) % 12) + 12) % 12)) continue;
      if (!pcs.includes((((best - key) % 12) + 12) % 12) || Math.abs(m - x.c) < Math.abs(best - x.c)) best = m;
    }
    x.n = best;
  }
  // into beats, on the grid
  const q = x => (grid ? Math.round(x / grid) * grid : +x.toFixed(3));
  const out = [];
  for (const x of notes) {
    // a held note loses a little at each end (breath, the detector's window): lengths round up when they're close
    const b = q(x.t / spb), d = Math.max(grid || 0.1, grid ? Math.ceil(x.len / spb / grid - 0.4) * grid : +(x.len / spb + 0.08).toFixed(3));
    if (out.length && out[out.length - 1].b === b) continue; // two notes can't start on the same step of one line
    out.push({ b, n: Math.max(24, Math.min(108, x.n)), d });
  }
  for (let i = 0; i < out.length - 1; i++) out[i].d = Math.min(out[i].d, Math.max(grid || 0.1, out[i + 1].b - out[i].b)); // a line: no overlaps
  out.info = { key, mode, fromApp, cents: Math.round(offset * 100) }; // what was used: the key, and how sharp (+) or flat (−) the singing sat
  return out;
}

// The key a set of notes sounds like (Krumhansl–Kessler key profiles, weighted by how long each note is held)
export function keyOf(notes) {
  const h = new Array(12).fill(0);
  for (const x of notes) h[((x.n % 12) + 12) % 12] += Math.max(0.1, x.d || 0.5);
  if (h.every(v => !v)) return null;
  const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const corr = (p, k) => { const mh = h.reduce((a, b) => a + b) / 12, mp = p.reduce((a, b) => a + b) / 12; let s = 0, a = 0, b = 0; for (let i = 0; i < 12; i++) { const x = h[(i + k) % 12] - mh, y = p[i] - mp; s += x * y; a += x * x; b += y * y; } return s / Math.sqrt(a * b || 1); };
  let best = null;
  for (let k = 0; k < 12; k++) for (const [mode, p] of [['major', MAJ], ['minor', MIN]]) { const r = corr(p, k); if (!best || r > best.r) best = { key: k, mode, r }; }
  return best;
}

/* A whole take up or down by semitones (an octave = 12), at the same speed: read it faster or slower (that moves the
 * pitch, and the length with it), then stretch it back to its own length. Clean even over big jumps, where the
 * per-note shifter above (made for small corrections) breaks down. Going up, what would go above the top of what a
 * file can hold is filtered out first, so it doesn't fold back down as a whistle. */
export const transpose = (pcm, sr, semi) => transposePair(pcm, null, sr, semi)[0];
export function transposePair(pcm, side, sr, semi) { // side: the stereo difference, if there is one (moved exactly along)
  const r = Math.pow(2, semi / 12); if (Math.abs(r - 1) < 1e-4) return [pcm, side];
  const read = src => {
    let x = src;
    if (r > 1) { // low-pass below the new top (a few gentle passes)
      const fc = Math.min(0.45, 0.45 / r) * sr, a = Math.exp(-2 * Math.PI * fc / sr);
      x = new Float32Array(src);
      for (let pass = 0; pass < 4; pass++) { let y = 0; for (let i = 0; i < x.length; i++) { y = (1 - a) * x[i] + a * y; x[i] = y; } let z = 0; for (let i = x.length - 1; i >= 0; i--) { z = (1 - a) * x[i] + a * z; x[i] = z; } }
    }
    const n = Math.max(1, Math.floor(x.length / r)), y = new Float32Array(n);
    for (let i = 0; i < n; i++) { const p = i * r, i0 = Math.floor(p), fr = p - i0; y[i] = (x[i0] ?? 0) * (1 - fr) + (x[i0 + 1] ?? 0) * fr; }
    return y;
  };
  const fit = o => { if (!o || o.length === pcm.length) return o; const z = new Float32Array(pcm.length); z.set(o.subarray(0, Math.min(o.length, pcm.length))); return z; }; // exactly its own length
  const m = read(pcm); return stretchPair(m, side && read(side), sr, pcm.length / m.length).map(fit);
}

/* ================= Correct pitch, note by note (the Melodyne way) =================
 * Instead of pulling every moment to the nearest note (auto-tune), it finds the notes you sang, measures where each
 * one sits on average, and moves that note as a whole: its slide in, its vibrato and its expression stay yours.
 *   fix.center: 0–1, how far each note's average moves onto the right pitch (1 = dead on)
 *   fix.drift:  0–1, how much the wandering within a note is steadied (vibrato is wandering too: keep this low)
 *   fix.key, fix.scale: the notes allowed (the song's key); without a scale, the nearest semitone
 * Adds the correction (in semitones, per frame) to corr; returns the notes it found: [{ a, b, from, to }] (frames). */
export function correctNotes(f0, corr, fix) {
  const F = f0.length, m = new Float32Array(F).fill(NaN);
  for (let f = 0; f < F; f++) if (f0[f] > 0) m[f] = 69 + 12 * Math.log2(f0[f] / 440);
  const pcs = Array.isArray(fix.scale) && fix.scale.length ? new Set(fix.scale.map(i => (((i + (fix.key | 0)) % 12) + 12) % 12)) : null;
  const target = x => { if (!pcs) return Math.round(x); let best = Math.round(x), d = 99; for (let n = Math.floor(x) - 2; n <= Math.ceil(x) + 2; n++) if (pcs.has(((n % 12) + 12) % 12) && Math.abs(n - x) < d) { d = Math.abs(n - x); best = n; } return best; };
  const med = (a, b) => { const v = []; for (let f = Math.max(0, a); f < Math.min(F, b); f++) if (!isNaN(m[f])) v.push(m[f]); if (!v.length) return NaN; v.sort((x, y) => x - y); return v[v.length >> 1]; };
  // where one note ends and the next begins: the pitch just before and just after a frame differ by most of a semitone
  const K = 8, jump = new Float32Array(F);
  for (let f = 1; f < F; f++) { const l = med(f - K, f), r = med(f, f + K); jump[f] = isNaN(l) || isNaN(r) ? 0 : Math.abs(r - l); }
  const cut = new Uint8Array(F);
  for (let f = 1; f < F - 1; f++) if (jump[f] > 0.7 && jump[f] >= jump[f - 1] && jump[f] >= jump[f + 1]) cut[f] = 1;
  const notes = [];
  for (let f = 0; f < F;) {
    if (isNaN(m[f])) { f++; continue; }
    let g = f + 1; while (g < F && !isNaN(m[g]) && !cut[g]) g++;
    if (g - f >= 5) notes.push({ a: f, b: g - 1 }); // ~50 ms or longer: a note (shorter: a slide or a consonant, left alone)
    f = g;
  }
  const ramp = 3; // frames (~30 ms) to ease into each correction, so the move into a note stays a natural glide
  for (const nt of notes) {
    const c = med(nt.a, nt.b + 1); if (isNaN(c)) continue;
    const to = target(c), dc = (to - c) * (fix.center ?? 0.8);
    nt.from = c; nt.to = to;
    for (let f = nt.a; f <= nt.b; f++) {
      if (isNaN(m[f])) continue;
      const w = Math.min(1, (f - nt.a + 1) / ramp, (nt.b - f + 1) / ramp);
      corr[f] += dc * w + (c - m[f]) * (fix.drift ?? 0) * w;
    }
  }
  return notes;
}
