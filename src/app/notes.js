import { tighten, findGrid, gridName } from './tighten.js';
import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { app } from './app.js';
import { writeMidi, readMidi } from '../audio/midi-file.js';

/* ================= Note editor (piano roll) for one loop track =================
 * Time runs left to right in beats (the loop is bars × 4 beats); pitch runs bottom to top.
 * Drum tracks show one row per pad. Tap empty space to add a note (drag to set its length on Keys),
 * drag a note to move it, drag its right edge to stretch it, Delete removes the selected note.
 * Every change goes straight into the loop, so you hear it on the next pass.
 */
const PITCH = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const BLACK = new Set([1, 3, 6, 8, 10]);
const EDGE_MIN = 22; // px: notes at least this wide get stretch handles at both ends
const TOP = 26;      // px: the strip along the top where you mark a section to loop

export function initNotes() {
  const dialog = $('notes-dialog'), scroller = $('notes-scroll'), keys = $('notes-keys'), grid = $('notes-grid');
  // the note names follow the grid up and down (they're beside it, not in it)
  const syncKeys = () => { keys.style.transform = 'translateY(' + -scroller.scrollTop + 'px)'; };
  scroller.addEventListener('scroll', syncKeys, { passive: true });
  const title = $('notes-title'), delBtn = $('notes-del'), info = $('notes-info');
  // Focus stays in this window (on the window itself, not a button): its keys (arrows, D S E, ⌘Z…) keep working, and
  // a button you clicked isn't pressed again by Space. otherOnTop: another window (the sound picker) is over this one.
  dialog.tabIndex = -1;
  const keepFocus = () => { if (dialog.open) dialog.focus({ preventScroll: true }); };
  const otherOnTop = t => { const d = t?.closest?.('dialog'); return Boolean(d && d !== dialog); };
  let layerId = null, events = [], role = 'synth', sound = '', beats = 8, rows = [], sel = null;
  // Step-by-step undo inside the editor: hist holds earlier versions of the notes, base the version last applied.
  let hist = [], fut = [], base = [];
  const copy = list => list.map(e => ({ ...e }));
  // Playing the track while you edit: solo plays just this track; started = this editor started the loop.
  let solo = store.get('notesSolo', true) !== false, started = false, raf = 0;
  let snap = [1, 0.5, 0.25, 0.125, 0, 1 / 3, 1 / 6].find(g => Math.abs(g - +store.get('notesSnap', 0.25)) < 1e-6) ?? 0.25, pxBeat = 72, rowH = 22, drag = null, zoom = 1;
  let range = null; // the section Play loops, in beats ({ a, b }), or null for the whole loop
  // picked: the selected notes (drag a box, Shift-click, ⌘A); sel is the one the panel shows (always among them)
  let picked = new Set();
  // The tool: Draw (click adds a note, drag draws one to any length, or paints drum hits), Select (drag a box), or
  // Erase (every note you tap or drag across goes). Remembered.
  let tool = ['draw', 'select', 'erase'].includes(store.get('notesTool', 'draw')) ? store.get('notesTool', 'draw') : 'draw';
  if (tool === 'erase') tool = 'draw'; // erasing never starts on by itself
  let erasing = false;
  function setTool(t) {
    tool = t; erasing = t === 'erase'; if (t !== 'erase') store.set('notesTool', t);
    grid.classList.toggle('erasing', erasing); grid.dataset.tool = t;
    dialog.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tool === t)));
    info.textContent = t === 'erase' ? 'Erase: tap or drag across notes to remove them. Esc (or Draw) when you’re done.' : t === 'select' ? 'Select: drag a box around notes, then move, stretch or change them together.' : 'Draw: click to add a note, drag to draw a longer one' + (role === 'drums' ? ' (drums: drag to paint hits).' : '.');
  }
  const setErase = on => setTool(on ? 'erase' : 'draw');
  dialog.querySelectorAll('[data-tool]').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
  function eraseAt(x, y) {
    const hit = document.elementFromPoint(x, y)?.closest?.('.nn'); if (!hit || !grid.contains(hit)) return;
    const e = events[+hit.dataset.i]; if (!e) return;
    events = events.filter(o => o !== e); picked.delete(e); sel = null; commit(); render(); // each note erased is saved (and undoable) at once
  }
  const chosen = () => events.filter(e => picked.has(e));
  function pickOnly(e) { picked = new Set(e ? [e] : []); sel = e ? events.indexOf(e) : null; }
  let step = [1, 0.5, 0.25, 0.125, 0.0625, 0.01].includes(+store.get('noteStep', 0.125)) ? +store.get('noteStep', 0.125) : 0.125;
  // How long new notes are, in beats: the last length you picked or stretched to (a quarter note to start).
  let lastLen = +store.get('noteLen', 1) > 0.04 && +store.get('noteLen', 1) <= 16 ? +store.get('noteLen', 1) : 1;
  // New notes: one grid step, a fixed length, or the last length you used (stretched to or picked)
  let lenMode = ['grid', 'last', '0.25', '0.5', '1', '2', '4'].includes(String(store.get('notesLenMode', 'last'))) ? String(store.get('notesLenMode', 'last')) : 'last';
  const newLen = () => (lenMode === 'grid' ? (snap || 0.25) : lenMode === 'last' ? lastLen : +lenMode);
  const setLast = d => { lastLen = d; store.set('noteLen', d); };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const label = n => PITCH[n % 12] + (Math.floor(n / 12) - 1);
  const q = x => snap ? Math.round(x / snap) * snap : Math.round(x * 100) / 100;
  const r4 = x => +x.toFixed(4);
  const rowOf = n => rows.indexOf(n);
  const velOf = e => (e.v > 0 ? e.v : 105); // how hard a note is played (1–127; none saved = 105)
  const setVel = (e, v) => { const x = Math.max(1, Math.min(127, Math.round(v))); if (x === 105) delete e.v; else e.v = x; };

  // The zoom is measured once when the editor opens (and when the window really changes size), never while
  // you edit: a scrollbar appearing must not shift every note.
  let measuredW = 0;
  const basePx = () => (matchMedia('(max-width:899px)').matches ? 52 : Math.max(56, Math.min(180, (measuredW - 24) / beats)));
  function measure() {
    const phone = matchMedia('(max-width:899px)').matches;
    measuredW = scroller.clientWidth;
    pxBeat = basePx() * zoom; // short loops fill the width
    // drums: all 16 pads fit the height when they can; keys: piano rows
    rowH = role === 'drums' ? Math.max(phone ? 30 : 24, Math.min(40, Math.floor((scroller.clientHeight - TOP - 2) / 16))) : (phone ? 24 : 21);
  }
  const fitZoom = () => Math.max(0.25, Math.min(16, (measuredW - 8) / beats / basePx()));
  const layout = () => {};
  const barLen = () => ext?.bar?.() || 4; // beats in a bar (a song may be in 3/4, 7/8…; Make is in 4/4)
  function rowsFor() {
    if (role === 'drums') return Array.from({ length: 16 }, (_, i) => 15 - i); // pad 16 at the top, the kick at the bottom
    const ns = events.map(e => e.n);
    const lo = Math.max(0, Math.min(48, ...ns.map(n => n - 7))), hi = Math.min(127, Math.max(84, ...ns.map(n => n + 7)));
    return Array.from({ length: hi - lo + 1 }, (_, i) => hi - i);
  }
  // the notes of the song's key and scale (shaded in the grid, so you see which rows fit)
  const inScale = () => new Set((app.scales?.get(app.scale)?.[1] || [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]).map(i => (i + app.key) % 12));
  const drumNames = () => (app.catalogs.drums.find(k => k.id === sound) || app.catalogs.drums[0]).labels;

  /* ---- The other tracks as guides: where their notes and hits fall, so this one can be timed to them ---- */
  let guidesOn = store.get('notesGuides', true) !== false, guides = [], hotGuide = null;
  function readGuides() { guides = guidesOn ? allGuides() : []; }
  function allGuides() { // (Tighten reads these whether or not they're shown)
    if (layerId == null) return [];
    if (ext) return ext.guides?.(beats) || []; // a song block: the other tracks' notes over the same bars
    const L = app.looper.beats(), at = new Map(); // position -> 'drums' | 'synth' | 'both'
    for (const l of app.looper.layers()) {
      if (l.id === layerId || l.kind === 'audio' || !l.events.length) continue;
      const T = (app.looper.barsOf?.(l.id) || L / 4) * 4;
      for (let o = 0; o < L - 1e-6; o += T) for (const e of l.events) {
        const p = +(((e.b + o) % beats + beats) % beats).toFixed(4), k = e.r === 'drums' ? 'drums' : 'synth', was = at.get(p);
        at.set(p, was && was !== k ? 'both' : k);
      }
    }
    return [...at.entries()].map(([b, k]) => ({ b, k })).sort((a, c) => a.b - c.b);
  }
  // within ~10 px of another track's note: land exactly on it (hold Option/Alt for none)
  function magnet(x, ev) {
    if (!guides.length || ev?.altKey) return null;
    const M = Math.max(0.03, 10 / pxBeat); let best = null;
    for (const g of guides) { const d = Math.abs(g.b - x); if (d <= M && (!best || d < Math.abs(best - x))) best = g.b; }
    return best;
  }
  // While dragging, the grid is redrawn at most once a frame (each redraw rebuilds every note: doing it on every
  // mouse move is what made dragging lag)
  let rq = 0;
  const renderSoon = () => { if (!rq) rq = requestAnimationFrame(() => { rq = 0; render(); }); };
  function render() {
    if (rq) { cancelAnimationFrame(rq); rq = 0; }
    layout();
    const W = beats * pxBeat, H = rows.length * rowH + TOP;
    grid.style.width = W + 'px'; grid.style.height = H + 'px'; grid.style.setProperty('--top', TOP + 'px');
    keys.style.paddingTop = TOP + 'px'; keys.parentElement.style.setProperty('--top', TOP + 'px');
    grid.style.setProperty('--beat', pxBeat + 'px'); grid.style.setProperty('--bars', pxBeat * barLen() + 'px'); grid.style.setProperty('--row', rowH + 'px');
    keys.style.height = H + 'px'; keys.style.boxSizing = 'border-box';
    const names = role === 'drums' ? drumNames() : null, sc = role !== 'drums' ? inScale() : null;
    dialog.dataset.role = role === 'drums' ? 'drums' : 'keys';
    keys.replaceChildren(...rows.map(n => {
      const k = el('div', 'nk' + (role !== 'drums' && BLACK.has(n % 12) ? ' black' : '') + (role !== 'drums' && n % 12 === 0 ? ' c' : '') + (sc && sc.has(n % 12) ? ' in' : ''), role === 'drums' ? names[n] : label(n));
      k.style.height = rowH + 'px'; k.dataset.n = n; k.title = role === 'drums' ? names[n] + ' · click to hear it' : label(n) + (sc && sc.has(n % 12) ? ' · in the key' : '') + ' · click to hear it';
      return k;
    }));
    const shade = el('div', 'notes-rows');
    // the other tracks: a faint line through the grid at each of their notes, and a tick on the strip (drums warm, notes cool)
    if (guides.length) {
      const gl = el('div', 'notes-guides');
      for (const g of guides) {
        const ln = el('i', 'ng-line ' + g.k + (hotGuide !== null && Math.abs(hotGuide - g.b) < 1e-4 ? ' hot' : '')); ln.style.left = g.b * pxBeat + 'px'; gl.append(ln);
        const tk = el('b', 'ng-tick ' + g.k); tk.style.left = g.b * pxBeat + 'px'; gl.append(tk);
      }
      shade.append(gl);
    }
    // keys: rows outside the song's key are darker, so the ones that fit stand out (and every C has a line)
    if (role !== 'drums') rows.forEach((n, i) => {
      if (!sc.has(n % 12)) { const r = el('i'); r.style.top = TOP + i * rowH + 'px'; r.style.height = rowH + 'px'; shade.append(r); }
      if (n % 12 === 0) { const c = el('i', 'c-line'); c.style.top = TOP + (i + 1) * rowH - 1 + 'px'; shade.append(c); }
    });
    // The strip on top: bar numbers, and the section Play loops (drag across it to mark one)
    const bars = el('div', 'notes-ruler'); bars.id = 'notes-ruler';
    bars.title = 'Drag across here to loop just this part. Click to loop one bar from there.';
    const B = barLen(); for (let k = 0, b = 0; b < beats - 1e-6; b = ++k * (B % 1 ? 0.5 : 1)) { const on = Math.abs(b / B - Math.round(b / B)) < 1e-6, t = el('span', on ? null : 'beat', on ? String(Math.round(b / B) + 1) : '·'); t.style.left = b * pxBeat + 'px'; bars.append(t); }
    let band = null;
    if (range) {
      const s = el('div', 'nr-sel'); s.style.left = range.a * pxBeat + 'px'; s.style.width = (range.b - range.a) * pxBeat + 'px';
      const x = el('button', 'nr-x', '×'); x.type = 'button'; x.title = 'Loop the whole thing again'; x.setAttribute('aria-label', 'Loop the whole thing again');
      s.append(el('i', 'nr-edge a'), el('i', 'nr-edge b'), x); bars.append(s);
      band = el('div', 'notes-range'); band.style.left = range.a * pxBeat + 'px'; band.style.width = (range.b - range.a) * pxBeat + 'px';
    }
    picked = new Set([...picked].filter(e => events.includes(e)));
    if (sel != null && events[sel] && !picked.has(events[sel])) picked.add(events[sel]);
    if (sel != null && !events[sel]) sel = null;
    if (sel == null && picked.size) sel = events.indexOf(chosen()[0]);
    const notes = events.map((e, i) => {
      const d = role === 'drums' ? Math.max(snap || 0.25, 0.25) : (e.d ?? 0.5);
      const r = rowOf(e.n); if (r < 0) return null;
      const n = el('div', 'nn' + (picked.has(e) ? ' sel' : '') + (sel === i && picked.size > 1 ? ' lead' : ''));
      n.dataset.i = i;
      n.style.left = e.b * pxBeat + 'px'; n.style.top = TOP + r * rowH + 1 + 'px';
      const wpx = Math.max(8, d * pxBeat - 2);
      n.style.width = wpx + 'px'; n.style.height = rowH - 2 + 'px';
      n.style.opacity = String(0.42 + 0.58 * velOf(e) / 127); // softer notes are fainter
      if (role !== 'drums' && wpx >= EDGE_MIN) n.append(el('i', 'nn-edge'), el('i', 'nn-edge nn-head')); // a handle at each end; tiny notes are all for moving
      return n;
    }).filter(Boolean);
    const ph = el('div', 'notes-ph'); ph.id = 'notes-ph';
    const st = scroller.scrollTop, sl = scroller.scrollLeft; // redrawing must never move what you're looking at
    grid.replaceChildren(bars, shade, ...(band ? [band] : []), ...notes, ph);
    placeHead();
    scroller.scrollTop = st; scroller.scrollLeft = sl; syncKeys();
    $('notes-dup').disabled = !picked.size && !(range && events.some(e => e.b >= range.a && e.b < range.b));
    $('notes-dup').textContent = picked.size > 1 ? 'Duplicate ' + picked.size : picked.size ? 'Duplicate note' : range ? 'Duplicate section' : 'Duplicate';
    delBtn.disabled = !picked.size;
    delBtn.textContent = picked.size > 1 ? 'Delete ' + picked.size : 'Delete';
    // Length: the selected notes' length, or the length for new notes
    $('notes-len').hidden = role === 'drums'; $('notes-transpose').hidden = role === 'drums'; $('notes-stamp-f').hidden = role === 'drums';
    const ls = $('notes-len-sel');
    if (picked.size) { const d0 = chosen()[0].d ?? 0.5, same = chosen().every(e => Math.abs((e.d ?? 0.5) - d0) < 1e-6), m = same ? ['0.25', '0.5', '1', '2', '4'].find(v => Math.abs(+v - d0) < 1e-6) : null; ls.value = m || ''; if (!m) ls.selectedIndex = -1; }
    else ls.value = lenMode;
    $('notes-len-label').textContent = picked.size > 1 ? 'These notes' : picked.size ? 'This note' : 'New notes';
    if (!drag) info.textContent = events.length + (events.length === 1 ? ' note' : ' notes') + ' · ' + +(beats / barLen()).toFixed(2) + (beats === barLen() ? ' bar' : ' bars');
    paintVel();
    paintInspect();
  }
  /* ---- Velocity: a bar under each note, as tall as it's played hard. Drag one (or across several) to set it. ---- */
  const velWrap = $('notes-vel-wrap'), velLane = $('notes-vel'), lh = () => velLane.clientHeight || 64;
  function paintVel() {
    velLane.style.width = beats * pxBeat + 'px';
    velLane.replaceChildren(...events.map((e, i) => {
      const b = el('i', 'nv-bar' + (picked.has(e) ? ' sel' : '')); b.dataset.i = i;
      b.style.left = e.b * pxBeat + 'px'; b.style.height = Math.max(3, velOf(e) / 127 * (lh() - 8)) + 'px';
      return b;
    }));
    syncVel();
  }
  const syncVel = () => { velLane.style.transform = 'translateX(' + -scroller.scrollLeft + 'px)'; };
  scroller.addEventListener('scroll', syncVel, { passive: true });
  let velDrag = null;
  function velAt(ev) {
    const r = velLane.getBoundingClientRect(), x = (ev.clientX - r.left) / pxBeat, v = (1 - (ev.clientY - r.top - 4) / (lh() - 8)) * 127;
    const tol = Math.max(0.03, 7 / pxBeat), near = events.filter(e => Math.abs(e.b - x) <= tol);
    const mine = near.filter(e => picked.has(e)), list = picked.size ? mine : near; // with a selection, only those
    if (!list.length) return;
    list.forEach(e => setVel(e, v)); velDrag.changed = true;
    velDrag.last = list[0]; info.textContent = 'Velocity ' + velOf(list[0]) + (list.length > 1 ? ' · ' + list.length + ' notes' : ''); paintVel(); renderSoon();
  }
  velWrap.querySelector('.nv-scroll').addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return; ev.preventDefault();
    velDrag = { changed: false, last: null }; try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch {}
    velAt(ev);
  });
  velWrap.querySelector('.nv-scroll').addEventListener('pointermove', ev => { if (velDrag) velAt(ev); });
  const velEnd = () => { if (!velDrag) return; const d = velDrag; velDrag = null; if (d.changed) { commit(); if (d.last) hear(d.last); render(); } };
  velWrap.querySelector('.nv-scroll').addEventListener('pointerup', velEnd);
  velWrap.querySelector('.nv-scroll').addEventListener('pointercancel', velEnd);

  /* ---- Fine-tuning: exact numbers for the selected note, and steps you choose ---- */
  const fmt = x => String(+x.toFixed(3));
  function paintInspect() {
    const list = chosen(), many = list.length > 1, e = list[0] || null, on = Boolean(e);
    $('notes-inspect').dataset.on = String(on);
    $('ni-hint').textContent = many ? list.length + ' notes selected' : on ? 'Bar ' + (Math.floor(e.b / barLen() + 1e-9) + 1) + ' · beat ' + fmt((e.b % barLen()) + 1) : 'Select a note';
    $('ni-hint').title = 'Start and Length are counted in beats (4 beats to a bar)';
    $('ni-d-wrap').hidden = role === 'drums';
    $('ni-n-label').textContent = role === 'drums' ? 'Sound' : 'Pitch';
    $('notes-inspect').querySelectorAll('.ni-step, input').forEach(x => { x.disabled = !on; });
    if (document.activeElement !== $('ni-b')) $('ni-b').value = on ? fmt(e.b + 1) : '';
    const same = on && list.every(x => Math.abs((x.d ?? 0.5) - (e.d ?? 0.5)) < 1e-6);
    if (document.activeElement !== $('ni-d')) { $('ni-d').value = on && role !== 'drums' && same ? fmt(e.d ?? 0.5) : ''; $('ni-d').placeholder = on && !same ? 'mixed' : ''; }
    const sameV = on && list.every(x => velOf(x) === velOf(e));
    if (document.activeElement !== $('ni-v')) { $('ni-v').value = on && sameV ? String(velOf(e)) : ''; $('ni-v').placeholder = on && !sameV ? 'mixed' : ''; }
    $('ni-n').textContent = !on ? '—' : many ? (role === 'drums' ? list.length + ' sounds' : label(Math.min(...list.map(x => x.n))) + '–' + label(Math.max(...list.map(x => x.n)))) : (role === 'drums' ? drumNames()[e.n] : label(e.n));
    $('ni-tight').textContent = many ? 'Tighten these' : on ? 'Tighten this one' : 'Tighten timing';
  }
  // Change the selected note and keep it selected (it may move in the list when the notes are re-sorted)
  function change(fn) {
    const list = chosen(); if (!list.length) return;
    const lead = events[sel] && picked.has(events[sel]) ? events[sel] : list[0], n0 = lead.n;
    fn(list);
    for (const e of list) {
      e.b = +Math.max(0, Math.min(beats - 0.01, e.b)).toFixed(4);
      if (role !== 'drums') e.d = +Math.max(0.01, Math.min(beats - e.b, e.d ?? 0.5)).toFixed(4);
    }
    if (role !== 'drums' && list.some(e => rowOf(e.n) < 0)) rows = rowsFor();
    events.sort((a, c) => a.b - c.b || a.n - c.n); sel = events.indexOf(lead);
    if (lead.n !== n0) hear(lead);
    commit(); render(); reveal(lead);
  }
  function nudge(what, dir, big) {
    change(list => {
      if (what === 'b') { // the group moves together and stops at the loop's edges
        let s = dir * step;
        s = Math.max(s, -Math.min(...list.map(e => e.b)));
        s = Math.min(s, beats - Math.max(...list.map(e => e.b + (role === 'drums' ? 0.01 : (e.d ?? 0.5)))));
        list.forEach(e => { e.b += s; });
      } else if (what === 'd') list.forEach(e => { e.d = Math.max(0.01, (e.d ?? 0.5) + dir * step); });
      else if (what === 'v') list.forEach(e => setVel(e, velOf(e) + dir * (big ? 1 : 8))); // ⇧: one at a time
      else { // pitch: a semitone (an octave with Shift); drums: the next pad
        const lim = role === 'drums' ? 15 : 127, s = dir * (big && role !== 'drums' ? 12 : 1);
        if (list.every(e => e.n + s >= 0 && e.n + s <= lim)) list.forEach(e => { e.n += s; });
      }
    });
  }
  function reveal(e) { // keep the note you're adjusting in view
    const x = e.b * pxBeat, y = TOP + rowOf(e.n) * rowH;
    if (x < scroller.scrollLeft + 40 || x > scroller.scrollLeft + scroller.clientWidth - 80) scroller.scrollLeft = Math.max(0, x - scroller.clientWidth / 3);
    if (y < scroller.scrollTop + 10 || y > scroller.scrollTop + scroller.clientHeight - 40) scroller.scrollTop = Math.max(0, y - scroller.clientHeight / 2);
  }
  $('notes-inspect').querySelectorAll('.ni-step').forEach(b => {
    b.addEventListener('mousedown', ev => ev.preventDefault());
    b.addEventListener('click', ev => nudge(b.dataset.ni, +b.dataset.dir, ev.shiftKey));
  });
  const typed = (id, fn) => {
    const inp = $(id);
    const go = () => { const v = parseFloat(String(inp.value).replace(',', '.')); if (Number.isFinite(v)) change(e => fn(e, v)); else paintInspect(); };
    inp.addEventListener('change', go);
    inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); go(); inp.blur(); } if (ev.key === 'Escape') { ev.stopPropagation(); inp.blur(); paintInspect(); } });
  };
  typed('ni-b', (list, v) => { const s = (v - 1) - Math.min(...list.map(e => e.b)); list.forEach(e => { e.b += s; }); }); // the first one starts there, the rest keep their spacing
  typed('ni-d', (list, v) => { list.forEach(e => { e.d = v; }); });
  typed('ni-v', (list, v) => { list.forEach(e => setVel(e, v)); });
  $('ni-step').value = String(step);
  $('ni-step').addEventListener('change', () => { step = +$('ni-step').value; store.set('noteStep', step); });
  // Tighten timing: reads the whole track (every bar) to find the grid it was played to and how early or late you sat,
  // then puts every start on that grid, joins doubled notes, and sets clean lengths (see tighten.js).
  // With notes selected, just those (on the grid the whole track was played to).
  $('ni-tight').addEventListener('click', () => {
    if (!events.length) return;
    const only = picked.size ? chosen() : null, list = only ? only.slice() : events.slice();
    const res = tighten(list, { beats, grid: only ? findGrid(events.map(e => e.b)).grid : 0, drums: role === 'drums', guides: allGuides() });
    events = only ? [...events.filter(e => !picked.has(e)), ...list] : list;
    events.sort((a, c) => a.b - c.b || a.n - c.n);
    picked = new Set(only ? list : []); sel = only && list.length ? events.indexOf(list[0]) : null;
    if (res.moved || res.merged) commit();
    render();
    const feel = gridName(res.grid) + (res.swing ? ' with a ' + Math.round(res.swing * 100) + '% swing' + (res.band ? ', the same as the other tracks' : '') : '');
    const bits = [];
    if (res.locked) bits.push(res.locked + (res.locked === 1 ? ' note' : ' notes') + ' locked to the drums');
    if (res.merged) bits.push(res.merged + ' doubled ' + (res.merged === 1 ? 'note' : 'notes') + ' joined');
    if (role !== 'drums') bits.push('lengths cleaned up' + (res.style ? ', ' + res.style + ' like you play them' : '') + ', chords ending together');
    if (Math.abs(res.offset) > 0.02) bits.push('you were a little ' + (res.offset > 0 ? 'late' : 'early') + ', evened out');
    const kept = res.kept ? ' The ' + res.kept + (res.kept === 1 ? ' note you placed' : ' notes you placed') + ' stayed put and set the model.' : '';
    info.textContent = res.moved || res.merged
      ? 'In time on ' + feel + ': ' + res.moved + (res.moved === 1 ? ' note' : ' notes') + ' tightened' + (bits.length ? '; ' + bits.join('; ') : '') + '.' + kept + ' ⌘Z undoes it.'
      : 'Already in time on ' + feel + '.' + kept;
  });
  // Zoom: − / + buttons, ⌘= ⌘−, or pinch on the trackpad; the beat under the pointer stays put
  function setZoom(z, clientX) {
    const nz = Math.max(0.25, Math.min(16, z)); if (Math.abs(nz - zoom) < 1e-4) return;
    const gr = grid.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
    const x = clientX ?? (Math.max(gr.left, sr.left) + Math.min(gr.right, sr.right)) / 2, b = (x - gr.left) / pxBeat;
    zoom = nz; measure(); render();
    scroller.scrollLeft = Math.max(0, scroller.scrollLeft + (grid.getBoundingClientRect().left + b * pxBeat) - x);
  }
  { // pinch: while your fingers move, the notes stretch (nothing is rebuilt, so the browser keeps sending the pinch); sharp again when you let go
    const PINCH_WHEEL = 0.022, PINCH_GAIN = 2; // spread your fingers twice as far apart → 4× zoom, bring them back → back where you were
    let pz = null, idle = 0, rq = 0, lastX = null;
    scroller.addEventListener('pointermove', ev => { lastX = ev.clientX; }, { passive: true });
    const clampF = f => Math.max(0.25, Math.min(16, pz.z0 * f)) / pz.z0;
    function begin(x) {
      if (pz) return;
      const gr = grid.getBoundingClientRect();
      pz = { z0: zoom, f: 1, x: x ?? lastX ?? gr.left + 100, left: gr.left, gesture: false, gf: 1 };
      grid.classList.add('pinching');
    }
    function frame() { rq = 0; if (!pz) return; grid.style.transformOrigin = (pz.x - pz.left) + 'px 0'; grid.style.transform = 'scaleX(' + clampF(pz.f) + ')'; }
    function end() {
      clearTimeout(idle); if (!pz) return;
      const f = clampF(pz.f), x = pz.x, z0 = pz.z0; pz = null;
      grid.style.transform = ''; grid.style.transformOrigin = ''; grid.classList.remove('pinching');
      setZoom(z0 * f, x);
    }
    const moved = () => { clearTimeout(idle); idle = setTimeout(end, 250); if (!rq) rq = requestAnimationFrame(frame); };
    scroller.addEventListener('wheel', ev => {
      if (!ev.ctrlKey) return; ev.preventDefault();
      begin(ev.clientX); if (pz.gesture) return;
      pz.f *= Math.exp(-ev.deltaY * PINCH_WHEEL); moved();
    }, { passive: false });
    scroller.addEventListener('gesturestart', ev => { ev.preventDefault(); begin(ev.clientX); pz.gesture = true; pz.gf = pz.f; });
    scroller.addEventListener('gesturechange', ev => { ev.preventDefault(); if (!pz) { begin(ev.clientX); pz.gesture = true; } pz.f = pz.gf * Math.pow(ev.scale, PINCH_GAIN); moved(); });
    scroller.addEventListener('gestureend', ev => { ev.preventDefault(); end(); });
    dialog.addEventListener('keydown', ev => {
      if (!(ev.metaKey || ev.ctrlKey) || ev.altKey || !['=', '+', '-', '_'].includes(ev.key)) return;
      ev.preventDefault(); ev.stopPropagation(); setZoom(zoom * (ev.key === '-' || ev.key === '_' ? 1 / 1.5 : 1.5));
    });
  }
  $('ni-zin').addEventListener('click', () => setZoom(zoom * 1.5));
  $('ni-zout').addEventListener('click', () => setZoom(zoom / 1.5));
  $('ni-zfit').addEventListener('click', () => { setZoom(fitZoom()); scroller.scrollLeft = 0; });
  ['ni-zin', 'ni-zout', 'ni-zfit', 'ni-tight'].forEach(id => $(id).addEventListener('mousedown', ev => ev.preventDefault()));
  // Transpose: the selected notes (or all of them) up or down; they stay selected
  dialog.querySelectorAll('[data-tr]').forEach(b => {
    b.addEventListener('mousedown', ev => ev.preventDefault());
    b.addEventListener('click', () => {
      const d = +b.dataset.tr, list = picked.size ? chosen() : events.slice(); if (!list.length) return;
      if (!list.every(e => e.n + d >= 0 && e.n + d <= 127)) { info.textContent = 'That would go past the lowest or highest note.'; return; }
      list.forEach(e => { e.n += d; }); rows = rowsFor(); hear(list[0]); commit(); render(); reveal(list[0]);
      info.textContent = (picked.size ? 'Moved ' + list.length + (list.length === 1 ? ' note ' : ' notes ') : 'Moved every note ') + (d > 0 ? 'up ' : 'down ') + (Math.abs(d) === 12 ? 'an octave' : 'a semitone') + ' · ⌘Z undoes';
    });
  });
  // the note names (or drum names) beside the grid: click one to hear it
  keys.parentElement.addEventListener('pointerdown', ev => {
    const k = ev.target.closest('.nk'); if (!k) return;
    Engine.unlock(); hear({ n: +k.dataset.n, k: sound, r: role });
    k.classList.add('hit'); setTimeout(() => k.classList.remove('hit'), 160);
  });

  // Play a note so you hear what you placed. Each preview stops the pitch it started (the note may have moved on since).
  function hear(e) {
    if (Engine.state() !== 'running') return;
    if (role === 'drums') { Engine.drumOn(e.k || sound, e.n, velOf(e)); return; }
    const n = e.n;
    Engine.synthOn(e.k || sound, n, velOf(e)); setTimeout(() => Engine.synthOff(n), 220);
  }
  // ext: editing a block of notes in a song instead of a loop track ({ name, events, beats, role, sound, onChange, onClose, toggle, playing, position })
  let ext = null;
  function apply() { if (ext) ext.onChange(copy(events)); else app.looper.setLayerEvents(layerId, copy(events)); paintHist(); }
  // each step remembers the notes and the track's length (so undoing a length change brings the length back too)
  let baseBeats = 8;
  function commit() { hist.push({ ev: base, beats: baseBeats }); if (hist.length > 80) hist.shift(); fut = []; base = copy(events); baseBeats = beats; apply(); }
  function goStep(st) {
    events = st.ev; base = copy(events); sel = null; picked.clear();
    if (st.beats !== beats) { beats = st.beats; if (ext) ext.setLength?.(beats); else app.looper.setLayerLength(layerId, beats / 4); measure(); paintTBars(); }
    baseBeats = beats; apply(); syncSound(); render();
  }
  function undo() { if (!hist.length) return; fut.push({ ev: copy(events), beats }); goStep(hist.pop()); }
  function redo() { if (!fut.length) return; hist.push({ ev: copy(events), beats }); goStep(fut.pop()); }
  function syncSound() { if (events[0] && events[0].k !== sound) { sound = events[0].k; paintInst(); title.textContent = ext ? ext.name : app.looper.layerById(layerId)?.name || soundName(sound); } }
  function paintHist() { $('notes-undo').disabled = !hist.length; $('notes-redo').disabled = !fut.length; }

  // ---- play this track on its own (or the whole loop), with a playhead over the notes
  let painted = '';
  function paintPlay() { // runs every frame: touches the buttons only when something changed
    const on = ext ? Boolean(ext.playing?.()) : app.looper.state() !== 'stopped';
    if (painted === on + '|' + solo + '|' + Boolean(ext)) return; painted = on + '|' + solo + '|' + Boolean(ext);
    $('notes-play').textContent = on ? '■ Stop' : '▶ Play'; $('notes-play').setAttribute('aria-pressed', String(on));
    $('notes-solo').setAttribute('aria-pressed', String(solo));
    $('notes-solo').textContent = ext ? (solo ? 'Just this block' : 'With the song') : solo ? 'This track only' : 'With the whole loop';
    $('notes-solo').title = ext ? (solo ? 'Plays just this block, over and over. Click to hear it with the rest of the song.' : 'Plays the song from this block. Click to hear just this block.')
      : solo ? 'Playing just this track. Click to hear it with the rest of the loop.' : 'Playing this track with the rest of the loop. Click to hear just this track.';
  }
  function frame() {
    if (!dialog.open) { raf = 0; return; }
    raf = requestAnimationFrame(frame);
    placeHead(true);
    paintPlay();
  }
  // The playhead is always on screen: where it's playing, or (stopped) where Play will start. The view follows it.
  // The cursor: where the mouse is over the grid (on the grid). Paste lands there; stopped, the play line follows it and Play starts there.
  let cursorBeat = null;
  function placeHead(follow) {
    const ph = $('notes-ph'); if (!ph) return;
    const p0 = ext ? (ext.position?.() ?? null) : app.looper.position(), p = p0 == null ? null : p0 % beats; // a shorter track repeats: show where in it
    const stopped = ext ? !ext.playing?.() : app.looper.state() === 'stopped';
    const idle = p == null || stopped, at = idle ? (range ? range.a : 0) : p; // stopped: where Play starts (the beginning, or the section)
    ph.classList.toggle('idle', idle); ph.style.left = at * pxBeat + 'px';
    if (follow && !idle && !drag) {
      const x = at * pxBeat, L = scroller.scrollLeft, w = scroller.clientWidth - 64;
      if (x < L || x > L + w - 30) scroller.scrollLeft = Math.max(0, x - 40);
    }
  }
  function setRange(r) {
    range = r;
    if (ext) ext.setRange?.(r); else app.looper.setRange(r);
    render();
    info.textContent = r ? 'Looping ' + (r.b - r.a === 1 && r.a % 1 === 0 ? 'beat ' + fmt(r.a + 1) : 'beats ' + fmt(r.a + 1) + '–' + fmt(r.b)) + ' · × on the strip plays the whole ' + (ext ? 'block' : 'loop') : events.length + (events.length === 1 ? ' note' : ' notes') + ' · whole ' + (ext ? 'block' : 'loop');
  }
  // Play: from the beginning (or the marked section's start), never from wherever the mouse happened to be
  const isPlaying = () => (ext ? Boolean(ext.playing?.()) : app.looper.state() !== 'stopped');
  function startPlay() {
    if (ext) { ext.toggle?.(solo, { range, from: 0 }); return; } // in a song: just this block (looping) or the song from it
    app.looper.audition(layerId, solo); app.looper.setRange(range); app.looper.playFrom(0); started = true;
  }
  function stopPlay() { if (ext) { if (ext.playing?.()) ext.toggle?.(solo, { range, from: 0 }); } else if (app.looper.state() !== 'stopped') { app.looper.togglePlay(); started = false; } }
  $('notes-play').addEventListener('click', async () => {
    await Engine.unlock();
    if (isPlaying()) stopPlay(); else startPlay();
    paintPlay();
  });
  // ⏮ (or Enter / Home): back to the start; if it's playing it carries straight on from there
  async function restartPlay() {
    await Engine.unlock();
    const was = isPlaying();
    if (was) { stopPlay(); await new Promise(r => setTimeout(r, 30)); startPlay(); }
    placeHead(false); scroller.scrollLeft = range ? Math.max(0, range.a * pxBeat - 40) : 0; paintPlay();
    info.textContent = was ? 'From the top' + (range ? ' of the section' : '') : 'Back to the start · Space plays';
  }
  $('notes-restart').addEventListener('click', restartPlay);
  $('notes-restart').addEventListener('mousedown', ev => ev.preventDefault());
  window.addEventListener('keydown', ev => {
    if (!dialog.open || !(ev.key === 'Enter' || ev.key === 'Home') || ev.metaKey || ev.ctrlKey || ev.altKey || ev.repeat) return;
    const t = ev.target; if (t.closest?.('textarea,select,[contenteditable],input')) return;
    if (otherOnTop(t)) return; // a window opened over this one (the sound picker…) gets its own keys
    ev.preventDefault(); ev.stopImmediatePropagation(); keepFocus(); restartPlay();
  }, true);
  dialog.querySelectorAll('.notes-tools button').forEach(b => b.addEventListener('mousedown', e => e.preventDefault())); // clicking doesn't leave focus on a button
  function paintGuidesBtn() { const b = $('notes-guides-btn'); b.hidden = Boolean(ext) && !ext.guides; b.setAttribute('aria-pressed', String(guidesOn)); }
  $('notes-guides-btn').addEventListener('click', () => { guidesOn = !guidesOn; store.set('notesGuides', guidesOn); readGuides(); paintGuidesBtn(); render(); });
  $('notes-solo').addEventListener('click', () => {
    solo = !solo; store.set('notesSolo', solo);
    if (ext) { if (ext.playing?.()) ext.setSolo?.(solo); paintPlay(); return; }
    if (app.looper.state() !== 'stopped') app.looper.audition(layerId, solo);
    paintPlay();
  });

  function at(ev) {
    const r = grid.getBoundingClientRect();
    return { x: (ev.clientX - r.left) / pxBeat, row: Math.floor((ev.clientY - r.top - TOP) / rowH) };
  }
  // On a phone a finger on empty space scrolls; a quick tap there adds a note. A finger on a note moves it.
  let tap = null;
  grid.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    Engine.unlock();
    if (ev.target.closest('.nr-x')) { ev.preventDefault(); setRange(null); return; }
    if (ev.target.closest('.notes-ruler')) { // mark the section to loop
      ev.preventDefault();
      const g = snap || 0.25, x = at(ev).x, sn = v => Math.max(0, Math.min(beats, Math.round(v / g) * g));
      const edge = ev.target.closest('.nr-edge');
      drag = edge && range ? { mode: 'range-edge', side: edge.classList.contains('a') ? 'a' : 'b', cx: ev.clientX, sn, g }
        : { mode: 'range', a0: Math.max(0, Math.min(beats - g, Math.floor(x / g) * g)), cx: ev.clientX, sn, g, live: false };
      try { grid.setPointerCapture(ev.pointerId); } catch {}
      return;
    }
    if (erasing) {
      ev.preventDefault(); drag = { mode: 'erase', gone: false };
      try { grid.setPointerCapture(ev.pointerId); } catch {}
      eraseAt(ev.clientX, ev.clientY); return;
    }
    const hit0 = ev.target.closest('.nn');
    if (ev.pointerType === 'touch' && !hit0) { tap = { x: ev.clientX, y: ev.clientY, id: ev.pointerId }; return; }
    ev.preventDefault();
    const p = at(ev), hit = hit0;
    if (hit) {
      const i = +hit.dataset.i, e = events[i];
      if (ev.shiftKey) { // Shift-click: add this note to the selection, or take it out
        if (picked.has(e)) { picked.delete(e); sel = picked.size ? events.indexOf(chosen()[0]) : null; } else { picked.add(e); sel = i; }
        render(); return;
      }
      if (!picked.has(e)) pickOnly(e); else sel = i; // clicking one of a selected group keeps the group
      // Stretch from either end (the head moves the start, the tail the end); anywhere else moves the note.
      const r = hit.getBoundingClientRect(), zone = Math.min(ev.pointerType === 'touch' ? 18 : 12, r.width / 3);
      const can = role !== 'drums' && r.width >= EDGE_MIN;
      const mode = can && r.right - ev.clientX <= zone ? 'size' : can && ev.clientX - r.left <= zone ? 'head' : 'move';
      drag = { mode, i, x0: p.x, row0: p.row, b0: e.b, n0: e.n, d0: e.d ?? 0.5, moved: false, cx: ev.clientX, cy: ev.clientY, live: false,
        group: chosen().map(o => ({ o, b0: o.b, n0: o.n, d0: o.d ?? 0.5 })) };
    } else if (tool === 'draw' && !ev.shiftKey && p.row >= 0) {
      // Draw: a click adds a note; dragging draws one as long as you drag (drums: paints a hit on each step you cross)
      drag = { mode: 'draw', x0: p.x, row0: p.row, cx: ev.clientX, cy: ev.clientY, live: false, p, made: null, painted: new Set() };
    } else {
      // Select (or ⇧-drag): a box around notes selects them; a plain click clears the selection
      drag = { mode: 'box', x0: p.x, row0: p.row, cx: ev.clientX, cy: ev.clientY, live: false, add: ev.shiftKey ? new Set(picked) : null, p };
    }
    try { grid.setPointerCapture(ev.pointerId); } catch {}
    render();
  });
  grid.addEventListener('pointermove', ev => {
    if (ev.pointerType !== 'touch') { // the cursor follows the mouse (on the grid)
      const g = snap || 0.25, x = at(ev).x;
      cursorBeat = Math.max(0, Math.min(beats - g, Math.floor(x / g + 0.5) * g));
      if (!drag && app.looper.state() === 'stopped') placeHead(false);
    }
    if (!drag || drag.mode === 'none') return;
    if (drag.mode === 'erase') { eraseAt(ev.clientX, ev.clientY); return; }
    if (drag.mode === 'range' || drag.mode === 'range-edge') {
      const x = at(ev).x, g = drag.g;
      if (drag.mode === 'range') {
        if (!drag.live && Math.abs(ev.clientX - drag.cx) < 6) return;
        drag.live = true;
        const a = Math.min(drag.a0, drag.sn(x)), b = Math.max(drag.a0 + g, drag.sn(x));
        range = { a, b: Math.max(a + g, b) };
      } else {
        const v = drag.sn(x);
        range = drag.side === 'a' ? { a: Math.min(v, range.b - g), b: range.b } : { a: range.a, b: Math.max(v, range.a + g) };
      }
      renderSoon(); return;
    }
    const p = at(ev), e = events[drag.i], dx = ev.clientX - drag.cx, dy = ev.clientY - drag.cy;
    if (!drag.live) { // a click that wobbles a pixel or two is still a click
      if (Math.abs(dx) < 5 && Math.abs(dy) < 6) return;
      drag.live = true;
    }
    if (drag.mode === 'draw') {
      const g = snap || 0.25, n = rows[Math.max(0, Math.min(rows.length - 1, role === 'drums' ? p.row : drag.row0))];
      if (role === 'drums') { // paint: a hit on every step the pointer crosses (from where you started), on the row it's over
        const paint = (x, nn) => {
          const b = r4(Math.max(0, Math.min(beats - g, Math.floor(x / g) * g))), k = b + '|' + nn;
          if (!drag.painted.has(k) && !events.some(o => o.n === nn && Math.abs(o.b - b) < 1e-4)) { const e = { b, r: role, k: sound, n: nn }; events.push(e); hear(e); drag.moved = true; }
          drag.painted.add(k);
        };
        if (!drag.started) { drag.started = true; paint(drag.x0, rows[Math.max(0, Math.min(rows.length - 1, drag.row0))]); }
        paint(p.x, n); renderSoon(); return;
      }
      const b0 = r4(Math.max(0, Math.min(beats - g, snap ? Math.floor(drag.x0 / g) * g : drag.x0)));
      const endRaw = Math.max(b0 + (snap ? g : 0.05), ev.altKey || !snap ? p.x : Math.round(p.x / g) * g);
      const d = r4(Math.min(beats - b0, endRaw - b0));
      if (!drag.made) { drag.made = { b: b0, r: role, k: sound, n, d }; const ms = stampOn(drag.made); drag.mates = ms; events.push(drag.made, ...ms); pickOnly(drag.made); picked = new Set([drag.made, ...ms]); hear(drag.made); ms.forEach(hear); }
      else { drag.made.d = d; drag.mates.forEach(e => { e.d = d; }); }
      drag.moved = true; info.textContent = 'Length ' + fmt(d) + (d === 1 ? ' beat' : ' beats'); renderSoon(); return;
    }
    if (drag.mode === 'box') { // select every note the box touches
      const a = Math.min(drag.x0, p.x), b = Math.max(drag.x0, p.x);
      const r0 = Math.min(drag.row0, p.row), r1 = Math.max(drag.row0, p.row);
      picked = new Set(drag.add || []);
      for (const n of events) {
        const r = rowOf(n.n), end = n.b + (role === 'drums' ? 0.25 : (n.d ?? 0.5));
        if (r >= r0 && r <= r1 && end > a && n.b < b) picked.add(n);
      }
      sel = picked.size ? events.indexOf(chosen()[0]) : null;
      renderSoon();
      const box = el('div', 'notes-box');
      box.style.left = a * pxBeat + 'px'; box.style.width = (b - a) * pxBeat + 'px';
      box.style.top = TOP + Math.max(0, r0) * rowH + 'px'; box.style.height = (Math.min(rows.length - 1, r1) - Math.max(0, r0) + 1) * rowH + 'px';
      grid.append(box);
      return;
    }
    const G = drag.group;
    if (drag.mode === 'move') {
      // the whole selection moves by whole grid steps, so notes that sit off the grid keep their feel
      let db = q(dx / pxBeat);
      const mg = magnet(drag.b0 + dx / pxBeat, ev); hotGuide = mg; if (mg !== null) db = +(mg - drag.b0).toFixed(4); // onto another track's note
      db = Math.max(db, -Math.min(...G.map(g => g.b0)));
      db = Math.min(db, beats - Math.max(...G.map(g => g.b0 + (role === 'drums' ? 0.25 : g.d0))));
      let dr = Math.round(dy / rowH);
      dr = Math.max(dr, -Math.min(...G.map(g => rowOf(g.n0))));
      dr = Math.min(dr, rows.length - 1 - Math.max(...G.map(g => rowOf(g.n0))));
      if (db !== drag.db || dr !== drag.dr || mg !== drag.mg) {
        drag.mg = mg;
        const pitchMoved = dr !== drag.dr;
        drag.db = db; drag.dr = dr; drag.moved = true;
        for (const g of G) { g.o.b = +(g.b0 + db).toFixed(4); g.o.n = rows[rowOf(g.n0) + dr]; }
        if (pitchMoved) hear(e);
        renderSoon();
      }
    } else if (drag.mode === 'size' || drag.mode === 'head') {
      // Free (or holding Option/Alt): any length. Otherwise ends land on the grid you picked under Snap.
      // With several notes selected they all change by the same amount.
      const free = ev.altKey || !snap, step = free ? 0.01 : snap, min = free ? 0.05 : snap;
      const qe = x => Math.round(x / step) * step;
      if (drag.mode === 'size') {
        const raw = drag.b0 + drag.d0 + (p.x - drag.x0), mg = magnet(raw, ev); hotGuide = mg;
        const target = mg !== null ? mg : free ? raw : qe(raw); // an end can meet another track's note too
        const delta = target - (drag.b0 + drag.d0);
        for (const g of G) g.o.d = +Math.max(min, Math.min(beats - g.o.b, g.d0 + delta)).toFixed(4);
      } else { // the head: each end stays put
        const raw = drag.b0 + (p.x - drag.x0), mg = magnet(raw, ev); hotGuide = mg;
        const target = mg !== null ? mg : free ? raw : qe(raw);
        const delta = target - drag.b0;
        for (const g of G) { const endB = g.b0 + g.d0; g.o.b = +Math.max(0, Math.min(endB - min, g.b0 + delta)).toFixed(4); g.o.d = +(endB - g.o.b).toFixed(4); }
      }
      drag.moved = true; drag.sized = true; renderSoon();
    }
  });
  const end = () => {
    if (hotGuide !== null) { hotGuide = null; queueMicrotask(render); }
    if (drag && drag.mode === 'erase') { drag = null; return; }
    if (drag && (drag.mode === 'range' || drag.mode === 'range-edge')) {
      // a click on the strip (no drag): loop one bar from there
      const r = drag.mode === 'range' && !drag.live ? { a: drag.a0, b: Math.min(beats, drag.a0 + 4) } : range;
      drag = null; setRange(r); return;
    }
    if (!drag) return;
    if (drag.mode === 'draw') {
      const d = drag; drag = null;
      if (d.live && d.moved) { // drawn (or painted)
        if (d.made) setLast(d.made.d);
        events.sort((a, c) => a.b - c.b || a.n - c.n); if (d.made) sel = events.indexOf(d.made); else pickOnly(null);
        commit(); render(); return;
      }
      if (picked.size > 1) { pickOnly(null); render(); return; } // a click clears a group first
      addAt(d.p); return;
    }
    if (drag.mode === 'box') {
      const d = drag; drag = null;
      if (d.live) { render(); return; } // the box made the selection
      if (tool === 'select' || picked.size > 1 || d.add) { pickOnly(null); render(); return; } // a click clears the selection
      addAt(d.p); return;
    }
    const changed = drag.moved, obj = events[drag.i]; if (drag.sized && obj) setLast(obj.d); drag = null; Engine.panic('live'); if (changed) { events.sort((a, b) => a.b - b.b || a.n - b.n); sel = events.indexOf(obj); commit(); } render(); };
  grid.addEventListener('pointerup', ev => {
    if (tap && tap.id === ev.pointerId) { // a tap on empty space: add a note there
      const moved = Math.hypot(ev.clientX - tap.x, ev.clientY - tap.y) > 8; tap = null;
      if (moved) return;
      if (tool === 'draw') addAt(at(ev)); else { pickOnly(null); render(); }
      return;
    }
    end();
  });
  grid.addEventListener('pointercancel', () => { tap = null; end(); }); // the browser took the touch to scroll
  grid.addEventListener('pointerleave', () => { cursorBeat = null; }); // pasting again lands after the last paste, not on it
  // a new note where you clicked: on the grid, as long as "New notes" says
  function addAt(p) {
    if (!p || p.row < 0) return;
    const n = rows[Math.min(rows.length - 1, p.row)];
    const b = Math.max(0, Math.min(beats - (snap || 0.25), snap ? Math.floor(p.x / snap) * snap : q(p.x)));
    const e = { b: r4(b), r: role, k: sound, n }; if (role !== 'drums') e.d = r4(Math.min(newLen(), beats - e.b));
    const add = [e, ...stampOn(e)]; events.push(...add); add.forEach(hear); events.sort((a, c) => a.b - c.b || a.n - c.n); pickOnly(e); picked = new Set(add); commit(); render();
  }
  /* ---- Chords: what "Draws" says goes on top of the note you place, from the notes of the song's key ---- */
  let stamp = ['3', '7', '5', '8'].includes(store.get('notesStamp', '')) ? store.get('notesStamp', '') : '';
  function stampOn(e) {
    if (!stamp || role === 'drums') return [];
    const pcs = inScale(), up = (n, k) => { while (k > 0) { n++; if (pcs.has(((n % 12) + 12) % 12)) k--; } return n; }, third = pcs.size > 6 ? 2 : 0; // stacked thirds in a 7-note scale; in smaller ones, the in-key notes nearest a third, fifth, seventh
    const near = semis => { for (const d of [0, -1, 1, -2, 2]) if (pcs.has((((e.n + semis + d) % 12) + 12) % 12)) return e.n + semis + d; return e.n + semis; };
    const ns = stamp === '8' ? [e.n + 12] : stamp === '5' ? [e.n + 7, e.n + 12] : third && pcs.has(e.n % 12) ? (stamp === '7' ? [2, 4, 6] : [2, 4]).map(k => up(e.n, k)) : (stamp === '7' ? [near(4), near(7), near(10)] : [near(4), near(7)]);
    return [...new Set(ns)].filter(n => n <= 127 && n !== e.n && !events.some(x => x.n === n && Math.abs(x.b - e.b) < 1e-4)).map(n => ({ ...e, n }));
  }
  $('notes-stamp').value = stamp; $('notes-stamp').addEventListener('change', () => { stamp = $('notes-stamp').value; store.set('notesStamp', stamp); if (stamp) setTool('draw'); });
  /* ---- ✦ Tools: one-press changes to the selected notes (or all of them) ---- */
  const menu = $('notes-menu'), moreB = $('notes-more'), target = () => (picked.size ? chosen() : events.slice());
  function openMenu(on) {
    menu.hidden = !on; moreB.setAttribute('aria-expanded', String(on)); if (!on) return;
    $('notes-menu-what').textContent = picked.size ? 'Changes the ' + picked.size + ' selected' : 'Changes every note (select some first for just those)'; $('notes-menu-keys').hidden = role === 'drums';
    const r = moreB.getBoundingClientRect(), d = dialog.getBoundingClientRect(); menu.style.top = r.bottom - d.top + 6 + 'px'; menu.style.left = Math.max(8, Math.min(d.width - 300, r.left - d.left)) + 'px';
  }
  moreB.addEventListener('mousedown', ev => ev.preventDefault()); moreB.addEventListener('click', () => openMenu(menu.hidden));
  dialog.addEventListener('pointerdown', ev => { if (!menu.hidden && !menu.contains(ev.target) && ev.target !== moreB) openMenu(false); });
  function runTool(fn, done) { const list = target(); if (!list.length) return; const keep = new Set(picked); fn(list); events.sort((a, c) => a.b - c.b || a.n - c.n); picked = new Set([...keep].filter(e => events.includes(e))); sel = null; commit(); render(); info.textContent = done + ' · ⌘Z undoes'; openMenu(false); keepFocus(); }
  const chordsIn = list => { const out = []; for (const e of [...list].sort((a, c) => a.b - c.b || a.n - c.n)) { const g = out[out.length - 1]; if (g && Math.abs(g[0].b - e.b) < 0.06) g.push(e); else out.push([e]); } return out.filter(g => g.length > 1); };
  menu.querySelectorAll('[data-arp]').forEach(b => b.addEventListener('click', () => {
    const gs = chordsIn(target()); if (!gs.length) { info.textContent = 'There are no chords here to arpeggiate: set “Draws” to Chord and add some.'; openMenu(false); return; }
    runTool(() => {
      const st = snap || 0.25, how = b.dataset.arp, gone = new Set(gs.flat()), made = [];
      for (const [gi, g] of gs.entries()) {
        const next = gs[gi + 1]?.[0].b ?? beats, len = Math.max(0.06, Math.min(next - g[0].b, Math.max(...g.map(e => e.d ?? 0.5)))), n = Math.max(g.length, Math.round(len / st)), w = Math.min(st, len / n);
        const up = g.slice().sort((x, y) => x.n - y.n), seq = how === 'down' ? up.slice().reverse() : how === 'updown' && up.length > 2 ? [...up, ...up.slice(1, -1).reverse()] : up; let last = null;
        for (let i = 0; i < n; i++) { let e = seq[i % seq.length]; if (how === 'rnd') do e = up[Math.floor(Math.random() * up.length)]; while (e === last && up.length > 1); last = e; const at = r4(g[0].b + i * w); if (at < beats - 0.01) made.push({ ...e, b: at, d: r4(Math.min(w, beats - at)) }); }
      }
      events = [...events.filter(e => !gone.has(e)), ...made]; picked.clear();
    }, 'Arpeggiated ' + gs.length + (gs.length === 1 ? ' chord' : ' chords'));
  }));
  $('notes-strum').addEventListener('click', () => { const gs = chordsIn(target()); if (!gs.length) { info.textContent = 'There are no chords here to strum.'; openMenu(false); return; } runTool(() => { for (const g of gs) { const up = g.sort((x, y) => x.n - y.n); up.forEach((e, i) => { const s = Math.min(0.045 * i, 0.2); e.b = r4(e.b + s); e.d = r4(Math.max(0.05, (e.d ?? 0.5) - s)); }); } }, 'Strummed ' + gs.length + (gs.length === 1 ? ' chord' : ' chords')); });
  $('notes-legato').addEventListener('click', () => runTool(list => { const at = [...new Set(events.map(e => e.b))].sort((a, c) => a - c); for (const e of list) { const n = at.find(x => x > e.b + 0.06); e.d = r4((n ?? beats) - e.b); } }, 'Joined the notes up'));
  menu.querySelectorAll('[data-human]').forEach(b => b.addEventListener('click', () => { const a = +b.dataset.human; runTool(list => { const at = new Map(), g = () => (Math.random() + Math.random() + Math.random()) / 1.5 - 1; // notes played together move together, mostly
    for (const e of list) { const k = e.b.toFixed(2); if (!at.has(k)) at.set(k, g()); const acc = e.b % 1 < 0.03 ? 4 : e.b % 0.5 < 0.03 ? 0 : -6; e.b = r4(Math.max(0, Math.min(beats - 0.02, e.b + (at.get(k) * 0.028 + g() * 0.008) * a))); setVel(e, velOf(e) + (g() * 15 + acc) * a); } }, 'Humanized: small shifts in timing and strength'); }));
  $('notes-evenvel').addEventListener('click', () => runTool(list => { const m = list.reduce((x, e) => x + velOf(e), 0) / list.length; for (const e of list) setVel(e, m); }, 'Every note is as strong as the others now'));
  $('notes-midi-out').addEventListener('click', () => {
    openMenu(false); const name = (title.textContent || 'Notes').replace(/[\\/:*?"<>|]+/g, ''), blob = writeMidi([{ name, drums: role === 'drums', events: target() }], ext?.bpm?.() || app.metro.tempo()), a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name + '.mid'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); info.textContent = 'Saved “' + name + '.mid” to your Downloads';
  });
  const midiPick = document.createElement('input'); midiPick.type = 'file'; midiPick.accept = '.mid,.midi,audio/midi'; midiPick.hidden = true; document.body.append(midiPick);
  $('notes-midi-in').addEventListener('click', () => { openMenu(false); midiPick.click(); });
  midiPick.addEventListener('change', async () => {
    const f = midiPick.files[0]; midiPick.value = ''; if (!f) return;
    try {
      const m = readMidi(await f.arrayBuffer()), t = m.tracks.filter(x => x.drums === (role === 'drums')).sort((a, c) => c.events.length - a.events.length)[0];
      if (!t) { info.textContent = role === 'drums' ? 'That file has no drum notes.' : 'That file only has drums: open it from a drum track.'; return; }
      const first = Math.floor(Math.min(...t.events.map(e => e.b)) / barLen()) * barLen(), list = t.events.map(e => ({ ...e, b: r4(e.b - first) })).filter(e => e.b < beats);
      for (const e of list) { e.r = role; e.k = sound; if (e.d !== undefined) e.d = r4(Math.min(e.d, beats - e.b)); if (e.v === 105) delete e.v; }
      events = list.sort((a, c) => a.b - c.b || a.n - c.n); picked.clear(); sel = null; rows = rowsFor(); commit(); render(); info.textContent = list.length + ' notes from “' + f.name + '”' + (list.length < t.events.length ? ' (the ones that fit in this length)' : '') + ' · ⌘Z undoes';
    } catch (e) { info.textContent = e.message || 'That MIDI file couldn’t be read.'; }
  });

  function del() {
    if (!picked.size) return;
    events = events.filter(e => !picked.has(e)); pickOnly(null);
    if (!events.length) { info.textContent = 'An empty track is removed when you close the editor.'; }
    commit(); render();
  }
  delBtn.addEventListener('click', () => { if (picked.size) del(); });
  // Duplicate: the selected notes (or every note in the marked section) are copied right after themselves.
  // A section's copy fills the next stretch of the same length, and the marked section moves onto it, so pressing again keeps going.
  function dup() {
    const inRange = e => range && e.b >= range.a - 1e-6 && e.b < range.b - 1e-6;
    const list = picked.size ? chosen() : range ? events.filter(inRange) : [];
    if (!list.length) return;
    const g = snap || 0.25, span = Math.max(...list.map(e => e.b + (role === 'drums' ? g : e.d ?? 0.5))) - Math.min(...list.map(e => e.b));
    // how far the copy moves, in musical steps: a grid step, a beat, two beats, then whole bars
    const musical = span <= g + 1e-6 ? g : span <= 1 + 1e-6 ? 1 : span <= 2 + 1e-6 ? 2 : Math.ceil(span / barLen() - 1e-6) * barLen();
    const whole = range && list.every(inRange), step = whole ? range.b - range.a : musical;
    const copies = [], lost = list.filter(e => e.b + step >= beats - 1e-6).length;
    for (const e of list) {
      const b = e.b + step; if (b >= beats - 1e-6) continue;
      const c = { ...e, b }; if (c.d !== undefined) c.d = Math.max(0.05, Math.min(c.d, beats - b));
      copies.push(c);
    }
    if (!copies.length) { info.textContent = 'There’s no room after these notes: the ' + (ext ? 'block' : 'loop') + ' ends there.'; return; }
    if (whole) { const a = range.a + step, b2 = range.b + step; events = events.filter(e => !(e.b >= a - 1e-6 && e.b < b2 - 1e-6)); } // the copy replaces what was there
    else events = events.filter(e => !copies.some(c => c.n === e.n && Math.abs(c.b - e.b) < 1e-6)); // no doubled notes
    events.push(...copies); events.sort((a, c) => a.b - c.b || a.n - c.n);
    picked = new Set(copies); sel = events.indexOf(copies[0]);
    commit();
    if (whole && range.b + step <= beats + 1e-6) setRange({ a: range.a + step, b: range.b + step }); else render();
    reveal(copies[0]);
    info.textContent = 'Duplicated ' + copies.length + (copies.length === 1 ? ' note' : ' notes') + (lost ? ' · ' + lost + ' didn’t fit before the end' : '') + ' · ⌘Z undoes';
  }
  $('notes-dup').addEventListener('click', dup);
  dialog.addEventListener('keydown', ev => {
    // (Space: handled for the whole page below, so it plays this track and its section wherever the focus is)
    // (Delete and Backspace: handled for the whole page below, so they work wherever the focus is)
    if (!ev.target.closest('select,input,textarea') && !ev.metaKey && !ev.ctrlKey) {
      const arrows = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 1, ArrowDown: -1 };
      if (ev.key in arrows && picked.size) {
        ev.preventDefault();
        const dir = arrows[ev.key];
        if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') nudge('n', dir, ev.shiftKey);
        else if (ev.shiftKey && role !== 'drums') nudge('d', dir);
        else nudge('b', dir);
        return;
      }
      if (ev.key === 'Tab' && events.length) { // jump from note to note, in time order
        ev.preventDefault();
        const i = sel == null ? (ev.shiftKey ? events.length - 1 : 0) : (sel + (ev.shiftKey ? -1 : 1) + events.length) % events.length;
        pickOnly(events[i]); hear(events[i]); render(); reveal(events[i]);
        return;
      }
      if (ev.key === 'Escape' && erasing) { ev.preventDefault(); setTool('draw'); return; }
      const tk = { d: 'draw', s: 'select', e: 'erase' }[ev.key.toLowerCase()];
      if (tk && !ev.altKey && !ev.repeat) { ev.preventDefault(); setTool(tk); return; }
      if (ev.key === 'Escape' && picked.size) { ev.preventDefault(); pickOnly(null); render(); return; }
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'a' && !ev.target.closest('select,input,textarea')) { // select every note
      ev.preventDefault(); picked = new Set(events); sel = events.length ? 0 : null; render(); return;
    }
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'd' && !ev.target.closest('select,input,textarea')) { ev.preventDefault(); ev.stopPropagation(); dup(); return; }
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'z') { ev.preventDefault(); ev.stopPropagation(); (ev.shiftKey ? redo : undo)(); }
    else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'y') { ev.preventDefault(); ev.stopPropagation(); redo(); }
  });
  // Space plays or stops what this window plays (this track, its section, from the cursor), even after a click has
  // moved the focus out of the window: otherwise Make's own Space would take it and play the whole loop.
  window.addEventListener('keydown', ev => {
    if (!dialog.open || ev.key !== ' ' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const t = ev.target, typing = t.closest?.('textarea,select,[contenteditable]') || (t.matches?.('input') && !/^(range|checkbox|radio|button)$/.test(t.type));
    if (typing || otherOnTop(t)) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    if (!ev.repeat) { keepFocus(); $('notes-play').click(); } // and never re-presses the button you clicked last
  }, true);
  window.addEventListener('keyup', ev => { if (dialog.open && ev.key === ' ' && ev.target.matches?.('button')) ev.preventDefault(); }, true);
  document.addEventListener('keydown', ev => {
    if (!dialog.open || (ev.key !== 'Backspace' && ev.key !== 'Delete')) return;
    const t = ev.target, typing = t.closest?.('textarea,select,[contenteditable]') || (t.matches?.('input') && !/^(range|checkbox|radio|button)$/.test(t.type));
    if (typing) return; // editing a number in a field
    ev.preventDefault(); ev.stopPropagation();
    if (picked.size) del(); else info.textContent = 'Select notes to delete (tap one, or drag a box), or use ⌫ Erase and tap them.';
  }, true);
  /* ---- Copy, cut and paste: ⌘C / ⌘X / ⌘V (Ctrl on Windows). The copy stays while you switch tracks.
   * Pasting lands at the playhead while the loop plays, otherwise right after the copied notes (and after the last
   * paste, so pressing ⌘V again lays out copies in a row). Pasted notes come out selected, ready to drag. ---- */
  let clip = null; // { notes: [{ b (from the first note), n, d?, r, k }], span, from, kind, next }
  function copySel(cut) {
    if (!picked.size) { info.textContent = 'Select notes first (tap one, or drag a box), then ⌘C.'; return; }
    const list = chosen().slice().sort((a, c) => a.b - c.b), from = list[0].b, g = snap || 0.25;
    const span = Math.max(...list.map(e => e.b + (role === 'drums' ? g : e.d ?? 0.5))) - from;
    const musical = span <= g + 1e-6 ? g : span <= 1 + 1e-6 ? 1 : span <= 2 + 1e-6 ? 2 : Math.ceil(span / barLen() - 1e-6) * barLen(); // copies line up on the beat
    clip = { notes: list.map(e => ({ ...e, b: +(e.b - from).toFixed(4) })), span: musical, from, kind: role === 'drums' ? 'drums' : 'synth', next: from + musical };
    if (cut) { del(); info.textContent = 'Cut ' + list.length + (list.length === 1 ? ' note' : ' notes') + ' · ⌘V to paste'; }
    else info.textContent = 'Copied ' + list.length + (list.length === 1 ? ' note' : ' notes') + ' · ⌘V to paste';
  }
  function paste() {
    if (!clip) { info.textContent = 'Nothing copied yet: select notes and press ⌘C.'; return; }
    if (clip.kind !== (role === 'drums' ? 'drums' : 'synth')) { info.textContent = clip.kind === 'drums' ? 'Those are drum hits: paste them into a drum track.' : 'Those are notes: paste them into a keys or bass track.'; return; }
    const g = snap || 0.25, playing = ext ? ext.playing?.() : app.looper.state() !== 'stopped';
    const ph = playing ? (ext ? ext.position?.() : app.looper.position()) : null;
    let at = cursorBeat != null ? cursorBeat : ph != null ? Math.round((ph % beats) / g) * g : clip.next; // where the mouse is
    if (at >= beats - 1e-6) at = 0; // past the end: start again from the top
    const copies = [];
    for (const e of clip.notes) {
      const b = +(at + e.b).toFixed(4); if (b >= beats - 1e-6) continue;
      const c = { ...e, b, k: role === 'drums' ? e.k : sound || e.k }; if (c.d !== undefined) c.d = Math.max(0.05, Math.min(c.d, beats - b));
      copies.push(c);
    }
    if (!copies.length) { info.textContent = 'No room to paste there: the ' + (ext ? 'block' : 'loop') + ' ends.'; return; }
    const lost = clip.notes.length - copies.length;
    events = events.filter(e => !copies.some(c => c.n === e.n && Math.abs(c.b - e.b) < 1e-6)); // no doubled notes
    events.push(...copies); events.sort((a, c) => a.b - c.b || a.n - c.n);
    picked = new Set(copies); sel = events.indexOf(copies[0]); // selected, ready to move
    clip.next = at + clip.span; cursorBeat = null; // ⌘V again: right after this paste (until the mouse moves)
    commit(); render(); reveal(copies[0]);
    info.textContent = 'Pasted ' + copies.length + (copies.length === 1 ? ' note' : ' notes') + ' at bar ' + (Math.floor(at / barLen()) + 1) + ', beat ' + fmt(at % barLen() + 1) + (lost ? ' · ' + lost + ' didn’t fit before the end' : '') + ' · drag them, or ⌘Z';
  }
  document.addEventListener('keydown', ev => {
    if (!dialog.open || !(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
    const k = ev.key.toLowerCase(); if (k !== 'c' && k !== 'x' && k !== 'v') return;
    const t = ev.target, typing = t.closest?.('textarea,select,[contenteditable]') || (t.matches?.('input') && !/^(range|checkbox|radio|button)$/.test(t.type));
    if (typing) return; // copying text in a field
    ev.preventDefault(); ev.stopPropagation();
    if (k === 'v') paste(); else copySel(k === 'x');
  }, true);
  $('notes-undo').addEventListener('click', undo);
  $('notes-redo').addEventListener('click', redo);
  $('notes-snap').value = String(snap === 1 / 3 ? '0.3333333333' : snap === 1 / 6 ? '0.1666666667' : snap);
  $('notes-snap').addEventListener('change', () => { snap = +$('notes-snap').value; if (Math.abs(snap - 1 / 3) < 1e-6) snap = 1 / 3; if (Math.abs(snap - 1 / 6) < 1e-6) snap = 1 / 6; store.set('notesSnap', snap); });
  $('notes-len-sel').addEventListener('change', () => {
    const v = $('notes-len-sel').value, list = chosen();
    if (list.length && +v > 0) { list.forEach(e => { e.d = Math.max(0.05, Math.min(+v, beats - e.b)); }); setLast(+v); hear(list[0]); commit(); render(); return; } // the selected notes get it
    lenMode = v; store.set('notesLenMode', v); render();
  });
  $('notes-done').addEventListener('click', () => { dialog.close(); closed(); });
  // Track length: longer repeats the notes into the new bars, so you can change the copy; shorter cuts the end
  function paintTBars() {
    $('notes-tbars').hidden = Boolean(ext) && !ext.setLength;
    dialog.querySelectorAll('[data-tbars]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.tbars * barLen() === beats)));
  }
  dialog.querySelectorAll('[data-tbars]').forEach(b => b.addEventListener('click', () => {
    if (layerId == null || (ext && !ext.setLength)) return;
    const BL = barLen(), N = +b.dataset.tbars * BL, T = beats; if (N === T) return;
    let next;
    if (N > T) { const add = []; for (let o = T; o < N - 1e-6; o += T) for (const e of events) add.push({ ...e, b: +(e.b + o).toFixed(4) }); next = [...events, ...add]; }
    else next = events.filter(e => e.b < N - 1e-6).map(e => (e.d !== undefined ? { ...e, d: Math.min(e.d, N - e.b) } : e));
    if (!next.length) { info.textContent = 'There would be no notes left in ' + N / BL + (N === BL ? ' bar.' : ' bars.'); return; }
    events = next;
    events.sort((a, c) => a.b - c.b || a.n - c.n);
    beats = N; if (ext) ext.setLength(N); else app.looper.setLayerLength(layerId, N / 4);
    pickOnly(null); commit(); measure(); render(); paintTBars();
    info.textContent = N > T ? 'Now ' + N / BL + ' bars: the notes repeat in the new bars, so you can change them.' : 'Now ' + N / BL + (N === BL ? ' bar.' : ' bars.');
  }));
  // Change the instrument: every note keeps its time, length and pitch, just played by another sound
  function soundName(id) {
    if (role === 'drums') return (app.catalogs.drums.find(k => k.id === id) || {}).name || 'Drums';
    return (app.catalogs.synth.find(s => s.id === id) || {}).name || 'Instrument';
  }
  function paintInst() { $('notes-inst-name').textContent = soundName(sound); }
  $('notes-inst').addEventListener('click', () => {
    Engine.panic('live');
    app.pickSound(role, sound, (r, id) => {
      if (id === sound) return;
      sound = id; events.forEach(e => { e.k = id; });
      commit(); render(); paintInst();
      title.textContent = ext ? soundName(id) : app.looper.layerById(layerId)?.name || soundName(id);
      if (events.length) hear(events[sel ?? 0] || events[0]);
      info.textContent = 'Now played by ' + soundName(id) + ' · ⌘Z to go back';
    });
  });
  // Leaving the editor (Done, Escape or the close event, whichever comes first): stop what it started, tidy up.
  function closed() {
    if (dialog.open || layerId == null) return;
    if (erasing) setTool('draw'); // reopened before this ran, or already done
    if (ext) { const x = ext; ext = null; layerId = null; Engine.panic('live'); document.body.classList.remove('notes-ext'); x.onClose?.(copy(events)); return; }
    Engine.panic('live');
    if (started && app.looper.state() !== 'stopped') app.looper.togglePlay();
    started = false; app.looper.audition(null); app.looper.setRange(null); range = null;
    if (!events.length) app.looper.removeLayerById(layerId);
    layerId = null;
  }
  dialog.addEventListener('close', closed);

  function open(id) {
    const l = app.looper.layerById(id); if (!l || l.kind === 'audio') return;
    layerId = id; events = l.events.map(e => ({ b: e.b, r: e.r, k: e.k, n: e.n, ...(e.d !== undefined ? { d: e.d } : {}), ...(e.v > 0 ? { v: e.v } : {}) }));
    role = events[0]?.r || 'synth'; sound = events[0]?.k || ''; beats = (app.looper.barsOf?.(id) || app.looper.beats() / 4) * 4; // this track's own length
    title.textContent = l.name;
    show();
    if (app.looper.state() !== 'stopped') app.looper.audition(id, solo);
  }
  // Edit notes that live in a song block
  function openWith(src) {
    ext = src; layerId = 'ext';
    events = src.events.map(e => ({ b: e.b, r: e.r, k: e.k, n: e.n, ...(e.d !== undefined ? { d: e.d } : {}), ...(e.v > 0 ? { v: e.v } : {}) }));
    role = src.role || events[0]?.r || 'synth'; sound = src.sound || events[0]?.k || ''; beats = src.beats;
    title.textContent = src.name;
    document.body.classList.add('notes-ext');
    show();
  }
  function show() {
    hist = []; fut = []; base = copy(events); baseBeats = beats; paintHist(); sel = null; paintInst(); paintTBars();
    dialog.showModal(); keepFocus();
    zoom = 1; range = null; picked = new Set(); cursorBeat = null; rows = rowsFor(); readGuides(); paintGuidesBtn(); setTool(tool === 'erase' ? 'draw' : tool); measure(); render(); paintPlay();
    if (!raf) raf = requestAnimationFrame(frame);
    // start at the notes: scroll so the lowest-pitched cluster is in view
    if (events.length && role !== 'drums') {
      const mid = events.reduce((s, e) => s + rowOf(e.n), 0) / events.length;
      scroller.scrollTop = Math.max(0, mid * rowH - scroller.clientHeight / 2);
    } else scroller.scrollTop = 0;
    syncKeys();
    scroller.scrollLeft = 0;
  }
  new ResizeObserver(() => { if (dialog.open && Math.abs(scroller.clientWidth - measuredW) > 40) { measure(); render(); } }).observe(scroller);
  app.notesEditor = { open, openWith };
}
