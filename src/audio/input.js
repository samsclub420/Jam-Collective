import { Engine } from './engine.js';
import { store } from '../lib/dom.js';
import { makeAmp, AMP_PRESETS } from './amp.js';

/* ================= Audio input: a guitar, mic or interface plugged into this device ================= */
export const Input = (() => {
  // Runs on the audio thread and hands back blocks stamped with the audio clock time they arrived.
  const WORKLET = `registerProcessor('jam-capture', class extends AudioWorkletProcessor {
    constructor() { super(); this.on = false; this.buf = new Float32Array(4096); this.n = 0; this.t0 = 0;
      this.port.onmessage = e => { this.on = e.data; if (!this.on) this.flush(); }; }
    flush() { if (this.n) { this.port.postMessage({ t: this.t0, d: this.buf.slice(0, this.n) }); this.n = 0; } }
    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      if (this.on && ch) {
        if (!this.n) this.t0 = currentTime;
        this.buf.set(ch, this.n); this.n += ch.length;
        if (this.n + 128 > this.buf.length) this.flush();
      }
      return true;
    }
  });`;
  let stream, track, src, node, sink, monitor, analyser, loaded, chunks = [], on = false, monitorOn = false;
  // Which input of an interface to record: '1', '2' or 'mix' (both, averaged). Phone and laptop mics have just one.
  let channel = ['1', '2', 'mix'].includes(store.get('inputChannel', '1')) ? store.get('inputChannel', '1') : '1', splitter, pick;
  // The browser's echo cancelling. It keeps adapting and dulls sustained notes after a second or two, so it's opt-in.
  let aec = store.get('inputAec2', false) === true;
  // Raw phone and laptop mics are quiet without call processing. Boost before everything else.
  let boostDb = [0, 6, 12, 18, 24].includes(+store.get('inputBoost', 12)) ? +store.get('inputBoost', 12) : 12, boost;
  const scratch = new Float32Array(512);
  /* The amp: what you hear (Hear input) goes through it when it's on, and so do takes, unless you record clean.
   * The level meter and tuner always read the plain input. */
  const ampStored = store.get('amp', null);
  let ampOn = store.get('ampOn', false) === true, ampRec = store.get('ampRec', true) !== false;
  let ampP = { ...AMP_PRESETS.clean, ...(ampStored && typeof ampStored === 'object' ? ampStored : {}) };
  let amp = null, dryG = null, wetG = null, sum = null, tap = null;
  async function connect(deviceId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser can’t use an audio input here.');
    Engine.unlock();
    const ctx = Engine.ctx(); if (!ctx) throw new Error('Audio isn’t available.');
    disconnect();
    // The pads run in a 'playback' audio session (so an iPhone's silent switch can't mute them).
    // That session can't record, so switch before asking for the input. If the browser still
    // refuses, fall back to its automatic session and ask once more.
    const session = type => { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch {} };
    // With no device named, use the one you picked last time: same id, or failing that the same name.
    let want = deviceId || '';
    if (!want) {
      const savedId = store.get('inputDevice', '') || '', savedName = store.get('inputDeviceName', '') || '';
      let list = []; try { list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput'); } catch {}
      const hit = list.find(d => savedId && d.deviceId === savedId) || list.find(d => savedName && d.label === savedName);
      want = hit ? hit.deviceId : savedId;
    }
    let fellBack = false;
    const constraints = { audio: {
      deviceId: want ? { exact: want } : undefined,
      echoCancellation: aec, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } } };
    session('play-and-record');
    const ask = async () => {
      try { return await navigator.mediaDevices.getUserMedia(constraints); }
      catch (e) {
        if (!navigator.audioSession || !/session|category/i.test(String(e && e.message))) throw e;
        session('auto');
        return navigator.mediaDevices.getUserMedia(constraints);
      }
    };
    try {
      try { stream = await ask(); }
      catch (e) { // last time's device is gone: fall back to the default input
        if (!want || deviceId || !['OverconstrainedError', 'NotFoundError', 'NotReadableError'].includes(e && e.name)) throw e;
        constraints.audio.deviceId = undefined; stream = await ask(); fellBack = true;
      }
    } catch (e) { session('playback'); throw e; }
    track = stream.getAudioTracks()[0];
    // Keep your choice even when this time had to fall back to the default input (e.g. the interface was unplugged).
    if (!fellBack) { try { store.set('inputDevice', track.getSettings().deviceId || ''); store.set('inputDeviceName', track.label || ''); } catch {} }
    store.set('inputWanted', true);
    src = ctx.createMediaStreamSource(stream);
    splitter = ctx.createChannelSplitter(2); src.connect(splitter);
    pick = ctx.createGain(); pick.channelCount = 1; pick.channelCountMode = 'explicit'; pick.channelInterpretation = 'speakers';
    route();
    boost = ctx.createGain(); boost.gain.value = Math.pow(10, boostDb / 20); pick.connect(boost);
    analyser = ctx.createAnalyser(); analyser.fftSize = 4096; boost.connect(analyser); // long enough for a low E string
    monitor = ctx.createGain(); monitor.gain.value = monitorOn ? 1 : 0;
    amp = await makeAmp(ctx); amp.set(ampP);
    dryG = ctx.createGain(); wetG = ctx.createGain(); sum = ctx.createGain();
    dryG.gain.value = ampOn ? 0 : 1; wetG.gain.value = ampOn ? 1 : 0;
    boost.connect(dryG); dryG.connect(sum); boost.connect(amp.input); amp.output.connect(wetG); wetG.connect(sum);
    sum.connect(monitor); monitor.connect(Engine.clickOut());
    if (ctx.audioWorklet && window.AudioWorkletNode) {
      if (!loaded) loaded = ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })));
      await loaded;
      node = new AudioWorkletNode(ctx, 'jam-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = e => { if (on) { chunks.push(e.data); for (const f of live) f(e.data); if (keepFor) while (chunks.length > 1 && e.data.t - chunks[0].t > keepFor) chunks.shift(); } };
    } else { // older browsers
      node = ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = e => { if (on) { const ch = { t: ctx.currentTime - 2048 / ctx.sampleRate, d: e.inputBuffer.getChannelData(0).slice(0) }; chunks.push(ch); for (const f of live) f(ch); } };
    }
    wireTake(); // recorded as 32-bit float, so boosting here can't clip the take
    sink = ctx.createGain(); sink.gain.value = 0; node.connect(sink); sink.connect(ctx.destination); // keeps the capture running
    track.onended = () => disconnect();
  }
  function disconnect() {
    on = false; chunks = [];
    if (stream) stream.getTracks().forEach(t => t.stop());
    for (const x of [src, splitter, pick, boost, node, sink, monitor, analyser, dryG, wetG, sum]) { try { x && x.disconnect(); } catch {} }
    amp?.dispose();
    stream = track = src = splitter = pick = boost = node = sink = monitor = analyser = amp = dryG = wetG = sum = tap = null;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  }
  // keep: only hold on to the last this-many seconds (for listening in the background while a song plays)
  let keepFor = 0;
  const live = new Set(); // while capturing: each block of sound as it arrives ({ t: audio clock time, d: samples }), for drawing it live
  function capture(flag, keep = 0) {
    keepFor = flag ? keep : 0;
    if (flag) { chunks = []; wireTake(); } else if (on) setTimeout(wireTake, 0);
    on = flag;
    if (node && node.port) node.port.postMessage(flag);
  }
  // Cut out exactly [t0, t1) on the audio clock. Missing blocks stay silent.
  function take(t0, t1) {
    const ctx = Engine.ctx(), sr = ctx.sampleRate, N = Math.round((t1 - t0) * sr);
    if (N <= 0) return null;
    const out = new Float32Array(N); let got = 0;
    for (const ch of chunks) {
      let i = Math.round((ch.t - t0) * sr);
      for (let j = 0; j < ch.d.length; j++, i++) if (i >= 0 && i < N) { out[i] = ch.d[j]; got++; }
    }
    chunks = [];
    if (got < N * 0.5) return null;
    const f = Math.min(N >> 1, Math.round(sr * 0.004)); // 4 ms fades so the loop seam never clicks
    for (let k = 0; k < f; k++) { out[k] *= k / f; out[N - 1 - k] *= k / f; }
    return out;
  }
  // What we hear lags the clock by the output delay, and the input arrives late by its own delay.
  function latency() {
    const ctx = Engine.ctx();
    const out = ctx ? (ctx.outputLatency || ctx.baseLatency || 0) : 0;
    const inp = track && track.getSettings ? (track.getSettings().latency || 0) : 0;
    return out + inp;
  }
  function level() {
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(scratch);
    let peak = 0; for (const x of scratch) peak = Math.max(peak, Math.abs(x));
    return peak;
  }
  function setMonitor(b) {
    monitorOn = b;
    const ctx = Engine.ctx();
    if (monitor && ctx) monitor.gain.setTargetAtTime(b ? 1 : 0, ctx.currentTime, 0.015);
  }
  // Takes record what you hear (the amp) when the amp is on and "record the amp" is chosen; otherwise the plain input.
  function wireTake() {
    if (!node || !boost) return;
    const want = ampOn && ampRec ? sum : boost;
    if (tap === want) return;
    if (tap) { try { tap.disconnect(node); } catch {} }
    want.connect(node); tap = want;
  }
  function setAmp(b) {
    ampOn = b; store.set('ampOn', b);
    const ctx = Engine.ctx();
    if (dryG && ctx) { dryG.gain.setTargetAtTime(b ? 0 : 1, ctx.currentTime, 0.015); wetG.gain.setTargetAtTime(b ? 1 : 0, ctx.currentTime, 0.015); }
    if (!on) wireTake(); // never switch in the middle of a take
  }
  function setAmpRec(b) { ampRec = b; store.set('ampRec', b); if (!on) wireTake(); }
  function setAmpParams(next) { ampP = { ...ampP, ...next }; store.set('amp', ampP); amp?.set(ampP); }
  async function devices() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput'); } catch { return []; }
  }
  function setAec(b) { aec = b; store.set('inputAec2', b); }
  const channels = () => { try { return track?.getSettings().channelCount || src?.channelCount || 1; } catch { return 1; } };
  // Send the chosen input on to the rest of the chain. A one-channel input always uses its only channel.
  function route() {
    if (!src || !pick) return;
    try { src.disconnect(pick); } catch {} try { splitter.disconnect(); } catch {}
    const c = channels() < 2 ? '1' : channel;
    if (c === 'mix') src.connect(pick); else splitter.connect(pick, c === '2' ? 1 : 0);
  }
  function setChannel(c) { if (!['1', '2', 'mix'].includes(c)) return; channel = c; store.set('inputChannel', c); route(); }
  // The latest input as a waveform, for the tuner.
  const wave = buf => { if (!analyser) return false; analyser.getFloatTimeDomainData(buf); return true; };
  function setBoost(db) {
    boostDb = db; store.set('inputBoost', db);
    const ctx = Engine.ctx();
    if (boost && ctx) boost.gain.setTargetAtTime(Math.pow(10, db / 20), ctx.currentTime, 0.02);
  }
  // Microphone permission for this site: 'granted', 'prompt', 'denied', or 'unknown' where the browser won't say.
  let permStatus = null; const permListeners = [];
  async function permission() {
    try {
      if (!permStatus) {
        permStatus = await navigator.permissions.query({ name: 'microphone' });
        permStatus.onchange = () => permListeners.forEach(f => f(permStatus.state));
      }
      return permStatus.state;
    } catch { return 'unknown'; }
  }
  return { connect, disconnect, capture, take, latency, level, setMonitor, devices, setAec, aec: () => aec, setBoost, boost: () => boostDb,
    setChannel, channel: () => channel, channels, wave,
    permission, onPermission: f => permListeners.push(f),
    onLive: f => { live.add(f); return () => live.delete(f); },
    amp: () => ampOn, setAmp, ampRec: () => ampRec, setAmpRec, ampParams: () => ({ ...ampP }), setAmpParams, ampGate: () => Boolean(amp?.hasGate),
    connected: () => Boolean(stream), monitoring: () => monitorOn, label: () => (track && track.label) || '',
    deviceId: () => track && track.getSettings ? track.getSettings().deviceId : '' };
})();
