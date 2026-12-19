import { LoopSync } from '../net/loop-sync.js';
import { askYes } from '../lib/ask.js';
import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { Input } from '../audio/input.js';
import { AudioStore } from '../audio/audio-store.js';
import { LoopLibrary, newId } from '../audio/loop-library.js';
import { detect as pitchDetect, PITCH_HOP } from '../audio/pitch.js';
import { makeAmp, AMP_PRESETS, AMP_KNOBS } from '../audio/amp.js';
import { levelTake } from '../audio/level.js';
import { stretchPairAsync } from '../audio/stretch.js';
import { findTempoFromNotes } from '../audio/tempo.js';
import { pitchAsync, transposeAsync, findTempoAsync, notesAsync } from '../audio/heavy.js';
import { readMidi } from '../audio/midi-file.js';
import { detect as hzOf } from './record.js';
import { app } from './app.js';

/* ================= Song: an arrangement of tracks and blocks, at one tempo =================
 * song = { id, name, bpm, tracks, markers }
 *   track  = { id, name, kind: 'notes'|'audio', role, sound, vol, pan, muted, solo, armed, mix, regions }
 *   region = { id, start, len }                       in beats, on the bar grid
 *     notes: + { loopLen, offset, events: [{ b, r, k, n, d }] }   the pattern repeats every loopLen beats
 *     audio: + { aid, sr, offset }                                 the take repeats every take-length seconds
 *     both:  + { fin, fout } (beats), muted, gain
 *   marker = { at (beats), name }                     section names along the top
 * Everything follows the song's tempo. A recording remembers the tempo it was recorded at (r.bpm); played at another
 * tempo it's time-stretched (same pitch), from the original, which is kept. Its offset stays in the take's own seconds.
 * Saved in the library as { kind: 'song', v: 2, bpm, arr: tracks, markers, tracks: [the audio takes] }:
 * the flat `tracks` list is what saving and cloud sync read to keep each take's audio.
 */
const ORDER = ['Intro', 'Verse', 'Chorus', 'Verse', 'Chorus', 'Bridge', 'Chorus', 'Outro'];
const COLORS = { drums: '#D9BC8C', synth: '#B9A6C9', bass: '#8FB4D9', audio: '#E2A27E' };

export function initSong() {
  app.song = (() => {
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const panel = $('song-panel'), grid = $('arr-grid'), scroller = $('arr'), status = $('song-status');
    const playBtn = $('song-play'), recBtn = $('song-rec'), timeEl = $('song-time'), pos = $('song-pos'), nameIn = $('song-title'), saveBtn = $('song-save');
    const fad = v => v * v;
    const clock = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
    const say = (m, err) => { status.textContent = m || ''; status.dataset.err = err ? '1' : '0'; };
    const tempoOf = l => l.bpm || l.audioBpm || 90; // a loop's tempo (its recordings are fitted to it)
    const copyEv = e => ({ b: e.b, r: e.r, k: e.k, n: e.n, ...(Number.isFinite(e.d) ? { d: e.d } : {}), ...(e.v > 0 && e.v <= 127 ? { v: Math.round(e.v) } : {}) }); // v: how hard (1–127; none = 105)

    /* ---- state ---- */
    /* ---- Time signature: beats are quarter notes everywhere; bpb() = how many to a bar (3/4 = 3, 6/8 = 3, 7/8 = 3.5),
     * unit() = the beat that's counted and clicked (a quarter, or an eighth in /8 times). Make's loops are in 4/4. ---- */
    const METERS = ['2/4', '3/4', '4/4', '5/4', '6/4', '5/8', '6/8', '7/8', '9/8', '12/8'];
    const meterOf = m => { const [n, d] = String(m || '4/4').split('/').map(Number); return { bar: n * 4 / d, unit: 4 / d, n, d }; };
    const bpb = () => meterOf(song.meter).bar, unit = () => meterOf(song.meter).unit;
    const blank = () => ({ id: null, name: 'Untitled song', bpm: Math.round(app.metro?.tempo?.() || 100), meter: '4/4', tracks: [], markers: [], pins: [] });
    let song = blank(), dirty = false;
    const pcms = new Map(); // aid -> Float32Array
    let ppb = store.get('arrZoom', 22); // pixels per beat
    // Snap: 0 = Smart (finer as you zoom in: about one grid line every 8 px), -1 = Off (anywhere), else a step in beats.
    // Hold ⌘ (Ctrl) while you drag, or ⌘-click to cut, to go off the grid for that move.
    let snap = store.get('arrSnap2', null) ?? 0; if (![0, -1, 4, 1, 0.5, 0.25].includes(+snap)) snap = 0; snap = +snap;
    let freeNow = false;
    let startAt = 0; // beats: where Play and Record start
    let sel = null; // { t, r } the selected block (the one the block tools show)
    let picked = new Set();
    const knownT = new Set(), knownR = new Set(); let keepMine = false; // tracks and blocks your partner has seen // every selected block (a box, Shift-click, ⌘A, or a whole loop's group)
    let src = store.get('songSrc', Input.connected() ? 'audio' : 'pads') === 'pads' ? 'pads' : 'audio';
    let clickOn = store.get('songClick', true) !== false, keysOpen = false;
    let hist = [], fut = [], base = '';

    // a recorded take played through the amp (rendered from the original, which is kept)
    function cleanAmp(a) {
      const o = { on: true, cab: ['guitar', 'bass', 'open'].includes(a.cab) ? a.cab : 'guitar' };
      for (const [k] of AMP_KNOBS) o[k] = Math.max(0, Math.min(10, Number.isFinite(+a[k]) ? +a[k] : AMP_PRESETS.clean[k]));
      return o;
    }
    const cleanEdits = a => (Array.isArray(a) ? a : []).filter(e => e && Number.isFinite(e.a) && Number.isFinite(e.b) && ((Number.isFinite(e.d) && e.d) || e.dr > 0)).map(e => ({ a: +e.a, b: +e.b, d: Math.max(-24, Math.min(24, Math.round((+e.d || 0) * 100) / 100)), ...(e.dr > 0 ? { dr: Math.min(1, +e.dr) } : {}) }));
    // a block's takes: set = which recording session they belong to, tk = the one it plays
    function cleanTakes(t, r, bpm) {
      const takes = (Array.isArray(r.takes) ? r.takes : []).filter(k => k && k.id && (t.kind === 'audio' ? k.aid : Array.isArray(k.events))).map((k, i) => ({ id: String(k.id), no: +k.no || i + 1,
        ...(t.kind === 'audio' ? { aid: String(k.aid), sr: +k.sr || 48000, bpm: +k.bpm > 0 ? +k.bpm : bpm, ...(+k.play > 0 ? { play: +k.play } : {}), ...(k.ed?.length ? { ed: cleanEdits(k.ed) } : {}) }
          : { loopLen: +k.loopLen > 0 ? +k.loopLen : r.len, events: k.events.filter(e => e && Number.isFinite(e.b) && Number.isInteger(e.n)).map(copyEv), ...(+k.q > 0 ? { q: +k.q } : {}) }) }));
      return takes.length > 1 && takes.some(k => k.id === r.tk) ? { takes, tk: String(r.tk), set: String(r.set || takes[0].id) } : {};
    }
    function cleanSong(x) {
      const s = blank();
      if (!x || typeof x !== 'object') return s;
      s.id = typeof x.id === 'string' ? x.id : null; s.name = String(x.name || 'Untitled song').slice(0, 60);
      s.bpm = Math.max(40, Math.min(240, Math.round(+x.bpm || s.bpm)));
      s.meter = METERS.includes(x.meter) ? x.meter : '4/4';
      s.markers = (Array.isArray(x.markers) ? x.markers : []).filter(m => m && Number.isFinite(m.at)).map(m => ({ at: Math.max(0, m.at), name: String(m.name || 'Part').slice(0, 30) }));
      s.pins = (Array.isArray(x.pins) ? x.pins : []).filter(m => m && Number.isFinite(m.at)).map(m => ({ id: String(m.id || newId()), at: Math.max(0, m.at), text: String(m.text || '').slice(0, 80) }));
      s.tracks = (Array.isArray(x.tracks) ? x.tracks : []).filter(t => t && (t.kind === 'notes' || t.kind === 'audio')).map(t => ({
        id: String(t.id || newId()), name: String(t.name || 'Track').slice(0, 40), kind: t.kind, role: t.role === 'drums' ? 'drums' : 'synth', sound: String(t.sound || ''),
        vol: Number.isFinite(t.vol) ? t.vol : 1, pan: Number.isFinite(t.pan) ? t.pan : 0, muted: t.muted === true, solo: t.solo === true, armed: t.armed === true,
        mix: t.mix && typeof t.mix === 'object' ? { ...t.mix } : {}, ...(/^#[0-9a-f]{6}$/i.test(t.color) ? { color: t.color } : {}),
        ...(t.kind === 'audio' && t.input && typeof t.input === 'object' ? { input: { id: String(t.input.id || ''), label: String(t.input.label || '').slice(0, 80), chan: ['1', '2', 'mix'].includes(t.input.chan) ? t.input.chan : '1' } } : {}),
        auto: (Array.isArray(t.auto) ? t.auto : []).filter(p => p && Number.isFinite(p.at) && Number.isFinite(p.v)).map(p => ({ at: Math.max(0, p.at), v: Math.max(0, Math.min(1.25, p.v)) })).sort((a, b) => a.at - b.at),
        ...(t.autos && typeof t.autos === 'object' ? { autos: Object.fromEntries(['pan', 'rev', 'dly', 'cut'].map(k => [k, (Array.isArray(t.autos[k]) ? t.autos[k] : []).filter(p => p && Number.isFinite(p.at) && Number.isFinite(p.v)).map(p => ({ at: Math.max(0, p.at), v: Math.max(0, Math.min(1, p.v)) })).sort((a, b) => a.at - b.at)]).filter(x => x[1].length)) } : {}),
        regions: (Array.isArray(t.regions) ? t.regions : []).filter(r => r && Number.isFinite(r.start) && r.len > 0).map(r => ({
          id: String(r.id || newId()), start: Math.max(0, r.start), len: r.len, fin: +r.fin || 0, fout: +r.fout || 0, muted: r.muted === true, gain: Number.isFinite(r.gain) ? r.gain : 1, offset: +r.offset || 0,
          ...(r.mix && typeof r.mix === 'object' && Object.keys(r.mix).length ? { mix: { ...r.mix } } : {}),
          ...(Number.isInteger(r.semi) && r.semi ? { semi: Math.max(-24, Math.min(24, r.semi)) } : {}),
          ...(r.fix && r.fix.on ? { fix: { on: true, center: Math.max(0, Math.min(1, +r.fix.center || 0)), drift: Math.max(0, Math.min(1, +r.fix.drift || 0)), snap: r.fix.snap === 'key' ? 'key' : 'note' } } : {}),
          ...(r.tune && r.tune.on ? { tune: { on: true, amount: +r.tune.amount || 0.8, speed: +r.tune.speed || 0, key: r.tune.key | 0, scale: Array.isArray(r.tune.scale) ? r.tune.scale : [0, 2, 4, 5, 7, 9, 11] } } : {}),
          ...(typeof r.src === 'string' && r.src ? { src: r.src } : {}),
          ...cleanTakes(t, r, s.bpm),
          ...(r.amp && r.amp.on ? { amp: cleanAmp(r.amp) } : {}),
          ...(Array.isArray(r.edits) && r.edits.length ? { edits: r.edits.filter(e => e && Number.isFinite(e.a) && Number.isFinite(e.b) && ((Number.isFinite(e.d) && e.d) || e.dr > 0)).map(e => ({ a: +e.a, b: +e.b, d: Math.max(-24, Math.min(24, Math.round((+e.d || 0) * 100) / 100)), ...(e.dr > 0 ? { dr: Math.min(1, +e.dr) } : {}) })) } : {}),
          ...(t.kind === 'notes' ? { loopLen: r.loopLen > 0 ? r.loopLen : r.len, events: (r.events || []).filter(e => e && Number.isFinite(e.b) && Number.isInteger(e.n)).map(copyEv), ...(+r.q > 0 && Math.abs(r.q - 1) > 1e-4 ? { q: +r.q } : {}) }
            : { aid: String(r.aid || ''), sr: +r.sr || 48000, bpm: +r.bpm > 0 ? +r.bpm : s.bpm, ...(+r.fit > 0 ? { fit: +r.fit } : {}), ...(+r.speed > 0 && Math.abs(r.speed - 1) > 1e-3 ? { speed: +r.speed } : {}), ...(+r.play > 0 ? { play: +r.play } : {}) }) })) }));
      return s;
    }
    // every recording a block refers to: what plays, its original, and its other takes
    // (stereo: the middle is kept under its id, the difference between left and right under id~s)
    const sideId = id => id + '~s', aidsOf = r => [...new Set([r.aid, r.src, ...(r.takes || []).map(k => k.aid)])].filter(Boolean).flatMap(id => [id, sideId(id)]);
    function keepAudio(id, mid, side) { pcms.set(id, mid); AudioStore.put(id, mid); if (side) { pcms.set(sideId(id), side); AudioStore.put(sideId(id), side); } }
    const snapshot = () => JSON.stringify({ bpm: song.bpm, meter: song.meter, tracks: song.tracks, markers: song.markers, pins: song.pins });
    let applyingRemote = false;
    function persist() {
      store.set('song2', { ...JSON.parse(snapshot()), id: song.id, name: song.name, dirty }); paintSave();
      if (!applyingRemote) app.partner?.songChanged?.(); // in a room: your partner gets the change
    }
    function commit() { hist.push(base); if (hist.length > 80) hist.shift(); fut = []; base = snapshot(); dirty = true; persist(); render(); if (playing && !rec) resync(); prune(); }
    // The tempo changed while playing (undo, your partner, Set the song to…): carry on from the same beat at the new speed
    function retime(oldBpm) {
      if (!playing || !(oldBpm > 0) || oldBpm === song.bpm) return;
      const c = Engine.ctx(); if (!c) return;
      const s0 = 60 / oldBpm, s1 = spb(), now = c.currentTime, beat = (now - origin) / s0;
      cursor = cursor / s0 * s1; from0 = from0 / s0 * s1; origin = now - beat * s1; setupStrips(origin);
    }
    function restore(json) { const x = cleanSong(JSON.parse(json)), was = song.bpm; song.bpm = x.bpm; song.meter = x.meter; retime(was); song.tracks = x.tracks; song.markers = x.markers; song.pins = x.pins; base = json; sel = null; picked.clear(); dirty = true; persist(); render(); if (playing && !rec) resync(true); fitAll(true); } // undo across a tempo change: recordings re-fit
    function undo() { if (!hist.length || rec) return; fut.push(snapshot()); restore(hist.pop()); paintHist(); }
    function redo() { if (!fut.length || rec) return; hist.push(snapshot()); restore(fut.pop()); paintHist(); }
    function paintHist() { $('song-undo').disabled = !hist.length; $('song-redo').disabled = !fut.length; }
    function paintSave() {
      if (document.activeElement !== nameIn) nameIn.value = song.name;
      const empty = !song.tracks.length, st = empty ? 'empty' : song.id && !dirty ? 'saved' : 'unsaved';
      saveBtn.dataset.state = st; saveBtn.textContent = st === 'saved' ? 'Saved ✓' : 'Save'; saveBtn.disabled = st !== 'unsaved';
      paintHist();
    }

    /* ---- the shape of the song ---- */
    const spb = () => 60 / song.bpm;
    const tbpm = r => (r.bpm > 0 ? r.bpm : song.bpm) / (r.speed > 0 ? r.speed : 1); // the tempo a take was recorded at (and its own speed: 2 = twice as fast)
    const tk = r => 60 / tbpm(r);                            // seconds per beat in the take itself
    const fitOf = r => tbpm(r) / song.bpm;                   // how long it plays now, against its own length (stretched)
    function takeBeats(r) { const p = pcms.get(r.src || r.aid); return p ? p.length / r.sr / tk(r) : 0; } // one pass of a take, in beats (the same at any tempo)
    const regionEnd = r => r.start + r.len;
    const songBeats = () => Math.max(0, ...song.tracks.flatMap(t => t.regions.map(regionEnd)));
    const kindOf = t => (t.kind === 'audio' ? 'audio' : t.role === 'drums' ? 'drums' : app.catalogs?.synth.find(s => s.id === t.sound)?.family === 'bass' ? 'bass' : 'synth');
    let stemOnly = null; // while exporting stems: the one track being rendered
    const audibleTrack = t => { if (stemOnly) return t === stemOnly; const solo = song.tracks.some(x => x.solo); return !t.muted && (!solo || t.solo); };
    const ch = t => 'A' + t.id;
    const hasMix = r => Boolean(r.mix && Object.keys(r.mix).length);
    const chOf = (t, r) => (hasMix(r) ? 'A' + t.id + '.' + r.id : ch(t)); // a block with its own mix gets its own channel

    /* ---- turning older songs (parts of whole loops) into tracks and blocks ---- */
    const keysOf = r => { const seen = new Map(); return r.tracks.map(t => { const n = t.name || 'Track', k = (seen.get(n) || 0) + 1; seen.set(n, k); return k > 1 ? n + ' ' + k : n; }); };
    const loopMuted = r => { const solo = r.tracks.some(x => x.solo); const ks = keysOf(r); return ks.filter((k, i) => r.tracks[i].muted || (solo && !r.tracks[i].solo)); };
    const spbOf = s => 60 / s.bpm;
    const newAid = () => 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    async function convertOld(old, pcmOf) {
      const s = blank(); s.id = old.kind === 'song' && old.id ? old.id : null; s.name = old.name || 'Untitled song';
      const loops = new Map((await LoopLibrary.list().catch(() => [])).filter(l => l.kind !== 'song').map(l => [l.id, l]));
      const secs = Array.isArray(old.sections) ? old.sections : [];
      const first = secs.map(x => loops.get(x.loopId)).find(Boolean);
      s.bpm = Math.round(first ? tempoOf(first) : s.bpm);
      const rowMute = new Set(old.rowMute || []), rowVol = old.rowVol || {};
      const find = (name, kind, role, sound, mix) => {
        let t = s.tracks.find(x => x.name === name && x.kind === kind);
        if (!t) { t = { id: newId(), name, kind, role, sound, vol: fad(Number.isFinite(rowVol[name]) ? rowVol[name] : 1), pan: mix?.pan || 0, muted: rowMute.has(name), solo: false, armed: false, mix: mix ? { ...mix } : {}, regions: [] }; s.tracks.push(t); }
        return t;
      };
      let at = 0;
      for (const sec of secs) {
        if (!loops.get(sec.loopId)) continue;
        const rec = await LoopLibrary.get(sec.loopId); if (!rec) continue;
        const L = rec.bars * 4, reps = Math.max(1, sec.reps | 0 || 1), ks = keysOf(rec), off = new Set(Array.isArray(sec.mute) ? sec.mute : loopMuted(rec));
        s.markers.push({ at, name: sec.name || 'Part' });
        const fin = (sec.fin || 0) / spbOf(s), fout = (sec.fout || 0) / spbOf(s);
        for (let i = 0; i < rec.tracks.length; i++) {
          const tr = rec.tracks[i];
          if (tr.kind === 'audio') {
            const pcm = await LoopLibrary.getAudio(rec.id, tr.aid).catch(() => null); if (!(pcm instanceof Float32Array)) continue;
            const aid = newAid(); pcms.set(aid, pcm); AudioStore.put(aid, pcm);
            find(tr.name || 'Audio', 'audio', 'synth', '', tr.mix).regions.push({ id: newId(), start: at, len: L * reps, aid, sr: tr.sr || 48000, offset: 0, fin, fout, muted: off.has(ks[i]), gain: 1 });
          } else {
            const ev = (tr.events || []).map(copyEv); if (!ev.length) continue;
            find(tr.name || 'Track', 'notes', ev[0].r === 'drums' ? 'drums' : 'synth', ev[0].k || '', tr.mix).regions.push({ id: newId(), start: at, len: L * reps, loopLen: L, offset: 0, events: ev, fin, fout, muted: off.has(ks[i]), gain: 1 });
          }
        }
        at += L * reps;
      }
      for (const t of Array.isArray(old.tracks) ? old.tracks : []) { // takes recorded over the old song (times in seconds)
        if (!t || !Number.isFinite(t.start)) continue;
        const b = t.start / spbOf(s);
        if (t.kind === 'audio' && t.aid) {
          const pcm = await pcmOf(t.aid); if (!(pcm instanceof Float32Array)) continue;
          pcms.set(t.aid, pcm); AudioStore.put(t.aid, pcm);
          const tr = find(t.name || 'Audio', 'audio', 'synth', ''); tr.vol = Number.isFinite(t.vol) ? t.vol : 1; tr.muted = t.muted === true;
          tr.regions.push({ id: newId(), start: b, len: pcm.length / (t.sr || 48000) / spbOf(s), aid: t.aid, sr: t.sr || 48000, offset: 0, fin: 0, fout: 0, muted: false, gain: 1 });
        } else if (t.kind === 'notes' && Array.isArray(t.events) && t.events.length) {
          const ev = t.events.map(e => ({ b: e.t / spbOf(s), r: e.r, k: e.k, n: e.n, ...(Number.isFinite(e.d) ? { d: e.d / spbOf(s) } : {}) }));
          const len = Math.max(1, Math.ceil(Math.max(...ev.map(e => e.b + (e.d || 0.5)))));
          find(t.name || 'Keys', 'notes', ev[0].r === 'drums' ? 'drums' : 'synth', ev[0].k || '').regions.push({ id: newId(), start: b, len, loopLen: len, offset: 0, events: ev, fin: 0, fout: 0, muted: false, gain: 1 });
        }
      }
      return s;
    }

    async function loadAudio() { for (const t of song.tracks) for (const r of t.regions) if (t.kind === 'audio') for (const id of aidsOf(r)) if (!pcms.has(id)) { const p = await AudioStore.get(id).catch(() => null); if (p instanceof Float32Array) pcms.set(id, p); } }
    async function boot() {
      const s2 = store.get('song2', null);
      if (s2) { song = cleanSong(s2); dirty = s2.dirty === true; }
      else {
        const old = store.get('song', null);
        if (old && ((old.sections || []).length || (old.tracks || []).length)) { song = await convertOld(old, aid => AudioStore.get(aid)); dirty = true; say('Your song now uses tracks and blocks. Everything you had is here.'); }
      }
      await loadAudio();
      base = snapshot(); persist(); render();
      tidyOnLoad(); fitAll(true);
    }
    /* Songs from before blocks stopped stacking can have blocks on top of each other on one track. Once, as a song loads:
     * the block on top (the one you see) stays, and the parts of others hidden under it are cut away. ⌘Z puts them back. */
    function tidyStacks() {
      let n = 0;
      const overlaps = (list, r) => list.some(x => x.start < regionEnd(r) - 1e-6 && regionEnd(x) > r.start + 1e-6);
      for (let ti = 0; ti < song.tracks.length; ti++) {
        const t = song.tracks[ti], lanes = [[]], extra = [];
        for (const r of [...t.regions].sort((a, b) => a.start - b.start)) {
          let k = lanes.findIndex(l => !overlaps(l, r));
          if (k < 0) { lanes.push([]); k = lanes.length - 1; }
          lanes[k].push(r); if (k > 0) n++;
        }
        if (lanes.length === 1) continue;
        t.regions = lanes[0];
        const base = t.name.replace(/\s+\d+$/, '');
        for (let k = 1; k < lanes.length; k++) {
          let nm = base, j = 2; while (song.tracks.some(x => x.name === nm) || extra.some(x => x.name === nm)) nm = base + ' ' + j++;
          extra.push({ ...JSON.parse(JSON.stringify({ ...t, regions: [] })), id: newId(), name: nm, armed: false, regions: lanes[k] });
        }
        song.tracks.splice(ti + 1, 0, ...extra); ti += extra.length;
      }
      return n;
    }
    function tidyOnLoad() {
      const n = tidyStacks(); if (!n) return;
      hist.push(base); fut = []; base = snapshot(); dirty = true; persist(); render(); paintHist();
      say('Moved ' + n + (n === 1 ? ' block that was' : ' blocks that were') + ' stacked on another onto ' + (n === 1 ? 'a track of its own' : 'tracks of their own') + ' (each layer of a loop gets its own track now). Everything sounds the same. ⌘Z puts them back.');
    }

    /* ---- drawing the arrangement ---- */
    const HEAD = () => (matchMedia('(max-width:899px)').matches ? 96 : 300); // phones: the track's name, M and S (the rest is in its sheet)
    const ROW = () => (matchMedia('(max-width:899px)').matches ? 74 : 96); // track height, as in the CSS
    let gridBeats = 0;
    function render() {
      const beatsLen = Math.max(32 * 4, Math.ceil((Math.max(songBeats(), startAt, playing ? nowBeat() : 0) + 32) / bpb()) * bpb()); // room past the end, and past a take still recording
      gridBeats = beatsLen;
      const W = beatsLen * ppb;
      grid.style.setProperty('--head', HEAD() + 'px'); grid.style.setProperty('--w', W + 'px');
      grid.style.setProperty('--beat', ppb * unit() + 'px'); grid.style.setProperty('--bar', ppb * bpb() + 'px'); $('arr-meter').value = song.meter;
      const cells = [];
      // the ruler: bar numbers (fewer when zoomed out); click it to move the playhead
      const corner = el('div', 'arr-corner'); corner.append(el('span', 'eyebrow', 'Tracks'));
      const ruler = el('div', 'arr-ruler'); ruler.id = 'arr-ruler'; ruler.title = 'Click to move the playhead';
      ruler.title = 'Click to move the playhead · drag along here to loop a section';
      if (cycle) {
        const cy = el('div', 'arr-cycle'); cy.style.left = cycle.a * ppb + 'px'; cy.style.width = (cycle.b - cycle.a) * ppb + 'px';
        const x = el('button', 'arr-cycle-x', '×'); x.type = 'button'; x.title = 'Stop looping this section (Esc)'; x.setAttribute('aria-label', 'Stop looping this section');
        x.addEventListener('pointerdown', ev => ev.stopPropagation()); x.addEventListener('click', ev => { ev.stopPropagation(); setCycle(null); });
        cy.append(x); ruler.append(cy);
      }
      const every = [1, 2, 4, 8, 16, 32].find(n => n * ppb * bpb() >= 36) || 64; // bar numbers about 36 px apart or more, at any zoom
      for (let bar = 0; bar * bpb() < beatsLen; bar += every) { const m = el('span', null, String(bar + 1)); m.style.left = bar * bpb() * ppb + 'px'; ruler.append(m); }
      // section names you can put anywhere
      const mcorner = el('div', 'arr-corner small'); mcorner.append(el('span', 'eyebrow', 'Sections'));
      const marks = el('div', 'arr-marks'); marks.id = 'arr-marks'; marks.title = 'Click: move the play line here · double-click: name a section here';
      song.markers.forEach((m, i) => {
        const b = el('button', 'arr-mark' + (selFlag?.ref === m ? ' sel' : ''), m.name); b.type = 'button'; b.style.left = m.at * ppb + 'px'; b.dataset.mi = String(i);
        b.title = m.name + ' · click: select it and go there (Delete removes it) · double-click or right-click: rename or remove'; marks.append(b);
      });
      const pinLines = [];
      for (const m of song.pins) { // reminder marks: a flag on the Sections row and a thin line down through every track
        const f = el('button', 'arr-pin' + (selFlag?.ref === m ? ' sel' : ''), '⚑' + (m.text ? ' ' + m.text : '')); f.type = 'button'; f.style.left = m.at * ppb + 'px'; f.dataset.pid = m.id;
        f.title = (m.text ? m.text + ' · ' : '') + 'Click: select it and go there (Delete removes it) · drag: move it · double-click or right-click: label or remove';
        marks.append(f);
        const ln = el('div', 'arr-pin-line'); ln.style.left = HEAD() + m.at * ppb + 'px'; pinLines.push(ln);
      }
      cells.push(corner, ruler, mcorner, marks);
      song.tracks.forEach((t, ti) => cells.push(...trackRow(t, ti)));
      const addCell = el('div', 'arr-head add'); const addB = el('button', 'song-link', '＋ New track'); addB.type = 'button'; addB.title = 'Keys and pads, your instrument, or a loop'; addB.addEventListener('click', () => openNewTrack()); addCell.append(addB);
      cells.push(addCell, el('div', 'arr-lane empty-lane'));
      const ph = el('div', 'arr-ph'); ph.id = 'song-ph';
      const st = el('div', 'arr-start'); st.id = 'song-start';
      const cu = el('div', 'arr-cursor'); cu.id = 'song-cursor'; cu.hidden = true;
      grid.replaceChildren(...cells, ...pinLines, ph, st, cu); placeCursor();
      placeHeads(playing ? nowBeat() : null);
      requestAnimationFrame(paintRegions);
      if (rec && playing && !$('arr-recbox')) showRecBox(); // a redraw mid-take (zoom, arming) keeps the take's box
      $('song-hero').hidden = song.tracks.length > 0 || Boolean(rec);
      scroller.hidden = !song.tracks.length && !rec;
      $('arr-bpm').textContent = String(song.bpm);
      playBtn.disabled = !rec && !song.tracks.some(t => t.regions.length);
      recBtn.disabled = false; // Record works stopped (count-in), playing (records from here) and recording (finishes the take)
      paintRegionTools(); paintRange(); paintInput(); paintSave();
      if (!playing) { timeEl.textContent = barBeat(startAt); pos.textContent = posText(startAt); }
    }
    const barBeat = b => { const B = bpb(), n = Math.floor(b / B + 1e-9); return (n + 1) + '.' + (Math.floor((b - n * B) / unit() + 1e-9) + 1); };
    function posText(b) {
      const m = [...song.markers].sort((x, y) => x.at - y.at).filter(x => x.at <= b + 1e-6).pop();
      const end = songBeats();
      return (m ? m.name + ' · ' : '') + clock(b * spb()) + (end && !playing ? ' of ' + clock(end * spb()) : '');
    }
    // the playhead and the start marker
    // Two lines: the play line (where the song is, or where Play starts: click the ruler or empty track space to move
    // it), and the mouse line, a thin dashed one that follows your mouse all the time.
    let mouseBeat = null, mouseStuck = false;
    function placeCursor() {
      const cu = $('song-cursor'); if (!cu) return;
      cu.hidden = mouseBeat == null || Boolean(drag) || Boolean(scrub);
      cu.classList.toggle('stuck', mouseStuck);
      if (mouseBeat != null) { const pin = mouseStuck && song.pins.find(m => Math.abs(m.at - mouseBeat) < 1e-6); cu.style.left = HEAD() + mouseBeat * ppb + 'px'; cu.dataset.at = pin ? '⚑ ' + (pin.text || barBeatFine(mouseBeat)) : barBeatFine(mouseBeat); }
    }
    grid.addEventListener('pointerleave', () => { mouseBeat = null; placeCursor(); });
    function placeHeads(beat) {
      const head = HEAD();
      const st = $('song-start'); if (st) { st.style.left = head + startAt * ppb + 'px'; st.hidden = playing; }
      const ph = $('song-ph'); if (ph) { ph.hidden = beat == null; if (beat != null) ph.style.transform = 'translateX(' + (head + beat * ppb).toFixed(2) + 'px)'; } // (moved by the graphics chip: no layout work)
    }
    function soundName(t) {
      if (t.role === 'drums') return (app.catalogs?.drums.find(k => k.id === t.sound) || {}).name || 'Drums';
      return (app.catalogs?.synth.find(s => s.id === t.sound) || {}).name || 'Keys';
    }
    /* ---- a track's color: its own if you picked one (click the dot), else by kind ---- */
    const PALETTE = ['#D9BC8C', '#E2A27E', '#E58F8F', '#E58FC0', '#B9A6C9', '#9AA5EE', '#8FB4D9', '#76C7C4', '#8CCB9B', '#C9CF7A'];
    const colorOf = t => t.color || COLORS[kindOf(t)];
    function pickColor(t, dot) {
      document.querySelector('.arr-colors')?.remove(); const b = el('div', 'arr-colors'), r = dot.getBoundingClientRect(); b.style.left = r.left - 8 + 'px'; b.style.top = r.bottom + 8 + 'px';
      const done = c => { b.remove(); const x = song.tracks.find(y => y.id === t.id); if (!x) return; if (c) x.color = c; else delete x.color; commit(); };
      for (const c of PALETTE) { const x = el('button'); x.type = 'button'; x.style.background = c; x.setAttribute('aria-label', 'Color ' + c); x.setAttribute('aria-pressed', String(colorOf(t) === c)); x.addEventListener('click', () => done(c)); b.append(x); }
      const auto = el('button', 'auto', 'Auto'); auto.type = 'button'; auto.addEventListener('click', () => done(null)); b.append(auto); document.body.append(b);
      setTimeout(() => document.addEventListener('pointerdown', function off(ev) { if (b.contains(ev.target)) return; b.remove(); document.removeEventListener('pointerdown', off, true); }, true), 0);
    }
    function trackHead(t, ti) {
      const h = el('div', 'arr-head' + (t.muted ? ' off' : '') + (t.armed ? ' armed' : '')); h.dataset.kind = kindOf(t); h.dataset.ti = ti;
      h.style.setProperty('--c', colorOf(t));
      const top = el('div', 'arr-head-top');
      const nm = el('button', 'arr-tname', t.name); nm.type = 'button'; nm.title = 'Rename this track';
      nm.addEventListener('click', () => askText({ el: nm, title: 'Track name', value: t.name, max: 40, onSave: n => { if (n.trim()) { t.name = n.trim().slice(0, 40); commit(); } } }));
      const grip = el('button', 'arr-grip', '⋮⋮'); grip.type = 'button'; grip.title = 'Drag to move this track up or down'; grip.setAttribute('aria-label', 'Move ' + t.name + ' up or down');
      grip.addEventListener('pointerdown', ev => trackDragStart(ev, ti));
      const dot = el('button', 'arr-dot'); dot.type = 'button'; dot.title = 'Track color'; dot.setAttribute('aria-label', 'Color of ' + t.name); dot.addEventListener('click', () => pickColor(t, dot)); top.append(grip, dot, nm);
      const sub = el('button', 'arr-sound', t.kind === 'audio' ? '🎸 ' + inputText(t) + ' ▾' : soundName(t) + ' ▾'); sub.type = 'button';
      if (t.kind === 'notes') { sub.title = 'Play this track with another instrument'; sub.addEventListener('click', () => app.pickSound(t.role, t.sound, (r, id) => { t.sound = id; for (const g of t.regions) g.events.forEach(e => { e.k = id; }); if (t.armed) app.selectSound(t.role === 'drums' ? 'drums' : 'synth', id); commit(); })); }
      else { sub.title = 'The input this track records from: click to check or change it'; sub.addEventListener('click', () => openInputCheck(t)); }
      const btns = el('div', 'arr-hbtns');
      const tb = (txt, label, on, fn, cls = '') => { const b = el('button', 'arr-hb ' + cls, txt); b.type = 'button'; b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', label); b.title = label; b.addEventListener('click', fn); btns.append(b); };
      tb('●', 'Record onto this track', t.armed, () => { const on = !t.armed; song.tracks.forEach(x => { x.armed = false; }); t.armed = on; if (on) armed(t); persist(); render(); paint(); }, 'arm');
      tb('〰', 'Automation: draw how the volume, pan, reverb, delay or filter changes over time', autoShown.has(t.id), () => { if (autoShown.has(t.id)) autoShown.delete(t.id); else autoShown.set(t.id, 'vol'); render(); }, 'auto' + (t.auto?.length || Object.values(t.autos || {}).some(a => a.length) ? ' has' : ''));
      tb('Mix', 'Mix this whole track: tone, compressor, reverb, delay', false, () => openMix(t, null), 'mixb' + (Object.keys(t.mix || {}).some(k => k !== 'pan' && t.mix[k]) ? ' has' : ''));
      tb('⧉', 'Duplicate this track (right under it, with all its blocks)', false, () => dupTrack(t), 'dup');
      tb('M', 'Mute this track', t.muted, () => { t.muted = !t.muted; commit(); });
      tb('S', 'Solo this track', t.solo, () => { t.solo = !t.solo; commit(); });
      tb('', 'Delete this track', false, async () => { if (!t.regions.length || await askYes('Delete the track “' + t.name + '” and all its blocks? ⌘Z brings it back.', { yes: 'Delete', danger: true })) { const i = song.tracks.findIndex(x => x.id === t.id); if (i < 0 || rec) return; song.tracks.splice(i, 1); sel = null; picked.clear(); commit(); } }, 'del');
      btns.lastChild.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
      const vol = el('input', 'arr-vol'); vol.type = 'range'; vol.min = '0'; vol.max = '1.25'; vol.step = '0.01'; vol.value = String(Math.sqrt(t.vol)); vol.setAttribute('aria-label', 'Volume of ' + t.name); vol.title = 'Volume';
      vol.addEventListener('input', () => { t.vol = fad(+vol.value); if (playing) Engine.automate(ch(t), trackPts(t, origin)); });
      vol.addEventListener('change', () => commit());
      const pan = el('input', 'arr-pan'); pan.type = 'range'; pan.min = '-1'; pan.max = '1'; pan.step = '0.05'; pan.value = String(t.pan); pan.setAttribute('aria-label', 'Pan of ' + t.name); pan.title = 'Pan, left to right (double-click to centre)';
      pan.addEventListener('input', () => { t.pan = +pan.value; Engine.setStrip(ch(t), { ...t.mix, pan: t.pan }); });
      pan.addEventListener('change', () => commit());
      pan.addEventListener('dblclick', () => { t.pan = 0; commit(); });
      const sl = el('div', 'arr-sliders'); const lv = el('label'); lv.append(el('span', null, 'Vol'), vol); const lp = el('label'); lp.append(el('span', null, 'Pan'), pan); sl.append(lv, lp);
      h.append(top, sub, btns, sl);
      return h;
    }
    /* ---- moving a track up or down: drag its ⋮⋮ grip; the other tracks slide out of the way ---- */
    let tdrag = null;
    function trackDragStart(ev, ti) {
      if (ev.button !== 0 || rec) return;
      ev.preventDefault(); ev.stopPropagation();
      const rows = song.tracks.map((_, i) => [grid.querySelector('.arr-head[data-ti="' + i + '"]'), grid.querySelector('.arr-lane[data-ti="' + i + '"]')]);
      tdrag = { from: ti, to: ti, y0: ev.clientY, rows, h: rows[ti][0]?.offsetHeight || ROW() };
      rows[ti].forEach(n => n?.classList.add('tdrag'));
      rows.forEach((r, i) => { if (i !== ti) r.forEach(n => n?.classList.add('tslide')); });
      try { ev.target.setPointerCapture(ev.pointerId); } catch {}
      ev.target.addEventListener('pointermove', trackDragMove); ev.target.addEventListener('pointerup', trackDragEnd); ev.target.addEventListener('pointercancel', trackDragEnd);
    }
    function trackDragMove(ev) {
      if (!tdrag) return;
      const dy = ev.clientY - tdrag.y0, { from, rows, h } = tdrag, to = Math.max(0, Math.min(rows.length - 1, from + Math.round(dy / h)));
      tdrag.to = to;
      rows[from].forEach(n => { if (n) n.style.transform = 'translateY(' + dy + 'px)'; });
      rows.forEach((r, i) => { if (i === from) return; const shift = from < to && i > from && i <= to ? -h : to < from && i >= to && i < from ? h : 0; r.forEach(n => { if (n) n.style.transform = shift ? 'translateY(' + shift + 'px)' : ''; }); });
    }
    function trackDragEnd(ev) {
      ev.target.removeEventListener('pointermove', trackDragMove); ev.target.removeEventListener('pointerup', trackDragEnd); ev.target.removeEventListener('pointercancel', trackDragEnd);
      if (!tdrag) return; const { from, to } = tdrag; tdrag = null; rowCache = new WeakMap();
      if (to !== from) { const [t] = song.tracks.splice(from, 1); song.tracks.splice(to, 0, t); commit(); } else render();
    }
    // A track's row is only rebuilt when something on it changed; the others (and their drawn waveforms) are kept.
    let rowCache = new WeakMap(); // track → { key, regs, cells }
    function trackRow(t, ti) {
      const key = [ti, ppb, song.bpm, audibleTrack(t), colorOf(t), t.kind === 'audio' ? inputText(t) : soundName(t), range && range.t === t ? range.a + ':' + range.b : '',
        t.kind === 'audio' ? t.regions.map(r => (pcms.has(r.aid) ? 1 : 0) + (noteInfo.get(srcOf(r)) ? 2 : 0)).join('') : '', JSON.stringify(t)].join('|');
      const c = rowCache.get(t);
      if (c && c.key === key && !autoShown.has(t.id) && c.regs.length === t.regions.length && c.regs.every((r, i) => r === t.regions[i])) {
        c.cells[1].querySelectorAll('.arr-rg').forEach((b, i) => b.classList.toggle('sel', isPicked(c.regs[i]))); return c.cells;
      }
      const cells = [trackHead(t, ti), trackLane(t, ti)];
      if (autoShown.has(t.id)) rowCache.delete(t); else rowCache.set(t, { key, regs: [...t.regions], cells });
      return cells;
    }
    function trackLane(t, ti) {
      const lane = el('div', 'arr-lane' + (audibleTrack(t) ? '' : ' off') + (autoShown.has(t.id) ? ' auto-on' : '')); lane.dataset.ti = ti;
      if (autoShown.has(t.id)) requestAnimationFrame(() => drawAuto(lane, t));
      if (range && range.t === t) { const hl = el('div', 'arr-range'); hl.style.left = Math.min(range.a, range.b) * ppb + 'px'; hl.style.width = Math.abs(range.b - range.a) * ppb + 'px'; lane.append(hl); }
      for (const r of t.regions) {
        const b = el('div', 'arr-rg' + (isPicked(r) ? ' sel' : '') + (r.muted ? ' muted' : ''));
        b.dataset.rid = r.id; b.style.left = r.start * ppb + 'px'; b.style.width = Math.max(6, r.len * ppb - 2) + 'px';
        b.style.setProperty('--c', colorOf(t));
        b.style.setProperty('--fi', Math.min(r.fin || 0, r.len / 2) * ppb + 'px'); b.style.setProperty('--fo', Math.min(r.fout || 0, r.len / 2) * ppb + 'px');
        const cv = el('canvas', 'arr-rg-cv'); cv.setAttribute('aria-hidden', 'true');
        b.append(cv, el('span', 'arr-rg-name', blockLabel(t, r)), el('i', 'arr-rg-edge l'), el('i', 'arr-rg-edge r'));
        if (r.takes) { // which take it plays: click for all of them
          const k = r.takes.find(x => x.id === r.tk), wide = r.len * ppb, tb = el('button', 'arr-rg-take', wide > 118 ? 'Take ' + (k?.no || 1) + ' ▾' : String(k?.no || 1)); // a short piece: just its number
          tb.setAttribute('aria-label', 'Take ' + (k?.no || 1) + ': choose between takes'); tb.hidden = wide < 26; if (wide <= 118) b.classList.add('short'); tb.type = 'button'; tb.title = r.takes.length + ' takes here: hear them and choose the best parts';
          for (const ty of ['pointerdown', 'dblclick']) tb.addEventListener(ty, ev => ev.stopPropagation());
          tb.addEventListener('click', ev => { ev.stopPropagation(); if (!rec) openTakes(t, r); });
          b.append(tb); b.classList.add('has-takes');
        }
        b.title = 'Drag to move · drag an edge to make it longer or shorter · ⌥-drag to copy' + (t.kind === 'notes' ? ' · double-click to edit its notes' : '');
        lane.append(b);
      }
      return lane;
    }
    /* The notes in a recorded take: found once per take in a worker beside the page (the same note finder as ♪ Sing),
     * then shown on the block (its key, and note names along it) and editable in ♪ Notes. Times are in the take's own
     * seconds, so moving or trimming the block doesn't change them. */
    const NN = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
    const noteName = n => NN[((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1);
    const keyName = (k, mode) => NN[((k % 12) + 12) % 12] + ' ' + (mode || 'major');
    const noteInfo = new Map(); // source take → { notes: [{ t, len, n }], key, mode }, or null while it's being worked out
    let noteWorker = null, noteReq = 0; const noteWait = new Map();
    function analyze(aid, sr, then) {
      if (noteInfo.has(aid)) { if (then && noteInfo.get(aid)) then(noteInfo.get(aid)); else if (then) noteWait.set('then:' + aid, then); return; }
      const p = pcms.get(aid); if (!p || typeof Worker !== 'function') { then?.({ notes: [], key: null }); return; } // not loaded yet: say so, don't spin forever
      noteInfo.set(aid, null); if (then) noteWait.set('then:' + aid, then);
      if (!noteWorker) {
        noteWorker = new Worker(new URL('../audio/sing-worker.js', import.meta.url), { type: 'module' });
        noteWorker.onmessage = e => { const cb = noteWait.get(e.data.id); noteWait.delete(e.data.id); cb?.(e.data); };
        noteWorker.onerror = () => { for (const [k, cb] of noteWait) if (String(k).startsWith('then:')) { noteWait.delete(k); noteInfo.delete(k.slice(5)); cb({ notes: [], key: null }); } };
      }
      const id = ++noteReq;
      noteWait.set(id, d => {
        const info = d.info || {}, notes = d.error ? [] : d.notes.map(x => ({ t: x.b, len: x.d, n: x.n }));
        const v = { notes, key: notes.length >= 4 && Number.isInteger(info.key) ? info.key : null, mode: info.mode || 'major' };
        noteInfo.set(aid, v);
        const cb = noteWait.get('then:' + aid); noteWait.delete('then:' + aid); cb?.(v);
        if (app.View?.is('song') && !drag) render();
      });
      noteWorker.postMessage({ id, pcm: p, sr, spb: 1, grid: 0, opts: {} }); // spb 1, no grid: times come back in seconds, as played
    }
    const srcOf = r => r.src || r.aid;
    const moveOf = (r, nt) => (r.edits || []).find(e => Math.abs(e.a - nt.t) < 0.02)?.d || 0;
    function keyText(r) {
      const ni = r.aid ? noteInfo.get(srcOf(r)) : null; if (!ni || ni.key == null) return '';
      return ' · ' + keyName(ni.key + (r.semi || 0), ni.mode);
    }
    const blockLabel = (t, r) => t.name + (Math.abs((r.gain ?? 1) - 1) > 0.004 ? ' · ' + Math.round(Math.sqrt(r.gain) * 100) + '%' : '') + (hasMix(r) ? ' · mixed' : '') + (r.semi ? ' · ' + (r.semi > 0 ? '+' : '') + r.semi : '') + (r.tune?.on ? ' · tuned' : '') + (r.amp?.on ? ' · amp' : '') + (r.edits?.some(e => e.d) ? ' · notes moved' : '') + keyText(r);
    // what's in each block: notes as little bars, audio as a waveform, with the repeats marked
    const peakCache = new Map();
    // A take's outline: the loudest point of every 64 samples (about 750 a second), so it stays sharp however long the
    // take is and however far you zoom in. Each pixel then shows the loudest bit under it.
    const BK = 64;
    function peaks(aid) {
      if (peakCache.has(aid)) return peakCache.get(aid);
      const p = pcms.get(aid); if (!p) return null;
      const n = Math.ceil(p.length / BK), out = new Float32Array(n);
      for (let i = 0; i < n; i++) { let pk = 0; for (let j = i * BK, z = Math.min(p.length, j + BK); j < z; j++) { const a = p[j] < 0 ? -p[j] : p[j]; if (a > pk) pk = a; } out[i] = pk; }
      peakCache.set(aid, out); return out;
    }
    // draw a waveform: x from 0 to w pixels; secAt(x) gives the take's seconds at pixel x; pk/rate: the outline and its points per second
    function drawWave(g, w, h, top, pk, rate, secAt, gain = 1, xs = 0) {
      const mid = top + (h - top) / 2, span = h - top - 8, n = pk.length;
      for (let x = xs; x < w; x++) {
        let i0 = Math.floor(secAt(x) * rate), i1 = Math.floor(secAt(x + 1) * rate);
        if (i1 < i0) [i0, i1] = [i1, i0];
        let a = 0; for (let i = Math.max(0, i0); i <= Math.min(n - 1, Math.max(i0, i1 - 1)); i++) if (pk[i] > a) a = pk[i];
        const bh = Math.max(1, Math.min(1, a * gain) * span); g.fillRect(x, mid - bh / 2, 1, bh);
      }
    }
    // Each block draws only the part of it that's on screen (and a little either side), redrawn as you scroll: a long
    // take zoomed far in is far wider than a browser can draw in one go.
    function paintRegions() {
      const sr = scroller.getBoundingClientRect();
      for (const t of song.tracks) for (const r of t.regions) {
        const box = grid.querySelector('[data-rid="' + r.id + '"]'); if (!box) continue;
        const cv = box.querySelector('canvas'), w = box.clientWidth, h = box.clientHeight; if (!w || !h) continue;
        const br = box.getBoundingClientRect(), x0 = Math.max(0, Math.floor(sr.left - br.left - 300)), x1 = Math.min(w, Math.ceil(sr.right - br.left + 300));
        if (x1 <= x0) { cv.width = 0; continue; }
        if (cv.dataset.x0 === String(x0) && cv.dataset.x1 === String(x1) && cv.dataset.key === r.len + '|' + ppb + '|' + (r.offset || 0) && !cv.dataset.dirty) continue; // already drawn
        cv.dataset.x0 = String(x0); cv.dataset.x1 = String(x1); cv.dataset.key = r.len + '|' + ppb + '|' + (r.offset || 0);
        cv.style.left = x0 + 'px'; cv.style.width = (x1 - x0) + 'px'; cv.style.right = 'auto';
        const dpr = devicePixelRatio || 1; cv.width = Math.round((x1 - x0) * dpr); cv.height = Math.round(h * dpr);
        const g = cv.getContext('2d'); g.scale(dpr, dpr); g.translate(-x0, 0);
        const col = colorOf(t);
        const P = t.kind === 'notes' ? r.loopLen : takeBeats(r); if (!(P > 0)) continue;
        const off = t.kind === 'notes' ? r.offset || 0 : (r.offset || 0) / tk(r);
        g.fillStyle = col + '66';
        for (let k = Math.ceil(off / P); (k * P - off) < r.len; k++) { const x = (k * P - off) * ppb; if (x > 2) g.fillRect(Math.round(x), 0, 1, h); }
        g.fillStyle = col;
        if (t.kind === 'notes') {
          const ev = r.events.filter(e => e.b < P); if (!ev.length) continue;
          const ns = ev.map(e => e.n), lo = Math.min(...ns), hi = Math.max(...ns), span = Math.max(1, hi - lo), top = 17, hh = h - top - 6;
          for (let k = Math.floor(off / P); (k * P - off) < r.len; k++) for (const e of ev) {
            const x = (k * P + e.b - off) * ppb; if (x < 0 || x > w) continue;
            const y = t.role === 'drums' ? top + (1 - e.n / 15) * (hh - 3) : top + (1 - (e.n - lo) / span) * (hh - 3);
            g.fillRect(x, y, t.role === 'drums' ? 2 : Math.max(2, Math.min(e.d ?? 0.5, r.len) * ppb - 1), 3);
          }
        } else {
          const pk = peaks(r.aid); if (!pk) continue;
          const sp = spb(), rate = r.sr / BK, Psec = P * sp;
          drawWave(g, x1, h, 17, pk, rate, r.takes ? x => (x / ppb + off) * sp : x => ((((x / ppb + off) * sp) % Psec) + Psec) % Psec, 1, x0); // the take repeats if the block is longer
          analyze(srcOf(r), r.sr);
          const ni = noteInfo.get(srcOf(r));
          if (ni && ni.notes.length && ppb / sp > 12) { // the notes you played, named along the bottom of the block
            g.font = '600 9px ui-sans-serif, system-ui, sans-serif'; g.textBaseline = 'alphabetic';
            let last = -1e9;
            for (let k = Math.floor(off / P); (k * P - off) < r.len; k++) for (const nt of ni.notes) {
              const x = (k * P + nt.t / tk(r) - off) * ppb; if (x < x0 - 30 || x > x1 || x < 0 || x > w - 12 || x - last < 24) continue;
              const d = moveOf(r, nt); last = x;
              g.fillStyle = d ? '#6FD1C4' : 'rgba(255,255,255,.82)'; g.fillRect(x, h - 14, 1, 10);
              g.fillText(noteName(nt.n + (r.semi || 0) + d), x + 3, h - 5);
            }
            g.fillStyle = col;
          }
        }
      }
    }

    { let rq = 0; scroller.addEventListener('scroll', () => { if (!rq) rq = requestAnimationFrame(() => { rq = 0; paintRegions(); }); }, { passive: true }); }

    /* ---- the volume line: click it to add a point, drag points, double-click one to remove it ---- */
    const autoShown = new Map(); // track id → which knob's line is showing
    const AUTO_MAX = 1.25, PAD = 10;
    const AUTOS = { vol: ['Volume', v => Math.round(v * 100) + '%'], pan: ['Pan', v => (Math.abs(v - 0.5) < 0.02 ? 'Centre' : Math.round(Math.abs(v - 0.5) * 200) + (v < 0.5 ? ' L' : ' R'))], cut: ['Filter', v => fmtMix.cut(v)], rev: ['Reverb', v => Math.round(v * 100) + '%'], dly: ['Delay', v => Math.round(v * 100) + '%'] };
    const lineOf = t => autoShown.get(t.id) || 'vol', ptsOf = (t, k = lineOf(t)) => (k === 'vol' ? t.auto : t.autos?.[k]) || [], topOf = t => (lineOf(t) === 'vol' ? AUTO_MAX : 1);
    const setPts = (t, a, k = lineOf(t)) => { if (k === 'vol') t.auto = a; else { t.autos = { ...(t.autos || {}), [k]: a }; if (!a.length) delete t.autos[k]; } };
    const restOf = (t, k = lineOf(t)) => (k === 'vol' ? 1 : k === 'pan' ? (t.pan + 1) / 2 : t.mix?.[k] || 0); // with no points: where the knob stands
    // which knob the line is for: little buttons at the start of the lane, dotted if that one has a line
    function autoPick(lane, t) {
      const box = el('div', 'arr-auto-pick'); box.style.left = Math.max(6, scroller.scrollLeft + 6) + 'px';
      for (const [k, [name]] of Object.entries(AUTOS)) { const b = el('button', ptsOf(t, k).length ? 'has' : '', name); b.type = 'button'; b.setAttribute('aria-pressed', String(lineOf(t) === k)); b.addEventListener('pointerdown', ev => ev.stopPropagation()); b.addEventListener('click', ev => { ev.stopPropagation(); autoShown.set(t.id, k); render(); }); box.append(b); }
      if (ptsOf(t).length) { const x = el('button', 'clear', 'Clear'); x.type = 'button'; x.title = 'Remove every point of this line'; x.addEventListener('pointerdown', ev => ev.stopPropagation()); x.addEventListener('click', ev => { ev.stopPropagation(); setPts(t, []); commit(); }); box.append(x); }
      lane.querySelector('.arr-auto-pick')?.remove(); lane.append(box);
    }
    function drawAuto(lane, t) {
      const h = lane.clientHeight, w = lane.clientWidth; if (!h) return;
      const y = v => PAD + (1 - v / topOf(t)) * (h - 2 * PAD), rest = restOf(t), say1 = AUTOS[lineOf(t)][1];
      const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('class', 'arr-auto'); svg.setAttribute('width', w); svg.setAttribute('height', h);
      const a = ptsOf(t);
      const line = document.createElementNS(NS, 'polyline');
      const pts = a.length ? [[0, y(a[0].v)], ...a.map(p => [p.at * ppb, y(p.v)]), [w, y(a[a.length - 1].v)]] : [[0, y(rest)], [w, y(rest)]];
      line.setAttribute('points', pts.map(p => p.join(',')).join(' ')); line.setAttribute('class', 'arr-auto-line');
      const hit = document.createElementNS(NS, 'polyline'); hit.setAttribute('points', line.getAttribute('points')); hit.setAttribute('class', 'arr-auto-hit');
      const ref = document.createElementNS(NS, 'line'); ref.setAttribute('x1', 0); ref.setAttribute('x2', w); ref.setAttribute('y1', y(rest)); ref.setAttribute('y2', y(rest)); ref.setAttribute('class', 'arr-auto-ref');
      svg.append(ref, hit, line);
      a.forEach((p, i) => {
        const c = document.createElementNS(NS, 'circle'); c.setAttribute('cx', p.at * ppb); c.setAttribute('cy', y(p.v)); c.setAttribute('r', 5.5); c.setAttribute('class', 'arr-auto-pt'); c.dataset.i = i;
        const tip = document.createElementNS(NS, 'title'); tip.textContent = say1(p.v) + ' at bar ' + barBeat(p.at) + ' · drag to change · double-click to remove'; c.append(tip);
        svg.append(c);
      });
      if (!a.length) { const tx = document.createElementNS(NS, 'text'); tx.setAttribute('x', 8); tx.setAttribute('y', y(rest) + (y(rest) > h * 0.6 ? -8 : 16)); tx.setAttribute('x', 12); tx.setAttribute('class', 'arr-auto-tip'); tx.textContent = 'Click the line to add a point, then drag it up or down'; svg.append(tx); }
      svg.dataset.ti = song.tracks.indexOf(t);
      lane.querySelector('.arr-auto')?.remove(); lane.append(svg); if (!autoDrag) autoPick(lane, t);
    }
    let autoDrag = null;
    function autoPoint(ev, svg, t) {
      const M = topOf(t), r = svg.getBoundingClientRect(), h = r.height;
      const g = snap > 0 ? Math.min(snap, 1) : snap < 0 ? 0 : 1, x = (ev.clientX - r.left) / ppb; // on the grid (Smart: beats; Off or ⌥: anywhere)
      const at = Math.max(0, ev.altKey || !g ? x : Math.round(x / g) * g);
      const v = Math.max(0, Math.min(M, (1 - (ev.clientY - r.top - PAD) / (h - 2 * PAD)) * M)), pull = lineOf(t) === 'pan' ? 0.5 : 1;
      return { at, v: Math.abs(v - pull) < 0.04 ? pull : +v.toFixed(3) }; // a little pull towards 100% (or the centre)
    }
    grid.addEventListener('pointerdown', ev => {
      const svg = ev.target.closest('.arr-auto'); if (!svg || ev.button !== 0) return;
      ev.preventDefault(); ev.stopImmediatePropagation();
      const t = song.tracks[+svg.dataset.ti]; if (!t) return;
      let i;
      if (ev.target.classList.contains('arr-auto-pt')) i = +ev.target.dataset.i;
      else { // a new point on the line, at the line's level there
        const p = autoPoint(ev, svg, t), was = ptsOf(t); p.v = +autoAt(t, p.at, was, restOf(t)).toFixed(3);
        const first = !was.length, v0 = restOf(t), a = [...was.filter(x => Math.abs(x.at - p.at) > 1e-6), p];
        // the first point comes with a bar of 100% either side, so pulling it changes just that spot, not the whole track
        if (first) { if (p.at >= 4) a.push({ at: p.at - 4, v: v0 }); a.push({ at: p.at + 4, v: v0 }); }
        a.sort((x, y) => x.at - y.at); i = a.indexOf(p); setPts(t, a);
      }
      autoDrag = { t, p: ptsOf(t)[i], svg, moved: false };
      try { svg.setPointerCapture(ev.pointerId); } catch {}
      drawAuto(svg.parentElement, t);
    }, true);
    grid.addEventListener('pointermove', ev => {
      if (!autoDrag) return; ev.stopImmediatePropagation();
      const lane = grid.querySelector('.arr-lane[data-ti="' + song.tracks.indexOf(autoDrag.t) + '"]'), svg = lane?.querySelector('.arr-auto'); if (!svg) return;
      const q = autoPoint(ev, svg, autoDrag.t); autoDrag.p.at = q.at; autoDrag.p.v = q.v; autoDrag.moved = true;
      ptsOf(autoDrag.t).sort((a, b) => a.at - b.at);
      drawAuto(lane, autoDrag.t);
      { const [name, f] = AUTOS[lineOf(autoDrag.t)]; pos.textContent = name + ' ' + f(q.v) + ' at ' + barBeat(q.at); }
      if (playing) { if (lineOf(autoDrag.t) === 'vol') Engine.automate(ch(autoDrag.t), trackPts(autoDrag.t, origin)); else knobLines(ch(autoDrag.t), autoDrag.t, origin); }
    }, true);
    const endAuto = ev => { if (!autoDrag) return; ev?.stopImmediatePropagation?.(); autoDrag = null; commit(); };
    grid.addEventListener('pointerup', endAuto, true);
    grid.addEventListener('pointercancel', endAuto, true);
    grid.addEventListener('dblclick', ev => {
      if (!ev.target.classList?.contains('arr-auto-pt')) return;
      ev.stopImmediatePropagation();
      const svg = ev.target.closest('.arr-auto'), t = song.tracks[+svg.dataset.ti];
      const a = ptsOf(t).slice(); a.splice(+ev.target.dataset.i, 1); setPts(t, a); commit();
    }, true);

    /* ---- Mix: a whole track, or just one block (one section of one instrument) ---- */
    const mixDlg = $('song-mix-dialog');
    let mixing = null; // { t, rs: [blocks] } — rs is null for the whole track
    const MIX0 = { pan: 0, low: 0, mid: 0, high: 0, comp: false, rev: 0, dly: 0, lowcut: 0, gate: 0, deess: 0, warmth: 0, dbl: 0, cut: 0, fx: '', fxa: 0.5, room: 'hall', atk: 0, rel: 0, duck: 0, duckr: 0.25, duckBy: '' };
    const pctOff = v => (v <= 0 ? 'Off' : Math.round(v * 100) + '%');
    const fmtMix = { cut: v => (v <= 0.005 ? 'Open' : (h => (h >= 1000 ? (h / 1000).toFixed(1) + ' kHz' : Math.round(h) + ' Hz'))(20000 * Math.pow(0.008, v))), fxa: v => Math.round(v * 100) + '%', duck: pctOff, duckr: v => v.toFixed(2) + ' s',
      atk: v => (v <= 0.07 ? 'As is' : (v * v * 2).toFixed(2) + ' s'), rel: v => (v <= 0.05 ? 'As is' : (v * v * 4).toFixed(1) + ' s'), vol: v => Math.round(v * 100) + '%', pan: v => (Math.abs(v) < 0.03 ? 'Centre' : Math.round(Math.abs(v) * 100) + (v < 0 ? ' L' : ' R')), low: v => (v > 0 ? '+' : '') + v + ' dB', mid: v => (v > 0 ? '+' : '') + v + ' dB', high: v => (v > 0 ? '+' : '') + v + ' dB', rev: v => Math.round(v * 100) + '%', dly: v => Math.round(v * 100) + '%',
      lowcut: v => (v <= 0 ? 'Off' : Math.round(v) + ' Hz'), gate: v => (v <= 0 ? 'Off' : Math.round(v * 100) + '%'), deess: v => (v <= 0 ? 'Off' : Math.round(v * 100) + '%'),
      warmth: v => (v <= 0 ? 'Off' : Math.round(v * 100) + '%'), dbl: v => (v <= 0 ? 'Off' : Math.round(v * 100) + '%') };
    function mixNow() { // what this track or block sounds like now
      const { t } = mixing, r = mixing.rs?.[0], base = { ...MIX0, ...t.mix, pan: t.pan };
      const m = r ? { ...base, ...(r.mix || {}) } : base;
      return { ...m, vol: Math.sqrt(r ? r.gain ?? 1 : t.vol ?? 1) };
    }
    const barsText = (a, b) => {
      const B = bpb(), off = v => Math.abs(v / B - Math.round(v / B)) > 1e-6; if (off(a) || off(b)) return barBeatFine(a) + '–' + barBeatFine(b); // off the bar lines: bar.beat, like 2.3–3.1½
      const x = Math.round(a / B) + 1, y = Math.max(x, Math.round(b / B)); return x === y ? 'bar ' + x : 'bars ' + x + '–' + y;
    };
    const barBeatFine = b => { const B = bpb(), bar = Math.floor(b / B + 1e-9), beat = (b - bar * B) / unit(), w = Math.floor(beat + 1e-9), f = beat - w;
      return (bar + 1) + '.' + (w + 1) + (f < 1e-6 ? '' : Math.abs(f - 0.5) < 1e-6 ? '½' : Math.abs(f - 0.25) < 1e-6 ? '¼' : Math.abs(f - 0.75) < 1e-6 ? '¾' : '·' + String(Math.round(f * 100)).padStart(2, '0')); }; // off the grid: 3.2·60 = bar 3, beat 2 and 60/100 of a beat
    function openMix(t, r, rs, label) {
      mixing = { t, rs: rs || (r ? [r] : null) }; found = null;
      $('smx-what').textContent = rs ? 'Mix just this section' : r ? 'Mix just this block' : 'Mix the whole track';
      $('smx-title').textContent = rs ? t.name + ' · ' + label : r ? t.name + ' · ' + barsText(r.start, regionEnd(r)) : t.name;
      $('smx-note').textContent = rs ? 'Only this stretch of the track changes; the rest stays as it is.' : r ? 'These settings change only this block. To mix part of it, use Select section.' : 'These settings apply to the whole track. To change just one stretch, use Select section first.';
      paintMix(); mixDlg.showModal();
    }
    function paintMix() {
      const m = mixNow();
      mixDlg.querySelectorAll('.smx-row[data-k]').forEach(row => { const k = row.dataset.k, inp = row.querySelector('input'); if (document.activeElement !== inp) inp.value = String(m[k]); row.querySelector('b').textContent = fmtMix[k](+inp.value); });
      $('smx-comp').setAttribute('aria-pressed', String(Boolean(m.comp)));
      mixDlg.querySelectorAll('[data-ks]').forEach(s => { s.value = m[s.dataset.ks] || (s.dataset.ks === 'room' ? 'hall' : ''); });
      $('smx-fxa').hidden = !m.fx; $('smx-shape').hidden = mixing.t.kind !== 'notes' || mixing.t.role === 'drums'; $('smx-duck').hidden = Boolean(mixing.rs);
      if (!mixing.rs) { // what can trigger it: every other track (a drum track: its kick)
        const s = $('smx-duckby'), o = [['', 'Nothing']]; for (const x of song.tracks) if (x !== mixing.t) o.push([x.id, x.name + (x.kind === 'notes' && x.role === 'drums' ? ' (the kick)' : '')]);
        s.replaceChildren(...o.map(([v, n]) => { const e = el('option', null, n); e.value = v; return e; })); s.value = m.duckBy && song.tracks.some(x => x.id === m.duckBy) ? m.duckBy : '';
        for (const k of ['duck', 'duckr']) mixDlg.querySelector('.smx-row[data-k="' + k + '"]').hidden = !s.value;
      }
      paintPitch(); paintAmpMix(); paintSpeed();
    }
    /* ---- Mix → Speed: one track (or block, or section) faster or slower than the rest. Recordings keep their pitch
     * (time-stretched from the original); notes are simply played in half or double time. The block grows or shrinks
     * to hold the same playing, and whatever it then covers on its track makes room. ---- */
    /* ---- Mix → Speed, all around one number: "Plays at", the tempo this track is heard at right now. + is faster, − is
     * slower; when it equals the song's tempo it's in time. Works the same for recordings and for notes:
     *  - a recording: r.play is the tempo it was really played at (in its own sound); it's stretched to play at the
     *    chosen tempo, from the original (kept);
     *  - notes (keys, bass, drums): r.q is how many of the song's beats each of its own beats takes (1 = in time); its
     *    notes are spread out or squeezed together. ---- */
    const isAudio = () => mixing?.t.kind === 'audio';
    const playOf = r => (r.play > 0 ? r.play : r.bpm > 0 ? r.bpm : song.bpm); // a recording's real tempo (until found: the tempo it was recorded at)
    const soundsAt = r => (r.events ? song.bpm / (r.q > 0 ? r.q : 1) : playOf(r) / fitOf(r));
    function scaleNotes(r, m) {
      for (const e of r.events) { e.b = +(e.b * m).toFixed(4); if (e.d !== undefined) e.d = +(e.d * m).toFixed(4); }
      r.loopLen *= m; r.len *= m; r.offset = (r.offset || 0) * m;
    }
    // the take is to play as if made at `bpm` (its block resized so it holds the same playing)
    const retempo = (r, bpm) => { const old = tbpm(r); delete r.speed; r.bpm = bpm; r.len = r.len * tbpm(r) / old; };
    function setSoundsAt(v, note) { // v(r): the tempo each selected block should play at
      if (!mixing) return;
      if (isAudio()) {
        applyPitch(r => { const P = playOf(r), V = Math.max(20, Math.min(400, v(r))); r.play = +P.toFixed(3); retempo(r, P * song.bpm / V); },
          note || 'Changing its tempo…', list => makeRoom(list)).then(paintSpeed);
      } else {
        const list = targets(); if (!list.length) return;
        for (const r of list) { const q = r.q > 0 ? r.q : 1, V = Math.max(20, Math.min(400, v(r))), qn = song.bpm / V; scaleNotes(r, qn / q); if (Math.abs(qn - 1) < 1e-4) delete r.q; else r.q = +qn.toFixed(6); }
        makeRoom(list); commit(); paintSpeed();
      }
    }
    // ½× / −5% / +5% / 2×: slower or faster from where it is; In time: back to the song's tempo
    mixDlg.querySelectorAll('[data-speed]').forEach(b => b.addEventListener('click', () => {
      const m = +b.dataset.speed; setSoundsAt(r => (m === 0 ? song.bpm : soundsAt(r) * m));
    }));
    // Plays at − / +: one BPM a click (or typed). Recordings re-fit a moment after the last click.
    let tbpmWant = null, tbpmT = 0;
    function nudgeTbpm(to) {
      const r = targets()[0]; if (!r) return;
      tbpmWant = Math.max(20, Math.min(400, Math.round(to * 10) / 10)); paintSpeed();
      clearTimeout(tbpmT);
      tbpmT = setTimeout(() => { const V = tbpmWant; tbpmWant = null; setSoundsAt(() => V, 'Playing it at ' + V + ' BPM…'); }, isAudio() ? 350 : 120);
    }
    $('smx-tbpm-down').addEventListener('click', () => targets()[0] && nudgeTbpm((tbpmWant ?? soundsAt(targets()[0])) - 1));
    $('smx-tbpm-up').addEventListener('click', () => targets()[0] && nudgeTbpm((tbpmWant ?? soundsAt(targets()[0])) + 1));
    $('smx-tbpm').addEventListener('click', () => targets()[0] && askText({ el: $('smx-tbpm'), title: 'Plays at (BPM)', value: String(Math.round(soundsAt(targets()[0]) * 10) / 10), type: 'number', onSave: v => { if (+v > 0) nudgeTbpm(+v); } }));
    /* ---- Find its tempo: what it was really played at. Then fit it to the song, or set the song to it. ---- */
    let found = null; // { bpm (the tempo it plays at now), sure, src }
    const keyOfR = r => r.src || r.aid || r.id;
    function notesHits(r) { // where the block's notes start, as it plays (seconds); drum kicks and snares count a little more
      const P = r.loopLen, off = r.offset || 0, s0 = spb(), hits = [];
      for (let k = Math.floor(off / P); k * P - off < r.len; k++) for (const e of r.events) {
        if (e.b >= P) continue; const x = k * P + e.b - off; if (x < 0 || x >= r.len) continue;
        hits.push({ t: x * s0, w: e.r === 'drums' ? (e.n === 0 ? 2 : e.n === 2 ? 1.5 : 1) : 1 });
      }
      return hits.sort((p, q) => p.t - q.t);
    }
    $('smx-tempo-find').addEventListener('click', async () => {
      const r = targets()[0]; if (!r) return;
      $('smx-tempo-found').textContent = 'Listening…'; await new Promise(x => setTimeout(x, 30));
      let res = null;
      if (isAudio()) { // heard in the original: its real tempo, then what that plays at now
        const pcm = pcms.get(r.src || r.aid); if (!pcm) return;
        res = await findTempoAsync(pcm, r.sr, playOf(r)); if (res) res.bpm /= fitOf(r);
      } else res = findTempoFromNotes(notesHits(r), soundsAt(r)); // heard as it plays now
      setFound(r, res ? res.bpm : 0, res ? res.sure : 0);
    });
    // what it was found (or tapped, or corrected) to play at, as it sounds now: remembered as its real tempo
    function setFound(r, v, sure) {
      if (v > 0) {
        if (r.events) { r.q = +(song.bpm / v).toFixed(6); if (Math.abs(r.q - 1) < 1e-4) delete r.q; }
        else r.play = +(v * fitOf(r)).toFixed(2);
        persist();
      }
      found = { bpm: v, sure, src: keyOfR(r) }; paintSpeed();
    }
    $('smx-tempo-half').addEventListener('click', () => { const r = targets()[0]; if (r && found?.bpm) setFound(r, found.bpm / 2, 1); });
    $('smx-tempo-double').addEventListener('click', () => { const r = targets()[0]; if (r && found?.bpm) setFound(r, found.bpm * 2, 1); });
    /* Tap the beat: it plays (just this block, looping) and you tap along; the tempo of your taps is the one. If the
     * finder heard something close to it (or to half, double, a third…), that's used, as it's more exact. */
    let taps = [], tapping = null, tapV = 0;
    function tapStart() {
      const r = targets()[0]; if (!r) return;
      tapping = r; taps = []; tapV = 0;
      $('smx-tap').hidden = false; $('smx-tempo-fix').hidden = true; $('smx-tap-use').disabled = true;
      $('smx-tap-say').textContent = 'It’s playing: tap along with the beat (click Tap, or press Space). 4 taps or more.';
      if (playing) stop(true);
      setAudition(r); startAt = r.start; play();
      $('smx-tap-pad').focus();
    }
    function tapEnd() {
      if (!tapping) return; tapping = null; $('smx-tap').hidden = true;
      if (playing) stop(true); setAudition(null); paintSpeed();
    }
    function tap() {
      if (!tapping) return;
      const t = performance.now();
      if (taps.length && t - taps[taps.length - 1] > 2500) taps = []; // a long pause: start again
      taps.push(t); if (taps.length > 16) taps.shift();
      const pad = $('smx-tap-pad'); pad.classList.remove('hit'); void pad.offsetWidth; pad.classList.add('hit');
      if (taps.length < 4) { $('smx-tap-say').textContent = 'Keep going… (' + taps.length + ')'; return; }
      const gaps = taps.slice(1).map((x, i) => x - taps[i]).sort((a, b) => a - b), med = gaps[gaps.length >> 1];
      let v = 60000 / med;
      const heard = found && found.src === keyOfR(tapping) && found.bpm > 0 ? found.bpm : 0;
      if (heard) for (const m of [1, 1 / 2, 2, 1 / 3, 3, 2 / 3, 3 / 2]) if (Math.abs(heard * m / v - 1) < 0.04) { v = heard * m; break; }
      tapV = Math.round(v * 10) / 10;
      $('smx-tap-say').textContent = 'You’re tapping about ' + Math.round(tapV) + ' BPM (' + taps.length + ' taps). Keep tapping to be surer, or use it.';
      $('smx-tap-use').disabled = false;
    }
    $('smx-tempo-tap').addEventListener('click', tapStart);
    $('smx-tap-pad').addEventListener('pointerdown', ev => { ev.preventDefault(); tap(); });
    $('smx-tap-pad').addEventListener('keydown', ev => { if ((ev.key === ' ' || ev.key === 'Enter') && !ev.repeat) { ev.preventDefault(); ev.stopPropagation(); tap(); } });
    $('smx-tap-pad').addEventListener('click', ev => ev.preventDefault());
    $('smx-tap-use').addEventListener('click', () => { const r = tapping, v = tapV; tapEnd(); if (r && v > 0) setFound(r, v, 1); });
    $('smx-tap-cancel').addEventListener('click', tapEnd);
    mixDlg.addEventListener('close', tapEnd);
    $('smx-tempo-fit').addEventListener('click', () => {
      if (!found) return; const was = Math.round(found.bpm);
      setSoundsAt(() => song.bpm, 'Fitting it to the song…');
      say('Now in time at ' + song.bpm + ' BPM (it was playing at about ' + was + '). If its first beat is a little off, drag the block into place.'); found = null;
    });
    $('smx-tempo-song').addEventListener('click', () => {
      const r0 = targets()[0]; if (!found || !r0) return;
      if (isAudio()) { // the song takes the tempo it was played at; the take plays untouched, every other recording is fitted
        const b = Math.max(40, Math.min(240, Math.round(playOf(r0))));
        { const was = song.bpm; song.bpm = b; retime(was); }
        applyPitch(r => { r.play = playOf(r); retempo(r, r.play); }, 'Setting the song to ' + b + ' BPM…', list => makeRoom(list)).then(() => { fitAll(); say('The song is now ' + b + ' BPM, the tempo this was played at.'); found = null; paintSpeed(); });
      } else { // the notes stay where they sound; the song (and every other track) moves to their tempo
        const b = Math.max(40, Math.min(240, Math.round(soundsAt(r0)))), old = song.bpm, list = targets();
        for (const r of list) { scaleNotes(r, b / old); const q = (r.q > 0 ? r.q : 1) * b / old; if (Math.abs(q - 1) < 1e-3) delete r.q; else r.q = +q.toFixed(6); }
        { const was = song.bpm; song.bpm = b; retime(was); } makeRoom(list); commit(); fitAll();
        say('The song is now ' + b + ' BPM, the tempo these notes play at.'); found = null; paintSpeed();
      }
    });
    function paintSpeed() {
      if (!mixing) return; const audio = isAudio(), r = targets()[0];
      if (!r) { $('smx-speed-now').textContent = ''; return; }
      mixDlg.querySelectorAll('[data-speed-a]').forEach(b => { b.hidden = false; });
      const V = tbpmWant ?? soundsAt(r), inTime = Math.abs(V - song.bpm) < 0.3, f = found && found.src === keyOfR(r) ? found : null;
      $('smx-tbpm').textContent = String(Math.round(V * 10) / 10);
      $('smx-speed-now').textContent = inTime ? 'In time with the song’s ' + song.bpm + ' BPM' : (V > song.bpm ? 'Faster' : 'Slower') + ' than the song (' + song.bpm + ' BPM): ' + Math.round(V / song.bpm * 100) + '%';
      $('smx-tempo-acts').hidden = !f || !(f.bpm > 0) || Boolean(tapping);
      $('smx-tempo-fix').hidden = !f || Boolean(tapping); // after Find: Half / Double / Tap the beat (Tap even if it found nothing)
      $('smx-tempo-half').hidden = !(f?.bpm / 2 >= 25); $('smx-tempo-double').hidden = !(f?.bpm > 0 && f.bpm * 2 <= 320);
      if (f?.bpm > 0) { $('smx-tempo-half').textContent = 'Half: ' + Math.round(f.bpm / 2); $('smx-tempo-double').textContent = 'Double: ' + Math.round(f.bpm * 2); }
      $('smx-tempo-found').textContent = !f ? '' : !(f.bpm > 0) ? 'No steady beat found in ' + (audio ? 'this take.' : 'these notes.')
        : (Math.abs(f.bpm - song.bpm) / song.bpm < 0.012 ? 'It’s in time: it plays at about ' + Math.round(f.bpm) + ' BPM.' : 'It plays at about ' + Math.round(f.bpm) + ' BPM; the song is ' + song.bpm + '.') + (f.sure < 0.35 ? ' Not a very steady beat, so this is a guess.' : '');
      $('smx-tempo-fit').textContent = 'Fit it to the song (' + song.bpm + ' BPM)';
      $('smx-tempo-song').textContent = 'Set the song to ' + Math.round(audio ? playOf(r) : soundsAt(r)) + ' BPM';
    }

    /* ---- Mix → Amp: re-amp a recorded take (rendered from the original, which is kept) ---- */
    $('smx-amp-presets').replaceChildren(...Object.entries(AMP_PRESETS).map(([id, pr]) => { const b = el('button', null, pr.name); b.type = 'button'; b.dataset.preset = id; b.addEventListener('click', () => setAmp({ ...pr, on: true })); return b; }));
    $('smx-amp-knobs').replaceChildren(...AMP_KNOBS.map(([k, name]) => {
      const row = el('label', 'smx-row amp-k'); row.dataset.ak = k;
      const inp = el('input'); inp.type = 'range'; inp.min = '0'; inp.max = '10'; inp.step = '0.5';
      inp.addEventListener('input', () => { row.querySelector('b').textContent = (+inp.value).toFixed(1).replace(/\.0$/, ''); });
      inp.addEventListener('change', () => setAmp({ [k]: +inp.value, on: true }));
      row.append(el('span', null, name), inp, el('b')); return row;
    }));
    $('smx-amp-on').addEventListener('click', () => { const r = targets()[0]; setAmp(r?.amp?.on ? { on: false } : { ...(r?.amp || AMP_PRESETS.clean), on: true }); });
    function setAmp(next) {
      applyPitch(r => { if (next.on === false) delete r.amp; else r.amp = cleanAmp({ ...(r.amp || AMP_PRESETS.clean), ...next }); }, next.on === false ? 'Back to the original…' : 'Running it through the amp…').then(() => { paintAmpMix(); });
    }
    function paintAmpMix() {
      const audio = mixing?.t.kind === 'audio'; $('smx-amp').hidden = !audio; if (!audio) return;
      const a = targets()[0]?.amp, on = Boolean(a?.on), cur = on ? Object.keys(AMP_PRESETS).find(id => AMP_KNOBS.every(([k]) => AMP_PRESETS[id][k] === a[k]) && AMP_PRESETS[id].cab === a.cab) : null;
      $('smx-amp-on').setAttribute('aria-pressed', String(on));
      $('smx-amp-presets').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.preset === cur)));
      $('smx-amp-knobs').hidden = !on;
      $('smx-amp-knobs').querySelectorAll('[data-ak]').forEach(row => { const v = on ? a[row.dataset.ak] : AMP_PRESETS.clean[row.dataset.ak], inp = row.querySelector('input'); if (document.activeElement !== inp) inp.value = String(v); row.querySelector('b').textContent = (+v).toFixed(1).replace(/\.0$/, ''); });
    }
    /* ---- Pitch & voice: move blocks up or down (notes move; audio is pitch-shifted), and auto-tune recorded takes ---- */
    const targets = () => (mixing.rs || mixing.t.regions);
    const SCALE_NAME = () => ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][app.key] + ' ' + (app.scales.get(app.scale)?.[0] || '').toLowerCase();
    function paintPitch() {
      const list = targets(), r = list[0], audio = mixing.t.kind === 'audio', drums = mixing.t.role === 'drums' && !audio;
      const semi = r?.semi || 0;
      $('smx-semi').textContent = (semi > 0 ? '+' : '') + semi;
      $('smx-semi-hint').textContent = drums ? 'drum hits don’t change pitch' : semi === 12 ? '1 octave up' : semi === -12 ? '1 octave down' : semi === 24 ? '2 octaves up' : semi === -24 ? '2 octaves down' : 'semitones';
      mixDlg.querySelectorAll('[data-semi]').forEach(b => { b.disabled = drums || !list.length; });
      const tu = r?.tune;
      $('smx-tune-wrap').hidden = !audio;
      $('smx-vocal').hidden = !audio; // a voice preset only makes sense on a recording
      mixDlg.querySelector('.smx-pitch').hidden = drums; // drum hits have no pitch to change
      mixDlg.querySelector('.smx-pitch .mx-title').textContent = audio ? 'Pitch & voice' : 'Pitch';
      $('smx-tune').setAttribute('aria-pressed', String(Boolean(tu?.on)));
      $('smx-tune-key').textContent = 'to ' + SCALE_NAME() + ' (change the key with KEY at the top)';
      mixDlg.querySelectorAll('.smx-tune-row').forEach(x => { x.hidden = !tu?.on; });
      const fx = r?.fix;
      $('smx-fix-wrap').hidden = !audio;
      $('smx-fix').setAttribute('aria-pressed', String(Boolean(fx?.on)));
      mixDlg.querySelectorAll('.smx-fix-row').forEach(x => { x.hidden = !fx?.on; });
      const fc = fx?.center ?? 0.8, fd = fx?.drift ?? 0.15;
      if (document.activeElement !== $('smx-fc')) $('smx-fc').value = String(fc);
      if (document.activeElement !== $('smx-fd')) $('smx-fd').value = String(fd);
      $('smx-fc-n').textContent = Math.round(fc * 100) + '%'; $('smx-fd-n').textContent = fd <= 0.02 ? 'Off' : Math.round(fd * 100) + '%';
      mixDlg.querySelectorAll('[data-fixsnap]').forEach(b => b.setAttribute('aria-pressed', String((fx?.snap || 'note') === b.dataset.fixsnap)));
      $('smx-fix-note').textContent = fx?.on ? 'Each note you sang moves onto ' + (fx.snap === 'key' ? 'the nearest note of ' + SCALE_NAME() : 'its nearest note') + '; slides and vibrato stay yours. Your original take is kept.' : '';
      const amt = tu?.amount ?? 0.8, spd = tu?.speed ?? 0.25;
      if (document.activeElement !== $('smx-amt')) $('smx-amt').value = String(amt);
      if (document.activeElement !== $('smx-spd')) $('smx-spd').value = String(spd);
      $('smx-amt-n').textContent = amt >= 0.95 ? 'Hard' : amt <= 0.45 ? 'Natural' : Math.round(amt * 100) + '%';
      $('smx-spd-n').textContent = spd <= 0.05 ? 'Instant' : spd >= 0.7 ? 'Smooth' : Math.round(spd * 100) + '%';
      $('smx-tune-note').textContent = audio ? 'Your original recording is kept: turn these off to hear it again.' : drums ? '' : 'Notes move up or down exactly; auto-tune is for recorded audio.';
    }
    // render a take with its pitch settings (kept from the original, cached by settings)
    const tuneCache = new Map();
    async function reprocess(r) {
      if (!r.src) r.src = r.aid;
      const src = pcms.get(r.src); if (!src) return;
      const tune = r.tune?.on ? { key: r.tune.key, scale: r.tune.scale, amount: r.tune.amount, speed: r.tune.speed } : null;
      // Correct pitch (note by note): the song's key when snapping to it, else the nearest note
      const fix = r.fix?.on ? { center: r.fix.center ?? 0.8, drift: r.fix.drift ?? 0.15, ...(r.fix.snap === 'key' ? { key: app.key, scale: app.scales.get(app.scale)?.[1] || null } : {}) } : null;
      const edits = (r.edits || []).filter(e => e.d || e.dr), amp = r.amp?.on ? cleanAmp(r.amp) : null;
      const f = +fitOf(r).toFixed(4), fit = Math.abs(f - 1) > 0.002;
      if (fit) r.fit = song.bpm; else delete r.fit; // the song tempo the playing version was made for
      if (!r.semi && !tune && !fix && !edits.length && !amp && !fit) { r.aid = r.src; return; }
      const key = r.src + '|' + (r.semi || 0) + '|' + JSON.stringify(tune) + '|' + JSON.stringify(fix) + '|' + JSON.stringify(edits) + '|' + JSON.stringify(amp) + '|' + (fit ? f : 1);
      if (tuneCache.has(key) && pcms.has(tuneCache.get(key))) { r.aid = tuneCache.get(key); return; }
      let out = src, side = !tune && !fix && !edits.length && !amp ? pcms.get(sideId(r.src)) || null : null; // (tuning and the amp work on one voice: mono)
      if (side && r.semi) [out, side] = await transposeAsync(src, side, r.sr, r.semi); else if (r.semi || tune || fix || edits.length) out = await pitchAsync(src, r.sr, { semi: r.semi || 0, tune, fix, edits });
      if (amp) out = await ampRender(out, r.sr, amp);
      if (fit) [out, side] = await stretchPairAsync(out, side, r.sr, f); // played at the song's tempo, same pitch (in the background: nothing stutters)
      const aid = newAid(); keepAudio(aid, out, side); tuneCache.set(key, aid); peakCache.delete(aid);
      r.aid = aid;
    }
    /* Tidy-up: every tempo, pitch or amp change makes a new full-length version of a take. Versions that neither the
     * song nor any undo step uses any more are let go (memory and this device's storage), a little after you stop
     * editing. Originals (r.src) are always kept while anything refers to them. */
    let versions = (store.get('songVersions', []) || []).filter(v => v && v.json); // [{ at, name, json }], newest first
    const keepVersions = v => { versions = v.slice(0, 15); store.set('songVersions', versions); };
    let pruneT = 0;
    function prune() {
      clearTimeout(pruneT);
      pruneT = setTimeout(() => {
        if (playing || rec || fitting && fittingBusy) { prune(); return; }
        const used = new Set(), grab = j => { if (typeof j !== 'string') return; for (const m of j.matchAll(/"(?:aid|src)":"([^"]+)"/g)) used.add(m[1]); };
        for (const t of song.tracks) for (const r of t.regions) for (const id of aidsOf(r)) used.add(id);
        grab(base); hist.forEach(grab); fut.forEach(grab); versions.forEach(v => grab(v.json));
        for (const id of [...used]) used.add(sideId(id));
        if (lab) for (const t of song.tracks) for (const r of t.regions) if (lab.regions.includes(r.id)) { used.add(r.aid); used.add(r.src); }
        let freed = 0;
        for (const id of [...pcms.keys()]) {
          if (used.has(id)) continue;
          freed += pcms.get(id)?.length || 0; pcms.delete(id); AudioStore.del(id).catch(() => {}); peakCache.delete(id);
          for (const k of [...bufs.keys()]) if (k.startsWith(id + '@')) bufs.delete(k);
          for (const [k, v] of tuneCache) if (v === id) tuneCache.delete(k);
        }
        if (freed) console.info('[song] freed ' + Math.round(freed * 4 / 1048576) + ' MB of unused recording versions');
      }, 4000);
    }
    let fittingBusy = false;
    /* Recordings follow the song's tempo: any take not yet fitted to it is stretched (from its original) to match.
     * Runs after a tempo change, and when a song opens at a tempo its takes weren't fitted to. */
    const fittedTo = r => (r.fit > 0 ? r.fit : tbpm(r)); // the song tempo its playing version was made for (unstretched: the tempo it's in time at)
    let fitting = 0;
    async function fitAll(quiet) {
      const job = ++fitting;
      const todo = song.tracks.filter(t => t.kind === 'audio').flatMap(t => t.regions).filter(r => pcms.has(r.src || r.aid) && Math.abs(fittedTo(r) - song.bpm) > 0.01);
      if (!todo.length) return;
      if (!quiet) say('Fitting ' + todo.length + (todo.length === 1 ? ' recording' : ' recordings') + ' to ' + song.bpm + ' BPM…');
      fittingBusy = true;
      try { for (const r of todo) { if (job !== fitting) return; await new Promise(x => setTimeout(x, 0)); await reprocess(r); peakCache.delete(r.aid); } }
      finally { if (job === fitting) fittingBusy = false; }
      if (job !== fitting) return;
      base = snapshot(); // the fitted versions are part of where undo comes back to
      persist(); render(); if (playing && !rec) resync();
      if (!quiet) say('Recordings now play at ' + song.bpm + ' BPM.');
    }
    // Re-amping: the take goes through the same amp as the live one, at about the level a guitar comes in at
    async function ampRender(pcm, sr, a) {
      const ctx = new OfflineAudioContext(1, pcm.length, sr);
      const buf = ctx.createBuffer(1, pcm.length, sr); buf.getChannelData(0).set(pcm);
      const s0 = ctx.createBufferSource(); s0.buffer = buf;
      const pre = ctx.createGain(); pre.gain.value = 0.35; // a take is levelled up to full; a guitar going in live is quieter
      const amp = await makeAmp(ctx); amp.set(a, true);
      s0.connect(pre); pre.connect(amp.input); amp.output.connect(ctx.destination); s0.start();
      const out = new Float32Array((await ctx.startRendering()).getChannelData(0));
      return levelTake(out, sr, -4 + (a.volume - 6.5) * 2); // the Volume knob, around the level every take sits at
    }
    let pitchJob = 0;
    async function applyPitch(change, msg = 'Working on the pitch…', after) {
      const list = targets(); if (!list.length) return;
      list.forEach(change);
      paintPitch();
      if (mixing.t.kind === 'audio') {
        const job = ++pitchJob; $('smx-busy').textContent = msg;
        await new Promise(r => setTimeout(r, 30));
        for (const r of list) { if (job !== pitchJob) return; await reprocess(r); await new Promise(x => setTimeout(x, 0)); }
        if (job !== pitchJob) return;
        $('smx-busy').textContent = 'Done';
        setTimeout(() => { if ($('smx-busy').textContent === 'Done') $('smx-busy').textContent = ''; }, 1400);
      }
      after?.(list);
      commit();
    }
    mixDlg.querySelectorAll('[data-semi]').forEach(b => b.addEventListener('click', () => {
      const d = +b.dataset.semi; applyPitch(r => { r.semi = Math.max(-24, Math.min(24, (r.semi || 0) + d)); });
    }));
    const tuneSet = () => ({ key: app.key, scale: app.scales.get(app.scale)?.[1] || [0, 2, 4, 5, 7, 9, 11] });
    $('smx-tune').addEventListener('click', () => { const on = $('smx-tune').getAttribute('aria-pressed') !== 'true'; applyPitch(r => { r.tune = on ? { amount: 0.8, speed: 0.25, ...(r.tune || {}), on: true, ...tuneSet() } : { ...(r.tune || {}), on: false }; }); });
    for (const [id, k] of [['smx-amt', 'amount'], ['smx-spd', 'speed']]) {
      $(id).addEventListener('input', () => { targets().forEach(r => { if (r.tune) r.tune[k] = +$(id).value; }); paintPitch(); });
      $(id).addEventListener('change', () => applyPitch(r => { if (r.tune) { r.tune[k] = +$(id).value; Object.assign(r.tune, tuneSet()); } }));
    }
    // Correct pitch: note by note (the Melodyne way). Sliders move as you drag; the take is worked out when you let go.
    $('smx-fix').addEventListener('click', () => { const on = $('smx-fix').getAttribute('aria-pressed') !== 'true'; applyPitch(r => { r.fix = on ? { center: 0.8, drift: 0.15, snap: 'note', ...(r.fix || {}), on: true } : { ...(r.fix || {}), on: false }; }, on ? 'Correcting the pitch, note by note…' : 'Back to how you sang it…'); });
    for (const [id, k] of [['smx-fc', 'center'], ['smx-fd', 'drift']]) {
      $(id).addEventListener('input', () => { targets().forEach(r => { if (r.fix) r.fix[k] = +$(id).value; }); paintPitch(); });
      $(id).addEventListener('change', () => applyPitch(r => { if (r.fix) r.fix[k] = +$(id).value; }, 'Correcting the pitch…'));
    }
    mixDlg.querySelectorAll('[data-fixsnap]').forEach(b => b.addEventListener('click', () => applyPitch(r => { if (r.fix) r.fix.snap = b.dataset.fixsnap; }, 'Correcting the pitch…')));
    // a good starting point for a voice: rumble cut, even level, softer esses, a touch of warmth and space
    $('smx-vocal').addEventListener('click', () => {
      const preset = { lowcut: 100, comp: true, deess: 0.45, warmth: 0.15, gate: 0.12, rev: 0.18, high: 2 };
      for (const [k, v] of Object.entries(preset)) setMix(k, v, false);
      commit(); paintMix();
      $('smx-busy').textContent = 'Vocal preset on: adjust anything to taste';
    });
    function setMix(k, v, save) {
      const { t, rs } = mixing;
      if (rs) for (const r of rs) { if (k === 'vol') r.gain = fad(v); else r.mix = { ...(r.mix || {}), [k]: v }; }
      else if (k === 'vol') t.vol = fad(v);
      else if (k === 'pan') t.pan = v; else t.mix = { ...(t.mix || {}), [k]: v };
      if (playing) { // hear it straight away
        if (!rs) { if (k === 'vol') Engine.automate(ch(t), trackPts(t, origin)); else { Engine.setStrip(ch(t), { ...t.mix, pan: t.pan }); knobLines(ch(t), t, origin); } }
        else if (k !== 'vol' && Engine.ctx()) for (const r of rs) if (hasMix(r)) Engine.setStrip(chOf(t, r), { ...t.mix, pan: t.pan, ...r.mix });
      }
      paintMix();
      if (save) commit();
    }
    mixDlg.querySelectorAll('.smx-row[data-k]').forEach(row => {
      const inp = row.querySelector('input'), k = row.dataset.k;
      inp.addEventListener('input', () => setMix(k, +inp.value, false));
      inp.addEventListener('change', () => setMix(k, +inp.value, true));
      inp.addEventListener('dblclick', () => setMix(k, k === 'vol' ? 1 : MIX0[k] || 0, true));
    });
    mixDlg.querySelectorAll('[data-ks]').forEach(s => s.addEventListener('change', () => setMix(s.dataset.ks, s.value, true)));
    $('smx-duckby').addEventListener('change', () => { if ($('smx-duckby').value && !(mixing.t.mix?.duck > 0)) mixing.t.mix = { ...(mixing.t.mix || {}), duck: 0.6 }; setMix('duckBy', $('smx-duckby').value, true); });
    $('smx-comp').addEventListener('click', () => setMix('comp', $('smx-comp').getAttribute('aria-pressed') !== 'true', true));
    $('smx-reset').addEventListener('click', () => { const { t, rs } = mixing; if (rs) for (const r of rs) { delete r.mix; r.gain = 1; } else { t.mix = {}; t.pan = 0; t.vol = 1; } if (playing) setupStrips(origin); commit(); paintMix(); });
    mixDlg.addEventListener('close', () => { $('smx-busy').textContent = ''; });
    $('smx-done').addEventListener('click', () => mixDlg.close());
    mixDlg.querySelector('.close').addEventListener('click', () => mixDlg.close());
    mixDlg.addEventListener('close', () => { mixing = null; render(); applyHeld(); });

    /* ---- the block you tapped: its tools ---- */
    const fmtLen = b => (b % bpb() === 0 ? b / bpb() + (b === bpb() ? ' bar' : ' bars') : +b.toFixed(2) + ' beats');
    /* ---- selecting: one block (click), a loop's blocks together (click any of them), more (Shift-click, a box dragged
     * across empty space, ⌘A). Everything selected moves, copies, duplicates, mutes, fades and deletes together. ---- */
    const trackOfR = r => song.tracks.find(t => t.regions.includes(r));
    const isPicked = r => picked.has(r) || sel?.r === r;
    function group() { // the selected blocks, as [{ t, r }]
      const out = []; for (const r of picked) { const t = trackOfR(r); if (t) out.push({ t, r }); }
      if (!out.length && sel && song.tracks.includes(sel.t) && sel.t.regions.includes(sel.r)) out.push(sel);
      return out;
    }
    const grpOf = r => [r]; // every block on its own
    function paintSel() { grid.querySelectorAll('.arr-rg').forEach(b => { const t = song.tracks[+b.closest('.arr-lane')?.dataset.ti], r = t?.regions.find(x => x.id === b.dataset.rid); b.classList.toggle('sel', Boolean(r && isPicked(r))); }); paintRegionTools(); }
    function paintRegionTools() {
      const box = $('arr-region-tools'), g = group(), on = g.length > 0;
      if (!on) { sel = null; picked.clear(); } else if (!sel || !g.some(x => x.r === sel.r)) sel = g[0];
      box.dataset.on = String(Boolean(on) && !rec); if (!on) return; // there while playing too (not while recording)
      const { t, r } = sel, many = g.length > 1;
      $('arr-sel-name').textContent = many ? g.length + ' blocks selected' : t.name + ' · bar ' + (Math.floor(r.start / bpb() + 1e-9) + 1);
      for (const id of ['rg-edit', 'rg-take-notes', 'rg-split', 'rg-takes']) $(id).hidden = many;
      $('rg-join').hidden = !many || !g.every(x => x.t === t); $('rg-silence').hidden = $('rg-inst').hidden = !g.every(x => x.t.kind === 'audio');
      document.querySelector('.rg-oct').hidden = g.every(x => x.t.kind === 'notes' && x.t.role === 'drums'); // drum hits have no pitch
      $('rg-mute').textContent = g.every(x => x.r.muted) ? 'Unmute' : 'Mute';
      if (many) { $('rg-fin').value = String(r.fin || 0); $('rg-fout').value = String(r.fout || 0); const gv = Math.sqrt(r.gain ?? 1); if (document.activeElement !== $('rg-vol')) $('rg-vol').value = String(gv); $('rg-vol-n').textContent = Math.round(gv * 100) + '%'; return; }
      $('rg-edit').hidden = t.kind !== 'notes'; $('rg-take-notes').hidden = t.kind !== 'audio';
      $('rg-takes').hidden = !r.takes; if (r.takes) $('rg-takes').textContent = 'Takes (' + r.takes.length + ')';
      const inside = startAt > r.start + 1e-6 && startAt < regionEnd(r) - 1e-6;
      $('rg-split').disabled = !inside; $('rg-split').title = inside ? '' : 'Put the playhead inside this block first (click the ruler)';
      $('rg-mute').textContent = r.muted ? 'Unmute' : 'Mute';
      $('rg-fin').value = String(r.fin || 0); $('rg-fout').value = String(r.fout || 0);
      const gv = Math.sqrt(r.gain ?? 1); if (document.activeElement !== $('rg-vol')) $('rg-vol').value = String(gv); $('rg-vol-n').textContent = Math.round(gv * 100) + '%';
    }
    // Duplicate: the selection again, right after itself (a loop's copy is a group of its own)
    $('rg-dup').addEventListener('click', () => {
      const g = group(); if (!g.length) return;
      const a = Math.min(...g.map(x => x.r.start)), b = Math.max(...g.map(x => regionEnd(x.r))), grps = new Map(), copies = [];
      for (const { t, r } of g) { const c = JSON.parse(JSON.stringify(r)); c.id = newId(); c.start = r.start + (b - a); if (r.grp) { if (!grps.has(r.grp)) grps.set(r.grp, newId()); c.grp = grps.get(r.grp); } t.regions.push(c); copies.push({ t, r: c }); }
      makeRoom(copies.map(x => x.r));
      picked = new Set(copies.map(x => x.r)); sel = copies[0]; commit(); revealBeat(b);
    });
    $('rg-del').addEventListener('click', () => delSel());
    function delSel() {
      const g = group(); if (!g.length) return;
      for (const { t, r } of g) t.regions = t.regions.filter(x => x !== r);
      sel = null; picked.clear(); commit();
      if (g.length > 1) say('Deleted ' + g.length + ' blocks · ⌘Z brings them back');
    }
    $('rg-mute').addEventListener('click', () => { const g = group(); if (!g.length) return; const on = !g.every(x => x.r.muted); g.forEach(x => { x.r.muted = on; }); commit(); });
    // cut a block in two at beat p; returns the right-hand piece
    function splitAt(t, r, p) {
      if (!(p > r.start + 1e-6 && p < regionEnd(r) - 1e-6)) return null;
      const right = JSON.parse(JSON.stringify(r)); right.id = newId(); // (split halves stay in the block's group)
      const cut = p - r.start;
      right.start = p; right.len = r.len - cut; right.fin = 0;
      right.offset = (r.offset || 0) + (t.kind === 'notes' ? cut : cut * tk(r));
      r.len = cut; r.fout = 0;
      t.regions.push(right); return right;
    }
    $('rg-split').addEventListener('click', () => {
      if (!sel) return; const right = splitAt(sel.t, sel.r, startAt); if (!right) return;
      sel = { t: sel.t, r: right }; commit();
    });

    /* ---- a section of one track: drag across it (⬚ Select section, or Shift-drag), then mix or mute just that stretch ---- */
    let range = null, rangeMode = false; // range: { t, a, b } in beats
    $('arr-range-btn').addEventListener('click', () => { rangeMode = !rangeMode; $('arr-range-btn').setAttribute('aria-pressed', String(rangeMode)); if (!rangeMode) range = null; say(rangeMode ? 'Drag across a track to pick the stretch you want to change.' : ''); render(); });
    /* The section you edit: a stretch of one track (⬚ Select section / Shift-drag), or, dragged along the ruler, the
     * same stretch of every track. Like GarageBand: cut, copy, delete, close the gap, paste at the play line. */
    const selTracks = () => (range ? [range.t] : cycle ? song.tracks : []);
    const selSpan = () => (range ? { a: range.a, b: range.b } : cycle ? { a: cycle.a, b: cycle.b } : null);
    // cut the blocks at the section's edges, and give back the pieces inside it
    function rangeBlocks() {
      const sp = selSpan(); if (!sp) return [];
      const out = [];
      for (const t of selTracks()) {
        for (const r of [...t.regions]) splitAt(t, r, sp.a);
        for (const r of [...t.regions]) splitAt(t, r, sp.b);
        out.push(...t.regions.filter(r => r.start >= sp.a - 1e-6 && regionEnd(r) <= sp.b + 1e-6));
      }
      return out;
    }
    function paintRange() {
      if (range && !song.tracks.includes(range.t)) range = null;
      const box = $('arr-range-tools'), on = Boolean(range) || (Boolean(cycle) && !sel);
      box.dataset.on = String(on && !(playing && rec));
      $('arr-region-tools').dataset.hide = String(on);
      paintEdit();
      if (!on) return;
      const { a, b } = selSpan(), ts = selTracks(), inside = ts.flatMap(t => t.regions.filter(r => r.start < b && regionEnd(r) > a));
      $('arr-range-name').textContent = (range ? range.t.name : 'All tracks') + ' · ' + barsText(a, b);
      $('rs-mix').hidden = !range;
      for (const id of ['rs-mix', 'rs-mute', 'rs-cut', 'rs-copy', 'rs-del']) $(id).disabled = !inside.length;
      $('rs-close').disabled = !ts.some(t => t.regions.some(r => r.start < b || regionEnd(r) > a)) ;
      $('rs-mute').textContent = inside.length && inside.every(r => r.muted && r.start >= a - 1e-6 && regionEnd(r) <= b + 1e-6) ? 'Unmute section' : 'Mute section';
      $('rs-clear').textContent = range ? 'Clear' : 'Stop looping';
    }
    // the part of block r that lies inside [a, b), as a new block (its sound lines up exactly with the original)
    function pieceOf(t, r, a, b) {
      const s0 = Math.max(r.start, a), e0 = Math.min(regionEnd(r), b); if (e0 - s0 < 1e-6) return null;
      const c = JSON.parse(JSON.stringify(r)), cut = s0 - r.start;
      c.id = newId(); c.start = s0; c.len = e0 - s0; c.offset = (r.offset || 0) + (t.kind === 'notes' ? cut : cut * tk(r));
      if (cut > 1e-6) c.fin = 0; if (e0 < regionEnd(r) - 1e-6) c.fout = 0;
      return c;
    }
    let nextPaste = null;
    let clip = null; // { len, items: [{ tid, kind, role, name, sound, regions (starts from 0) }] }
    function copySpan(tracks, a, b) {
      const items = tracks.map(t => ({ tid: t.id, kind: t.kind, role: t.role, name: t.name, sound: t.sound,
        regions: t.regions.map(r => pieceOf(t, r, a, b)).filter(Boolean).map(c => ({ ...c, start: c.start - a })) })).filter(i => i.regions.length);
      if (!items.length) { say('There’s nothing there to copy.'); return false; }
      clip = { len: b - a, items }; paintEdit();
      return true;
    }
    function copyBlocks(g) {
      const a = Math.min(...g.map(x => x.r.start)), b = Math.max(...g.map(x => regionEnd(x.r))), byT = new Map();
      for (const { t, r } of g) { if (!byT.has(t)) byT.set(t, []); byT.get(t).push({ ...JSON.parse(JSON.stringify(r)), start: r.start - a }); }
      clip = { len: b - a, items: [...byT].map(([t, regions]) => ({ tid: t.id, kind: t.kind, role: t.role, name: t.name, sound: t.sound, regions })) };
      paintEdit(); return true;
    }
    // No stacked blocks: blocks you drop, stretch, duplicate or add win, and whatever of another block was under them on
    // the same track is cut away (like GarageBand). keep: the blocks that stay whole.
    function makeRoom(keep) {
      const keepSet = new Set(keep);
      for (const k of keep) {
        const t = trackOfR(k); if (!t) continue;
        const a = k.start, b = regionEnd(k);
        for (const r of [...t.regions]) if (!keepSet.has(r) && r.start < b - 1e-6 && regionEnd(r) > a + 1e-6) { splitAt(t, r, a); }
        for (const r of [...t.regions]) if (!keepSet.has(r) && r.start < b - 1e-6 && regionEnd(r) > b + 1e-6) { splitAt(t, r, b); }
        t.regions = t.regions.filter(r => keepSet.has(r) || !(r.start >= a - 1e-6 && regionEnd(r) <= b + 1e-6));
      }
    }
    function clearSpan(tracks, a, b) {
      for (const t of tracks) {
        for (const r of [...t.regions]) splitAt(t, r, a);
        for (const r of [...t.regions]) splitAt(t, r, b);
        t.regions = t.regions.filter(r => !(r.start >= a - 1e-6 && regionEnd(r) <= b + 1e-6));
      }
    }
    function delSpan(close) {
      const sp = selSpan(); if (!sp) return;
      const ts = selTracks(), d = sp.b - sp.a, all = !range;
      clearSpan(ts, sp.a, sp.b);
      if (close) { // pull everything after the section back, so there's no gap
        for (const t of ts) {
          for (const r of t.regions) if (r.start >= sp.b - 1e-6) r.start -= d;
          if (all) for (const k of Object.keys(AUTOS)) setPts(t, ptsOf(t, k).filter(p => p.at < sp.a || p.at >= sp.b).map(p => (p.at >= sp.b ? { ...p, at: p.at - d } : p)), k);
        }
        if (all) song.markers = song.markers.filter(m => m.at <= sp.a + 1e-6 || m.at >= sp.b).map(m => (m.at >= sp.b ? { ...m, at: m.at - d } : m)).filter((m, i, l) => l.findIndex(x => Math.abs(x.at - m.at) < 1e-6) === i);
        if (all) song.pins = song.pins.filter(m => m.at <= sp.a + 1e-6 || m.at >= sp.b).map(m => (m.at >= sp.b ? { ...m, at: m.at - d } : m));
        if (all) cycle = null;
      }
      say(close ? 'Deleted ' + barsText(sp.a, sp.b) + ' and closed the gap · ⌘Z undoes' : 'Deleted ' + barsText(sp.a, sp.b) + ' · ⌘Z undoes');
      commit();
    }
    function cutSpan() { const sp = selSpan(); if (sp && copySpan(selTracks(), sp.a, sp.b)) { delSpan(false); say('Cut ' + barsText(sp.a, sp.b) + ' · move the play line and ⌘V (Paste) to put it there'); } }
    // Paste at the play line. One track copied, and a track of the same kind picked: it goes there. Otherwise each
    // part goes back on the track it came from (made again if it's gone). What was there before is replaced.
    function paste(fromMouse) {
      if (!clip || rec) return;
      // ⌘V again without moving the mouse: the next copy goes right after the last one
      const m = fromMouse && mouseBeat != null ? (nextPaste && Math.abs(nextPaste.mouse - mouseBeat) < 1e-6 ? nextPaste.at : mouseBeat) : null;
      const at = m ?? startAt, pickT = range?.t || sel?.t || null;
      const fits = (t, i) => t && t.kind === i.kind && (t.kind === 'audio' || t.role === i.role), grps = new Map(), pasted = [];
      for (const i of clip.items) {
        let t = clip.items.length === 1 && fits(pickT, i) ? pickT : song.tracks.find(x => x.id === i.tid);
        if (!t) { t = { id: newId(), name: i.name, kind: i.kind, role: i.role, sound: i.sound, vol: 1, pan: 0, muted: false, solo: false, armed: false, mix: {}, regions: [] }; song.tracks.push(t); i.tid = t.id; }
        clearSpan([t], at, at + clip.len);
        for (const r of i.regions) { // a pasted loop is a group of its own
          const c = { ...JSON.parse(JSON.stringify(r)), id: newId(), start: at + r.start };
          if (r.grp) { if (!grps.has(r.grp)) grps.set(r.grp, newId()); c.grp = grps.get(r.grp); }
          t.regions.push(c); pasted.push(c);
        }
      }
      say('Pasted at ' + barBeat(at) + ' · ⌘V again pastes the next copy right after');
      nextPaste = m != null ? { mouse: mouseBeat, at: at + clip.len } : null;
      sel = null; picked = new Set(pasted); if (m == null) startAt = at + clip.len; commit(); // what you pasted is selected, ready to move
      if (m == null) revealBeat(at + clip.len); // (pasting at the mouse: the view stays put)
    }
    // ✂ Split at the play line: the selected block, or every block the line crosses (on the section's tracks, if one is picked)
    function splitLine(at = startAt) {
      if (rec) return;
      const inside = (t, r) => at > r.start + 1e-6 && at < regionEnd(r) - 1e-6;
      let n = 0;
      if (sel && inside(sel.t, sel.r)) { const right = splitAt(sel.t, sel.r, at); if (right) { n = 1; sel = { t: sel.t, r: right }; } }
      else for (const t of range ? [range.t] : song.tracks) for (const r of [...t.regions]) if (inside(t, r) && splitAt(t, r, at)) n++;
      if (!n) { say('The play line isn’t inside a block. Put it where you want the cut (hover or click the ruler), then ✂ Split.'); return; }
      say('Split ' + n + (n === 1 ? ' block' : ' blocks') + ' at ' + barBeat(at) + ' · ⌘Z undoes'); commit();
    }
    function paintEdit() {
      $('arr-paste').hidden = !clip;
      if (clip) $('arr-paste').textContent = 'Paste ' + (clip.len % bpb() ? +clip.len.toFixed(2) + (clip.len === 1 ? ' beat' : ' beats') : clip.len / bpb() + (clip.len === bpb() ? ' bar' : ' bars'));
      $('arr-split').disabled = Boolean(rec);
    }
    $('arr-split').addEventListener('mousedown', e => e.preventDefault());
    $('arr-split').addEventListener('click', () => splitLine());
    $('arr-paste').addEventListener('click', () => paste());
    $('rs-copy').addEventListener('click', () => { const sp = selSpan(); if (sp && copySpan(selTracks(), sp.a, sp.b)) say('Copied ' + barsText(sp.a, sp.b) + ' · move the play line and ⌘V (Paste) to put a copy there'); });
    $('rs-cut').addEventListener('click', () => cutSpan());
    $('rs-del').addEventListener('click', () => delSpan(false));
    $('rs-close').addEventListener('click', () => delSpan(true));
    $('rs-mix').addEventListener('click', () => {
      if (!range) return; const label = barsText(range.a, range.b), t = range.t;
      const rs = rangeBlocks(); if (!rs.length) return;
      hist.push(base); fut = []; base = snapshot(); dirty = true; persist(); // the cuts are one undo step
      openMix(t, null, rs, label);
    });
    $('rs-mute').addEventListener('click', () => {
      if (!selSpan()) return; const rs = rangeBlocks(); if (!rs.length) return;
      const on = !rs.every(r => r.muted); rs.forEach(r => { r.muted = on; }); commit();
    });
    $('rs-clear').addEventListener('click', () => { if (range) { range = null; render(); } else setCycle(null); });
    for (const [id, key] of [['rg-fin', 'fin'], ['rg-fout', 'fout']]) $(id).addEventListener('change', () => { const g = group(); if (!g.length) return; g.forEach(x => { x.r[key] = +$(id).value; }); commit(); });
    $('rg-edit').addEventListener('click', () => sel && editNotes(sel.t, sel.r));
    $('rg-take-notes').addEventListener('click', () => sel && sel.t.kind === 'audio' && openTakeNotes(sel.t, sel.r));

    /* ---- ♪ Notes: the notes you played in a recorded take, named, with the key. Drag one up or down and it changes in
     * the recording itself (the original is kept). → Notes track turns them into notes any instrument can play. ---- */
    const tnDlg = $('take-notes-dialog'); let TN_ROW = 18; // rows and pixels per second fit the window (see paintTake)
    let tn = null; // { t, r, info, edits: [{ a, b, d }], pick, pxs }
    function openTakeNotes(t, r) {
      tn = { t, r, info: null, edits: (r.edits || []).map(e => ({ ...e })), pick: null, picks: new Set(), pxs: 90, m: null };
      $('tn-title').textContent = t.name + ' · ' + barsText(r.start, regionEnd(r));
      $('tn-key').textContent = 'Finding the notes…'; $('tn-grid').replaceChildren(); $('tn-keys').replaceChildren(); $('tn-busy').textContent = '';
      tnDlg.showModal(); paintTn(); clearInterval(tnTimer); tnTimer = setInterval(paintTn, 300);
      analyze(srcOf(r), r.sr, info => {
        if (!tn || tn.r !== r) return; tn.info = info;
        // the pitch you actually sang, frame by frame (the line through each note), and each note's true average
        const p = pcms.get(srcOf(r));
        if (p && info.notes.length) {
          const f0 = pitchDetect(p, r.sr), m = new Float32Array(f0.length).fill(NaN), fs = PITCH_HOP / r.sr;
          for (let f = 0; f < f0.length; f++) if (f0[f] > 0) m[f] = 69 + 12 * Math.log2(f0[f] / 440);
          tn.m = m; tn.fs = fs;
          for (const nt of info.notes) {
            // the middle 70% of the note: slides in and out would pull its average off
            const v = []; for (let f = Math.floor((nt.t + nt.len * 0.15) / fs); f <= Math.ceil((nt.t + nt.len * 0.85) / fs) && f < m.length; f++) if (!isNaN(m[f]) && Math.abs(m[f] - nt.n) < 1) v.push(m[f]);
            v.sort((x, y) => x - y); nt.m = v.length ? v[v.length >> 1] : nt.n;
          }
        }
        paintTake();
      });
    }
    // Each note's edit: d = how far it moves (semitones, fractions allowed), dr = how much its wobble is steadied (0–1)
    const tnEdit = nt => tn.edits.find(e => Math.abs(e.a - nt.t) < 0.02) || null;
    const tnMove = nt => tnEdit(nt)?.d || 0;
    const tnMid = nt => (nt.m ?? nt.n) + (tn.r.semi || 0); // where you sang it (with the block's own transposition)
    function tnSet(nt, patch) {
      const old = tnEdit(nt) || { a: nt.t, b: nt.t + nt.len, d: 0 }, e = { ...old, ...patch };
      e.d = Math.round((e.d || 0) * 100) / 100; if (!(e.dr > 0.001)) delete e.dr;
      tn.edits = tn.edits.filter(x => Math.abs(x.a - nt.t) >= 0.02);
      if (e.d || e.dr) tn.edits.push(e);
      tnLive();
    }
    const tnSetMove = (nt, d) => tnSet(nt, { d });
    const tnPicked = () => (tn.picks.size ? [...tn.picks] : tn.pick != null ? [tn.pick] : []).map(i => tn.info.notes[i]).filter(Boolean);
    const centerOf = nt => Math.round(tnMid(nt) + tnMove(nt)) - tnMid(nt); // how far from where it was sung to the note it's nearest now (the whole move, not added to the one it has)
    const centsName = x => { const n = Math.round(x), c = Math.round((x - n) * 100); return noteName(n) + (Math.abs(c) >= 3 ? ' ' + (c > 0 ? '+' : '−') + Math.abs(c) + '¢' : ''); };
    /* ---- playing it while you edit: just this take (looping) or the song from here; a change is put into the recording
     * a moment after you make it, and you hear it on the next pass ---- */
    let tnSolo = store.get('notesSolo', true) !== false, tnApplyT = 0, tnTimer = 0;
    async function tnApply() { // the moves so far, into the recording (one undo step when the window closes)
      if (!tn) return false; const { r } = tn, now = JSON.stringify(tn.edits);
      if (JSON.stringify(r.edits || []) === now) return false;
      $('tn-busy').textContent = 'Changing the notes…'; await new Promise(x => setTimeout(x, 20));
      if (tn.edits.length) r.edits = tn.edits.map(e => ({ ...e })); else delete r.edits;
      const cur = tn; await reprocess(r); peakCache.delete(r.aid); persist(); cur.applied = true; // (the window may have closed meanwhile)
      $('tn-busy').textContent = ''; return true;
    }
    function tnLive() { if (!playing || !tn) return; clearTimeout(tnApplyT); tnApplyT = setTimeout(async () => { if (await tnApply() && playing) restart(); }, 250); }
    function paintTn() { $('tn-play').textContent = playing ? '■ Stop' : '▶ Play'; $('tn-solo').textContent = tnSolo ? 'Just this take' : 'With the song'; $('tn-solo').setAttribute('aria-pressed', String(tnSolo)); }
    $('tn-play').addEventListener('click', async () => {
      if (!tn) return; if (playing) { stop(); paintTn(); return; }
      await Engine.unlock(); await tnApply(); if (!tn) return;
      startAt = tn.r.start; setAudition(tnSolo ? tn.r : null); await play(); paintTn();
    });
    $('tn-solo').addEventListener('click', () => {
      tnSolo = !tnSolo; store.set('notesSolo', tnSolo);
      if (playing && tn) { setAudition(tnSolo ? tn.r : null); startAt = tn.r.start; restart(); }
      paintTn();
    });
    function paintTake() {
      const { info, r } = tn, notes = info.notes, semi = r.semi || 0;
      if (!notes.length) { $('tn-key').textContent = 'No clear notes found in this take. It works best on single notes (a melody, a solo, a bass line), not chords or drums.'; $('tn-to-notes').disabled = true; return; }
      $('tn-to-notes').disabled = false;
      const counts = new Map(); for (const nt of notes) { const nm = NN[(((Math.round(tnMid(nt) + tnMove(nt))) % 12) + 12) % 12]; counts.set(nm, (counts.get(nm) || 0) + 1); }
      const most = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(x => x[0]).join(' ');
      $('tn-key').textContent = (info.key != null ? 'Sounds like ' + keyName(info.key + semi, info.mode) + ' · ' : '') + notes.length + ' notes · mostly ' + most;
      const ps = notes.map(nt => tnMid(nt) + tnMove(nt)), lo = Math.floor(Math.min(...ps)) - 2, hi = Math.ceil(Math.max(...ps)) + 2, secs = (pcms.get(srcOf(r))?.length || 0) / r.sr;
      const box = $('tn-scroll'); // the take fills the window: rows as tall as fit (18–30 px), and its length across the width
      TN_ROW = Math.max(18, Math.min(30, Math.floor((box.clientHeight - 4) / (hi - lo + 1))));
      if (!tn.zoomed) tn.pxs = Math.max(60, (box.clientWidth - 60) / Math.max(1, secs));
      const W = Math.max(box.clientWidth - 56, secs * tn.pxs), H = (hi - lo + 1) * TN_ROW, grid = $('tn-grid'), keys = $('tn-keys');
      grid.style.width = W + 'px'; grid.style.height = H + 'px'; keys.style.height = H + 'px';
      keys.replaceChildren(...Array.from({ length: hi - lo + 1 }, (_, i) => { const n = hi - i, k = el('div', 'tn-k' + ([1, 3, 6, 8, 10].includes(((n % 12) + 12) % 12) ? ' black' : '') + (n % 12 === 0 ? ' c' : ''), noteName(n)); k.style.height = TN_ROW + 'px'; return k; }));
      // the part of the take that's in the block (trimmed off parts are dimmed)
      const a0 = (r.offset || 0), a1 = a0 + r.len * tk(r);
      const shade = el('div', 'tn-out'); shade.style.left = '0px'; shade.style.width = Math.max(0, a0 * tn.pxs) + 'px';
      const shade2 = el('div', 'tn-out'); shade2.style.left = a1 * tn.pxs + 'px'; shade2.style.width = Math.max(0, W - a1 * tn.pxs) + 'px';
      const rows = el('div', 'tn-rows'); for (let i = 0; i <= hi - lo; i++) { const n = hi - i; if ([1, 3, 6, 8, 10].includes(((n % 12) + 12) % 12)) { const b = el('i'); b.style.top = i * TN_ROW + 'px'; b.style.height = TN_ROW + 'px'; rows.append(b); } }
      // the pitch line: what you sang (moved and steadied as edited), through every note
      const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'tn-curve'); svg.setAttribute('width', W); svg.setAttribute('height', H);
      if (tn.m) {
        const fs = tn.fs, editAt = new Map(); // frame -> { d, dr, mid }
        for (const nt of notes) { const e = tnEdit(nt); if (!e) continue; for (let f = Math.floor(nt.t / fs); f <= Math.ceil((nt.t + nt.len) / fs); f++) editAt.set(f, { d: e.d || 0, dr: e.dr || 0, mid: nt.m ?? nt.n }); }
        let dpath = '';
        for (let f = 0, open = false; f < tn.m.length; f++) {
          const v = tn.m[f]; if (isNaN(v)) { open = false; continue; }
          const ed = editAt.get(f), y0 = v + (ed ? (ed.mid - v) * ed.dr + ed.d : 0) + semi;
          const x = (f * fs * tn.pxs).toFixed(1), y = ((hi - y0 + 0.5) * TN_ROW).toFixed(1);
          dpath += (open ? 'L' : 'M') + x + ' ' + y; open = true;
        }
        const path = document.createElementNS(NS, 'path'); path.setAttribute('d', dpath); svg.append(path);
      }
      const picks = new Set(tn.picks.size ? tn.picks : tn.pick != null ? [tn.pick] : []);
      grid.replaceChildren(rows, shade, shade2, ...notes.map((nt, i) => {
        const d = tnMove(nt), dr = tnEdit(nt)?.dr || 0, at = tnMid(nt) + d, b = el('div', 'tn-note' + (Math.abs(d) >= 0.03 || dr ? ' moved' : '') + (picks.has(i) ? ' pick' : ''), centsName(at));
        b.style.left = nt.t * tn.pxs + 'px'; b.style.width = Math.max(14, nt.len * tn.pxs - 2) + 'px'; b.style.top = (hi - at) * TN_ROW + 1 + 'px'; b.style.height = TN_ROW - 2 + 'px';
        b.dataset.i = String(i); b.title = 'Sung: ' + centsName(tnMid(nt)) + (Math.abs(d) >= 0.03 ? ' → ' + centsName(at) : '') + (dr ? ' · steadied ' + Math.round(dr * 100) + '%' : '') + ' · drag to move (⌥: fine) · double-click: center it';
        if (Math.abs(d) >= 0.03) { const g = el('div', 'tn-ghost'); g.style.left = b.style.left; g.style.width = b.style.width; g.style.top = (hi - tnMid(nt)) * TN_ROW + 1 + 'px'; g.style.height = b.style.height; return [g, b]; }
        return b;
      }).flat(), svg);
      tn.lo = lo; tn.hi = hi;
      paintTnSel();
    }
    let tnDrag = null;
    $('tn-grid').addEventListener('pointerdown', ev => {
      if (!tn?.info) return;
      const b = ev.target.closest('.tn-note');
      if (!b) { tn.pick = null; tn.picks.clear(); paintTake(); return; } // a click on empty space lets go
      ev.preventDefault(); const i = +b.dataset.i;
      if (ev.shiftKey) { if (tn.picks.has(i)) tn.picks.delete(i); else { if (tn.pick != null) tn.picks.add(tn.pick); tn.picks.add(i); } tn.pick = i; paintTake(); return; }
      if (!tn.picks.has(i)) tn.picks.clear(); tn.pick = i;
      const list = tn.picks.size ? [...tn.picks] : [i];
      tnDrag = { y0: ev.clientY, moved: false, from: list.map(k => ({ nt: tn.info.notes[k], d0: tnMove(tn.info.notes[k]) })) };
      try { $('tn-grid').setPointerCapture(ev.pointerId); } catch {}
      paintTake();
    });
    $('tn-grid').addEventListener('pointermove', ev => {
      if (!tnDrag) return;
      const dy = (tnDrag.y0 - ev.clientY) / TN_ROW; if (!tnDrag.moved && Math.abs(dy) < 0.15) return; tnDrag.moved = true;
      for (const { nt, d0 } of tnDrag.from) {
        let d = d0 + dy;
        if (!ev.altKey) d = Math.round(tnMid(nt) + d) - tnMid(nt); // lands exactly on a note (⌥: anywhere, for fine tuning)
        d = Math.max(-12, Math.min(12, d));
        if (Math.abs(d - tnMove(nt)) > 0.004) tnSet(nt, { d });
      }
      paintTake();
    });
    $('tn-grid').addEventListener('dblclick', ev => { // center a note exactly on its pitch
      const b = ev.target.closest('.tn-note'); if (!b || !tn?.info) return;
      const nt = tn.info.notes[+b.dataset.i]; tnSet(nt, { d: centerOf(nt) }); paintTake();
    });
    // the picked notes' readout, and the Drift slider showing theirs
    function paintTnSel() {
      const list = tnPicked();
      $('tn-sel').textContent = !list.length ? 'Click a note' : list.length > 1 ? list.length + ' notes' : 'Sung ' + centsName(tnMid(list[0])) + (Math.abs(tnMove(list[0])) >= 0.03 ? ' → ' + centsName(tnMid(list[0]) + tnMove(list[0])) : '');
      $('tn-center').textContent = list.length ? '◎ Center ' + (list.length > 1 ? 'these' : 'it') : '◎ Center all';
      const dr = list.length ? Math.max(...list.map(nt => tnEdit(nt)?.dr || 0)) : 0;
      if (document.activeElement !== $('tn-drift')) $('tn-drift').value = String(dr);
      $('tn-drift').disabled = !list.length; $('tn-drift-n').textContent = Math.round(dr * 100) + '%';
    }
    $('tn-center').addEventListener('click', () => {
      if (!tn?.info) return; const list = tnPicked().length ? tnPicked() : tn.info.notes;
      for (const nt of list) tnSet(nt, { d: centerOf(nt) });
      paintTake(); $('tn-busy').textContent = list.length > 1 ? list.length + ' notes centered' : 'Centered';
    });
    $('tn-fix-all').addEventListener('click', () => { // every note centered, with a light steadying: the quick "make it in tune"
      if (!tn?.info) return;
      for (const nt of tn.info.notes) tnSet(nt, { d: centerOf(nt), dr: Math.max(tnEdit(nt)?.dr || 0, 0.2) });
      paintTake(); $('tn-busy').textContent = 'Every note centered';
    });
    $('tn-drift').addEventListener('input', () => { $('tn-drift-n').textContent = Math.round(+$('tn-drift').value * 100) + '%'; });
    $('tn-drift').addEventListener('change', () => { for (const nt of tnPicked()) tnSet(nt, { dr: +$('tn-drift').value }); paintTake(); });
    const tnUp = () => { tnDrag = null; };
    $('tn-grid').addEventListener('pointerup', tnUp); $('tn-grid').addEventListener('pointercancel', tnUp);
    tnDlg.addEventListener('keydown', ev => {
      if (ev.key === ' ' && !ev.repeat && !ev.target.closest?.('input,select,textarea')) { ev.preventDefault(); document.activeElement?.blur?.(); $('tn-play').click(); return; } // Space plays or stops here too
      if (!tn?.info || !tnPicked().length || !['ArrowUp', 'ArrowDown'].includes(ev.key)) return;
      ev.preventDefault(); const step = (ev.key === 'ArrowUp' ? 1 : -1) * (ev.altKey ? 0.05 : 1); // ⌥: 5 cents
      for (const nt of tnPicked()) tnSetMove(nt, Math.max(-12, Math.min(12, tnMove(nt) + step))); paintTake();
    });
    $('tn-reset').addEventListener('click', () => { if (!tn) return; tn.edits = []; tn.pick = null; tn.picks.clear(); if (tn.info) paintTake(); tnLive(); });
    $('tn-done').addEventListener('click', () => tnDlg.close());
    // closing (Done, ×, Esc): what you changed is kept, as one undo step
    async function tnFinish(x) {
      clearInterval(tnTimer); clearTimeout(tnApplyT);
      if (editing()) stop();
      const changed = JSON.stringify(x.r.edits || []) !== JSON.stringify(x.edits);
      if (changed) { if (x.edits.length) x.r.edits = x.edits; else delete x.r.edits; await reprocess(x.r); peakCache.delete(x.r.aid); }
      if (changed || x.applied) {
        commit();
        say(x.edits.length ? 'Edited ' + x.edits.length + (x.edits.length === 1 ? ' note' : ' notes') + ' in “' + x.t.name + '” · ⌘Z undoes' : 'Notes put back as you sang them.');
      }
    }
    // → Notes track: what you played (as it sounds now) as notes, on a new track with the instrument you pick
    $('tn-to-notes').addEventListener('click', () => {
      if (!tn?.info?.notes.length) return; const { t, r, info } = tn, sp = tk(r), a0 = r.offset || 0, a1 = a0 + r.len * sp, semi = r.semi || 0;
      const evs = info.notes.filter(nt => nt.t >= a0 - 0.01 && nt.t < a1).map(nt => ({ b: +((nt.t - a0) / sp).toFixed(3), n: Math.max(24, Math.min(108, Math.round(tnMid(nt) + tnMove(nt)))), d: +Math.max(0.1, nt.len / sp).toFixed(3) }));
      if (!evs.length) { $('tn-busy').textContent = 'No notes in the part of the take this block plays.'; return; }
      tnDlg.close();
      app.pickSound('synth', app.catalogs.synth.find(x => x.family !== 'bass')?.id, (role, id) => {
        const nt = { id: newId(), name: t.name + ' notes', kind: 'notes', role: 'synth', sound: id, vol: 1, pan: 0, muted: false, solo: false, armed: false, mix: {}, regions: [] };
        nt.regions.push({ id: newId(), start: r.start, len: r.len, loopLen: r.len, offset: 0, events: evs.map(e => ({ ...e, r: 'synth', k: id })), fin: 0, fout: 0, muted: false, gain: 1 });
        const at = song.tracks.indexOf(t); song.tracks.splice(at + 1, 0, nt);
        say('“' + nt.name + '”: ' + evs.length + ' notes from your take, played by ' + soundName(nt) + '. Double-click the block to edit them.');
        commit();
      });
    });
    /* ---- Change instrument: what you played on the guitar, played by one of the app's instruments instead. The notes and
     * chords are found in the take (audio/chords.js) while you pick the sound; they land on their own track, right where
     * you played them, and the recording stays underneath, muted. ---- */
    const heard = new Map(); // take → its notes (a promise), so trying another instrument doesn't listen again
    const oneVoice = t => /\b(voc|voice|sing|vox|harmony)/i.test(t.name); // a voice is followed as one line
    function listen(t, r) {
      const k = srcOf(r), p = pcms.get(k); if (!p) return Promise.resolve([]);
      if (!heard.has(k)) heard.set(k, oneVoice(t) ? new Promise(res => analyze(k, r.sr, i => res(i.notes))) : notesAsync(p, r.sr).catch(() => { heard.delete(k); return []; })); return heard.get(k);
    }
    function changeInstrument(list) {
      list = list.filter(x => x.t.kind === 'audio'); if (!list.length || rec) return; const work = Promise.all(list.map(x => listen(x.t, x.r)));
      app.pickSound('synth', app.catalogs.synth.find(x => x.family !== 'bass')?.id, async (role, id) => {
        say('Listening to what you played…'); if (id.startsWith('pack:')) app.packs?.load(id.slice(5)); const found = await work; if (rec) return; let n = 0; const made = [];
        list.forEach(({ t, r }, i) => {
          t = song.tracks.find(x => x.id === t.id); r = t?.regions.find(x => x.id === r.id); if (!r) return; const sp = tk(r), whole = pcms.get(srcOf(r)).length / r.sr, a0 = r.offset || 0, a1 = a0 + r.len * sp, events = [];
          for (let lap = 0; lap * whole < a1 && (lap === 0 || !r.takes); lap++) for (const x of found[i]) { const at = lap * whole + x.t; if (at < a0 - 0.03 || at >= a1 - 0.02) continue; const b = Math.max(0, (at - a0) / sp); events.push({ b: +b.toFixed(4), r: 'synth', k: id, n: Math.max(0, Math.min(127, x.n + (r.semi || 0))), d: +Math.max(0.05, Math.min(x.len / sp, r.len - b)).toFixed(4), ...(x.v ? { v: x.v } : {}) }); }
          if (!events.length) return; let to = made.find(m => m.from === t); if (!to) { to = { from: t, t: { id: newId(), name: (app.catalogs.synth.find(s => s.id === id)?.name || t.name).slice(0, 40), kind: 'notes', role: 'synth', sound: id, vol: t.vol, pan: t.pan, muted: false, solo: false, armed: false, mix: {}, regions: [] } }; made.push(to); }
          to.t.regions.push({ id: newId(), start: r.start, len: r.len, loopLen: r.len, offset: 0, events, fin: r.fin || 0, fout: r.fout || 0, muted: false, gain: 1 }); r.muted = true; n += events.length;
        });
        if (!made.length) { say('No clear notes in there to play. It works best with a clean guitar sound, one guitar at a time.', true); return; }
        for (const m of made) song.tracks.splice(song.tracks.indexOf(m.from) + 1, 0, m.t); sel = { t: made[0].t, r: made[0].t.regions[0] }; picked = new Set(made.flatMap(m => m.t.regions)); commit();
        say(soundName(made[0].t) + ' now plays your ' + n + ' notes. Your recording is still there, muted. Change the new track’s instrument any time to try others.');
      });
    }
    $('rg-inst').addEventListener('click', () => changeInstrument(group()));
    tnDlg.querySelector('.close').addEventListener('click', () => tnDlg.close());
    tnDlg.addEventListener('close', () => { const x = tn; tn = null; tnDrag = null; if (x) tnFinish(x); setTimeout(applyHeld, 50); });
    $('rg-mix').addEventListener('click', () => {
      const g = group(); if (!g.length) return;
      if (g.length === 1) { openMix(g[0].t, g[0].r); return; }
      if (g.every(x => x.t === g[0].t)) openMix(g[0].t, null, g.map(x => x.r), g.length + ' blocks');
      else say('Mix works on one track at a time: select blocks on one track (or use Mix on the track).', true);
    });
    $('rg-vol').addEventListener('input', () => {
      const g = group(); if (!g.length) return; const v = +$('rg-vol').value; $('rg-vol-n').textContent = Math.round(v * 100) + '%';
      for (const { t, r } of g) { r.gain = fad(v); const box = grid.querySelector('[data-rid="' + r.id + '"] .arr-rg-name'); if (box) box.textContent = blockLabel(t, r); }
    });
    $('rg-vol').addEventListener('change', () => commit());
    $('rg-vol').addEventListener('dblclick', () => { const g = group(); if (g.length) { g.forEach(x => { x.r.gain = 1; }); commit(); } });
    // Hearing one block on its own (from its notes window): only it sounds, looping over its own length
    // sec: a marked section of it ({ a, b } in song beats) loops instead of the whole block (with or without the rest of the song)
    let audition = null, savedCycle, audTrack = null, audTake = null; // audTrack: only this track (its id); audTake: one take heard in place of that track's blocks
    const editing = () => savedCycle !== undefined; // playing from a notes window: this device only, the song's own loop set aside
    function setAudition(r, sec = null) {
      if (r || sec) { if (savedCycle === undefined) savedCycle = cycle; cycle = sec || { a: r.start, b: regionEnd(r) }; audition = r; }
      else { if (savedCycle !== undefined) { cycle = savedCycle; savedCycle = undefined; } audition = audTrack = audTake = null; }
    }
    /* ---- The Takes window: every take of a stretch under each other, and on top the comp (what plays). Drag across a
     * take to use that part of it; click one to use it for the whole part under the mouse; drag a join to move it. ---- */
    const tkDlg = $('takes-dialog'), TK_COL = ['#E2A27E', '#8FB8E8', '#B7A2E6', '#7FCFB4', '#E6C46C', '#E58FA8', '#9CCB6B', '#D7A0D9'];
    let tkw = null, tkRaf = 0; // { tid, set, base, px, hear (take id heard on its own), drag }
    let tkSolo = store.get('takesSolo', true) !== false, tkSnap = +store.get('takesSnap', 0) || 0;
    const tkTrack = () => song.tracks.find(t => t.id === tkw?.tid);
    const tkPieces = t => t.regions.filter(r => r.takes && r.set === tkw.set && Math.abs(baseOf(t, r) - tkw.base) < 0.03).sort((a, b) => a.start - b.start);
    const tkCol = k => TK_COL[(k.no - 1) % TK_COL.length];
    function tkList(t) { // every take, as it is now (a block's own take may have been edited since)
      const out = new Map(); for (const r of tkPieces(t)) { leaveTake(t, r); for (const k of r.takes) if (!out.has(k.id) || k.id === r.tk) out.set(k.id, k); }
      return [...out.values()].sort((a, b) => a.no - b.no);
    }
    const takeLen = (t, k) => (t.kind === 'audio' ? (pcms.get(k.aid)?.length || 0) / k.sr * k.bpm / 60 : k.loopLen);
    function openTakes(t, r) {
      if (!r.takes || rec) return;
      if (playing) stop();
      tkw = { tid: t.id, set: r.set, base: baseOf(t, r), hear: null, drag: null, start: startAt };
      $('tk-title').textContent = t.name + ' · ' + barsText(r.start, regionEnd(r)); $('tk-busy').textContent = ''; $('tk-snap').value = String(tkSnap);
      tkDlg.showModal(); tkDlg.focus(); paintTakes(); cancelAnimationFrame(tkRaf); tkFrame();
    }
    function paintTakes() {
      const t = tkTrack(), ps = t && tkPieces(t); if (!ps?.length) { tkDlg.close(); return; }
      const takes = tkList(t), a = Math.min(...ps.map(p => p.start)), b = Math.max(...ps.map(regionEnd)), box = $('tk-rows');
      const headW = matchMedia('(max-width:899px)').matches ? 142 : 190, W = Math.max(240, box.parentElement.clientWidth - headW - 2), px = W / (b - a);
      Object.assign(tkw, { a, b, px, W }); box.style.setProperty('--tk-head', headW + 'px');
      $('tk-play').textContent = playing ? '■ Stop' : '▶ Play'; $('tk-solo').textContent = tkSolo ? 'Just this track' : 'With the song'; $('tk-solo').setAttribute('aria-pressed', String(tkSolo));
      $('tk-undo').disabled = !hist.length; $('tk-redo').disabled = !fut.length;
      const LH = Math.max(56, Math.min(120, Math.floor((box.parentElement.clientHeight - 78) / takes.length) - 1)); // the takes share the window's height
      const draw = (cv, h, parts) => { // parts: [{ k, r (the block, as it sounds) | null, from, to, on }]
        const dpr = devicePixelRatio || 1; cv.width = Math.round(W * dpr); cv.height = Math.round(h * dpr); cv.style.height = h + 'px'; const g = cv.getContext('2d'); g.scale(dpr, dpr);
        g.fillStyle = 'rgba(243,239,230,.06)'; for (let x = Math.ceil(a); x < b; x++) g.fillRect(Math.round((x - a) * px), 0, 1, h);
        g.fillStyle = 'rgba(243,239,230,.16)'; for (let x = Math.ceil(a / bpb()) * bpb(); x < b; x += bpb()) g.fillRect(Math.round((x - a) * px), 0, 1, h);
        for (const { k, r, from, to, on } of parts) {
          const x0 = Math.round((from - a) * px), x1 = Math.round((to - a) * px); if (x1 <= x0) continue;
          g.fillStyle = tkCol(k) + (on ? '2e' : '00'); g.fillRect(x0, 0, x1 - x0, h); g.fillStyle = tkCol(k) + (on ? 'ff' : '70');
          if (t.kind === 'audio') {
            const pk = peaks(r?.aid || k.aid); if (!pk) continue; const own = r ? spb() : 60 / k.bpm;
            drawWave(g, x1, h, 0, pk, k.sr / BK, x => (x / px + a - tkw.base) * own, 1, x0);
          } else {
            const ev = k.events, ns = takes.flatMap(z => z.events.map(e => e.n)), lo = Math.min(...ns), sp = Math.max(1, Math.max(...ns) - lo);
            for (const e of ev) { const at = tkw.base + e.b; if (at < from - 1e-6 || at >= to - 1e-6) continue; g.fillRect((at - a) * px, 6 + (1 - (e.n - lo) / sp) * (h - 16), Math.max(3, Math.min(e.d ?? 0.25, to - at) * px - 1), 4); }
          }
        }
      };
      const row = (cls, head, id) => { const d = el('div', 'tk-row ' + cls), h = el('div', 'tk-head'), l = el('div', 'tk-lane'), cv = el('canvas'); if (id) l.dataset.tk = id; h.append(...head); l.append(cv); d.append(h, l); return { d, l, cv }; };
      const comp = row('comp', [el('b', null, 'Comp'), el('small', null, 'what plays')]), rows = [comp.d], used = new Map();
      const parts = ps.map(r => ({ k: takes.find(k => k.id === r.tk) || takes[0], r, from: r.start, to: regionEnd(r), on: true }));
      for (const p of parts) used.set(p.k.id, (used.get(p.k.id) || 0) + p.to - p.from);
      draw(comp.cv, 72, parts);
      parts.forEach((p, i) => {
        const n = el('span', 'tk-tag', String(p.k.no)); n.style.left = (p.from - a) * px + 4 + 'px'; n.style.background = tkCol(p.k); comp.l.append(n);
        if (i && Math.abs(parts[i - 1].to - p.from) < 0.01) { const j = el('i', 'tk-join'); j.style.left = (p.from - a) * px + 'px'; j.dataset.j = String(i); j.title = 'Drag to move where it changes from take ' + parts[i - 1].k.no + ' to take ' + p.k.no; comp.l.append(j); }
      });
      for (const k of takes) {
        const btn = (cls, txt, title, fn) => { const x = el('button', 'action ' + cls, txt); x.type = 'button'; x.title = title; x.setAttribute('aria-label', title); x.addEventListener('mousedown', e => e.preventDefault()); x.addEventListener('click', fn); return x; };
        const dot = el('i', 'tk-dot'); dot.style.background = tkCol(k); const nm = el('b', null, 'Take ' + k.no); nm.prepend(dot);
        const all = used.size === 1 && used.has(k.id), hear = playing && tkw.hear === k.id;
        const hb = btn('tk-hear', hear ? '■' : '▶', hear ? 'Stop' : 'Hear take ' + k.no + ' on its own', () => hearTake(k.id)); hb.setAttribute('aria-pressed', String(hear));
        const ub = btn('', 'Use all', 'Use take ' + k.no + ' for the whole stretch', () => useTake(a, b, k.id)); ub.disabled = all;
        const xb = btn('tk-x', '×', 'Delete take ' + k.no, () => dropTake(k)); xb.disabled = takes.length < 2;
        const w = el('span', 'tk-btns'); w.append(hb, ub, xb);
        const R = row(used.has(k.id) ? 'used' : '', [nm, w], k.id), end = Math.min(b, tkw.base + takeLen(t, k));
        draw(R.cv, LH, [{ k, r: null, from: Math.max(a, tkw.base), to: end, on: false }, ...parts.filter(p => p.k.id === k.id).map(p => ({ ...p, r: null, to: Math.min(p.to, end) }))]);
        R.l.title = 'Drag across the part you want from take ' + k.no; rows.push(R.d);
      }
      const ph = el('i', 'tk-line'); ph.id = 'tk-line'; ph.hidden = true;
      box.replaceChildren(...rows, ph);
    }
    function tkFrame() {
      if (!tkDlg.open) return; const ln = $('tk-line');
      if (ln && tkw) { let b = playing ? nowBeat() : null; if (b != null && lapped && b < tkw.a) b += tkw.b - tkw.a; ln.hidden = b == null || b < tkw.a || b > tkw.b; if (!ln.hidden) ln.style.transform = 'translateX(' + (b - tkw.a) * tkw.px + 'px)'; }
      tkRaf = requestAnimationFrame(tkFrame);
    }
    // Put take `id` into the comp from x0 to x1 (song beats)
    async function useTake(x0, x1, id) {
      const t = tkTrack(); if (!t || rec) return; const all = tkList(t), old = tkPieces(t);
      x0 = Math.max(x0, tkw.a); x1 = Math.min(x1, tkw.b); if (x1 - x0 < 0.02) return;
      const fin = old[0].fin, fout = old[old.length - 1].fout, mid = (x0 + x1) / 2, like = JSON.parse(JSON.stringify(old.find(r => r.start <= mid && regionEnd(r) > mid) || old[0])), lb = baseOf(t, like);
      for (const r of old) splitAt(t, r, x0); for (const r of tkPieces(t)) splitAt(t, r, x1);
      const gone = new Set(tkPieces(t).filter(r => r.start >= x0 - 1e-6 && regionEnd(r) <= x1 + 1e-6)); t.regions = t.regions.filter(r => !gone.has(r));
      // the new part: same mix, tuning and volume as what it replaces, playing this take
      const r = { ...like, id: newId(), start: x0, len: x1 - x0, fin: 0, fout: 0, takes: JSON.parse(JSON.stringify(all)) };
      r.offset = (x0 - lb) * (t.kind === 'audio' ? tk(like) : 1); enterTake(t, r, id); t.regions.push(r);
      // neighbours that now play the same take, the same way, are one part again
      const same = x => JSON.stringify([x.tk, x.gain, x.mix || 0, x.semi || 0, x.tune || 0, x.fix || 0, x.amp || 0, x.muted, x.speed || 1, x.edits || 0, x.events || 0]);
      let prev = null; for (const p of tkPieces(t)) { if (prev && Math.abs(regionEnd(prev) - p.start) < 1e-4 && same(prev) === same(p)) { prev.len += p.len; if (t.kind === 'notes') prev.loopLen = Math.max(prev.loopLen, (prev.offset || 0) + prev.len); t.regions = t.regions.filter(x => x !== p); if (p === r) Object.assign(r, { merged: prev }); } else prev = p; }
      const ps = tkPieces(t); ps.forEach((p, i) => { p.fin = i ? 0 : fin; p.fout = i < ps.length - 1 ? 0 : fout; });
      makeRoom(ps); sel = null; picked.clear();
      if (t.kind === 'audio' && !r.merged) { $('tk-busy').textContent = 'One moment…'; await reprocess(r); peakCache.delete(r.aid); $('tk-busy').textContent = ''; }
      tkw && (tkw.hear = null); audTake = null;
      commit(); if (tkDlg.open) paintTakes();
    }
    async function dropTake(k) {
      const t = tkTrack(); if (!t) return; const left = tkList(t).filter(x => x.id !== k.id); if (!left.length) return;
      for (const r of tkPieces(t)) {
        if (r.tk === k.id) { enterTake(t, r, left[left.length - 1].id); if (t.kind === 'audio') await reprocess(r); }
        r.takes = r.takes.filter(x => x.id !== k.id); if (r.takes.length < 2) { delete r.takes; delete r.tk; delete r.set; }
      }
      if (tkw?.hear === k.id) { tkw.hear = null; audTake = null; }
      commit(); say('Deleted take ' + k.no + ' · ⌘Z brings it back.'); if (tkDlg.open) { $('tk-busy').textContent = 'Take ' + k.no + ' deleted · ⌘Z brings it back'; paintTakes(); }
    }
    $('tk-flat').addEventListener('click', async () => {
      const t = tkTrack(); if (!t || !(await askYes('Keep only the comp? The other takes are let go. ⌘Z brings them back.', { yes: 'Keep the comp' }))) return;
      for (const r of tkPieces(t)) { delete r.takes; delete r.tk; delete r.set; }
      commit(); say('Kept the comp on “' + t.name + '” · ⌘Z brings the other takes back.'); tkDlg.close();
    });
    // hearing it: the comp, or one take on its own, looping over this stretch
    function tkAim() { const t = tkTrack(); setAudition(null, { a: tkw.a, b: tkw.b }); audTrack = tkSolo || audTake ? t.id : null; startAt = tkw.a; }
    async function hearTake(id) {
      const t = tkTrack(); if (!t) return;
      if (playing && tkw.hear === id) { stop(); tkw.hear = null; paintTakes(); return; }
      await Engine.unlock(); const r = JSON.parse(JSON.stringify(tkPieces(t)[0]));
      r.offset = (tkw.a - baseOf(t, r)) * (t.kind === 'audio' ? tk(r) : 1); r.start = tkw.a; r.len = tkw.b - tkw.a; r.id = 'hear'; r.muted = false; r.fin = r.fout = 0; delete r.mix; enterTake(t, r, id);
      if (t.kind === 'audio') await reprocess(r); if (!tkDlg.open) return;
      const at = playing ? nowBeat() : tkw.a; if (playing) stop(true);
      audTake = r; tkw.hear = id; tkAim(); startAt = at > tkw.a && at < tkw.b ? at : tkw.a; await play(); paintTakes(); // switching takes keeps your place, so you can compare the same line
    }
    $('tk-play').addEventListener('click', async () => {
      if (!tkw) return; if (playing) { stop(); tkw.hear = null; paintTakes(); return; }
      await Engine.unlock(); audTake = null; tkw.hear = null; tkAim(); await play(); if (tkDlg.open) paintTakes();
    });
    $('tk-solo').addEventListener('click', () => { tkSolo = !tkSolo; store.set('takesSolo', tkSolo); if (playing) { audTrack = tkSolo || audTake ? tkw.tid : null; restart(); } paintTakes(); });
    $('tk-snap').addEventListener('change', () => { tkSnap = +$('tk-snap').value; store.set('takesSnap', tkSnap); });
    for (const [id, f] of [['tk-undo', undo], ['tk-redo', redo]]) $(id).addEventListener('click', () => tkBack(f));
    function tkBack(f) { if (playing) stop(); if (tkw) tkw.hear = null; f(); if (tkDlg.open) paintTakes(); }
    $('tk-done').addEventListener('click', () => tkDlg.close());
    $('rg-takes').addEventListener('click', () => { if (sel?.r.takes) openTakes(sel.t, sel.r); });
    // swiping across a take, and dragging the joins
    const tkAt = ev => {
      const l = tkDlg.querySelector('.tk-lane').getBoundingClientRect(), x = tkw.a + (ev.clientX - l.left) / tkw.px, near = [tkw.a, tkw.b, ...tkPieces(tkTrack()).flatMap(r => [r.start, regionEnd(r)])].find(p => Math.abs(p - x) * tkw.px < 7);
      return Math.max(tkw.a, Math.min(tkw.b, near ?? (tkSnap && !ev.altKey ? Math.round(x / tkSnap) * tkSnap : x)));
    };
    $('tk-rows').addEventListener('pointerdown', ev => {
      if (!tkw || ev.button) return; const j = ev.target.closest('.tk-join'), l = ev.target.closest('.tk-lane[data-tk]'); if (!j && !l) return;
      ev.preventDefault(); const lane = l || j.parentElement, shade = el('i', 'tk-shade'); lane.append(shade);
      tkw.drag = { id: l?.dataset.tk, j: j ? +j.dataset.j : 0, x0: j ? tkPieces(tkTrack())[+j.dataset.j].start : tkAt(ev), cx: ev.clientX, moved: false, shade };
      try { $('tk-rows').setPointerCapture(ev.pointerId); } catch {}
    });
    $('tk-rows').addEventListener('pointermove', ev => {
      const d = tkw?.drag; if (!d || (!d.moved && Math.abs(ev.clientX - d.cx) < 4)) return; d.moved = true; d.x1 = tkAt(ev);
      d.shade.style.left = (Math.min(d.x0, d.x1) - tkw.a) * tkw.px + 'px'; d.shade.style.width = Math.abs(d.x1 - d.x0) * tkw.px + 'px';
    });
    $('tk-rows').addEventListener('pointerup', () => {
      const d = tkw?.drag; if (!d) return; tkw.drag = null; d.shade.remove(); const ps = tkPieces(tkTrack());
      if (d.j) { if (d.moved && d.x1 !== d.x0) { const L = ps[d.j - 1], R = ps[d.j]; if (d.x1 > d.x0) useTake(d.x0, d.x1, L.tk); else useTake(d.x1, d.x0, R.tk); } return; }
      if (d.moved) { useTake(Math.min(d.x0, d.x1), Math.max(d.x0, d.x1), d.id); return; }
      const p = ps.find(r => d.x0 >= r.start - 1e-6 && d.x0 < regionEnd(r)); if (p && p.tk !== d.id) useTake(p.start, regionEnd(p), d.id); // a click: the whole part under it
    });
    $('tk-rows').addEventListener('pointercancel', () => { tkw?.drag?.shade.remove(); if (tkw) tkw.drag = null; });
    tkDlg.addEventListener('keydown', ev => {
      if (ev.target.closest?.('select')) return;
      if (ev.key === ' ' && !ev.repeat) { ev.preventDefault(); tkDlg.focus(); $('tk-play').click(); }
      else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); tkBack(ev.shiftKey ? redo : undo); }
    });
    tkDlg.tabIndex = -1;
    tkDlg.addEventListener('close', () => { cancelAnimationFrame(tkRaf); if (playing) stop(); setAudition(null); if (tkw) startAt = tkw.start; tkw = null; render(); setTimeout(applyHeld, 50); });
    window.addEventListener('resize', () => { if (tkDlg.open && tkw) paintTakes(); });
    function editNotes(t, r) {
      if (t.kind !== 'notes') return;
      // where the pattern's beat x first plays in the block (it repeats every loopLen, starting offset beats in)
      const loc = x => { const L = r.loopLen, off = ((r.offset || 0) % L + L) % L; let y = x - off; while (y < 0) y += L; return r.start + y; };
      let opts = { only: true, range: null, from: 0 };
      const keepStart = startAt; // where the song's play line was: back there when the window closes
      const go = () => { // just this block: the pattern you see loops (not the whole block); a marked section loops instead
        const sec = opts.range ? { a: loc(opts.range.a), b: Math.min(regionEnd(r), loc(opts.range.a) + (opts.range.b - opts.range.a)) }
          : opts.only ? { a: loc(0), b: Math.min(regionEnd(r), loc(0) + r.loopLen) } : null;
        setAudition(opts.only ? r : null, sec);
        startAt = sec ? sec.a : opts.from ? Math.min(regionEnd(r) - 0.01, loc(opts.from)) : r.start;
      };
      app.notesEditor.openWith({
        name: t.name, role: t.role, sound: t.sound, beats: Math.max(1, Math.ceil(r.loopLen)), events: r.events, bar: bpb, bpm: () => song.bpm,
        onChange: ev => { r.events = ev; if (ev[0]) t.sound = ev[0].k; dirty = true; persist(); },
        onClose: ev => { if (editing()) { stop(); setAudition(null); } startAt = keepStart; setTimeout(applyHeld, 50); r.events = ev; if (!ev.length) { t.regions = t.regions.filter(x => x !== r); if (sel?.r === r) sel = null; } commit(); },
        // only: just this block, looping (what you're editing, on its own); otherwise the song from this block.
        // o.range: the section marked in the notes window loops; o.from: start where the mouse is (beats in the pattern)
        toggle: (only, o = {}) => { if (playing) { stop(); return; } opts = { only, range: o.range || null, from: o.from || 0 }; go(); play(); },
        setSolo: only => { opts.only = only; if (!playing) return; go(); restart(); },
        setRange: rr => { opts.range = rr; if (!playing) return; go(); restart(); },
        // Track length: how long the pattern is before it repeats (the block grows if it has to, to play it all)
        setLength: N => { r.loopLen = N; if (r.len < N) r.len = N; dirty = true; persist(); render(); },
        // the other tracks' notes over this block's bars, as guides (positions in the pattern)
        guides: L => {
          const at = new Map(), off = r.offset || 0, a = r.start, b = r.start + r.loopLen;
          for (const t2 of song.tracks) { if (t2 === t || t2.kind !== 'notes') continue;
            for (const r2 of t2.regions) { const P2 = r2.loopLen; if (!(P2 > 0) || regionEnd(r2) <= a || r2.start >= b) continue;
              const lo = Math.max(a, r2.start), hi = Math.min(b, regionEnd(r2)), o2 = r2.offset || 0;
              for (let k = Math.floor((lo - r2.start + o2) / P2) - 1; r2.start - o2 + k * P2 < hi; k++) for (const e of r2.events) {
                if (e.b >= P2) continue; const x = r2.start - o2 + k * P2 + e.b; if (x < lo - 1e-9 || x >= hi) continue;
                const pp = +((((x - r.start + off) % L) + L) % L).toFixed(4), kk = e.r === 'drums' ? 'drums' : 'synth', was = at.get(pp);
                at.set(pp, was && was !== kk ? 'both' : kk);
              } } }
          return [...at.entries()].map(([bb, k]) => ({ b: bb, k })).sort((x, y) => x.b - y.b);
        },
        playing: () => playing,
        position: () => { if (!playing) return null; const b = nowBeat(); if (b < r.start || b >= regionEnd(r)) return null; return ((b - r.start + (r.offset || 0)) % r.loopLen + r.loopLen) % r.loopLen; },
      });
    }

    /* ---- dragging blocks: move (also to another track of the same kind), stretch, trim; ⌥ copies ---- */
    let drag = null;
    const step = () => (freeNow || snap < 0 ? 0 : snap > 0 ? (snap === 4 ? bpb() : snap) : [bpb() * 4, bpb(), 1, 0.5, 0.25, 0.125, 0.0625, 0.03125].find(g => g * ppb < 8 * 2 && g * ppb >= 8) || (ppb * 0.03125 >= 8 ? 0.03125 : bpb() * 4));
    const fine = b => Math.round(b * 256) / 256; // off the grid: still a clean number (1/256 of a beat)
    // Magnets: marks and section names pull the lines and your edits onto them when you come within ~10 px
    // (hold Shift, or ⌘, to move freely past them).
    let pinDrag = null;
    function near(b) {
      if (freeNow) return null;
      let best = null, gap = 10 / ppb;
      for (const m of [...song.pins, ...song.markers]) { if (pinDrag && m === pinDrag.pin) continue; const d = Math.abs(m.at - b); if (d <= gap) { gap = d; best = m.at; } }
      return best;
    }
    const snapTo = b => { const m = near(b); if (m != null) return m; const g = step(); return g ? Math.round(b / g) * g : fine(b); };
    const floorTo = b => { const m = near(b); if (m != null) return m; const g = step(); return g ? Math.floor(b / g + 1e-9) * g : fine(b); };
    const ceilTo = b => { const m = near(b); if (m != null) return m; const g = step(); return g ? Math.ceil(b / g - 1e-9) * g : fine(b); };
    // Highlighting a stretch (a section of a track, or along the ruler) is free: it follows the mouse exactly, with only a
    // light pull onto marks, and onto beat lines (or the finer grid) when you're within a few pixels. Shift: no pull at all.
    const soft = b => {
      const m = near(b); if (m != null) return m;
      if (freeNow) return fine(b);
      const g = Math.min(step() || 1, 1), gl = Math.round(b / g) * g;
      return Math.abs(gl - b) * ppb <= 6 ? gl : fine(b);
    };
    const MIN_HL = 1 / 16;
    const minLen = () => step() || 1 / 32;
    grid.addEventListener('pointerdown', ev => {
      if (ev.button !== 0 || rec) return;
      if (ev.target.closest('.arr-head,.arr-corner')) return;
      if (selFlag && !ev.target.closest('.arr-pin,.arr-mark')) { selFlag = null; grid.querySelectorAll('.arr-pin.sel,.arr-mark.sel').forEach(x => x.classList.remove('sel')); }
      freeNow = ev.shiftKey || ev.metaKey || ev.ctrlKey;
      const rg = ev.target.closest('.arr-rg'), lane = ev.target.closest('.arr-lane');
      document.activeElement?.blur?.(); // so Space plays straight after
      if (lane && (rangeMode || (ev.shiftKey && !rg)) && !ev.target.closest('.arr-auto-hit,.arr-auto-pt')) {
        ev.preventDefault();
        const t = song.tracks[+lane.dataset.ti]; if (!t) return;
        freeNow = ev.metaKey || ev.ctrlKey; // Shift here only starts the stretch: its start still lines up with beats
        const a = Math.max(0, soft(beatAt(ev)));
        range = { t, a, b: a }; sel = null; picked.clear(); rangeDrag = { t, a0: a };
        try { grid.setPointerCapture(ev.pointerId); } catch {}
        render(); return;
      }
      if (ev.target.closest('#arr-ruler') && !ev.target.closest('.arr-cycle-x')) { // the ruler: click = move the start; drag along it = loop a section
        ev.preventDefault(); cycleDrag = { x0: ev.clientX, a0: beatAt(ev), was: playing && !rec, live: false };
        startAt = snapTo(beatAt(ev)); placeHeads(playing ? nowBeat() : null); timeEl.textContent = barBeat(startAt); pos.textContent = posText(startAt);
        try { grid.setPointerCapture(ev.pointerId); } catch {}
        return;
      }
      if (!rg && lane && !ev.target.closest('.arr-start,.arr-ph,.arr-auto-hit,.arr-auto-pt')) { // empty track space: drag a box to select blocks; a click moves the play line
        ev.preventDefault(); boxSel = { x0: ev.clientX, y0: ev.clientY, live: false, at: snapTo(beatAt(ev)), was: picked.size || sel ? new Set(group().map(x => x.r)) : new Set(), add: ev.metaKey || ev.ctrlKey };
        try { grid.setPointerCapture(ev.pointerId); } catch {}
        return;
      }
      if (ev.target.closest('.arr-start,.arr-ph')) { // press and drag the play line itself
        ev.preventDefault(); scrub = { was: playing && !rec };
        if (scrub.was) stop();
        startAt = snapTo(beatAt(ev)); placeHeads(null); timeEl.textContent = barBeat(startAt); pos.textContent = posText(startAt);
        try { grid.setPointerCapture(ev.pointerId); } catch {}
        return;
      }
      const pinEl = ev.target.closest('.arr-pin');
      if (pinEl) { // a mark: click = go there, drag = move it
        const pin = song.pins.find(m => m.id === pinEl.dataset.pid); if (!pin) return;
        ev.preventDefault(); pinDrag = { pin, x0: ev.clientX, at0: pin.at, live: false };
        try { grid.setPointerCapture(ev.pointerId); } catch {}
        return;
      }
      if (ev.target.closest('#arr-marks')) { // a click here only moves the play line (to a section name, or where you clicked)
        const mk = ev.target.closest('.arr-mark'), m = mk ? song.markers[+mk.dataset.mi] : null, b = m ? m.at : snapTo(beatAt(ev));
        selFlag = m ? { kind: 'sec', ref: m } : null;
        if (m) say('Section “' + m.name + '” selected · Delete removes it · double-click to rename');
        if (playing && !rec) { stop(); startAt = b; play(); } else { startAt = b; render(); }
        return;
      }
      if (!rg) return;
      const ti = +lane.dataset.ti, t = song.tracks[ti], r = t?.regions.find(x => x.id === rg.dataset.rid); if (!r) return;
      // a finger on a block that isn't selected: a swipe scrolls the song, a tap selects the block (then it can be dragged)
      if (ev.pointerType === 'touch' && (!isPicked(r) || multiTap)) { tapRg = { t, r, x: ev.clientX, y: ev.clientY, id: ev.pointerId }; return; }
      ev.preventDefault();
      if (ev.metaKey || ev.ctrlKey) { sel = { t, r }; picked = new Set([r]); splitLine(snapTo(beatAt(ev))); return; } // ⌘-click: the scissors
      if (ev.shiftKey) { // Shift-click: add this block to the selection, or take it out (also picks one block out of a loop's group)
        if (!picked.size) for (const x of group()) picked.add(x.r);
        if (picked.has(r) && picked.size > 1) { picked.delete(r); if (sel?.r === r) sel = null; } else { picked.add(r); sel = { t, r }; }
        paintSel(); return;
      }
      if (!picked.has(r)) picked = new Set(grpOf(r)); // a click picks this block (an already-selected one keeps the selection, to drag them together)
      sel = { t, r };
      // grab an end to trim it or pull it longer: the handles (wider on the selected block), or within ~12 px of an end
      const box = rg.getBoundingClientRect(), edge = Math.min(rg.classList.contains('sel') ? 14 : 10, box.width / 3), hEl = ev.target.closest('.arr-rg-edge');
      const mode = hEl ? (hEl.classList.contains('r') ? 'len' : 'trim') : box.right - ev.clientX <= edge ? 'len' : ev.clientX - box.left <= edge ? 'trim' : 'move';
      drag = { mode, t, r, ti, cx: ev.clientX, cy: ev.clientY, o: { start: r.start, len: r.len, offset: r.offset || 0 }, live: false, copy: ev.altKey };
      if (mode === 'move') drag.group = group().map(x => ({ t: x.t, r: x.r, start0: x.r.start, ti0: song.tracks.indexOf(x.t), el: grid.querySelector('[data-rid="' + x.r.id + '"]') }));
      else picked = new Set([r]); // trimming works on the one block
      try { grid.setPointerCapture(ev.pointerId); } catch {}
      paintSel();
    });
    let scrub = null, rangeDrag = null, cycleDrag = null, cycle = null, boxSel = null;
    let selFlag = null; // the mark or section name you clicked: { kind: 'pin' | 'sec', ref } // cycle: a section of the song that loops ({ a, b } in beats)
    function setCycle(c) {
      cycle = c && c.b - c.a >= 1 / 64 ? { a: c.a, b: c.b } : null;
      if (cycle) { range = null; sel = null; picked.clear(); } // the new section (every track) is what you edit now
      if (playing && !rec) restart(); else render();
            say(cycle ? 'Looping ' + (barsText(cycle.a, cycle.b)) + ' · × (or Esc) plays the whole song' : '');
    }
    document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && cycle && app.View?.is('song') && !document.querySelector('dialog[open]')) { ev.preventDefault(); setCycle(null); } });
    grid.addEventListener('pointermove', ev => {
      freeNow = ev.shiftKey || ev.metaKey || ev.ctrlKey; // Shift (or ⌘) held: free, off the grid and past the marks
      if (boxSel) { // the selection box: every block it touches
        if (!boxSel.live && Math.hypot(ev.clientX - boxSel.x0, ev.clientY - boxSel.y0) < 5) return;
        boxSel.live = true;
        const gr = grid.getBoundingClientRect(), x0 = Math.min(boxSel.x0, ev.clientX), x1 = Math.max(boxSel.x0, ev.clientX), y0 = Math.min(boxSel.y0, ev.clientY), y1 = Math.max(boxSel.y0, ev.clientY);
        let m = $('arr-marquee'); if (!m) { m = el('div', 'arr-marquee'); m.id = 'arr-marquee'; grid.append(m); }
        m.style.left = x0 - gr.left + 'px'; m.style.top = y0 - gr.top + 'px'; m.style.width = x1 - x0 + 'px'; m.style.height = y1 - y0 + 'px';
        const hit = new Set(boxSel.add ? boxSel.was : []);
        grid.querySelectorAll('.arr-rg').forEach(b => { const r0 = b.getBoundingClientRect(); if (r0.right > x0 && r0.left < x1 && r0.bottom > y0 && r0.top < y1) { const t = song.tracks[+b.closest('.arr-lane').dataset.ti], r = t?.regions.find(x => x.id === b.dataset.rid); if (r) hit.add(r); } });
        picked = hit; sel = null; paintSel();
        return;
      }
      if (pinDrag) {
        if (!pinDrag.live && Math.abs(ev.clientX - pinDrag.x0) < 4) return;
        pinDrag.live = true; pinDrag.pin.at = Math.max(0, snapTo(beatAt(ev)));
        render(); return;
      }
      if (cycleDrag) { // marking a section along the ruler: on the snap grid (⌘ for anywhere)
        if (!cycleDrag.live && Math.abs(ev.clientX - cycleDrag.x0) < 6) return;
        cycleDrag.live = true;
        const b = beatAt(ev), lo = Math.max(0, soft(Math.min(cycleDrag.a0, b))), hi = Math.max(lo + MIN_HL, soft(Math.max(cycleDrag.a0, b)));
        cycleDrag.r = { a: lo, b: hi };
        let cy = grid.querySelector('.arr-cycle.preview');
        if (!cy) { cy = el('div', 'arr-cycle preview'); $('arr-ruler').append(cy); }
        cy.style.left = lo * ppb + 'px'; cy.style.width = (hi - lo) * ppb + 'px';
        return;
      }
      if (ev.pointerType !== 'touch') { // the mouse line: always follows the mouse, playing or not (⌘V pastes there)
        const x = ev.clientX - grid.getBoundingClientRect().left - HEAD();
        mouseBeat = x >= 0 && !ev.target.closest('.arr-head,.arr-corner') ? snapTo(beatAt(ev)) : null;
        mouseStuck = mouseBeat != null && near(beatAt(ev)) != null;
        placeCursor();
      }
      if (rangeDrag) {
        const x = beatAt(ev), a0 = rangeDrag.a0;
        range = x >= a0 ? { t: rangeDrag.t, a: a0, b: Math.max(a0 + MIN_HL, soft(x)) } : { t: rangeDrag.t, a: Math.max(0, soft(x)), b: a0 }; // either way from where you pressed
        const hl = grid.querySelector('.arr-range'); if (hl) { hl.style.left = range.a * ppb + 'px'; hl.style.width = (range.b - range.a) * ppb + 'px'; }
        $('arr-range-name').textContent = range.t.name + ' · ' + barsText(range.a, range.b);
        return;
      }
      if (scrub) { startAt = snapTo(beatAt(ev)); placeHeads(null); timeEl.textContent = barBeat(startAt); pos.textContent = posText(startAt); return; }
      if (!drag) return;
      const dx = ev.clientX - drag.cx, dy = ev.clientY - drag.cy;
      if (!drag.live) {
        if (Math.abs(dx) < 4 && Math.abs(dy) < 6) return;
        drag.live = true;
      }
      const db = dx / ppb, { r, o, t } = drag;
      if (drag.mode === 'move') {
        // Moving glides: the blocks follow the mouse on screen, and the song only changes when you let go
        const raw = o.start + db, ns = snapTo(raw), endM = near(raw + o.len);
        let delta = Math.max(0, endM != null && Math.abs(endM - (raw + o.len)) < Math.abs(ns - raw) ? endM - o.len : ns) - o.start; // the front or the end sticks to a mark
        delta = Math.max(delta, -Math.min(...drag.group.map(x => x.start0)));
        let dt = Math.round(dy / ROW()); // up or down a track: only if every block can go there
        if (dt && !drag.group.every(x => { const tt = song.tracks[x.ti0 + dt]; return tt && tt.kind === x.t.kind && (x.t.kind === 'audio' || tt.role === x.t.role); })) dt = 0;
        drag.delta = delta; drag.dt = dt;
        for (const x of drag.group) {
          if (!x.el) continue;
          const from = grid.querySelector('.arr-lane[data-ti="' + x.ti0 + '"]'), to = grid.querySelector('.arr-lane[data-ti="' + (x.ti0 + dt) + '"]');
          x.el.classList.add('dragging'); x.el.style.left = (x.start0 + delta) * ppb + 'px';
          x.el.style.transform = dt && from && to ? 'translateY(' + (to.offsetTop - from.offsetTop) + 'px)' : '';
        }
        timeEl.textContent = barBeat(o.start + delta); pos.textContent = (drag.copy ? 'Copy to ' : 'Move to ') + barBeatFine(o.start + delta) + (drag.group.length > 1 ? ' · ' + drag.group.length + ' blocks' : '') + (dt ? ' · ' + (dt > 0 ? dt + ' track' + (dt > 1 ? 's' : '') + ' down' : -dt + ' track' + (dt < -1 ? 's' : '') + ' up') : '');
        return;
      } else if (drag.mode === 'len') {
        r.len = Math.max(minLen(), snapTo(o.start + o.len + db) - o.start);
        say('Ends at ' + barBeatFine(r.start + r.len) + (r.len > o.len ? ' · longer' : r.len < o.len ? ' · shorter: the end is cut off' : '') + ' · hold Shift to move freely');
      } else { // the front: the end stays put
        const minStart = t.kind === 'audio' ? o.start - o.offset / tk(r) : 0;
        const ns = Math.max(Math.max(0, minStart), Math.min(o.start + o.len - minLen(), snapTo(o.start + db)));
        const d = ns - o.start;
        r.start = ns; r.len = o.len - d; r.offset = o.offset + (t.kind === 'notes' ? d : d * tk(r));
        say('Starts at ' + barBeatFine(r.start) + (d > 0 ? ' · the start is cut off' : d < 0 ? ' · pulled earlier' : '') + ' · hold Shift to move freely');
      }
      renderSoon(); // at most once a frame
    });
    let rq3 = 0;
    const renderSoon = () => { if (!rq3) rq3 = requestAnimationFrame(() => { rq3 = 0; render(); }); };
    let tapRg = null, multiTap = false; // multiTap: each tap adds a block to the selection, or takes it out (phone)
    const endDrag = ev => {
      if (tapRg) { const k = tapRg; tapRg = null; if (ev?.type === 'pointerup' && Math.hypot(ev.clientX - k.x, ev.clientY - k.y) < 10) { if (multiTap) { if (!picked.size) for (const x of group()) picked.add(x.r); if (picked.has(k.r) && picked.size > 1) { picked.delete(k.r); if (sel?.r === k.r) sel = null; } else { picked.add(k.r); sel = { t: k.t, r: k.r }; } } else { picked = new Set([k.r]); sel = { t: k.t, r: k.r }; } paintSel(); } return; }
      if (ev?.type === 'pointercancel' && boxSel && !boxSel.live) { boxSel = null; return; } // it was a scroll, not a tap
      if (boxSel) {
        const b = boxSel; boxSel = null; $('arr-marquee')?.remove();
        if (b.live) { const g = group(); sel = g[0] || null; paintSel(); if (g.length > 1) say(g.length + ' blocks selected · drag one to move them all · ⌥-drag copies · Delete, ⌘C, ⌘D'); return; }
        picked.clear(); sel = null; // a click on empty space: nothing selected, and the play line goes there
        if (playing && !rec) { stop(); startAt = b.at; play(); } else { startAt = b.at; render(); }
        return;
      }
      if (pinDrag) {
        const d = pinDrag; pinDrag = null;
        if (d.live) { commit(); return; }
        selFlag = { kind: 'pin', ref: d.pin }; // a click: it's selected (Delete removes it) and the play line goes there
        say('Mark' + (d.pin.text ? ' “' + d.pin.text + '”' : '') + ' selected · Delete removes it · double-click to ' + (d.pin.text ? 'change its label' : 'label it'));
        if (playing && !rec) { stop(); startAt = d.pin.at; play(); } else { startAt = d.pin.at; render(); }
        return;
      }
      if (cycleDrag) {
        const d = cycleDrag; cycleDrag = null;
        if (d.live && d.r) { startAt = d.r.a; setCycle(d.r); return; }
        if (d.was) restart(); else render(); // a click: the start moved there
        return;
      }
      if (rangeDrag) { rangeDrag = null; if (range && range.b - range.a < MIN_HL) range.b = range.a + 1; render(); return; } // just a click: one beat from there
      if (scrub) { const was = scrub.was; scrub = null; render(); if (was) play(); return; } // carry on from where you let go
      if (!drag) return; const d = drag; drag = null; for (const x of d.group || []) rowCache.delete(x.t); // (they were slid about on screen)
      if (d.mode === 'move' && d.live) { // where the blocks were let go: now the song changes (⌥: copies stay where they were)
        const delta = d.delta || 0, dt = d.dt || 0, grps = new Map();
        for (const x of d.group) {
          if (d.copy) { const c = JSON.parse(JSON.stringify(x.r)); c.id = newId(); if (x.r.grp) { if (!grps.has(x.r.grp)) grps.set(x.r.grp, newId()); c.grp = grps.get(x.r.grp); } x.t.regions.push(c); }
          x.r.start = Math.max(0, x.start0 + delta);
          if (dt) { const tt = song.tracks[x.ti0 + dt]; x.t.regions = x.t.regions.filter(y => y !== x.r); tt.regions.push(x.r); }
        }
        makeRoom(d.group.map(x => x.r));
        sel = { t: trackOfR(d.r), r: d.r }; commit(); return;
      }
      if (d.live) { makeRoom([d.r]); commit(); } else render(); // stretched or trimmed onto a neighbour: it wins
    };
    grid.addEventListener('pointerup', endDrag);
    grid.addEventListener('pointercancel', endDrag);
    grid.addEventListener('contextmenu', ev => {
      const pinEl = ev.target.closest('.arr-pin'), mk = ev.target.closest('.arr-mark'); if (!pinEl && !mk) return;
      ev.preventDefault();
      if (pinEl) { const pin = song.pins.find(m => m.id === pinEl.dataset.pid); if (pin) editPin(pin); } else { const m = song.markers[+mk.dataset.mi]; if (m) editMarker(m); }
    });
    grid.addEventListener('dblclick', ev => {
      if (ev.target.closest('#arr-marks') && !ev.target.closest('.arr-pin')) { // name a section (or rename the one you double-clicked)
        const mk = ev.target.closest('.arr-mark');
        if (mk) { const m = song.markers[+mk.dataset.mi]; if (m) editMarker(m); } else addMarker(snapTo(beatAt(ev)));
        return;
      }
      const pinEl = ev.target.closest('.arr-pin');
      if (pinEl) { const pin = song.pins.find(m => m.id === pinEl.dataset.pid); if (pin) editPin(pin); return; }
      const rg = ev.target.closest('.arr-rg'), lane = ev.target.closest('.arr-lane'); if (!rg || !lane) return;
      const t = song.tracks[+lane.dataset.ti], r = t?.regions.find(x => x.id === rg.dataset.rid);
      if (t && r) { if (t.kind === 'audio') openTakeNotes(t, r); else editNotes(t, r); }
    });
    function beatAt(ev) { return Math.max(0, (ev.clientX - grid.getBoundingClientRect().left - HEAD()) / ppb); }
    function setStart(b) {
      b = snapTo(b);
      if (rec) return;
      if (playing) { stop(); startAt = b; play(); return; }
      startAt = b; render();
    }
    function revealBeat(b) { const x = HEAD() + b * ppb; if (x < scroller.scrollLeft + HEAD() || x > scroller.scrollLeft + scroller.clientWidth - 60) scroller.scrollLeft = Math.max(0, x - HEAD() - 80); }

    /* ---- typing a name or a number in place: a small box on the page, never a browser pop-up (those end full screen).
     * Enter saves, Esc or a click elsewhere cancels. at: { el } to sit under, or { beat } under the ruler there. ---- */
    function askText({ el: anchor, beat, title, value = '', placeholder = '', max = 40, type = 'text', onSave, onRemove }) {
      document.getElementById('ask-text')?.remove();
      const box = el('div', 'ask-text'); box.id = 'ask-text'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', title);
      const inp = el('input'); inp.type = type; inp.value = value; inp.placeholder = placeholder; if (type === 'text') inp.maxLength = max;
      const ok = el('button', 'action primary', 'Save'), no = el('button', 'action', 'Cancel'), rm = onRemove ? el('button', 'action del-btn', 'Remove') : null;
      [ok, no, rm].forEach(b => { if (b) b.type = 'button'; });
      box.append(el('span', 'ask-title', title), inp, ok, ...(rm ? [rm] : []), no);
      (document.querySelector('dialog[open]') || document.body).append(box); // inside an open window, so it shows above it
      let r;
      if (anchor) r = anchor.getBoundingClientRect();
      else { const gr = grid.getBoundingClientRect(), mr = ($('arr-marks') || grid).getBoundingClientRect(), x = gr.left + HEAD() + (beat || 0) * ppb; r = { left: x, bottom: mr.bottom }; }
      box.style.left = Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, r.left)) + 'px';
      box.style.top = Math.max(8, Math.min(innerHeight - box.offsetHeight - 8, r.bottom + 6)) + 'px';
      const outside = e => { if (!box.contains(e.target)) close(); };
      const close = () => { box.remove(); document.removeEventListener('pointerdown', outside, true); };
      const save = () => { const v = inp.value; close(); onSave(v); };
      ok.addEventListener('click', save); no.addEventListener('click', close);
      if (rm) rm.addEventListener('click', () => { close(); onRemove(); });
      inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); save(); } else if (e.key === 'Escape') { e.preventDefault(); close(); } });
      setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
      inp.focus(); inp.select();
    }

    /* ---- marks: reminders anywhere in the song (⚑ Mark, or M at the mouse line) ---- */
    function addPin(at) {
      at = Math.max(0, at);
      if (song.pins.some(m => Math.abs(m.at - at) < 1e-6)) { say('There’s already a mark there.'); return; }
      // straight in, no questions: double-click it later to give it a label (or not)
      song.pins.push({ id: newId(), at, text: '' });
      say('Mark added at ' + barBeatFine(at) + '. Double-click it to label it. Lines and edits stick to it; hold Shift to move freely past it.');
      commit();
    }
    function editPin(m) {
      askText({ beat: m.at, title: 'Mark', value: m.text, placeholder: 'a reminder (optional)', max: 80,
        onSave: n => { m.text = n.trim().slice(0, 80); commit(); },
        onRemove: () => { song.pins = song.pins.filter(x => x !== m); say('Mark removed · ⌘Z brings it back'); commit(); } });
    }
    $('arr-pin-add').addEventListener('mousedown', e => e.preventDefault());
    $('arr-pin-add').addEventListener('click', () => addPin(startAt));

    /* ---- section names ---- */
    const nextMark = () => ORDER[Math.min(song.markers.length, ORDER.length - 1)];
    function addMarker(at) {
      askText({ beat: at, title: 'Section name', value: nextMark(), placeholder: 'Intro, Verse, Chorus…', max: 30, onSave: n => {
        if (!n.trim()) return;
        song.markers = song.markers.filter(m => Math.abs(m.at - at) > 1e-6); song.markers.push({ at, name: n.trim().slice(0, 30) }); commit();
      } });
    }
    function editMarker(m) {
      askText({ beat: m.at, title: 'Section name', value: m.name, max: 30,
        onSave: n => { if (!n.trim()) song.markers = song.markers.filter(x => x !== m); else m.name = n.trim().slice(0, 30); commit(); },
        onRemove: () => { song.markers = song.markers.filter(x => x !== m); commit(); } });
    }

    /* ---- adding loops: each instrument gets its own track ---- */
    const pickDlg = $('song-pick-dialog');
    async function openPick() {
      const list = (await LoopLibrary.list().catch(() => [])).filter(l => l.kind !== 'song');
      if (!list.length) { say('Make a loop first: in Make, record something and tap ＋ Add to song.', true); app.View.show('looper'); return; }
      $('song-pick-list').replaceChildren(...list.map(l => {
        const b = el('button', 'song-pick-card'); b.type = 'button';
        const audio = l.tracks.filter(t => t.kind === 'audio').length;
        b.append(el('b', null, l.name), el('small', null, l.bars + (l.bars === 1 ? ' bar' : ' bars') + ' · ' + Math.round(tempoOf(l)) + ' BPM · ' + l.tracks.length + (l.tracks.length === 1 ? ' track' : ' tracks') + (audio ? ' (' + audio + ' audio)' : '')));
        b.addEventListener('click', async () => { pickDlg.close(); await addLoop(l.id, Math.floor(startAt / bpb() + 1e-9) * bpb()); });
        return b;
      }));
      pickDlg.showModal();
    }
    pickDlg.querySelector('.close').addEventListener('click', () => pickDlg.close());
    $('song-pick-new').addEventListener('click', () => { pickDlg.close(); app.View.show('looper'); });
    async function addLoop(loopId, at) {
      const rec0 = await LoopLibrary.get(loopId); if (!rec0) return false;
      return addLoopRec(rec0, at, tr => LoopLibrary.getAudio(rec0.id, tr.aid));
    }
    // a loop straight from Make, as it is right now (not saved): its recordings come along as copies
    async function addLoopRec(rec0, at, audioOf) {
      if (!song.tracks.some(t => t.regions.length)) song.bpm = Math.round(tempoOf(rec0));
      const L = rec0.bars * 4, ks = keysOf(rec0), off = new Set(loopMuted(rec0)), added = [];
      let slow = false;
      for (let i = 0; i < rec0.tracks.length; i++) {
        const tr = rec0.tracks[i], name = ks[i]; // unique within the loop, so two layers with the same instrument get two tracks
        const T = [1, 2, 4, 8].includes(tr.bars) && tr.bars * 4 < L ? tr.bars * 4 : L; // a track shorter than its loop repeats
        let r, more = [];
        if (tr.kind === 'audio') {
          const pcm = await Promise.resolve(audioOf(tr)).catch(() => null); if (!(pcm instanceof Float32Array)) continue;
          const aid = newAid(); pcms.set(aid, pcm); AudioStore.put(aid, pcm);
          if (Math.abs((+tr.bpm > 0 ? +tr.bpm : rec0.audioBpm || tempoOf(rec0)) - song.bpm) > 0.5) slow = true; // fitted to the song's tempo below
          r = { id: newId(), start: at, len: T < L ? T : L * 2, aid, sr: tr.sr || 48000, bpm: +tr.bpm > 0 ? +tr.bpm : rec0.audioBpm || tempoOf(rec0), offset: 0, fin: 0, fout: 0, muted: off.has(ks[i]), gain: 1 };
          if (T < L) for (let o = T; o < L * 2 - 1e-6; o += T) more.push({ ...r, id: newId(), start: at + o }); // one block per repeat
        } else {
          const ev = (tr.events || []).map(copyEv); if (!ev.length) continue;
          r = { id: newId(), start: at, len: L * 2, loopLen: T, offset: 0, events: ev, fin: 0, fout: 0, muted: off.has(ks[i]), gain: 1 };
        }
        const kind = tr.kind === 'audio' ? 'audio' : 'notes', role = kind === 'audio' ? 'synth' : (r.events[0].r === 'drums' ? 'drums' : 'synth');
        let t = song.tracks.find(x => x.name === name && x.kind === kind && (kind === 'audio' || x.role === role) && !added.some(y => y.t === x)); // the same loop added again: back onto its tracks
        if (!t) { t = { id: newId(), name, kind, role, sound: r.events?.[0]?.k || '', vol: 1, pan: tr.mix?.pan || 0, muted: false, solo: false, armed: false, mix: tr.mix ? { ...tr.mix } : {}, regions: [] }; song.tracks.push(t); }
        t.regions.push(r, ...more); added.push({ t, r, i, more });
      }
      if (!added.length) { say('That loop has nothing in it to add.', true); return false; }
      if (!song.markers.some(m => Math.abs(m.at - at) < 1e-6)) song.markers.push({ at, name: nextMark() });
      sel = added[0]; picked = new Set([added[0].r]);
      makeRoom(added.flatMap(x => x.t.regions.filter(r => r.start >= at - 1e-6 && r.start < at + L * 2 - 1e-6)));
      commit();
      say('Added “' + rec0.name + '” at bar ' + barBeat(at).replace(/\.1$/, '') + ': each instrument is on its own track. Drag a block’s right edge to make it play longer.' + (slow ? ' Its recordings are being fitted to the song’s ' + song.bpm + ' BPM.' : ''));
      if (slow) fitAll();
      revealBeat(at);
      return added; // (Make's Add to song links these blocks to the loop: see the lab, below)
    }

    /* ---- The lab: work on part of the song in Make, then put it back. ----
     * Song → Make: the selected blocks (up to 8 bars) become Make's loop, one loop track per song track (notes unrolled,
     * recordings cut to what plays). Make → Song: ＋ Add to song links the blocks it adds. Either way, Make's
     * ↩ Update song puts the loop as it is now in place of those blocks (on their tracks; new loop tracks get new song
     * tracks). Nothing needs saving. lab: { a (beat), len (beats), regions: [ids], map: { loop track sid: song track id }, name } */
    let lab = store.get('labLink', null);
    function setLab(x) { lab = x; store.set('labLink', x); paintLab(); }
    function labLive() { // the loop in Make is still the linked one (a new or opened loop drops the link)
      if (!lab || !app.looper) return false;
      return app.looper.layers().some(l => lab.map[l.sid]) && song.tracks.some(t => t.regions.some(r => lab.regions.includes(r.id)) || Object.values(lab.map).includes(t.id));
    }
    function paintLab() {
      const b = $('lab-back'); if (!b) return; const on = labLive();
      b.hidden = !on;
      if (on) b.title = 'Put this loop back in your song in place of bars ' + (Math.floor(lab.a / bpb() + 1e-9) + 1) + '–' + Math.ceil((lab.a + lab.len) / bpb() - 1e-9) + ' (no need to save it)';
    }
    setInterval(() => { if (app.View?.is('looper')) paintLab(); }, 700);
    // Song → Make
    async function toLab() {
      const g = group(); if (!g.length || rec) return;
      const a = Math.min(...g.map(x => x.r.start)), end = Math.max(...g.map(x => regionEnd(x.r))), span = end - a;
      const bars = [1, 2, 4, 8].find(n => n * 4 >= span - 1e-6);
      if (!bars) { say('Make holds up to 8 bars: select blocks that fit in 8 bars.', true); return; }
      const lp = app.looper; if (lp.busy?.()) return;
      if (lp.layers().length && lp.dirty() && !(await askYes('Make has a loop that isn’t saved. Replace it with these blocks?', { yes: 'Replace', no: 'Cancel', danger: true }))) return;
      const L = bars * 4, s0 = spb(), byTrack = new Map(), audio = new Map();
      for (const { t, r } of g) { if (r.muted) continue; if (!byTrack.has(t)) byTrack.set(t, []); byTrack.get(t).push(r); } // muted blocks stay out
      const tracks = [], order = [];
      for (const [t, rs] of byTrack) {
        if (t.kind === 'notes') {
          const events = [];
          for (const r of rs) {
            const P = r.loopLen, off = r.offset || 0, semi = r.semi || 0;
            for (let k = Math.floor(off / P); k * P - off < r.len; k++) for (const e of r.events) {
              if (e.b >= P) continue; const x = k * P + e.b - off; if (x < 0 || x >= r.len) continue;
              const b = +(r.start + x - a).toFixed(4); if (b >= L) continue;
              events.push({ ...e, b, n: Math.max(0, Math.min(127, e.n + (e.r === 'drums' ? 0 : semi))), ...(e.d !== undefined ? { d: +Math.min(e.d, L - b).toFixed(4) } : {}) });
            }
          }
          if (!events.length) continue;
          tracks.push({ kind: 'beat', name: t.name, vol: t.vol ?? 1, mix: { ...(t.mix || {}) }, bars, events: events.sort((p, q) => p.b - q.b || p.n - q.n) });
        } else {
          const sr = rs[0].sr || 48000, out = new Float32Array(Math.round(L * s0 * sr));
          for (const r of rs) { // what this block plays, where it plays, from the version you hear (fitted to the song)
            const src = pcms.get(r.aid); if (!src) continue;
            const from = (r.offset || 0) * fitOf(r) * sr, i0 = Math.round((r.start - a) * s0 * sr), n = Math.round(r.len * s0 * sr), gn = r.gain ?? 1;
            for (let i = 0; i < n && i0 + i < out.length; i++) { const j = Math.floor(from + i) % src.length; out[i0 + i] += src[j] * gn; }
          }
          const aid = newAid(); audio.set(aid, out);
          tracks.push({ kind: 'audio', aid, bpm: song.bpm, name: t.name, vol: t.vol ?? 1, mix: { ...(t.mix || {}) }, sr, bars });
        }
        order.push(t);
      }
      if (!tracks.length) { say('Those blocks have nothing in them to work on.', true); return; }
      if (lp.state() !== 'stopped') lp.togglePlay();
      if (playing) stop();
      lp.restore({ bars, recBars: bars, quant: 0, bpm: song.bpm, audioBpm: song.bpm, tracks }, audio, null);
      const map = {}; lp.layers().forEach((l, i) => { if (order[i]) map[l.sid] = order[i].id; });
      setLab({ a, len: span, regions: g.map(x => x.r.id), map, name: g.length === 1 ? g[0].t.name : 'bars ' + (Math.floor(a / bpb() + 1e-9) + 1) + '–' + Math.ceil(end / bpb() - 1e-9) });
      app.View.show('looper');
      app.library?.refresh?.();
      $('room-notice').textContent = 'In Make: tighten, edit and record over it. ↩ Update song puts it back in place of bars ' + (Math.floor(a / bpb() + 1e-9) + 1) + '–' + Math.ceil(end / bpb() - 1e-9) + '.';
    }
    $('rg-lab').addEventListener('click', toLab);
    // Join: the selected blocks of one track become one block that plays just the same
    function joinBlocks() {
      const g = group(), t = g[0]?.t; if (rec || g.length < 2) return; if (!g.every(x => x.t === t)) { say('Join works on blocks of the same track.', true); return; }
      const rs = g.map(x => x.r).sort((a, b) => a.start - b.start), a = rs[0].start, len = Math.max(...rs.map(regionEnd)) - a, f = rs[0], z = rs[rs.length - 1]; let r;
      if (t.kind === 'notes') {
        const ev = []; for (const x of rs) { if (x.muted) continue; const P = x.loopLen, off = x.offset || 0; for (let k = Math.floor(off / P); k * P - off < x.len; k++) for (const e of x.events) { const b = k * P + e.b - off; if (e.b >= P || b < -1e-6 || b >= x.len - 1e-6) continue; ev.push({ ...e, b: +(x.start - a + b).toFixed(4), n: t.role === 'drums' ? e.n : Math.max(0, Math.min(127, e.n + (x.semi || 0))), ...(e.d !== undefined ? { d: +Math.min(e.d, x.len - b).toFixed(4) } : {}) }); } }
        r = { id: newId(), start: a, len, loopLen: len, offset: 0, events: ev.sort((x, y) => x.b - y.b || x.n - y.n), fin: f.fin, fout: z.fout, muted: rs.every(x => x.muted), gain: f.gain ?? 1, ...(f.mix ? { mix: f.mix } : {}) };
      } else {
        const sr = f.sr, s = spb(), N = Math.round(len * s * sr), mid = new Float32Array(N), side = new Float32Array(N); let wide = false;
        for (const x of rs) { const p = pcms.get(x.aid), sd = pcms.get(sideId(x.aid)); if (!p || x.muted) continue; const k = x.sr / sr, from = (x.offset || 0) * fitOf(x) * x.sr, i0 = Math.round((x.start - a) * s * sr), n = Math.round(x.len * s * sr), gn = x.gain ?? 1, E = Math.round(sr * 0.004);
          for (let i = 0; i < n && i0 + i < N; i++) { let j = Math.floor(from + i * k); if (j >= p.length) { if (x.takes) break; j %= p.length; } const e = gn * Math.min(1, i / E, (n - i) / E); mid[i0 + i] += p[j] * e; if (sd) { side[i0 + i] += sd[j] * e; wide = true; } } }
        const aid = newAid(); keepAudio(aid, mid, wide ? side : null); r = { id: newId(), start: a, len, aid, sr, bpm: song.bpm, offset: 0, fin: f.fin, fout: z.fout, muted: rs.every(x => x.muted), gain: 1, ...(f.mix ? { mix: f.mix } : {}) };
      }
      t.regions = t.regions.filter(x => !rs.includes(x)); t.regions.push(r); sel = { t, r }; picked = new Set([r]); commit(); say('Joined ' + rs.length + ' blocks into one · ⌘Z undoes it.');
    }
    $('rg-join').addEventListener('click', joinBlocks);
    // Remove silence: the gaps (a third of a second or more, well below the playing) are cut out, with a little air left
    $('rg-silence').addEventListener('click', () => {
      let cuts = 0; if (rec) return;
      for (const { t, r } of group().filter(x => x.t.kind === 'audio')) {
        const pk = peaks(r.aid); if (!pk) continue; const rate = r.sr / BK, s = spb(), off = (r.offset || 0) * fitOf(r), L = Math.min(r.len * s, pk.length / rate - off), step = 0.02; let top = 0; for (let i = Math.floor(off * rate); i < (off + L) * rate; i++) if (pk[i] > top) top = pk[i];
        const thr = Math.max(0.006, top * 0.045), loud = []; for (let x = 0; x < L; x += step) { let a = 0; for (let i = Math.floor((off + x) * rate); i < (off + x + step) * rate; i++) if (pk[i] > a) a = pk[i]; loud.push(a > thr); }
        const keep = []; for (let i = 0; i < loud.length; i++) if (loud[i]) { const a = Math.max(0, i * step - 0.06), b = Math.min(L, (i + 1) * step + 0.16), z = keep[keep.length - 1]; if (z && a - z[1] < 0.35) z[1] = b; else keep.push([a, b]); }
        if (!keep.length || (keep.length === 1 && keep[0][1] - keep[0][0] > r.len * s - 0.35)) continue;
        const start = r.start, parts = []; for (const [a, b] of keep) { const c = JSON.parse(JSON.stringify(r)); c.id = newId(); c.start = start + a / s; c.len = Math.min(r.len - a / s, (b - a) / s); c.offset = (r.offset || 0) + a / s * tk(r); c.fin = c.fout = 0; parts.push(c); }
        cuts += parts.length; t.regions = t.regions.filter(x => x !== r); t.regions.push(...parts);
      }
      if (!cuts) { say('There are no real gaps in there to cut out.'); return; } sel = null; picked.clear(); commit(); say('Cut the silence out: ' + cuts + ' blocks left, right where you played them · ⌘Z undoes it.');
    });
    // Turn into audio: the whole track as it sounds (instrument, effects, automation) on a new audio track; the original
    // stays, muted. Lighter to play, and everything recordings can do works on it.
    $('smx-freeze').addEventListener('click', async () => {
      const t = mixing?.t; if (!t || rec) return; if (!t.regions.some(r => !r.muted)) { $('smx-busy').textContent = 'There’s nothing on this track yet'; return; }
      if (playing) stop(); $('smx-freeze').disabled = true; $('smx-busy').textContent = 'Turning it into audio…';
      try {
        await Engine.unlock(); await prepare(); const sr = Engine.ctx().sampleRate, s = spb(), a = Math.floor(Math.min(...t.regions.map(r => r.start)) / bpb() + 1e-9) * bpb(), end = Math.max(...t.regions.map(regionEnd));
        const b = await Engine.render(end * s + 4, () => offlinePart(0, t), sr, true), L = b.getChannelData(0), R = b.getChannelData(1), i0 = Math.round(a * s * sr); let z = L.length - 1; while (z > end * s * sr && Math.abs(L[z]) + Math.abs(R[z]) < 0.0006) z--;
        const N = z - i0, mid = new Float32Array(N), side = new Float32Array(N), k = 1 / Engine.takeLevel; let wide = 0; for (let i = 0; i < N; i++) { const l = L[i0 + i] * k, r = R[i0 + i] * k; mid[i] = (l + r) / 2; side[i] = (l - r) / 2; wide = Math.max(wide, Math.abs(side[i])); }
        const aid = newAid(); keepAudio(aid, mid, wide > 0.002 ? side : null);
        const n = { id: newId(), name: (t.name + ' audio').slice(0, 40), kind: 'audio', role: 'synth', sound: '', vol: 1, pan: 0, muted: false, solo: false, armed: false, mix: {}, color: colorOf(t), regions: [{ id: newId(), start: a, len: N / sr / s, aid, sr, bpm: song.bpm, offset: 0, fin: 0, fout: 0, muted: false, gain: 1 }] };
        song.tracks.splice(song.tracks.indexOf(t) + 1, 0, n); t.muted = true; t.solo = false; sel = { t: n, r: n.regions[0] }; picked = new Set(n.regions); mixDlg.close(); commit(); say('“' + t.name + '” is now audio on its own track. The original is muted: unmute it to go back.');
      } catch (e) { $('smx-busy').textContent = e.message || 'That didn’t work.'; } finally { $('smx-freeze').disabled = false; }
    });
    /* ---- Versions: snapshots you name, kept with the song ---- */
    const verDlg = $('versions-dialog'), ago = at => { const m = (Date.now() - at) / 60000; return m < 1 ? 'just now' : m < 60 ? Math.round(m) + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : new Date(at).toLocaleDateString(); };
    function paintVersions() {
      $('ver-list').replaceChildren(...(versions.length ? versions.map(v => {
        const row = el('div', 'ver-row'), tx = el('div'), n = JSON.parse(v.json).tracks.length; tx.append(el('b', null, v.name), el('small', null, ago(v.at) + ' · ' + n + (n === 1 ? ' track' : ' tracks')));
        const go = el('button', 'action', 'Go back to it'), x = el('button', 'action tk-x', '×'); go.type = x.type = 'button'; x.title = 'Delete this version'; x.setAttribute('aria-label', 'Delete version ' + v.name);
        go.addEventListener('click', async () => { if (rec) return; if (playing) stop(); song = { ...cleanSong(JSON.parse(v.json)), id: song.id, name: song.name }; sel = null; picked.clear(); await loadAudio(); commit(); fitAll(true); verDlg.close(); say('Back to “' + v.name + '” · ⌘Z returns to where you were.'); });
        x.addEventListener('click', () => { keepVersions(versions.filter(y => y !== v)); dirty = true; persist(); paintVersions(); }); row.append(tx, go, x); return row;
      }) : [el('p', 'note-small', 'No versions kept yet.')]));
    }
    $('song-versions').addEventListener('click', () => { paintVersions(); $('ver-name').value = ''; verDlg.showModal(); });
    $('ver-form').addEventListener('submit', ev => { ev.preventDefault(); if (!song.tracks.length) return; keepVersions([{ at: Date.now(), name: $('ver-name').value.trim() || 'Version ' + (versions.length + 1), json: snapshot() }, ...versions]); $('ver-name').value = ''; dirty = true; persist(); paintVersions(); });
    verDlg.querySelector('.close').addEventListener('click', () => verDlg.close());
    /* ---- Starters: the usual tracks, named, colored and roughly mixed, ready to record ---- */
    const VOX = { lowcut: 100, comp: true, deess: 0.4, warmth: 0.15, rev: 0.22, room: 'plate', high: 2 }, GTR = { lowcut: 80, rev: 0.15, room: 'room' };
    const STARTERS = { 'Beat + vocal': [90, ['d', 'Drums', 'tr808'], ['b', 'Bass', '808'], ['a', 'Lead vocal', VOX], ['a', 'Backing vocal', { ...VOX, rev: 0.4, high: 0 }, -0.3]], 'Singer-songwriter': [96, ['a', 'Guitar', GTR], ['a', 'Lead vocal', VOX], ['a', 'Harmony', { ...VOX, rev: 0.35 }, 0.3], ['k', 'Harmonium', 'harmonium', { rev: 0.2 }]],
      'Band': [118, ['d', 'Drums', 'studio', { rev: 0.1, room: 'room' }], ['b', 'Bass', 'kalimba'], ['a', 'Guitar left', GTR, -0.6], ['a', 'Guitar right', GTR, 0.6], ['a', 'Lead vocal', VOX]], 'Electronic': [124, ['d', 'Drums', 'house'], ['b', 'Bass', 'housesub', { duck: 0.6, duckr: 0.22 }], ['k', 'Pads', 'strings', { rev: 0.4, duck: 0.45, duckr: 0.3 }], ['k', 'Lead', 'lead', { dly: 0.3 }]] };
    for (const [name, [bpm, ...list]] of Object.entries(STARTERS)) {
      const b = el('button', 'action', name); b.type = 'button'; b.title = list.map(x => x[1]).join(', '); $('song-templates').append(b);
      b.addEventListener('click', () => {
        song.bpm = bpm; const C = { d: '#D9BC8C', b: '#8FB4D9', k: '#B9A6C9' }, cat = app.catalogs.synth;
        song.tracks = list.map(([k, nm, x, y], i) => { const aud = k === 'a', s = aud ? '' : k === 'd' ? x : (cat.find(z => z.id === x) || cat.find(z => new RegExp(x).test(z.id)) || cat.find(z => (z.family === 'bass') === (k === 'b')) || cat[0]).id; return { id: newId(), name: nm, kind: aud ? 'audio' : 'notes', role: k === 'd' ? 'drums' : 'synth', sound: s, vol: 1, pan: aud && typeof y === 'number' ? y : 0, muted: false, solo: false, armed: i === 0, mix: { ...((aud ? x : y) || {}) }, color: aud ? (/vocal|Harmony/.test(nm) ? '#E58FC0' : '#E2A27E') : C[k], regions: [] }; });
        const d = song.tracks.find(t => t.role === 'drums'); for (const t of song.tracks) if (t.mix.duck) t.mix.duckBy = d.id;
        src = song.tracks[0].kind === 'audio' ? 'audio' : 'pads'; store.set('songSrc', src); commit(); paint(); say(name + ' is set up. Press ● on the track you want to record, then Record.');
      });
    }
    // Duplicate a track: a copy right under it, every block and setting included (great for doubling or trying an idea)
    function dupTrack(t) {
      if (rec) return;
      const c = JSON.parse(JSON.stringify(t)); c.id = newId(); c.name = t.name + ' copy'; c.armed = false; c.solo = false;
      c.regions.forEach(r => { r.id = newId(); });
      song.tracks.splice(song.tracks.indexOf(t) + 1, 0, c);
      sel = c.regions[0] ? { t: c, r: c.regions[0] } : null; picked = new Set(c.regions);
      commit(); say('Duplicated “' + t.name + '” · ⌘Z undoes it.');
    }
    // Octave up or down for the selected blocks: notes move, recordings are pitch-shifted at the same speed
    async function octave(d) {
      const g = group().filter(x => !(x.t.kind === 'notes' && x.t.role === 'drums')); if (!g.length || rec) return;
      if (g.some(x => Math.abs((x.r.semi || 0) + d) > 24)) { say('That’s as far as it goes (two octaves either way).', true); return; }
      const audio = g.filter(x => x.t.kind === 'audio');
      if (audio.length) say('Moving ' + (audio.length === 1 ? 'the recording' : audio.length + ' recordings') + ' an octave ' + (d > 0 ? 'up' : 'down') + '…');
      for (const { r } of g) { r.semi = (r.semi || 0) + d; if (!r.semi) delete r.semi; }
      for (const { r } of audio) { await new Promise(x => setTimeout(x, 0)); await reprocess(r); peakCache.delete(r.aid); }
      commit();
      const s0 = g[0].r.semi || 0;
      say((g.length === 1 ? g[0].t.name : g.length + ' blocks') + ' now ' + (s0 === 0 ? 'at the original pitch' : Math.abs(s0) % 12 === 0 ? Math.abs(s0 / 12) + (Math.abs(s0) === 12 ? ' octave ' : ' octaves ') + (s0 > 0 ? 'up' : 'down') : (s0 > 0 ? '+' : '') + s0 + ' semitones') + ' · ⌘Z undoes it.');
    }
    $('rg-oct-down').addEventListener('click', () => octave(-12));
    $('rg-oct-up').addEventListener('click', () => octave(12));
    // Make → Song
    async function fromLab() {
      if (!labLive() || rec) return;
      const lp = app.looper; if (lp.busy?.()) return;
      let snap; try { snap = await lp.snapshot(); } catch (e) { say(e.message, true); return; }
      const sids = lp.layers().map(l => l.sid), a = lab.a, L = snap.loop.bars * 4, len = Math.max(lab.len, L), made = [], kept = new Set(lab.regions);
      if (playing) stop();
      for (const t of song.tracks) t.regions = t.regions.filter(r => !kept.has(r.id)); // the old version goes
      const used = new Set(), map = {};
      snap.loop.tracks.forEach((tr, i) => {
        const T = [1, 2, 4, 8].includes(tr.bars) && tr.bars * 4 < L ? tr.bars * 4 : L, kind = tr.kind === 'audio' ? 'audio' : 'notes';
        let t = song.tracks.find(x => x.id === lab.map[sids[i]] && x.kind === kind && !used.has(x));
        const role = kind === 'audio' ? 'synth' : (tr.events?.[0]?.r === 'drums' ? 'drums' : 'synth');
        if (!t) { t = { id: newId(), name: tr.name || 'Track', kind, role, sound: tr.events?.[0]?.k || '', vol: 1, pan: tr.mix?.pan || 0, muted: false, solo: false, armed: false, mix: tr.mix ? { ...tr.mix } : {}, regions: [] }; song.tracks.push(t); }
        used.add(t); map[sids[i]] = t.id;
        if (kind === 'notes') {
          const ev = (tr.events || []).map(copyEv); if (!ev.length) return;
          const r = { id: newId(), start: a, len, loopLen: T, offset: 0, events: ev, fin: 0, fout: 0, muted: Boolean(tr.muted), gain: 1 };
          t.regions.push(r); made.push(r); if (ev[0]) t.sound = ev[0].k;
        } else {
          const pcm = snap.audio.get(tr.aid); if (!(pcm instanceof Float32Array)) return;
          const aid = newAid(); pcms.set(aid, pcm); AudioStore.put(aid, pcm);
          for (let o = 0; o < len - 1e-6; o += T) { // one block per pass of the take
            const r = { id: newId(), start: a + o, len: Math.min(T, len - o), aid, sr: tr.sr || 48000, bpm: +tr.bpm > 0 ? +tr.bpm : song.bpm, offset: 0, fin: 0, fout: 0, muted: Boolean(tr.muted), gain: 1 };
            t.regions.push(r); made.push(r);
          }
        }
      });
      const linked = new Set(Object.values(lab.map));
      song.tracks = song.tracks.filter(t => t.regions.length || used.has(t) || !linked.has(t.id)); // a linked track left empty (its loop track was deleted) goes
      setLab({ ...lab, regions: made.map(r => r.id), map });
      sel = null; picked = new Set(made); makeRoom(made); commit(); fitAll();
      startAt = a; app.View.show('song'); render(); revealBeat(a);
      say('Updated bars ' + (Math.floor(a / bpb() + 1e-9) + 1) + '–' + Math.ceil((a + len) / bpb() - 1e-9) + ' with the loop from Make · ⌘Z puts the old version back.');
    }
    $('lab-back')?.addEventListener('click', fromLab);

    /* ---- tempo, snap, zoom, tracks ---- */
    /* The song's tempo: the one at the top. Every track moves with it, together: notes follow its beat, recordings are
     * stretched to it, and a track with its own tempo (Mix → Speed) keeps the same difference. Recordings re-fit a moment
     * after the last click. */
    // A click only changes the number and the tempo (playing carries on from the same spot, at the new speed); saving,
    // redrawing, undo and re-fitting recordings happen once, a moment after the last click.
    let bpmT = 0, bpmFrom = null;
    const setBpm = v => {
      if (rec) return;
      const b = Math.max(40, Math.min(240, Math.round(v))); if (b === song.bpm) return;
      if (bpmFrom == null) bpmFrom = song.bpm;
      const s0 = spb(); song.bpm = b; const s1 = spb();
      if (playing) { // the same beat, now: the rest is scheduled at the new tempo
        const now = Engine.ctx().currentTime, beat = (now - origin) / s0;
        cursor = cursor / s0 * s1; from0 = from0 / s0 * s1; origin = now - beat * s1;
      }
      $('arr-bpm').textContent = String(b);
      clearTimeout(bpmT); bpmT = setTimeout(settleBpm, 350);
    };
    function settleBpm() {
      const was = bpmFrom ?? song.bpm, b = song.bpm; bpmFrom = null; if (was === b) return;
      if (playing) setupStrips(origin); // volume lines and fades follow the new tempo too
      prune();
      hist.push(base); if (hist.length > 80) hist.shift(); fut = []; base = snapshot(); dirty = true; persist(); render();
      const own = song.tracks.flatMap(t => t.regions).filter(r => (r.events ? r.q > 0 && Math.abs(r.q - 1) > 1e-3 : Math.abs((r.play > 0 ? r.play : r.bpm > 0 ? r.bpm : song.bpm) - tbpm(r)) > 0.05)).length; // tracks not in time with it
      say('Song tempo ' + b + ' BPM (' + (b > was ? 'faster' : 'slower') + '): every track moves with it' + (own ? ', and the ' + (own === 1 ? 'one' : own) + ' with ' + (own === 1 ? 'its' : 'their') + ' own tempo keep' + (own === 1 ? 's' : '') + ' the same difference.' : '.'));
      fitAll(); // recordings: re-fitted to the new tempo (and playing picks them up)
    }
    // Check: listen to every track (keys, pads, bass, recordings) for the tempo it really plays at, say which aren't in
    // time with the song, and offer to fit them all to it at once
    async function checkTracks() {
      if (rec) return; const btn = $('arr-tempo-check'); btn.disabled = true; say('Listening to every track…');
      await new Promise(x => setTimeout(x, 30));
      const rows = [], off = [];
      try {
        for (const t of song.tracks) {
          let shown = null, unsure = 0;
          for (const r of t.regions) {
            if (r.muted) continue;
            let res = null;
            if (r.events) { if (r.events.length) res = findTempoFromNotes(notesHits(r), soundsAt(r)); }
            else { const pcm = pcms.get(r.src || r.aid); if (pcm) res = await findTempoAsync(pcm, r.sr, playOf(r)); }
            await new Promise(x => setTimeout(x, 0));
            if (!res || res.sure < 0.3) { unsure++; continue; }
            let now; // the tempo it sounds at now
            if (r.events) now = res.bpm; else { r.play = res.bpm; now = res.bpm / fitOf(r); }
            if (Math.abs(now - song.bpm) / song.bpm > 0.015) { off.push({ t, r, now }); if (!shown || Math.abs(now - song.bpm) > Math.abs(shown - song.bpm)) shown = now; }
            else if (r.events) delete r.q; // it is in time after all
          }
          if (!t.regions.length) continue;
          rows.push(t.name + ': ' + (shown ? 'about ' + Math.round(shown) : unsure === t.regions.length ? 'no steady beat' : 'in time'));
        }
      } finally { btn.disabled = false; }
      persist();
      if (!off.length) { say('Every track is in time with the song’s ' + song.bpm + ' BPM. ' + rows.join(' · ')); return; }
      const n = new Set(off.map(o => o.t)).size;
      say(rows.join(' · '));
      const ok = await askYes(rows.join(' · ') + '\n\n' + n + (n === 1 ? ' track isn’t' : ' tracks aren’t') + ' in time with the song’s ' + song.bpm + ' BPM. Fit ' + (n === 1 ? 'it' : 'them') + ' to the song?', { yes: 'Fit ' + (n === 1 ? 'it' : 'them all'), no: 'Leave as is' });
      if (!ok) return;
      const list = [];
      for (const { r, now } of off) {
        if (r.events) { scaleNotes(r, now / song.bpm); delete r.q; } // spread or squeezed onto the song's beat
        else { const P = playOf(r); retempo(r, P); delete r.fit; } // stretched from its real tempo to the song's
        list.push(r);
      }
      makeRoom(list); commit(); fitAll();
      say('Fitted ' + n + (n === 1 ? ' track' : ' tracks') + ' to ' + song.bpm + ' BPM. If one starts a little early or late, drag its block into place.');
    }
    $('arr-tempo-check').addEventListener('click', checkTracks);
    // − / +: a click is 1 BPM; hold to keep going (faster the longer you hold)
    for (const [id, step] of [['arr-slower', -1], ['arr-faster', 1]]) {
      const b = $(id); let hold = 0, n = 0;
      const end = () => { clearTimeout(hold); hold = 0; };
      const go = () => { setBpm(song.bpm + step * (n > 12 ? 2 : 1)); n++; hold = setTimeout(go, n > 4 ? 60 : 110); };
      b.addEventListener('pointerdown', ev => { if (ev.button !== 0) return; ev.preventDefault(); n = 0; setBpm(song.bpm + step); hold = setTimeout(go, 380); });
      for (const t of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(t, end);
      b.addEventListener('click', ev => { if (ev.detail === 0) setBpm(song.bpm + step); }); // the keyboard (Enter / Space on the button)
    }
    $('arr-meter').replaceChildren(...METERS.map(m => { const o = el('option', null, m); o.value = m; return o; }));
    $('arr-meter').addEventListener('change', () => { if (rec) { $('arr-meter').value = song.meter; return; } song.meter = $('arr-meter').value; $('arr-meter').blur(); commit(); say('The song is in ' + song.meter + ': bars, the click and snapping follow. Nothing you’ve made has moved.'); });
    $('arr-bpm').addEventListener('click', () => askText({ el: $('arr-bpm'), title: 'Tempo (BPM)', value: String(song.bpm), type: 'number', onSave: v => { if (+v > 0) setBpm(+v); } }));
    $('arr-snap').value = String(snap);
    $('arr-snap').addEventListener('change', () => { snap = +$('arr-snap').value; store.set('arrSnap2', snap); });
    /* ---- zoom: − / + buttons, ⌘= ⌘− ⌘0 (fit the song), and a two-finger pinch on the trackpad, centred on the pointer.
     * From a whole long song on screen down to slices of a beat. ---- */
    const ZMIN = 1.5, ZMAX = 360;
    const PINCH_WHEEL = 0.022, PINCH_GAIN = 2; // the zoom follows your fingers: spread them twice as far apart → 4× zoom, bring them back → back where you were
    function zoomAt(f, clientX) {
      const gr = grid.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
      const x = clientX ?? sr.left + HEAD() + (sr.width - HEAD()) / 2, b = Math.max(0, (x - gr.left - HEAD()) / ppb); // the beat under the pointer stays under it
      const next = Math.max(ZMIN, Math.min(ZMAX, ppb * f)); if (Math.abs(next - ppb) < 1e-3) return;
      ppb = next; store.set('arrZoom', ppb); render();
      scroller.scrollLeft = Math.max(0, scroller.scrollLeft + (grid.getBoundingClientRect().left + HEAD() + b * ppb) - x);
    }
    const zoom = f => zoomAt(f);
    function zoomFit() {
      const want = Math.max(16, songBeats() || 16);
      ppb = Math.max(ZMIN, Math.min(ZMAX, (scroller.clientWidth - HEAD() - 30) / want)); store.set('arrZoom', ppb); render(); scroller.scrollLeft = 0;
    }
    /* Pinch: Chrome and Firefox send it as a wheel with Ctrl; Safari (and DuckDuckGo) as gesture events, which all go
     * to whatever was under your fingers when the pinch began. So while your fingers move nothing is rebuilt (that
     * would remove the very thing the browser is sending the pinch to, and the pinch would stop after one step):
     * the tracks just stretch, following your fingers, and they're redrawn sharp when you let go. */
    {
      let pz = null, idle = 0, rq = 0, lastX = null; // pz: { g0 (zoom at the start), f (how far from it), x, left, gesture }
      scroller.addEventListener('pointermove', ev => { lastX = ev.clientX; }, { passive: true });
      const parts = () => grid.querySelectorAll('.arr-lane, .arr-ruler, .arr-marks');
      const clampF = f => Math.max(ZMIN, Math.min(ZMAX, pz.g0 * f)) / pz.g0;
      function begin(x) {
        if (pz) return;
        pz = { g0: ppb, f: 1, x: x ?? lastX ?? scroller.getBoundingClientRect().left + HEAD() + 100, left: grid.getBoundingClientRect().left + HEAD(), gesture: false, gf: 1 };
        grid.classList.add('pinching');
      }
      function frame() {
        rq = 0; if (!pz) return;
        const f = clampF(pz.f), ox = pz.x - pz.left;
        for (const n of parts()) { n.style.transformOrigin = ox + 'px 50%'; n.style.transform = 'scaleX(' + f + ')'; }
      }
      function end() {
        clearTimeout(idle); if (!pz) return;
        const f = clampF(pz.f), x = pz.x; pz = null;
        for (const n of parts()) { n.style.transform = ''; n.style.transformOrigin = ''; }
        grid.classList.remove('pinching');
        zoomAt(f, x);
      }
      const moved = () => { clearTimeout(idle); idle = setTimeout(end, 250); if (!rq) rq = requestAnimationFrame(frame); }; // a pause ends it too, in case the browser never says the pinch is over
      scroller.addEventListener('wheel', ev => {
        if (!ev.ctrlKey) return; ev.preventDefault();
        begin(ev.clientX); if (pz.gesture) return; // Safari: its gesture events below are the ones that count
        pz.f *= Math.exp(-ev.deltaY * PINCH_WHEEL); moved();
      }, { passive: false });
      scroller.addEventListener('gesturestart', ev => { ev.preventDefault(); begin(ev.clientX); pz.gesture = true; pz.gf = pz.f; });
      scroller.addEventListener('gesturechange', ev => { ev.preventDefault(); if (!pz) { begin(ev.clientX); pz.gesture = true; } pz.f = pz.gf * Math.pow(ev.scale, PINCH_GAIN); moved(); });
      scroller.addEventListener('gestureend', ev => { ev.preventDefault(); end(); });
    }
    $('arr-zin').addEventListener('click', () => zoom(1.4));
    $('arr-zout').addEventListener('click', () => zoom(1 / 1.4));
    $('arr-add-loop').addEventListener('click', () => openPick());
    $('hero-loop').addEventListener('click', () => openPick());
    $('arr-add-track').addEventListener('click', () => openNewTrack());
    $('hero-new').addEventListener('click', () => openNewTrack());

    /* ---- ＋ New track: keys & pads (any instrument), your instrument (after an input check; the track keeps that input),
     * or a loop. Arming a track (●) switches to its sound or input, so each track records with what it was made for. ---- */
    const KINDS = ['Electric guitar', 'Acoustic guitar', 'Bass', 'Vocal', 'Keys', 'Other'];
    const trackDlg = $('song-track-dialog');
    /* ---- Import audio: files dropped on the song (onto a recording's track, or anywhere for a new track), or picked
     * from ＋ New track. With a clear beat it's fitted to the song's tempo (or an empty song takes its tempo). ---- */
    const filePick = el('input'); filePick.type = 'file'; filePick.accept = 'audio/*,.mid,.midi,.wav,.mp3,.m4a,.aac,.flac,.ogg,.aif,.aiff'; filePick.multiple = true; filePick.hidden = true; document.body.append(filePick);
    filePick.addEventListener('change', () => { const f = [...filePick.files]; filePick.value = ''; importFiles(f, startAt); });
    // a MIDI file: each of its parts becomes a track, with a sound that suits it
    async function importMidi(f, at) {
      const m = readMidi(await f.arrayBuffer()), empty = !song.tracks.some(t => t.regions.length); if (empty) { song.bpm = Math.max(40, Math.min(240, Math.round(m.bpm))); const mt = METERS.find(x => meterOf(x).bar === m.meter && (m.meter % 1 || x.endsWith('/4'))); if (mt) song.meter = mt; }
      for (const x of m.tracks) {
        const avg = x.events.reduce((a, e) => a + e.n, 0) / x.events.length, kinds = app.catalogs.synth, sound = x.drums ? app.catalogs.drums[0].id : (avg < 48 ? kinds.find(s => s.family === 'bass') : kinds.find(s => /piano/.test(s.id)) || kinds.find(s => s.family !== 'bass'))?.id || kinds[0].id;
        const ev = x.events.map(e => ({ ...e, r: x.drums ? 'drums' : 'synth', k: sound })), len = Math.ceil(Math.max(...ev.map(e => e.b + (e.d || 0.1))) / bpb()) * bpb();
        const r = { id: newId(), start: at, len, loopLen: len, offset: 0, events: ev, fin: 0, fout: 0, muted: false, gain: 1 }, t = { id: newId(), name: x.name, kind: 'notes', role: x.drums ? 'drums' : 'synth', sound, vol: 1, pan: 0, muted: false, solo: false, armed: false, mix: {}, regions: [r] };
        song.tracks.push(t); sel = { t, r }; picked = new Set([r]);
      }
      commit(); say('Added “' + f.name + '”: ' + m.tracks.length + (m.tracks.length === 1 ? ' track' : ' tracks') + ' of notes.' + (empty ? ' The song is now ' + song.bpm + ' BPM.' : ''));
    }
    async function importFiles(files, at = 0, onto = null) {
      const mids = files.filter(f => /\.midi?$/i.test(f.name)); if (mids.length && !rec) { for (const f of mids) try { await importMidi(f, Math.round(at)); } catch (e) { say(e.message || 'That MIDI file couldn’t be read.', true); } files = files.filter(f => !mids.includes(f)); if (!files.length) return; }
      files = files.filter(f => /^audio\//.test(f.type) || /\.(wav|mp3|m4a|aac|flac|ogg|aiff?)$/i.test(f.name)); if (!files.length) { say('Drop an audio file (WAV, MP3, M4A, FLAC…).', true); return; }
      if (rec) { say('Finish recording first.', true); return; }
      await Engine.unlock(); const c = Engine.ctx(); let made = 0, note = '';
      for (const f of files) {
        say('Bringing in “' + f.name + '”…');
        let buf; try { buf = await c.decodeAudioData(await f.arrayBuffer()); } catch { say('“' + f.name + '” can’t be read here. Try a WAV or MP3.', true); continue; }
        const pcm = new Float32Array(buf.length); for (let ch = 0; ch < buf.numberOfChannels; ch++) { const d = buf.getChannelData(ch); for (let i = 0; i < d.length; i++) pcm[i] += d[i] / buf.numberOfChannels; }
        let side = null; if (buf.numberOfChannels > 1) { const a = buf.getChannelData(0), b = buf.getChannelData(1); let e = 0; side = new Float32Array(buf.length); for (let i = 0; i < side.length; i++) { side[i] = (a[i] - b[i]) / 2; e = Math.max(e, Math.abs(side[i])); } if (e < 0.002) side = null; } // really stereo? keep it that way
        const aid = newAid(); keepAudio(aid, pcm, side);
        const beat = await findTempoAsync(pcm, buf.sampleRate, song.bpm), sure = beat && beat.sure >= 0.45, empty = !song.tracks.some(t => t.regions.length);
        let bpm = song.bpm;
        if (sure && empty && !made) { song.bpm = Math.round(beat.bpm); bpm = song.bpm; note = ' The song is now ' + song.bpm + ' BPM, the file’s tempo.'; }
        else if (sure && Math.abs(beat.bpm - song.bpm) > 0.7) { bpm = beat.bpm; note = ' Fitted from ' + Math.round(beat.bpm) + ' to the song’s ' + song.bpm + ' BPM (Mix → Speed to change it).'; }
        const r = { id: newId(), start: Math.max(0, Math.round(at)), len: buf.duration * bpm / 60, aid, sr: buf.sampleRate, bpm, ...(sure ? { play: beat.bpm } : {}), offset: 0, fin: 0, fout: 0, muted: false, gain: 1 };
        let t = onto && onto.kind === 'audio' ? onto : null;
        if (!t) { t = { id: newId(), name: f.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Audio', kind: 'audio', role: 'synth', sound: '', vol: 1, pan: 0, muted: false, solo: false, armed: false, mix: {}, regions: [] }; song.tracks.push(t); }
        t.regions.push(r); makeRoom([r]); sel = { t, r }; picked = new Set([r]); made++; onto = null;
      }
      if (!made) return;
      commit(); fitAll(); say('Added ' + (made === 1 ? '“' + sel.t.name + '”' : made + ' files') + '.' + note);
    }
    const dropView = $('view-song');
    dropView.addEventListener('dragover', ev => { if (![...(ev.dataTransfer?.types || [])].includes('Files')) return; ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; dropView.classList.add('dropping'); });
    dropView.addEventListener('dragleave', ev => { if (!dropView.contains(ev.relatedTarget)) dropView.classList.remove('dropping'); });
    dropView.addEventListener('drop', ev => {
      dropView.classList.remove('dropping'); if (!ev.dataTransfer?.files?.length) return; ev.preventDefault();
      const lane = ev.target.closest?.('.arr-lane'), t = lane ? song.tracks[+lane.dataset.ti] : null;
      importFiles([...ev.dataTransfer.files], lane ? snapTo(beatAt(ev)) : startAt, t);
    });
    // a file dropped anywhere else mustn't replace the page
    for (const ty of ['dragover', 'drop']) window.addEventListener(ty, ev => { if ([...(ev.dataTransfer?.types || [])].includes('Files') && !dropView.contains(ev.target)) ev.preventDefault(); });
    let checking = null, stkKind = store.get('recKind', 'Electric guitar'), stkRaf = 0, heardFor = 0;
    const chanName = c => (c === 'mix' ? 'inputs 1+2' : 'input ' + c);
    function inputText(t) {
      if (!t.input) return 'Any input';
      const lab = (t.input.label || 'Input').replace(/\s*\(.*\)\s*$/, '');
      return (lab.length > 26 ? lab.slice(0, 25) + '…' : lab) + ' · ' + chanName(t.input.chan);
    }
    function armed(t) { // what a track was made for: its instrument on the keys and pads, or its input
      src = t.kind === 'audio' ? 'audio' : 'pads'; store.set('songSrc', src);
      if (t.kind === 'notes' && t.sound) { try { app.selectSound(t.role === 'drums' ? 'drums' : 'synth', t.sound); } catch {} }
      if (t.kind === 'audio' && t.input) useInput(t.input).catch(() => {});
    }
    // switch to a track's input: the same device (by id, or by name if the browser gave it a new id) and socket
    async function useInput(inp) {
      if (!inp) return;
      const list = await Input.devices();
      const d = list.find(x => x.deviceId === inp.id) || list.find(x => inp.label && x.label === inp.label);
      const id = d ? d.deviceId : inp.id;
      if (!Input.connected() || (id && Input.deviceId() !== id)) await Input.connect(id || undefined);
      if (Input.channels() >= 2 && Input.channel() !== inp.chan) Input.setChannel(inp.chan);
      paintInput();
    }
    function openNewTrack() {
      if (rec) return;
      checking = null; $('stk-title').textContent = 'New track';
      $('stk-choices').hidden = false; $('stk-input').hidden = true;
      if (!trackDlg.open) trackDlg.showModal();
    }
    function stopCheck() { cancelAnimationFrame(stkRaf); stkRaf = 0; }
    trackDlg.addEventListener('close', stopCheck);
    trackDlg.querySelector('.close').addEventListener('click', () => trackDlg.close());
    trackDlg.querySelectorAll('[data-new]').forEach(b => b.addEventListener('click', () => {
      const what = b.dataset.new;
      if (what === 'loop') { trackDlg.close(); openPick(); return; }
      if (what === 'file') { trackDlg.close(); filePick.click(); return; }
      if (what === 'pads') {
        trackDlg.close();
        app.pickSound(null, app.currentSound()?.id, (role, id) => {
          const t = { id: newId(), name: 'Keys', kind: 'notes', role: role === 'drums' ? 'drums' : 'synth', sound: id, vol: 1, pan: 0, muted: false, solo: false, armed: true, mix: {}, regions: [] };
          t.name = soundName(t);
          song.tracks.forEach(x => { x.armed = false; }); song.tracks.push(t);
          armed(t); keysOpen = true;
          commit(); paint();
          say('Added “' + t.name + '”, ready to record (●). Press Enter (or ● Record) and play the keys and pads.');
        });
        return;
      }
      openInputCheck(null);
    }));
    async function openInputCheck(t) { // t: an existing audio track (check or change its input), or null for a new one
      checking = { t };
      $('stk-title').textContent = t ? 'Input for “' + t.name + '”' : 'New track: my instrument';
      $('stk-add').textContent = t ? 'Use this input' : 'Add track';
      $('stk-intro').textContent = t ? 'This track records from the input below. Change it here, and play a little to check it.' : 'Input check: pick where your instrument comes in and play a little. This track will always record from this input.';
      $('stk-choices').hidden = true; $('stk-input').hidden = false; $('stk-back').hidden = Boolean(t);
      if (!trackDlg.open) trackDlg.showModal();
      $('stk-heard').textContent = 'Opening the input…'; heardFor = 0;
      try { if (t?.input) await useInput(t.input); else if (!Input.connected()) await Input.connect(); }
      catch (e) { $('stk-heard').textContent = 'The input didn’t open: allow the microphone for this site, then pick it again.'; }
      await fillDevices(); paintCheck();
      stopCheck(); meterLoop();
    }
    async function fillDevices() {
      const sel = $('stk-device'), list = (await Input.devices()).filter(d => d.deviceId !== 'communications');
      sel.replaceChildren(...list.map((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || 'Input ' + (i + 1); return o; }));
      if (Input.connected()) sel.value = Input.deviceId();
    }
    $('stk-device').addEventListener('change', async e => {
      $('stk-heard').textContent = 'Switching…'; heardFor = 0;
      try { await Input.connect(e.target.value); } catch { $('stk-heard').textContent = 'That input didn’t open.'; }
      paintCheck(); paintInput();
    });
    trackDlg.querySelectorAll('[data-stkchan]').forEach(b => b.addEventListener('click', () => { Input.setChannel(b.dataset.stkchan); heardFor = 0; paintCheck(); paintInput(); }));
    function paintCheck() {
      const two = Input.channels() >= 2;
      $('stk-chan-row').hidden = !two;
      trackDlg.querySelectorAll('[data-stkchan]').forEach(b => b.setAttribute('aria-pressed', String(Input.channel() === b.dataset.stkchan)));
      $('stk-kinds').replaceChildren(...KINDS.map(k => { const b = el('button', 'rec-kind', k); b.type = 'button'; b.setAttribute('aria-pressed', String(k === stkKind)); b.addEventListener('click', () => { stkKind = k; paintCheck(); }); return b; }));
      $('stk-kinds').parentElement.hidden = Boolean(checking?.t);
      $('stk-add').disabled = !Input.connected();
    }
    let held = 0;
    function meterLoop() {
      stkRaf = requestAnimationFrame(meterLoop);
      if (!Input.connected()) { $('stk-level').style.width = '0%'; return; }
      const pk = Input.level(), db = pk > 0 ? 20 * Math.log10(pk) : -100;
      held = Math.max(db, held - 0.8);
      $('stk-level').style.width = Math.max(0, Math.min(100, (held + 60) / 60 * 100)) + '%';
      if (pk > 0.02) heardFor++;
      $('stk-heard').textContent = pk > 0.89 ? 'Too loud: turn the gain on your interface down a little.'
        : heardFor > 20 ? (held < -30 ? '✓ Coming in, but quiet: turn the gain on your interface up a little.' : '✓ Coming in nicely.')
        : 'Play something… (nothing heard yet: check the cable, and the socket above)';
    }
    $('stk-back').addEventListener('click', () => { stopCheck(); $('stk-choices').hidden = false; $('stk-input').hidden = true; $('stk-title').textContent = 'New track'; });
    $('stk-add').addEventListener('click', () => {
      if (!Input.connected()) return;
      const inp = { id: Input.deviceId(), label: Input.label(), chan: Input.channels() >= 2 ? Input.channel() : '1' };
      let t = checking?.t;
      if (t) { t.input = inp; say('“' + t.name + '” now records from ' + inputText(t) + '.'); }
      else {
        store.set('recKind', stkKind);
        const base = stkKind === 'Other' ? 'Audio' : stkKind, n = song.tracks.filter(x => x.name.startsWith(base)).length + 1;
        t = { id: newId(), name: base + ' ' + n, kind: 'audio', role: 'synth', sound: '', vol: 1, pan: 0, muted: false, solo: false, armed: true, mix: {}, regions: [], input: inp };
        song.tracks.forEach(x => { x.armed = false; }); song.tracks.push(t);
        src = 'audio'; store.set('songSrc', src);
        say('Added “' + t.name + '” on ' + inputText(t) + ', ready to record (●). Press Enter (or ● Record) and play.');
      }
      trackDlg.close(); commit(); paint();
    });
    function newTrack(kind) {
      let t;
      if (kind === 'audio') { const b0 = app.record?.kind() || 'Audio', n = song.tracks.filter(x => x.name.startsWith(b0)).length + 1; t = { id: newId(), name: b0 + ' ' + n, kind: 'audio', role: 'synth', sound: '', ...(Input.connected() ? { input: { id: Input.deviceId(), label: Input.label(), chan: Input.channels() >= 2 ? Input.channel() : '1' } } : {}) }; }
      else { const s = app.currentSound(); t = { id: newId(), name: s?.name || 'Keys', kind: 'notes', role: app.role === 'drums' ? 'drums' : 'synth', sound: s?.id || '' }; }
      Object.assign(t, { vol: 1, pan: 0, muted: false, solo: false, armed: false, mix: {}, regions: [] });
      song.tracks.push(t); return t;
    }

    /* ---- playing ---- */
    let playing = false, origin = 0, cursor = 0, from0 = 0, first = false, timer = 0, raf = 0, busy = false, rec = null;
    const bufs = new Map();
    function bufOf(r) {
      const p = pcms.get(r.aid), c = Engine.ctx(); if (!p || !c) return null;
      let b = bufs.get(r.aid + '@' + c.sampleRate);
      if (!b || b.length !== p.length) { const sd = pcms.get(sideId(r.aid)); b = c.createBuffer(sd ? 2 : 1, p.length, r.sr || c.sampleRate); if (sd) { b.copyToChannel(p.map((v, i) => v + (sd[i] || 0)), 0); b.copyToChannel(p.map((v, i) => v - (sd[i] || 0)), 1); } else b.copyToChannel(p, 0); bufs.set(r.aid + '@' + c.sampleRate, b); }
      return b;
    }
    // a track's volume over time: its level, with each block's fades
    // the volume line at a beat (fader position, 1 = as is)
    function autoAt(t, b, a = t.auto || [], rest = 1) {
      if (!a.length) return rest;
      if (b <= a[0].at) return a[0].v;
      for (let i = 1; i < a.length; i++) if (b <= a[i].at) { const p = a[i - 1], q = a[i]; return q.at > p.at ? p.v + (q.v - p.v) * (b - p.at) / (q.at - p.at) : q.v; }
      return a[a.length - 1].v;
    }
    function fadeAt(t, b) { // block fades: 0 at a fade's silent end, 1 elsewhere
      let m = 1;
      for (const r of t.regions) {
        if (r.muted || b < r.start || b > regionEnd(r)) continue;
        const F = Math.min(r.fin || 0, r.len / 2), O = Math.min(r.fout || 0, r.len / 2);
        if (F && b < r.start + F) m = Math.min(m, (b - r.start) / F);
        if (O && b > regionEnd(r) - O) m = Math.min(m, (regionEnd(r) - b) / O);
      }
      return Math.max(0, m);
    }
    function trackPts(t, at0) {
      const s = spb(), e = 0.004, beats = new Set([0]);
      for (const r of t.regions) {
        if (r.muted) continue;
        const F = Math.min(r.fin || 0, r.len / 2), O = Math.min(r.fout || 0, r.len / 2);
        if (F) [r.start - e, r.start, r.start + F].forEach(x => beats.add(x));
        if (O) [regionEnd(r) - O, regionEnd(r), regionEnd(r) + e].forEach(x => beats.add(x));
      }
      for (const p of t.auto || []) beats.add(p.at);
      const V = t.vol ?? 1;
      return [...beats].filter(b => b >= 0).sort((a, b) => a - b).map(b => ({ t: at0 + b * s, v: V * fad(autoAt(t, b)) * fadeAt(t, b) }));
    }
    // everything between two song times (seconds), on a clock where the song starts at at0
    // limit: a loop section's end (in seconds), nothing sounds past it; only: just these tracks
    function schedule(from, to, at0, startedAt, limit = Infinity, only = null) {
      const s = spb(); if (!audition && !audTrack) scheduleDucks(from, Math.min(to, limit), at0, only);
      for (const t of song.tracks) {
        if (only && !only.has(t)) continue;
        if (audition ? !t.regions.includes(audition) : audTrack ? t.id !== audTrack : !audibleTrack(t)) continue;
        if (rec?.loop && t === rec.t) continue; // recording takes: the earlier ones keep quiet
        for (const r of audTake && t.id === audTrack ? [audTake] : t.regions) {
          if (audition && r !== audition) continue; // hearing one block on its own
          if (r.muted && !audition) continue;
          const rs = r.start * s, re = regionEnd(r) * s; if (re <= from || rs >= to) continue;
          const g = r.gain ?? 1, off = t.kind === 'audio' ? (r.offset || 0) * fitOf(r) : r.offset || 0; // audio: where in the stretched take
          if (t.kind === 'notes') {
            const P = r.loopLen; if (!(P > 0)) continue;
            const lf = Math.max(from, rs) / s - r.start + off, lt = Math.min(to, re) / s - r.start + off;
            for (let k = Math.floor(lf / P); k * P < lt; k++) for (const e of r.events) {
              if (e.b >= P) continue;
              const lb = k * P + e.b; if (lb >= lt) continue;
              if (lb < lf - 1e-9) { // starting in the middle of a held note: what's left of it plays
                if (startedAt == null || e.r === 'drums' || rs >= from) continue;
                const left = Math.min(lb + (e.d ?? 0.5) - lf, regionEnd(r) - from / s, (limit - from) / s); if (left < 0.25) continue;
                Engine.synthAt(e.k, Math.max(0, Math.min(127, e.n + (r.semi || 0))), e.v || 105, at0 + from, left * s, g, chOf(t, r)); continue;
              }
              const beat = r.start - off + lb, at = at0 + beat * s;
              if (e.r === 'drums') Engine.drumAt(e.k, e.n, e.v || 105, at, g, chOf(t, r));
              else Engine.synthAt(e.k, Math.max(0, Math.min(127, e.n + (r.semi || 0))), e.v || 105, at, Math.max(0.05, Math.min((e.d ?? 0.5) * s, (regionEnd(r) - beat) * s, limit - beat * s)), g, chOf(t, r));
            }
          } else {
            const buf = bufOf(r); if (!buf) continue;
            const P = buf.duration, hi = Math.min(to, re);
            for (let k = Math.max(0, Math.floor((Math.max(from, rs) - rs + off) / P)); ; k++) {
              const ks = rs - off + k * P; if (ks >= hi || (k > 0 && r.takes)) break; // (one of several takes never repeats: past its end is silence)
              const seg = Math.max(ks, rs);
              const inWin = seg >= from && seg < to, mid = startedAt != null && seg < from && ks + P > from;
              if (!inWin && !mid) continue;
              const playAt = inWin ? seg : from, v = Engine.bufferAt(buf, at0 + playAt, playAt - ks, false, false, g, chOf(t, r));
              const endT = Math.min(ks + P, re, limit); if (v && endT < ks + P - 0.001) Engine.endAt(v, at0 + endT);
            }
          }
        }
      }
    }
    // the other knobs' lines (pan, reverb, delay, filter), onto a channel
    function knobLines(id, t, at0) { for (const [k, pts] of Object.entries(t.autos || {})) if (pts.length) Engine.automateKnob(id, k, pts.map(p => ({ t: at0 + p.at * spb(), v: p.v }))); }
    // Ducking: between two song times, the moments the trigger track plays make the ducked track dip
    function scheduleDucks(from, to, at0, only) {
      for (const t of song.tracks) {
        if (only && !only.has(t)) continue;
        const m = t.mix || {}; if (!(m.duck > 0) || !m.duckBy) continue; const by = song.tracks.find(x => x.id === m.duckBy); if (!by) continue;
        const s = spb(), hits = [];
        for (const r of by.regions) {
          if (r.muted) continue; const rs = r.start * s, re = regionEnd(r) * s; if (re <= from || rs >= to) continue;
          if (by.kind === 'notes') {
            const P = r.loopLen, off = r.offset || 0, lf = Math.max(from, rs) / s - r.start + off, lt = Math.min(to, re) / s - r.start + off; if (!(P > 0)) continue;
            for (let k = Math.floor(lf / P); k * P < lt; k++) for (const e of r.events) { const lb = k * P + e.b; if (e.b >= P || lb < lf - 1e-9 || lb >= lt || (by.role === 'drums' && e.n !== 0)) continue; hits.push([(r.start - off + lb) * s, by.role === 'drums' ? 0.04 : Math.max(0.05, (e.d ?? 0.5) * s)]); }
          } else { // a recording: wherever it's actually sounding, looked at 25 times a second
            const pk = peaks(r.aid); if (!pk) continue; const rate = r.sr / BK, off = (r.offset || 0) * fitOf(r), len = pk.length / rate;
            for (let k = Math.ceil(Math.max(from, rs) / 0.04 - 1e-9); k * 0.04 < Math.min(to, re); k++) { let x = k * 0.04 - rs + off; if (x >= len) { if (r.takes) break; x %= len; } const i = Math.floor(x * rate); let a = 0; for (let j = i; j < i + rate * 0.04 && j < pk.length; j++) if (pk[j] > a) a = pk[j]; if (a * (r.gain ?? 1) > 0.045) hits.push([k * 0.04, 0.07]); }
          }
        }
        if (!hits.length) continue; hits.sort((a, b) => a[0] - b[0]);
        const ids = new Set([ch(t), ...t.regions.filter(hasMix).map(r => chOf(t, r))]);
        for (const id of ids) for (const [at, hold] of hits) Engine.duck(id, at0 + at, m.duck, hold, m.duckr || 0.25);
      }
    }
    // For an export: the channels set up, and a function that lays the song out a stretch at a time (t: just that track)
    function offlinePart(at0, t) {
      const end = songBeats() * spb() + 0.01, as = f => { stemOnly = t; try { f(); } finally { stemOnly = null; } };
      as(() => setupStrips(at0)); return (a, b) => { if (a < end) as(() => schedule(a, Math.min(b, end), at0, null)); };
    }
    let usedChannels = new Set();
    function setupStrips(at0, only) {
      // channels from blocks or tracks that no longer exist are taken down (only in the live context, not an export)
      const now = new Set(); for (const t of song.tracks) { now.add(ch(t)); for (const r of t.regions) if (hasMix(r)) now.add(chOf(t, r)); }
      if (Engine.ctx() && !(Engine.ctx() instanceof (window.OfflineAudioContext || Function))) { for (const id of usedChannels) if (!now.has(id)) Engine.dropStrip(id); usedChannels = now; }
      for (const t of song.tracks) {
        if (only && !only.has(t)) continue;
        const pts = trackPts(t, at0);
        Engine.setStrip(ch(t), { ...t.mix, pan: t.pan }); Engine.automate(ch(t), pts); knobLines(ch(t), t, at0); Engine.unduck(ch(t));
        for (const r of t.regions) if (hasMix(r)) { Engine.setStrip(chOf(t, r), { ...t.mix, pan: t.pan, ...r.mix }); Engine.automate(chOf(t, r), pts); knobLines(chOf(t, r), t, at0); Engine.unduck(chOf(t, r)); }
      }
      Engine.setDelayTime(spb() * 0.75);
    }
    async function prepare() { // sampled instruments the song uses
      for (const t of song.tracks) for (const r of t.regions) for (const e of r.events || []) if (e.r === 'synth' && typeof e.k === 'string' && e.k.startsWith('pack:')) await app.packs?.load(e.k.slice(5));
    }
    const nowBeat = () => { let t = Engine.ctx().currentTime - origin; if (lapped && !rec && t < from0) t += Math.ceil((from0 - t) / lapped) * lapped; return t / spb(); }; // (a loop's next pass is lined up early: until it starts, we're still at the end of this one)
    /* ---- Editing while it plays: only the tracks that changed are swapped, a few hundredths of a second from now. The
     * rest of the song never stops. synced: what each track was playing when it was last lined up. ---- */
    let synced = null, resyncT = 0;
    const partOf = t => ({
      notes: JSON.stringify([audibleTrack(t), t.regions.map(({ fin, fout, mix, takes, edits, ...r }) => [r, hasMix({ mix }), Boolean(takes), t.kind === 'audio' && pcms.has(r.aid)])]),
      strip: JSON.stringify([t.mix, t.pan, t.vol, t.auto, t.autos, t.regions.map(r => [r.id, r.start, r.len, r.muted, r.fin, r.fout, r.mix])]),
      ids: [ch(t), ...t.regions.filter(hasMix).map(r => chOf(t, r))]
    });
    function markSynced() { synced = { bpm: song.bpm, parts: new Map(song.tracks.map(t => [t.id, partOf(t)])) }; }
    function resync(quiet) { // quiet: the change came from undo or your partner (nobody else is told to stop)
      clearTimeout(resyncT); if (!playing || rec) return;
      if (!synced || editing() || audition || audTrack || (synced.bpm !== song.bpm && !quiet)) { if (!quiet) restart(); return; }
      tick(); if (!playing) return;
      const T = Engine.ctx().currentTime + 0.04, from = T - origin;
      if (from < from0) { resyncT = setTimeout(() => resync(quiet), (from0 - from) * 1000 + 10); return; } // just starting, or a loop about to come round: right after
      const was = synced.parts, ids = new Set(), play = new Set(), strip = new Set(); synced.bpm = song.bpm;
      const next = new Map(song.tracks.map(t => [t.id, partOf(t)]));
      for (const [id, p] of was) if (!next.has(id)) p.ids.forEach(x => ids.add(x)); // deleted
      for (const t of song.tracks) {
        const a = was.get(t.id), b = next.get(t.id);
        if (a?.notes !== b.notes) { play.add(t); strip.add(t); a?.ids.forEach(x => ids.add(x)); } else if (a.strip !== b.strip) strip.add(t);
      }
      synced.parts = next; if (ids.size) Engine.cut(ids, T);
      if (strip.size || ids.size) setupStrips(origin, strip);
      const lim = cycle ? cycle.b * spb() : Infinity;
      if (play.size) schedule(from, Math.min(cursor, lim), origin, from, lim, play);
    }
    function clickAt(t, accent) {
      if (t < Engine.ctx().currentTime - 0.03) return; // its moment has passed
      const c = Engine.ctx(), o = c.createOscillator(), g = c.createGain();
      o.frequency.value = accent ? 1510 : 1030;
      g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(accent ? 0.3 : 0.22, t + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.033);
      o.connect(g).connect(Engine.clickOut()); o.onended = () => { o.disconnect(); g.disconnect(); };
      o.start(t); o.stop(t + 0.035);
    }
    async function start(withCount) {
      await Engine.unlock();
      if (app.looper?.state() !== 'stopped') app.looper.togglePlay(); // one thing plays at a time
      await prepare();
      const c = Engine.ctx(), s = spb();
      from0 = (cycle && !rec && (startAt < cycle.a || startAt >= cycle.b) ? cycle.a : startAt) * s; // a loop section starts at its start
      const per = Math.round(bpb() / unit()), lead = withCount ? bpb() * s * (bpb() < 2.6 ? 2 : 1) : 0; // counted in for a bar (two, when bars are very short)
      origin = c.currentTime + 0.12 + lead - from0; cursor = from0; first = true; playing = true; lapped = 0;
      setupStrips(origin); markSynced();
      capStart();
      if (!remoteSong && !editing()) { // in a room: your partner's song plays with yours, on the same beat (and counts in with your take)
        app.partner?.songGo?.({ zero: Date.now() + (origin - c.currentTime) * 1000, from: from0 / s, cycle: cycle && (!rec || rec.loop) ? { a: cycle.a, b: cycle.b } : null, bpm: song.bpm });
        if (rec) app.partner?.songRec?.(Date.now() + (origin + rec.from * s - c.currentTime) * 1000, rec.t.name);
      }
      if (withCount) for (let k = 0; k * unit() * s < lead - 1e-6; k++) clickAt(c.currentTime + 0.12 + k * unit() * s, k % per === 0);
      timer = setInterval(tick, 25); tick();
      if (!raf) raf = requestAnimationFrame(draw);
      paint(); render(); if (rec) showRecBox();
    }
    let lapped = 0; // once a loop section has come round: its length (seconds). The next pass is lined up a moment early.
    // How far ahead the next notes are lined up. Further than a busy moment on screen can last, so it never reaches the
    // sound; further still while the tab is hidden (browsers slow its timers down).
    const ahead = () => (rec ? (rec.loop ? 0.12 : 0.3) : document.hidden ? 1.6 : cycle ? 0.3 : 0.4);
    document.addEventListener('visibilitychange', () => { if (playing) tick(); });
    function tick() {
      const c = Engine.ctx(); if (!c || c.state !== 'running') return;
      let to = c.currentTime + ahead() - origin; if (to <= cursor) return;
      const s0 = spb(), lc = rec ? rec.loop : cycle, cyc = lc ? { a: lc.a * s0, b: lc.b * s0 } : null;
      const clicks = (f, e) => { if (rec && clickOn) { const u = unit() * s0, per = Math.round(bpb() / unit()); for (let k = Math.ceil(f / u - 1e-9); k * u < e - 1e-6; k++) clickAt(origin + k * u, k % per === 0); } };
      if (cyc && cursor >= cyc.b - 1e-6 && cyc.b > cyc.a) { // past the loop's end (punched out after it, joined late): back into the loop
        const lap = cyc.b - cyc.a, k = Math.floor((cursor - cyc.a) / lap);
        origin += k * lap; cursor -= k * lap; from0 = cursor; first = true; setupStrips(origin); to = c.currentTime + ahead() - origin;
      }
      // a loop section: play up to its end, cut what's still sounding there, and carry straight on from its start
      for (let guard = 0; cyc && to > cyc.b && cursor < cyc.b && guard < 8; guard++) {
        schedule(cursor, cyc.b, origin, first ? from0 : null, cyc.b); first = false; clicks(cursor, cyc.b); lapped = cyc.b - cyc.a;
        origin += cyc.b - cyc.a; cursor = cyc.a; from0 = cyc.a; first = true; setupStrips(origin);
        to = c.currentTime + ahead() - origin;
      }
      schedule(cursor, to, origin, first ? from0 : null, cyc ? cyc.b : Infinity); first = false;
      clicks(cursor, to);
      cursor = to;
      if (!rec && !cyc && c.currentTime - origin > songBeats() * spb() + 0.18) stop();
    }
    // the note you're playing on your instrument right now (the tuner's pitch finder, about 8 times a second)
    const hzBuf = new Float32Array(4096), hzHalf = new Float32Array(2048); let hzAt = 0, hzName = '';
    function liveNote() {
      const now = performance.now(); if (now - hzAt < 120) return hzName; hzAt = now;
      if (!Input.wave(hzBuf)) return (hzName = '');
      for (let i = 0; i < 2048; i++) hzHalf[i] = (hzBuf[2 * i] + hzBuf[2 * i + 1]) / 2;
      const hz = hzOf(hzHalf, Engine.ctx().sampleRate / 2);
      return (hzName = hz ? noteName(Math.round(69 + 12 * Math.log2(hz / 440))) : '');
    }
    const setText = (n, s) => { if (n.textContent !== s) n.textContent = s; };
    function draw() {
      if (!playing) { raf = 0; placeHeads(null); paintRemoteRec(); if (app.looper?.state() === 'stopped') { $('count-in').hidden = true; $('count-in').textContent = ''; } return; }
      let t = Engine.ctx().currentTime - origin; if (lapped && t < from0) t += Math.ceil((from0 - t) / lapped) * lapped; // the last moment of the pass before
      const b = t / spb();
      const ci = $('count-in');
      if (t < from0) {
        const n = String(Math.ceil((from0 - t) / (spb() * unit()) - 1e-6 - (from0 - t > bpb() * spb() * (bpb() < 2.6 ? 2 : 1) ? 1 : 0)));
        timeEl.textContent = n; pos.textContent = rec ? 'Get ready…' : ''; placeHeads(startAt);
        if (rec && ci.textContent !== n) { ci.hidden = false; ci.dataset.rec = '1'; ci.textContent = n; ci.classList.remove('beat'); void ci.offsetWidth; ci.classList.add('beat'); }
      } else {
        if (ci.textContent && app.looper?.state() === 'stopped') { ci.hidden = true; ci.textContent = ''; }
        const ln = (rec?.src === 'audio' || cap) ? liveNote() : '';
        setText(timeEl, barBeat(b)); setText(pos, (rec ? (rec.loop ? '● Take ' + (lapNo(rec) + rec.no0) + ' · ' : '● Recording · ') : '') + posText(b) + (ln ? ' · ♪ ' + ln : ''));
        placeHeads(b);
        const x = HEAD() + b * ppb; if ((follow || rec) && x > scroller.scrollLeft + scroller.clientWidth - 60) scroller.scrollLeft = x - HEAD() - 80; // Follow on (and always while recording): the view pages along
        if (rec && b > gridBeats - 16) { render(); showRecBox(); } // a take running past the end: the timeline grows ahead of it, so the view can keep following
        if (rec?.loop && rec.shown !== lapNo(rec)) { rec.shown = lapNo(rec); if (rec.wave) rec.wave.tiles = []; $('arr-recbox')?.replaceChildren(); } // a new pass: a fresh box
        if (rec) { const box = $('arr-recbox'); if (box) box.style.width = Math.max(2, (b - rec.from) * ppb) + 'px'; paintLive(b); }
        paintRemoteRec();
        capHint();
      }
      raf = requestAnimationFrame(draw);
    }
    async function play() { if (busy || playing) return; busy = true; try { await start(false); } finally { busy = false; } }
    function stop(quiet) {
      if (!playing) return;
      if (!remoteSong && !quiet && !editing()) app.partner?.songStop?.();
      if (editing() && !quiet) setAudition(null);
      const wasRec = Boolean(rec);
      if (rec) { finishRec(); applyHeld(); }
      capEnd(quiet);
      playing = false; clearInterval(timer); timer = 0; Engine.panic('loop');
      paint(); render();
      if (wasRec) revealBeat(startAt); // after a take: back to its start (where the play line is), not left looking at the empty end
    }
    // after an edit while playing: carry on from about where you were, without moving your start marker
    /* ---- Song together (Partner Jam): play and stop are shared, your partner's take counts in on your screen too, and
     * every take (yours and theirs) ends up as its own block on both devices. ---- */
    let remoteSong = false, remoteRec = null; // remoteRec: your partner's take, { at (ms, our clock), name }
    async function joinSong(d) {
      if (rec || busy) return;
      remoteSong = true;
      try {
        if (playing) stop(true);
        await Engine.unlock(); if (app.looper?.state() !== 'stopped') app.looper.togglePlay();
        await prepare();
        const c = Engine.ctx(); if (!c || c.state !== 'running') return;
        if (d.bpm && Math.abs(d.bpm - song.bpm) > 0.01) song.bpm = d.bpm;
        cycle = d.cycle && d.cycle.b - d.cycle.a > 0 ? { a: d.cycle.a, b: d.cycle.b } : null;
        const s = spb(); startAt = d.from;
        origin = c.currentTime + (d.zero - Date.now()) / 1000; // their song's 0, on our clock
        from0 = Math.max(d.from * s, c.currentTime + 0.05 - origin); cursor = from0; first = true; playing = true; // joined late: from where they are now
        setupStrips(origin); markSynced();
        timer = setInterval(tick, 25); tick();
        if (!raf) raf = requestAnimationFrame(draw);
        paint(); render();
      } finally { remoteSong = false; }
    }
    function remoteStop() { remoteRec = null; if (!playing || rec) return; remoteSong = true; try { pause(); } finally { remoteSong = false; } }
    function remoteRecAt(at, name) { remoteRec = at == null ? null : { at, name }; if (!remoteRec) $('partner-rec').hidden = true; }
    function paintRemoteRec() { // in draw(): their count-in, then "your partner is recording"
      const box = $('partner-rec'), ci = $('count-in');
      if (!remoteRec || !playing) { if (!box.hidden && !app.looper?.partnerBusy?.()) box.hidden = true; return; }
      const left = (remoteRec.at - Date.now()) / 1000 / spb();
      box.hidden = false;
      if (left > 0 && left <= 4.05) {
        const n = String(Math.max(1, Math.ceil(left)));
        box.textContent = (app.partner?.players?.() > 2 ? 'Another player' : 'Your partner') + ' records in ' + n + '…';
        if (!rec && ci.textContent !== n) { ci.hidden = false; ci.dataset.rec = '1'; ci.dataset.partner = '1'; ci.textContent = n; ci.classList.remove('beat'); void ci.offsetWidth; ci.classList.add('beat'); }
      } else {
        box.textContent = '● ' + (app.partner?.players?.() > 2 ? 'Another player' : 'Your partner') + ' is recording' + (remoteRec.name ? ' “' + remoteRec.name + '”' : '');
        if (!rec && ci.dataset.partner === '1' && ci.textContent) { ci.hidden = true; ci.textContent = ''; ci.dataset.partner = '0'; }
      }
    }
    async function restart() { const b = nowBeat(), keep = startAt; if (!editing()) app.partner?.songStop?.(); stop(true); startAt = Math.max(0, b); await play(); startAt = keep; placeHeads(playing ? nowBeat() : null); }
    // Stop (Space) is a pause: the play line stays where it stopped, so you can edit there and play on from it
    function pause() {
      if (!playing || rec || editing()) { stop(); return; }
      const b = nowBeat(); stop();
      if (b >= 0 && b < songBeats() + 0.5) { startAt = Math.max(0, b); render(); }
    }
    playBtn.addEventListener('click', () => (rec ? punchOut() : playing ? pause() : play())); // recording: keep the take and play on
    // Follow: off, the view stays where you put it while the song plays; on, it pages along with the play line
    let follow = store.get('songFollow', false) === true;
    const paintFollow = () => { $('arr-follow').setAttribute('aria-pressed', String(follow)); $('arr-follow').textContent = follow ? 'Following' : 'Follow'; };
    $('arr-follow').addEventListener('click', () => { follow = !follow; store.set('songFollow', follow); paintFollow(); });
    paintFollow();
    $('song-home').addEventListener('click', () => { const was = playing && !rec; if (was) stop(); startAt = 0; render(); scroller.scrollLeft = 0; if (was) play(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
    function paint() {
      const on = playing && !rec;
      playBtn.textContent = on ? '■' : '▶'; playBtn.setAttribute('aria-label', on ? 'Stop' : 'Play the song'); playBtn.setAttribute('aria-pressed', String(on));
      recBtn.textContent = rec ? '■ Finish take' : '● Record'; recBtn.setAttribute('aria-pressed', String(Boolean(rec)));
      panel.querySelectorAll('[data-src]').forEach(b => { b.setAttribute('aria-pressed', String(b.dataset.src === src)); b.disabled = Boolean(rec); });
      document.body.dataset.songKeys = String(src === 'pads' && keysOpen);
      $('song-keys').hidden = src !== 'pads'; $('song-keys').textContent = keysOpen ? 'Hide keys' : 'Show keys';
      $('song-click').setAttribute('aria-pressed', String(clickOn)); $('song-click').textContent = clickOn ? 'Click on' : 'Click off';
      paintInput();
    }

    /* ---- recording onto a track ---- */
    function paintInput() {
      const on = Input.connected(), row = $('song-input');
      row.hidden = src !== 'audio'; row.dataset.on = String(on);
      $('song-input-text').textContent = on ? (Input.label() || 'Your input') + (Input.channels() >= 2 ? ' · input ' + (Input.channel() === 'mix' ? '1+2' : Input.channel()) : '') : 'Not connected';
      $('song-input-btn').textContent = on ? 'Change' : 'Connect';
    }
    $('song-input-btn').addEventListener('click', () => {
      if (Input.connected()) { app.View.show('record'); return; }
      $('input-connect').click();
      let n = 0; const tm = setInterval(() => { paintInput(); if (Input.connected() || ++n > 40) clearInterval(tm); }, 250);
    });
    panel.querySelectorAll('[data-src]').forEach(b => b.addEventListener('click', () => { src = b.dataset.src; store.set('songSrc', src); paint(); }));
    $('song-keys').addEventListener('click', () => { keysOpen = !keysOpen; paint(); });
    $('song-click').addEventListener('click', () => { clickOn = !clickOn; store.set('songClick', clickOn); paint(); });
    $('hero-rec').addEventListener('click', () => record());
    /* Enter (● Record) always records: stopped, it counts you in; while the song plays, it starts recording right there
     * (no stop, no count-in); while recording, it finishes the take and the song plays on. Space while recording does the
     * same: the take is kept and the song keeps playing, so you hear it straight away. Space again stops. */
    const counting = () => playing && Engine.ctx() && Engine.ctx().currentTime - origin < from0;
    function punchOut() {
      if (!rec) return;
      if (counting()) { stop(); return; } // still in the count-in: nothing to keep, just stop
      finishRec(); render(); paint(); applyHeld();
    }
    async function punchIn() {
      if (rec || !playing || busy) return;
      const armedAudio = song.tracks.find(x => x.armed && x.kind === 'audio');
      if (src === 'audio' && armedAudio?.input && (Input.deviceId() !== armedAudio.input.id || (Input.channels() >= 2 && Input.channel() !== armedAudio.input.chan))) { try { await useInput(armedAudio.input); } catch {} }
      if (src === 'audio' && !Input.connected()) { say('Connect your instrument first (the Connect button beside My instrument), or pick 🎹 Keys & pads.', true); return; }
      if (src === 'pads' && !keysOpen) { keysOpen = true; autoKeys = true; }
      capEnd(true); // the safety net steps aside: this is a real take now
      const kind = src === 'audio' ? 'audio' : 'notes';
      let t = song.tracks.find(x => x.armed && x.kind === kind);
      const fresh = !t;
      if (!t) { t = newTrack(kind); song.tracks.forEach(x => { x.armed = false; }); t.armed = true; }
      // inside a looped section: it keeps looping, and every pass is a take of its own (this one starts partway in)
      const lp = cycle && nowBeat() < cycle.b ? { a: cycle.a, b: cycle.b } : null;
      rec = { src, t, fresh, from: lp ? lp.a : Math.max(0, nowBeat()), ...(lp ? { loop: lp, lap0: origin + lp.a * spb(), punchAt: Engine.ctx().currentTime, no0: nextTakeNo(t, lp.a, lp.b) } : {}), events: [], laps: [], held: new Map(), lat: Input.latency() + (+store.get('inputNudge', 0) || 0) / 1000 };
      if (src === 'audio') { Input.capture(true); liveWave(rec); }
      say(lp ? '● Recording takes: each time the loop comes round is a new one · Enter or Space when you’ve got it' : '● Recording from ' + barBeatFine(rec.from) + ' · Enter or Space finishes the take; the song keeps playing');
      app.partner?.songRec?.(Date.now(), t.name);
      render(); paint(); showRecBox();
    }
    async function record() {
      if (busy) return; // still getting ready (sounds loading): a second press mustn't finish a take that hasn't started
      if (rec) { punchOut(); return; }
      if (playing) { punchIn(); return; }
      if (busy) return;
      busy = true; say('');
      try {
        const armedAudio = song.tracks.find(x => x.armed && x.kind === 'audio');
        if (src === 'audio' && armedAudio?.input) { try { await useInput(armedAudio.input); } catch {} }
        if (src === 'audio' && !Input.connected()) {
          say('Connecting your instrument…');
          $('input-connect').click();
          for (let i = 0; i < 48 && !Input.connected(); i++) await new Promise(r => setTimeout(r, 250));
          paintInput();
          if (!Input.connected()) { say('Your instrument didn’t connect. Allow the microphone, or check Input setup (Make → More). Or pick 🎹 Keys & pads.', true); return; }
          say('');
        }
        if (src === 'pads' && !keysOpen) { keysOpen = true; autoKeys = true; } // something to play on, right there (closed again after)
        const kind = src === 'audio' ? 'audio' : 'notes';
        let t = song.tracks.find(x => x.armed && x.kind === kind);
        const fresh = !t;
        if (!t) { t = newTrack(kind); song.tracks.forEach(x => { x.armed = false; }); t.armed = true; }
        const lp = cycle ? { a: cycle.a, b: cycle.b } : null; if (lp) startAt = lp.a; // a looped section: record it over and over, a take each time
        rec = { src, t, fresh, from: startAt, ...(lp ? { loop: lp, no0: nextTakeNo(t, lp.a, lp.b) } : {}), events: [], laps: [], held: new Map(), lat: Input.latency() + (+store.get('inputNudge', 0) || 0) / 1000 };
        if (src === 'audio') { Input.capture(true); liveWave(rec); }
        await start(true);
        if (lp && rec) { rec.lap0 = origin + lp.a * spb(); say('● Recording takes: each time the loop comes round is a new one · Enter or Space when you’ve got it'); }
      } catch (e) { rec = null; Input.capture(false); say(e.message || 'Recording didn’t start.', true); }
      finally { busy = false; }
    }
    /* ---- the safety net: your instrument is connected and the song plays, but you're not recording (Space plays; Enter
     * records). It listens anyway, and when you stop, if you played, it offers to keep it as a take. ---- */
    let cap = null, kept = null, capHeard = 0, capTold = false;
    function capStart() {
      kept = null; paintKeep();
      if (!Input.connected() || rec?.src === 'audio' || cycle) return; // a real take, or a looping section: nothing to catch
      cap = { pads: Boolean(rec), from: from0 / spb(), origin, lat: Input.latency() + (+store.get('inputNudge', 0) || 0) / 1000 };
      capHeard = 0; capTold = false;
      Input.capture(true, 600); // up to the last 10 minutes
    }
    function capEnd(quiet) {
      if (!cap) return; const k = cap; cap = null;
      const c = Engine.ctx(), endT = c.currentTime - k.origin, fromT = k.from * spb();
      const pcm = !quiet && endT - fromT > 1 ? Input.take(k.origin + fromT + k.lat, k.origin + endT + k.lat) : null;
      Input.capture(false);
      if (!pcm) return;
      let peak = 0; for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
      if (peak < 0.03) return; // you didn't play (just the room, or hum)
      // it may be only the end of a long play-through: where it really starts
      const kept0 = Math.max(0, (endT - pcm.length / c.sampleRate) / spb());
      levelTake(pcm, c.sampleRate); // by how loud it sounds, so it sits with the keys and drums
      kept = { pcm, from: Math.max(k.from, kept0), sr: c.sampleRate, secs: pcm.length / c.sampleRate, pads: k.pads };
      paintKeep();
    }
    function paintKeep() {
      const box = $('song-keep'); box.hidden = !kept;
      if (kept) $('song-keep-text').textContent = kept.pads
        ? 'You played your instrument (' + clock(kept.secs) + '), but Record with was set to 🎹 Keys & pads, so it wasn’t recorded. Keep what you played?'
        : 'You played your instrument (' + clock(kept.secs) + ') while the song only played (Space plays, Enter records). Keep what you played?';
    }
    $('song-keep-btn').addEventListener('click', () => {
      if (!kept) return; const k = kept; kept = null; paintKeep();
      const t = newTrack('audio'), aid = newAid(); pcms.set(aid, k.pcm); AudioStore.put(aid, k.pcm);
      const r = { id: newId(), start: k.from, len: k.pcm.length / k.sr / spb(), aid, sr: k.sr, bpm: song.bpm, offset: 0, fin: 0, fout: 0, muted: false, gain: 1 };
      t.regions.push(r); sel = { t, r }; startAt = k.from;
      say('Kept as a take on “' + t.name + '” · ' + clock(k.secs) + '. Save the song to keep it.');
      commit(); revealBeat(k.from);
    });
    $('song-keep-x').addEventListener('click', () => { kept = null; paintKeep(); });
    // while it plays: if you're playing your instrument, say once that this isn't recording (and that it's being caught)
    function capHint() {
      if (!cap || capTold) return;
      if (Input.level() > 0.05) capHeard++; else capHeard = Math.max(0, capHeard - 1);
      if (capHeard > 45) { capTold = true; say(cap.pads ? 'Recording Keys & pads only, not your instrument. Keep going: when you stop, you can keep what you played on it.' : 'Not recording: Space only plays. Keep going: when you stop, you can keep what you played. (Enter records.)'); }
    }
    function showRecBox() {
      const lane = grid.querySelector('.arr-lane[data-ti="' + song.tracks.indexOf(rec.t) + '"]'); if (!lane) return;
      const b = el('div', 'arr-recbox'); b.id = 'arr-recbox'; b.style.left = rec.from * ppb + 'px'; lane.append(b);
      if (rec.wave) rec.wave.tiles = []; // a fresh box (after a redraw or zoom): its waveform is drawn again
    }
    /* While an audio take records, its waveform draws itself behind the play line, as the sound comes in. It's drawn in
     * strips 512 px wide, so each frame only the newest strip is redrawn, however long the take gets. */
    const TILE = 512;
    function liveWave(r) {
      const c = Engine.ctx(), sr = c.sampleRate;
      r.wave = { pk: [], rate: sr / BK, top: 0.05, tiles: [] };
      const off = Input.onLive(({ t, d }) => {
        if (rec !== r) { off(); return; }
        const W = r.wave, s0 = r.from * spb(); // where the take starts, in song seconds
        for (let j = 0; j < d.length; j += BK) {
          let a = 0; for (let k = j, z = Math.min(d.length, j + BK); k < z; k++) { const v = d[k] < 0 ? -d[k] : d[k]; if (v > a) a = v; }
          let sec = t + j / sr - r.lat - (r.loop ? r.lap0 : origin + s0); if (!(sec >= 0)) continue;
          if (r.loop) { const Ls = (r.loop.b - r.loop.a) * spb(), n = Math.floor(sec / Ls); if (n !== W.lap) { W.lap = n; W.pk = []; W.tiles = []; $('arr-recbox')?.replaceChildren(); } sec -= n * Ls; } // the moment this sound belongs to, in the take
          const i = Math.floor(sec * W.rate); if (i > W.pk.length + W.rate * 5) continue;
          while (W.pk.length <= i) W.pk.push(0);
          if (a > W.pk[i]) W.pk[i] = a; if (a > W.top) W.top = a; // the outline grows louder-proof: drawn at the take's own level, like the finished take
        }
      });
      r.waveOff = off;
    }
    function paintLive(b) {
      const r = rec, box = $('arr-recbox'); if (!r || !r.wave || !box) return;
      const W = r.wave, wPx = Math.max(0, (b - r.from) * ppb), h = box.clientHeight; if (!h) return;
      const n = Math.ceil(wPx / TILE), sp = spb(), dpr = devicePixelRatio || 1, gain = 0.89 / W.top;
      for (let i = 0; i < n; i++) {
        let cv = W.tiles[i];
        const fresh = !cv;
        if (!cv) { cv = W.tiles[i] = el('canvas', 'arr-rec-wave'); cv.style.left = i * TILE + 'px'; cv.style.width = TILE + 'px'; cv.width = TILE * dpr; cv.height = Math.round(h * dpr); box.append(cv); }
        if (!fresh && i < n - 1 && W.tiles[i].dataset.done === String(W.top)) continue; // finished strips stay as they are
        const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, TILE, h); g.fillStyle = COLORS.audio;
        const x0 = i * TILE, wDraw = Math.min(TILE, wPx - x0);
        drawWave(g, wDraw, h, 4, W.pk, W.rate, x => (x0 + x) / ppb * sp, gain);
        if (i < n - 1) cv.dataset.done = String(W.top);
      }
    }
    recBtn.addEventListener('click', record);
    let autoKeys = false;
    let heldShared = null; // the room's latest song, held while you record
    function applyHeld() { if (!heldShared || rec || mixDlg.open || tnDlg.open || $('notes-dialog').open || $('takes-dialog').open) return; const x = heldShared; heldShared = null; setTimeout(() => app.song?.applyShared(x), 0); }
    function finishRec() {
      const r = rec; rec = null; r.waveOff?.();
      app.partner?.songRec?.(null); // your partner's screen: you're not recording any more
      if (autoKeys) { autoKeys = false; keysOpen = false; }
      const c = Engine.ctx(), s = spb(), endT = c.currentTime - origin, fromT = r.from * s;
      const drop = () => { if (r.fresh && !r.t.regions.length) song.tracks = song.tracks.filter(x => x !== r.t); persist(); };
      if (r.loop) { finishTakes(r, drop); return; }
      if (endT <= fromT + 0.2) { if (r.src === 'audio') Input.capture(false); drop(); say('Nothing recorded: the take was too short.'); return; }
      let region;
      if (r.src === 'audio') {
        const pcm = Input.take(origin + fromT + r.lat, origin + endT + r.lat);
        Input.capture(false);
        if (!pcm) { drop(); say('No audio came in. Check Input setup (Make → More) and try again.', true); return; }
        levelTake(pcm, c.sampleRate); // by how loud it sounds (not its sharpest peak), so it sits with the keys and drums
        const aid = newAid(); pcms.set(aid, pcm); AudioStore.put(aid, pcm);
        region = { id: newId(), start: r.from, len: pcm.length / c.sampleRate / s, aid, sr: c.sampleRate, bpm: song.bpm, offset: 0, fin: 0, fout: 0, muted: false, gain: 1 };
      } else {
        for (const [, h] of r.held) h.e.d = +Math.max(0.05, (c.currentTime - h.at) / s).toFixed(4);
        if (!r.events.length) { drop(); say('No keys or pads were played' + (Input.connected() ? '. To record your instrument, pick 🎸 My instrument.' : ': nothing recorded.')); return; }
        const len = Math.max(1, Math.ceil((endT - fromT) / s));
        region = { id: newId(), start: r.from, len, loopLen: len, offset: 0, events: r.events, fin: 0, fout: 0, muted: false, gain: 1 };
        if (!r.t.sound) r.t.sound = r.events[0].k;
      }
      const no = putTakes(r.t, region, [r.src === 'audio' ? { aid: region.aid, sr: region.sr, bpm: region.bpm } : { events: region.events, loopLen: region.loopLen }]);
      if (no > 1) { say('Take ' + no + ' on “' + r.t.name + '”. The earlier ' + (no > 2 ? 'takes are' : 'take is') + ' kept: click “Take ' + no + '” on the block to choose the best parts.'); return; }
      say('Recorded onto “' + r.t.name + '” · ' + clock(endT - fromT) + '. Save the song to keep it.');
    }
    /* ---- Takes: several tries at the same stretch, kept together on the block ----
     * r.takes = all of them, r.tk = the one this block plays, r.set = which session they're from. A comp (the best parts
     * of each) is simply the stretch split into blocks that each play a different take, so moving, trimming, mixing,
     * tuning, undo, saving and rooms work on it like on anything else. ---- */
    const offBeats = (t, r) => (t.kind === 'audio' ? (r.offset || 0) / tk(r) : r.offset || 0), baseOf = (t, r) => r.start - offBeats(t, r);
    const lapNo = r => (r.lap0 ? Math.max(0, Math.floor((Engine.ctx().currentTime - r.lap0) / ((r.loop.b - r.loop.a) * spb()))) : 0);
    // blocks on this track recorded from the same spot (so their takes line up), under the stretch a to b
    const sameSpot = (t, a, b) => t.regions.filter(r => r.start < b - 1e-6 && regionEnd(r) > a + 1e-6 && Math.abs(baseOf(t, r) - a) < 0.02
      && (r.takes || (t.kind === 'audio' ? offBeats(t, r) + r.len <= takeBeats(r) + 0.05 : offBeats(t, r) + r.len <= r.loopLen + 1e-6))).sort((x, y) => x.start - y.start);
    const nextTakeNo = (t, a, b) => 1 + Math.max(0, ...sameSpot(t, a, b).flatMap(r => (r.takes || [{ no: 1 }]).map(k => k.no)));
    // put away what the block's take was like (its note edits, its own tempo) / bring another take into the block
    function leaveTake(t, r) {
      const k = r.takes?.find(x => x.id === r.tk); if (!k) return;
      if (t.kind === 'audio') { k.bpm = r.bpm; if (r.play > 0) k.play = r.play; else delete k.play; if (r.edits?.length) k.ed = r.edits.map(e => ({ ...e })); else delete k.ed; }
      else { k.events = r.events.map(e => ({ ...e })); k.loopLen = r.loopLen; if (r.q > 0) k.q = r.q; else delete k.q; }
    }
    function enterTake(t, r, id) { // (recordings: reprocess(r) afterwards, so the block's tuning and tempo apply to this take too)
      const k = r.takes.find(x => x.id === id); if (!k) return; const off = offBeats(t, r); r.tk = id;
      if (t.kind === 'audio') { r.src = r.aid = k.aid; r.sr = k.sr; r.bpm = k.bpm; delete r.fit; if (k.play > 0) r.play = k.play; else delete r.play; if (k.ed?.length) r.edits = k.ed.map(e => ({ ...e })); else delete r.edits; r.offset = off * tk(r); }
      else { r.events = k.events.map(e => ({ ...e })); r.loopLen = Math.max(k.loopLen, off + r.len); if (k.q > 0) r.q = k.q; else delete r.q; }
    }
    // New takes onto a track: with what was recorded from the same spot before (kept, with its mix and tuning), or on their
    // own. The last one plays. Returns its number (1: a first recording, nothing to choose between).
    function putTakes(t, region, news) {
      const a = region.start, b = a + region.len, old = sameSpot(t, a, b), takes = [];
      for (const r of old) {
        if (r.takes) { leaveTake(t, r); for (const k of r.takes) { const i = takes.findIndex(x => x.id === k.id); if (i < 0) takes.push(JSON.parse(JSON.stringify(k))); else if (k.id === r.tk) takes[i] = JSON.parse(JSON.stringify(k)); } }
        else if (!takes.some(k => k.aid && k.aid === srcOf(r))) takes.push({ id: newId(), no: 1 + takes.length, ...(t.kind === 'audio' ? { aid: srcOf(r), sr: r.sr, bpm: r.bpm, ...(r.play > 0 ? { play: r.play } : {}), ...(r.edits?.length ? { ed: r.edits } : {}) } : { events: r.events, loopLen: r.loopLen }) });
      }
      let no = Math.max(0, ...takes.map(k => k.no)); for (const k of news) takes.push({ id: newId(), no: ++no, ...k });
      const last = takes[takes.length - 1]; let redo = false;
      if (takes.length > 1) {
        const o = old[0]; region.takes = takes; region.set = o?.set || newId(); region.tk = last.id;
        if (o) { for (const k of ['gain', 'mix', 'semi', 'tune', 'fix', 'amp', 'muted']) if (o[k] !== undefined) region[k] = typeof o[k] === 'object' ? JSON.parse(JSON.stringify(o[k])) : o[k]; region.muted = false; redo = t.kind === 'audio' && Boolean(region.semi || region.tune?.on || region.fix?.on || region.amp?.on); }
      }
      clearSpan([t], a, b); // the new take goes in place of what was under it on this track
      t.regions.push(region); sel = { t, r: region };
      hist.push(base); fut = []; base = snapshot(); dirty = true; persist();
      if (redo) reprocess(region).then(() => { peakCache.delete(region.aid); base = snapshot(); persist(); render(); if (playing && !rec) resync(); }); // same tuning and amp as the takes before
      return no;
    }
    // The loop went round while you recorded: cut the recording into its passes, a take each
    function finishTakes(r, drop) {
      const c = Engine.ctx(), s = spb(), L = r.loop.b - r.loop.a, Ls = L * s, end = c.currentTime, lap0 = r.lap0 ?? end, t0 = Math.max(lap0, r.punchAt || 0), n = Math.ceil((end - lap0) / Ls - 1e-6);
      const audio = r.src === 'audio', news = [];
      if (end <= t0 + 0.2) { if (audio) Input.capture(false); drop(); say('Nothing recorded: the take was too short.'); return; }
      // a pass you only played a little of (you stopped just after it came round) isn't a take, unless it's all there is
      const had = i => Math.min(end, lap0 + (i + 1) * Ls) - Math.max(t0, lap0 + i * Ls), whole = i => had(i) >= Ls * 0.35, some = Array.from({ length: n }, (_, i) => i).some(whole);
      if (audio) {
        const pcm = Input.take(t0 + r.lat, end + r.lat), sr = c.sampleRate; Input.capture(false);
        if (!pcm) { drop(); say('No audio came in. Check Input setup (Make → More) and try again.', true); return; }
        levelTake(pcm, sr); // all of them by the same amount, so they compare fairly
        const N = Math.round(Ls * sr), F = Math.min(N >> 1, Math.round(sr * 0.004));
        for (let i = 0; i < n; i++) {
          if (some && !whole(i)) continue;
          const out = new Float32Array(N), from = Math.round((lap0 + i * Ls - t0) * sr); let pk = 0;
          for (let j = 0; j < N; j++) { const v = pcm[from + j]; if (v) { out[j] = v; if (Math.abs(v) > pk) pk = Math.abs(v); } }
          if (pk < 0.01) continue; // you sat this one out
          for (let k = 0; k < F; k++) { out[k] *= k / F; out[N - 1 - k] *= k / F; }
          const aid = newAid(); pcms.set(aid, out); AudioStore.put(aid, out); news.push({ aid, sr, bpm: song.bpm });
        }
      } else {
        for (const [, h] of r.held) h.e.d = +Math.max(0.05, (end - h.at) / s).toFixed(4);
        for (let i = 0; i < n; i++) {
          const ev = r.events.filter((e, j) => r.laps[j] === i); if (!ev.length || (some && !whole(i))) continue;
          for (const e of ev) { e.b = Math.min(e.b, L - 0.01); if (e.d) e.d = Math.min(e.d, L - e.b); }
          news.push({ events: ev, loopLen: L });
        }
        if (news.length && !r.t.sound) r.t.sound = news[0].events[0].k;
      }
      if (!news.length) { drop(); say(audio ? 'Those passes were silent, so nothing was kept.' : 'No keys or pads were played: nothing recorded.'); return; }
      const k = news[news.length - 1];
      const region = { id: newId(), start: r.loop.a, len: L, offset: 0, fin: 0, fout: 0, muted: false, gain: 1, ...(audio ? { aid: k.aid, sr: k.sr, bpm: k.bpm } : { events: k.events.map(e => ({ ...e })), loopLen: L }) };
      const no = putTakes(r.t, region, news);
      say(no > 1 ? news.length + (news.length === 1 ? ' new take' : ' takes') + ' on “' + r.t.name + '”. Click “Take ' + no + '” on the block to choose the best parts.' : 'Recorded onto “' + r.t.name + '”. Save the song to keep it.');
    }
    function noteOn(pad, ev) {
      if (!rec || rec.src !== 'pads' || !playing) return;
      let t = Engine.ctx().currentTime - origin, lap = 0; const fromT = rec.from * spb();
      if (rec.loop) { const Ls = (rec.loop.b - rec.loop.a) * spb(), x = Engine.ctx().currentTime - rec.lap0; lap = Math.max(0, Math.floor((x + 0.05) / Ls)); t = fromT + x - lap * Ls; }
      if (t < fromT - 0.05) return;
      const e = { b: +Math.max(0, (t - fromT) / spb()).toFixed(4), r: ev.r, k: ev.k, n: ev.n, ...(ev.v > 0 && ev.v !== 105 ? { v: ev.v } : {}) };
      rec.events.push(e); if (rec.loop) rec.laps.push(lap);
      if (ev.r === 'synth') rec.held.set(pad, { e, at: Engine.ctx().currentTime });
    }
    function noteOff(pad) {
      if (!rec) return; const h = rec.held.get(pad); if (!h) return;
      rec.held.delete(pad); h.e.d = +Math.max(0.05, (Engine.ctx().currentTime - h.at) / spb()).toFixed(4);
    }

    /* ---- keys on Song: Space, Delete, ⌘D, ⌘Z / ⇧⌘Z, ⌘S ---- */
    document.addEventListener('keydown', e => {
      const typing = e.target.closest?.('textarea,select,[contenteditable]') || (e.target.matches?.('input') && !/^(range|checkbox|radio|button)$/.test(e.target.type));
      if (!app.View?.is('song') || typing || document.querySelector('dialog[open]')) return;
      const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
      if (mod && k === 'z') { e.preventDefault(); e.stopImmediatePropagation(); (e.shiftKey ? redo : undo)(); return; }
      if (!mod && !e.altKey && k === 'm' && !e.repeat && !rec) { e.preventDefault(); e.stopImmediatePropagation(); addPin(mouseBeat ?? (playing ? nowBeat() : startAt)); return; } // a mark at the mouse line
      if (mod && !e.altKey && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '_' || e.key === '0')) { // zoom the song, not the page
        e.preventDefault(); e.stopImmediatePropagation();
        if (e.key === '0') zoomFit(); else zoomAt(e.key === '-' || e.key === '_' ? 1 / 1.4 : 1.4, mouseBeat != null ? grid.getBoundingClientRect().left + HEAD() + mouseBeat * ppb : null);
        return;
      }
      if (mod && !e.altKey && k === 't') { e.preventDefault(); e.stopImmediatePropagation(); splitLine(mouseBeat ?? startAt); return; } // at the mouse line (or the play line)
      if (mod && !e.altKey && (k === 'c' || k === 'x')) {
        if (window.getSelection?.()?.toString()) return; // copying text on the page
        e.preventDefault(); e.stopImmediatePropagation();
        if (group().length && !range) { // the selected blocks
          if (!copyBlocks(group())) return;
          const n = group().length, what = n > 1 ? n + ' blocks' : 'the block';
          if (k === 'x') { delSel(); say('Cut ' + what + ' · ⌘V pastes at the mouse line (or the play line)'); } else say('Copied ' + what + ' · ⌘V pastes at the mouse line (or the play line)');
        } else if (selSpan()) { if (k === 'x') cutSpan(); else $('rs-copy').click(); }
        return;
      }
      if (mod && !e.altKey && k === 'v' && clip) { e.preventDefault(); e.stopImmediatePropagation(); paste(true); return; } // at the mouse line, if the mouse is over the song
      if (mod && !e.altKey && k === 'a') { // every block in the song
        e.preventDefault(); e.stopImmediatePropagation();
        picked = new Set(song.tracks.flatMap(t => t.regions)); sel = null; paintSel();
        if (picked.size) say('All ' + picked.size + ' blocks selected · drag one to move them all · Esc clears');
        return;
      }
      if (mod && !e.altKey && k === 'j') { e.preventDefault(); e.stopImmediatePropagation(); joinBlocks(); return; }
      if (!mod && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && group().length && !rec) { // nudge the selected blocks
        e.preventDefault(); e.stopImmediatePropagation(); const g = group(), d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.altKey ? 0.03125 : e.shiftKey ? bpb() : snap > 0 && snap !== 4 ? snap : 1), m = Math.max(d, -Math.min(...g.map(x => x.r.start))); if (Math.abs(m) < 1e-6) return;
        g.forEach(x => { x.r.start += m; }); makeRoom(g.map(x => x.r)); commit(); say('Moved to ' + barBeatFine(Math.min(...g.map(x => x.r.start)))); return;
      }
      if (!mod && !e.altKey && k === 'o' && !e.repeat && !keysOpen && !rec) { e.preventDefault(); e.stopImmediatePropagation(); app.browser?.toggle(); return; }
      if (!mod && !e.altKey && k === 'l' && !e.repeat && !keysOpen && !rec) { e.preventDefault(); e.stopImmediatePropagation(); const g = group(); if (cycle && !g.length) setCycle(null); else if (g.length) setCycle({ a: Math.min(...g.map(x => x.r.start)), b: Math.max(...g.map(x => regionEnd(x.r))) }); return; }
      if (e.key === 'Escape' && group().length) { e.preventDefault(); e.stopImmediatePropagation(); picked.clear(); sel = null; paintSel(); return; }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selFlag) {
        e.preventDefault(); e.stopImmediatePropagation(); const { kind, ref } = selFlag; selFlag = null;
        if (kind === 'pin') song.pins = song.pins.filter(x => x !== ref); else song.markers = song.markers.filter(x => x !== ref);
        say((kind === 'pin' ? 'Mark' : 'Section name') + ' removed · ⌘Z brings it back'); commit(); return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !group().length && selSpan()) { e.preventDefault(); e.stopImmediatePropagation(); delSpan(false); return; }
      if (mod && k === 'd' && group().length) { e.preventDefault(); e.stopImmediatePropagation(); $('rg-dup').click(); return; }
      if (mod && k === 's') { e.preventDefault(); e.stopImmediatePropagation(); if (!saveBtn.disabled) saveBtn.click(); return; }
      if ((e.key === 'Delete' || e.key === 'Backspace') && group().length) { e.preventDefault(); e.stopImmediatePropagation(); delSel(); return; }
      if (e.key === ' ' && !mod) { e.preventDefault(); e.stopImmediatePropagation(); if (e.repeat) return; document.activeElement?.blur?.(); if (rec) punchOut(); else playBtn.click(); return; } // recording: keep the take, keep playing
      if (e.key === 'Enter' && !mod && !e.repeat) { e.preventDefault(); e.stopImmediatePropagation(); document.activeElement?.blur?.(); if (!recBtn.disabled) recBtn.click(); }
    }, true);
    // some browsers also "press" a focused button when Space comes back up: don't let that undo the Space you just pressed
    document.addEventListener('keyup', e => { if (e.key === ' ' && app.View?.is('song') && !document.querySelector('dialog[open]') && e.target.matches?.('button')) e.preventDefault(); }, true);
    $('song-undo').addEventListener('click', undo);
    $('song-redo').addEventListener('click', redo);

    /* ---- saving, opening, new ---- */
    async function save() {
      const name = String(nameIn.value || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Untitled song';
      const now = Date.now(), old = song.id ? await LoopLibrary.get(song.id) : null;
      const audio = new Map(), flat = [];
      for (const t of song.tracks) for (const r of t.regions) if (t.kind === 'audio') for (const id of aidsOf(r)) if (pcms.has(id) && !audio.has(id)) {
        audio.set(id, pcms.get(id)); flat.push({ kind: 'audio', id: r.id + (id === r.aid ? '' : id === r.src ? '-src' : '-' + id), name: t.name, aid: id, sr: r.sr, len: pcms.get(id).length });
      }
      const vids = new Set(versions.flatMap(v => [...v.json.matchAll(/"(?:aid|src)":"([^"]+)"/g)].flatMap(m => [m[1], sideId(m[1])]))); // what the kept versions need
      for (const id of vids) if (pcms.has(id) && !audio.has(id)) { audio.set(id, pcms.get(id)); flat.push({ kind: 'audio', id: 'v-' + id, name: 'Version', aid: id, sr: 48000, len: pcms.get(id).length }); }
      const x = JSON.parse(snapshot());
      const rec0 = { v: 2, kind: 'song', id: old ? old.id : newId(), name, createdAt: old ? old.createdAt : now, updatedAt: now, bars: 0, bpm: song.bpm, meter: song.meter, arr: x.tracks, markers: x.markers, pins: x.pins, tracks: flat, versions };
      await LoopLibrary.put(rec0, audio);
      LoopSync.kick(); // to the cloud, and on to your other devices
      song.id = rec0.id; song.name = name; dirty = false; persist();
      app.library?.reload(); say('Saved “' + name + '”.');
      app.partner?.saved?.('song', name); // in a room: your partner can save it too
    }
    saveBtn.addEventListener('click', () => save().catch(e => say(e.message || 'Saving the song didn’t work.', true)));
    nameIn.addEventListener('input', () => { song.name = nameIn.value; dirty = true; persist(); });
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); nameIn.blur(); if (!saveBtn.disabled) saveBtn.click(); } });
    async function newSong(force) {
      if (!force && dirty && song.tracks.length && !(await askYes('Your changes to “' + song.name + '” aren’t saved. Start a new song anyway?', { yes: 'New song' }))) return;
      stop(); song = blank(); keepVersions([]); dirty = false; startAt = 0; sel = null; picked.clear(); hist = []; fut = []; base = snapshot(); persist(); render();
    }
    $('song-new').addEventListener('click', () => newSong(false));
    async function open(id) {
      if (song.id === id && dirty) { app.View.show('song'); say('This song is already open, with your changes.'); return; } // never reloads over unsaved edits
      const r = await LoopLibrary.get(id); if (!r || r.kind !== 'song') return;
      if (dirty && song.tracks.length && song.id !== id && !(await askYes('Your changes to “' + song.name + '” aren’t saved. Open “' + r.name + '” anyway?', { yes: 'Open it' }))) return;
      stop();
      const audio = await LoopLibrary.audioOf(r).catch(() => new Map());
      for (const [aid, p] of audio) if (p instanceof Float32Array) { pcms.set(aid, p); AudioStore.put(aid, p); }
      if (r.arr) { song = cleanSong({ ...r, tracks: r.arr }); dirty = false; }
      else { song = await convertOld(r, aid => audio.get(aid) || AudioStore.get(aid)); song.id = r.id; dirty = true; say('This song now uses tracks and blocks. Save it to keep it that way.'); }
      keepVersions((Array.isArray(r.versions) ? r.versions : []).filter(v => v && typeof v.json === 'string'));
      startAt = 0; sel = null; picked.clear(); hist = []; fut = []; base = snapshot(); persist(); render(); tidyOnLoad(); fitAll(true);
      app.View.show('song');
    }

    /* ---- Song is its own place ---- */
    // On a computer the transport row sits up in the top bar while you're on Song, leaving the room for the tracks
    const wideQ = matchMedia('(min-width:900px)');
    function dock() {
      const deck = $('song-deck'), bar = document.querySelector('.bar'), proj = bar?.querySelector('.proj');
      const withRow = deck.querySelector('.song-recwith') || $('song-panel').querySelector('.song-recwith');
      if (app.View?.is('song') && wideQ.matches && proj) {
        if (deck.parentElement !== bar) proj.after(deck); deck.classList.add('in-bar');
        // only Play, Record, the time and the tempo fit up there: "Record with" gets its own row in the page
        if (withRow.parentElement !== panel) { panel.insertBefore(withRow, status); withRow.classList.add('own-row'); }
      } else {
        if (deck.parentElement !== panel) { panel.insertBefore(deck, status); deck.classList.remove('in-bar'); }
        if (withRow.parentElement !== deck) { deck.append(withRow); withRow.classList.remove('own-row'); }
      }
    }
    wideQ.addEventListener('change', () => { dock(); if (app.View?.is('song')) render(); });
    function onView(on) { dock(); if (on) { render(); paint(); } }
    let lastHead = HEAD();
    new ResizeObserver(() => {
      if (!app.View?.is('song') || drag) return;
      if (HEAD() !== lastHead) { lastHead = HEAD(); render(); } else requestAnimationFrame(paintRegions); // the layout changed (phone ↔ computer)
    }).observe(scroller);
    paint(); boot();

    return {
      setClick(on) { clickOn = Boolean(on); store.set('songClick', clickOn); paint(); },
      stop, open, onView, noteOn, noteOff, playing: () => playing, recording: () => Boolean(rec), currentId: () => song.id,
      renamed(id, name) { if (id === song.id) { song.name = name; persist(); } },
      /* ---- a song shared in a room ---- */
      unsaved: () => dirty && song.tracks.some(t => t.regions.length),
      hasContent: () => song.tracks.length > 0,
      saveNow: () => save(),
      clear: () => newSong(true),
      sharedState: () => { // what your partner has now seen
        for (const t of song.tracks) { knownT.add(t.id); for (const r of t.regions) knownR.add(r.id); }
        return { ...JSON.parse(snapshot()), name: song.name };
      },
      joinSong, remoteStop, remoteRec: remoteRecAt,
      // every take the song uses, for sending to the partner
      audioList: () => { const out = []; for (const t of song.tracks) for (const r of t.regions) if (t.kind === 'audio') for (const aid of aidsOf(r)) if (pcms.has(aid) && !out.some(x => x.aid === aid)) out.push({ aid, pcm: pcms.get(aid), sr: r.sr }); return out; },
      applyShared(s) {
        if (!s || !Array.isArray(s.tracks)) return;
        // someone changed the song while you're recording, or have a window open on part of it: it waits until you're done
        if (rec || editing() || mixDlg.open || tnDlg.open || $('notes-dialog').open || $('takes-dialog').open) { heldShared = s; return; }
        applyingRemote = true;
        try {
          const x = cleanSong({ ...s, id: song.id });
          // Blocks and tracks made here that your partner hasn't seen yet (you both recorded at once): keep them
          const theirT = new Set(x.tracks.map(t => t.id)), theirR = new Set(x.tracks.flatMap(t => t.regions.map(r => r.id)));
          const newTracks = song.tracks.filter(t => !theirT.has(t.id) && !knownT.has(t.id));
          const newBlocks = song.tracks.filter(t => !newTracks.includes(t)).flatMap(t => t.regions.filter(r => !theirR.has(r.id) && !knownR.has(r.id)).map(r => ({ t, r })));
          const was = song.bpm; song.bpm = x.bpm; song.meter = x.meter; retime(was); song.tracks = x.tracks; song.markers = x.markers; song.pins = x.pins; if (s.name) song.name = String(s.name).slice(0, 60);
          for (const t of newTracks) song.tracks.push(t);
          for (const { t, r } of newBlocks) { const tt = song.tracks.find(y => y.id === t.id); if (tt) tt.regions.push(r); else { song.tracks.push({ ...t, regions: [r] }); } }
          theirT.forEach(id => knownT.add(id)); theirR.forEach(id => knownR.add(id));
          keepMine = newTracks.length + newBlocks.length > 0;
          for (const t of song.tracks) for (const r of t.regions) if (t.kind === 'audio') for (const aid of aidsOf(r)) if (!pcms.has(aid)) { const p = app.partner?.pcmOf?.(aid); if (p) { pcms.set(aid, p); AudioStore.put(aid, p); } }
          if (sel && !song.tracks.includes(sel.t)) sel = null;
          dirty = true; base = snapshot(); hist = []; fut = []; paintHist(); persist(); render(); if (playing && !rec) resync(true); // (undo can't step back past someone else's change)
        } finally { applyingRemote = false; }
        if (keepMine) { keepMine = false; app.partner?.songChanged?.(); } // and on to your partner
        fitAll(true);
      },
      fillAudio(aid, pcm) {
        const used = song.tracks.some(t => t.regions.some(r => aidsOf(r).includes(aid)));
        if (!used || pcms.has(aid)) return;
        if (aid.endsWith('~s')) for (const k of [...bufs.keys()]) if (k.startsWith(aid.slice(0, -2) + '@')) bufs.delete(k); // the stereo half arrived after the middle
        pcms.set(aid, pcm); AudioStore.put(aid, pcm); peakCache.delete(aid); render();
      },
      refresh: () => render(),
      // from Make: add a saved loop at the end of the song
      addPart: async loopId => { const at = Math.ceil(songBeats() / bpb() - 1e-9) * bpb(); const ok = await addLoop(loopId, at); if (ok) { startAt = at; render(); } return ok; },
      // Make's ＋ Add to song: a copy of the loop on screen goes in after the end of the song (nothing saved to the library)
      addCopy: async (snap, name) => {
        const at = Math.ceil(songBeats() / bpb() - 1e-9) * bpb();
        const ok = await addLoopRec({ ...snap.loop, id: null, name: name || 'This loop' }, at, tr => snap.audio.get(tr.aid));
        if (ok) { // these blocks and the loop in Make stay linked: Make's ↩ Update song puts a newer version in their place
          const sids = app.looper.layers().map(l => l.sid), map = {};
          for (const x of ok) if (sids[x.i]) map[sids[x.i]] = x.t.id;
          setLab({ a: at, len: snap.loop.bars * 8, regions: ok.flatMap(x => [x.r.id, ...x.more.map(m => m.id)]), map, name: name || 'This loop' });
          startAt = at; render();
        }
        return Boolean(ok);
      },
      // Export: the whole song into the current (offline) audio context, starting at at0
      prepare, empty: () => !song.tracks.some(t => t.regions.length),
      length: () => songBeats() * spb(),
      /* ---- for the sound browser ---- */
      bpm: () => song.bpm, clock: () => (playing ? { beat: nowBeat(), bar: bpb() } : null),
      addSound(x, at, track) { // x: { name, bpm, role, sound, beats, events, hit }; onto a track of the same kind (it keeps its own instrument), or a new one
        if (!song.tracks.some(t => t.regions.length) && x.bpm && !x.hit && !playing) song.bpm = x.bpm;
        at = at ?? (x.hit ? startAt : Math.floor(startAt / bpb() + 1e-9) * bpb()); const len = x.hit ? x.beats : Math.max(x.beats, bpb() * (x.beats % bpb() ? 1 : 4)), free = t => !t.regions.some(r => r.start < at + len - 1e-6 && regionEnd(r) > at + 1e-6);
        let t = song.tracks.find(y => y === track) || song.tracks.find(y => y.kind === 'notes' && y.role === x.role && y.sound === x.sound && y.name === x.name && free(y)); // added again: back onto its own track
        if (!t) { t = { id: newId(), name: x.name, kind: 'notes', role: x.role, sound: x.sound, vol: 1, pan: 0, muted: false, solo: false, armed: false, mix: {}, regions: [] }; song.tracks.push(t); }
        const r = { id: newId(), start: at, len, loopLen: x.beats, offset: 0, events: x.events.map(e => ({ ...e, k: t.sound || e.k })), fin: 0, fout: 0, muted: false, gain: 1 };
        t.regions.push(r); sel = { t, r }; picked = new Set([r]); makeRoom([r]); commit();
      },
      addPartAt: (id, at) => addLoop(id, at ?? Math.floor(startAt / bpb() + 1e-9) * bpb()),
      recordings: () => { const out = new Map(); for (const t of song.tracks) if (t.kind === 'audio') for (const r of t.regions) { const k = srcOf(r), p = pcms.get(k); if (p && !out.has(k)) out.set(k, { id: k, name: t.name, pcm: p, sr: r.sr, bpm: tbpm(r), beats: p.length / r.sr * tbpm(r) / 60 }); } return [...out.values()]; },
      addTake(src, at, track) { // a recording from this song, once more from its start
        const from = song.tracks.flatMap(t => t.regions.map(r => ({ t, r }))).find(x => x.t.kind === 'audio' && srcOf(x.r) === src); if (!from) return;
        const r = JSON.parse(JSON.stringify(from.r)); delete r.takes; delete r.tk; delete r.set; Object.assign(r, { id: newId(), start: at ?? startAt, offset: 0, fin: 0, fout: 0, muted: false }); r.len = takeBeats(r);
        let t = song.tracks.find(y => y === track); if (!t) { t = { ...from.t, id: newId(), name: from.t.name, armed: false, muted: false, solo: false, mix: { ...from.t.mix }, regions: [] }; delete t.auto; delete t.autos; song.tracks.splice(song.tracks.indexOf(from.t) + 1, 0, t); }
        t.regions.push(r); sel = { t, r }; picked = new Set([r]); makeRoom([r]); commit();
      },
      // dragging from the browser: where would it land? (null: not over the song). Shows a marker there.
      dropAt(x, y, kind, hit) {
        let m = $('snd-drop'); const gone = () => { m?.remove(); return null; }; if (x == null || rec) return gone();
        if (!$('song-hero').hidden) { const q = $('song-hero').getBoundingClientRect(); return x >= q.left && x <= q.right && y >= q.top && y <= q.bottom ? { at: 0, text: 'start of the song' } : null; }
        const q = scroller.getBoundingClientRect(), under = document.elementFromPoint(x, y); if (under?.closest('#sounds') || x < q.left + HEAD() || x > q.right || y < q.top || y > q.bottom) return gone();
        const lane = under?.closest('.arr-lane'), t = lane && song.tracks[+lane.dataset.ti], track = t && kind !== 'loop' && (kind === 'audio' ? t.kind === 'audio' : t.kind === 'notes' && t.role === kind) ? t : undefined, raw = beatAt({ clientX: x }), bar = Math.round(raw / bpb()) * bpb(), at = Math.max(0, hit ? snapTo(raw) : Math.abs(bar - raw) < 0.75 ? bar : Math.round(raw)); // loops catch the bar or the beat, so they're always in time
        if (!m) { m = el('div', 'snd-drop'); m.id = 'snd-drop'; grid.append(m); } const row = track ? lane : null; m.style.left = HEAD() + at * ppb + 'px'; m.style.top = (row ? row.offsetTop : 0) + 'px'; m.style.height = row ? row.offsetHeight + 'px' : '100%';
        return { at, track, text: (track ? track.name : 'new track') + ', ' + barBeatFine(at) };
      },
      changeInstrument: ti => { const t = song.tracks[ti]; if (!t) return; const on = t.regions.filter(r => !r.muted); changeInstrument((on.length ? on : t.regions).map(r => ({ t, r }))); },
      deselect() { multiTap = false; sel = null; picked.clear(); paintSel(); }, multi: v => (v === undefined ? multiTap : (multiTap = v)),
      moveTrack(from, to) { if (rec || !song.tracks[from] || !song.tracks[to]) return; const [t] = song.tracks.splice(from, 1); song.tracks.splice(to, 0, t); commit(); },
      section: () => (cycle ? { a: cycle.a * spb(), b: cycle.b * spb() } : null), // the looped section, in seconds
      renderAll: at0 => offlinePart(at0, null),
      stems: () => song.tracks.filter(t => audibleTrack(t) && t.regions.some(r => !r.muted)).map(t => ({ name: t.name, render: at0 => offlinePart(at0, t) })),
      title: () => song.name,
      where: () => ({ beat: playing ? nowBeat() : startAt, text: barBeat(playing ? nowBeat() : startAt) }), goTo: b => { app.View.show('song'); if (playing && !rec) { stop(); startAt = b; play(); } else if (!rec) { startAt = b; render(); revealBeat(b); } },
      midiTracks: () => ({ bpm: song.bpm, meter: bpb(), tracks: song.tracks.filter(t => t.kind === 'notes' && !t.muted).map(t => ({ name: t.name, drums: t.role === 'drums', events: t.regions.filter(r => !r.muted).flatMap(r => { // every repeat written out, where it plays
        const out = [], P = r.loopLen, off = r.offset || 0; for (let k = Math.floor(off / P); k * P - off < r.len; k++) for (const e of r.events) { const x = k * P + e.b - off; if (e.b < P && x >= -1e-6 && x < r.len - 1e-6) out.push({ ...e, b: r.start + Math.max(0, x), n: t.role === 'drums' ? e.n : Math.max(0, Math.min(127, e.n + (r.semi || 0))), ...(e.d !== undefined ? { d: Math.min(e.d, r.len - x) } : {}) }); } return out; }) })).filter(t => t.events.length) }),
    };
  })();
}
