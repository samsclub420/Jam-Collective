import { $, store } from '../lib/dom.js';
import { app } from './app.js';
import { Engine } from '../audio/engine.js';
import { LoopLibrary } from '../audio/loop-library.js';
import { SOUNDS, TYPES, STYLES, MOODS, MAJOR, MINOR, notesOf } from '../audio/sounds.js';
import { stretchAsync } from '../audio/stretch.js';

/* ================= Sound browser =================
 * A panel beside the song (or the loop in Make). Click a sound to hear it in your key and tempo, in time with whatever
 * is playing; ＋ adds it at the play line, or drag it onto the song. "Yours": your saved loops, and what you recorded
 * or imported in this song. */
const KEYS = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'], CH = 'PV', PV = new Set([CH]);

export function initBrowser() {
  const box = $('sounds'), list = $('snd-list'), note = $('snd-note'), find = $('snd-find'), isSong = () => app.View.is('song');
  let type = 'all', style = '', mood = '', key = 0, major = false, mine = [], job = 0, now = null; // now: the sound you're hearing
  const el = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt !== undefined) n.textContent = txt; return n; };
  const say = (t, err) => { note.textContent = t; note.dataset.err = err ? '1' : '0'; };
  const scale = () => (major ? MAJOR : MINOR), tempo = () => (isSong() ? app.song.bpm() : app.metro.tempo());

  /* ---- what you hear before adding: its own little player, on its own channel ---- */
  function hush() { if (!now) return; clearInterval(now.timer); now.row?.setAttribute('aria-pressed', 'false'); now = null; if (Engine.ctx()) Engine.cut(PV, Engine.ctx().currentTime); }
  async function hear(s, row) {
    const same = now?.id === s.id; hush(); const mineJob = ++job; if (same) return;
    await Engine.unlock(); if (mineJob !== job || box.hidden) return;
    let parts; try { parts = await partsOf(s); } catch (e) { say(e.message || 'That sound can’t be played here.', true); return; }
    if (mineJob !== job || box.hidden || !Engine.ctx()) return;
    const c = Engine.ctx(), sp = 60 / tempo(), once = s.type === 'hits', t0 = c.currentTime + 0.06;
    let zero = t0; // when its first beat falls: on a bar line of what's playing, so it's in time from the first note
    if (!once) { const k = isSong() ? app.song.clock() : app.looper.position() == null ? null : { beat: app.looper.position(), bar: 4 }; if (k) zero = c.currentTime - (k.beat % k.bar) * sp; }
    Engine.setStrip(CH, {}); let cur = (t0 - zero) / sp; const me = now = { id: s.id, row, timer: 0 }; row.setAttribute('aria-pressed', 'true');
    const tick = () => {
      if (now !== me) return; const to = (c.currentTime + (document.hidden ? 1.6 : 0.3) - zero) / sp;
      for (const p of parts) for (let k = Math.max(0, Math.floor(cur / p.beats)); k * p.beats < to; k++) {
        if (once && k) break;
        if (p.buffer) { const b = k * p.beats; if (b >= cur) Engine.bufferAt(p.buffer, zero + b * sp, 0, false, false, p.vol, CH); else if (me.first !== false && b + p.beats > cur) Engine.bufferAt(p.buffer, zero + cur * sp, (cur - b) * sp, false, false, p.vol, CH); continue; }
        for (const e of p.events) { const b = k * p.beats + e.b; if (b < cur - 1e-9 || b >= to) continue; if (e.r === 'drums') Engine.drumAt(e.k, e.n, e.v || 105, zero + b * sp, p.vol, CH); else Engine.synthAt(e.k, e.n, e.v || 105, zero + b * sp, Math.max(0.05, (e.d ?? 0.5) * sp), p.vol, CH); }
      }
      me.first = false; cur = to; if (once && c.currentTime > zero + (s.beats || 1) * sp + 0.3) { clearInterval(me.timer); row.setAttribute('aria-pressed', 'false'); now = null; }
    };
    tick(); me.timer = setInterval(tick, 50);
  }
  async function bufferOf(pcm, sr, bpm) { // a recording, fitted to the tempo you're in
    const x = bpm > 0 && Math.abs(bpm / tempo() - 1) > 0.002 ? await stretchAsync(pcm, sr, bpm / tempo()) : pcm, b = Engine.ctx().createBuffer(1, x.length, sr); b.copyToChannel(x, 0); return b;
  }
  async function partsOf(s) { // → [{ beats, events | buffer, vol }]
    if (s.rec) return [{ beats: Math.max(1, Math.ceil(s.rec.beats)), buffer: await bufferOf(s.rec.pcm, s.rec.sr, s.rec.bpm), vol: 1 }];
    if (!s.loop) return [{ ...notesOf(s, key, scale()), vol: 0.9 }];
    const r = await LoopLibrary.get(s.loop); if (!r) throw new Error('That loop is no longer in your library.');
    const solo = r.tracks.some(t => t.solo), out = [];
    for (const t of r.tracks) {
      if (t.muted || (solo && !t.solo)) continue; const beats = ([1, 2, 4, 8].includes(t.bars) ? Math.min(t.bars, r.bars) : r.bars) * 4, vol = Number.isFinite(t.vol) ? t.vol : 1;
      if (t.kind === 'audio') { const pcm = await LoopLibrary.getAudio(r.id, t.aid).catch(() => null); if (pcm instanceof Float32Array) out.push({ beats, vol, buffer: await bufferOf(pcm, t.sr || 48000, t.bpm || r.audioBpm || r.bpm) }); }
      else { for (const e of t.events || []) if (String(e.k).startsWith('pack:')) { await app.packs?.load(e.k.slice(5)); break; } out.push({ beats, vol, events: t.events || [] }); }
    }
    return out;
  }

  /* ---- putting it in ---- */
  async function add(s, where) { // where: { at, track } from a drop; without it, at the play line
    try {
      if (isSong()) {
        if (app.song.recording()) { say('Finish recording first.', true); return; }
        const at = where?.at ?? null;
        if (s.loop) await app.song.addPartAt(s.loop, at); else if (s.rec) app.song.addTake(s.rec.id, at, where?.track); else app.song.addSound({ name: s.name, bpm: s.bpm, ...notesOf(s, key, scale()), hit: s.type === 'hits' }, at, where?.track);
        say('Added “' + s.name + '”.'); if (now?.id === s.id) hush(); return;
      }
      const lp = app.looper; if (s.loop || s.rec) { say(s.loop ? 'Open saved loops from the Library.' : 'Recordings go into the song: open Song first.', true); return; }
      if (lp.busy()) { say('Finish recording first.', true); return; }
      const x = notesOf(s, key, scale());
      lp.batch(() => {
        if (!lp.layers().length) { lp.setBars([1, 2, 4, 8].find(b => b * 4 >= x.beats) || 8); if (!lp.tempoLocked() && s.bpm) app.metro.set(s.bpm); }
        const L = lp.beats(), ev = []; for (let o = 0; o < (s.type === 'hits' ? 1 : L); o += x.beats) for (const e of x.events) if (o + e.b < L) ev.push({ ...e, b: o + e.b, ...(e.d !== undefined ? { d: Math.min(e.d, L - o - e.b) } : {}) });
        lp.addNotes(ev);
      });
      say('Added “' + s.name + '” to the loop.'); if (now?.id === s.id) hush();
    } catch (e) { say(e.message || 'That couldn’t be added.', true); }
  }

  /* ---- dragging a row onto the song (mouse; on a phone, use ＋) ---- */
  let drag = null;
  function grab(ev, s, row) {
    if (ev.button !== 0 || ev.pointerType === 'touch' || !isSong()) return;
    const d = drag = { s, x: ev.clientX, y: ev.clientY, ghost: null };
    const move = e => {
      if (drag !== d || (!d.ghost && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6)) return;
      if (!d.ghost) { d.ghost = el('div', 'snd-ghost', s.name); document.body.append(d.ghost); document.body.classList.add('snd-dragging'); }
      d.ghost.style.transform = 'translate(' + (e.clientX + 12) + 'px,' + (e.clientY + 10) + 'px)'; d.to = app.song.dropAt(e.clientX, e.clientY, s.rec ? 'audio' : s.loop ? 'loop' : notesOf(s).role, s.type === 'hits'); d.ghost.dataset.ok = String(Boolean(d.to)); d.ghost.textContent = s.name + (d.to ? ' → ' + d.to.text : '');
    };
    const end = e => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end); drag = null; if (!d.ghost) return;
      d.ghost.remove(); document.body.classList.remove('snd-dragging'); app.song.dropAt(null); row.dataset.dragged = '1'; setTimeout(() => { delete row.dataset.dragged; }, 0); if (e.type === 'pointerup' && d.to) add(s, d.to);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
  }

  /* ---- the list ---- */
  async function loadMine() {
    const loops = (await LoopLibrary.list().catch(() => [])).filter(l => l.kind !== 'song').map(l => ({ id: 'l' + l.id, loop: l.id, name: l.name, type: 'mine', sub: 'Saved loop · ' + l.bars + (l.bars === 1 ? ' bar' : ' bars') + ' · ' + l.tracks.length + (l.tracks.length === 1 ? ' track' : ' tracks') }));
    mine = [...(isSong() ? app.song.recordings() : []).map(r => ({ id: 'r' + r.id, rec: r, name: r.name, type: 'mine', sub: 'Recording in this song · ' + Math.round(r.pcm.length / r.sr) + ' s' })), ...loops];
    if (type === 'mine') paint();
  }
  const NAMES = Object.fromEntries(TYPES), LEN = new Map(SOUNDS.map(s => [s.id, notesOf(s).beats / 4]));
  const subOf = s => s.sub || [{ drums: 'Drums', bass: 'Bass', chords: 'Chords', melody: 'Melody', hits: 'Hit' }[s.type], s.style, s.type === 'hits' ? '' : LEN.get(s.id) + (LEN.get(s.id) === 1 ? ' bar' : ' bars')].filter(Boolean).join(' · ');
  function paint() {
    box.querySelectorAll('[data-type]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.type === type)));
    const own = type === 'mine', q = find.value.trim().toLowerCase(); $('snd-filters').hidden = own;
    const rows = own ? mine.filter(s => s.name.toLowerCase().includes(q)) : SOUNDS.filter(s => (type === 'all' || s.type === type) && (!style || s.style === style) && (!mood || s.mood === mood) && (!q || (s.name + ' ' + s.style + ' ' + s.mood + ' ' + NAMES[s.type]).toLowerCase().includes(q)));
    list.replaceChildren(...rows.map(s => {
      const row = el('div', 'snd-row'), b = el('button', 'snd-play'), t = el('span', 'snd-text'), plus = el('button', 'snd-add', '＋'); row.dataset.type = s.type; b.type = plus.type = 'button';
      t.append(el('b', null, s.name), el('small', null, subOf(s))); b.append(el('i', 'snd-ico'), t); b.setAttribute('aria-pressed', String(now?.id === s.id)); b.title = 'Hear it' + (isSong() ? ' · drag it onto the song' : ''); if (now?.id === s.id) now.row = b;
      b.addEventListener('click', () => { if (b.dataset.dragged) return; b.blur(); hear(s, b); }); b.addEventListener('pointerdown', ev => grab(ev, s, b));
      plus.title = isSong() ? 'Add it at the play line' : 'Add it to the loop'; plus.setAttribute('aria-label', 'Add ' + s.name); plus.addEventListener('click', () => { plus.blur(); add(s); });
      row.append(b, plus); return row;
    }));
    if (!rows.length) list.append(el('p', 'note-small', own ? 'Nothing here yet. Loops you save in Make, and anything you record or import into this song, show up here.' : 'Nothing matches. Try fewer filters.'));
  }
  function open(on) {
    if (on === !box.hidden) return; box.hidden = !on; document.body.dataset.sounds = String(on); for (const id of ['arr-sounds', 'make-sounds']) $(id).setAttribute('aria-pressed', String(on));
    if (!on) { job++; hush(); return; }
    key = app.key; major = app.scales.get(app.scale)?.[1].includes(4) && !app.scales.get(app.scale)[1].includes(3); $('snd-key').value = String(key); $('snd-mode').value = major ? 'major' : 'minor';
    say(isSong() ? 'Click to listen. ＋ adds at the play line' + (matchMedia('(pointer:coarse)').matches ? '.' : ', or drag onto the song.') : 'Click to listen. ＋ adds it to your loop.'); paint(); loadMine();
  }
  $('snd-types').append(...TYPES.map(([id, name]) => { const b = el('button', 'action', name); b.type = 'button'; b.dataset.type = id; b.addEventListener('click', () => { type = id; store.set('sndType', id); b.blur(); paint(); if (id === 'mine') loadMine(); }); return b; }));
  if (TYPES.some(t => t[0] === store.get('sndType', 'all'))) type = store.get('sndType', 'all');
  const fill = (id, first, items, set) => { const s = $(id); s.replaceChildren(...[['', first], ...items.map(x => [x, x])].map(([v, n]) => { const o = el('option', null, n); o.value = v; return o; })); s.addEventListener('change', () => { set(s.value); s.blur(); paint(); }); };
  fill('snd-style', 'Any style', STYLES, v => { style = v; }); fill('snd-mood', 'Any mood', MOODS, v => { mood = v; });
  $('snd-key').replaceChildren(...KEYS.map((n, i) => { const o = el('option', null, n); o.value = String(i); return o; }));
  const rekey = () => { key = +$('snd-key').value; major = $('snd-mode').value === 'major'; $('snd-key').blur(); $('snd-mode').blur(); const s = now && SOUNDS.find(x => x.id === now.id), row = now?.row; if (s && row) { hush(); hear(s, row); } };
  $('snd-key').addEventListener('change', rekey); $('snd-mode').addEventListener('change', rekey);
  find.addEventListener('input', paint); find.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') { if (find.value) { find.value = ''; paint(); } else find.blur(); } });
  for (const id of ['arr-sounds', 'make-sounds', 'hero-sounds']) $(id).addEventListener('click', () => { $(id).blur(); open(id === 'hero-sounds' || box.hidden); });
  $('snd-close').addEventListener('click', () => open(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !box.hidden && !document.querySelector('dialog[open],#ask-yes,#ask-text')) { e.preventDefault(); e.stopPropagation(); open(false); } }, true);
  app.browser = { open, toggle: () => open(box.hidden), viewChanged: () => open(false) };
}
