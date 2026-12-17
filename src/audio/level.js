/* ================= Levelling a recorded take =================
 * A guitar, a voice or a bass has quick, sharp peaks (a pick attack, a consonant) far above its body. Levelling a take
 * by its loudest peak leaves the body quiet next to the keys and drums. So a take is levelled by how loud it sounds
 * (the average level of its loudest moments), and a gentle limiter catches the few peaks that would then go too far.
 */

// How loud it sounds, in dBFS: the average level of the loudest 30% of 50 ms moments (silence and room noise don't count)
export function loudness(pcm, sr) {
  const fr = Math.max(64, Math.round(sr * 0.05)), rms = [];
  for (let i = 0; i + fr <= pcm.length; i += fr) { let s = 0; for (let j = i; j < i + fr; j++) s += pcm[j] * pcm[j]; rms.push(Math.sqrt(s / fr)); }
  if (!rms.length) return -100;
  rms.sort((a, b) => b - a);
  const top = rms.slice(0, Math.max(1, Math.round(rms.length * 0.3)));
  const m = top.reduce((a, b) => a + b, 0) / top.length;
  return m > 0 ? 20 * Math.log10(m) : -100;
}

// Bring a take to `target` dBFS of loudness (-4: next to the keys once a take plays at the engine's take level), peaks held under `ceil` by a look-ahead limiter (5 ms in, 120 ms out).
// Changes pcm in place, and returns it.
export function levelTake(pcm, sr, target = -4, ceil = 0.89) {
  const n = pcm.length; if (!n) return pcm;
  const now = loudness(pcm, sr); if (now < -70) return pcm; // silence: nothing to level
  const g = Math.min(40, Math.pow(10, (target - now) / 20));
  // the gain each sample needs to stay under the ceiling
  const need = new Float32Array(n);
  for (let i = 0; i < n; i++) { const a = Math.abs(pcm[i]) * g; need[i] = a > ceil ? ceil / a : 1; }
  // look ahead: the gain glides down over 5 ms before a peak, so the peak is already caught when it arrives
  const la = Math.max(1, Math.round(sr * 0.005)), step = 1 / la;
  for (let i = n - 2; i >= 0; i--) need[i] = Math.min(need[i], need[i + 1] + step);
  // let go slowly after it (no pumping)
  const rel = Math.exp(-1 / (sr * 0.12));
  let env = 1;
  for (let i = 0; i < n; i++) {
    env = Math.min(need[i], 1 - (1 - env) * rel);
    const v = pcm[i] * g * env;
    pcm[i] = v > ceil ? ceil : v < -ceil ? -ceil : v;
  }
  return pcm;
}
