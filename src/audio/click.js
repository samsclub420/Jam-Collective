import { Engine } from './engine.js';

/* ================= Metronome: lookahead scheduler on the audio clock ================= */
export const Click = (() => {
  const limit = bpm => Math.max(40, Math.min(240, Math.round(bpm)));
  const LOOK = 0.1, TICK = 25;
  let run = null, tempo = 90, onMode = () => {}, onBeat = () => {};

  function click(r, index, time) {
    const ctx = Engine.ctx();
    const o = ctx.createOscillator(), g = ctx.createGain(), accent = index % 4 === 0;
    o.frequency.value = accent ? 1510 : 1030;
    g.gain.setValueAtTime(0.0001, time);
    g.gain.linearRampToValueAtTime(accent ? 0.30 : 0.22, time + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, time + 0.033);
    o.connect(g).connect(Engine.clickOut());
    const n = { time, o, g }; r.notes.add(n); r.beats.push({ beat: index % 4 + 1, time });
    o.onended = () => { r.notes.delete(n); o.disconnect(); g.disconnect(); };
    o.start(time); o.stop(time + 0.035);
  }
  function fill(r) {
    const now = Engine.ctx().currentTime, count = r.mode === 'count';
    if (!count) r.next = Math.max(r.next, Math.ceil((now - r.origin) / r.period));
    for (;;) {
      const t = r.origin + r.next * r.period;
      if (count ? r.next >= 4 : t > now + LOOK) break;
      if (t >= now - 0.005) click(r, r.next, t);
      r.next++;
    }
  }
  function silence() {
    if (!run) return;
    clearTimeout(run.timer);
    const ctx = Engine.ctx(), now = ctx.currentTime;
    for (const n of run.notes) {
      // Ramp out instead of cutting a click mid-tone.
      try { n.g.gain.cancelScheduledValues(now); n.g.gain.setTargetAtTime(0, now, 0.003); n.o.stop(now + 0.02); } catch {}
    }
    run = null;
  }
  function stop() { if (!run) return; silence(); onMode('off'); }
  function tick(r) {
    if (run !== r) return;
    const ctx = Engine.ctx(), now = ctx.currentTime;
    if (ctx.state !== 'running' || document.hidden) { stop(); return; }
    let b; while (r.beats.length && r.beats[0].time <= now) b = r.beats.shift();
    if (b && now - b.time < 0.15) onBeat(b.beat);
    if (r.mode === 'count' && now >= r.origin + 4 * r.period) { stop(); return; } // the next downbeat belongs to the players
    fill(r);
    r.timer = setTimeout(() => tick(r), TICK);
  }
  // startAt: a shared wall-clock time (ms) from a partner, so both phones click together.
  function start(mode, bpm = tempo, startAt) {
    if (mode !== 'count' && mode !== 'continuous') { stop(); return; }
    silence();
    if (Number.isFinite(bpm)) tempo = limit(bpm);
    Engine.unlock();
    const ctx = Engine.ctx(); if (!ctx) return;
    const r = { mode, period: 60 / tempo, next: 0, notes: new Set(), beats: [] };
    r.origin = Number.isFinite(startAt) ? ctx.currentTime + (startAt - Date.now()) / 1000 : ctx.currentTime + 0.05;
    r.next = Math.max(0, Math.ceil((ctx.currentTime - r.origin) / r.period));
    if (mode === 'count' && r.next >= 4) return;
    run = r; onMode(mode);
    fill(r); tick(r);
  }
  function setTempo(bpm) {
    if (!Number.isFinite(bpm) || limit(bpm) === tempo) return;
    tempo = limit(bpm);
    if (!run) return;
    const r = run, now = Engine.ctx().currentTime, pos = (now - r.origin) / r.period;
    for (const n of r.notes) if (n.time > now) { try { n.o.stop(); } catch {} r.notes.delete(n); }
    r.beats = r.beats.filter(b => b.time <= now);
    r.next = Math.max(0, Math.floor(pos) + 1);
    if (r.mode === 'count') r.next = Math.min(r.next, 4);
    r.period = 60 / tempo;
    if (pos >= 0) r.origin = now - pos * r.period;
    fill(r);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  return { start, stop, setTempo, mode: () => run ? run.mode : 'off', bind(m, b) { onMode = m; onBeat = b; } };
})();
