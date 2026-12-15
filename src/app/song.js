import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { Input } from '../audio/input.js';
import { AudioStore } from '../audio/audio-store.js';
import { LoopLibrary, newId } from '../audio/loop-library.js';
import { app } from './app.js';

/* ================= Song: saved loops arranged into sections, plus tracks recorded straight through =================
 * A section is { id, loopId, name, reps }: one saved loop, played reps times, at that loop's own tempo (audio can't
 * stretch), so the song's length is the sum of its sections and the timeline runs in seconds.
 * Song tracks run along the whole song, on top of the sections:
 *   { id, kind: 'audio', name, start, aid, sr, len, vol, muted }   a take recorded from the audio input
 *   { id, kind: 'notes', name, start, events: [{ t, r, k, n, d }], vol, muted }   pads and keys, times in seconds
 * Saved in Projects as one library record { kind: 'song', sections, tracks }, so takes sync like loop audio.
 * Until then the song lives on this device: store 'song', takes in AudioStore.
 */
const NAMES = ['Intro', 'Verse', 'Pre-chorus', 'Chorus', 'Bridge', 'Break', 'Solo', 'Outro'];

export function initSong() {
  app.song = (() => {
    const panel = $('song-panel'), strip = $('song-strip'), trackBox = $('song-tracks'), canvasEl = $('song-canvas'), timeline = $('song-timeline');
    const playBtn = $('song-play'), recBtn = $('song-rec'), pos = $('song-pos'), timeEl = $('song-time'), status = $('song-status');
    const nameIn = $('song-title'), saveBtn = $('song-save');
    // startAt: where Play and Record start (click the timeline to move it); selPart: the part whose tools are open
    let startAt = 0, selPart = null, showInst = store.get('songShowInst', false) === true;
    const saved = store.get('song', {}) || {};
    const clean = list => (Array.isArray(list) ? list.filter(s => s && typeof s.loopId === 'string').map(s => ({
      id: String(s.id || newId()), loopId: s.loopId, name: NAMES.includes(s.name) ? s.name : 'Verse', reps: Math.max(1, Math.min(16, s.reps | 0 || 1)),
      ...(Array.isArray(s.mute) ? { mute: s.mute.filter(x => typeof x === 'string').slice(0, 64) } : {}),
      vol: Number.isFinite(s.vol) ? Math.max(0, Math.min(1.25, s.vol)) : 1, fin: Math.max(0, Math.min(16, +s.fin || 0)), fout: Math.max(0, Math.min(16, +s.fout || 0)) })) : []);
    // Each instrument in a loop gets a key: its name, numbered when two share one ("Acoustic Kit 2")
    const keysOf = r => { const seen = new Map(); return r.tracks.map(t => { const n = t.name || 'Track', k = (seen.get(n) || 0) + 1; seen.set(n, k); return k > 1 ? n + ' ' + k : n; }); };
    // What a part plays: its own mutes (set in the part's tools), or, for older parts, the loop's mute/solo buttons
    const loopMuted = r => { const solo = r.tracks.some(x => x.solo); const ks = keysOf(r); return ks.filter((k, i) => r.tracks[i].muted || (solo && !r.tracks[i].solo)); };
    function partTracks(s, r) {
      const ks = keysOf(r), off = new Set(Array.isArray(s.mute) ? s.mute : loopMuted(r));
      return r.tracks.filter((x, i) => !off.has(ks[i]) && !rowMute.has(x.name));
    }
    const cleanTracks = list => (Array.isArray(list) ? list.filter(t => t && (t.kind === 'audio' ? typeof t.aid === 'string' : t.kind === 'notes' && Array.isArray(t.events)))
      .map(t => ({ id: String(t.id || newId()), kind: t.kind, name: String(t.name || (t.kind === 'audio' ? 'Audio' : 'Notes')).slice(0, 60),
        start: Math.max(0, +t.start || 0), vol: Number.isFinite(t.vol) ? t.vol : 1, muted: t.muted === true, fin: Math.max(0, +t.fin || 0), fout: Math.max(0, +t.fout || 0),
        ...(t.kind === 'audio' ? { aid: t.aid, sr: +t.sr || 48000, len: +t.len || 0 } : { events: t.events.filter(e => e && Number.isFinite(e.t) && Number.isInteger(e.n)) }) })) : []);
    let sections = clean(saved.sections), tracks = cleanTracks(saved.tracks);
    let songId = typeof saved.id === 'string' ? saved.id : null, songName = String(saved.name || 'Untitled song'), dirty = saved.dirty === true, songAt = 0;
    let src = store.get('songSrc', Input.connected() ? 'audio' : 'pads') === 'pads' ? 'pads' : 'audio';
    let clickOn = store.get('songClick', true) !== false; // a click while recording, at each section's tempo (or the app's)
    // Instrument rows: every track of the loops the sections use, grouped by name. Muting a row mutes it all song long.
    let rowMute = new Set(Array.isArray(saved.rowMute) ? saved.rowMute : []);
    // and each instrument's level across the whole song (fader position 0–1.25; 1 is as recorded)
    let rowVol = saved.rowVol && typeof saved.rowVol === 'object' ? { ...saved.rowVol } : {};
    const fad = v => v * v; // fader curve, like the Mixer
    const rowGain = name => fad(Number.isFinite(rowVol[name]) ? rowVol[name] : 1);
    // Volume shapes: a part's level (times its instrument's fader), fading in from silence and out to silence
    function partEnv(s, A, dur, name) {
      const V = fad(s.vol ?? 1) * rowGain(name), B = A + dur, F = Math.min(s.fin || 0, dur / 2), O = Math.min(s.fout || 0, dur / 2), p = [{ t: A, v: F ? 0 : V }];
      if (F) p.push({ t: A + F, v: V });
      if (O) p.push({ t: B - O, v: V }, { t: B, v: 0 }); else p.push({ t: B, v: V });
      return p;
    }
    function trackEnv(t, A, dur) {
      const F = Math.min(t.fin || 0, dur / 2), O = Math.min(t.fout || 0, dur / 2), p = [{ t: A, v: F ? 0 : 1 }];
      if (F) p.push({ t: A + F, v: 1 });
      if (O) p.push({ t: A + dur - O, v: 1 }, { t: A + dur, v: 0 }); else p.push({ t: A + dur, v: 1 });
      return p;
    }
    const pcms = new Map(); // aid -> Float32Array of a song take
    for (const t of tracks) if (t.kind === 'audio') AudioStore.get(t.aid).then(p => { if (p instanceof Float32Array) { pcms.set(t.aid, p); t.len = p.length; render(); } });
    let loops = new Map(), plan = [], total = 0, layout = [];
    let playing = false, origin = 0, cursor = 0, from0 = 0, timer = 0, raf = 0, busy = false;
    let rec = null; // recording now: { src, from, events, held, lat }
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const tempoOf = l => (l.tracks.some(t => t.kind === 'audio') && l.audioBpm) || l.bpm || 90;
    const secLen = (s, l) => (l.bars * 4 * 60 / tempoOf(l)) * s.reps;
    const clock = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
    const trackDur = t => (t.kind === 'audio' ? (t.len || 0) / (t.sr || 48000) : Math.max(0, ...t.events.map(e => e.t + (e.d || 0.2))));
    const say = (m, err) => { status.textContent = m; status.dataset.err = err ? '1' : '0'; };

    const persist = (changed = true) => {
      if (changed) dirty = true;
      store.set('song', { id: songId, name: songName, dirty, sections, tracks, rowMute: [...rowMute], rowVol });
      paintSave();
    };
    function paintSave() {
      if (document.activeElement !== nameIn) nameIn.value = songName;
      const st = !sections.length && !tracks.length ? 'empty' : songId && !dirty ? 'saved' : 'unsaved';
      saveBtn.dataset.state = st; saveBtn.textContent = st === 'saved' ? 'Saved ✓' : 'Save';
      saveBtn.disabled = st !== 'unsaved';
    }

    async function refreshLoops() {
      let all = [];
      try { all = await LoopLibrary.list(); } catch {}
      loops = new Map(all.filter(l => l.kind !== 'song').map(l => [l.id, l]));
      const mine = songId && all.find(l => l.id === songId);
      if (songId && !mine && !dirty) songId = null;
      else if (mine && !dirty && mine.updatedAt !== songAt) await take(mine); // changed on another device
    }
    async function take(r) { // show a saved song record
      sections = clean(r.sections); tracks = cleanTracks(r.tracks); songId = r.id; songName = r.name; songAt = r.updatedAt; dirty = false;
      rowMute = new Set(Array.isArray(r.rowMute) ? r.rowMute : []);
      rowVol = r.rowVol && typeof r.rowVol === 'object' ? { ...r.rowVol } : {};
      const audio = await LoopLibrary.audioOf(r).catch(() => new Map());
      for (const t of tracks) if (t.kind === 'audio') { const p = audio.get(t.aid); if (p) { pcms.set(t.aid, p); AudioStore.put(t.aid, p); t.len = p.length; } }
      persist(false);
    }

    /* ---- the song laid out in seconds: sections, then the tracks under them ---- */
    function lay() {
      let t = 0; layout = [];
      for (const s of sections) { const l = loops.get(s.loopId), dur = l ? secLen(s, l) : 0; layout.push({ s, l, start: t, dur }); t += dur; }
      total = Math.max(t, ...tracks.map(x => x.start + trackDur(x)), rec ? recNow() : 0);
      return t;
    }
    const recNow = () => (rec && Engine.ctx() ? Math.max(rec.from, Engine.ctx().currentTime - origin) : 0);
    let pps = 40; // pixels per second
    function render() {
      const secEnd = lay();
      const shortest = Math.min(...layout.filter(x => x.dur > 0).map(x => x.dur), 8);
      pps = Math.max(34, Math.min(120, 150 / shortest));
      const W = Math.max(timeline.clientWidth - 2, Math.ceil(Math.max(total, startAt) * pps) + 240);
      canvasEl.style.width = W + 'px';
      if (selPart != null && !sections[selPart]) selPart = null;
      // a time ruler: a mark every 5 seconds, labelled every 10
      const ruler = $('song-ruler'), marks = [];
      for (let t = 0; t * pps < W; t += 5) { const m = el('span', t % 10 ? 'minor' : null, t % 10 ? '' : clock(t)); m.style.left = t * pps + 'px'; marks.push(m); }
      ruler.replaceChildren(...marks);
      // the parts, then a card to add one
      const blocks = layout.map(({ s, l, start, dur }, i) => {
        const b = el('button', 'song-block' + (i === selPart ? ' sel' : '') + (l ? '' : ' missing')); b.type = 'button'; b.dataset.i = i;
        b.style.left = start * pps + 'px'; b.style.width = Math.max(110, dur * pps) - 6 + 'px';
        b.style.setProperty('--fi', Math.min(s.fin || 0, dur / 2) * pps + 'px'); b.style.setProperty('--fo', Math.min(s.fout || 0, dur / 2) * pps + 'px');
        b.style.setProperty('--vol', String(Math.min(1, 0.35 + 0.65 * (s.vol ?? 1))));
        const nOff = l ? l.tracks.length - partTracks(s, l).length : 0;
        b.append(el('b', null, s.name), el('small', null, l ? l.name + (s.reps > 1 ? ' · ×' + s.reps : '') + (nOff ? ' · ' + nOff + ' muted' : '') : 'Its loop was deleted'));
        b.setAttribute('aria-label', s.name + ', plays ' + (l ? l.name : 'a deleted loop') + ' ' + s.reps + ' times');
        b.addEventListener('click', ev => { ev.stopPropagation(); selPart = selPart === i ? null : i; render(); });
        return b;
      });
      const add = el('button', 'song-addpart', '+ Add a part'); add.type = 'button'; add.style.left = secEnd * pps + 'px';
      add.addEventListener('click', ev => { ev.stopPropagation(); openPick(); });
      strip.replaceChildren(...blocks, add);
      // the instruments inside each part (hidden unless asked for), then the recordings
      const rows = new Map();
      if (showInst) for (const L of layout) if (L.l) L.l.tracks.forEach(tr => {
        const key = tr.name || 'Track';
        if (!rows.has(key)) rows.set(key, { name: key, kind: tr.kind === 'audio' ? 'audio' : (tr.events?.[0]?.r || 'drums'), clips: [] });
        rows.get(key).clips.push({ L, tr });
      });
      const rowEls = [...rows.values()].map(instRow);
      const recEls = [...tracks.map(t => trackRow(t)), ...(rec ? [recRow()] : [])];
      if (recEls.length) recEls.unshift(el('div', 'song-rows-title', 'Recordings'));
      trackBox.replaceChildren(...rowEls, ...recEls);
      trackBox.hidden = !rowEls.length && !recEls.length;
      const sm = $('song-start'); sm.style.left = startAt * pps + 'px'; sm.hidden = playing;
      playBtn.disabled = Boolean(rec) || (!secEnd && !tracks.length);
      recBtn.disabled = !rec && playing; // you can start recording on an empty song: the click keeps time
      $('song-hero').hidden = Boolean(sections.length || tracks.length || rec);
      timeline.hidden = !sections.length && !tracks.length && !rec;
      $('song-showinst').closest('label').hidden = !sections.length;
      partBar(); paintInput(); renderMix();
      if (!playing) {
        timeEl.textContent = clock(startAt);
        const L = layout.find(x => startAt >= x.start && startAt < x.start + x.dur);
        pos.textContent = startAt > 0.05 ? 'Starts ' + (L ? 'in ' + L.s.name : 'after the parts') + ' · ⏮ for the beginning' : total ? 'Song is ' + clock(total) + ' long' : '';
      }
      paintSave();
    }
    // The Mix panel: a fader for every instrument across the song, and for every recording (with its fades)
    const KIND = { drums: '🥁', synth: '🎹', keys: '🎹', audio: '🎸', notes: '🎹' };
    function renderMix() {
      const box = $('song-mix'), rows = [];
      const names = new Map();
      for (const L of layout) if (L.l) L.l.tracks.forEach(tr => { const n = tr.name || 'Track'; if (!names.has(n)) names.set(n, tr.kind === 'audio' ? 'audio' : tr.events?.[0]?.r || 'drums'); });
      const fader = (val, label, onIn) => {
        const w = el('label', 'mix-fader'); const r = el('input'); r.type = 'range'; r.min = '0'; r.max = '1.25'; r.step = '0.01'; r.value = String(val); r.setAttribute('aria-label', label);
        const n = el('b', null, Math.round(val * 100) + '%');
        r.addEventListener('input', () => { n.textContent = Math.round(+r.value * 100) + '%'; onIn(+r.value); });
        r.addEventListener('change', () => persist());
        w.append(r, n); return w;
      };
      const mute = (on, label, fn) => { const m = el('button', 'strip-m', 'M'); m.type = 'button'; m.setAttribute('aria-pressed', String(on)); m.setAttribute('aria-label', label); m.addEventListener('click', fn); return m; };
      for (const [name, kind] of names) {
        const off = rowMute.has(name), row = el('div', 'mix-row' + (off ? ' off' : ''));
        const id = el('div', 'mix-id'); id.append(el('span', 'mix-ico', KIND[kind] || '🎵'), el('b', null, name), el('small', null, 'from your loops'));
        row.append(id, mute(off, (off ? 'Unmute ' : 'Mute ') + name + ' in the whole song', () => { if (rowMute.has(name)) rowMute.delete(name); else rowMute.add(name); persist(); render(); if (playing) { stop(); play(); } }),
          fader(Number.isFinite(rowVol[name]) ? rowVol[name] : 1, 'Level of ' + name, v => { rowVol[name] = v; dirty = true; reshape(); }));
        rows.push(row);
      }
      for (const t of tracks) {
        const row = el('div', 'mix-row rec' + (t.muted ? ' off' : ''));
        const id = el('div', 'mix-id'); id.append(el('span', 'mix-ico', KIND[t.kind] || '🎵'), el('b', null, t.name), el('small', null, 'recording · ' + clock(trackDur(t))));
        const fades = el('div', 'mix-fades');
        for (const [key, lab] of [['fin', 'Fade in'], ['fout', 'Fade out']]) {
          const g = el('div', 'part-fade'); g.append(el('span', 'eyebrow', lab));
          const seg = el('div', 'seg-btns');
          for (const f of [0, 2, 4, 8]) { const b = el('button', 'action', f ? f + 's' : 'Off'); b.type = 'button'; b.setAttribute('aria-pressed', String((t[key] || 0) === f)); b.addEventListener('click', () => { t[key] = f; persist(); render(); reshape(); }); seg.append(b); }
          g.append(seg); fades.append(g);
        }
        row.append(id, mute(t.muted, (t.muted ? 'Unmute ' : 'Mute ') + t.name, () => { t.muted = !t.muted; persist(); render(); }),
          fader(t.vol, 'Level of ' + t.name, v => { t.vol = v; dirty = true; }), fades);
        rows.push(row);
      }
      $('song-mix-rows').replaceChildren(...rows);
      box.hidden = !rows.length;
    }
    $('part-vol').addEventListener('input', () => { const L = layout[selPart]; if (!L) return; L.s.vol = +$('part-vol').value; $('part-vol-n').textContent = Math.round(L.s.vol * 100) + '%'; dirty = true; reshape(); });
    $('part-vol').addEventListener('change', () => { persist(); render(); });
    for (const [id, key] of [['part-fin', 'fin'], ['part-fout', 'fout']]) $(id).querySelectorAll('[data-f]').forEach(b => b.addEventListener('click', () => {
      const L = layout[selPart]; if (!L) return; L.s[key] = +b.dataset.f; persist(); render(); reshape();
    }));
    // From Studio: add a loop as the next part (after the one you tapped, or at the end)
    async function addPart(loopId) {
      await refreshLoops();
      const l = loops.get(loopId); if (!l) return false;
      const at = selPart != null ? selPart + 1 : sections.length;
      sections.splice(at, 0, { id: newId(), loopId, name: ORDER[Math.min(at, ORDER.length - 1)], reps: 2, mute: loopMuted(l), vol: 1, fin: 0, fout: 0 });
      selPart = at; persist(); render();
      say('Added “' + l.name + '” as the ' + sections[at].name + '. Make your next loop in Make and add it the same way, or press ● Record to play over the song.');
      return true;
    }
    // The tools for the part you tapped
    function partBar() {
      const bar = $('song-part-bar'), L = selPart != null ? layout[selPart] : null;
      bar.hidden = !L || playing; if (!L) return;
      const nm = $('part-name');
      if (!nm.options.length) for (const n of NAMES) nm.add(new Option(n, n));
      nm.value = L.s.name;
      $('part-loop').textContent = L.l ? L.l.name : 'a deleted loop';
      $('part-reps').textContent = '×' + L.s.reps;
      $('part-less').disabled = L.s.reps <= 1; $('part-more').disabled = L.s.reps >= 16;
      $('part-left').disabled = selPart === 0; $('part-right').disabled = selPart === sections.length - 1;
      $('part-edit').disabled = !L.l;
      if (document.activeElement !== $('part-vol')) $('part-vol').value = String(L.s.vol ?? 1);
      $('part-vol-n').textContent = Math.round((L.s.vol ?? 1) * 100) + '%';
      for (const [id, v] of [['part-fin', L.s.fin || 0], ['part-fout', L.s.fout || 0]]) $(id).querySelectorAll('[data-f]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.f === v)));
      // the loop's instruments: tap to mute or unmute them in this part only
      const box = $('part-inst'); box.hidden = !L.l;
      if (L.l) {
        const ks = keysOf(L.l), on = new Set(partTracks(L.s, L.l));
        box.replaceChildren(el('span', 'eyebrow', 'In this part'), ...L.l.tracks.map((t, i) => {
          const b = el('button', 'part-chip', ks[i]); b.type = 'button';
          const kind = t.kind === 'audio' ? 'audio' : t.events?.[0]?.r === 'synth' ? 'keys' : 'drums'; b.dataset.kind = kind;
          const playing = on.has(t); b.setAttribute('aria-pressed', String(playing));
          b.title = playing ? 'Plays in this part. Tap to mute it here.' : 'Muted in this part. Tap to bring it in.';
          b.addEventListener('click', () => {
            const s = L.s, cur = new Set(Array.isArray(s.mute) ? s.mute : loopMuted(L.l));
            if (cur.has(ks[i])) cur.delete(ks[i]); else cur.add(ks[i]);
            s.mute = [...cur]; persist(); render();
          });
          return b;
        }));
      }
    }
    function instRow(row) {
      const off = rowMute.has(row.name);
      const el0 = el('div', 'song-trk inst' + (off ? ' off' : '')); el0.dataset.kind = row.kind;
      const head = el('div', 'song-trk-head'), id = el('div', 'song-trk-id');
      id.append(el('b', null, row.name), el('small', null, (row.kind === 'audio' ? 'Audio' : row.kind === 'drums' ? 'Drums' : 'Keys') + ' · in ' + row.clips.length + (row.clips.length === 1 ? ' section' : ' sections')));
      const m = el('button', 'strip-m', 'M'); m.type = 'button'; m.setAttribute('aria-pressed', String(off)); m.setAttribute('aria-label', (off ? 'Unmute ' : 'Mute ') + row.name + ' in the whole song');
      m.addEventListener('click', () => { if (rowMute.has(row.name)) rowMute.delete(row.name); else rowMute.add(row.name); persist(); render(); });
      const ctrl = el('div', 'song-trk-ctrls'); ctrl.append(m);
      head.append(id, ctrl);
      el0.append(head);
      for (const { L, tr } of row.clips) {
        const c = el('canvas', 'song-clip inst-clip'); c.title = 'Edit “' + L.l.name + '” (' + L.s.name + ')';
        c.style.left = L.start * pps + 'px'; c.style.width = Math.max(4, L.dur * pps - 6) + 'px';
        if (!partTracks(L.s, L.l).includes(tr)) c.classList.add('muted');
        c.addEventListener('click', () => editLoop(L.l.id));
        requestAnimationFrame(() => paintInst(c, L, tr));
        el0.append(c);
      }
      return el0;
    }
    const peakCache = new Map();
    async function peaksOf(loopId, aid) {
      const k = loopId + ':' + aid; if (peakCache.has(k)) return peakCache.get(k);
      const p = await LoopLibrary.getAudio(loopId, aid).catch(() => null);
      const out = new Float32Array(200);
      if (p instanceof Float32Array) for (let i = 0; i < 200; i++) { let pk = 0; for (let j = Math.floor(i * p.length / 200), z = Math.floor((i + 1) * p.length / 200); j < z; j += 16) pk = Math.max(pk, Math.abs(p[j])); out[i] = pk; }
      peakCache.set(k, out); return out;
    }
    async function paintInst(cv, L, tr) {
      const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return;
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      const g = cv.getContext('2d'); g.scale(dpr, dpr);
      const col = tr.kind === 'audio' ? '#E2A27E' : (tr.events?.[0]?.r === 'synth' ? '#B9A6C9' : '#D9BC8C');
      g.fillStyle = col + '1A'; g.strokeStyle = col + '50';
      g.beginPath(); g.roundRect ? g.roundRect(0.5, 0.5, w - 1, h - 1, 8) : g.rect(0.5, 0.5, w - 1, h - 1); g.fill(); g.stroke();
      const reps = L.s.reps, repW = w / reps, beats = L.l.bars * 4;
      g.fillStyle = col;
      for (let r = 1; r < reps; r++) { g.fillStyle = col + '30'; g.fillRect(Math.round(r * repW), 4, 1, h - 8); }
      g.fillStyle = col;
      if (tr.kind === 'audio') {
        const pk = await peaksOf(L.l.id, tr.aid), mid = h / 2;
        for (let r = 0; r < reps; r++) for (let x = 0; x < repW; x++) { const a = pk[Math.min(199, Math.floor(x / repW * 200))], bh = Math.max(1, a * (h - 10)); g.fillRect(r * repW + x, mid - bh / 2, 1, bh); }
      } else if (tr.events?.length) {
        const synth = tr.events[0].r === 'synth', ns = tr.events.map(e => e.n), lo = Math.min(...ns), hi = Math.max(...ns), span = Math.max(1, hi - lo);
        for (let r = 0; r < reps; r++) for (const e of tr.events) {
          const x = r * repW + e.b / beats * repW, y = synth ? 6 + (1 - (e.n - lo) / span) * (h - 16) : 8 + (1 - e.n / 15) * (h - 24);
          g.fillRect(x, y, synth ? Math.max(2, (e.d || 0.5) / beats * repW) : 2.5, synth ? 4 : 9);
        }
      }
    }
    // A clip opens its loop in Loop, ready to edit; save it there and the song uses the new version.
    async function editLoop(id) {
      const lp = app.looper;
      if (lp.busy()) { say('Finish recording first.', true); return; }
      if (lp.dirty() && !confirm('The loop you’re working on has changes that aren’t saved. Open another loop anyway?')) return;
      const r = await LoopLibrary.get(id); if (!r) return;
      stop();
      lp.restore(r, await LoopLibrary.audioOf(r), r);
      app.View.show('looper');
      app.library?.say('Editing “' + r.name + '”. Save it to update the song.');
    }
    function trackRow(t) {
      const row = el('div', 'song-trk' + (t.muted ? ' off' : '')); row.dataset.kind = t.kind;
      const head = el('div', 'song-trk-head');
      const id = el('div', 'song-trk-id'); id.append(el('b', null, t.name), el('small', null, (t.kind === 'audio' ? 'Audio' : 'Pads & keys') + ' · ' + clock(trackDur(t))));
      const m = el('button', 'strip-m', 'M'); m.type = 'button'; m.setAttribute('aria-pressed', String(t.muted)); m.setAttribute('aria-label', (t.muted ? 'Unmute ' : 'Mute ') + t.name);
      m.addEventListener('click', () => { t.muted = !t.muted; persist(); render(); });
      const v = el('input'); v.type = 'range'; v.min = '0'; v.max = '1'; v.step = '0.01'; v.value = String(t.vol); v.setAttribute('aria-label', 'Volume of ' + t.name);
      v.addEventListener('change', () => { t.vol = +v.value; persist(); });
      const x = el('button', 'song-trk-x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Delete ' + t.name);
      x.addEventListener('click', () => { if (confirm('Delete “' + t.name + '”? This can’t be undone.')) { tracks = tracks.filter(y => y !== t); persist(); render(); } });
      const ctrl = el('div', 'song-trk-ctrls'); ctrl.append(m, v, x);
      head.append(id, ctrl);
      const clip = el('canvas', 'song-clip'); clip.setAttribute('aria-hidden', 'true');
      clip.style.left = t.start * pps + 'px'; clip.style.width = Math.max(4, trackDur(t) * pps) + 'px';
      requestAnimationFrame(() => paintClip(clip, t));
      row.append(head, clip);
      return row;
    }
    function recRow() {
      const row = el('div', 'song-trk recording'), head = el('div', 'song-trk-head'), id = el('div', 'song-trk-id');
      id.append(el('b', null, '● Recording'), el('small', null, rec.src === 'audio' ? (Input.label() || 'Audio input') : 'Pads & keys'));
      head.append(id);
      const clip = el('div', 'song-clip rec-clip'); clip.id = 'song-rec-clip'; clip.style.left = rec.from * pps + 'px'; clip.style.width = '2px';
      row.append(head, clip); return row;
    }
    function paintClip(cv, t) {
      const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return;
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      const g = cv.getContext('2d'); g.scale(dpr, dpr);
      const col = t.kind === 'audio' ? '#E2A27E' : '#B9A6C9';
      g.fillStyle = col + '1F'; g.strokeStyle = col + '55';
      g.beginPath(); g.roundRect ? g.roundRect(0.5, 0.5, w - 1, h - 1, 8) : g.rect(0.5, 0.5, w - 1, h - 1); g.fill(); g.stroke();
      g.fillStyle = col;
      if (t.kind === 'audio') {
        const p = pcms.get(t.aid); if (!p) return;
        const step = p.length / w, mid = h / 2;
        for (let x = 0; x < w; x++) { let pk = 0; for (let i = Math.floor(x * step), z = Math.min(p.length, Math.floor((x + 1) * step)); i < z; i += 8) pk = Math.max(pk, Math.abs(p[i])); const bh = Math.max(1, pk * (h - 10)); g.fillRect(x, mid - bh / 2, 1, bh); }
      } else if (t.events.length) {
        const ns = t.events.map(e => e.n), lo = Math.min(...ns), hi = Math.max(...ns), span = Math.max(1, hi - lo), dur = trackDur(t) || 1;
        for (const e of t.events) { const x = e.t / dur * w, y = 6 + (1 - (e.n - lo) / span) * (h - 16); g.fillRect(x, y, Math.max(3, (e.d || 0.12) / dur * w), 4); }
      }
    }
    function move(i, d) { const j = i + d; if (j < 0 || j >= sections.length) return; [sections[i], sections[j]] = [sections[j], sections[i]]; if (selPart === i) selPart = j; persist(); render(); }
    function setReps(i, n) { sections[i].reps = Math.max(1, Math.min(16, n)); persist(); render(); }
    function remove(i) { sections.splice(i, 1); selPart = null; persist(); render(); }
    $('part-name').addEventListener('change', () => { if (selPart != null) { sections[selPart].name = $('part-name').value; persist(); render(); } });
    $('part-less').addEventListener('click', () => selPart != null && setReps(selPart, sections[selPart].reps - 1));
    $('part-more').addEventListener('click', () => selPart != null && setReps(selPart, sections[selPart].reps + 1));
    $('part-left').addEventListener('click', () => selPart != null && move(selPart, -1));
    $('part-right').addEventListener('click', () => selPart != null && move(selPart, 1));
    $('part-del').addEventListener('click', () => selPart != null && remove(selPart));
    $('part-edit').addEventListener('click', () => { const L = layout[selPart]; if (L?.l) editLoop(L.l.id); });
    $('part-from').addEventListener('click', () => { const L = layout[selPart]; if (!L) return; startAt = L.start; selPart = null; render(); play(); });

    // Add a part: your saved loops as cards
    const ORDER = ['Intro', 'Verse', 'Chorus', 'Verse', 'Chorus', 'Bridge', 'Chorus', 'Outro'];
    const pickDlg = $('song-pick-dialog');
    async function openPick() {
      await refreshLoops();
      const list = [...loops.values()];
      if (!list.length) { say('Make a loop first: in Make, record something and tap ＋ Add to song.', true); app.View.show('looper'); return; }
      $('song-pick-list').replaceChildren(...list.map(l => {
        const b = el('button', 'song-pick-card'); b.type = 'button';
        const audio = l.tracks.filter(t => t.kind === 'audio').length;
        b.append(el('b', null, l.name), el('small', null, l.bars + (l.bars === 1 ? ' bar' : ' bars') + ' · ' + Math.round(tempoOf(l)) + ' BPM · ' + l.tracks.length + (l.tracks.length === 1 ? ' track' : ' tracks') + (audio ? ' (' + audio + ' audio)' : '')));
        b.addEventListener('click', () => {
          const at = selPart != null ? selPart + 1 : sections.length;
          sections.splice(at, 0, { id: newId(), loopId: l.id, name: ORDER[Math.min(at, ORDER.length - 1)], reps: 2, mute: loopMuted(l) });
          selPart = at; pickDlg.close(); persist(); render();
          say('Added “' + l.name + '”. Tap a part to rename it or change how many times it plays.');
        });
        return b;
      }));
      pickDlg.showModal();
    }
    pickDlg.querySelector('.close').addEventListener('click', () => pickDlg.close());
    $('song-pick-new').addEventListener('click', () => { pickDlg.close(); app.View.show('looper'); });
    $('song-showinst').checked = showInst;
    $('song-showinst').addEventListener('change', () => { showInst = $('song-showinst').checked; store.set('songShowInst', showInst); render(); });

    // Click the timeline to choose where Play and Record start (while playing, jump there)
    timeline.addEventListener('click', ev => {
      if (ev.target.closest('button,input,select,.song-trk-head,.song-clip')) return;
      if (rec) return;
      let t = Math.max(0, (ev.clientX - canvasEl.getBoundingClientRect().left) / pps);
      for (const L of layout) if (Math.abs(L.start - t) * pps < 14) t = L.start; // snap to the start of a part
      selPart = null;
      if (playing) { stop(); startAt = t; play(); return; }
      startAt = t; render();
    });
    $('song-home').addEventListener('click', () => { const was = playing && !rec; if (was) stop(); startAt = 0; render(); timeline.scrollLeft = 0; if (was) play(); });

    /* ---- playing: the same lookahead scheduling as the looper, across sections and song tracks ---- */
    const bufs = new Map(); // aid -> AudioBuffer
    function bufOf(t) {
      const p = pcms.get(t.aid), c = Engine.ctx(); if (!p || !c) return null;
      let b = bufs.get(t.aid); if (!b || b.length !== p.length) { b = c.createBuffer(1, p.length, t.sr || c.sampleRate); b.copyToChannel(p, 0); bufs.set(t.aid, b); }
      return b;
    }
    async function build() {
      const c = Engine.ctx(); plan = []; let t = 0;
      for (const s of sections) {
        const r = await LoopLibrary.get(s.loopId); if (!r) continue;
        const buffers = new Map();
        for (const tr of r.tracks) if (tr.kind === 'audio') {
          const pcm = await LoopLibrary.getAudio(r.id, tr.aid);
          if (pcm instanceof Float32Array && pcm.length) { const b = c.createBuffer(1, pcm.length, tr.sr || c.sampleRate); b.copyToChannel(pcm, 0); buffers.set(tr.aid, b); }
        }
        const period = 60 / tempoOf(r), beats = r.bars * 4, dur = beats * period * s.reps;
        const trs = partTracks(s, r).map((x, i) => { const ch = 'S' + plan.length + ':' + i; Engine.setStrip(ch, x.mix || {}); return { ...x, ch }; });
        plan.push({ sec: s, start: t, dur, rec: r, period, beats, buffers, tracks: trs });
        t += dur;
      }
      for (const tr of tracks) Engine.setStrip('T' + tr.id, {});
    }
    function tick() {
      const c = Engine.ctx(); if (!c || c.state !== 'running') return;
      const from = cursor, to = c.currentTime + 0.12 - origin;
      if (to <= from) return;
      for (const p of plan) {
        if (p.start + p.dur <= from || p.start >= to) continue;
        const L = p.beats * p.period;
        for (let r = 0; r < p.sec.reps; r++) {
          const rs = p.start + r * L; if (rs + L <= from || rs >= to) continue;
          for (const tr of p.tracks) {
            const g = Number.isFinite(tr.vol) ? tr.vol : 1;
            if (tr.kind === 'audio') { const buf = p.buffers.get(tr.aid); if (buf && rs >= from && rs < to) Engine.bufferAt(buf, origin + rs, 0, false, false, g, tr.ch); continue; }
            for (const e of tr.events) {
              const at = rs + e.b * p.period; if (at < from || at >= to) continue;
              if (e.r === 'drums') Engine.drumAt(e.k, e.n, 105, origin + at, g, tr.ch);
              else Engine.synthAt(e.k, e.n, 105, origin + at, Math.max(0.05, (e.d ?? 0.5) * p.period), g, tr.ch);
            }
          }
        }
      }
      for (const t of tracks) {
        if (t.muted) continue;
        if (t.kind === 'audio') {
          const b = bufOf(t); if (!b) continue;
          const end = t.start + b.duration;
          if (t.start >= from && t.start < to) Engine.bufferAt(b, origin + t.start, 0, false, false, t.vol, 'T' + t.id);
          else if (from === from0 && t.start < from && end > from) Engine.bufferAt(b, origin + from, from - t.start, false, false, t.vol, 'T' + t.id); // starting in the middle of it
        } else for (const e of t.events) {
          const at = t.start + e.t; if (at < from || at >= to) continue;
          if (e.r === 'drums') Engine.drumAt(e.k, e.n, 105, origin + at, t.vol, 'T' + t.id);
          else Engine.synthAt(e.k, e.n, 105, origin + at, Math.max(0.05, e.d ?? 0.3), t.vol, 'T' + t.id);
        }
      }
      if (rec && clickOn) { // a click to play along to: each section's beats, then the app's tempo after the last one
        let end = 0;
        for (const p of plan) { for (let k = Math.ceil((from - p.start) / p.period); p.start + k * p.period < Math.min(to, p.start + p.dur); k++) { const at = p.start + k * p.period; if (at >= from) clickAt(origin + at, k % 4 === 0); } end = p.start + p.dur; }
        const per = 60 / app.metro.tempo();
        for (let k = Math.max(0, Math.ceil((from - end) / per)); end + k * per < to; k++) { const at = end + k * per; if (at >= from) clickAt(origin + at, k % 4 === 0); }
      }
      cursor = to;
      if (!rec && from >= total) stop(); // while recording, keep going past the end until you stop
    }
    let countBeat = 0.5;
    function draw() {
      if (!playing) { raf = 0; return; }
      const c = Engine.ctx(), t = c.currentTime - origin;
      if (t < from0) { timeEl.textContent = String(Math.min(4, Math.ceil((from0 - t) / countBeat))); pos.textContent = rec ? 'Get ready…' : ''; }
      else {
        const p = plan.find(x => t >= x.start && t < x.start + x.dur);
        timeEl.textContent = clock(t);
        pos.textContent = (rec ? '● Recording · ' : '') + (p ? p.sec.name + ' · bar ' + (Math.floor((t - p.start) / (4 * p.period)) + 1) : rec ? 'keep playing, tap ■ to stop' : '') + (total && !rec ? ' · ' + clock(total) + ' total' : '');
        const i = p ? sections.indexOf(p.sec) : -1;
        strip.querySelectorAll('.song-block').forEach(b => { const now = +b.dataset.i === i; b.classList.toggle('now', now); if (now) b.style.setProperty('--p', Math.min(1, (t - p.start) / p.dur).toFixed(4)); });
        const ph = $('song-ph'); ph.hidden = false; ph.style.left = t * pps + 'px';
        if (rec) { const rc = $('song-rec-clip'); if (rc) rc.style.width = Math.max(2, (t - rec.from) * pps) + 'px'; if (t * pps > canvasEl.clientWidth - 40) canvasEl.style.width = Math.ceil(t * pps + 300) + 'px'; }
        if (t * pps > timeline.scrollLeft + timeline.clientWidth - 60) timeline.scrollLeft = t * pps - 80; // follow the playhead
      }
      raf = requestAnimationFrame(draw);
    }
    function clickAt(t, accent) {
      const c = Engine.ctx(), o = c.createOscillator(), g = c.createGain();
      o.frequency.value = accent ? 1510 : 1030;
      g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(accent ? 0.3 : 0.22, t + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.033);
      o.connect(g).connect(Engine.clickOut()); o.onended = () => { o.disconnect(); g.disconnect(); };
      o.start(t); o.stop(t + 0.035);
    }
    async function start(withCount) {
      await Engine.unlock();
      if (app.looper?.state() !== 'stopped') app.looper.togglePlay(); // one thing plays at a time
      await refreshLoops(); lay(); await build();
      for (const p of plan) for (const tr of p.tracks) for (const e of tr.events || [])
        if (e.r === 'synth' && typeof e.k === 'string' && e.k.startsWith('pack:')) app.packs?.load(e.k.slice(5));
      const c = Engine.ctx();
      from0 = rec ? startAt : Math.min(startAt, Math.max(0, total - 0.5));
      const first = plan.find(p => from0 >= p.start && from0 < p.start + p.dur) || plan[0];
      countBeat = first ? first.period : 60 / app.metro.tempo(); // no sections yet: count in at the app's tempo
      if (plan[0]) Engine.setDelayTime(plan[0].period * 0.75);
      const lead = withCount ? 4 * countBeat : 0;
      origin = c.currentTime + 0.15 + lead - from0; cursor = from0; playing = true;
      if (withCount) for (let k = 0; k < 4; k++) clickAt(c.currentTime + 0.15 + k * countBeat, k === 0);
      shape();
      timer = setInterval(tick, 25); tick();
      if (!raf) raf = requestAnimationFrame(draw);
      paint(); render();
    }
    // Put every part's and recording's volume shape on its channel (from now on)
    function shape() {
      for (const p of plan) for (const tr of p.tracks) Engine.automate(tr.ch, partEnv(p.sec, origin + p.start, p.dur, tr.name));
      for (const t of tracks) Engine.automate('T' + t.id, trackEnv(t, origin + t.start, trackDur(t)));
    }
    const reshape = () => { if (playing) shape(); };
    async function play() {
      if (busy || playing) return; busy = true;
      try { await start(false); } finally { busy = false; }
    }
    function stop() {
      if (!playing) return;
      if (rec) finishRec();
      playing = false; clearInterval(timer); timer = 0; Engine.panic('loop');
      strip.querySelectorAll('.song-block.now').forEach(b => b.classList.remove('now'));
      $('song-ph').hidden = true;
      paint(); render();
    }
    function paint() {
      const on = playing && !rec;
      playBtn.textContent = on ? '■' : '▶'; playBtn.setAttribute('aria-label', on ? 'Stop' : 'Play the song');
      playBtn.setAttribute('aria-pressed', String(on));
      recBtn.textContent = rec ? '■ Stop recording' : '● Record';
      recBtn.setAttribute('aria-pressed', String(Boolean(rec)));
      panel.querySelectorAll('[data-src]').forEach(b => { b.setAttribute('aria-pressed', String(b.dataset.src === src)); b.disabled = Boolean(rec); });
      // the instrument panel stays out of Song unless you ask for it (Show keys, with Keys & pads)
      document.body.dataset.songKeys = String(src === 'pads' && keysOpen);
      $('song-keys').hidden = src !== 'pads';
      $('song-keys').textContent = keysOpen ? 'Hide keys' : 'Show keys'; $('song-keys').setAttribute('aria-pressed', String(keysOpen));
      $('song-click').setAttribute('aria-pressed', String(clickOn)); $('song-click').textContent = clickOn ? 'Click on' : 'Click off';
      paintInput();
      if (playing) $('song-part-bar').hidden = true;
    }
    playBtn.addEventListener('click', () => (playing ? stop() : play()));
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });

    // Which input a recording uses, right here, with a way to connect it
    function paintInput() {
      const on = Input.connected(), row = $('song-input');
      row.hidden = src !== 'audio';
      row.dataset.on = String(on);
      $('song-input-text').textContent = on ? (Input.label() || 'Your input') + (Input.channels() >= 2 ? ' · input ' + (Input.channel() === 'mix' ? '1+2' : Input.channel()) : '') : 'Not connected yet (Record connects it)';
      $('song-input-btn').textContent = on ? 'Change' : 'Connect';
    }
    $('song-input-btn').addEventListener('click', () => {
      if (Input.connected()) { app.View.show('record'); return; }
      $('input-connect').click(); // the Record screen's Connect: asks for the microphone, opens your last input
      let n = 0; const t = setInterval(() => { paintInput(); if (Input.connected() || ++n > 40) clearInterval(t); }, 250);
    });
    let keysOpen = false;
    $('song-keys').addEventListener('click', () => { keysOpen = !keysOpen; paint(); });
    $('song-click').addEventListener('click', () => { clickOn = !clickOn; store.set('songClick', clickOn); paint(); });
    $('hero-rec').addEventListener('click', () => record());
    $('hero-loop').addEventListener('click', () => openPick());

    /* ---- recording over the song ---- */
    panel.querySelectorAll('[data-src]').forEach(b => b.addEventListener('click', () => { src = b.dataset.src; store.set('songSrc', src); paint(); }));
    async function record() {
      if (rec) { stop(); return; }
      if (busy || playing) return;
      busy = true; say('');
      try {
        if (src === 'audio' && !Input.connected()) { // connect it now, then go
          say('Connecting your instrument…');
          $('input-connect').click(); // the Record screen's Connect: asks for the microphone, opens your last input
          for (let i = 0; i < 48 && !Input.connected(); i++) await new Promise(r => setTimeout(r, 250));
          paintInput();
          if (!Input.connected()) { say('Your instrument didn’t connect. Allow the microphone, or check Input setup (Make → More). Or pick 🎹 Keys & pads.', true); return; }
          say('');
        }
        rec = { src, from: 0, events: [], held: new Map(), lat: Input.latency() + (+store.get('inputNudge', 0) || 0) / 1000 };
        if (src === 'audio') Input.capture(true);
        await start(true);
        rec.from = from0;
        paint(); render();
      } catch (e) { rec = null; Input.capture(false); say(e.message || 'Recording didn’t start.', true); }
      finally { busy = false; }
    }
    recBtn.addEventListener('click', record);
    function finishRec() {
      const r = rec; rec = null;
      const c = Engine.ctx(), endT = c.currentTime - origin;
      if (endT <= r.from + 0.2) { if (r.src === 'audio') Input.capture(false); say('Nothing recorded: the take was too short.'); return; }
      if (r.src === 'audio') {
        const pcm = Input.take(origin + r.from + r.lat, origin + endT + r.lat);
        Input.capture(false);
        if (!pcm) { say('No audio came in. Check Input setup (Make → More) and try again.', true); return; }
        let peak = 0; for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
        if (peak > 0.0005) { const g = Math.min(32, 0.89 / peak); if (g > 1.05 || g < 0.95) for (let i = 0; i < pcm.length; i++) pcm[i] *= g; } // level it like loop takes
        const kind = app.record?.kind() || 'Audio', aid = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const n = tracks.filter(t => t.name.startsWith(kind)).length + 1;
        pcms.set(aid, pcm); AudioStore.put(aid, pcm);
        tracks.push({ id: newId(), kind: 'audio', name: kind + ' ' + n, start: r.from, aid, sr: c.sampleRate, len: pcm.length, vol: 1, muted: false });
        say('Recorded “' + kind + ' ' + n + '” · ' + clock(pcm.length / c.sampleRate) + '. Save the song to keep it.');
      } else {
        for (const [, h] of r.held) h.e.d = +Math.max(0.05, endT - (r.from + h.e.t)).toFixed(4);
        if (!r.events.length) { say('Nothing recorded: no pads were played.'); return; }
        const names = [...new Set(r.events.map(e => [...app.catalogs.drums, ...app.catalogs.synth].find(s => s.id === e.k)?.name || e.k))].join(' + ');
        tracks.push({ id: newId(), kind: 'notes', name: names.slice(0, 60), start: r.from, events: r.events, vol: 1, muted: false });
        say('Recorded ' + r.events.length + ' notes. Save the song to keep them.');
      }
      persist();
    }
    // from the pads (pads.js): notes played while recording pads over the song
    function noteOn(pad, ev) {
      if (!rec || rec.src !== 'pads' || !playing) return;
      const t = Engine.ctx().currentTime - origin; if (t < rec.from - 0.05) return;
      const e = { t: +Math.max(0, t - rec.from).toFixed(4), r: ev.r, k: ev.k, n: ev.n };
      rec.events.push(e);
      if (ev.r === 'synth') rec.held.set(pad, { e, at: t });
    }
    function noteOff(pad) {
      if (!rec) return; const h = rec.held.get(pad); if (!h) return;
      rec.held.delete(pad); h.e.d = +Math.max(0.05, Engine.ctx().currentTime - origin - h.at).toFixed(4);
    }

    /* ---- saving, opening, new ---- */
    async function save() {
      const name = String(nameIn.value || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Untitled song';
      const now = Date.now(), old = songId ? await LoopLibrary.get(songId) : null;
      const audio = new Map();
      const keep = tracks.filter(t => t.kind !== 'audio' || pcms.has(t.aid));
      for (const t of keep) if (t.kind === 'audio') audio.set(t.aid, pcms.get(t.aid));
      const r = { v: 1, kind: 'song', id: old ? old.id : newId(), name, createdAt: old ? old.createdAt : now, updatedAt: now,
        bars: 0, bpm: 0, sections: sections.map(s => ({ ...s })), rowMute: [...rowMute], rowVol: { ...rowVol },
        tracks: keep.map(t => (t.kind === 'audio' ? { kind: 'audio', id: t.id, name: t.name, start: t.start, aid: t.aid, sr: t.sr, len: t.len, vol: t.vol, muted: t.muted, fin: t.fin || 0, fout: t.fout || 0 }
          : { kind: 'notes', id: t.id, name: t.name, start: t.start, events: t.events.map(e => ({ ...e })), vol: t.vol, muted: t.muted, fin: t.fin || 0, fout: t.fout || 0 })) };
      await LoopLibrary.put(r, audio);
      songId = r.id; songName = name; songAt = now; dirty = false; persist(false);
      app.library?.reload(); app.library?.say('Saved the song “' + name + '”.');
      say('Saved “' + name + '”.');
    }
    function newSong() {
      if (dirty && (sections.length || tracks.length) && !confirm('Your changes to “' + songName + '” aren’t saved. Start a new song anyway?')) return;
      stop(); sections = []; tracks = []; rowMute = new Set(); rowVol = {}; startAt = 0; selPart = null; songId = null; songName = 'Untitled song'; dirty = false; persist(false); render();
    }
    async function open(id) {
      const r = await LoopLibrary.get(id); if (!r || r.kind !== 'song') return;
      if (dirty && (sections.length || tracks.length) && songId !== id && !confirm('Your changes to “' + songName + '” aren’t saved. Open “' + r.name + '” anyway?')) return;
      stop(); startAt = 0; selPart = null; await take(r);
      app.View.show('song');
    }
    saveBtn.addEventListener('click', () => save().catch(e => say(e.message || 'Saving the song didn’t work.', true)));
    nameIn.addEventListener('input', () => { songName = nameIn.value; dirty = true; store.set('song', { id: songId, name: songName, dirty, sections, tracks }); saveBtn.textContent = 'Save'; saveBtn.disabled = !sections.length && !tracks.length; });
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); nameIn.blur(); if (!saveBtn.disabled) saveBtn.click(); } });
    $('song-new').addEventListener('click', newSong);

    /* ---- Song is its own place in the navigation ---- */
    let inputTimer = 0;
    function onView(on) {
      clearInterval(inputTimer);
      if (on) { refreshLoops().then(render); inputTimer = setInterval(paintInput, 1000); } // follow the input connecting elsewhere
    }
    let lastW = 0;
    new ResizeObserver(() => { if (app.View?.is('song') && !playing && timeline.clientWidth !== lastW) { lastW = timeline.clientWidth; render(); } }).observe(timeline);
    paint(); paintSave();
    return { stop, open, onView, noteOn, noteOff, playing: () => playing, recording: () => Boolean(rec),
      sections: () => sections.map(s => ({ ...s })), currentId: () => songId, partTracks,
      // for Export: the song tracks with their audio
      songTracks: () => tracks.filter(t => !t.muted).map(t => ({ ...t, pcm: t.kind === 'audio' ? pcms.get(t.aid) : null })),
      partEnv, trackEnv, trackDur, addPart,
      renamed(id, name) { if (id === songId) { songName = name; persist(false); } },
      refresh: () => refreshLoops().then(render) };
  })();
}
