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
export function detect(pcm, sr) {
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
      if (tau > minLag && d[tau] < 0.14 && d[tau] < d[tau - 1] && (tau === maxLag || true)) {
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
export function process(pcm, sr, { semi = 0, tune = null } = {}) {
  if (!semi && !tune) return pcm;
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
  return shift(pcm, sr, f0, f => Math.pow(2, (semi + corr[f]) / 12));
}
export const _test = { detect, HOP };
