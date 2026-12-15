/* ================= Audio engine ================= */
export const Engine = (() => {
  const silence = 0.0001, maxVoices = 24, maxHold = 60;
  // Recorded takes are levelled to near full scale and never stop, so they sit lower than hits and notes:
  // otherwise a take alone fills the limiter and everything played over it is squashed underneath.
  const TAKE_LEVEL = 0.45;
  // Track faders (looper and mixer) feel like a mixing desk: 50% is about -12 dB, not -6.
  const fader = g => { const x = Math.max(0, Math.min(1, Number.isFinite(g) ? g : 1)); return x * x; };
  let ctx, mix, level, clickBus, noise, noiseOffset = 0, resumePending, muted = false;
  const voices = new Set(), buses = new Map(), listeners = new Set();
  const drumBank = new Map(), synthBank = new Map(), remoteBank = new Map(), loopBank = new Map();

  function prepare() {
    if (ctx) return ctx.state !== 'closed';
    const A = window.AudioContext || window.webkitAudioContext;
    if (!A) return false;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    try { ctx = new A({ latencyHint: 0 }); } catch { try { ctx = new A(); } catch { return false; } }
    // Soft limiter: four full voices fit under the ceiling without clipping.
    mix = ctx.createGain(); mix.gain.value = 0.25;
    const ceiling = ctx.createWaveShaper();
    ceiling.curve = Float32Array.from({ length: 4097 }, (_, i) => 0.86 * Math.tanh(4 * (i / 2048 - 1) / 0.86));
    level = ctx.createGain(); level.gain.value = muted ? 0 : 0.8;
    mix.connect(ceiling); ceiling.connect(level); level.connect(ctx.destination);
    clickBus = ctx.createGain(); clickBus.gain.value = muted ? 0 : 1; // metronome and loop clicks
    clickBus.connect(ctx.destination);
    noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = noise.getChannelData(0); let seed = 7561;
    for (let i = 0; i < data.length; i++) { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; data[i] = seed / 2147483648 - 1; }
    ctx.addEventListener('statechange', () => listeners.forEach(f => f(ctx.state)));
    return true;
  }
  function unlock() {
    if (!prepare()) return Promise.resolve(false);
    if (ctx.state === 'running') return Promise.resolve(true);
    if (!resumePending) {
      const r = ctx.resume();
      const pulse = ctx.createBufferSource(); // a silent tick finishes the iPhone unlock
      pulse.buffer = ctx.createBuffer(1, 1, ctx.sampleRate); pulse.connect(level); pulse.start();
      resumePending = Promise.resolve(r).then(() => ctx.state === 'running', () => false).finally(() => { resumePending = null; });
    }
    return resumePending;
  }
  const state = () => ctx ? ctx.state : 'idle';
  const ready = () => ctx && (ctx.state === 'running' || resumePending);

  function dispose(v) {
    voices.delete(v);
    if (v.bank.get(v.note) === v) v.bank.delete(v.note);
    for (const s of v.sources) { s.onended = null; try { s.stop(); } catch {} }
    for (const n of v.nodes) n.disconnect();
  }
  function release(v, dur, earliest = 0) {
    const now = Math.max(ctx.currentTime, earliest);
    if (v.stopAt <= now + dur) return;
    v.stopAt = now + dur;
    if (v.bank.get(v.note) === v) v.bank.delete(v.note);
    const g = v.gate.gain;
    if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(now); else g.cancelScheduledValues(now);
    g.setTargetAtTime(0, now, dur / 5);
    for (const s of v.sources) { try { s.stop(v.stopAt); } catch {} }
  }
  function newVoice(note, velocity, bank, at) {
    if (voices.size >= maxVoices) {
      // Steal the oldest one-shot or released voice first, a held chord last. Fade it, never cut it.
      let victim = null;
      for (const c of voices) if (!c.keep && c.bank.get(c.note) !== c) { victim = c; break; }
      if (!victim) for (const c of voices) if (!c.keep) { victim = c; break; }
      if (victim) { release(victim, 0.006); voices.delete(victim); }
    }
    const gate = ctx.createGain();
    gate.gain.value = 0.1 + 0.9 * (velocity / 127) ** 1.3;
    gate.connect(mix);
    const v = { note, bank, gate, born: at ?? ctx.currentTime, sources: [], nodes: [gate], pending: 0, stopAt: Infinity, release: 0.14 };
    voices.add(v);
    return v;
  }
  function attach(v, source, chain, start, duration, offset = 0) {
    let prev = source;
    for (const n of chain) { prev.connect(n); prev = n; }
    prev.connect(v.gate);
    v.nodes.push(source, ...chain); v.sources.push(source); v.pending++;
    source.onended = () => { if (--v.pending === 0) dispose(v); };
    if (offset > 0) source.start(start, offset); else source.start(start);
    source.stop(start + (duration ?? maxHold) + 0.012);
  }
  function envelope(start, attack, peak, tail, duration) {
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(silence, start);
    amp.gain.linearRampToValueAtTime(peak, start + attack);
    amp.gain.exponentialRampToValueAtTime(Math.max(silence, tail), start + attack + duration);
    return amp;
  }
  function filter(v, type, hz, q, endHz, decay) {
    const n = ctx.createBiquadFilter(), upper = ctx.sampleRate * 0.47;
    n.type = type; n.frequency.setValueAtTime(Math.min(hz, upper), v.born);
    if (endHz) n.frequency.exponentialRampToValueAtTime(Math.min(endHz, upper), v.born + decay);
    n.Q.value = q; return n;
  }
  function oscillator(v, { type = 'sine', wave, hz, endHz, sweep = 0.1, peak, attack = 0.003, decay = 0.2, tail = 0, delay = 0, filter: f, effects = [] }) {
    const start = v.born + delay, o = ctx.createOscillator();
    if (wave) o.setPeriodicWave(wave); else o.type = type;
    o.frequency.setValueAtTime(hz, start);
    if (endHz) o.frequency.exponentialRampToValueAtTime(endHz, start + sweep);
    const chain = f ? [f, ...effects] : [...effects];
    chain.push(envelope(start, attack, peak, tail, decay));
    attach(v, o, chain, start, tail ? undefined : attack + decay);
  }
  function hiss(v, { type = 'highpass', hz, q = 0.7, peak, attack = 0.001, decay, delay = 0 }) {
    const start = v.born + delay, s = ctx.createBufferSource();
    s.buffer = noise; s.loop = true;
    noiseOffset = (noiseOffset + 0.137) % 0.94;
    attach(v, s, [filter(v, type, hz, q), envelope(start, attack, peak, 0, decay)], start, attack + decay, noiseOffset);
  }

  // Shared room reflections built from delay lines, no impulse file.
  function makeAmbience(preset) {
    const nodes = [], own = n => (nodes.push(n), n);
    const gain = x => { const n = own(ctx.createGain()); n.gain.value = x; return n; };
    const delay = s => { const n = own(ctx.createDelay(s + 0.01)); n.delayTime.value = s; return n; };
    const band = (type, hz) => { const n = own(ctx.createBiquadFilter()); n.type = type; n.frequency.value = hz; n.Q.value = -4.5; return n; };
    const glass = preset === 'glass';
    try {
      const input = band('highpass', glass ? 220 : 145), wet = gain(1);
      const echo = delay(glass ? 0.173 : 0.219), dark = band('lowpass', glass ? 3500 : 2200);
      input.connect(echo).connect(dark);
      dark.connect(gain(0.21)).connect(echo);
      dark.connect(gain(glass ? 0.17 : 0.13)).connect(wet);
      let diffuse = input; const g = 0.56;
      for (const t of [0.0067, 0.0107]) {
        const tap = delay(t), sum = gain(1);
        diffuse.connect(gain(-g)).connect(sum); diffuse.connect(tap);
        tap.connect(gain(g)).connect(tap); tap.connect(gain(1 - g * g)).connect(sum);
        diffuse = sum;
      }
      const stereo = own(ctx.createChannelMerger(2)), decay = glass ? 1.74 : 1.48;
      [0.0311, 0.0377, 0.0419, 0.0463].forEach((t, i) => {
        const tap = delay(t), damp = band('lowpass', glass ? 6500 : 4500);
        diffuse.connect(tap).connect(damp);
        damp.connect(gain(Math.pow(0.001, t / decay) * (i < 2 ? 1 : -1))).connect(tap);
        damp.connect(stereo, 0, i % 2);
      });
      stereo.connect(gain(glass ? 0.145 : 0.16)).connect(wet);
      wet.connect(mix);
      return { input };
    } catch { nodes.forEach(n => n.disconnect()); return {}; }
  }
  function ambience(v, preset) {
    if (!buses.has(preset)) buses.set(preset, makeAmbience(preset));
    const bus = buses.get(preset);
    if (bus.input) v.gate.connect(bus.input);
  }

  /* ---- Drum kits: 16 pads, pad 01 = MIDI 36 ---- */
  function acoustic(v, pad) {
    const tone = o => oscillator(v, o), hit = o => hiss(v, o);
    switch (pad) {
      case 0: // body and sub give the weight; the short upper knock carries the kick through small phone speakers
        tone({ hz: 150, endHz: 50, sweep: 0.07, peak: 0.95, attack: 0.001, decay: 0.38 });
        tone({ hz: 62, endHz: 45, sweep: 0.25, peak: 0.7, attack: 0.004, decay: 0.55 });
        tone({ type: 'triangle', hz: 760, endHz: 232, sweep: 0.038, peak: 0.57, attack: 0.001, decay: 0.09 });
        hit({ type: 'bandpass', hz: 2200, q: 0.8, peak: 0.59, attack: 0.0008, decay: 0.035 }); break;
      case 1:
        tone({ type: 'triangle', hz: 780, endHz: 575, sweep: 0.035, peak: 0.52, decay: 0.076 });
        tone({ hz: 1430, peak: 0.25, decay: 0.041 }); break;
      case 2:
        tone({ hz: 215, endHz: 151, sweep: 0.11, peak: 0.57, decay: 0.13 });
        hit({ type: 'bandpass', hz: 2400, q: 0.65, peak: 0.93, decay: 0.24 }); break;
      case 3:
        tone({ hz: 410, endHz: 325, sweep: 0.05, peak: 0.69, decay: 0.28 });
        tone({ hz: 714, peak: 0.32, decay: 0.14 });
        hit({ type: 'bandpass', hz: 2470, peak: 0.41, decay: 0.029 }); break;
      case 4: case 5: {
        const open = pad === 5;
        hit({ hz: open ? 5100 : 6300, peak: open ? 0.69 : 0.66, decay: open ? 0.48 : 0.087 });
        tone({ type: 'square', hz: open ? 527 : 733, peak: 0.14, decay: open ? 0.32 : 0.055, filter: filter(v, 'highpass', 6900, 0.75) });
        break;
      }
      case 6:
        tone({ hz: 141, endHz: 87, sweep: 0.14, peak: 0.79, decay: 0.42 });
        tone({ hz: 238, endHz: 171, sweep: 0.12, peak: 0.25, decay: 0.21 }); break;
      case 7:
        hit({ type: 'bandpass', hz: 4140, q: 1.1, attack: 0.018, peak: 0.8, decay: 0.085 });
        hit({ hz: 7900, attack: 0.009, peak: 0.31, decay: 0.047, delay: 0.039 }); break;
      case 8:
        tone({ hz: 322, endHz: 188, sweep: 0.13, peak: 0.74, decay: 0.28 });
        hit({ type: 'bandpass', hz: 1200, peak: 0.22, decay: 0.047 }); break;
      case 9:
        hit({ type: 'bandpass', hz: 1500, q: 2.4, peak: 0.81, decay: 0.042 });
        tone({ type: 'triangle', hz: 890, peak: 0.35, decay: 0.031 }); break;
      case 10:
        for (const hz of [536, 799]) tone({ type: 'square', hz, peak: 0.26, decay: 0.27, filter: filter(v, 'bandpass', 1000, 0.8) });
        break;
      case 11:
        tone({ hz: 2390, peak: 0.36, decay: 0.36 }); tone({ hz: 3382, peak: 0.17, decay: 0.25 });
        hit({ hz: 5700, peak: 0.48, decay: 0.43 }); break;
      case 12:
        tone({ hz: 280, endHz: 157, sweep: 0.065, peak: 0.65, decay: 0.22 });
        tone({ hz: 426, endHz: 306, sweep: 0.06, peak: 0.27, decay: 0.095 });
        hit({ type: 'bandpass', hz: 1340, peak: 0.32, decay: 0.055 }); break;
      case 13:
        tone({ hz: 2060, endHz: 1870, sweep: 0.016, peak: 0.67, attack: 0.001, decay: 0.077 });
        tone({ hz: 2700, peak: 0.26, decay: 0.029 }); break;
      case 14:
        for (const delay of [0, 0.021, 0.042]) hit({ type: 'bandpass', hz: 6480, q: 2.1, peak: 0.83, decay: 0.093, delay });
        tone({ hz: 2970, peak: 0.14, decay: 0.12 }); break;
      default:
        hit({ hz: 3450, peak: 0.83, attack: 0.003, decay: 0.63 });
        hit({ type: 'bandpass', hz: 7420, q: 1.1, peak: 0.68, attack: 0.009, decay: 0.51 });
    }
  }
  function foundry(v, pad) {
    const tone = (hz, peak, decay, o) => oscillator(v, { hz, peak, decay, attack: 0.001, ...o });
    const hit = (hz, peak, decay, o) => hiss(v, { type: 'bandpass', hz, q: 0.85, peak, decay, ...o });
    const harmonics = (modes, peak, decay) => modes.forEach((hz, i) => tone(hz, peak / (1 + 0.72 * i), decay / (1 + 0.35 * i)));
    const skin = (hz, decay, edge) => { // goblet drum head: short inharmonic membrane modes
      tone(hz * 1.22, 0.76, decay, { endHz: hz, sweep: 0.025 });
      tone(hz * 1.7, 0.34, decay * 0.54); tone(hz * 2.42, 0.22, decay * 0.36);
      hit(edge, 0.52, 0.026);
    };
    const jingles = (delay, peak, decay) => {
      hit(6100, peak, decay, { q: 1.8, delay });
      [3150, 4670, 7350].forEach((hz, i) => tone(hz, peak * (0.28 - i * 0.06), decay * (1.3 - i * 0.2), { delay }));
    };
    switch (pad) {
      case 0: tone(204, 1.0, 0.6, { endHz: 46, sweep: 0.08 }); tone(58, 0.65, 0.6, { endHz: 42, sweep: 0.3, attack: 0.004 }); tone(656, 0.55, 0.084, { type: 'triangle', endHz: 171, sweep: 0.032 }); hit(1870, 0.72, 0.033); break;
      case 1: harmonics([880, 1560, 2350], 0.60, 0.075); break;
      case 2: tone(224, 0.72, 0.17, { type: 'triangle', endHz: 152, sweep: 0.054 }); hit(3000, 1.04, 0.26, { q: 0.55 }); hit(1600, 0.65, 0.055); break;
      case 3: for (const delay of [0, 0.011, 0.023]) hit(1170, 1.16, 0.025, { delay }); hit(1640, 0.85, 0.27, { delay: 0.033 }); break;
      case 4: case 5: {
        const decay = pad === 4 ? 0.062 : 0.45;
        hit(5800, 0.76, decay, { type: 'highpass' });
        for (const hz of [355, 479, 619]) tone(hz, 0.22, decay * 0.78, { type: 'square', filter: filter(v, 'highpass', 4500, 0.8) });
        break;
      }
      case 6: tone(166, 0.84, 0.47, { endHz: 83, sweep: 0.12 }); tone(298, 0.30, 0.18, { endHz: 175, sweep: 0.08 }); break;
      case 7: hit(3970, 0.95, 0.11, { attack: 0.012, q: 1.25 }); break;
      case 8: skin(104, 0.48, 960); break;
      case 9: skin(530, 0.16, 3650); break;
      case 10: skin(365, 0.088, 2300); break;
      case 11: jingles(0, 0.67, 0.105); jingles(0.052, 0.53, 0.17); break;
      case 12: skin(84, 0.41, 750); hit(1640, 0.71, 0.27, { q: 1.7 }); break;
      case 13: harmonics([2030, 3290, 4990, 6930], 0.43, 0.93); break;
      case 14: skin(315, 0.13, 1530); jingles(0.004, 0.49, 0.13); break;
      default: hit(4700, 0.88, 0.75, { type: 'highpass', attack: 0.003 }); harmonics([1920, 3170, 5540], 0.24, 0.53);
    }
  }

  /* ---- Synth presets ---- */
  let fuzzCurve, stringWaves;
  function overdrive() {
    if (!fuzzCurve) {
      const bias = 0.17;
      fuzzCurve = Float32Array.from({ length: 1025 }, (_, i) => (Math.tanh(6.8 * (i / 512 - 1) + bias) - Math.tanh(bias)) / 1.17);
    }
    const s = ctx.createWaveShaper(); s.curve = fuzzCurve; s.oversample = '2x'; return s;
  }
  function ensemble() {
    if (!stringWaves) {
      const levels = [0, 1, 0.53, 0.34, 0.21, 0.19, 0.12, 0.11, 0.075, 0.06, 0.045, 0.035, 0.024, 0.018, 0.012];
      stringWaves = [0.0, 1.32, -0.69].map(ph => ctx.createPeriodicWave(
        Float32Array.from(levels, (g, n) => g * Math.sin(n * ph)), Float32Array.from(levels, (g, n) => g * Math.cos(n * ph))));
    }
    return stringWaves;
  }
  /* ---- Sampled instruments (installed packs and your own sounds): preset ids 'pack:<id>' ----
   * Each pack is a set of recorded notes. A key plays the nearest recording, pitched by playback rate. */
  const packs = new Map(); // id -> { zones: [{ note, buffer }], release, gain }
  let onMissing = () => {};
  function sampleVoice(id, note, v) {
    const p = packs.get(id);
    if (!p || !p.zones.length) { onMissing(id); synthVoice('strings', note, v); return; } // not loaded yet: play something, load it
    let z = p.zones[0];
    for (const c of p.zones) if (Math.abs(c.note - note) < Math.abs(z.note - note)) z = c;
    const src = ctx.createBufferSource(); src.buffer = z.buffer;
    const rate = 2 ** ((note - z.note) / 12); src.playbackRate.value = rate;
    const amp = ctx.createGain(), peak = (p.gain ?? 0.85) * 1.25; // recordings are mostly attack, so they sit a touch higher to match the synths
    amp.gain.setValueAtTime(silence, v.born); amp.gain.linearRampToValueAtTime(peak, v.born + 0.003);
    attach(v, src, [amp], v.born, z.buffer.duration / rate);
    v.release = p.release ?? 0.35;
  }
  function synthVoice(preset, note, v) {
    if (typeof preset === 'string' && preset.startsWith('pack:')) { sampleVoice(preset.slice(5), note, v); return; }
    const hz = 440 * 2 ** ((note - 69) / 12);
    const tone = (mult, peak, attack, decay, o) => {
      if (hz * mult < ctx.sampleRate * 0.47) oscillator(v, { hz: hz * mult, peak, attack, decay, ...o });
    };
    switch (preset) {
      case 'lead': {
        const f = filter(v, 'lowpass', Math.min(7500, Math.max(2600, hz * 8)), 2.4, Math.max(1100, hz * 3.5), 0.17);
        const bite = filter(v, 'highshelf', 1050, 0.7); bite.gain.value = 8.4;
        tone(1, 0.54, 0.0014, 0.16, { type: 'sawtooth', tail: 0.35, filter: f, effects: [overdrive(), bite] });
        tone(2.002, 0.17, 0.002, 0.09, { type: 'square', tail: 0.11 });
        v.release = 0.055; break;
      }
      case 'glass':
        ambience(v, 'glass');
        tone(1, 0.30, 0.002, 3.7); tone(2.007, 0.49, 0.0013, 3.3); tone(5.38, 0.18, 0.001, 1.55); tone(9.21, 0.10, 0.001, 0.57);
        tone(3.003, 0.28, 0.0017, 2.85, { delay: 0.038 }); tone(7.36, 0.13, 0.0012, 1.46, { delay: 0.038 });
        tone(4.015, 0.13, 0.002, 2.2, { delay: 0.077 });
        v.release = 1.9; break;
      /* ---- bass for house and drum & bass ---- */
      case 'housesub': { // a sub with a kick's thump at the start: the note drops from two octaves up in 45 ms
        tone(1, 0.95, 0.002, 0.5, { tail: 0.62 });
        tone(4, 0.55, 0.001, 0.09, { endHz: hz, sweep: 0.045 });
        tone(2, 0.13, 0.003, 0.35, { type: 'triangle', tail: 0.06 }); // so it's heard on phone speakers too
        v.release = 0.12; break;
      }
      case 'reese': { // three detuned saws rubbing together over a clean sub, darkening as the note holds
        const f = filter(v, 'lowpass', Math.min(2400, hz * 14), 1.3, Math.min(900, hz * 6), 1.4);
        for (const d of [0.993, 1, 1.0072]) tone(d, 0.24, 0.006, 0.6, { type: 'sawtooth', tail: 0.16, filter: d === 1 ? f : filter(v, 'lowpass', Math.min(2400, hz * 14), 1.3, Math.min(900, hz * 6), 1.4) });
        tone(1, 0.5, 0.004, 0.5, { tail: 0.34 });
        v.release = 0.14; break;
      }
      case '808': { // a long boom that slides down into the note, with a little grit
        tone(1.6, 1.0, 0.002, 1.7, { endHz: hz, sweep: 0.07 });
        tone(3.2, 0.14, 0.002, 0.9, { endHz: hz * 2, sweep: 0.07, type: 'triangle' }); // its upper edge, for small speakers
        v.release = 0.22; break;
      }
      case 'kalimba':
        tone(1, 0.75, 0.0023, 0.98); tone(2, 0.34, 0.0015, 0.40); tone(3, 0.27, 0.0012, 0.23); tone(5, 0.15, 0.001, 0.105);
        hiss(v, { type: 'bandpass', hz: 1480, q: 1.4, peak: 0.32, decay: 0.023 });
        v.release = 0.071; break;
      default: {
        ambience(v, 'strings');
        const [mid, low, up] = ensemble();
        tone(1, 0.43, 0.040, 0.82, { wave: mid, tail: 0.37 });
        tone(0.997, 0.33, 0.18, 0.96, { wave: low, tail: 0.27 });
        tone(1.0037, 0.29, 0.26, 1.24, { wave: up, tail: 0.24 });
        tone(2.001, 0.14, 0.23, 1.35, { type: 'triangle', tail: 0.11 });
        v.release = 1.35;
      }
    }
  }

  function drumOn(kit, pad, velocity = 105) {
    if (!ready() || !(pad >= 0 && pad < 16)) return false;
    // Closing the hi-hat chokes the open hat, tail included.
    if (pad === 4) for (const v of voices) if (v.bank === drumBank && v.note === 5) release(v, 0.025);
    const v = newVoice(pad, velocity, drumBank);
    (kit === 'foundry' ? foundry : acoustic)(v, pad);
    return true;
  }
  function synthOn(preset, note, velocity = 105, remote = false) {
    if (!ready() || !Number.isInteger(note) || note < 0 || note > 127) return false;
    const bank = remote ? remoteBank : synthBank;
    const old = bank.get(note); if (old) release(old, 0.008);
    const v = newVoice(note, velocity, bank);
    bank.set(note, v);
    v.release = 0.065;
    synthVoice(preset, note, v);
    return true;
  }
  function synthOff(note, remote = false) {
    const v = (remote ? remoteBank : synthBank).get(note);
    if (v) release(v, v.release, v.born + 0.022);
  }
  // Looper playback: voices scheduled ahead on the audio clock, released on schedule too.
  function drumAt(kit, pad, velocity, at, gain = 1) {
    if (!ctx || ctx.state !== 'running' || !(pad >= 0 && pad < 16)) return;
    if (pad === 4) for (const v of voices) if (v.bank === drumBank && v.note === 5 && v.born < at) release(v, 0.025, at);
    const v = newVoice(pad, velocity, drumBank, at); v.loop = true; v.gate.gain.value *= fader(gain);
    (kit === 'foundry' ? foundry : acoustic)(v, pad);
  }
  function synthAt(preset, note, velocity, at, dur, gain = 1) {
    if (!ctx || ctx.state !== 'running' || !Number.isInteger(note) || note < 0 || note > 127) return;
    const v = newVoice(note, velocity, loopBank, at); v.loop = true; v.release = 0.065; v.gate.gain.value *= fader(gain);
    synthVoice(preset, note, v); // a sampled voice sets its own release
    release(v, v.release, at + dur);
  }
  // Recorded audio (guitar, mic) on the loop clock. It counts as loop sound for stop and mute.
  // loop = true: one source that wraps around by itself on the audio clock, so bar 1 never has a gap.
  function bufferAt(buffer, at, offset = 0, remote = false, loop = false, gain = 1) {
    if (!ctx || ctx.state !== 'running') return null;
    if (loop) offset = ((offset % buffer.duration) + buffer.duration) % buffer.duration;
    else if (offset >= buffer.duration) return null;
    const v = newVoice(-1, 127, remote ? remoteBank : loopBank, at); v.loop = !remote; v.keep = true; v.scale = TAKE_LEVEL; v.gate.gain.value = fader(gain) * TAKE_LEVEL;
    const src = ctx.createBufferSource(); src.buffer = buffer;
    if (loop) { src.loop = true; src.loopStart = 0; src.loopEnd = buffer.duration; }
    attach(v, src, [], at, loop ? 86400 : buffer.duration - offset, offset);
    v.t0 = at; v.off = offset; v.dur = buffer.duration;
    return v;
  }
  const alive = v => Boolean(v) && voices.has(v) && v.stopAt === Infinity;
  function setGain(v, g) { if (alive(v)) v.gate.gain.setTargetAtTime(fader(g) * (v.scale || 1), ctx.currentTime, 0.03); }
  function stopVoice(v) { if (v && voices.has(v)) release(v, 0.03); }
  // Silence this device (it keeps working as a controller). Ramped, so it never clicks.
  function setMuted(m) {
    if (muted === m) return;
    muted = m;
    if (!ctx) return;
    const t = ctx.currentTime;
    for (const [node, on] of [[level, 0.8], [clickBus, 1]]) {
      node.gain.cancelScheduledValues(t);
      node.gain.setTargetAtTime(m ? 0 : on, t, 0.015);
    }
  }
  // which: 'live' (your fingers), 'remote' (partner), 'loop' (looper), or everything.
  function panic(which) {
    if (!ctx) return;
    for (const v of voices) {
      const remote = v.bank === remoteBank, loop = Boolean(v.loop);
      const hit = which === 'remote' ? remote : which === 'loop' ? loop : which === 'loop-notes' ? loop && !v.keep : which === 'live' ? !remote && !loop : true;
      if (hit) release(v, 0.012);
    }
  }
  const setPack = (id, pack) => { if (pack) packs.set(id, pack); else packs.delete(id); };
  return { setPack, hasPack: id => packs.has(id), onMissingPack: f => { onMissing = f; }, prepare, unlock, state, drumOn, synthOn, synthOff, drumAt, synthAt, bufferAt, stopVoice, alive, setGain, panic, setMuted, clickOut: () => clickBus, ctx: () => ctx, onState: f => listeners.add(f) };
})();
