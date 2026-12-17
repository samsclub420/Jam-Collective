/* ================= Mastering: the last step before a song goes out =================
 * A gentle tone shape and glue compression, then loudness to a target with a limiter that never goes over −1 dB.
 * Loudness is measured the way streaming services do it (ITU BS.1770: K-weighted, gated, in LUFS).
 * Works on a finished stereo AudioBuffer and returns a new one. */
export const MASTER_PRESETS = {
  none: { name: 'As it is', target: null },
  clean: { name: 'Clean', target: -14, low: 0, mid: 0, high: 1, glue: 0.35 },
  warm: { name: 'Warm', target: -13, low: 1.8, mid: -0.8, high: -0.5, glue: 0.5 },
  bright: { name: 'Bright', target: -13, low: -0.5, mid: 0, high: 2.2, glue: 0.4 },
  loud: { name: 'Loud', target: -9.5, low: 1, mid: 0, high: 1.2, glue: 0.7 },
  stream: { name: 'Streaming (−14 LUFS)', target: -14, low: 0.5, mid: 0, high: 0.8, glue: 0.4 }
};

const OAC = () => window.OfflineAudioContext || window.webkitOfflineAudioContext;
async function offline(buf, build) {
  const c = new (OAC())(2, buf.length, buf.sampleRate), src = c.createBufferSource(); src.buffer = buf;
  build(c, src).connect(c.destination); src.start(); return c.startRendering();
}

// Integrated loudness (LUFS) of a buffer
export async function loudness(buf) {
  const k = await offline(buf, (c, src) => {
    const sh = c.createBiquadFilter(); sh.type = 'highshelf'; sh.frequency.value = 1500; sh.gain.value = 4;
    const hp = c.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 38; hp.Q.value = 0.5;
    src.connect(sh); sh.connect(hp); return hp;
  });
  const sr = k.sampleRate, N = Math.round(sr * 0.4), hop = Math.round(sr * 0.1), chs = [...Array(k.numberOfChannels).keys()].map(c => k.getChannelData(c));
  const z = [];
  for (let i = 0; i + N <= k.length; i += hop) { let s = 0; for (const d of chs) { let e = 0; for (let j = i; j < i + N; j++) e += d[j] * d[j]; s += e / N; } z.push(s); }
  const L = x => -0.691 + 10 * Math.log10(Math.max(x, 1e-12));
  const abs = z.filter(x => L(x) > -70); if (!abs.length) return -Infinity;
  const mean = a => a.reduce((p, x) => p + x, 0) / a.length;
  const rel = L(mean(abs)) - 10, gated = abs.filter(x => L(x) > rel);
  return L(mean(gated.length ? gated : abs));
}

// Look-ahead limiter: turns down just before a peak would go over the ceiling, and lets go smoothly after it
function limit(chs, sr, ceiling) {
  const n = chs[0].length, look = Math.round(sr * 0.004), need = new Float32Array(n).fill(1);
  for (const d of chs) for (let i = 0; i < n; i++) { const a = Math.abs(d[i]); if (a > ceiling) { const g = ceiling / a; if (g < need[i]) need[i] = g; } }
  // the lowest gain needed over the next few ms, then eased in and out
  const dq = []; let g = 1; const rel = Math.exp(-1 / (sr * 0.12)), out = chs.map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    const j = i + look; if (j < n) { while (dq.length && need[dq[dq.length - 1]] >= need[j]) dq.pop(); dq.push(j); }
    while (dq.length && dq[0] < i) dq.shift();
    const want = Math.min(need[i], dq.length ? need[dq[0]] : 1);
    g = want < g ? g + (want - g) * Math.min(1, 4 / look) : 1 - (1 - g) * rel;
    if (g > need[i]) g = need[i];
    for (let c = 0; c < chs.length; c++) out[c][i] = chs[c][i] * g;
  }
  return out;
}

/* Master a finished mix. preset: one of MASTER_PRESETS; amount 0–1 (how strong). Returns { buf, before, after } (LUFS). */
export async function master(buf, presetId = 'clean', amount = 1) {
  const p = MASTER_PRESETS[presetId] || MASTER_PRESETS.none;
  const before = await loudness(buf);
  if (!p.target) return { buf, before, after: before };
  const shaped = await offline(buf, (c, src) => {
    let n = src; const eq = (type, f, g, q) => { const b = c.createBiquadFilter(); b.type = type; b.frequency.value = f; b.gain.value = g * amount; if (q) b.Q.value = q; n.connect(b); n = b; };
    const hp = c.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 28; n.connect(hp); n = hp; // rumble nobody hears eats loudness
    if (p.low) eq('lowshelf', 110, p.low); if (p.mid) eq('peaking', 350, p.mid, 0.8); if (p.high) eq('highshelf', 8500, p.high);
    const comp = c.createDynamicsCompressor(), k = p.glue * amount; // glue: a couple of dB, slow enough to keep the punch
    comp.threshold.value = -18; comp.ratio.value = 1 + 1.6 * k; comp.attack.value = 0.03; comp.release.value = 0.18; comp.knee.value = 12;
    n.connect(comp); return comp;
  });
  const goal = presetId === 'stream' || presetId === 'clean' ? p.target : Math.max(p.target, Number.isFinite(before) ? before : p.target); // only these two ever turn a loud mix down
  const now = await loudness(shaped), target = before + (goal - before) * amount; // amount eases from your mix's own loudness to the target
  let gain = Number.isFinite(now) ? Math.pow(10, (target - now) / 20) : 1;
  let chs = [0, 1].map(c => Float32Array.from(shaped.getChannelData(Math.min(c, shaped.numberOfChannels - 1)), x => x * gain));
  const ceil = Math.pow(10, -1 / 20);
  chs = limit(chs, shaped.sampleRate, ceil);
  const out = new AudioBuffer({ length: shaped.length, numberOfChannels: 2, sampleRate: shaped.sampleRate });
  chs.forEach((d, c) => out.copyToChannel(d, c));
  return { buf: out, before, after: await loudness(out) };
}
