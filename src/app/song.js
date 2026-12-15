import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { LoopLibrary, newId } from '../audio/loop-library.js';
import { app } from './app.js';

/* ================= Song: saved loops arranged into sections, played in order =================
 * A section is { id, loopId, name, reps }: one saved loop, played reps times. Each section keeps its own loop's
 * tempo (audio can't stretch), so the song's length is the sum of its sections. Kept on this device (store 'song').
 */
const NAMES = ['Intro', 'Verse', 'Pre-chorus', 'Chorus', 'Bridge', 'Break', 'Solo', 'Outro'];

export function initSong() {
  app.song = (() => {
    const panel = $('song-panel'), strip = $('song-strip'), playBtn = $('song-play'), pos = $('song-pos');
    const pick = $('song-loop'), nameSel = $('song-name'), addBtn = $('song-add');
    const saved = store.get('song', {}) || {};
    const clean = list => (Array.isArray(list) ? list.filter(s => s && typeof s.loopId === 'string').map(s => ({
      id: String(s.id || newId()), loopId: s.loopId, name: NAMES.includes(s.name) ? s.name : 'Verse', reps: Math.max(1, Math.min(16, s.reps | 0 || 1)) })) : []);
    let sections = clean(saved.sections);
    // The song on screen: saved in Projects as a library record { kind: 'song', sections, tracks: [] } once you tap Save.
    let songId = typeof saved.id === 'string' ? saved.id : null, songName = String(saved.name || 'Untitled song'), dirty = saved.dirty === true;
    const nameIn = $('song-title'), saveBtn = $('song-save');
    let loops = new Map();          // loop id -> saved loop record (from the library)
    let plan = [], total = 0;        // the song laid out in seconds: [{ sec, start, dur, loop, period, beats, buffers }]
    let playing = false, origin = 0, cursor = 0, timer = 0, raf = 0, busy = false;
    const persist = (changed = true) => {
      if (changed) dirty = true;
      store.set('song', { id: songId, name: songName, dirty, sections });
      paintSave();
    };
    function paintSave() {
      if (document.activeElement !== nameIn) nameIn.value = songName;
      saveBtn.textContent = songId && !dirty ? 'Saved' : 'Save';
      saveBtn.disabled = !sections.length || (songId && !dirty);
    }
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const tempoOf = l => (l.tracks.some(t => t.kind === 'audio') && l.audioBpm) || l.bpm || 90;
    const secLen = (s, l) => (l.bars * 4 * 60 / tempoOf(l)) * s.reps;
    const clock = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

    async function refreshLoops() {
      let all = [];
      try { all = await LoopLibrary.list(); } catch {}
      loops = new Map(all.filter(l => l.kind !== 'song').map(l => [l.id, l]));
      // the open song changed elsewhere (another device, or Projects) and has no edits here: take that version
      const mine = songId && all.find(l => l.id === songId);
      if (songId && !mine && !dirty) { songId = null; }
      else if (mine && !dirty && mine.updatedAt !== songAt) { sections = clean(mine.sections); songName = mine.name; songAt = mine.updatedAt; persist(false); }
    }

    /* ---- the arrangement on screen ---- */
    function render() {
      const list = [...loops.values()];
      pick.replaceChildren(...(list.length ? list.map(l => new Option(l.name, l.id)) : [new Option('No saved loops yet', '')]));
      pick.disabled = addBtn.disabled = !list.length;
      let sum = 0;
      const blocks = sections.map((s, i) => {
        const l = loops.get(s.loopId);
        const b = el('div', 'song-block'); b.dataset.i = i;
        if (!l) b.classList.add('missing');
        const dur = l ? secLen(s, l) : 0; sum += dur;
        b.style.flexGrow = String(Math.max(1, l ? l.bars * s.reps : 1));
        const name = el('select', 'song-sec'); name.setAttribute('aria-label', 'Section ' + (i + 1) + ' name');
        for (const n of NAMES) name.add(new Option(n, n));
        name.value = s.name;
        name.addEventListener('change', () => { s.name = name.value; persist(); });
        const meta = el('small', null, l ? l.name + ' · ' + l.bars + (l.bars === 1 ? ' bar' : ' bars') + ' × ' + s.reps : 'This loop was deleted');
        const ctrls = el('div', 'song-ctrls');
        const btn = (txt, label, fn, dis) => { const x = el('button', null, txt); x.type = 'button'; x.setAttribute('aria-label', label); x.disabled = Boolean(dis) || playing; x.addEventListener('click', fn); ctrls.append(x); };
        btn('‹', 'Move ' + s.name + ' earlier', () => move(i, -1), i === 0);
        btn('−', 'Play ' + s.name + ' fewer times', () => setReps(i, s.reps - 1), s.reps <= 1);
        btn('+', 'Play ' + s.name + ' more times', () => setReps(i, s.reps + 1), s.reps >= 16);
        btn('›', 'Move ' + s.name + ' later', () => move(i, 1), i === sections.length - 1);
        btn('×', 'Remove ' + s.name, () => remove(i));
        b.append(name, meta, ctrls);
        return b;
      });
      if (!blocks.length) blocks.push(el('p', 'song-empty', list.length
        ? 'Add sections below. Each one plays a saved loop as many times as you like.'
        : 'Save a few loops first (Projects → Save), then build your song from them here.'));
      strip.replaceChildren(...blocks);
      total = sum;
      playBtn.disabled = !sections.some(s => loops.has(s.loopId));
      pos.textContent = playing ? pos.textContent : sections.length ? sections.length + (sections.length === 1 ? ' section · ' : ' sections · ') + clock(total) : '';
    }
    function move(i, d) { const j = i + d; if (j < 0 || j >= sections.length) return; [sections[i], sections[j]] = [sections[j], sections[i]]; persist(); render(); }
    function setReps(i, n) { sections[i].reps = Math.max(1, Math.min(16, n)); persist(); render(); }
    function remove(i) { sections.splice(i, 1); persist(); render(); }
    addBtn.addEventListener('click', () => {
      if (!pick.value) return;
      sections.push({ id: newId(), loopId: pick.value, name: nameSel.value, reps: 2 });
      const next = NAMES[(NAMES.indexOf(nameSel.value) + 1) % NAMES.length]; nameSel.value = next; // Intro, then Verse, …
      persist(); render();
      strip.scrollLeft = strip.scrollWidth;
    });

    /* ---- playing the song: the same lookahead scheduling as the looper, across sections ---- */
    async function build() {
      const c = Engine.ctx(); plan = []; let t = 0;
      for (const s of sections) {
        const rec = await LoopLibrary.get(s.loopId); if (!rec) continue;
        const buffers = new Map();
        for (const tr of rec.tracks) if (tr.kind === 'audio') {
          const pcm = await LoopLibrary.getAudio(rec.id, tr.aid);
          if (pcm instanceof Float32Array && pcm.length) { const b = c.createBuffer(1, pcm.length, tr.sr || c.sampleRate); b.copyToChannel(pcm, 0); buffers.set(tr.aid, b); }
        }
        const period = 60 / tempoOf(rec), beats = rec.bars * 4, dur = beats * period * s.reps;
        const solo = rec.tracks.some(x => x.solo);
        const tracks = rec.tracks.filter(x => !x.muted && (!solo || x.solo)).map((x, i) => {
          const ch = 'S' + plan.length + ':' + i; Engine.setStrip(ch, x.mix || {}); // each section's tracks keep their mix
          return { ...x, ch };
        });
        plan.push({ sec: s, start: t, dur, rec, period, beats, buffers, tracks });
        t += dur;
      }
      total = t;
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
            if (tr.kind === 'audio') {
              const buf = p.buffers.get(tr.aid);
              if (buf && rs >= from && rs < to) Engine.bufferAt(buf, origin + rs, 0, false, false, g, tr.ch);
              continue;
            }
            for (const e of tr.events) {
              const at = rs + e.b * p.period; if (at < from || at >= to) continue;
              if (e.r === 'drums') Engine.drumAt(e.k, e.n, 105, origin + at, g, tr.ch);
              else Engine.synthAt(e.k, e.n, 105, origin + at, Math.max(0.05, (e.d ?? 0.5) * p.period), g, tr.ch);
            }
          }
        }
      }
      cursor = to;
      if (from >= total) stop();
    }
    function draw() {
      if (!playing) { raf = 0; return; }
      const c = Engine.ctx(), t = Math.max(0, c.currentTime - origin);
      const p = plan.find(x => t >= x.start && t < x.start + x.dur) || plan[plan.length - 1];
      if (p) {
        const bar = Math.floor((t - p.start) / (4 * p.period)) + 1, of = p.rec.bars * p.sec.reps;
        pos.textContent = p.sec.name + ' · bar ' + Math.min(bar, of) + ' of ' + of + ' · ' + clock(t) + ' / ' + clock(total);
        const i = sections.indexOf(p.sec);
        strip.querySelectorAll('.song-block').forEach(b => {
          const now = +b.dataset.i === i;
          b.classList.toggle('now', now);
          if (now) b.style.setProperty('--p', Math.min(1, (t - p.start) / p.dur).toFixed(4));
        });
      }
      raf = requestAnimationFrame(draw);
    }
    async function play() {
      if (busy || playing) return;
      busy = true; playBtn.disabled = true;
      try {
        await Engine.unlock();
        if (app.looper?.state() !== 'stopped') app.looper.togglePlay(); // one thing plays at a time
        await refreshLoops();
        await build();
        for (const p of plan) for (const tr of p.tracks) for (const e of tr.events || []) // load any instrument packs the song uses
          if (e.r === 'synth' && typeof e.k === 'string' && e.k.startsWith('pack:')) app.packs?.load(e.k.slice(5));
        if (!plan.length) return;
        const c = Engine.ctx();
        Engine.setDelayTime(plan[0].period * 0.75);
        origin = c.currentTime + 0.15; cursor = 0; playing = true;
        timer = setInterval(tick, 25); tick();
        if (!raf) raf = requestAnimationFrame(draw);
        update();
      } finally { busy = false; playBtn.disabled = false; }
    }
    function stop() {
      if (!playing) return;
      playing = false; clearInterval(timer); timer = 0; Engine.panic('loop');
      strip.querySelectorAll('.song-block.now').forEach(b => b.classList.remove('now'));
      update(); render();
    }
    function update() {
      playBtn.textContent = playing ? '■ Stop' : '▶ Play song';
      playBtn.setAttribute('aria-pressed', String(playing));
      panel.querySelectorAll('.song-ctrls button').forEach(b => { if (playing) b.disabled = true; });
    }
    playBtn.addEventListener('click', () => (playing ? stop() : play()));
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });

    /* ---- Loop | Song switch at the top of Studio ---- */
    let songAt = 0;
    async function save() {
      const name = String(nameIn.value || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Untitled song';
      const now = Date.now(), old = songId ? await LoopLibrary.get(songId) : null;
      const rec = { v: 1, kind: 'song', id: old ? old.id : newId(), name, createdAt: old ? old.createdAt : now, updatedAt: now,
        bars: 0, bpm: 0, tracks: [], sections: sections.map(s => ({ ...s })) };
      await LoopLibrary.put(rec, new Map());
      songId = rec.id; songName = name; songAt = now; dirty = false; persist(false);
      app.library?.reload(); app.library?.say('Saved the song “' + name + '”.');
    }
    function newSong() {
      if (dirty && sections.length && !confirm('Your changes to “' + songName + '” aren’t saved. Start a new song anyway?')) return;
      stop(); sections = []; songId = null; songName = 'Untitled song'; dirty = false; persist(false); render();
    }
    async function open(id) {
      const rec = await LoopLibrary.get(id); if (!rec || rec.kind !== 'song') return;
      if (dirty && sections.length && songId !== id && !confirm('Your changes to “' + songName + '” aren’t saved. Open “' + rec.name + '” anyway?')) return;
      stop(); sections = clean(rec.sections); songId = rec.id; songName = rec.name; songAt = rec.updatedAt; dirty = false; persist(false);
      app.View.show('looper'); mode('song');
    }
    saveBtn.addEventListener('click', () => save().catch(e => app.library?.say(e.message || 'Saving the song didn’t work.', true)));
    nameIn.addEventListener('input', () => { songName = nameIn.value; dirty = true; store.set('song', { id: songId, name: songName, dirty, sections }); saveBtn.textContent = 'Save'; saveBtn.disabled = !sections.length; });
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); nameIn.blur(); if (!saveBtn.disabled) saveBtn.click(); } });
    $('song-new').addEventListener('click', newSong);

    function mode(m) {
      document.body.dataset.studio = m;
      document.querySelectorAll('#studio-modes [data-mode]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.mode === m)));
      store.set('studioMode', m);
      if (m === 'song') refreshLoops().then(render); else stop();
    }
    document.querySelectorAll('#studio-modes [data-mode]').forEach(b => b.addEventListener('click', () => mode(b.dataset.mode)));
    for (const n of NAMES) nameSel.add(new Option(n, n));
    mode(store.get('studioMode', 'loop') === 'song' ? 'song' : 'loop');
    paintSave();
    return { stop, open, playing: () => playing, sections: () => sections.map(s => ({ ...s })), currentId: () => songId,
      renamed(id, name) { if (id === songId) { songName = name; persist(false); } },
      refresh: () => refreshLoops().then(render) };
  })();
}
