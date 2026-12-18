/* ================= Time-stretch: a recording faster or slower, same pitch =================
 * WSOLA (waveform-similarity overlap-add): the recording is cut into overlapping 43 ms pieces and laid down again closer
 * together (faster) or further apart (slower). Each piece is nudged, within a few milliseconds, to where its waveform
 * lines up best with the one before it, so the joins don't warble. Small tempo changes sound natural; big ones start to
 * sound smeared, as in any app.
 *
 * f: how long the result is, compared with the original (0.8 = 20% shorter, i.e. faster). Returns a new Float32Array.
 */
export function stretch(x, sr, f) { return stretchPair(x, null, sr, f)[0]; }

/* Stereo: x is the middle (left + right), side the difference. Both are cut and laid down at exactly the same places,
 * so the picture between the speakers doesn't smear. Returns [x, side]. */
export function stretchPair(x, side, sr, f) {
  if (!(f > 0) || Math.abs(f - 1) < 0.002 || x.length < 4096) return [x, side];
  const N = sr > 60000 ? 4096 : 2048, Hs = N >> 1, Ha = Hs / f, tol = Math.round(N / 4);
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const outLen = Math.max(1, Math.round(x.length * f)), y = new Float32Array(outLen + N), ys = side && new Float32Array(outLen + N), w = new Float32Array(outLen + N);
  const last = x.length - N;
  let prev = 0;
  for (let k = 0; k * Hs < outLen; k++) {
    let best = Math.min(last, Math.round(k * Ha));
    if (k > 0) {
      const nat = Math.min(last, prev + Hs); // where the previous piece would naturally carry on
      const lo = Math.max(0, best - tol), hi = Math.min(last, best + tol);
      let bc = -Infinity, b0 = best;
      for (let p = lo; p <= hi; p += 8) { let c = 0; for (let i = 0; i < N; i += 16) c += x[p + i] * x[nat + i]; if (c > bc) { bc = c; b0 = p; } } // coarse
      bc = -Infinity; best = b0;
      for (let p = Math.max(lo, b0 - 8); p <= Math.min(hi, b0 + 8); p++) { let c = 0; for (let i = 0; i < N; i += 4) c += x[p + i] * x[nat + i]; if (c > bc) { bc = c; best = p; } } // fine
    }
    const o = k * Hs;
    for (let i = 0; i < N; i++) { y[o + i] += x[best + i] * win[i]; w[o + i] += win[i]; }
    if (side) for (let i = 0; i < N; i++) ys[o + i] += (side[best + i] || 0) * win[i];
    prev = best;
  }
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) out[i] = w[i] > 1e-3 ? y[i] / w[i] : 0;
  if (!side) return [out, null];
  const os = new Float32Array(outLen); for (let i = 0; i < outLen; i++) os[i] = w[i] > 1e-3 ? ys[i] / w[i] : 0;
  return [out, os];
}

/* The same, in the background (a worker), so playback and the screen never wait for it. Short clips (under a second),
 * or a browser without workers, are done right here. Resolves with the stretched copy; x is left as it was. */
let worker = null, nextId = 0;
const waiting = new Map(); // id -> { res, x, sr, f }
export const stretchAsync = (x, sr, f) => stretchPairAsync(x, null, sr, f).then(r => r[0]);
export function stretchPairAsync(x, side, sr, f) {
  if (typeof Worker !== 'function' || x.length < sr) return Promise.resolve(stretchPair(x, side, sr, f));
  if (!worker) {
    try {
      worker = new Worker(new URL('./stretch-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = e => { const w = waiting.get(e.data.id); if (!w) return; waiting.delete(e.data.id); w.res(e.data.out || stretchPair(w.x, w.side, w.sr, w.f)); };
      worker.onerror = () => { for (const [id, w] of waiting) { waiting.delete(id); w.res(stretchPair(w.x, w.side, w.sr, w.f)); } worker = null; };
    } catch { worker = null; return Promise.resolve(stretchPair(x, side, sr, f)); }
  }
  const id = ++nextId;
  return new Promise(res => { waiting.set(id, { res, x, side, sr, f }); worker.postMessage({ id, x, side, sr, f }); });
}
