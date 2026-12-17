/* ================= Tempo finder: the tempo a recording was actually played at =================
 * Listens for where notes and hits start (sudden rises in loudness, in a low and a high band), then looks for the
 * spacing those starts repeat at most strongly. A beat that repeats every half beat or two beats also counts towards
 * that tempo, which settles which "octave" of tempo it is (60 or 120?), with a gentle preference for around 110 BPM.
 * Works best on steady rhythmic playing (strumming, drums, picking); free, slow playing is a guess.
 *
 * Returns { bpm, sure (0..1) } or null if there's no rhythm to find. near: the tempo it was recorded at, which only
 * settles a tie (when the in-between notes are as strong as the beat). The beat is where the accents fall.
 */
export function findTempo(pcm, sr, near = 0) {
  const hop = Math.max(128, Math.round(sr / 100)), win = hop * 2, F = Math.floor((pcm.length - win) / hop);
  if (F < 200) return null; // under ~2 s: too short to tell
  // loudness per frame in two bands: lows (a one-pole low-pass) and the rest (what's left)
  const lo = new Float32Array(F), hi = new Float32Array(F);
  let lp = 0; const a = Math.exp(-2 * Math.PI * 200 / sr);
  const low = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) { lp = a * lp + (1 - a) * pcm[i]; low[i] = lp; }
  for (let f = 0; f < F; f++) {
    let el = 0, eh = 0; const s = f * hop;
    for (let i = s; i < s + win; i++) { const l = low[i], h = pcm[i] - l; el += l * l; eh += h * h; }
    lo[f] = Math.sqrt(el / win); hi[f] = Math.sqrt(eh / win); // loudness (not log: accents on the beat must stand out)
  }
  // onset strength: rises only, both bands, minus a running average (so a steady level doesn't count)
  const rise = x => { const o = new Float32Array(F); for (let f = 1; f < F; f++) o[f] = Math.max(0, x[f] - x[f - 1]); return o; };
  const unsteady = o => { // minus a running average, so a steady level doesn't count
    const avg = new Float32Array(F), W = 16; let acc = 0;
    for (let f = 0; f < F; f++) { acc += o[f]; if (f >= W) acc -= o[f - W]; avg[f] = acc / Math.min(f + 1, W); }
    for (let f = 0; f < F; f++) o[f] = Math.max(0, o[f] - avg[f]); return o;
  };
  const rl = rise(lo), rh = rise(hi), on = new Float32Array(F);
  for (let f = 0; f < F; f++) on[f] = rl[f] + rh[f];
  return fromOnsets(unsteady(on), sr / hop, near, [unsteady(rl), unsteady(rh)]);
}

/* The same, from notes and hits instead of sound: times (seconds) where each one starts, and how strong (1 = normal;
 * a kick or an accent can count for more). For keys, bass and drums tracks. */
export function findTempoFromNotes(hits, near = 0) {
  if (hits.length < 6) return null;
  const fps = 100, end = Math.max(...hits.map(h => h.t)) + 1, F = Math.ceil(end * fps) + 2;
  if (end < 2) return null;
  const on = new Float32Array(F);
  for (const h of hits) { const f = Math.round(h.t * fps); if (f >= 0 && f < F) { on[f] += h.w || 1; if (f + 1 < F) on[f + 1] += (h.w || 1) * 0.5; } }
  return fromOnsets(on, fps, near);
}

function fromOnsets(on, fps, near, bands = null) {
  const F = on.length;
  // how strongly the starts repeat at each spacing
  const minLag = Math.floor(fps * 60 / 240), maxLag = Math.min(F - 1, Math.ceil(fps * 60 / 40) * 2);
  const ac = new Float32Array(maxLag + 1);
  let e0 = 0; for (let f = 0; f < F; f++) e0 += on[f] * on[f];
  if (e0 < 1e-9) return null;
  for (let L = minLag; L <= maxLag; L++) { let s = 0; for (let f = L; f < F; f++) s += on[f] * on[f - L]; ac[L] = s / e0; }
  // a beat that falls between two frames splits its strength over both: smooth it, so every tempo is judged fairly
  const sm = new Float32Array(maxLag + 1);
  for (let L = minLag + 1; L < maxLag; L++) sm[L] = 0.25 * ac[L - 1] + 0.5 * ac[L] + 0.25 * ac[L + 1];
  const at = x => { const i = Math.floor(x); return i + 1 < maxLag ? sm[i] + (sm[i + 1] - sm[i]) * (x - i) : 0; };
  // a tempo is backed by its beat, and by its beat doubled and four times over (the bar); off-beats don't count for it
  let best = null;
  for (let L = minLag; L * 2 <= maxLag; L++) {
    const bpm = 60 * fps / L; if (bpm < 50 || bpm > 210) continue;
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 110) / 0.9, 2));
    const score = (sm[L] + 0.5 * at(L * 2) + (L * 4 < maxLag ? 0.25 * at(L * 4) : 0.25 * at(L * 2))) * (0.55 + 0.45 * prior);
    if (!best || score > best.score) best = { L, score };
  }
  if (!best || ac[best.L] <= 0) return null;
  // finer: the peak between whole frames
  const L = best.L, y0 = ac[L - 1] || 0, y1 = ac[L], y2 = ac[L + 1] || 0, d = y0 - 2 * y1 + y2;
  const Lf = L + (d ? 0.5 * (y0 - y2) / d : 0);
  // Which notes are the beat? Slow playing (picking, arpeggios, strumming between chords) repeats fastest at its
  // in-between notes, which then look like the beat at 2× or 3× the tempo. The real beat is where the accent falls:
  // if every 2nd (or 3rd) of those "beats" is clearly stronger than the ones between, the beat is that one.
  let P = Lf;
  // the strongest phase of a cycle of `per` frames, and how strong each 1/k of it is (in `on`, and in each band)
  const strengths = (per, k) => {
    const n = Math.floor((F - per) / per); if (n < 3) return null;
    const hitAt = (arr, x) => { let m = 0; for (let f = Math.round(x) - 2; f <= Math.round(x) + 2; f++) if (f >= 0 && f < F && arr[f] > m) m = arr[f]; return m; };
    let bestPh = 0, bestS = -1;
    for (let ph = 0; ph < per; ph += 1) { let s = 0; for (let i = 0; i < n; i++) s += hitAt(on, ph + i * per); if (s > bestS) { bestS = s; bestPh = ph; } }
    const sums = arr => { const out = []; for (let j = 0; j < k; j++) { let s = 0; for (let i = 0; i < n; i++) s += hitAt(arr, bestPh + i * per + j * per / k); out.push(s); } return out; };
    const all = sums(on); all.bands = bands ? bands.map(sums) : []; return all;
  };
  // the in-between notes are weaker versions of the same sound (not a different drum, like a snare between kicks)
  const weaker = st => {
    if (!(st[0] > 0) || Math.max(...st.slice(1)) / st[0] >= 0.7) return false;
    const tot = st.reduce((a, x) => a + x, 0);
    return st.bands.every(b => { const bt = b.reduce((a, x) => a + x, 0); return bt < tot * 0.15 || (b[0] > 0 && Math.max(...b.slice(1)) / b[0] < 0.9); });
  };
  for (let step = 0; step < 2; step++) {
    const bpmNow = 60 * fps / P; let moved = false;
    for (const k of [3, 2]) {
      if (bpmNow / k < 40) continue;
      const st = strengths(P * k, k); if (!st) continue;
      if (weaker(st)) { P *= k; moved = true; break; }
    }
    if (!moved) break;
  }
  let bpm = 60 * fps / P;
  // the tempo it was recorded at only settles a real tie: in-between notes as strong as the beat (straight 8ths)
  if (near > 0 && bpm * 2 <= 240) {
    const st = strengths(P, 2);
    if (st && st[0] > 0 && st[1] / st[0] >= 0.85 && Math.abs(Math.log(bpm * 2 / near)) < Math.abs(Math.log(bpm / near))) bpm *= 2;
  }
  if (bpm > 240) bpm /= 2;
  return { bpm: Math.round(bpm * 10) / 10, sure: Math.max(0, Math.min(1, ac[L] * 2)) };
}
