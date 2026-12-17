/* ================= Amp: your guitar (or bass) through an amp, live =================
 * noise gate → tighten (low cut) → mid push → drive (soft clipping) → bass / mid / treble → speaker cabinet → room → volume
 * All of it is ordinary Web Audio nodes, so it adds no delay of its own (beyond the browser's).
 * Knobs run 0 to 10 like on a real amp. */

export const AMP_PRESETS = {
  clean: { name: 'Clean', gain: 2, bass: 5.5, mid: 5, treble: 6, reverb: 3, volume: 6.5, gate: 2, cab: 'guitar' },
  crunch: { name: 'Crunch', gain: 5.5, bass: 6, mid: 6, treble: 6, reverb: 2, volume: 6.2, gate: 4, cab: 'guitar' },
  lead: { name: 'Lead', gain: 8.5, bass: 5, mid: 7, treble: 6, reverb: 3.5, volume: 6.4, gate: 6, cab: 'guitar' },
  acoustic: { name: 'Acoustic', gain: 0, bass: 4.5, mid: 4, treble: 6.5, reverb: 3, volume: 7.4, gate: 0, cab: 'open' },
  bass: { name: 'Bass', gain: 2.5, bass: 7, mid: 5, treble: 4, reverb: 0, volume: 5.4, gate: 2, cab: 'bass' },
};
export const AMP_KNOBS = [
  ['gain', 'Gain'], ['bass', 'Bass'], ['mid', 'Mid'], ['treble', 'Treble'], ['reverb', 'Reverb'], ['gate', 'Gate'], ['volume', 'Volume'],
];

// The noise gate: closes when you stop playing, so high gain doesn't hiss and hum between notes.
const GATE = `registerProcessor('jam-gate', class extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: 'threshold', defaultValue: 0, minValue: 0, maxValue: 1 }]; }
  constructor() { super(); this.env = 0; this.g = 1; this.hold = 0; }
  process(inputs, outputs, params) {
    const x = inputs[0] && inputs[0][0], y = outputs[0][0];
    if (!x) { y.fill(0); return true; }
    const th = params.threshold[0], sr = sampleRate;
    if (!th) { y.set(x); this.g = 1; return true; }
    const att = Math.exp(-1 / (0.001 * sr)), rel = Math.exp(-1 / (0.06 * sr)), envRel = Math.exp(-1 / (0.02 * sr));
    for (let i = 0; i < x.length; i++) {
      const a = Math.abs(x[i]);
      this.env = a > this.env ? a : this.env * envRel + a * (1 - envRel);
      if (this.env > th) this.hold = sr * 0.08; else if (this.hold > 0) this.hold--;
      const want = this.hold > 0 ? 1 : 0;
      this.g = want > this.g ? want + (this.g - want) * att : want + (this.g - want) * rel;
      y[i] = x[i] * this.g;
    }
    return true;
  }
});`;
const gateLoaded = new WeakMap();

let roomIr = null;
function room(ctx) { // a small, warm room: two seconds of fading noise, a little darker as it fades
  if (roomIr && roomIr.sampleRate === ctx.sampleRate) return roomIr;
  const sr = ctx.sampleRate, n = Math.round(sr * 1.8), b = ctx.createBuffer(2, n, sr);
  let seed = 1234;
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c); let lp = 0;
    for (let i = 0; i < n; i++) {
      seed = (seed * 16807) % 2147483647;
      const t = i / sr, w = (seed / 2147483647) * 2 - 1, k = 0.35 + 0.6 * Math.exp(-t * 2.5);
      lp += (w - lp) * k;
      d[i] = lp * Math.exp(-t * 3.2) * (i < sr * 0.012 ? i / (sr * 0.012) : 1);
    }
  }
  return (roomIr = b);
}

const curves = new Map();
function curve(asym) { // soft clipping, a touch lopsided like a valve (warmer). The input range is ±4.
  if (curves.has(asym)) return curves.get(asym);
  const N = 4096, c = new Float32Array(N), k = 2.5, b = asym, off = Math.tanh(b), top = Math.tanh(4 * k + b) - off, bot = off - Math.tanh(-4 * k + b);
  for (let i = 0; i < N; i++) { const x = (i / (N - 1) * 2 - 1) * 4, y = Math.tanh(k * x + b) - off; c[i] = y >= 0 ? y / top : y / bot; }
  curves.set(asym, c);
  return c;
}

const dB = v => Math.pow(10, v / 20);
let guardC = null;
function guardCurve() { // input ±2 (halved going in): straight up to 0.8, then rounding off towards 1
  if (guardC) return guardC;
  const N = 2048, c = new Float32Array(N);
  for (let i = 0; i < N; i++) { const x = (i / (N - 1) * 2 - 1) * 2, a = Math.abs(x); c[i] = Math.sign(x) * (a < 0.8 ? a : 0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2)); }
  return (guardC = c);
}

export async function makeAmp(ctx) {
  const input = ctx.createGain(), output = ctx.createGain();
  let gate = null;
  if (ctx.audioWorklet && window.AudioWorkletNode) {
    try {
      if (!gateLoaded.has(ctx)) gateLoaded.set(ctx, ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([GATE], { type: 'application/javascript' }))));
      await gateLoaded.get(ctx);
      gate = new AudioWorkletNode(ctx, 'jam-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
    } catch { gate = null; }
  }
  const biquad = (type, f, q = 0.707, g = 0) => { const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = q; n.gain.value = g; return n; };
  const tight = biquad('highpass', 90), push = biquad('peaking', 750, 0.9, 0);
  const pre = ctx.createGain(), shaper = ctx.createWaveShaper(); shaper.oversample = '4x';
  const makeup = ctx.createGain();
  const bass = biquad('lowshelf', 120), mid = biquad('peaking', 650, 0.8), treble = biquad('highshelf', 2800);
  // the speaker cabinet: no deep lows, a bump where the cone resonates, a little bite, and nothing fizzy above ~5 kHz
  const cabLow = biquad('highpass', 75, 0.8), cabRes = biquad('peaking', 120, 1.2, 3), cabBite = biquad('peaking', 2400, 1.2, 3),
    cabTop1 = biquad('lowpass', 5200, 0.7), cabTop2 = biquad('lowpass', 6500, 0.6);
  const dry = ctx.createGain(), send = ctx.createGain(), verb = ctx.createConvolver(), level = ctx.createGain();
  // a soft safety limit at the very end: as loud as the instruments, but never harsh clipping in your ears
  const guardIn = ctx.createGain(), guard = ctx.createWaveShaper(); guardIn.gain.value = 0.5; guard.curve = guardCurve();
  verb.buffer = room(ctx);
  const chain = [input, ...(gate ? [gate] : []), tight, push, pre, shaper, makeup, bass, mid, treble, cabLow, cabRes, cabBite, cabTop1, cabTop2];
  for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
  cabTop2.connect(dry); cabTop2.connect(send); send.connect(verb); verb.connect(level); dry.connect(level); level.connect(guardIn); guardIn.connect(guard); guard.connect(output);
  output.channelCount = 1; output.channelCountMode = 'explicit'; // a guitar amp is one speaker: the same in both ears

  let p = { ...AMP_PRESETS.clean };
  function set(next, instant = false) { // instant: for rendering a recording (no glide from the old settings)
    p = { ...p, ...next };
    const t = ctx.currentTime, to = (param, v) => (instant ? param.setValueAtTime(v, t) : param.setTargetAtTime(v, t, 0.03));
    const g = Math.max(0, Math.min(10, p.gain));
    // gain 0 is all but clean; 10 is a saturated lead. The drive is matched by a makeup cut so the volume stays put.
    const drive = dB(g * 4 - 16); // into the ±4 range of the curve
    to(pre.gain, drive);
    to(makeup.gain, 1 / Math.max(0.35, Math.tanh(2.5 * drive * 4 * 0.25)));
    shaper.curve = curve(g > 4 ? 0.25 : 0.1);
    to(tight.frequency, p.cab === 'bass' ? 35 : 70 + g * 12); // more gain, tighter lows (no mud)
    to(push.gain, p.cab === 'guitar' ? Math.max(0, g - 5) * 1.6 : 0); // a lead's mid push
    const knob = v => (Math.max(0, Math.min(10, v)) - 5) * 2.4; // 5 is flat, 0 and 10 are ±12 dB
    to(bass.gain, knob(p.bass)); to(mid.gain, knob(p.mid)); to(treble.gain, knob(p.treble));
    const open = p.cab === 'open', isBass = p.cab === 'bass';
    to(cabLow.frequency, open ? 40 : isBass ? 30 : 75);
    to(cabRes.gain, open ? 0 : 3); to(cabRes.frequency, isBass ? 70 : 120);
    to(cabBite.gain, open ? 1 : isBass ? 1.5 : 3);
    to(cabTop1.frequency, open ? 16000 : isBass ? 3800 : 5200); to(cabTop2.frequency, open ? 18000 : isBass ? 4800 : 6500);
    const wet = Math.max(0, Math.min(10, p.reverb)) / 10;
    to(send.gain, wet * 0.5); to(dry.gain, 1 - wet * 0.25);
    to(level.gain, dB((Math.max(0, Math.min(10, p.volume)) - 7) * 4 - 10)); // about as loud as the keys at each preset's volume; 0 = near silent
    if (gate) gate.parameters.get('threshold').setValueAtTime(p.gate > 0 ? dB(-75 + p.gate * 3.5) : 0, t); // 1 ≈ −72 dB … 10 ≈ −40 dB
  }
  set(p);
  function dispose() { for (const n of [...chain, dry, send, verb, level, guardIn, guard, output]) { try { n.disconnect(); } catch {} } }
  return { input, output, set, params: () => ({ ...p }), dispose, hasGate: Boolean(gate) };
}
