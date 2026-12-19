/* ================= Guitar (or piano) to notes, chords included =================
 * The other note finder (pitch.js) follows one voice. This one hears several strings at once: it explains the sound's
 * spectrum, moment by moment, as a mix of notes, each with its own ladder of overtones, and keeps the smallest set of
 * notes that fits. Where each note starts comes from the pick attacks, found separately and much more precisely.
 *
 * polyNotes(pcm, sr) → [{ t, len, n, v }] in seconds, MIDI note and how hard (1–127), sorted by time.
 */
const RE = 1.45, OWN = 1.2; // how much a string must jump to count as struck again; how much a real octave lifts its overtones
const LO = 38, HI = 88, SUB = 3; // D2 (drop D) to E6; three steps a semitone

function fft(re, im) { // in place, length a power of two
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, h = len >> 1, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < h; k++) { const p = i + k, q = p + h, xr = re[q] * cr - im[q] * ci, xi = re[q] * ci + im[q] * cr; re[q] = re[p] - xr; im[q] = im[p] - xi; re[p] += xr; im[p] += xi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } }
  }
}
function down(pcm, sr) { // to about 22 kHz: everything a guitar's notes need
  const D = Math.max(1, Math.round(sr / 22050)), n = Math.floor(pcm.length / D), x = new Float32Array(n); if (D === 1) return { x: Float32Array.from(pcm), rate: sr };
  for (let i = 0; i < n; i++) { let s = 0, w = 0; for (let k = -D; k <= D; k++) { const g = D + 1 - Math.abs(k), v = pcm[i * D + k]; if (v !== undefined) { s += v * g; w += g; } } x[i] = s / w; }
  return { x, rate: sr / D };
}

/* When strings are struck: sudden rises across the spectrum, to about 6 ms */
export function attacks(x, rate) {
  const N = 512, H = 128, F = Math.max(0, Math.floor((x.length - N) / H)), win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const flux = new Float32Array(F), re = new Float64Array(N), im = new Float64Array(N), K = N >> 1, hist = [];
  for (let f = 0; f < F; f++) {
    for (let i = 0; i < N; i++) { re[i] = x[f * H + i] * win[i]; im[i] = 0; } fft(re, im);
    const m = new Float32Array(K); for (let k = 2; k < K; k++) m[k] = Math.log1p(60 * Math.hypot(re[k], im[k])); hist.push(m); if (hist.length > 5) hist.shift();
    if (hist.length > 4) { const o = hist[0], o1 = hist[1]; let s = 0; for (let k = 2; k < K; k++) { const d = m[k] - Math.max(o[k], o1[k]); if (d > 0) s += d; } flux[f] = s; }
  }
  let top = 0; for (const v of flux) if (v > top) top = v; const out = []; if (!top) return out;
  for (let f = 3; f < F - 3; f++) {
    const v = flux[f]; if (v < flux[f - 1] || v < flux[f + 1] || v < flux[f - 2] || v < flux[f + 2] || v < flux[f - 3] || v < flux[f + 3]) continue;
    let s = 0, c = 0; for (let k = Math.max(0, f - 26); k < Math.min(F, f + 12); k++) { s += flux[k]; c++; }
    if (v > top * 0.06 && v > 1.7 * s / c) { const t = (f * H + N * 0.5) / rate - 0.006; if (!out.length || t - out[out.length - 1].t > 0.07) out.push({ t, v: v / top }); else if (v / top > out[out.length - 1].v) out[out.length - 1].v = v / top; }
  }
  return out;
}

// How far the guitar is off concert pitch, in semitones (−0.5 to 0.5), from its strongest steady tones
function tuning(x, rate) {
  const N = 8192, re = new Float64Array(N), im = new Float64Array(N); let sx = 0, sy = 0; const step = Math.max(N, Math.floor(x.length / 60));
  for (let o = 0; o + N <= x.length; o += step) {
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); im[i] = 0; } fft(re, im); const m = []; let top = 0; for (let k = 0; k < 700; k++) { m.push(Math.hypot(re[k], im[k])); if (k > 40 && m[k] > top) top = m[k]; } if (top < 1) continue;
    for (let k = 42; k < 560; k++) if (m[k] > top * 0.12 && m[k] > m[k - 1] && m[k] >= m[k + 1]) { const a = Math.log(m[k - 1] + 1e-9), b = Math.log(m[k] + 1e-9), c = Math.log(m[k + 1] + 1e-9), hz = (k + 0.5 * (a - c) / (a - 2 * b + c)) * rate / N, w = 2 * Math.PI * 12 * Math.log2(hz / 440); sx += Math.cos(w) * m[k]; sy += Math.sin(w) * m[k]; }
  }
  return sx || sy ? Math.atan2(sy, sx) / (2 * Math.PI) : 0;
}

export function polyNotes(pcm, sr, { sens = 0.5 } = {}) {
  const { x, rate } = down(pcm, sr); let peak = 0; for (const v of x) { const a = Math.abs(v); if (a > peak) peak = a; } if (peak < 0.004 || x.length < 4096) return [];
  for (let i = 0; i < x.length; i++) x[i] /= peak;
  /* the spectrum, on a ladder of thirds of a semitone */
  const off = tuning(x, rate), A4 = 440 * 2 ** (off / 12);
  const N = 4096, H = 512, pad = N >> 1, F = Math.ceil(x.length / H) + 1, win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const f0 = A4 * 2 ** ((LO - 1 - 69) / 12), B = Math.floor(SUB * 12 * Math.log2(Math.min(5200, rate * 0.46) / f0)), hzOf = b => f0 * 2 ** (b / (12 * SUB)), V = new Float32Array(F * B), re = new Float64Array(N), im = new Float64Array(N), mag = new Float32Array(N >> 1), loud = new Float32Array(F);
  const at = new Float32Array(B), lo = new Int32Array(B), hi = new Int32Array(B); for (let b = 0; b < B; b++) { at[b] = hzOf(b) * N / rate; lo[b] = Math.floor(hzOf(b - 0.5) * N / rate); hi[b] = Math.ceil(hzOf(b + 0.5) * N / rate); }
  for (let f = 0; f < F; f++) {
    let e = 0; for (let i = 0; i < N; i++) { const v = x[f * H - pad + i] || 0; re[i] = v * win[i]; im[i] = 0; e += v * v; } loud[f] = Math.sqrt(e / N); if (loud[f] < 0.003) continue; fft(re, im);
    for (let k = 0; k < N >> 1; k++) mag[k] = Math.hypot(re[k], im[k]);
    for (let b = 0; b < B; b++) { let m; if (hi[b] - lo[b] <= 2) { const i = Math.floor(at[b]), r = at[b] - i; m = mag[i] * (1 - r) + mag[i + 1] * r; } else { m = 0; for (let k = lo[b]; k <= hi[b]; k++) if (mag[k] > m) m = mag[k]; } V[f * B + b] = m; }
  }
  // quieter overtones count too: levels are squeezed, and the floor between the peaks is taken off
  for (let f = 0; f < F; f++) { const r = V.subarray(f * B, f * B + B), c = Float32Array.from(r, v => Math.sqrt(v)); for (let b = 0; b < B; b++) { let s = 0, n = 0; for (let k = Math.max(0, b - 9); k <= Math.min(B - 1, b + 9); k++) { s += c[k]; n++; } r[b] = Math.max(0, c[b] - 0.75 * s / n); } }
  /* what one note looks like: overtones at 2, 3, 4… times its pitch, in a few colours: dull, middle, bright, and (electric guitars) with the second or third overtone as the loudest */
  const ladder = d => h => d ** (h - 1), hump = (c, d) => h => (h < c ? 0.45 : 1) * d ** Math.abs(h - c), P = HI - LO + 1, SH = [ladder(0.45), ladder(0.68), ladder(0.88), hump(2, 0.62), hump(3, 0.7)], T = P * SH.length, W = new Float32Array(T * B);
  for (let p = 0; p < P; p++) SH.forEach((dec, s) => {
    const r = W.subarray((p * SH.length + s) * B, (p * SH.length + s + 1) * B), hz = A4 * 2 ** ((LO + p - 69) / 12);
    for (let h = 1; h <= 16; h++) { const fh = hz * h * Math.sqrt(1 + 0.00006 * h * h), c = 12 * SUB * Math.log2(fh / f0), a = Math.sqrt(dec(h)), w = Math.max(0.55, 12 * SUB * Math.log2(1 + 1.1 * rate / N / fh)); if (c > B + 2) break; for (let b = Math.max(0, Math.floor(c - 3 * w)); b <= Math.min(B - 1, Math.ceil(c + 3 * w)); b++) r[b] = Math.max(r[b], a * Math.exp(-0.5 * ((b - c) / w) ** 2)); }
    let s2 = 0; for (let b = 0; b < B; b++) s2 += r[b]; for (let b = 0; b < B; b++) r[b] /= s2 || 1;
  });
  const nz = []; for (let t = 0; t < T; t++) { const l = []; for (let b = 0; b < B; b++) if (W[t * B + b] > 1e-4) l.push(b); nz.push(Int32Array.from(l)); }
  /* the mix of notes that best explains each moment (non-negative, as few as possible) */
  const A = new Float32Array(F * P), g = new Float32Array(T), y = new Float32Array(B), q = new Float32Array(B);
  for (let f = 0; f < F; f++) {
    const v = V.subarray(f * B, f * B + B); let sum = 0; for (let b = 0; b < B; b++) sum += v[b]; if (sum < 0.2) continue; g.fill(sum / T);
    const live = []; for (let t = 0; t < T; t++) live.push(t); const spars = 0.06;
    for (let it = 0; it < 36; it++) {
      y.fill(1e-6); for (const t of live) { const gt = g[t], l = nz[t], o = t * B; for (let k = 0; k < l.length; k++) y[l[k]] += gt * W[o + l[k]]; } for (let b = 0; b < B; b++) q[b] = v[b] / y[b];
      let keep = 0; for (let i = 0; i < live.length; i++) { const t = live[i], l = nz[t], o = t * B; let s = 0; for (let k = 0; k < l.length; k++) s += W[o + l[k]] * q[l[k]]; g[t] *= s / (1 + spars); if (g[t] > sum * 1e-4) live[keep++] = t; else g[t] = 0; } live.length = keep;
    }
    for (let p = 0; p < P; p++) { let s = 0; for (let k = 0; k < SH.length; k++) s += g[p * SH.length + k]; A[f * P + p] = s; }
  }
  /* from activity to notes: each starts at an attack, and lasts while its string still rings */
  const fs = H / rate, on = attacks(x, rate), cut = []; for (const o of on) cut.push(o.t); const end = x.length / rate; let top = 0; const sorted = Float32Array.from(A).sort(); top = sorted[Math.floor(sorted.length * 0.999)] || 1;
  const val = (p, t) => { const f = t / fs, i = Math.max(0, Math.min(F - 2, Math.floor(f))), r = Math.max(0, Math.min(1, f - i)); return A[i * P + p] * (1 - r) + A[(i + 1) * P + p] * r; };
  const mean = (p, a, b) => { let s = 0, n = 0; for (let t = a; t <= b + 1e-9; t += fs) { s += val(p, t); n++; } return n ? s / n : 0; };
  /* was this string itself struck? its own overtones, in the 50 ms before and after the attack (the middle of how much they rose) */
  const M = 1024, mw = new Float32Array(M), r2 = new Float64Array(M), i2 = new Float64Array(M); for (let i = 0; i < M; i++) mw[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / M);
  const shot = t => { const o = Math.round(t * rate), m = new Float32Array(M >> 1); for (let i = 0; i < M; i++) { r2[i] = (x[o + i] || 0) * mw[i]; i2[i] = 0; } fft(r2, i2); for (let k = 0; k < M >> 1; k++) m[k] = Math.hypot(r2[k], i2[k]); return m; };
  const rise = (p, be, af) => { const hz = A4 * 2 ** ((LO + p - 69) / 12), l = []; for (let h = 1; h <= 10; h++) { const k = Math.round(hz * h * M / rate); if (k < 3 || k > (M >> 1) - 3) continue; const a = Math.max(be[k - 1], be[k], be[k + 1]), b = Math.max(af[k - 1], af[k], af[k + 1]); if (b > 0.02 || a > 0.02) l.push(b / (a + 0.01)); } l.sort((u, v) => u - v); return l.length ? l[l.length >> 1] : 1; };
  /* a higher note over a low one, or just the low one's overtones? A real note (m times as high) lifts every m-th overtone above its neighbours */
  const own = (p, m, a, b) => {
    const f1 = Math.max(0, Math.round(a / fs)), f2 = Math.min(F - 1, Math.max(f1, Math.round(b / fs))), hz = A4 * 2 ** ((LO + p - 69) / 12), part = h => { const c = Math.round(12 * SUB * Math.log2(hz * h * Math.sqrt(1 + 0.00006 * h * h) / f0)); if (c >= B - 1) return -1; let s = 0; for (let f = f1; f <= f2; f++) s += Math.max(V[f * B + c - 1], V[f * B + c], V[f * B + c + 1]); return s / (f2 - f1 + 1); };
    const r = []; for (let h = 2 * m; h <= 14; h += m) { const x = part(h), l = part(h - 1), u = part(h + 1); if (x < 0 || u < 0) break; r.push(x / ((l + u) / 2 + 0.02 * top / 10)); } if (!r.length) return true; r.sort((i, j) => i - j); return r[r.length >> 1] > OWN;
  };
  const notes = [], ring = new Array(P).fill(null), thr = top * (0.2 - 0.16 * sens);
  if (!cut.length || cut[0] > 0.12) { let first = 0; while (first < F && loud[first] < 0.02) first++; if (first < F && (!cut.length || first * fs < cut[0] - 0.12)) cut.unshift(Math.max(0, first * fs)); }
  for (let i = 0; i < cut.length; i++) {
    const t0 = cut[i], t1 = i + 1 < cut.length ? cut[i + 1] : end, a = t0 + Math.min(0.06, (t1 - t0) * 0.45), b = Math.min(t0 + 0.26, Math.max(a, t1 - 0.04)), was = t0 - 0.1, now = [], old = [], be = shot(t0 - M / rate + 0.002), af = shot(t0 + 0.012);
    for (let p = 0; p < P; p++) { now.push(mean(p, a, b)); old.push(was > 0 ? mean(p, Math.max(0, was - 0.04), was) : 0); } const big = Math.max(...now), ups = now.map((v, p) => (v >= thr && v > big * 0.16 ? rise(p, be, af) : 0));
    // a strum makes nearly every ringing string jump; picking makes one or two
    const still = ups.filter((u, p) => u && ring[p]), strum = still.length > 2 && still.filter(u => u > 1.15).length >= still.length * 0.7;
    for (let p = 0; p < P; p++) {
      const v = now[p]; if (v < thr || v < big * (0.3 - 0.2 * sens)) { if (ring[p] && v < ring[p].peak * 0.12) { ring[p].end = t0; ring[p] = null; } continue; }
      if (p > 0 && now[p - 1] > v * 1.6 || p < P - 1 && now[p + 1] > v * 1.6) continue; // a smear from the note beside it
      let ghost = false; for (const [k, m] of [[12, 2], [19, 3], [24, 4]]) if (!ghost && p >= k && now[p - k] > v * 0.45 && !own(p - k, m, a, b)) ghost = true; for (const k of [12, 19, 24, 28, 31]) if (p >= k && now[p - k] > v * (k === 12 ? 2.3 : k === 19 ? 2 : 1.7)) ghost = true; if (ghost) continue; // an overtone of a lower string
      const up = ups[p] || rise(p, be, af);
      if (ring[p]) { if (strum ? up > 1.05 : up > 2.2 && v > old[p] * 0.9 || up > RE && v > old[p] * 1.35) { ring[p].end = t0; ring[p] = null; } else continue; } // struck again, or still ringing
      else if (up < 1.12 && old[p] > v * 0.6) continue;
      const nt = { t: t0, n: LO + p, v, peak: v, end: null }; notes.push(nt); ring[p] = nt;
    }
    for (let p = 0; p < P; p++) { const r = ring[p]; if (!r) continue; for (let t = Math.max(t0, r.t) + 0.08; t < t1; t += fs) { const v = val(p, t); if (v > r.peak) r.peak = v; if (v < r.peak * 0.13 || loud[Math.min(F - 1, Math.round(t / fs))] < 0.006) { r.end = t; ring[p] = null; break; } } }
  }
  for (const r of ring) if (r) r.end = end; const mx = Math.max(1e-9, ...notes.map(n => n.v));
  return notes.map(n => ({ t: n.t, len: Math.max(0.06, n.end - n.t), n: n.n, v: Math.round(Math.max(30, Math.min(120, 45 + 70 * Math.sqrt(n.v / mx)))) })).filter(n => n.len >= 0.09).sort((a, b) => a.t - b.t || a.n - b.n);
}
