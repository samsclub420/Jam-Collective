/* ================= Audio engine ================= */
export const Engine = (() => {
  const silence = 0.0001, maxHold = 60;
  // How many sounds at once. Takes (one long recording each) don't count, and neither do notes queued for a moment from
  // now: only what's really sounding, so a song with many tracks keeps every note.
  const maxVoices = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches ? 72 : 144;
  // Recorded takes are levelled to near full scale and never stop, so they sit lower than hits and notes:
  // otherwise a take alone fills the limiter and everything played over it is squashed underneath.
  // (Takes are now levelled by how loud they sound, with their peaks held down, so they can sit higher than before.)
  const TAKE_LEVEL = 0.7;
  // Track faders (looper and mixer) feel like a mixing desk: 50% is about -12 dB, not -6.
  const fader = g => { const x = Math.max(0, Math.min(1, Number.isFinite(g) ? g : 1)); return x * x; };
  let ctx, mix, level, clickBus, noise, noiseOffset = 0, resumePending, muted = false, masterFader, masterMeter;
  let voices = new Set(), buses = new Map(), offline = false; // offline: rendering an export, see render()
  const listeners = new Set();
  const drumBank = new Map(), synthBank = new Map(), remoteBank = new Map(), loopBank = new Map();

  function prepare() {
    if (ctx) return ctx.state !== 'closed';
    const A = window.AudioContext || window.webkitAudioContext;
    if (!A) return false;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    try { ctx = new A({ latencyHint: 0.0055 }); } catch { try { ctx = new A(); } catch { return false; } }
    // Soft limiter: four full voices fit under the ceiling without clipping.
    mix = ctx.createGain(); mix.gain.value = 0.25;
    const ceiling = ctx.createWaveShaper();
    ceiling.curve = Float32Array.from({ length: 4097 }, (_, i) => 0.86 * Math.tanh(4 * (i / 2048 - 1) / 0.86));
    level = ctx.createGain(); level.gain.value = muted ? 0 : 0.8;
    masterFader = ctx.createGain(); masterFader.gain.value = fader(master.vol);
    masterMeter = ctx.createAnalyser(); masterMeter.fftSize = 512;
    mix.connect(masterFader); masterFader.connect(ceiling); ceiling.connect(level); level.connect(ctx.destination); ceiling.connect(masterMeter);
    loadGate(ctx);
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
  function newVoice(note, velocity, bank, at, out) {
    if (!offline && voices.size >= maxVoices) {
      // Steal the oldest one-shot or released voice first, a held chord last. Fade it, never cut it.
      const now = ctx.currentTime; let victim = null, held = null, n = 0;
      for (const c of voices) { if (c.keep || c.born > now) continue; n++; if (c.bank.get(c.note) !== c) victim ||= c; else held ||= c; }
      if (n >= maxVoices && (victim ||= held)) { release(victim, 0.02); voices.delete(victim); }
    }
    const gate = ctx.createGain();
    gate.gain.value = 0.1 + 0.9 * (velocity / 127) ** 1.3;
    gate.connect(out || mix);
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
  // A filter recalculated for every single sample while it glides costs about eight times as much as one updated every
  // 128 samples (3 ms), and nobody can hear the difference: with many tracks it's what makes or breaks smooth sound.
  function biquad() {
    const n = ctx.createBiquadFilter();
    for (const p of [n.frequency, n.detune, n.Q, n.gain]) { try { p.automationRate = 'k-rate'; } catch {} }
    return n;
  }
  function filter(v, type, hz, q, endHz, decay) {
    const n = biquad(), upper = ctx.sampleRate * 0.47;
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
    const band = (type, hz) => { const n = own(biquad()); n.type = type; n.frequency.value = hz; n.Q.value = -4.5; return n; };
    const temple = preset === 'temple', glass = preset === 'glass' || temple; // temple: the glass room, longer and fuller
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
      const stereo = own(ctx.createChannelMerger(2)), decay = temple ? 3.4 : glass ? 1.74 : 1.48;
      [0.0311, 0.0377, 0.0419, 0.0463].forEach((t, i) => {
        const tap = delay(t), damp = band('lowpass', glass ? 6500 : 4500);
        diffuse.connect(tap).connect(damp);
        damp.connect(gain(Math.pow(0.001, t / decay) * (i < 2 ? 1 : -1))).connect(tap);
        damp.connect(stereo, 0, i % 2);
      });
      stereo.connect(gain(temple ? 0.2 : glass ? 0.145 : 0.16)).connect(wet);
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


  /* ---- Electronic kits. Shared pieces: a pitched body (t), filtered noise (n), metal from detuned squares (metal). ---- */
  function electronic(v, style, pad) {
    const t = (hz, peak, decay, o) => oscillator(v, { hz, peak, decay, attack: 0.001, ...o });
    const n = (hz, peak, decay, o) => hiss(v, { type: 'bandpass', hz, q: 0.9, peak, decay, ...o });
    const hp = (hz, peak, decay, o) => hiss(v, { type: 'highpass', hz, peak, decay, ...o });
    const metal = (peak, decay, cut) => { for (const hz of [205, 304, 369, 522, 540, 800]) t(hz * 1.4, peak / 6, decay, { type: 'square', filter: filter(v, 'highpass', cut, 0.7) }); };
    const clap = (peak, tail) => { for (const d of [0, 0.011, 0.023]) n(1150, peak, 0.022, { delay: d, q: 1.6 }); n(1250, peak * 0.8, tail, { delay: 0.033, q: 1.3 }); };
    const kick = (from, to, sweep, decay, peak, click) => { t(from, peak, decay, { endHz: to, sweep }); if (click) n(3200, click, 0.012); };
    if (style === 'house') switch (pad) { // a 909-style house kit
      case 0: kick(155, 47, 0.06, 0.42, 1.0, 0.45); t(56, 0.55, 0.38, { endHz: 46, sweep: 0.2, attack: 0.004 }); break;
      case 1: t(1720, 0.5, 0.028, { type: 'triangle' }); n(2400, 0.5, 0.018); break;
      case 2: clap(1.0, 0.19); break;
      case 3: t(188, 0.6, 0.11, { endHz: 162, sweep: 0.04, type: 'triangle' }); hp(1900, 0.85, 0.2); break;
      case 4: metal(0.7, 0.045, 7000); hp(8200, 0.55, 0.04); break;
      case 5: metal(0.6, 0.36, 6500); hp(7600, 0.5, 0.34); break;
      case 6: t(108, 0.8, 0.34, { endHz: 82, sweep: 0.1 }); break;
      case 7: n(6200, 0.8, 0.075, { attack: 0.012, q: 1.4 }); break;
      case 8: t(158, 0.78, 0.29, { endHz: 120, sweep: 0.09 }); break;
      case 9: metal(0.45, 0.9, 4800); hp(6800, 0.3, 0.7); break;
      case 10: metal(0.5, 1.3, 3800); hp(4200, 0.6, 1.2); break;
      case 11: t(560, 0.45, 0.16, { type: 'square', filter: filter(v, 'bandpass', 700, 2) }); t(845, 0.35, 0.12, { type: 'square', filter: filter(v, 'bandpass', 900, 2) }); break;
      case 12: kick(130, 40, 0.09, 0.9, 1.0, 0.3); break;
      case 13: t(345, 0.75, 0.16, { endHz: 300, sweep: 0.03 }); n(2600, 0.25, 0.02); break;
      case 14: for (const d of [0, 0.03]) n(6800, 0.6, 0.09, { delay: d, q: 2 }); metal(0.25, 0.12, 6000); break;
      default: n(2300, 0.9, 0.035, { q: 1.8 }); t(1500, 0.18, 0.03); // finger snap
    }
    else if (style === 'breaks') switch (pad) { // drum & bass breakbeat kit: tight, bright, fast
      case 0: kick(190, 56, 0.035, 0.22, 1.0, 0.6); break;
      case 1: t(235, 0.22, 0.06, { endHz: 205, sweep: 0.02, type: 'triangle' }); n(4200, 0.35, 0.07, { q: 0.7 }); break; // ghost snare
      case 2: t(235, 0.75, 0.1, { endHz: 200, sweep: 0.03, type: 'triangle' }); n(4200, 1.0, 0.16, { q: 0.7 }); hp(6500, 0.5, 0.12); break;
      case 3: t(1900, 0.5, 0.025, { type: 'triangle' }); n(3100, 0.55, 0.016); break;
      case 4: metal(0.55, 0.03, 8000); hp(9000, 0.5, 0.028); break;
      case 5: metal(0.5, 0.24, 7000); hp(8200, 0.45, 0.22); break;
      case 6: metal(0.4, 0.75, 5000); hp(7000, 0.28, 0.55); break;
      case 7: n(7000, 0.7, 0.05, { attack: 0.008, q: 1.5 }); break;
      case 8: t(120, 0.75, 0.22, { endHz: 92, sweep: 0.06 }); break;
      case 9: t(170, 0.72, 0.2, { endHz: 132, sweep: 0.06 }); break;
      case 10: t(235, 0.7, 0.18, { endHz: 185, sweep: 0.05 }); break;
      case 11: metal(0.5, 1.4, 3600); hp(4000, 0.65, 1.3); break;
      case 12: kick(120, 38, 0.12, 0.7, 1.0, 0.25); break; // sub kick
      case 13: clap(0.95, 0.15); break;
      case 14: for (const d of [0, 0.028]) n(7200, 0.55, 0.08, { delay: d, q: 2 }); break;
      default: hp(2500, 0.7, 0.55, { attack: 0.45 }); // a short noise rise into the drop
    }
    else switch (pad) { // an 808 kit
      case 0: kick(108, 46, 0.11, 1.15, 1.0, 0.2); break;
      case 1: t(1680, 0.55, 0.022, { type: 'triangle' }); t(470, 0.3, 0.02, { type: 'triangle' }); break;
      case 2: clap(1.0, 0.22); break;
      case 3: t(238, 0.55, 0.13, { endHz: 180, sweep: 0.04 }); t(476, 0.25, 0.08); hp(2600, 0.75, 0.17); break;
      case 4: metal(0.65, 0.05, 7500); break;
      case 5: metal(0.6, 0.45, 7000); break;
      case 6: t(92, 0.85, 0.42, { endHz: 72, sweep: 0.12 }); break;
      case 7: t(540, 0.45, 0.22, { type: 'square', filter: filter(v, 'bandpass', 720, 2.2) }); t(800, 0.38, 0.18, { type: 'square', filter: filter(v, 'bandpass', 900, 2.2) }); break;
      case 8: t(138, 0.82, 0.36, { endHz: 108, sweep: 0.1 }); break;
      case 9: t(196, 0.78, 0.3, { endHz: 158, sweep: 0.09 }); break;
      case 10: t(370, 0.75, 0.2, { endHz: 320, sweep: 0.04 }); break;
      case 11: t(2500, 0.6, 0.05, { type: 'triangle' }); break;
      case 12: kick(96, 41, 0.18, 2.2, 1.0, 0.12); break; // the long 808, for basslines made of kicks
      case 13: n(6400, 0.65, 0.04, { attack: 0.004, q: 2 }); break;
      case 14: metal(0.55, 1.6, 4200); hp(5200, 0.45, 1.4); break;
      default: n(5400, 0.6, 0.12, { attack: 0.03, q: 1.2 });
    }
  }
  /* ---- Meditation Kit: frame drums, bowls, bells and textures, with a long temple room ---- */
  function zen(v, pad) {
    ambience(v, 'temple');
    const tone = (hz, peak, decay, o) => oscillator(v, { hz, peak, decay, attack: 0.002, ...o });
    const hit = (hz, peak, decay, o) => hiss(v, { type: 'bandpass', hz, peak, decay, ...o });
    const bowl = (f, peak, decay) => { // a struck bowl: uneven partials, each doubled a hair apart so it beats
      [[1, 1, 1], [2.71, 0.5, 0.62], [5.15, 0.24, 0.4], [8.27, 0.1, 0.22]].forEach(([m, g, d]) => {
        tone(f * m, peak * g * 0.55, decay * d, { attack: 0.004 }); tone(f * m + 0.7 + m * 0.3, peak * g * 0.45, decay * d * 0.95, { attack: 0.004 });
      });
      hit(f * 3, peak * 0.12, 0.02, { q: 1.2 }); // the mallet
    };
    const swept = (type, hz, endHz, q, peak, attack, decay) => { // noise through a moving filter (a wave, the wind)
      const s = ctx.createBufferSource(); s.buffer = noise; s.loop = true; noiseOffset = (noiseOffset + 0.137) % 0.94;
      attach(v, s, [filter(v, type, hz, q, endHz, attack + decay), envelope(v.born, attack, peak, 0, decay)], v.born, attack + decay, noiseOffset);
    };
    switch (pad) {
      case 0: tone(68, 1.0, 0.9, { endHz: 56, sweep: 0.2 }); tone(136, 0.28, 0.35); hit(420, 0.35, 0.05, { q: 0.7 }); break; // frame drum, low
      case 1: tone(210, 0.6, 0.22, { endHz: 180, sweep: 0.05 }); hit(1900, 0.55, 0.06, { q: 0.8 }); hit(4200, 0.25, 0.03); break; // frame drum, edge
      case 2: swept('lowpass', 380, 1300, 0.6, 1.7, 0.65, 1.5); break; // ocean drum: a wave rolling in
      case 3: for (let i = 0; i < 22; i++) hit(3200 + (i * 997) % 3800, 0.16 * (1 - i / 26), 0.035, { delay: i * 0.055 + ((i * 37) % 11) * 0.004, q: 2.4 }); break; // rain stick
      case 4: hit(6200, 0.32, 0.11, { attack: 0.03, q: 1.1 }); break; // soft shaker
      case 5: tone(2490, 0.32, 3.2); tone(2496, 0.28, 3.0); tone(6740, 0.1, 1.2); hit(5200, 0.18, 0.02, { q: 2 }); break; // tingsha
      case 6: bowl(196, 0.9, 7); break; // singing bowl, low
      case 7: bowl(392, 0.75, 6); break; // singing bowl, high
      case 8: [[82, 0.7, 7], [124, 0.35, 6], [171, 0.3, 5], [233, 0.2, 4], [311, 0.12, 3]].forEach(([hz, g, d]) => tone(hz, g, d, { attack: 0.06 })); hit(160, 0.4, 0.12, { q: 0.6 }); break; // gong
      case 9: tone(880, 0.55, 0.12, { type: 'triangle' }); tone(1320, 0.18, 0.06); break; // temple block
      case 10: [2093, 2637, 3136, 2349, 2794, 3520].forEach((hz, i) => { const d = i * 0.11 + (i % 2) * 0.03; tone(hz, 0.17, 1.8, { delay: d }); tone(hz * 2.76, 0.05, 0.6, { delay: d }); }); break; // chime run
      case 11: for (const [d, g] of [[0, 0.9], [0.19, 0.6]]) tone(58, g, 0.24, { delay: d, endHz: 46, sweep: 0.1 }); break; // heartbeat
      case 12: tone(620, 0.6, 0.16, { endHz: 1500, sweep: 0.05 }); tone(1240, 0.12, 0.08, { delay: 0.04 }); break; // water drop
      case 13: [[1, 0.6, 4.5], [2.4, 0.3, 3], [3.9, 0.16, 2], [5.6, 0.08, 1.2]].forEach(([m, g, d]) => tone(523 * m, g, d, { attack: 0.003 })); break; // temple bell
      case 14: swept('bandpass', 300, 1800, 1.6, 0.5, 0.9, 1.8); break; // wind
      default: tone(65.4, 0.8, 4.5, { attack: 0.35 }); tone(130.8, 0.3, 3.5, { attack: 0.5 }); tone(196.2, 0.12, 2.5, { attack: 0.6 }); // low om
    }
  }
  const KITS = { zen, studio: acoustic, foundry, house: (v, p) => electronic(v, 'house', p), breaks: (v, p) => electronic(v, 'breaks', p), tr808: (v, p) => electronic(v, '808', p) };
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
  /* ---- building blocks for blown, reed and drone instruments ---- */
  // A source that only moves another (an LFO): kept with the voice, stopped and freed with it, never heard itself
  function lfo(v, rate, depth, target, start, fadeIn = 0) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = rate;
    g.gain.setValueAtTime(fadeIn ? 0 : depth, start); if (fadeIn) g.gain.linearRampToValueAtTime(depth, start + fadeIn);
    o.connect(g); g.connect(target);
    v.nodes.push(o, g); v.sources.push(o); v.pending++;
    o.onended = () => { if (--v.pending === 0) dispose(v); };
    o.start(start); o.stop(start + maxHold + 0.012);
  }
  const waves = new Map();
  function waveOf(name, levels) { // a tone colour from harmonic levels, made once per audio context
    const key = name + (offline ? ':off' : '');
    if (!waves.has(key) || waves.get(key).ctx !== ctx) waves.set(key, { ctx, w: ctx.createPeriodicWave(Float32Array.from([0, ...levels.map(() => 0)]), Float32Array.from([0, ...levels])) });
    return waves.get(key).w;
  }
  // a held breath of noise, shaped by a band around the note (flutes, didgeridoo)
  function breath(v, hz, q, peak, attack, tail, start) {
    const s = ctx.createBufferSource(); s.buffer = noise; s.loop = true; noiseOffset = (noiseOffset + 0.137) % 0.94;
    attach(v, s, [filter(v, 'bandpass', Math.min(hz, ctx.sampleRate * 0.45), q), envelope(start, attack, peak, tail, attack + 0.4)], start, undefined, noiseOffset);
  }
  // a blown note: a voiced tone that scoops up into the pitch, with vibrato that grows in, over a breath
  function blown(v, hz, { levels, name, peak, attack, sustain, scoop = 0, vib = 0.005, rate = 5, vibIn = 0.6, air = 0.12, airQ = 1.6, airAt = 2 }) {
    const start = v.born, o = ctx.createOscillator();
    o.setPeriodicWave(waveOf(name, levels));
    o.frequency.setValueAtTime(scoop ? hz * 2 ** (-scoop / 12) : hz, start);
    if (scoop) o.frequency.exponentialRampToValueAtTime(hz, start + 0.14);
    lfo(v, rate, hz * vib, o.frequency, start + 0.25, vibIn);
    attach(v, o, [envelope(start, attack, peak, peak * sustain, attack + 0.35)], start);
    breath(v, hz * airAt, airQ, air, attack * 0.6, air * 0.55, start);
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
      /* ---- binaural beats: a slightly different pitch in each ear; the brain hears the slow beat between them (headphones) ---- */
      case 'binaural-delta': case 'binaural-theta': case 'binaural-alpha': {
        const beat = { 'binaural-delta': 3, 'binaural-theta': 6, 'binaural-alpha': 10 }[preset], start = v.born;
        const merge = ctx.createChannelMerger(2), amp = envelope(start, 0.3, 0.62, 0.52, 1.6); // speaks at once, then settles
        merge.connect(amp); amp.connect(v.gate); v.nodes.push(merge, amp);
        [[hz - beat / 2, 0], [hz + beat / 2, 1]].forEach(([f, ch]) => { // left ear a little lower, right ear a little higher
          const o = ctx.createOscillator(); o.frequency.value = f; o.connect(merge, 0, ch);
          v.nodes.push(o); v.sources.push(o); v.pending++;
          o.onended = () => { if (--v.pending === 0) dispose(v); };
          o.start(start); o.stop(start + maxHold + 0.012);
        });
        v.release = 3; break;
      }
      /* ---- flutes ---- */
      case 'shakuhachi': // Japanese bamboo: airy and haunting, a slow scoop and a late, wide vibrato
        ambience(v, 'temple');
        blown(v, hz, { name: 'shakuhachi', levels: [1, 0.32, 0.18, 0.07, 0.03], peak: 0.4, attack: 0.11, sustain: 0.72, scoop: 1.2, vib: 0.006, rate: 4.4, vibIn: 0.9, air: 0.16, airQ: 1.1, airAt: 2.2 });
        v.release = 0.45; break;
      case 'nativeflute': // Native flute: warm and soft, a gentle scoop and a sweet vibrato
        ambience(v, 'temple');
        blown(v, hz, { name: 'nativeflute', levels: [1, 0.48, 0.16, 0.09, 0.04], peak: 0.4, attack: 0.13, sustain: 0.78, scoop: 0.5, vib: 0.004, rate: 5.4, vibIn: 0.5, air: 0.09, airQ: 2.2, airAt: 2 });
        v.release = 0.4; break;
      case 'bansuri': // Indian bamboo: sweet and bright, a quick glide up and a singing vibrato
        ambience(v, 'temple');
        blown(v, hz, { name: 'bansuri', levels: [1, 0.42, 0.3, 0.15, 0.08, 0.04], peak: 0.38, attack: 0.07, sustain: 0.75, scoop: 1, vib: 0.0065, rate: 5.2, vibIn: 0.45, air: 0.11, airQ: 1.8, airAt: 2.5 });
        v.release = 0.4; break;
      /* ---- reeds and drones ---- */
      case 'harmonium': { // kirtan reed organ: two reeds a hair apart, the bellows swelling in
        ambience(v, 'strings');
        const f = filter(v, 'lowpass', Math.min(4200, hz * 6), 0.8);
        tone(1, 0.4, 0.12, 0.4, { type: 'sawtooth', tail: 0.32, filter: f });
        tone(1.0035, 0.34, 0.14, 0.4, { type: 'sawtooth', tail: 0.28, filter: filter(v, 'lowpass', Math.min(4200, hz * 6), 0.8) });
        tone(0.5, 0.24, 0.16, 0.5, { type: 'square', tail: 0.2, filter: filter(v, 'lowpass', Math.min(1600, hz * 3), 0.7) });
        v.release = 0.3; break;
      }
      case 'tanpura': { // the Indian drone: while held it keeps strumming its pattern (fifth, then the note three times), buzzing and shimmering
        ambience(v, 'temple');
        const step = 0.95, cycles = 8, notes = [1.5 / 2, 1, 1, 0.5]; // Pa, Sa, Sa, low Sa
        for (let c = 0; c < cycles; c++) notes.forEach((m, i) => {
          const d = (c * notes.length + i) * step;
          const bz = biquad(); bz.type = 'bandpass'; bz.Q.value = 3; // the jawari buzz, sweeping down from each strike
          bz.frequency.setValueAtTime(Math.min(5000, hz * m * 8), v.born + d); bz.frequency.exponentialRampToValueAtTime(Math.min(1400, hz * m * 2.5), v.born + d + 1.6);
          tone(m, 1.2, 0.004, 3.2, { type: 'sawtooth', delay: d, filter: bz });
          tone(m, 0.7, 0.004, 3.6, { delay: d });
        });
        v.release = 2.5; break;
      }
      case 'thumbpiano': // kalimba: metal tines, bell-like, with the little click of a thumb
        ambience(v, 'temple');
        tone(1, 0.6, 0.002, 2.2); tone(5.9, 0.12, 0.001, 0.35); tone(2, 0.08, 0.002, 0.8); tone(13.6, 0.04, 0.001, 0.1);
        hiss(v, { type: 'bandpass', hz: 2600, q: 1.5, peak: 0.12, decay: 0.012 });
        v.release = 3; break;
      case 'didgeridoo': { // a deep buzzing drone; the mouth moves its "wah" slowly, and circular breathing keeps it going
        ambience(v, 'strings');
        const start = v.born, o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = hz;
        const low = filter(v, 'lowpass', 2400, 0.7);
        const f1 = biquad(); f1.type = 'bandpass'; f1.frequency.value = Math.min(1800, hz * 7); f1.Q.value = 2.2;
        const f2 = biquad(); f2.type = 'peaking'; f2.frequency.value = 1500; f2.Q.value = 2; f2.gain.value = 7;
        lfo(v, 0.55, hz * 2.6, f1.frequency, start, 0.8); // the slow "wah"
        const body = envelope(start, 0.18, 0.78, 0.6, 0.5), dry = ctx.createGain(); dry.gain.value = 0.55; v.nodes.push(dry);
        o.connect(dry); dry.connect(low); // the drone itself, under the moving vowel
        attach(v, o, [f1, f2, low, body], start);
        lfo(v, 0.18, 0.06, body.gain, start + 0.6); // breathing: a gentle swell
        tone(1, 0.3, 0.15, 0.5, { tail: 0.25 }); // the fundamental, for weight
        breath(v, Math.min(2500, hz * 12), 1.2, 0.035, 0.2, 0.025, start);
        v.release = 0.6; break;
      }
      /* ---- meditation ---- */
      case 'bowl': { // singing bowl: uneven partials, each doubled a hair apart so it beats ("wah-wah"), long ring
        ambience(v, 'temple');
        [[1, 0.5, 6.5], [2.71, 0.24, 4], [5.15, 0.11, 2.4], [8.27, 0.05, 1.2]].forEach(([m, g, d]) => {
          tone(m, g, 0.006, d); tone(m * 1.0018 + 0.6 / hz, g * 0.8, 0.006, d * 0.95);
        });
        hiss(v, { type: 'bandpass', hz: Math.min(9000, hz * 3), q: 1.2, peak: 0.08, decay: 0.02 }); // the mallet
        v.release = 9; break; // a struck bowl keeps singing after you let go
      }
      case 'crystal': // crystal bowl: almost pure, swelling in and ringing for seconds
        ambience(v, 'temple');
        tone(1, 0.42, 0.09, 9); tone(1.0012, 0.3, 0.12, 8.5); tone(2, 0.05, 0.15, 4); tone(3, 0.02, 0.2, 2);
        v.release = 10; break;
      case 'handpan': // handpan: a warm steel note (with its octave and the fifth above), struck softly by hand
        ambience(v, 'temple');
        tone(1, 0.62, 0.003, 2.4); tone(2, 0.26, 0.003, 1.5); tone(3, 0.1, 0.002, 0.8); tone(1.003, 0.16, 0.004, 1.9);
        hiss(v, { type: 'bandpass', hz: Math.min(2000, hz * 2), q: 0.9, peak: 0.14, decay: 0.03 });
        v.release = 4; break;
      case 'drone': { // om drone: a deep, breathing hum with its fifth; it swells in and holds while the key is down
        ambience(v, 'strings');
        const f = filter(v, 'lowpass', Math.min(900, hz * 2.5), 0.9, Math.min(2200, hz * 6), 2.5);
        tone(1, 0.5, 0.25, 1.6, { type: 'sawtooth', tail: 0.37, filter: f });
        tone(1.5, 0.2, 0.45, 1.8, { type: 'triangle', tail: 0.15 });
        tone(0.5, 0.36, 0.3, 1.5, { tail: 0.3 });
        tone(1.004, 0.16, 0.6, 2, { type: 'triangle', tail: 0.11 });
        v.release = 4; break;
      }
      case 'breath': // breath pad: soft and airy, in and out like a breath
        ambience(v, 'temple');
        tone(1, 0.34, 0.22, 1.6, { tail: 0.24 }); tone(1.005, 0.24, 0.35, 1.8, { type: 'triangle', tail: 0.17 }); tone(2, 0.08, 0.45, 2, { tail: 0.06 });
        hiss(v, { type: 'bandpass', hz: Math.min(8000, hz * 4), q: 2.5, peak: 0.1, attack: 0.25, decay: 1.4 });
        v.release = 3.5; break;
      case 'windchimes': // wind chimes: the note sets off a little cluster around it
        ambience(v, 'temple');
        [[1, 0, 0.3], [1.498, 0.09, 0.18], [2, 0.2, 0.2], [1.26, 0.34, 0.12], [2.52, 0.47, 0.08]].forEach(([m, d, g]) => {
          tone(m, g * 1.3, 0.002, 2.6, { delay: d }); tone(m * 2.76, g * 0.32, 0.002, 0.9, { delay: d });
        });
        v.release = 6; break;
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
    (KITS[kit] || acoustic)(v, pad);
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
  // When the page was held up, notes can arrive after their moment. Playing them all at once is a burst of noise, so a
  // late hit is let go; a long note comes in for what's left of it; a recording picks up at the place it should be.
  const LATE = 0.06, lateBy = at => (offline ? 0 : ctx.currentTime - at);
  function drumAt(kit, pad, velocity, at, gain = 1, ch) {
    if (!ctx || (ctx.state !== 'running' && !offline) || !(pad >= 0 && pad < 16)) return;
    if (lateBy(at) > LATE) return;
    if (pad === 4) for (const v of voices) if (v.bank === drumBank && v.note === 5 && v.born < at) release(v, 0.025, at);
    const v = newVoice(pad, velocity, drumBank, at, inputOf(ch)); v.loop = true; v.ch = ch; v.gate.gain.value *= fader(gain);
    (KITS[kit] || acoustic)(v, pad);
  }
  function synthAt(preset, note, velocity, at, dur, gain = 1, ch) {
    if (!ctx || (ctx.state !== 'running' && !offline) || !Number.isInteger(note) || note < 0 || note > 127) return;
    const late = lateBy(at); if (late > LATE) { if (dur - late < 0.4) return; dur -= late; at += late; }
    const v = newVoice(note, velocity, loopBank, at, inputOf(ch)); v.loop = true; v.ch = ch; v.release = 0.065; v.gate.gain.value *= fader(gain);
    synthVoice(preset, note, v); // a sampled voice sets its own release
    const sh = ch != null && strips.get(ch)?.m; // the track's Attack and Release knobs
    if (sh?.atk > 0.01) { const g0 = v.gate.gain.value, t0 = Math.max(at, ctx.currentTime), a = Math.min(sh.atk ** 2 * 2, Math.max(0.02, dur)); v.gate.gain.setValueAtTime(0, t0); v.gate.gain.linearRampToValueAtTime(g0, t0 + a); }
    if (sh?.rel > 0.01) v.release = Math.max(v.release, sh.rel ** 2 * 4);
    release(v, v.release, at + dur);
  }
  // Recorded audio (guitar, mic) on the loop clock. It counts as loop sound for stop and mute.
  // loop = true: one source that wraps around by itself on the audio clock, so bar 1 never has a gap.
  function bufferAt(buffer, at, offset = 0, remote = false, loop = false, gain = 1, ch, ls = 0, le = 0) {
    if (!ctx || (ctx.state !== 'running' && !offline)) return null;
    const late = lateBy(at); if (late > 0.004) { offset += late + 0.004; at += late + 0.004; }
    if (loop) offset = ((offset % buffer.duration) + buffer.duration) % buffer.duration;
    else if (offset >= buffer.duration) return null;
    const v = newVoice(-1, 127, remote ? remoteBank : loopBank, at, inputOf(ch)); v.loop = !remote; v.keep = true; v.scale = TAKE_LEVEL; v.gate.gain.value = fader(gain) * TAKE_LEVEL;
    const src = ctx.createBufferSource(); src.buffer = buffer;
    if (loop) { src.loop = true; src.loopStart = ls; src.loopEnd = le > ls ? Math.min(le, buffer.duration) : buffer.duration; } // ls/le: loop just a section
    attach(v, src, [], at, loop ? 86400 : buffer.duration - offset, offset);
    if (offset > 0.002) { // starting partway in (a split, a trimmed start): eased in over 5 ms, so a cut never clicks
      const g0 = v.gate.gain.value, t0 = Math.max(at, ctx.currentTime); v.gate.gain.setValueAtTime(0, t0); v.gate.gain.linearRampToValueAtTime(g0, t0 + 0.005);
    }
    v.t0 = at; v.off = offset; v.dur = buffer.duration;
    return v;
  }
  const alive = v => Boolean(v) && voices.has(v) && v.stopAt === Infinity;
  function setGain(v, g) { if (alive(v)) v.gate.gain.setTargetAtTime(fader(g) * (v.scale || 1), ctx.currentTime, 0.03); }
  function stopVoice(v) { if (v && voices.has(v)) release(v, 0.03); }
  function endAt(v, t) { if (v && voices.has(v)) release(v, 0.015, t); } // fade out a sound at a set time (a song block's end)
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
  // Silence just some loop notes: those on channels the test picks (upcoming = only notes that haven't started yet)
  function hush(test, upcoming = false) {
    if (!ctx) return;
    const now = ctx.currentTime;
    for (const v of voices) if (v.loop && !v.keep && test(v.ch) && (!upcoming || v.born > now + 0.002)) release(v, 0.012);
  }
  // Everything on these channels ends at a set moment (what was queued after it never sounds): the song's way of
  // changing one track while the others play on.
  function cut(ids, at) { if (ctx) for (const v of voices) if (v.loop && ids.has(v.ch)) release(v, 0.02, at); }
  function panic(which) {
    if (!ctx) return;
    for (const v of voices) {
      const remote = v.bank === remoteBank, loop = Boolean(v.loop);
      const hit = which === 'remote' ? remote : which === 'loop' ? loop : which === 'loop-notes' ? loop && !v.keep : which === 'live' ? !remote && !loop : true;
      if (hit) release(v, 0.012);
    }
  }
  /* ---- Mixer: a channel strip per track, shared reverb and delay, and the master ----
   * strip: input → low shelf → mid bell → high shelf → [compressor] → pan → output, with a meter and
   * reverb and delay sends after the pan. Every change ramps over ~30 ms, so moving a control never clicks.
   */
  let strips = new Map();
  const MIX = { pan: 0, low: 0, mid: 0, high: 0, comp: false, rev: 0, dly: 0, lowcut: 0, gate: 0, deess: 0, warmth: 0, dbl: 0, cut: 0, fx: '', fxa: 0.5, room: 'hall', atk: 0, rel: 0 };
  // Filter knob: 0 = fully open … 1 = only the lowest bass
  const cutHz = v => 20000 * Math.pow(160 / 20000, Math.max(0, Math.min(1, v)));
  // Reverb rooms: seconds, how fast it dies away, how bright
  const ROOMS = { room: [0.7, 3.4, 7500], plate: [1.7, 2.1, 11000], hall: [2.4, 2.6, 6500], church: [5, 2.3, 4600] };
  // Character: drive (amp-like push), crush (old sampler), chorus (shimmer), phaser (slow sweep). a: 0–1, how much.
  function character(kind, a) { // → { in, out, stop, set(a) } wet chain; the dry level is the strip's
    const g = v => { const n = ctx.createGain(); n.gain.value = v; return n; }, nodes = [], keep = n => { nodes.push(n); return n; }, i = keep(g(1)), o = keep(g(1));
    const stop = () => { for (const n of nodes) { try { n.stop?.(); } catch {} try { n.disconnect(); } catch {} } };
    const lfo = hz => { const l = keep(ctx.createOscillator()); l.frequency.value = hz; l.start(); return l; };
    if (kind === 'drive' || kind === 'crush') {
      const w = keep(ctx.createWaveShaper()), lp = keep(biquad()); lp.type = 'lowpass'; i.connect(w); w.connect(lp); lp.connect(o);
      const set = x => { const n = 4097, c = new Float32Array(n);
        if (kind === 'drive') { const k = 2 + x * 38; for (let j = 0; j < n; j++) { const v = j / 2048 - 1; c[j] = Math.tanh(k * v + 0.15 * x) / Math.tanh(k) * (0.62 - 0.22 * x); } lp.frequency.value = 9000 - x * 4500; w.oversample = '4x'; }
        else { const st = Math.pow(2, 5.2 - x * 3.8); for (let j = 0; j < n; j++) { const v = j / 2048 - 1; c[j] = Math.round(v * st) / st; } lp.frequency.value = 12000 * Math.pow(0.22, x); }
        w.curve = c; };
      set(a); return { i, o, stop, set, dry: () => 0, wet: () => 1 };
    }
    if (kind === 'chorus') {
      const m = keep(ctx.createChannelMerger(2)), ds = []; m.connect(o);
      [[0.011, 0.55], [0.017, 0.41]].forEach(([t, hz], s) => { const d = keep(ctx.createDelay(0.05)), dep = keep(g(0.003)); d.delayTime.value = t; lfo(hz).connect(dep); dep.connect(d.delayTime); i.connect(d); d.connect(m, 0, s); ds.push(dep); });
      const set = x => ds.forEach(d => { d.gain.value = 0.001 + 0.0035 * x; }); set(a); return { i, o, stop, set, dry: () => 0.85, wet: x => 0.35 + 0.55 * x };
    }
    const dep = keep(g(900)), fb = keep(g(0.3)); lfo(0.32).connect(dep); let p = i; const aps = []; // phaser: six all-pass filters swept together
    for (let k = 0; k < 6; k++) { const f = keep(biquad()); f.type = 'allpass'; f.frequency.value = 1100; f.Q.value = 0.6; dep.connect(f.detune); p.connect(f); p = f; aps.push(f); }
    const z = keep(ctx.createDelay(0.01)); z.delayTime.value = 0.003; p.connect(o); p.connect(z); z.connect(fb); fb.connect(i);
    const set = x => { dep.gain.value = 600 + 1500 * x; fb.gain.value = 0.1 + 0.45 * x; }; set(a); return { i, o, stop, set, dry: () => 0.7, wet: () => 0.7 };
  }
  /* ---- Noise gate: an AudioWorklet (there's no built-in gate node). Silence under the threshold, quick to open, gentle to close. ---- */
  const GATE_SRC = `class G extends AudioWorkletProcessor {
    static get parameterDescriptors() { return [{ name: 'amount', defaultValue: 0, minValue: 0, maxValue: 1 }]; }
    constructor() { super(); this.env = 0; this.g = 1; }
    process(ins, outs, p) {
      const inp = ins[0], out = outs[0]; if (!inp || !inp.length) return true;
      const am = p.amount[0], thr = am <= 0 ? 0 : Math.pow(10, (-62 + am * 44) / 20);
      const ea = Math.exp(-1 / (0.002 * sampleRate)), er = Math.exp(-1 / (0.1 * sampleRate)), ga = Math.exp(-1 / (0.002 * sampleRate)), gr = Math.exp(-1 / (0.09 * sampleRate));
      for (let i = 0; i < inp[0].length; i++) {
        let x = 0; for (const c of inp) { const v = Math.abs(c[i]); if (v > x) x = v; }
        this.env = x > this.env ? ea * this.env + (1 - ea) * x : er * this.env + (1 - er) * x;
        const want = thr === 0 || this.env >= thr ? 1 : 0;
        this.g = want > this.g ? ga * this.g + (1 - ga) * want : gr * this.g + (1 - gr) * want;
        for (let c = 0; c < out.length; c++) out[c][i] = (inp[c] || inp[0])[i] * this.g;
      }
      return true;
    }
  }
  registerProcessor('cj-gate', G);`;
  const gateReady = new WeakMap(); // context -> true once the gate module is loaded
  async function loadGate(c) {
    if (!c?.audioWorklet || gateReady.get(c)) return;
    try { const url = URL.createObjectURL(new Blob([GATE_SRC], { type: 'text/javascript' })); await c.audioWorklet.addModule(url); gateReady.set(c, true); } catch {}
  }
  // Warmth: a soft saturation curve (0 = clean)
  function warmCurve(a) {
    const k = a * 9, n = 2049, c = new Float32Array(n);
    for (let i = 0; i < n; i++) { const x = i / 1024 - 1; c[i] = k ? Math.tanh((1 + k) * x) / Math.tanh(1 + k) : x; }
    return c;
  }

  const master = { vol: 1, rev: 1, dly: 1 };
  let fx = null;
  function impulse(sec, shape = 2.6) { // a smooth stereo space, made from decaying noise (no file needed)
    const n = Math.round(sec * ctx.sampleRate), b = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c); let seed = 1013 + c * 7919;
      for (let i = 0; i < n; i++) { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; const t = i / n; d[i] = (seed / 2147483648 - 1) * Math.pow(1 - t, shape) * (i < 0.004 * ctx.sampleRate ? i / (0.004 * ctx.sampleRate) : 1); }
    }
    return b;
  }
  function fxBuses() {
    if (fx) return fx;
    const rvOut = ctx.createGain(); rvOut.gain.value = master.rev * 0.9; rvOut.connect(mix);
    const dlIn = ctx.createGain(), dl = ctx.createDelay(2), fb = ctx.createGain(), dlTone = biquad(), dlOut = ctx.createGain();
    dl.delayTime.value = 0.5; fb.gain.value = 0.38; dlTone.type = 'lowpass'; dlTone.frequency.value = 3800; dlOut.gain.value = master.dly * 0.8;
    dlIn.connect(dl); dl.connect(dlTone); dlTone.connect(fb); fb.connect(dl); dlTone.connect(dlOut); dlOut.connect(mix);
    return (fx = { rooms: new Map(), rvOut, dlIn, dl, dlOut });
  }
  function roomIn(kind) { // each kind of space is built the first time a track uses it
    const b = fxBuses(), k = ROOMS[kind] ? kind : 'hall'; if (b.rooms.has(k)) return b.rooms.get(k);
    const [sec, shape, hz] = ROOMS[k], inp = ctx.createGain(), conv = ctx.createConvolver(), tone = biquad(); conv.buffer = impulse(sec, shape); tone.type = 'lowpass'; tone.frequency.value = hz;
    inp.connect(conv); conv.connect(tone); tone.connect(b.rvOut); b.rooms.set(k, inp); return inp;
  }
  function strip(id) {
    if (strips.has(id)) return strips.get(id);
    const b = fxBuses(), g = v => { const n = ctx.createGain(); n.gain.value = v; return n; };
    const eq = (type, hz, q) => { const n = biquad(); n.type = type; n.frequency.value = hz; if (q) n.Q.value = q; return n; };
    const s = { input: g(1), hp: eq('highpass', 20, 0.7), low: eq('lowshelf', 120), mid: eq('peaking', 1000, 0.8), high: eq('highshelf', 7500),
      ds: eq('peaking', 6800, 1.4), lp: eq('lowpass', 20000, 0.8), cIn: g(1), cWet: g(0), char: null, duck: g(1), warm: ctx.createWaveShaper(), gIn: g(1), gOut: g(1), gate: null,
      dry: g(1), wet: g(0), comp: ctx.createDynamicsCompressor(), makeup: g(1.7),
      pan: ctx.createStereoPanner ? ctx.createStereoPanner() : g(1), out: g(1), meter: ctx.createAnalyser(), rev: g(0), dly: g(0), m: { ...MIX }, at: new Map() };
    s.comp.threshold.value = -26; s.comp.ratio.value = 4; s.comp.knee.value = 8; s.comp.attack.value = 0.006; s.comp.release.value = 0.16;
    s.meter.fftSize = 256; s.warm.curve = null; s.warm.oversample = 'none'; // no saturation work until Warmth is turned up
    s.input.connect(s.hp); s.hp.connect(s.lp); s.lp.connect(s.low); s.low.connect(s.mid); s.mid.connect(s.high); s.high.connect(s.ds); s.ds.connect(s.warm); s.warm.connect(s.cIn); s.cIn.connect(s.cDry = g(1)); s.cDry.connect(s.gIn); s.cWet.connect(s.gIn); // the character effect slots in beside cDry
    s.gIn.connect(s.gOut); // the gate slots in here when it's turned on
    s.gOut.connect(s.dry); s.comp.connect(s.makeup); s.makeup.connect(s.wet); // the compressor is fed only while it's on
    s.dblOut = g(0); s.dblOut.connect(s.out); s.dblParts = null; // the doubler is built the first time it's turned up
    s.dry.connect(s.pan); s.wet.connect(s.pan); s.pan.connect(s.duck); s.duck.connect(s.out);
    s.out.connect(mix); s.out.connect(s.meter); s.out.connect(s.rev); s.out.connect(s.dly);
    s.room = null; s.dly.connect(b.dlIn); // a reverb is only worked out once a track sends something to it
    strips.set(id, s);
    return s;
  }
  const inputOf = ch => (ch != null && ctx ? strip(ch).input : undefined);
  // A volume shape over time on a channel (fades, part volume): points [{ t, v }] on the audio clock,
  // straight lines between them. Replaces any shape it had; picks up from where it is now.
  function automate(id, pts) {
    if (!ctx) return; const g = strip(id).input.gain, now = ctx.currentTime;
    g.cancelScheduledValues(0);
    if (!pts || !pts.length) { g.setValueAtTime(1, now); return; }
    const at = t => { if (t <= pts[0].t) return pts[0].v; for (let i = 1; i < pts.length; i++) if (t <= pts[i].t) { const a = pts[i - 1], b = pts[i]; return b.t > a.t ? a.v + (b.v - a.v) * (t - a.t) / (b.t - a.t) : b.v; } return pts[pts.length - 1].v; };
    g.setValueAtTime(at(now), now);
    for (const p of pts) if (p.t > now) g.linearRampToValueAtTime(p.v, p.t);
  }
  // Any knob over time (0–1 points on the audio clock): pan (0 left … 1 right), rev, dly, cut
  const KNOB = { pan: [s => s.pan.pan, v => v * 2 - 1], rev: [s => s.rev.gain, v => v * v], dly: [s => s.dly.gain, v => v * v * 0.8], cut: [s => s.lp.frequency, cutHz] };
  function automateKnob(id, which, pts) {
    if (!ctx || !pts?.length || !KNOB[which]) return; const s = strip(id), [of, map] = KNOB[which], p = of(s), now = ctx.currentTime; if (!p) return; if (which === 'rev') toRoom(s, s.m.room);
    const at = t => { if (t <= pts[0].t) return pts[0].v; for (let i = 1; i < pts.length; i++) if (t <= pts[i].t) { const a = pts[i - 1], b = pts[i]; return b.t > a.t ? a.v + (b.v - a.v) * (t - a.t) / (b.t - a.t) : b.v; } return pts[pts.length - 1].v; };
    s.at.set(p, NaN); p.cancelScheduledValues(0); p.setValueAtTime(map(at(now)), now);
    for (let i = 0; i < pts.length; i++) { if (pts[i].t <= now) continue; // filter sweeps are drawn in small steps, so they sound even to the ear
      const a = i ? pts[i - 1] : pts[0], t0 = Math.max(now, a.t), n = which === 'cut' && Math.abs(pts[i].v - a.v) > 0.02 ? Math.min(24, Math.max(1, Math.ceil((pts[i].t - t0) / 0.05))) : 1;
      for (let k = 1; k <= n; k++) { const t = t0 + (pts[i].t - t0) * k / n; p.linearRampToValueAtTime(map(at(t)), t); } }
  }
  // Ducking: the channel dips the moment another sound hits, and comes back over `back` seconds
  function duck(id, at, depth, hold, back) {
    if (!ctx || !strips.has(id)) return; const g = strips.get(id).duck.gain, t = Math.max(at, ctx.currentTime);
    g.cancelScheduledValues(t); g.setTargetAtTime(1 - Math.max(0, Math.min(1, depth)) * 0.95, t, 0.006); g.setTargetAtTime(1, t + hold, back / 3);
  }
  function unduck(id) { const s = strips.get(id); if (!s) return; s.duck.gain.cancelScheduledValues(0); s.duck.gain.setTargetAtTime(1, ctx.currentTime, 0.02); }
  function toRoom(s, kind) { const k = kind || 'hall'; if (k !== s.room) { if (s.room) s.rev.disconnect(); s.room = k; s.rev.connect(roomIn(k)); } }
  function setStrip(id, m) {
    // only what changed glides to its new value (a knob under an automation line is always set again)
    if (!ctx) return; const s = strip(id), t = ctx.currentTime, to = (p, v) => { const was = s.at.has(p) ? s.at.get(p) : p.value; if (Math.abs(was - v) <= 1e-5 * Math.max(1, Math.abs(v))) return; s.at.set(p, v); p.setTargetAtTime(v, t, 0.03); };
    const x = s.m = { ...MIX, ...s.m, ...m };
    to(s.hp.frequency, x.lowcut > 0 ? x.lowcut : 20);
    to(s.ds.gain, -Math.max(0, Math.min(1, x.deess)) * 12); to(s.lp.frequency, cutHz(x.cut || 0));
    if ((x.fx || '') !== (s.char?.kind || '')) { // another character effect (or none)
      if (s.char) { const old = s.char; s.cIn.disconnect(old.i); setTimeout(() => old.stop(), 60); s.char = null; }
      if (['drive', 'crush', 'chorus', 'phaser'].includes(x.fx)) { s.char = character(x.fx, x.fxa); s.char.kind = x.fx; s.char.a = x.fxa; s.cIn.connect(s.char.i); s.char.o.connect(s.cWet); }
    }
    if (s.char && s.char.a !== x.fxa) { s.char.a = x.fxa; s.char.set(x.fxa); }
    to(s.cDry.gain, s.char ? s.char.dry(x.fxa) : 1); to(s.cWet.gain, s.char ? s.char.wet(x.fxa) : 0);
    if (x.rev > 0 || s.room) toRoom(s, x.room);
    if (s.warmAt !== x.warmth) { s.warmAt = x.warmth; const a = Math.max(0, Math.min(1, x.warmth)); s.warm.curve = a > 0 ? warmCurve(a) : null; s.warm.oversample = a > 0 ? '2x' : 'none'; }
    if (Boolean(x.comp) !== Boolean(s.compOn)) { s.compOn = Boolean(x.comp); if (s.compOn) s.gOut.connect(s.comp); else { try { s.gOut.disconnect(s.comp); } catch {} } }
    if (x.dbl > 0 && !s.dblParts) { // doubler: two slightly late, slowly wavering copies, one each side
      s.dblParts = [];
      for (const [ms, rate, side] of [[17, 0.27, -0.75], [26, 0.21, 0.75]]) {
        const d = ctx.createDelay(0.1), lfo = ctx.createOscillator(), depth = ctx.createGain(), pn = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
        depth.gain.value = 0.0022; d.delayTime.value = ms / 1000; lfo.frequency.value = rate; lfo.connect(depth); depth.connect(d.delayTime); lfo.start();
        if (pn.pan) pn.pan.value = side;
        s.gOut.connect(d); d.connect(pn); pn.connect(s.dblOut); s.dblParts.push(d, lfo, depth, pn);
      }
    }
    if (!(x.dbl > 0) && s.dblParts) { for (const n of s.dblParts) { try { n.stop?.(); } catch {} try { n.disconnect(); } catch {} } s.dblParts = null; } // switched off: stop the work
    to(s.dblOut.gain, Math.max(0, Math.min(1, x.dbl)) * 0.7);
    if (x.gate > 0 && !s.gate && gateReady.get(ctx)) { // switch the gate in
      try { s.gate = new AudioWorkletNode(ctx, 'cj-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] }); s.gIn.disconnect(s.gOut); s.gIn.connect(s.gate); s.gate.connect(s.gOut); } catch { s.gate = null; }
    }
    if (s.gate) s.gate.parameters.get('amount').setValueAtTime(Math.max(0, Math.min(1, x.gate)), t);
    to(s.low.gain, x.low); to(s.mid.gain, x.mid); to(s.high.gain, x.high);
    to(s.dry.gain, x.comp ? 0 : 1); to(s.wet.gain, x.comp ? 1 : 0);
    if (s.pan.pan) to(s.pan.pan, Math.max(-1, Math.min(1, x.pan)));
    to(s.rev.gain, Math.max(0, Math.min(1, x.rev)) ** 2); to(s.dly.gain, Math.max(0, Math.min(1, x.dly)) ** 2 * 0.8);
  }
  const peakOf = (an, buf) => { an.getFloatTimeDomainData(buf); let p = 0; for (const v of buf) { const a = Math.abs(v); if (a > p) p = a; } return p; };
  const scratch = new Float32Array(512);
  const stripLevel = id => (strips.has(id) ? peakOf(strips.get(id).meter, scratch.subarray(0, 256)) : 0);
  const masterLevel = () => (masterMeter ? peakOf(masterMeter, scratch) : 0);
  function dropStrip(id) {
    const s = strips.get(id); if (!s) return; strips.delete(id); const cs = s.char; if (cs) setTimeout(() => cs.stop(), 4000);
    setTimeout(() => { for (const n of Object.values(s)) if (n && n.disconnect) { try { n.disconnect(); } catch {} } }, 4000); // after any tails
  }
  function setMaster(m) {
    Object.assign(master, m);
    if (!ctx) return; const t = ctx.currentTime;
    masterFader?.gain.setTargetAtTime(fader(master.vol), t, 0.03);
    if (fx) { fx.rvOut.gain.setTargetAtTime(master.rev * 0.9, t, 0.03); fx.dlOut.gain.setTargetAtTime(master.dly * 0.8, t, 0.03); }
  }
  // The delay repeats on a dotted eighth of the loop's tempo.
  function setDelayTime(sec) { if (ctx && Number.isFinite(sec) && sec > 0) fxBuses().dl.delayTime.setTargetAtTime(Math.min(1.9, sec), ctx.currentTime, 0.05); }

  /* ---- Export: render faster than real time into an AudioBuffer ----
   * For the length of schedule(), the engine points at an OfflineAudioContext with its own copy of the whole
   * chain (strips, reverb, delay, master, limiter), so loop and song code can schedule exactly as when playing.
   * Voices are never stolen offline: a whole song is scheduled at once.
   */
  // A long song isn't laid out all at once (thousands of waiting notes make the browser crawl): if schedule() gives
  // back a function (from, to), it's asked for a few seconds at a time, just ahead of the rendering.
  // raw: just the tracks' own sound, before the master and its limiter (to turn a track into audio)
  async function render(seconds, schedule, rate = 44100, raw = false) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OAC) throw new Error('This browser can’t export audio.');
    const off = new OAC(2, Math.max(1, Math.ceil(seconds * rate)), rate);
    await loadGate(off); // so a song's gates work in the export too
    const now = () => ({ ctx, mix, level, clickBus, masterFader, masterMeter, fx, strips, buses, voices, stringWaves, noise });
    const use = x => { ({ ctx, mix, level, clickBus, masterFader, masterMeter, fx, strips, buses, voices, stringWaves, noise } = x); };
    const live = now(), STEP = 1, LEAD = 0.3, canStep = typeof off.suspend === 'function' && typeof off.resume === 'function'; let failed = null;
    try {
      ctx = off; offline = true; fx = null; strips = new Map(); buses = new Map(); voices = new Set(); stringWaves = null;
      if (!noise) { noise = off.createBuffer(1, rate, rate); const d = noise.getChannelData(0); let seed = 7561; for (let i = 0; i < d.length; i++) { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; d[i] = seed / 2147483648 - 1; } }
      mix = off.createGain(); mix.gain.value = 0.25;
      const ceiling = off.createWaveShaper();
      ceiling.curve = Float32Array.from({ length: 4097 }, (_, i) => 0.86 * Math.tanh(4 * (i / 2048 - 1) / 0.86));
      level = off.createGain(); level.gain.value = 0.8;
      masterFader = off.createGain(); masterFader.gain.value = fader(master.vol);
      masterMeter = off.createAnalyser();
      if (raw) { mix.gain.value = 1; mix.connect(off.destination); } else mix.connect(masterFader); masterFader.connect(ceiling); ceiling.connect(level); level.connect(off.destination);
      clickBus = off.createGain(); clickBus.gain.value = 0;
      fxBuses(); // its own reverb and delay
      const step = schedule();
      if (typeof step === 'function') {
        step(0, canStep ? STEP + LEAD : Infinity); const mine = now();
        if (canStep) for (let t = STEP; t < seconds - 0.01; t += STEP) off.suspend(t).then(() => {
          const back = now(); use(mine); offline = true;
          try { step(t + LEAD, t + STEP + LEAD); } catch (e) { failed = e; } finally { Object.assign(mine, now()); use(back); offline = false; off.resume(); }
        }, e => { failed = e; });
      }
    } finally { use(live); offline = false; }
    const done = await new Promise((res, rej) => {
      const p = off.startRendering(); off.oncomplete = e => res(e.renderedBuffer);
      if (p && p.then) p.then(res, rej);
    });
    if (failed) throw failed; return done;
  }
  const setPack = (id, pack) => { if (pack) packs.set(id, pack); else packs.delete(id); };
  const spectrum = buf => { if (!masterMeter) return 0; masterMeter.getByteFrequencyData(buf); return ctx.sampleRate; }; // the master's frequencies, for the Mixer's picture
  return { render, spectrum, takeLevel: TAKE_LEVEL, automateKnob, duck, unduck, setStrip, stripLevel, dropStrip, setMaster, masterLevel, setDelayTime, mixDefaults: () => ({ ...MIX }),
    setPack, hasPack: id => packs.has(id), onMissingPack: f => { onMissing = f; }, prepare, unlock, state, drumOn, synthOn, synthOff, drumAt, synthAt, bufferAt, stopVoice, endAt, alive, setGain, panic, hush, cut, automate, setMuted, clickOut: () => clickBus, out: () => level, ctx: () => ctx, onState: f => listeners.add(f) };
})();
