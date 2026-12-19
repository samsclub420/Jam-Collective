import { $, store } from '../lib/dom.js';
import { askYes } from '../lib/ask.js';
import { AudioStore } from '../audio/audio-store.js';
import { Click } from '../audio/click.js';
import { Engine } from '../audio/engine.js';
import { levelTake } from '../audio/level.js';
import { notesAsync } from '../audio/heavy.js';
import { stretch, stretchAsync } from '../audio/stretch.js';
import { Input } from '../audio/input.js';
import { toNotes, keyOf } from '../audio/pitch.js';
import { app } from './app.js';

export function initLooper() {
  /* ---- looper: records pad hits (not audio), so loops follow the tempo and stay tiny ---- */
  app.looper = (() => {
    const dialog = $('loop-dialog'), btn = $('loop'), recBtn = $('loop-rec'), playBtn = $('loop-play');
    const mainRec = $('loop-main-rec'), mainPlay = $('loop-main-play');
    const okEvent = e => e && Number.isFinite(e.b) && e.b >= 0 && ['drums', 'synth'].includes(e.r) && Number.isInteger(e.n);
    const stored = store.get('loop', {}) || {};
    let bars = [1, 2, 4, 8].includes(stored.bars) ? stored.bars : 2;
    /* Lengths: each track has its own length in bars (l.bars) and repeats to fill the loop. The loop is as long as its
     * longest track, or the length picked for the next recording (recBars) if that's longer. */
    const okBars = n => [1, 2, 4, 8].includes(n);
    let recBars = okBars(stored.recBars) ? stored.recBars : bars;
    const lenOf = l => (okBars(l.bars) ? l.bars : bars) * 4; // a track's length in beats
    const takeLen = () => recBars * 4;                        // the take being recorded
    let quant = [0, 2, 4].includes(stored.quant) ? stored.quant : 4; // hits snap to 1/(4*quant) notes; 0 = off
    let clickOn = stored.click !== false;
    // A layer is one take: { id, name, muted, events }. Each event keeps its own sound, so layers can mix kits and synths.
    const soundName = id => [...app.catalogs.drums, ...app.catalogs.synth].find(s => s.id === id)?.name || id;
    const nameFor = events => [...new Set(events.map(e => soundName(e.k)))].join(' + ');
    let nextId = 1;
    // Mixer settings per track: pan -1..1, EQ low/mid/high in dB (-12..12), compressor on/off, reverb and delay sends 0..1.
    const cleanMix = m => {
      const d = Engine.mixDefaults(), n = (v, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : undefined);
      if (!m || typeof m !== 'object') return d;
      return { pan: n(m.pan, -1, 1) ?? d.pan, low: n(m.low, -12, 12) ?? d.low, mid: n(m.mid, -12, 12) ?? d.mid, high: n(m.high, -12, 12) ?? d.high,
        comp: m.comp === true, rev: n(m.rev, 0, 1) ?? d.rev, dly: n(m.dly, 0, 1) ?? d.dly,
        // set in Song, kept (and heard) while a part is in Make
        lowcut: n(m.lowcut, 0, 300) ?? 0, ...Object.fromEntries(['gate', 'deess', 'warmth', 'dbl', 'cut', 'atk', 'rel'].map(k => [k, n(m[k], 0, 1) ?? 0])),
        fx: ['drive', 'crush', 'chorus', 'phaser'].includes(m.fx) ? m.fx : '', fxa: n(m.fxa, 0, 1) ?? 0.5, room: ['room', 'plate', 'hall', 'church'].includes(m.room) ? m.room : 'hall' };
    };
    // sid: the track's id shared with a partner in a room (local ids differ per device)
    const newSid = () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const makeLayer = (events, muted = false, vol = 1, mix) => ({ id: nextId++, sid: newSid(), bars, name: nameFor(events), muted, solo: false, vol, events, mix: cleanMix(mix) });
    const audioLayer = (aid, name, muted, sr, pcm, vol = 1, mix) => ({ id: nextId++, sid: newSid(), bars, kind: 'audio', aid, name, muted, solo: false, vol, sr, pcm, events: [], mix: cleanMix(mix) });
    const chOf = l => 'L' + l.id; // the track's channel strip in the engine
    function strip(l) { if (!l.stripped) { Engine.setStrip(chOf(l), l.mix); l.stripped = Boolean(Engine.ctx()); } }
    const volOf = l => Number.isFinite(l.vol) ? Math.max(0, Math.min(1, l.vol)) : 1;
    // audioBpm: the tempo of the loop's first recording (kept for older saved loops). Each recording now remembers its own
    // tempo (l.bpm) and is time-stretched to whatever the loop's tempo is, so the tempo is never locked.
    let audioBpm = Number.isFinite(stored.audioBpm) && stored.audioBpm > 0 ? stored.audioBpm : null;
    let layers = Array.isArray(stored.layers) ? stored.layers
      .map(l => {
        const x = Array.isArray(l) ? makeLayer(l.filter(okEvent))
          : l && l.kind === 'audio' && typeof l.aid === 'string' ? audioLayer(l.aid, String(l.name || 'Audio'), Boolean(l.muted), +l.sr || 0, null, volOf(l), l.mix)
          : l && Array.isArray(l.events) ? makeLayer(l.events.filter(okEvent), Boolean(l.muted), volOf(l), l.mix) : null;
        if (x && l.solo === true) x.solo = true;
        if (x && typeof l.sid === 'string') x.sid = l.sid;
        if (x) x.bars = okBars(l.bars) ? l.bars : bars;
        if (x && x.kind === 'audio') x.bpm = +l.bpm > 0 ? +l.bpm : audioBpm || 0; // the tempo it was recorded at
        return x;
      })
      .filter(l => l && (l.kind === 'audio' || l.events.length)) : [];
    if (!layers.some(l => l.kind === 'audio')) audioBpm = null;
    function fit() { bars = Math.max(recBars, ...layers.map(l => (okBars(l.bars) ? l.bars : 1))); }
    fit();
    let arec = null, nudge = (+store.get('inputNudge', 0) || 0) / 1000;
    let heldShared = null; // the room's latest loop, held while you record
    // What ● Record (and Enter) records: the keys and pads, or your instrument (🎸 My instrument on). Remembered.
    let recSrc = store.get('makeRecSrc', 'pads') === 'audio' ? 'audio' : 'pads';
    const audioTake = () => Boolean(arec && !arec.sing);
    let takeClick = store.get('takeClick', false) === true;
    let state = 'stopped';           // stopped | count | record (first take) | play
    let overdub = false, firstTake = false, take = null;
    const held = new Map();           // pad -> synth event waiting for its release
    let origin = 0, period = 0.5, cursor = 0, timer = 0, raf = 0;
    const len = () => bars * 4;
    const ctx = () => Engine.ctx();
    // Which saved loop this is a working copy of, and whether it has changed since it was saved or loaded.
    let saved = stored.saved && typeof stored.saved.id === 'string' ? { id: stored.saved.id, name: String(stored.saved.name || '') } : null;
    let dirty = stored.dirty === true;
    /* ---- History: every change to the loop can be undone and redone (in memory, 40 steps) ----
     * A step is a copy of the loop: settings and tracks, notes and mix copied, takes' audio shared by reference. */
    const past = [], future = [];
    let replaying = false;
    const copyLayer = l => ({ ...l, events: l.events.map(e => ({ ...e })), mix: { ...l.mix }, live: null, stripped: false, src: l.src || l });
    const snap = () => ({ bars, recBars, quant, audioBpm, saved, layers: layers.map(copyLayer) }); // saved: which library loop this is (undo past an Open must not save over it)
    let batching = 0;
    function remember() {
      if (replaying || batching) return;
      past.push(snap()); if (past.length > 41) past.shift();
      future.length = 0;
    }
    function goTo(state) {
      replaying = true;
      for (const l of layers) stopAudio(l);
      Engine.panic('loop-notes'); queued.clear(); changed = true;
      bars = state.bars; recBars = state.recBars || state.bars; quant = state.quant; audioBpm = state.audioBpm;
      if ('saved' in state) saved = state.saved;
      layers = state.layers.map(c => {
        const l = copyLayer(c); l.src = c.src; l.buf = null; l.peaks = null;
        if (l.kind === 'audio') {
          l.pcm = c.pcm || c.src?.pcm || null;
          if (l.pcm) { AudioStore.put(l.aid, l.pcm); app.partner?.audioShare(l); }
          else AudioStore.get(l.aid).then(p => { if (p instanceof Float32Array) { l.pcm = p; update(); } });
        }
        return l;
      });
      persist(); update();
      replaying = false;
    }
    function undoStep() { if (past.length < 2 || busy()) return false; future.push(past.pop()); goTo(past[past.length - 1]); return true; }
    function redoStep() { if (!future.length || busy()) return false; const s = future.pop(); past.push(s); goTo(s); return true; }
    const persist = (changed = true) => {
      if (changed) { dirty = true; remember(); }
      store.set('loop', { bars, recBars, quant, click: clickOn, audioBpm, saved, dirty,
        layers: layers.map(l => l.kind === 'audio' ? { kind: 'audio', sid: l.sid, aid: l.aid, bpm: l.bpm || audioBpm || 0, name: l.name, muted: l.muted, solo: l.solo, vol: l.vol, sr: l.sr, mix: l.mix, bars: lenOf(l) / 4 } : { sid: l.sid, muted: l.muted, solo: l.solo, vol: l.vol, events: l.events, mix: l.mix, bars: lenOf(l) / 4 }) });
      app.library?.refresh();
      if (!applyingRemote) app.partner?.loopChanged?.(); // in a room: your partner gets the change
    };
    const loopTempo = () => app.metro.tempo(); // recordings follow it (stretched), so nothing holds it
    let applyingRemote = false, remoteTransport = false, known = new Set(), keepMine = false; // known: the tracks your partner has seen
    let odAt = null; // an overdub waiting for its count-in: when it starts (audio clock)
    let takeFrom = null, takeTo = null; // the take being recorded over the loop: from its bar 1 to the end of its bars, then it stops by itself
    // Shared play: when beat 1 of the playing loop falls, on the wall clock (ms). If the sound stops and starts again
    // (a page that hasn't been tapped yet, a phone waking up) the loop goes back to exactly where it should be.
    let syncAt = null, pendingAt = null;
    function realign() {
      const c = ctx(); if (!c || c.state !== 'running' || state === 'stopped' || syncAt === null || busy()) return;
      const o = c.currentTime + (syncAt - Date.now()) / 1000;
      if (Math.abs(o - origin) < 0.03) return;
      Engine.panic('loop'); layers.forEach(l => { if (l.kind === 'audio') stopAudio(l); });
      origin = o; cursor = Math.floor((c.currentTime - origin) / period);
    }
    Engine.onState(s => {
      if (s !== 'running') return;
      if (pendingAt !== null) { const a = pendingAt; pendingAt = null; app.looper.joinAt(a); } // the partner pressed Play before this page had sound
      else realign();
    });
    // What you hear: not muted, and if anything is soloed, only the soloed tracks.
    // audition: a track the note editor is playing on its own (not saved, not part of undo)
    let audition = null;
    // range: a section the note editor loops on its own ({ a, b } in beats), or null for the whole loop
    let range = null;
    const base = () => (range ? range.a : 0), span = () => (range ? range.b - range.a : len());
    const loopBeat = v => { const S = span(); return base() + (((v % S) + S) % S); }; // beats since the start → place in the loop
    let auditionOnly = true; // true: just that track; false: that track plus the rest of the loop
    const normal = l => !l.muted && (!layers.some(x => x.solo) || l.solo);
    // the track open in the note editor is always heard, whatever its Studio mute/solo buttons say
    const audible = l => (audition != null ? l.id === audition || (!auditionOnly && normal(l)) : normal(l));

    function clickAt(t, accent) {
      if (t < ctx().currentTime - 0.03) return; // its moment has passed
      const c = ctx(), o = c.createOscillator(), g = c.createGain();
      o.frequency.value = accent ? 1510 : 1030;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(accent ? 0.30 : 0.22, t + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.033);
      o.connect(g).connect(Engine.clickOut());
      o.onended = () => { o.disconnect(); g.disconnect(); };
      o.start(t); o.stop(t + 0.035);
    }
    const shown = new Map(); // channel → the pads and keys waiting to light up (and to be sent to a partner)
    function fire(e, at, g = 1, ch) {
      const c = ctx(), t = Math.max(at, c.currentTime), dur = (e.d ?? 0.5) * period;
      if (e.r === 'drums') Engine.drumAt(e.k, e.n, e.v || 105, at, g, ch);
      else Engine.synthAt(e.k, e.n, e.v || 105, at, Math.max(0.05, dur), g, ch);
      if (t - at > 0.2) return; // long past: nothing to light up
      const mine = { t, id: 0 }; if (!shown.has(ch)) shown.set(ch, new Set()); shown.get(ch).add(mine);
      mine.id = setTimeout(() => {
        shown.get(ch)?.delete(mine);
        if (state === 'stopped' || app.partner?.shared?.()) { if (state !== 'stopped' && e.r === app.role) { const i = e.r === 'drums' ? e.n : app.notes.indexOf(e.n); app.flashNote?.(e.n, e.r === 'synth' ? dur : 0.12); if (i >= 0) app.flash(i, 'loop', e.r === 'synth' ? dur : 0); } return; }
        // Your partner hears the loop as it plays here.
        const note = e.r === 'drums' ? 36 + e.n : e.n;
        app.partner?.note('on', e.r, e.k, note, true);
        if (e.r === 'synth') setTimeout(() => app.partner?.note('off', e.r, e.k, note, true), dur * 1000);
        if (e.r !== app.role) return;
        app.flashNote?.(e.n, e.r === 'synth' ? dur : 0.12); // lit for as long as the note sounds
        const i = e.r === 'drums' ? e.n : app.notes.indexOf(e.n);
        if (i >= 0) app.flash(i, 'loop', e.r === 'synth' ? dur : 0);
      }, (t - c.currentTime) * 1000);
    }
    // Schedule one track's notes from now up to where the scheduler has already reached (after an edit or a solo switch)
    function refill(l, at) { // at: from this moment (audio clock); else from now
      const c = ctx(); if (!c || state === 'stopped' || !audible(l)) return;
      const from = Math.max(0, ((at ?? c.currentTime + 0.005) - origin) / period), to = cursor, L = span(), B = base();
      if (to <= from) return;
      const T = lenOf(l);
      for (let cyc = Math.floor(from / L); cyc * L < to; cyc++) for (let o = 0; o < len() - 1e-6; o += T) for (const e of l.events) {
        const eb = e.b + o;
        if (eb < B - 1e-9 || eb >= B + L - 1e-9) continue;
        const abs = cyc * L + (eb - B);
        if (abs >= from && abs < to) fire(e, origin + abs * period, volOf(l), chOf(l));
      }
    }
    /* Changes while it plays: notes are lined up a third of a second ahead, so a busy moment on screen never reaches the
     * sound. When a track changes (added, edited, muted, removed) only that track's queued notes are swapped. */
    const AHEAD = 0.35;
    let queued = new Map(), changed = false; // queued: track id → what it was playing when it was last lined up
    const lineOf = l => [audible(l), volOf(l), lenOf(l), len(), JSON.stringify(l.events)].join('|');
    function lineUp() {
      changed = false; const c = ctx(), T = c.currentTime + 0.03, next = new Map(layers.filter(l => l.kind !== 'audio').map(l => [l.id, lineOf(l)]));
      const drop = id => { const ch = 'L' + id; Engine.cut(new Set([ch]), T); for (const x of shown.get(ch) || []) if (x.t > T) { clearTimeout(x.id); shown.get(ch).delete(x); } };
      for (const id of queued.keys()) if (!next.has(id)) drop(id);
      for (const l of layers) if (l.kind !== 'audio') { const was = queued.get(l.id); if (was === next.get(l.id)) continue; if (was !== undefined) drop(l.id); refill(l, was !== undefined ? T : c.currentTime - 0.05); }
      queued = next;
    }
    document.addEventListener('visibilitychange', () => { if (state !== 'stopped') tick(); }); // hidden: line up further ahead at once, before the browser slows the timer
    // Lookahead scheduler: 25 ms timer, all times on the audio clock.
    function tick() {
      const c = ctx();
      if (!c || c.state !== 'running') return;
      const p = 60 / loopTempo();
      if (Math.abs(p - period) > 1e-6) { // tempo changed: keep our place in the bar
        const pos = (c.currentTime - origin) / period;
        period = p; origin = c.currentTime - pos * period;
        if (syncAt !== null) syncAt = Date.now() + (origin - c.currentTime) * 1000;
        Engine.setDelayTime(period * 0.75); // delay repeats on a dotted eighth
        // recordings: fitted to the new tempo in the background; each keeps playing until its new version is ready,
        // then picks up from the same spot (so nothing stutters while it's worked out)
        for (const l of layers) if (l.kind === 'audio' && l.pcm) refit(l);
      }
      const nowBeat = (c.currentTime - origin) / period;
      if (state === 'count' && nowBeat >= 0) { state = firstTake ? 'record' : 'play'; update(); }
      if (state === 'record' && nowBeat >= len()) { finishFirstTake(); if (state === 'stopped') return; }
      if (arec && !arec.live && c.currentTime >= arec.start) { arec.live = true; update(); }
      if (odAt !== null && c.currentTime >= odAt - 0.02) { takeFrom = odAt; takeTo = odAt + takeLen() * period; odAt = null; overdub = true; take = []; held.clear(); update(); }
      if (overdub && takeTo !== null && c.currentTime >= takeTo - 0.005) { // one pass of its bars: the take is done (no doubling up)
        const at = takeTo; overdub = false; takeFrom = takeTo = null; finalize(at); update();
        $('room-notice').textContent = 'Take done: ' + recBars + (recBars === 1 ? ' bar' : ' bars') + '. Press Record for another.';
      }
      if (arec && c.currentTime >= arec.end + arec.lat + arec.tail + 0.06) { try { finishAudio(); } catch (e) { console.warn('Take:', e); arec = null; $('room-notice').textContent = 'That take didn’t work. Try again.'; update(); } } // never stops the loop's timing
      if (changed) lineUp();
      const end = (c.currentTime + (document.hidden ? 1.6 : AHEAD) - origin) / period;
      if (end <= cursor) return;
      if (cursor >= 0 && (c.currentTime - origin) / period - cursor > 2) cursor = Math.floor((c.currentTime - origin) / period); // the tab slept: skip what was missed
      const L = span(), B = base();
      if (!range) for (let k = Math.ceil(cursor); k < end; k++) {
        const at = origin + k * period;
        const inTake = arec && at >= arec.start - 0.005 && at < arec.end + arec.tail; // no click inside an audio take, so the mic can't record it
        if (inTake && !takeClick) continue;
        // the 4 beats before a take that starts while the loop plays: its count-in
        const counting = (odAt !== null && at >= odAt - 4 * period - 0.01 && at < odAt - 0.01) || (arec && !arec.live && at >= arec.start - 4 * period - 0.01 && at < arec.start - 0.01);
        if (k < 0 || counting || clickOn || (inTake && takeClick)) clickAt(at, ((k % 4) + 4) % 4 === 0); // the count-in always; otherwise only with the click on
      } else if (clickOn) { // a section: click on the loop's own beats inside it
        for (let cyc = Math.floor(Math.max(cursor, 0) / L); cyc * L < end; cyc++) for (let j = Math.ceil(B - 1e-9); j < B + L - 1e-9; j++) {
          const v = cyc * L + (j - B); if (v >= Math.max(cursor, 0) && v < end) clickAt(origin + v * period, j % 4 === 0);
        }
      }
      const pool = [];
      for (const l of layers) strip(l);
      // a track shorter than the loop plays again after itself (o = where this copy starts)
      for (const l of layers) if (audible(l)) { const T = lenOf(l); for (let o = 0; o < len() - 1e-6; o += T) for (const e of l.events) pool.push([e, volOf(l), chOf(l), o]); }
      if (overdub && take) { const T = takeLen(); for (let o = 0; o < len() - 1e-6; o += T) for (const e of take) pool.push([e, 1, undefined, o]); }
      const from = Math.max(cursor, 0);
      for (let cyc = Math.floor(from / L); cyc * L < end; cyc++) {
        for (const [e, g, ch, o = 0] of pool) {
          const eb = e.b + o;
          if (eb < B - 1e-9 || eb >= B + L - 1e-9) continue; // outside the section being looped
          const abs = cyc * L + (eb - B);
          if (abs < from || abs >= end) continue;
          if (e.at !== undefined && abs < e.at + 0.5) continue; // a hit you just played isn't echoed back instantly
          fire(e, origin + abs * period, g, ch);
        }
      }
      for (const l of layers) if (l.kind === 'audio' && l.live && !audible(l)) { stopAudio(l); app.partner?.audioStop(l.aid); }
      for (const l of layers) if (l.kind === 'audio' && audible(l) && l.pcm) {
        if (!Engine.alive(l.live)) l.live = startAudio(l, Math.max(c.currentTime + 0.03, origin));
        if (!range) for (let cyc = Math.ceil(from / L - 1e-9); cyc * L < end; cyc++) if (cyc * L >= from) cuePartner(l, origin + cyc * L * period, 0);
      }
      cursor = end;
    }
    function draw() {
      if (state === 'stopped') { raf = 0; paintBeat(null); return; }
      const c = ctx(), beat = (c.currentTime - origin) / period;
      if (beat < 0) btn.textContent = 'Count ' + Math.min(4, Math.ceil(-beat));
      else {
        const pos = beat % len();
        btn.textContent = (state === 'record' || overdub || (arec && arec.live) ? '● ' : '▶ ') + (Math.floor(pos / 4) + 1) + '.' + (Math.floor(pos % 4) + 1);
      }
      drawView(); paintBeat(beat);
      if (arec && arec.sing) { const lv = Math.min(1, Math.sqrt(Input.level() * 3)); $('sing-level').style.width = Math.round(lv * 100) + '%'; } // it hears you
      raf = requestAnimationFrame(draw);
    }
    // Play's bar strip: one segment per bar of the loop. Stopped: the bars the next recording fills.
    // Playing: the bar you're on. Recording: the take's bars in red, the current one brightest.
    let stripKey = '';
    function paintStrip(cur = -1) {
      const box = $('play-barline'); if (!box) return;
      const recNow = takeFrom !== null || state === 'record' || (state === 'count' && firstTake);
      const a = takeFrom !== null && origin !== undefined ? Math.floor(loopBeat((takeFrom - origin) / period) / 4) % bars : 0;
      const key = bars + '|' + recBars + '|' + cur + '|' + recNow + '|' + a;
      if (key === stripKey) return; stripKey = key;
      if (box.children.length !== bars) box.replaceChildren(...Array.from({ length: bars }, () => document.createElement('i')));
      [...box.children].forEach((seg, k) => {
        const inTake = ((k - a + bars) % bars) < recBars;
        seg.className = (inTake ? (recNow ? 'take rec' : 'take') : '') + (k === cur ? ' on' : '');
      });
      box.title = recNow ? 'Recording ' + recBars + (recBars === 1 ? ' bar' : ' bars') : 'Loop: ' + bars + (bars === 1 ? ' bar' : ' bars') + ' · next recording: ' + recBars;
    }
    // The count-in and the beat you're on, in every view: a big 4-3-2-1, then four dots in the top bar
    let beatKey = '';
    function paintBeat(beat) {
      const dots = $('beat-dots'), ci = $('count-in');
      if (beat === null) { dots.hidden = true; ci.hidden = true; ci.textContent = ''; beatKey = ''; paintStrip(-1); $('partner-rec').hidden = true; return; }
      paintStrip(beat < 0 ? -1 : Math.floor(loopBeat(beat) / 4) % bars);
      let count = beat < 0 ? Math.min(4, Math.ceil(-beat)) : 0;
      if (!count && odAt !== null) { const left = (odAt - ctx().currentTime) / period; if (left > 0 && left <= 4) count = Math.ceil(left); }
      if (!count && arec && !arec.live) { const left = (arec.start - ctx().currentTime) / period; if (left > 0 && left <= 4) count = Math.ceil(left); } // an audio take about to start
      let theirs = false;
      if (!count && remote) { const left = (remote.at - Date.now()) / 1000 / period; if (left > 0 && left <= 4.05) { count = Math.max(1, Math.ceil(left)); theirs = true; } } // your partner's take about to start
      const theyRec = partnerRecording() && Date.now() >= remote.at;
      const rec = state === 'record' || overdub || Boolean(arec) || odAt !== null || (state === 'count' && firstTake);
      const p = beat < 0 ? null : loopBeat(beat), on = count ? 4 - count : Math.floor(p % 4);
      const key = count + '|' + on + '|' + (p === null ? '' : Math.floor(p / 4)) + '|' + rec + '|' + theirs + '|' + theyRec + '|' + (takeFrom !== null ? Math.floor((beat - (takeFrom - origin) / period) / 4) : '');
      if (key === beatKey) return;
      beatKey = key;
      dots.hidden = false; dots.dataset.rec = rec || theyRec || theirs ? '1' : '0'; dots.dataset.count = count ? '1' : '0';
      $('partner-rec').hidden = !(theirs || theyRec);
      if (theirs || theyRec) $('partner-rec').textContent = theirs ? (app.partner?.players?.() > 2 ? 'Another player' : 'Your partner') + ' records in ' + count + '…' : '● ' + (app.partner?.players?.() > 2 ? 'Another player' : 'Your partner') + ' is recording';
      const tb = !count && takeFrom !== null && p !== null ? beat - (takeFrom - origin) / period : null; // into the take, in beats
      $('beat-bar').textContent = count ? 'Count' : tb !== null && tb >= 0 ? (Math.floor(tb / 4) + 1) + '/' + recBars : (Math.floor(p / 4) + 1) + '/' + bars;
      dots.querySelectorAll('i').forEach((d, k) => d.classList.toggle('on', k === on));
      ci.hidden = !count; ci.dataset.rec = rec || theirs ? '1' : '0'; ci.dataset.partner = theirs ? '1' : '0';
      if (count && ci.textContent !== String(count)) { ci.textContent = count; ci.classList.remove('beat'); void ci.offsetWidth; ci.classList.add('beat'); }
      if (!count) ci.textContent = '';
    }
    function run(countIn, from = 0) { // from: the beat to start at (the note editor's cursor), 0 = bar 1
      if (app.song?.playing()) app.song.stop(); // one thing plays at a time
      Engine.unlock();
      const c = ctx(); if (!c) return false;
      Click.stop(); // the looper keeps its own click, locked to the loop
      halt();
      period = 60 / loopTempo(); Engine.setDelayTime(period * 0.75);
      origin = c.currentTime + 0.08 + (countIn ? 4 * period : 0) - (countIn ? 0 : from * period);
      cursor = countIn ? -4 : from;
      syncAt = Date.now() + (origin - c.currentTime) * 1000;
      if (!remoteTransport) app.partner?.loopGo?.(syncAt); // in a room: both loops start on the same beat
      queued = new Map(layers.filter(l => l.kind !== 'audio').map(l => [l.id, lineOf(l)])); changed = false;
      timer = setInterval(tick, 25); tick();
      if (!raf) raf = requestAnimationFrame(draw);
      return true;
    }
    function halt() { clearInterval(timer); timer = 0; Engine.panic('loop'); layers.forEach(l => { l.live = null; }); }
    function finalize(now) {
      for (const [, h] of held) h.e.d = Math.min(takeLen(), Math.max(0.1, (now - h.t) / period));
      held.clear();
      if (take && take.length) {
        for (const e of take) { delete e.at; if (e.r === 'synth' && e.d === undefined) e.d = 0.5; }
        const l = makeLayer(take); l.bars = recBars; // it keeps the length it was recorded at
        layers.push(l); fit();
      }
      if (ptake && ptakeFor === take && ptake.length) { // what your partner played during your take: its own track
        for (const e of ptake) { delete e.at; if (e.r === 'synth' && e.d === undefined) e.d = 0.5; }
        const l = makeLayer(ptake); l.bars = recBars; l.name = 'Partner · ' + l.name;
        layers.push(l); fit();
      }
      ptake = null; ptakeFor = null;
      take = null; persist();
    }
    function finishFirstTake() {
      firstTake = false;
      finalize(ctx().currentTime);
      if (!layers.length) { stop(); $('room-notice').textContent = 'Nothing recorded. Tap Rec and play during the loop.'; return; }
      state = 'play'; update();
    }

    // In a room: your partner's screen counts in with you, and shows that you're recording (at: beat 1 of the take, audio clock)
    function tellCount(at) {
      const c = ctx(); if (!c) return;
      app.partner?.recCount?.(at == null ? null : Date.now() + (at - c.currentTime) * 1000, takeLen() * period * 1000);
    }
    function record() {
      if (range) { range = null; if (state === 'play') { halt(); run(false); } } // recording always uses the whole loop
      if (layers.length) return overdubToggle();
      take = []; held.clear(); firstTake = true; overdub = false;
      if (run(true)) { state = 'count'; $('room-notice').textContent = ''; update(); tellCount(origin); }
    }
    // A count-in that starts right away: its first clicks fall where notes are already lined up, so they're added here
    function countNow(start) { if (clickOn) return; const c = ctx(); for (let k = 4; k > 0; k--) { const at = start - k * period; if (at >= c.currentTime - 0.03 && at < origin + cursor * period - 1e-6) clickAt(at, k === 4); } }
    function overdubToggle() {
      if (range) { range = null; if (state === 'play') { halt(); run(false); } } // recording always uses the whole loop
      if (!layers.length && state === 'stopped') return record();
      if (state === 'play') {
        if (overdub) { overdub = false; takeFrom = takeTo = null; finalize(ctx().currentTime); }
        else if (odAt !== null) { odAt = null; tellCount(null); } // pressed again during the count-in: cancel
        else { // count in on the metronome: the take starts on the next bar's 1 that's at least 4 beats away
          const c = ctx(), nowBeat = (c.currentTime - origin) / period;
          // the take starts where the loop starts (its bar 1), with a full 4-beat count-in before it
          const L = len(); odAt = origin + (Math.ceil((nowBeat + 4 - 0.05) / L) * L) * period; countNow(odAt); tellCount(odAt);
        }
        update();
      } else if (state === 'stopped') {
        overdub = true; take = []; held.clear(); firstTake = false;
        if (run(true)) { state = 'count'; takeFrom = origin; takeTo = origin + takeLen() * period; update(); tellCount(origin); }
      }
    }
    function play(from = 0) {
      if (!layers.length || state !== 'stopped') return;
      firstTake = false; overdub = false;
      if (run(false, Math.max(0, Math.min(len() - 0.01, from)))) { state = 'play'; update(); }
    }
    function stop() {
      if (!remoteTransport && state !== 'stopped') app.partner?.loopStop?.();
      if (arec) { arec = null; Input.capture(false); }
      app.partner?.audioStop();
      if (overdub && state !== 'count') finalize(ctx().currentTime);
      halt(); held.clear(); odAt = null; syncAt = null; pendingAt = null; takeFrom = takeTo = null;
      state = 'stopped'; overdub = false; firstTake = false; take = null;
      update();
    }
    function undo() {
      if (overdub && take && take.length) { take = []; held.clear(); update(); return; } // drop the take you're recording now
      if (dialogOpen()) return;
      undoStep();
      if (!layers.length && state !== 'stopped' && !overdub) stop();
    }
    function redo() { if (!dialogOpen()) redoStep(); }
    const dialogOpen = () => Boolean(document.querySelector('dialog[open]')); // editors keep their own copy while open
    function clear() { stop(); layers.forEach(l => { dropAudio(l); Engine.dropStrip(chOf(l)); }); layers = []; audioBpm = null; saved = null; persist(); update(); } // what you record next is a new loop

    // who: 'partner' for your partner's live notes while you record. They go in a take of their own, so they come out as
    // a separate track (not mixed into yours), and not at all if your partner is recording a take on their own device.
    let ptake = null, ptakeFor = null, remote = null; // remote: your partner's take, { at, until } (ms, our clock)
    const partnerRecording = () => Boolean(remote) && Date.now() > remote.at - 6000 && Date.now() < remote.until + 400;
    function noteOn(pad, ev, ago = 0, who = null) {
      if (who === 'partner') {
        if (partnerRecording() || !take || !(state === 'record' || state === 'count' || overdub)) return;
        if (ptakeFor !== take) { ptake = []; ptakeFor = take; }
      }
      // a hit a hair before the count-in's "1" belongs to the take
      if (odAt !== null && ctx() && (odAt - ctx().currentTime) / period <= 0.25) { takeFrom = odAt; takeTo = odAt + takeLen() * period; odAt = null; overdub = true; take = []; held.clear(); update(); }
      if (!take || !(state === 'record' || state === 'count' || overdub)) return;
      const c = ctx(); if (!c) return;
      const t = c.currentTime - ago;
      let abs = (t - origin) / period;
      if (abs < -0.25) return;          // too early in the count-in
      if (quant) abs = Math.round(abs * quant) / quant;
      abs = Math.max(0, abs);
      const L = takeLen();
      if (firstTake && abs > L) return;
      const e = { b: +(((abs % L) + L) % L).toFixed(4), r: ev.r, k: ev.k, n: ev.n, ...(ev.v > 0 && ev.v !== 105 ? { v: ev.v } : {}), at: abs };
      (who === 'partner' ? ptake : take).push(e);
      if (ev.r === 'synth') held.set(pad, { e, t });
    }
    function noteOff(pad) {
      const h = held.get(pad); if (!h) return;
      held.delete(pad);
      h.e.d = Math.min(takeLen(), Math.max(0.1, (ctx().currentTime - h.t) / period));
    }

    const recBusy = () => Boolean(arec) || overdub || odAt !== null || state === 'record' || (state === 'count' && firstTake);
    function update() {
      changed = true; // (lined up again at the next tick, if it plays)
      if (heldShared && !recBusy()) { const x = heldShared; heldShared = null; setTimeout(() => app.looper.applyShared(x), 0); }
      const has = layers.length > 0, running = state !== 'stopped';
      app.metro?.paint?.(); // the Metronome button shows the loop's click while it plays
      if (!running) paintStrip(-1);
      if (!running) paintBeat(null);
      btn.dataset.state = state === 'record' || state === 'count' || overdub || (arec && arec.live) ? 'rec' : running ? 'play' : 'off';
      if (!running) btn.textContent = has ? 'Loop · ' + layers.length : 'Loop';
      else if (state === 'count') btn.textContent = 'Count 4';
      btn.setAttribute('aria-label', 'Looper, ' + (running ? (state === 'record' || overdub ? 'recording' : 'playing') : has ? layers.length + ' layers, stopped' : 'empty'));
      recBtn.hidden = !has && !running;
      recBtn.textContent = overdub || state === 'record' ? 'Done' : odAt !== null ? 'Counting' : has ? 'Overdub' : 'Rec';
      recBtn.setAttribute('aria-pressed', String(overdub || state === 'record'));
      recBtn.disabled = state === 'record';
      playBtn.hidden = !has && !running;
      playBtn.textContent = running ? 'Stop' : 'Play';
      if (recSrc === 'audio') { // ● Record records your instrument (tap again to cancel)
        mainRec.textContent = audioTake() ? (arec.live ? '● Recording' : '● Counting… (tap to cancel)') : '● Record';
        mainRec.setAttribute('aria-pressed', String(audioTake()));
        mainRec.disabled = state === 'record' || (state === 'count' && firstTake) || Boolean(arec && arec.sing);
        mainRec.title = audioTake() ? 'Tap to cancel the take' : 'Record ' + recBars + (recBars === 1 ? ' bar' : ' bars') + ' of your instrument (' + (Input.connected() ? Input.label() || 'your input' : 'connects your input first') + ')';
      } else {
        mainRec.textContent = overdub ? '■ Done' : odAt !== null ? '● Counting…' : state === 'record' ? '● Recording' : has ? '● Overdub' : '● Record';
        mainRec.setAttribute('aria-pressed', String(overdub || odAt !== null || state === 'record' || (state === 'count' && firstTake)));
        mainRec.disabled = state === 'record' || state === 'count';
        mainRec.title = 'Record the keys and pads';
      }
      mainRec.dataset.src = recSrc;
      mainPlay.textContent = running ? '■ Stop' : '▶ Play';
      mainPlay.setAttribute('aria-pressed', String(running));
      mainPlay.disabled = !has && !running;
      $('lv-bpm').textContent = loopTempo();
      $('loop-undo').disabled = !(overdub && take && take.length) && (past.length < 2 || busy());
      $('loop-redo').disabled = !future.length || busy();
      $('loop-clear').disabled = !has && !running;
      dialog.querySelectorAll('[data-bars]').forEach(b => {
        b.setAttribute('aria-pressed', String(+b.dataset.bars === recBars)); b.disabled = busy();
        b.title = has ? 'Record ' + b.dataset.bars + (b.dataset.bars === '1' ? ' bar' : ' bars') + ' next. Your tracks keep their own length.' : 'Loop length';
      });
      dialog.querySelectorAll('[data-quant]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.quant === quant)));
      document.querySelectorAll('[data-pbars]').forEach(b => { // the same choice on the Play screen
        b.setAttribute('aria-pressed', String(+b.dataset.pbars === recBars)); b.disabled = busy();
        b.title = 'Record ' + b.dataset.pbars + (b.dataset.pbars === '1' ? ' bar' : ' bars') + (has ? ' next. Your tracks keep their own length.' : '');
      });
      dialog.querySelectorAll('[data-click]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.click === '1') === clickOn)));
      $('loop-status').textContent = has ? 'Next recording: ' + recBars + (recBars === 1 ? ' bar' : ' bars') + '. Each track keeps its own length and repeats to fill the ' + bars + '-bar loop.' + (layers.some(l => l.kind === 'audio') ? ' Recordings follow the tempo.' : '')
        : 'Tap Record, wait for the 4 count-in clicks, then play ' + bars + (bars === 1 ? ' bar' : ' bars') + ' on the pads or your keyboard. To record your instrument instead, turn on 🎸 My instrument.';
      $('studio-sum').textContent = has ? layers.length + (layers.length === 1 ? ' track' : ' tracks') + ' · ' + bars + (bars === 1 ? ' bar' : ' bars') + ' · ' + loopTempo() + ' BPM' : '';
      const conn = Input.connected(), ab = $('loop-audio'), ir = $('input-rec');
      $('input-connect').textContent = conn ? 'Disconnect' : 'Connect';
      $('input-panel').hidden = !conn;
      ab.hidden = !conn;
      ir.textContent = '🎸 My instrument'; // a switch: on, ● Record records your instrument
      ir.setAttribute('aria-pressed', String(recSrc === 'audio'));
      const rt = $('rec-take'); // the Input page's own record button
      rt.textContent = audioTake() ? (arec.live ? '● Recording audio' : 'Waiting for bar 1…') : '● Record a take'; rt.setAttribute('aria-pressed', String(audioTake()));
      const sg = $('sing-rec'), live = $('sing-live'), singing = Boolean(arec && arec.sing);
      live.hidden = !singing;
      if (singing) {
        $('sing-live-title').textContent = arec.live ? '♪ Listening: sing now' : '♪ Get ready…';
        $('sing-live-sub').textContent = arec.live ? 'Up to ' + arec.bars + (arec.bars === 1 ? ' bar' : ' bars') + ' · Finish (or Enter) when you’re done' : 'Sing after the 4-beat count-in';
        $('sing-finish').hidden = !arec.live;
      }
      sg.textContent = arec && arec.sing ? (arec.live ? '♪ Listening · tap to finish' : '♪ Get ready…') : '♪ Sing';
      sg.setAttribute('aria-pressed', String(Boolean(arec && arec.sing)));
      sg.title = arec && arec.sing ? (arec.live ? 'Tap to finish: what you sang becomes notes' : 'Tap to cancel') : 'Sing or hum a line: it becomes notes (the recording isn’t kept)';
      ir.title = recSrc === 'audio' ? 'On: ● Record (and Enter) record your instrument. Tap to record the keys and pads instead.' : 'Tap so ● Record (and Enter) record your instrument' + (conn ? '' : ' (connects your input)');
      $('lv-input-state').textContent = conn ? (Input.label() || 'Connected') : 'Not connected';
      ab.textContent = arec ? (arec.live ? '● Audio' : 'Wait…') : 'Rec audio';
      ab.setAttribute('aria-pressed', String(Boolean(arec)));
      document.querySelectorAll('#lv-input [data-monitor]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.monitor === '1') === Input.monitoring())));
      document.querySelectorAll('#lv-input [data-aec]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.aec === '1') === Input.aec())));
      document.querySelectorAll('#lv-input [data-takeclick]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.takeclick === '1') === takeClick)));
      // Tell a linked device what our loop holds, so it can show it and mute it from there.
      app.partner?.loopInfo({ running: state !== 'stopped', bars, bpm: loopTempo(),
        layers: layers.map(l => ({ id: l.id, name: l.name, kind: l.kind || l.events[0]?.r || 'synth', muted: l.muted || !audible(l),
          aid: l.kind === 'audio' ? l.aid : undefined,
          ev: l.kind === 'audio' ? undefined : l.events.slice(0, 300).map(e => [e.b, e.n, +(e.d || 0).toFixed(3)]) })) });
      renderLayers();
    }

    /* Layers side by side: a chip strip above the footer (tap to mute) and a list in the dialog (mute or remove). */
    function setMuted(id, muted) {
      const l = layers.find(x => x.id === id); if (!l) return;
      l.muted = muted;
      if (muted && l.kind === 'audio') { stopAudio(l); app.partner?.audioStop(l.aid); }
      else if (muted) Engine.panic('loop-notes'); // let the muted layer's ringing notes fade, without touching looping audio
      // unmuted audio is picked up by the scheduler within 25 ms, at the right spot in the loop
      persist(); update();
    }
    function setSolo(id) {
      const l = layers.find(x => x.id === id); if (!l) return;
      l.solo = !l.solo;
      Engine.panic('loop-notes');
      persist();
      update(); // looping audio follows on the next scheduler tick
    }
    function setVol(id, v, save) {
      const l = layers.find(x => x.id === id); if (!l) return;
      l.vol = Math.max(0, Math.min(1, v));
      if (l.live) Engine.setGain(l.live, l.vol);
      if (save) persist();
    }
    // Duplicate a track: an exact copy right under it (its own audio, so deleting one never touches the other)
    function dupLayer(id) {
      const l = layers.find(x => x.id === id); if (!l || busy()) return;
      let c;
      if (l.kind === 'audio') {
        if (!l.pcm) { $('room-notice').textContent = 'That recording is still loading. Try again in a moment.'; return; }
        const aid = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        c = audioLayer(aid, l.name + ' copy', l.muted, l.sr, l.pcm, l.vol, l.mix); c.bpm = l.bpm; AudioStore.put(aid, l.pcm);
      } else { c = makeLayer(l.events.map(e => ({ ...e })), l.muted, l.vol, l.mix); c.name = l.name + ' copy'; }
      c.bars = l.bars;
      layers.splice(layers.indexOf(l) + 1, 0, c);
      persist(); update();
      if (c.kind === 'audio') app.partner?.audioShare(c);
      $('room-notice').textContent = 'Duplicated “' + l.name + '” · ⌘Z undoes it.';
    }
    function removeLayer(id) {
      const gone = layers.find(x => x.id === id);
      layers = layers.filter(x => x.id !== id);
      if (gone) { dropAudio(gone); stopAudio(gone); Engine.dropStrip(chOf(gone)); }
      Engine.panic('loop-notes'); persist();
      if (!layers.length && !overdub) stop(); else update();
    }
    function renderLayers() {
      const strip = $('layer-strip');
      const mine = layers.map((l, n) => {
        const chip = document.createElement('button');
        chip.type = 'button'; chip.className = 'layer-chip'; chip.dataset.kind = l.kind || l.events[0]?.r || 'synth';
        chip.setAttribute('aria-pressed', String(audible(l)));
        chip.setAttribute('aria-label', 'Track ' + (n + 1) + ', ' + l.name + (l.muted ? ', muted. Tap to unmute.' : ', playing. Tap to mute.'));
        chip.innerHTML = '<b></b><span></span>';
        chip.querySelector('b').textContent = n + 1;
        chip.querySelector('span').textContent = l.name;
        chip.addEventListener('click', () => setMuted(l.id, !l.muted));
        return chip;
      });
      // The partner's tracks sit after ours, marked ↔. Tapping one mutes it on their device.
      const theirs = app.partner?.theirLoop();
      const theirChips = theirs ? theirs.layers.map((l, n) => {
        const chip = document.createElement('button');
        chip.type = 'button'; chip.className = 'layer-chip partner'; chip.dataset.kind = l.kind;
        chip.setAttribute('aria-pressed', String(!l.muted));
        chip.setAttribute('aria-label', 'Partner track ' + (n + 1) + ', ' + l.name + (l.muted ? ', muted. Tap to unmute.' : ', playing. Tap to mute.'));
        chip.innerHTML = '<b>↔</b><span></span>';
        chip.querySelector('span').textContent = l.name;
        chip.addEventListener('click', () => app.partner.muteTheirs(l.id, !l.muted));
        return chip;
      }) : [];
      strip.replaceChildren(...mine, ...theirChips);
      strip.hidden = !mine.length && !theirChips.length;
      renderTracks();
      if (app.View?.is('mixer') || document.getElementById('channel-dialog')?.open) app.mixer?.render();
    }

    /* ================= The Looper screen: tracks drawn on a timeline, with a playhead ================= */
    const KIND_COLOR = { drums: '#D9BC8C', synth: '#B9A6C9', audio: '#E2A27E' };
    const lanes = []; // { canvas, paint } for redraws on resize
    function laneCanvas(paint) {
      const cv = document.createElement('canvas'); cv.className = 'lv-lane'; cv.setAttribute('aria-hidden', 'true');
      lanes.push({ cv, paint });
      return cv;
    }
    function prep(cv) {
      const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
      if (!w || !h) return null;
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
      return { g, w, h };
    }
    function grid(g, w, h, L) {
      for (let k = 0; k <= L; k++) { g.fillStyle = k % 4 === 0 ? '#ffffff26' : '#ffffff0e'; g.fillRect(Math.min(w - 1, Math.round(k / L * w)), 0, 1, h); }
    }
    function paintLane(cv, kind, L, events, peaks, T = L) {
      const c = prep(cv); if (!c) return; const { g, w, h } = c;
      if (T < L - 1e-6) { // a shorter track: its own length, then its repeats (fainter), with a mark where each starts
        for (let o = 0; o < L - 1e-6; o += T) {
          g.save(); g.globalAlpha = o ? 0.4 : 1;
          g.beginPath(); g.rect(o / L * w, 0, T / L * w, h); g.clip();
          g.translate(o / L * w, 0);
          paintOne(g, w * T / L, h, kind, T, events, peaks);
          g.restore();
          if (o) { g.fillStyle = '#ffffff55'; g.fillRect(Math.round(o / L * w), 2, 2, h - 4); }
        }
        return;
      }
      paintOne(g, w, h, kind, L, events, peaks);
    }
    function paintOne(g, w, h, kind, L, events, peaks) {
      const col = KIND_COLOR[kind] || KIND_COLOR.drums;
      // the track as one clip across the loop: a tinted, rounded block
      g.fillStyle = col + '14'; g.strokeStyle = col + '40'; g.lineWidth = 1;
      g.beginPath(); g.roundRect ? g.roundRect(1.5, 4.5, w - 3, h - 9, 9) : g.rect(1.5, 4.5, w - 3, h - 9); g.fill(); g.stroke();
      grid(g, w, h, L);
      g.fillStyle = col;
      if (peaks) { // waveform, mirrored around the middle
        const mid = h / 2;
        for (let x = 0; x < w; x++) {
          const a = peaks[Math.min(peaks.length - 1, Math.floor(x / w * peaks.length))], bh = Math.max(1, a * (h - 8));
          g.fillRect(x, mid - bh / 2, 1, bh);
        }
      } else if (events && events.length) {
        if (kind === 'synth') { // notes as bars, higher notes higher up
          const ns = events.map(e => e[1]), lo = Math.min(...ns), hi = Math.max(...ns), span = Math.max(1, hi - lo);
          for (const [b, nn, d] of events) {
            const x = b / L * w, y = 6 + (1 - (nn - lo) / span) * (h - 16);
            g.beginPath(); g.roundRect ? g.roundRect(x, y, Math.max(4, (d || 0.25) / L * w), 6, 3) : g.rect(x, y, Math.max(4, (d || 0.25) / L * w), 6); g.fill();
          }
        } else { // drum hits as dots: pad 01 at the bottom, pad 16 at the top
          for (const [b, nn] of events) { // a short upright mark per hit
            const x = Math.max(4, Math.min(w - 7, b / L * w + 2)), y = 10 + (1 - nn / 15) * (h - 30);
            g.beginPath(); g.roundRect ? g.roundRect(x, y, 4, 12, 2) : g.rect(x, y, 4, 12); g.fill();
          }
        }
      }
    }
    function paintRuler() {
      const c = prep($('lv-ruler')); if (!c) return; const { g, w, h } = c, L = len();
      g.font = '600 10px ' + getComputedStyle(document.body).getPropertyValue('--mono');
      if (range) { // the section that repeats: highlighted, with handles at its ends
        const x0 = range.a / L * w, x1 = range.b / L * w;
        g.fillStyle = 'rgba(110,180,240,.22)'; g.fillRect(x0, 0, x1 - x0, h);
        g.fillStyle = '#6cb8f0'; g.fillRect(x0, 0, 2, h); g.fillRect(x1 - 2, 0, 2, h); g.fillRect(x0, 0, x1 - x0, 3);
      }
      { const x = $('lv-range-x'), rl = $('lv-ruler'); x.hidden = !range; if (range) { x.style.left = (rl.offsetLeft + range.b / L * rl.clientWidth - 22) + 'px'; x.style.top = (rl.offsetTop + 3) + 'px'; } }
      { // how many bars the recording takes: shaded (red while it's landing)
        const T = takeLen(), live = takeFrom !== null && origin !== undefined;
        const a = live ? loopBeat((takeFrom - origin) / period) % L : 0, wide = Math.min(T, L) / L * w, x0 = a / L * w;
        g.fillStyle = live ? '#E86A5030' : '#D9BC8C1c';
        g.fillRect(x0, 0, Math.min(wide, w - x0), h); if (x0 + wide > w + 1) g.fillRect(0, 0, x0 + wide - w, h);
        g.fillStyle = live ? '#E86A50' : '#D9BC8C'; g.fillRect(x0, h - 3, Math.min(wide, w - x0), 3); if (x0 + wide > w + 1) g.fillRect(0, h - 3, x0 + wide - w, 3);
        if ((layers.length || live) && !app.phone?.on()) { const label = (live ? '● recording ' : 'next take ') + T / 4 + (T === 4 ? ' bar' : ' bars'); g.fillText(label, Math.max(4, Math.min(w - g.measureText(label).width - 6, x0 + Math.min(wide, w - x0) - g.measureText(label).width - 6)), 26); }
      }
      for (let k = 0; k < L; k++) {
        const x = Math.round(k / L * w);
        g.fillStyle = k % 4 === 0 ? '#b1b6a9' : '#ffffff30';
        g.fillRect(x, k % 4 === 0 ? 4 : 14, 1, k % 4 === 0 ? 20 : 10);
        if (k % 4 === 0) g.fillText(String(k / 4 + 1), x + 4, 14);
      }
    }
    function peaksOf(pcm, n = 1200) {
      const out = new Float32Array(n), step = pcm.length / n;
      for (let i = 0; i < n; i++) {
        let m = 0; for (let j = Math.floor(i * step), e = Math.floor((i + 1) * step); j < e; j++) { const a = Math.abs(pcm[j]); if (a > m) m = a; }
        out[i] = m;
      }
      return out;
    }
    // Change instrument: the notes and chords in a recording, played by another sound on their own track (the recording stays, muted)
    const heard = new WeakMap(); // a take's samples → its notes
    function changeInstrument(id) {
      const l0 = layers.find(x => x.id === id); if (!l0?.pcm || recBusy()) return; const pcm = l0.pcm, sr = l0.sr || ctx()?.sampleRate || 48000; if (!heard.has(pcm)) heard.set(pcm, notesAsync(pcm, sr).catch(() => [])); const work = heard.get(pcm);
      app.pickSound('synth', app.catalogs.synth.find(x => x.family !== 'bass')?.id, async (role, k) => {
        $('room-notice').textContent = 'Listening to what you played…'; if (k.startsWith('pack:')) app.packs?.load(k.slice(5)); const notes = await work, l = layers.find(x => x.id === id); if (!l || recBusy()) return;
        const L = lenOf(l), per = 60 / (l.bpm > 0 ? l.bpm : audioBpm || loopTempo()), ev = notes.map(x => ({ b: +(x.t / per).toFixed(4), r: 'synth', k, n: x.n, d: +Math.max(0.05, x.len / per).toFixed(4), v: x.v })).filter(e => e.b < L - 0.02).map(e => ({ ...e, d: Math.min(e.d, L - e.b) }));
        if (!ev.length) { $('room-notice').textContent = 'No clear notes in there to play. It works best with a clean guitar sound.'; return; }
        const n = makeLayer(ev, false, volOf(l)); n.bars = L / 4; layers.splice(layers.indexOf(l) + 1, 0, n); l.muted = true; stopAudio(l); fit(); persist(); update();
        $('room-notice').textContent = n.name + ' now plays your ' + ev.length + ' notes. Your recording is still there, muted.';
      });
    }
    let recLane = null;
    function row(cls, kind, head, cv) {
      const r = document.createElement('div'); r.className = 'lv-row ' + cls; r.dataset.kind = kind;
      r.append(head, cv); return r;
    }
    function renderTracks() {
      if (!app.View.is('looper')) return;
      lanes.length = 0; recLane = null;
      const box = $('lv-tracks'), L = len(), out = [];
      layers.forEach((l, i) => {
        const kind = l.kind || l.events[0]?.r || 'synth', head = document.createElement('div'); head.className = 'lv-head';
        head.innerHTML = '<b></b><div class="lv-id"><span class="lv-name"></span><small class="lv-meta"></small></div><div class="lv-ctrls"><button type="button" class="lv-m">M</button><button type="button" class="lv-s">S</button>'
          + (kind === 'audio' ? '<button type="button" class="lv-e">Edit</button><button type="button" class="lv-i" title="Change instrument: plays the notes and chords you recorded with another sound (your recording stays, muted)">Instrument</button>' : '<button type="button" class="lv-e">Notes</button>') + '<button type="button" class="lv-d" title="Duplicate this track">⧉</button><button type="button" class="lv-x">×</button></div>';
        const num = head.querySelector('b');
        num.textContent = i + 1; num.className = 'lv-num'; num.tabIndex = 0; num.setAttribute('role', 'button');
        num.setAttribute('aria-label', 'Open the channel for track ' + (i + 1) + ', ' + l.name); num.title = 'Volume and mix';
        num.onclick = () => app.mixer?.openChannel(l.id);
        num.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); app.mixer?.openChannel(l.id); } };
        head.querySelector('.lv-name').textContent = l.name;
        const n = l.events.length;
        head.querySelector('.lv-meta').textContent = kind === 'audio' ? 'Audio' + (l.pcm ? ' · ' + (l.pcm.length / (l.sr || 48000)).toFixed(1) + ' s' : '')
          : (kind === 'drums' ? 'Drums · ' + n + (n === 1 ? ' hit' : ' hits') : (l.events.some(e => /^(kalimba|housesub|reese|808)$/.test(e.k)) ? 'Bass · ' : 'Keys · ') + n + (n === 1 ? ' note' : ' notes'));
        head.querySelector('.lv-meta').textContent += ' · ' + lenOf(l) / 4 + (lenOf(l) === 4 ? ' bar' : ' bars');
        head.querySelector('.lv-name').title = l.name;
        const m = head.querySelector('.lv-m'), so = head.querySelector('.lv-s'), x = head.querySelector('.lv-x');
        m.setAttribute('aria-pressed', String(l.muted)); m.setAttribute('aria-label', 'Mute ' + l.name); m.onclick = () => setMuted(l.id, !l.muted);
        so.setAttribute('aria-pressed', String(Boolean(l.solo))); so.setAttribute('aria-label', 'Solo ' + l.name); so.onclick = () => setSolo(l.id);
        x.setAttribute('aria-label', 'Delete ' + l.name); x.onclick = () => removeLayer(l.id);
        const du = head.querySelector('.lv-d'); du.setAttribute('aria-label', 'Duplicate ' + l.name); du.onclick = () => dupLayer(l.id);
        const ins = head.querySelector('.lv-i'); if (ins) { ins.setAttribute('aria-label', 'Change the instrument of ' + l.name); ins.onclick = () => changeInstrument(l.id); }
        const ed = head.querySelector('.lv-e');
        const openEditor = () => (kind === 'audio' ? app.takeEditor?.open(l.id) : app.notesEditor?.open(l.id));
        if (ed) { ed.setAttribute('aria-label', (kind === 'audio' ? 'Edit the audio of ' : 'Edit the notes of ') + l.name); ed.onclick = openEditor; }
        if (kind === 'audio' && l.pcm && !l.peaks) l.peaks = peaksOf(l.pcm);
        const ev = kind === 'audio' ? null : l.events.map(e => [e.b, e.n, e.d || 0]);
        const cv = laneCanvas(c => paintLane(c, kind, L, ev, kind === 'audio' ? l.peaks : null, lenOf(l)));
        cv.style.cursor = 'pointer'; cv.title = kind === 'audio' ? 'Edit audio' : 'Edit notes'; cv.addEventListener('click', openEditor);
        out.push(Object.assign(row(audible(l) ? '' : 'off', kind, head, cv), {}));
      });
      if (take || arec) { // the take being recorded right now
        const head = document.createElement('div'); head.className = 'lv-head';
        head.innerHTML = '<b>●</b><span class="lv-name"></span><span class="lv-sub"></span>';
        head.querySelector('.lv-name').textContent = arec ? (arec.sing ? 'Singing → notes' : 'Recording audio') : 'Recording';
        head.querySelector('.lv-sub').textContent = arec ? (Input.label() || 'Input') : 'Play pads or keys';
        recLane = laneCanvas(paintRecLane);
        out.push(row('recording', arec ? 'audio' : 'drums', head, recLane));
      }
      const theirs = app.partner?.theirLoop();
      if (theirs && theirs.layers.length) {
        const g = document.createElement('div'); g.className = 'lv-group';
        g.textContent = 'Partner’s loop · ' + theirs.bars + (theirs.bars === 1 ? ' bar' : ' bars') + (theirs.running ? ' · playing' : ' · stopped');
        out.push(g);
        const TL = (theirs.bars || bars) * 4;
        theirs.layers.forEach(l => {
          const head = document.createElement('div'); head.className = 'lv-head';
          head.innerHTML = '<b>↔</b><span class="lv-name"></span><div class="lv-ctrls"><button type="button" class="lv-m">M</button></div>';
          head.querySelector('.lv-name').textContent = l.name;
          const m = head.querySelector('.lv-m');
          m.setAttribute('aria-pressed', String(l.muted)); m.setAttribute('aria-label', 'Mute partner track ' + l.name);
          m.onclick = () => app.partner.muteTheirs(l.id, !l.muted);
          const pk = l.kind === 'audio' && l.aid ? app.partner.remotePeaks(l.aid, peaksOf) : null;
          const cv = laneCanvas(c => paintLane(c, l.kind, TL, l.ev, pk));
          out.push(row('partner' + (l.muted ? ' off' : ''), l.kind, head, cv));
        });
      }
      if (!out.length) {
        const p = document.createElement('p'); p.className = 'lv-empty';
        p.textContent = 'No tracks yet. Press ● Record (or Enter) and play the pads or your keyboard. To record your guitar or voice, turn on 🎸 My instrument first. Each take becomes a track here.';
        if (app.phone?.on()) { // a phone: the ways to start, as buttons
          p.textContent = 'Start your loop'; const g = document.createElement('div'); g.className = 'ph-start';
          for (const [t, sub, fn] of [['Play pads and keys', 'Tap a beat or a melody', () => app.View.show('pads')], ['Browse sounds', 'Ready-made beats, bass and chords', () => app.browser?.open(true)], ['Compose for me', 'Writes parts in your key', () => $('compose-open').click()], ['Use my instrument', 'Guitar or voice, from the mic', () => app.View.show('record')]]) { const b = document.createElement('button'), m = document.createElement('small'); b.type = 'button'; b.textContent = t; m.textContent = sub; b.append(m); b.addEventListener('click', fn); g.append(b); }
          p.append(g);
        }
        out.push(p);
      }
      box.replaceChildren(...out);
      requestAnimationFrame(paintAll);
    }
    function paintAll() { viewGeo = null; paintRuler(); for (const { cv, paint } of lanes) paint(cv); drawView(); }
    function paintRecLane(cv) {
      const c = prep(cv); if (!c) return; const { g, w, h } = c, L = take || arec ? takeLen() : len();
      grid(g, w, h, L);
      const now = ctx() ? ctx().currentTime : 0;
      if (arec) { // the part of the loop recorded so far
        const a = Math.max(0, Math.min(1, (now - arec.start) / (arec.end - arec.start)));
        g.fillStyle = '#E86A5033'; g.fillRect(0, 0, a * w, h);
        g.fillStyle = '#E86A50'; g.fillRect(0, h / 2 - 1, a * w, 2);
        if (a > 0 && a < 1) { const lv = Math.min(1, Input.level()); g.fillRect(a * w - 2, h / 2 - lv * (h - 10) / 2, 3, Math.max(2, lv * (h - 10))); }
      } else if (take) {
        g.fillStyle = '#E86A50';
        for (const e of take) {
          const x = e.b / L * w, y = e.r === 'synth' ? h / 2 : 6 + (1 - e.n / 15) * (h - 12);
          g.beginPath(); g.arc(Math.max(4, Math.min(w - 4, x + 2)), y, 3.2, 0, 2 * Math.PI); g.fill();
        }
      }
    }
    let posKey = '', viewGeo = null; const setPos = (n, h) => { if (h !== posKey) { posKey = h; n.innerHTML = h; } };
    // Moves every frame while the loop runs: playhead, position readout, the recording lane.
    function drawView() {
      if (!app.View.is('looper')) return;
      const ph = $('lv-playhead'), pos = $('lv-pos'), c = ctx(), running = state !== 'stopped';
      if (!running || !c) {
        const ruler = $('lv-ruler'); // stopped: the play line sits where Play will start (follows the mouse over the timeline)
        const at = mkCursor ?? (range ? range.a : null);
        viewGeo = null; ph.hidden = at === null || !ruler.clientWidth; ph.classList.toggle('idle', true);
        if (!ph.hidden) ph.style.transform = 'translateX(' + (ruler.offsetLeft + at / len() * ruler.clientWidth) + 'px)';
        pos.dataset.rec = '0';
        posKey = ''; pos.innerHTML = layers.length ? '1.1<small>Stopped</small>' : '—<small>Empty</small>';
        return;
      }
      const beat = (c.currentTime - origin) / period, rec = state === 'record' || overdub || (arec && arec.live) || (state === 'count' && firstTake);
      ph.classList.toggle('idle', false);
      pos.dataset.rec = rec ? '1' : '0';
      if (beat < 0) { ph.hidden = true; setPos(pos, 'Count ' + Math.min(4, Math.ceil(-beat)) + '<small>Get ready</small>'); return; }
      const L = len(), p = loopBeat(beat);
      setPos(pos, (Math.floor(p / 4) + 1) + '.' + (Math.floor(p % 4) + 1) + '<small>' + (arec ? (arec.live ? 'Recording audio' : 'Audio at next bar 1') : rec ? 'Recording' : 'Playing') + '</small>');
      // where the ruler is: measured now and then, not 60 times a second (measuring makes the whole page lay itself out)
      const t = performance.now(); if (!viewGeo || t - viewGeo.t > 500) { const ruler = $('lv-ruler'); viewGeo = { t, x: ruler.offsetLeft, w: ruler.clientWidth }; }
      if (viewGeo.w) { if (ph.hidden) ph.hidden = false; ph.style.transform = 'translateX(' + (viewGeo.x + p / L * viewGeo.w).toFixed(2) + 'px)'; }
      if (recLane) paintRecLane(recLane);
    }
    if (window.ResizeObserver) new ResizeObserver(() => { if (app.View.is('looper')) paintAll(); }).observe($('lv-timeline'));

    /* ---- audio layers: record one full loop from the input, then it repeats with the rest ---- */
    // Each audio layer runs as one looping sound locked to the loop's bar 1. It only starts or stops; it never restarts.
    function bufOfLayer(l) {
      const c = ctx(), tempo = loopTempo(), own = l.bpm > 0 ? l.bpm : tempo, f = own / tempo;
      if (!l.buf) { l.buf = c.createBuffer(1, l.pcm.length, l.sr || c.sampleRate); l.buf.copyToChannel(l.pcm, 0); }
      if (Math.abs(f - 1) < 0.002) return l.buf;
      if (!l.fit || l.fit.tempo !== tempo || l.fit.pcm !== l.pcm) { // fitted once per tempo, from the original (kept)
        const out = stretch(l.pcm, l.sr || c.sampleRate, f), b = c.createBuffer(1, out.length, l.sr || c.sampleRate); b.copyToChannel(out, 0);
        l.fit = { tempo, pcm: l.pcm, buf: b };
      }
      return l.fit.buf;
    }
    function refit(l) {
      const c = ctx(), tempo = loopTempo(), own = l.bpm > 0 ? l.bpm : tempo, f = own / tempo;
      if (Math.abs(f - 1) < 0.002 || (l.fit && l.fit.tempo === tempo && l.fit.pcm === l.pcm)) { if (l.live) stopAudio(l); return; }
      if (l.fitting === tempo) return; l.fitting = tempo;
      const pcm = l.pcm, sr = l.sr || c.sampleRate;
      stretchAsync(pcm, sr, f).then(out => {
        if (l.fitting === tempo) l.fitting = null;
        if (loopTempo() !== tempo || l.pcm !== pcm || !layers.includes(l)) return; // the tempo moved on meanwhile
        const b = c.createBuffer(1, out.length, sr); b.copyToChannel(out, 0);
        l.fit = { tempo, pcm, buf: b };
        if (l.live) stopAudio(l); // the scheduler starts it again right away, fitted
      });
    }
    function startAudio(l, t) {
      const c = ctx(); if (!c || !l.pcm) return null;
      const tempo = loopTempo(), own = l.bpm > 0 ? l.bpm : tempo; // recorded at another tempo: fitted beside the page first, then it joins in at the right spot
      if (Math.abs(own / tempo - 1) >= 0.002 && !(l.fit && l.fit.tempo === tempo && l.fit.pcm === l.pcm)) { refit(l); return null; }
      const buf = bufOfLayer(l);
      const T = lenOf(l), pos = loopBeat((t - origin) / period), offset = Math.max(0, (pos % T) * period); // a shorter take repeats
      strip(l);
      const ra = range ? range.a % T : 0, rb = range ? ra + (range.b - range.a) : 0;
      const v = range && rb <= T + 1e-6 ? Engine.bufferAt(buf, t, offset, false, true, volOf(l), chOf(l), ra * period, rb * period)
        : Engine.bufferAt(buf, t, offset, false, true, volOf(l), chOf(l));
      cuePartner(l, t, offset);
      return v;
    }
    function stopAudio(l) { if (l.live) { Engine.stopVoice(l.live); l.live = null; } }
    // Your partner runs their own copy and uses these cues to stay in step.
    function cuePartner(l, at, offset) {
      if (app.partner?.shared?.()) return; // in a shared room each device plays its own copy
      setTimeout(() => { if (state !== 'stopped' && audible(l) && layers.includes(l)) app.partner?.audioPlay(l, offset); },
        Math.max(0, (at - ctx().currentTime) * 1000));
    }
    function dropAudio(l) {
      if (!l || l.kind !== 'audio') return;
      AudioStore.del(l.aid);
      app.partner?.audioStop(l.aid);
      if (!layers.some(x => x.kind === 'audio' && x !== l)) audioBpm = null;
    }
    function recordAudio(chosen) {
      if (range) { range = null; if (state === 'play') { halt(); run(false); } } // recording always uses the whole loop
      if (arec) { arec = null; Input.capture(false); update(); return; } // tap again to cancel
      // One tap records: from the input you're connected to, or the one you used last time (connected for you).
      // The list of inputs only shows up when there's none to use; switch inputs in Input setup.
      if (!Input.connected()) {
        if (chosen) return;
        $('room-notice').textContent = 'Opening your input…';
        connectInput().then(() => {
          if (Input.connected()) { $('room-notice').textContent = ''; recordAudio(true); } else { $('room-notice').textContent = ''; openChooser(true); }
        });
        return;
      }
      if (state === 'record' || (state === 'count' && firstTake)) { $('room-notice').textContent = 'Finish the pad take first, then record audio.'; return; }
      const c = ctx(); if (!c) return;
      let start;
      if (state === 'stopped') {
        firstTake = false; overdub = false; take = null;
        if (!run(true)) return;
        state = 'count'; start = origin;
      } else {
        const L = takeLen(), nowBeat = (c.currentTime - origin) / period;
        start = state === 'count' ? origin : origin + Math.ceil((nowBeat + 4 - 0.05) / len()) * len() * period; // the loop's next bar 1, with room for the count-in
      }
      const sing = singNext && Date.now() - singNext < 120000; singNext = 0; // a Sing take: your voice becomes notes, the audio isn't kept
      arec = { sing, bars: recBars, start, end: start + takeLen() * period, lat: Math.max(0, Input.latency() + nudge), bpm: 60 / period, live: false,
        tail: Math.min(0.5, takeLen() * period / 2) }; // notes still ringing at the end carry over into bar 1
      $('room-notice').textContent = sing ? 'Sing after the 4-beat count-in: up to ' + recBars + (recBars === 1 ? ' bar' : ' bars') + '. Tap ♪ again to finish early. Headphones help: then the mic only hears you.'
        : 'Recording from ' + (Input.label() || 'your input') + (Input.amp() && Input.ampRec() ? ' through the amp' : '') + '. Change it in Input setup.';
      if (state !== 'count') countNow(start);
      Input.capture(true);
      if (!sing) tellCount(start);
      update();
    }
    // Sing: record one loop from the mic, like an audio take, then keep only the notes you sang (pitch, start, length)
    let singNext = 0;
    function recordSing() {
      if (arec && arec.sing && arec.live) { // tap again while singing: finish now, and what you sang becomes notes
        const now = ctx().currentTime;
        arec.end = Math.max(arec.start + 0.6, Math.min(arec.end, now)); arec.tail = 0.05;
        $('room-notice').textContent = 'Turning what you sang into notes…'; update(); return;
      }
      if (arec) { arec = null; Input.capture(false); update(); return; } // during the count-in: cancel
      singNext = Date.now(); recordAudio();
    }
    // Singing becomes notes in a worker beside the page, so the loop keeps perfect time while it's worked out
    let singWorker = null, singReq = 0;
    function singToNotes(pcm, a) {
      const grid = quant ? 1 / quant : 0, sr = Engine.ctx().sampleRate, spb = 60 / a.bpm;
      // your key (if what you sang fits it) keeps the notes in it; otherwise the key you sang in is found
      const opts = { key: app.key, scale: app.scales?.get(app.scale)?.[1] };
      $('room-notice').textContent = 'Turning what you sang into notes…';
      const failed = err => { console.warn('Sing:', err); $('room-notice').textContent = 'Couldn’t turn that into notes. Try again, one clear note at a time.'; update(); };
      try {
        if (!singWorker && typeof Worker === 'function') singWorker = new Worker(new URL('../audio/sing-worker.js', import.meta.url), { type: 'module' });
      } catch { singWorker = null; }
      if (singWorker) {
        const id = ++singReq;
        const onMsg = e => {
          if (e.data?.id !== id) return;
          singWorker.removeEventListener('message', onMsg);
          if (e.data.error) failed(e.data.error); else placeSung(e.data.notes, e.data.info || {}, a);
        };
        singWorker.addEventListener('message', onMsg);
        singWorker.postMessage({ id, pcm, sr, spb, grid, opts }, [pcm.buffer]);
        return;
      }
      setTimeout(() => { try { const n = toNotes(pcm, sr, spb, grid, opts); placeSung(n, n.info || {}, a); } catch (e) { failed(e); } }, 0); // no workers here: after this beat at least
    }
    function placeSung(notes, info, a) {
      const L = (a.bars || recBars) * 4;
      notes = notes.filter(x => x.b >= 0 && x.b < L).map(x => ({ ...x, d: Math.min(x.d, L - x.b) }));
      if (!notes.length) { $('room-notice').textContent = 'No notes heard. Sing (or hum) clearly into the mic, one note at a time.'; update(); return; }
      const s = app.synthSound?.() || { id: 'strings' };
      const l = makeLayer(notes.map(x => ({ b: x.b, r: 'synth', k: s.id, n: x.n, d: +x.d.toFixed(4) })));
      l.name = 'Sung line'; l.bars = a.bars || recBars;
      layers.push(l); fit(); persist(); update();
      // which key it sounds like, so the pads (and your partner) can follow
      const k = info.key !== null && info.key !== undefined ? { key: info.key, mode: info.fromApp ? null : info.mode, fromApp: info.fromApp, cents: info.cents } : keyOf(notes);
      app.singResult?.(l.id, notes.length, k);
    }
    // After a Sing take: what was heard, the key it sounds like, and one tap to edit it or play it on another instrument
    let singLayer = null, singKey = null;
    app.singResult = (id, count, k) => {
      singLayer = id; singKey = k;
      const keyName = k ? $('key').options[k.key]?.textContent + ' ' + (k.fromApp ? ($('scale').selectedOptions[0]?.textContent || '').toLowerCase() : k.mode) : '';
      const off = k && Math.abs(k.cents || 0) >= 12 ? ' You sang about ' + Math.abs(k.cents) + ' cents ' + (k.cents > 0 ? 'sharp' : 'flat') + '; that’s corrected.' : '';
      $('sing-done-text').textContent = 'Heard ' + count + (count === 1 ? ' note' : ' notes') + (k ? (k.fromApp ? ', kept in your key (' + keyName + ')' : ' · in ' + keyName) : '') + '.' + off;
      const scale = k && (k.mode === 'major' ? 'major' : 'aeolian');
      $('sing-key').hidden = !k || k.fromApp || (app.key === k.key && app.scale === scale);
      $('sing-key').textContent = k ? 'Set key to ' + keyName : '';
      $('sing-done').hidden = false;
    };
    $('sing-key').addEventListener('click', () => {
      if (!singKey) return;
      $('key').value = String(singKey.key); $('scale').value = singKey.mode === 'major' ? 'major' : 'aeolian';
      $('key').dispatchEvent(new Event('change')); // the pads follow (and a partner in a room)
      $('sing-key').hidden = true;
    });
    $('sing-edit').addEventListener('click', () => { $('sing-done').hidden = true; if (layers.some(l => l.id === singLayer)) app.notesEditor?.open(singLayer); });
    $('sing-x').addEventListener('click', () => { $('sing-done').hidden = true; });
    function finishAudio() {
      const a = arec; arec = null;
      const all = Input.take(a.start + a.lat, a.end + a.lat + a.tail);
      Input.capture(false);
      if (!all) { $('room-notice').textContent = 'No audio came in. Check the input and try again.'; update(); return; }
      if (a.sing) { singToNotes(all.slice(0, Math.round((a.end - a.start) * Engine.ctx().sampleRate)), a); return; }
      // Fold the half second after the loop's end back onto its start, fading out, so the seam is continuous.
      const N = Math.round((a.end - a.start) * Engine.ctx().sampleRate), pcm = all.slice(0, N), T = Math.min(all.length - N, N);
      for (let i = 0; i < T; i++) pcm[i] += all[N + i] * (1 - i / T);
      // Level the take by how loud it sounds (not its sharpest peak), so it sits with the keys and drums
      levelTake(pcm, Engine.ctx().sampleRate);
      if (!audioBpm) audioBpm = a.bpm;
      const aid = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const takeBpm = a.bpm;
      const kind = app.record?.kind() || 'Audio', same = layers.filter(x => x.kind === 'audio' && x.name.startsWith(kind)).length;
      const l = audioLayer(aid, kind + ' ' + (same + 1), false, ctx().sampleRate, pcm);
      l.bars = a.bars || recBars; l.bpm = takeBpm;
      layers.push(l); fit(); AudioStore.put(aid, pcm); persist();
      app.partner?.audioShare(l); // the scheduler starts it within 25 ms, at the right spot in the loop
      update();
    }
    for (const l of layers) if (l.kind === 'audio') AudioStore.get(l.aid).then(pcm => {
      if (pcm instanceof Float32Array && pcm.length) l.pcm = pcm;
      else { layers = layers.filter(x => x !== l); if (!layers.some(x => x.kind === 'audio')) audioBpm = null; persist(); }
      update();
    });

    let meterRaf = 0, meterPct = 0;
    function meter() {
      const pk = Input.level(), db = pk > 0 ? 20 * Math.log10(pk) : -100; // shown in dB: -60 dB empty, 0 dB full
      const pct = Math.max(0, Math.min(100, (db + 60) / 60 * 100));
      meterPct = Math.max(pct, meterPct - 1.5); // jumps up at once, falls back slowly so you can read it
      $('input-level').style.width = Math.round(meterPct) + '%';
      meterRaf = app.View.is('record') && Input.connected() ? requestAnimationFrame(meter) : 0;
    }
    async function fillDevices() {
      const sel = $('input-device'), list = await Input.devices();
      sel.replaceChildren(...list.map((d, i) => new Option(d.label || 'Input ' + (i + 1), d.deviceId)));
      sel.value = Input.deviceId() || '';
    }
    // Say what is happening right here in the dialog, and what to change on this device if it fails.
    function inputError(e) {
      const name = e && e.name;
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const mac = !ios && /Mac/.test(navigator.platform);
      if (name === 'NotAllowedError' || name === 'SecurityError') return ios
        ? 'Microphone blocked. Tap aA in Safari’s address bar → Website Settings → Microphone → Allow. Also check Settings → Safari → Microphone. Then reload and tap Connect.'
        : 'Microphone blocked. Click the icon at the left of the address bar, set Microphone to Allow, then reload and tap Connect.'
          + (mac ? ' Still blocked? System Settings → Privacy & Security → Microphone → turn on your browser, then quit and reopen it.' : '');
      if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No audio input found. Plug in your interface or mic, then tap Connect again.';
      if (name === 'NotReadableError' || name === 'AbortError') return 'The input is busy or the system blocked it. Close apps using it (calls, recorders), check your computer’s microphone privacy setting, then tap Connect again.';
      return 'Couldn’t open the input: ' + ((e && e.message) || name || 'unknown error');
    }
    async function connectInput(id) {
      const st = $('input-status'), cb = $('input-connect');
      st.textContent = 'Asking for the microphone… Allow it when your browser asks.';
      cb.disabled = true;
      const slow = setTimeout(() => {
        st.textContent = 'Still waiting for permission. On a computer, look for a microphone prompt by the address bar. On a phone, look for a popup.';
      }, 4000);
      try { await Input.connect(id); await fillDevices(); st.textContent = ''; refreshPerm(); }
      catch (e) { st.textContent = inputError(e); }
      finally { clearTimeout(slow); cb.disabled = false; }
      update();
      if (!meterRaf) meter();
    }
    $('input-connect').addEventListener('click', () => {
      if (Input.connected()) { if (arec) arec = null; Input.disconnect(); store.set('inputWanted', false); $('input-status').textContent = ''; update(); refreshPerm(); }
      else connectInput();
    });

    /* ---- "Record audio from": pick the input every time you record (unless you said not to ask) ---- */
    const recDlg = $('rec-dialog');
    let skipAsk = store.get('recSkip', false) === true, recRaf = 0, recPct = 0;
    async function renderChooser() {
      const box = $('rec-devices'), cur = Input.connected() ? Input.deviceId() : '';
      const list = (await Input.devices()).filter(d => d.deviceId !== 'communications'); // Windows' duplicate entry
      box.replaceChildren(...list.map((d, i) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'rec-dev';
        b.textContent = d.label || (Input.connected() ? 'Input ' + (i + 1) : 'Input ' + (i + 1) + ' (allow the microphone to see its name)');
        b.setAttribute('aria-pressed', String(Boolean(cur) && d.deviceId === cur));
        b.onclick = async () => { await connectInput(d.deviceId); renderChooser(); };
        return b;
      }));
      if (!list.length) box.textContent = 'No audio inputs found. Plug in your interface or mic.';
      $('rec-perm').textContent = Input.connected() ? '' : $('input-status').textContent;
      $('rec-go').disabled = !Input.connected();
    }
    function recMeter() {
      const pk = Input.level(), db = pk > 0 ? 20 * Math.log10(pk) : -100;
      recPct = Math.max(Math.max(0, Math.min(100, (db + 60) / 60 * 100)), recPct - 1.5);
      $('rec-level').style.width = Math.round(recPct) + '%';
      recRaf = recDlg.open ? requestAnimationFrame(recMeter) : 0;
    }
    async function openChooser(tried) {
      if (state === 'record' || (state === 'count' && firstTake)) { $('room-notice').textContent = 'Finish the pad take first, then record audio.'; return; }
      $('rec-skip').checked = skipAsk;
      if (!recDlg.open) recDlg.showModal();
      await renderChooser();
      if (!Input.connected() && !tried) { $('rec-perm').textContent = 'Asking for the microphone… Allow it when your browser asks.'; await connectInput(); await renderChooser(); }
      if (!recRaf) recMeter();
    }
    $('rec-go').addEventListener('click', () => {
      skipAsk = $('rec-skip').checked; store.set('recSkip', skipAsk);
      recDlg.close(); app.enable(); recordAudio(true);
    });
    $('rec-cancel').addEventListener('click', () => recDlg.close());
    recDlg.querySelector('.close').addEventListener('click', () => recDlg.close());
    recDlg.addEventListener('close', () => { cancelAnimationFrame(recRaf); recRaf = 0; });

    /* ---- microphone permission: ask once, then the input is ready whenever you hit Record ---- */
    async function refreshPerm() {
      const st = await Input.permission(), box = $('mic-perm'), txt = $('mic-perm-text');
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      box.dataset.state = st;
      txt.textContent = st === 'granted'
        ? 'Microphone allowed on this device.' + (ios ? ' To skip Safari asking again next visit: tap aA → Website Settings → Microphone → Allow.' : '')
        : st === 'denied' ? inputError({ name: 'NotAllowedError' })
        : 'Microphone not allowed yet. Allow it once, and the input is ready whenever you hit Record.';
      $('mic-allow').hidden = st === 'granted' || st === 'denied' || Input.connected();
    }
    $('mic-allow').addEventListener('click', async () => { await connectInput(); refreshPerm(); });
    Input.onPermission(() => { refreshPerm(); renderChooser(); });
    refreshPerm();
    // You've allowed it and used an input before: reconnect quietly so Record works straight away.
    Input.permission().then(st => {
      if (st === 'granted' && store.get('inputWanted', false) === true && !Input.connected()) connectInput().then(refreshPerm);
    });
    $('input-device').addEventListener('change', e => connectInput(e.target.value));
    document.querySelectorAll('#lv-input [data-monitor]').forEach(b => b.addEventListener('click', () => { Input.setMonitor(b.dataset.monitor === '1'); update(); }));
    document.querySelectorAll('#lv-input [data-takeclick]').forEach(b => b.addEventListener('click', () => {
      takeClick = b.dataset.takeclick === '1'; store.set('takeClick', takeClick); update();
    }));
    document.querySelectorAll('#lv-input [data-aec]').forEach(b => b.addEventListener('click', () => {
      const on = b.dataset.aec === '1';
      if (on === Input.aec()) return;
      Input.setAec(on); update();
      if (Input.connected() && !arec) connectInput(Input.deviceId()); // reopen the input with the new setting
    }));
    $('input-nudge').value = String(Math.round(nudge * 1000));
    $('input-boost').value = String(Input.boost());
    $('input-boost').addEventListener('change', e => Input.setBoost(+e.target.value));
    $('input-nudge').addEventListener('change', e => { nudge = +e.target.value / 1000; store.set('inputNudge', +e.target.value); });
    function setRecSrc(src) {
      if (audioTake()) return; // not mid-take
      recSrc = src; store.set('makeRecSrc', src);
      $('room-notice').textContent = src === 'audio' ? '● Record now records your instrument' + (Input.connected() ? ' (' + (Input.label() || 'your input') + ').' : '. Connecting your input…') : '● Record now records the keys and pads.';
      if (src === 'audio' && !Input.connected()) connectInput().then(() => { if (Input.connected()) $('room-notice').textContent = '● Record now records your instrument (' + (Input.label() || 'your input') + ').'; update(); });
      update();
    }
    $('input-rec').addEventListener('click', () => { app.enable(); setRecSrc(recSrc === 'audio' ? 'pads' : 'audio'); });
    $('sing-rec').addEventListener('click', () => { app.enable(); recordSing(); });
    $('sing-finish').addEventListener('click', () => { if (arec && arec.sing && arec.live) recordSing(); });
    $('sing-cancel').addEventListener('click', () => { if (arec && arec.sing) { arec = null; Input.capture(false); $('room-notice').textContent = 'Singing cancelled.'; update(); } });
    $('loop-audio').addEventListener('click', () => { app.enable(); recordAudio(); });
    $('lv-input').addEventListener('toggle', () => { if ($('lv-input').open && Input.connected() && !meterRaf) meter(); });
    $('lv-slower').addEventListener('click', () => app.metro.nudge(-5));
    $('lv-faster').addEventListener('click', () => app.metro.nudge(5));

    btn.addEventListener('click', () => app.View.show(app.View.is('looper') ? 'pads' : 'looper'));
    const recMain = () => (recSrc === 'audio' ? recordAudio() : layers.length ? overdubToggle() : record());
    mainRec.addEventListener('click', () => { app.enable(); recMain(); });
    mainPlay.addEventListener('click', () => { app.enable(); state === 'stopped' ? play(startBeat()) : stop(); });
    recBtn.addEventListener('click', () => { app.enable(); overdubToggle(); });
    playBtn.addEventListener('click', () => { app.enable(); state === 'stopped' ? play() : stop(); });
    $('loop-undo').addEventListener('click', undo);
    $('loop-redo').addEventListener('click', redo);
    document.addEventListener('keydown', e => { // ⌘Z / Ctrl+Z undo, ⇧⌘Z / Ctrl+Y redo
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.target.closest?.('input,select,textarea')) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); }
    });
    $('loop-clear').addEventListener('click', async () => { if (!layers.length || await askYes('Clear all ' + layers.length + ' tracks? (⌘Z brings them back.)', { yes: 'Clear', danger: true })) clear(); });
    document.querySelectorAll('[data-pbars]').forEach(b => b.addEventListener('click', () => {
      const n = +b.dataset.pbars; if (!okBars(n) || busy()) return;
      const was = bars; recBars = n; fit(); persist(bars !== was); update(); // only a change to the loop's length is an edit
    }));
    /* ---- Make's timeline: the play line follows the mouse while stopped (Play starts there); click the ruler to set
     * where Play starts; drag along it to mark a section that repeats (× or Esc plays the whole loop again). ---- */
    let mkCursor = null, mkDrag = null;
    const startBeat = () => (app.View.is('looper') && !range && mkCursor !== null ? mkCursor : 0);
    function applyRange(r) {
      const L = len();
      const next = r && r.b - r.a >= 0.05 ? { a: Math.max(0, Math.min(L - 0.05, r.a)), b: Math.min(L, r.b) } : null;
      if (!next && !range) return;
      if (next && range && Math.abs(next.a - range.a) < 1e-6 && Math.abs(next.b - range.b) < 1e-6) return;
      range = next;
      if (state === 'play' && !overdub && !arec) { halt(); run(false); state = 'play'; }
      update(); paintRuler(); drawView();
    }
    {
      const tl = $('lv-timeline'), rul = $('lv-ruler');
      const beatAt = x => { const r = rul.getBoundingClientRect(); return Math.max(0, Math.min(len(), (x - r.left) / r.width * len())); };
      const fine = b => Math.max(0, Math.min(len() - 0.25, Math.round(b * 4) / 4)); // the play line: on sixteenths
      tl.addEventListener('pointermove', ev => {
        if (mkDrag) { // marking a section
          const b = beatAt(ev.clientX);
          if (!mkDrag.live && Math.abs(ev.clientX - mkDrag.x0) < 5) return;
          mkDrag.live = true;
          const lo = Math.floor(Math.min(mkDrag.a0, b)), hi = Math.max(lo + 1, Math.ceil(Math.max(mkDrag.a0, b))); // whole beats, at least one
          const prev = range; range = { a: lo, b: Math.min(len(), hi) }; paintRuler(); range = prev; mkDrag.r = { a: lo, b: Math.min(len(), hi) };
          return;
        }
        // (hovering no longer moves where Play starts: only a click on the ruler does, and Home goes back to bar 1)
      });
      document.addEventListener('keydown', ev => {
        if (ev.key !== 'Home' || !app.View.is('looper') || document.querySelector('dialog[open]') || ev.target.closest?.('input,select,textarea')) return;
        ev.preventDefault(); mkCursor = null; if (range) applyRange(null);
        if (state === 'play' && !overdub && !arec) { halt(); run(false, 0); state = 'play'; update(); }
        drawView(); paintRuler(); $('room-notice').textContent = 'Back to bar 1';
      });
      rul.addEventListener('pointerdown', ev => {
        if (ev.button !== 0 || busy()) return;
        ev.preventDefault(); try { rul.setPointerCapture(ev.pointerId); } catch {}
        mkDrag = { x0: ev.clientX, a0: beatAt(ev.clientX), live: false, r: null };
      });
      const up = ev => {
        if (!mkDrag) return;
        const d = mkDrag; mkDrag = null;
        if (d.live && d.r) { applyRange(d.r); mkCursor = null; return; }
        // a click: Play starts here (playing: jump there now)
        mkCursor = fine(d.a0);
        if (range && (mkCursor < range.a || mkCursor >= range.b)) applyRange(null);
        if (state === 'play' && !overdub && !arec) { halt(); run(false, mkCursor); state = 'play'; update(); }
        drawView(); paintRuler();
      };
      rul.addEventListener('pointerup', up); rul.addEventListener('pointercancel', () => { mkDrag = null; paintRuler(); });
      $('lv-range-x').addEventListener('click', () => applyRange(null));
      document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && range && app.View.is('looper') && !document.querySelector('dialog[open]')) { ev.preventDefault(); applyRange(null); } });
    }
    // Bars: how long the next recording is. Tracks you already have keep their own length (and repeat to fill the loop).
    dialog.querySelectorAll('[data-bars]').forEach(b => b.addEventListener('click', () => {
      const n = +b.dataset.bars; if (!okBars(n) || busy()) return;
      const was = bars; recBars = n; fit(); persist(bars !== was); update(); // only a change to the loop's length is an edit
    }));
    // From the note editor: change one track's length. Longer repeats its notes into the new bars (ready to change); shorter cuts the end.
    function setLayerBars(id, n) {
      const l = layers.find(x => x.id === id); if (!l || l.kind === 'audio' || !okBars(n) || busy()) return;
      const T = lenOf(l), N = n * 4;
      if (N > T) { const add = []; for (let o = T; o < N - 1e-6; o += T) for (const e of l.events) add.push({ ...e, b: +(e.b + o).toFixed(4) }); l.events = [...l.events, ...add].sort((x, y) => x.b - y.b); }
      else l.events = l.events.filter(e => e.b < N - 1e-6).map(e => (e.d !== undefined ? { ...e, d: Math.min(e.d, N - e.b) } : e));
      l.bars = n; fit(); persist(); update();
    }
    dialog.querySelectorAll('[data-quant]').forEach(b => b.addEventListener('click', () => { quant = +b.dataset.quant; persist(); update(); }));
    dialog.querySelectorAll('[data-click]').forEach(b => b.addEventListener('click', () => setClick(b.dataset.click === '1')));
    function setClick(on) { clickOn = Boolean(on); persist(false); update(); app.metro?.paint?.(); } // the one click setting (the Metronome button too)
    // another tab: playing stops, but a take that's recording carries on (switching to read a chord chart mustn't lose it)
    document.addEventListener('visibilitychange', () => { if (document.hidden && state !== 'stopped' && !recBusy()) stop(); });

    /* ---- saved loops: copy the loop out to the library, and back in ---- */
    const busy = () => state === 'record' || state === 'count' || overdub || odAt !== null || Boolean(arec);
    // Everything needed to rebuild this loop: tracks with mute, solo and volume, tempo, bars, snap, and each take's audio.
    async function snapshot() {
      const audio = new Map(), tracks = [];
      for (const l of layers) {
        if (l.kind === 'audio') {
          const pcm = l.pcm || await AudioStore.get(l.aid);
          if (!(pcm instanceof Float32Array) || !pcm.length) throw new Error('“' + l.name + '” hasn’t finished loading. Try again in a moment.');
          audio.set(l.aid, pcm);
          tracks.push({ kind: 'audio', aid: l.aid, bpm: l.bpm || audioBpm || loopTempo(), name: l.name, muted: l.muted, solo: Boolean(l.solo), vol: volOf(l), mix: { ...l.mix }, sr: l.sr || ctx()?.sampleRate || 48000, len: pcm.length, bars: lenOf(l) / 4 });
        } else tracks.push({ kind: 'beat', name: l.name, muted: l.muted, solo: Boolean(l.solo), vol: volOf(l), mix: { ...l.mix }, bars: lenOf(l) / 4,
          events: l.events.map(e => { const o = { b: e.b, r: e.r, k: e.k, n: e.n }; if (e.d !== undefined) o.d = e.d; if (e.v > 0) o.v = e.v; return o; }) });
      }
      return { loop: { bars, recBars, quant, bpm: loopTempo(), audioBpm: audioBpm || null, tracks }, audio };
    }
    // Replace the working loop with a saved one. Audio gets fresh ids, so the library copy and the working copy never share storage.
    function restore(loop, audio, from) {
      stop();
      layers.forEach(l => { dropAudio(l); Engine.dropStrip(chOf(l)); }); layers = [];
      audioBpm = null; Engine.panic('loop');
      bars = [1, 2, 4, 8].includes(loop.bars) ? loop.bars : 2;
      quant = [0, 2, 4].includes(loop.quant) ? loop.quant : quant;
      const hasAudio = loop.tracks.some(t => t && t.kind === 'audio' && audio.get(t.aid));
      const bpm = Number(loop.bpm > 0 ? loop.bpm : loop.audioBpm); // the loop's own tempo; its recordings are fitted to it
      if (Number.isFinite(bpm) && bpm > 0) app.metro.set(bpm); // also tells a linked partner the new tempo
      for (const t of loop.tracks) {
        if (!t) continue;
        const vol = Number.isFinite(t.vol) ? Math.max(0, Math.min(1, t.vol)) : 1;
        let l = null;
        if (t.kind === 'audio') {
          const pcm = audio.get(t.aid);
          if (!(pcm instanceof Float32Array) || !pcm.length) continue;
          const aid = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          l = audioLayer(aid, String(t.name || 'Audio').slice(0, 60), Boolean(t.muted), +t.sr || ctx()?.sampleRate || 48000, pcm, vol, t.mix);
          l.bpm = +t.bpm > 0 ? +t.bpm : Number(loop.audioBpm) > 0 ? Number(loop.audioBpm) : bpm;
          AudioStore.put(aid, pcm);
        } else if (Array.isArray(t.events)) {
          const events = t.events.filter(okEvent).map(e => ({ b: e.b, r: e.r, k: e.k, n: e.n, ...(Number.isFinite(e.d) ? { d: e.d } : {}), ...(e.v > 0 ? { v: e.v } : {}) }));
          if (!events.length) continue;
          l = makeLayer(events, Boolean(t.muted), vol, t.mix);
        }
        if (!l) continue;
        l.solo = Boolean(t.solo);
        l.bars = okBars(t.bars) && t.bars <= bars ? t.bars : bars; // older loops: every track is the loop's length
        layers.push(l);
      }
      recBars = okBars(loop.recBars) ? loop.recBars : bars; fit();
      if (layers.some(l => l.kind === 'audio')) audioBpm = Number(loop.audioBpm) > 0 ? Number(loop.audioBpm) : app.metro.tempo();
      saved = from ? { id: from.id, name: from.name } : null;
      dirty = false; persist(false); remember();
      update(); // sends the new track list to a linked partner
      for (const l of layers) if (l.kind === 'audio') app.partner?.audioShare(l); // and the audio, ready for when the loop plays
      return layers.length;
    }
    past.push(snap()); // the loop as it opened: the first step undo can return to
    update();
    return {
      noteOn, noteOff, state: () => state, layers: () => layers,
      // Space (and Play) only ever plays or stops; recording is Enter (or ● Record)
      togglePlay() { if (state !== 'stopped') stop(); else if (layers.length) play(startBeat()); else $('room-notice').textContent = 'Nothing to play yet: press Enter (or ● Record) to record.'; },
      rec() { recMain(); },
      recSrc: () => recSrc,
      toggleLayer(n) { const l = layers[n]; if (l) setMuted(l.id, !l.muted); },
      recAudio: () => recordAudio(),
      recSing: () => recordSing(),
      singing: () => Boolean(arec && arec.sing && arec.live), // Enter finishes a Sing take
      playFrom: b => play(b), // start playing at a beat (from the note editor's cursor)
      setClick, clickOn: () => clickOn,
      audioLayers: () => layers.filter(l => l.kind === 'audio' && l.pcm),
      refresh: () => update(),
      setLayerMuted: (id, m) => setMuted(id, m),
      layerById: id => layers.find(l => l.id === id),
      beats: () => len(),
      setLayerEvents(id, events) { // from the note editor
        const l = layers.find(x => x.id === id); if (!l || l.kind === 'audio') return;
        l.events = events.filter(okEvent); if (l.events.length) l.name = nameFor(l.events);
        if (state !== 'stopped') { const ch = chOf(l); Engine.hush(c => c === ch, true); refill(l); } // the rest of the loop plays on untouched
        persist(); update();
      },
      removeLayerById: id => removeLayer(id), duplicateLayer: id => dupLayer(id),
      // From the take editor: swap a take's audio (it gets a new id, so sync uploads the new version), or add a new take.
      replaceAudio(id, pcm) {
        const l = layers.find(x => x.id === id); if (!l || l.kind !== 'audio') return;
        const aid = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        AudioStore.del(l.aid); app.partner?.audioStop(l.aid);
        stopAudio(l); l.aid = aid; l.pcm = pcm; l.buf = null; l.peaks = null;
        AudioStore.put(aid, pcm); app.partner?.audioShare(l);
        persist(); update();
      },
      batch(fn) { batching++; try { fn(); } finally { batching--; } remember(); }, // several changes, one undo step
      addNotes(events, name) { // a new pad/keys track, from Compose
        const l = makeLayer(events.filter(okEvent));
        if (!l.events.length) return null;
        if (name) l.name = name;
        layers.push(l); persist(); update();
        return l.id;
      },
      setBars(n) { if (okBars(n) && !busy()) { recBars = n; fit(); persist(false); update(); } },
      setLayerLength(id, n) { const l = layers.find(x => x.id === id); if (l && okBars(n)) { l.bars = n; fit(); } }, // the note editor sets the notes itself
      setLayerBars, barsOf: id => { const l = layers.find(x => x.id === id); return l ? lenOf(l) / 4 : bars; },
      addAudio(name, pcm, sr, vol = 1, afterId) {
        const aid = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const l = audioLayer(aid, String(name).slice(0, 60), false, sr, pcm, vol);
        const at = layers.findIndex(x => x.id === afterId);
        layers.splice(at >= 0 ? at + 1 : layers.length, 0, l);
        AudioStore.put(aid, pcm); app.partner?.audioShare(l);
        persist(); update();
        return l.id;
      },
      setLayerSolo: id => setSolo(id),
      setLayerMix(id, patch, save) { // from the Mixer
        const l = layers.find(x => x.id === id); if (!l) return;
        l.mix = cleanMix({ ...l.mix, ...patch }); Engine.setStrip(chOf(l), l.mix); l.stripped = true;
        if (save) persist();
      },
      channelOf: l => chOf(l), setLayerVol: (id, v, save) => setVol(id, v, save), audibleLayer: l => audible(l),
      tempoLocked: () => recBusy(), // while anything records (a take's timing is set when it starts)
      audition(id, only = true) {
        if (audition === id && (id == null || auditionOnly === only)) return;
        const was = new Set(layers.filter(audible).map(l => l.id));
        audition = id; auditionOnly = only;
        // quiet only the tracks you stop hearing; tracks that start sounding come in at once
        const off = new Set(layers.filter(l => was.has(l.id) && !audible(l)).map(chOf));
        if (off.size) Engine.hush(c => off.has(c));
        for (const l of layers) if (l.kind === 'audio' && !audible(l)) stopAudio(l);
        if (state !== 'stopped') for (const l of layers) if (!was.has(l.id) && audible(l) && l.kind !== 'audio') refill(l);
        update();
      },
      position() { // where the loop is, in beats, or null when stopped
        const c = ctx(); if (!c || state === 'stopped') return null;
        const b = (c.currentTime - origin) / period; return b < 0 ? null : loopBeat(b);
      },
      // Loop just a section (from the note editor), or the whole loop again with null. Playing jumps to its start.
      setRange: r => applyRange(r),
      range: () => range,
      busy, snapshot, restore,
      capturing: () => Boolean(take) && (state === 'record' || state === 'count' || overdub), // hits played now go into a take
      newLoop() { restore({ bars, quant, tracks: [] }, new Map(), null); },
      /* ---- a loop shared in a room ---- */
      sharedState() {
        known = new Set(layers.map(l => l.sid)); // your partner has seen these
        return { bars, recBars, quant, bpm: loopTempo(), audioBpm: audioBpm || null, layers: layers.map(l => (l.kind === 'audio'
          ? { sid: l.sid, kind: 'audio', aid: l.aid, bpm: l.bpm || audioBpm || loopTempo(), name: l.name, muted: Boolean(l.muted), solo: Boolean(l.solo), vol: volOf(l), sr: l.sr, mix: l.mix, bars: lenOf(l) / 4 }
          : { sid: l.sid, bars: lenOf(l) / 4, name: l.name, muted: Boolean(l.muted), solo: Boolean(l.solo), vol: volOf(l), mix: l.mix, events: l.events.map(e => ({ b: e.b, r: e.r, k: e.k, n: e.n, ...(e.d !== undefined ? { d: e.d } : {}), ...(e.v > 0 ? { v: e.v } : {}) })) })) };
      },
      // the partner's version of the loop, applied in place: playback carries on
      applyShared(s) {
        if (!s || !Array.isArray(s.layers)) return;
        if (recBusy()) { heldShared = s; return; } // someone changed the loop while you're recording: it waits for your take
        applyingRemote = true;
        try {
          if ([1, 2, 4, 8].includes(s.bars)) bars = s.bars;
          if ([0, 2, 4].includes(s.quant)) quant = s.quant;
          const bySid = new Map(layers.map(l => [l.sid, l])), next = [];
          for (const t of s.layers.slice(0, 64)) {
            if (!t || typeof t.sid !== 'string') continue;
            let l = bySid.get(t.sid);
            const vol = Number.isFinite(t.vol) ? Math.max(0, Math.min(1, t.vol)) : 1;
            if (t.kind === 'audio') {
              if (typeof t.aid !== 'string') continue;
              if (!l || l.kind !== 'audio' || l.aid !== t.aid) {
                const pcm = l?.aid === t.aid ? l.pcm : app.partner?.pcmOf?.(t.aid) || null;
                l = audioLayer(t.aid, 'Audio', false, +t.sr || ctx()?.sampleRate || 48000, pcm, vol, t.mix); l.sid = t.sid;
                l.bpm = +t.bpm > 0 ? +t.bpm : Number(s.audioBpm) > 0 ? Number(s.audioBpm) : Number(s.bpm) || 0;
                if (pcm) AudioStore.put(t.aid, pcm);
              }
            } else {
              const events = (Array.isArray(t.events) ? t.events : []).filter(okEvent).map(e => ({ b: e.b, r: e.r, k: e.k, n: e.n, ...(Number.isFinite(e.d) ? { d: e.d } : {}), ...(e.v > 0 ? { v: e.v } : {}) }));
              if (!events.length) continue;
              if (!l || l.kind === 'audio') { l = makeLayer(events, false, vol, t.mix); l.sid = t.sid; } else l.events = events;
            }
            l.bars = okBars(t.bars) ? t.bars : (okBars(s.bars) ? s.bars : bars);
            l.name = String(t.name || l.name).slice(0, 60); l.muted = Boolean(t.muted); l.solo = Boolean(t.solo); l.vol = vol;
            const mix = cleanMix(t.mix); if (JSON.stringify(mix) !== JSON.stringify(l.mix)) { l.mix = mix; l.stripped = false; }
            next.push(l);
          }
          // Tracks made here that your partner hasn't seen yet (you both finished a take at once): keep them, and send them on
          const fromThem = new Set(s.layers.map(t => t?.sid)), mine = layers.filter(l => !fromThem.has(l.sid) && !known.has(l.sid));
          next.push(...mine); keepMine = mine.length > 0;
          for (const l of layers) if (!next.includes(l)) { stopAudio(l); Engine.dropStrip(chOf(l)); }
          layers = next; for (const sid of fromThem) known.add(sid);
          if (okBars(s.recBars)) recBars = s.recBars;
          fit();
          audioBpm = layers.some(l => l.kind === 'audio') && Number(s.audioBpm) > 0 ? Number(s.audioBpm) : null;
          if (Number(s.bpm) > 0 && Math.abs(app.metro.tempo() - s.bpm) > 0.01) app.metro.set(Number(s.bpm));
          dirty = true; persist(false); update();
        } finally { applyingRemote = false; }
        if (keepMine) app.partner?.loopChanged?.();
      },
      // your partner's take: its count-in starts (at: beat 1 on our clock, ms; null = they cancelled)
      remoteCount(at, dur) {
        remote = at == null ? null : { at, until: at + Math.max(0, dur || 0) };
        if (state !== 'stopped' && !raf) raf = requestAnimationFrame(draw);
        beatKey = '';
      },
      // a take's audio arrived from the partner
      fillAudio(aid, pcm) {
        let hit = false;
        for (const l of layers) if (l.kind === 'audio' && l.aid === aid && !l.pcm) { l.pcm = pcm; l.buf = null; hit = true; }
        if (hit) { AudioStore.put(aid, pcm); update(); }
      },
      // the partner pressed play (or record): start here on the same beat. at = when beat 1 falls, on our clock (ms)
      joinAt(at) {
        const c = ctx();
        if (!c || c.state !== 'running') { pendingAt = at; app.partner?.needSound?.(); return; } // starts the moment this page has sound
        if (busy()) return;
        remoteTransport = true;
        try {
          if (app.song?.playing()) app.song.stop();
          Engine.unlock(); Click.stop(); halt();
          period = 60 / loopTempo(); Engine.setDelayTime(period * 0.75);
          origin = c.currentTime + (at - Date.now()) / 1000; syncAt = at;
          cursor = Math.max(-4, Math.floor((c.currentTime - origin) / period));
          state = 'play'; overdub = false; firstTake = false; take = null;
          queued = new Map(layers.filter(l => l.kind !== 'audio').map(l => [l.id, lineOf(l)])); changed = false;
          timer = setInterval(tick, 25); tick();
          if (!raf) raf = requestAnimationFrame(draw);
          update();
        } finally { remoteTransport = false; }
      },
      remoteStop() { pendingAt = null; if (state === 'stopped' || busy()) return; remoteTransport = true; try { stop(); } finally { remoteTransport = false; } },
      saved: () => saved, dirty: () => dirty && layers.length > 0,
      markSaved(s) { saved = s ? { id: s.id, name: s.name } : null; dirty = false; persist(false); },
      // The library changed a loop this one came from: follow a rename, or become unsaved if it was deleted.
      libraryChanged(id, name) {
        if (!saved || saved.id !== id) return;
        if (name == null) { saved = null; dirty = true; } else saved.name = name;
        persist(false);
      },
      onView(v) {
        if (v === 'record') { if (Input.connected() && !meterRaf) meter(); return; }
        if (v !== 'looper') { cancelAnimationFrame(meterRaf); meterRaf = 0; return; }
        renderTracks();
      }
    };
  })();
}
