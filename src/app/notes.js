import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { app } from './app.js';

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
  const title = $('notes-title'), delBtn = $('notes-del'), info = $('notes-info');
  let layerId = null, events = [], role = 'synth', sound = '', beats = 8, rows = [], sel = null;
  // Step-by-step undo inside the editor: hist holds earlier versions of the notes, base the version last applied.
  let hist = [], fut = [], base = [];
  const copy = list => list.map(e => ({ ...e }));
  // Playing the track while you edit: solo plays just this track; started = this editor started the loop.
  let solo = store.get('notesSolo', true) !== false, started = false, raf = 0;
  let snap = 0.25, pxBeat = 72, rowH = 22, drag = null, zoom = 1;
  let range = null; // the section Play loops, in beats ({ a, b }), or null for the whole loop
  let step = [1, 0.5, 0.25, 0.125, 0.0625, 0.01].includes(+store.get('noteStep', 0.125)) ? +store.get('noteStep', 0.125) : 0.125;
  // How long new notes are, in beats: the last length you picked or stretched to (a quarter note to start).
  let lastLen = +store.get('noteLen', 1) > 0.04 && +store.get('noteLen', 1) <= 16 ? +store.get('noteLen', 1) : 1;
  let lenFree = store.get('noteLenFree', false) === true; // Free: stretch to any length, not just the grid
  const setLast = d => { lastLen = d; store.set('noteLen', d); };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const label = n => PITCH[n % 12] + (Math.floor(n / 12) - 1);
  const q = x => snap ? Math.round(x / snap) * snap : Math.round(x * 100) / 100;
  const rowOf = n => rows.indexOf(n);

  // The zoom is measured once when the editor opens (and when the window really changes size), never while
  // you edit: a scrollbar appearing must not shift every note.
  let measuredW = 0;
  function measure() {
    const phone = matchMedia('(max-width:899px)').matches;
    measuredW = scroller.clientWidth;
    pxBeat = (phone ? 52 : Math.max(56, Math.min(180, (measuredW - 90) / beats))) * zoom; // short loops fill the width
    rowH = role === 'drums' ? (phone ? 34 : 30) : (phone ? 24 : 20);
  }
  const layout = () => {};
  function rowsFor() {
    if (role === 'drums') return Array.from({ length: 16 }, (_, i) => 15 - i); // pad 16 at the top, the kick at the bottom
    const ns = events.map(e => e.n);
    const lo = Math.max(0, Math.min(48, ...ns.map(n => n - 7))), hi = Math.min(127, Math.max(84, ...ns.map(n => n + 7)));
    return Array.from({ length: hi - lo + 1 }, (_, i) => hi - i);
  }
  const drumNames = () => (app.catalogs.drums.find(k => k.id === sound) || app.catalogs.drums[0]).labels;

  function render() {
    layout();
    const W = beats * pxBeat, H = rows.length * rowH + TOP;
    grid.style.width = W + 'px'; grid.style.height = H + 'px'; grid.style.setProperty('--top', TOP + 'px');
    keys.style.paddingTop = TOP + 'px';
    grid.style.setProperty('--beat', pxBeat + 'px'); grid.style.setProperty('--row', rowH + 'px');
    keys.style.height = H + 'px'; keys.style.boxSizing = 'border-box';
    const names = role === 'drums' ? drumNames() : null;
    keys.replaceChildren(...rows.map(n => {
      const k = el('div', 'nk' + (role !== 'drums' && BLACK.has(n % 12) ? ' black' : '') + (role !== 'drums' && n % 12 === 0 ? ' c' : ''), role === 'drums' ? names[n] : label(n));
      k.style.height = rowH + 'px';
      return k;
    }));
    const shade = el('div', 'notes-rows');
    if (role !== 'drums') rows.forEach((n, i) => { if (BLACK.has(n % 12)) { const r = el('i'); r.style.top = TOP + i * rowH + 'px'; r.style.height = rowH + 'px'; shade.append(r); } });
    // The strip on top: bar numbers, and the section Play loops (drag across it to mark one)
    const bars = el('div', 'notes-ruler'); bars.id = 'notes-ruler';
    bars.title = 'Drag across here to loop just this part. Click to loop one bar from there.';
    for (let b = 0; b < beats; b++) { const t = el('span', b % 4 ? 'beat' : null, b % 4 ? '·' : String(b / 4 + 1)); t.style.left = b * pxBeat + 'px'; bars.append(t); }
    let band = null;
    if (range) {
      const s = el('div', 'nr-sel'); s.style.left = range.a * pxBeat + 'px'; s.style.width = (range.b - range.a) * pxBeat + 'px';
      const x = el('button', 'nr-x', '×'); x.type = 'button'; x.title = 'Loop the whole thing again'; x.setAttribute('aria-label', 'Loop the whole thing again');
      s.append(el('i', 'nr-edge a'), el('i', 'nr-edge b'), x); bars.append(s);
      band = el('div', 'notes-range'); band.style.left = range.a * pxBeat + 'px'; band.style.width = (range.b - range.a) * pxBeat + 'px';
    }
    const notes = events.map((e, i) => {
      const d = role === 'drums' ? Math.max(snap || 0.25, 0.25) : (e.d ?? 0.5);
      const r = rowOf(e.n); if (r < 0) return null;
      const n = el('div', 'nn' + (sel === i ? ' sel' : ''));
      n.dataset.i = i;
      n.style.left = e.b * pxBeat + 'px'; n.style.top = TOP + r * rowH + 1 + 'px';
      const wpx = Math.max(8, d * pxBeat - 2);
      n.style.width = wpx + 'px'; n.style.height = rowH - 2 + 'px';
      if (role !== 'drums' && wpx >= EDGE_MIN) n.append(el('i', 'nn-edge'), el('i', 'nn-edge nn-head')); // a handle at each end; tiny notes are all for moving
      return n;
    }).filter(Boolean);
    const ph = el('div', 'notes-ph'); ph.id = 'notes-ph';
    const st = scroller.scrollTop, sl = scroller.scrollLeft; // redrawing must never move what you're looking at
    grid.replaceChildren(bars, shade, ...(band ? [band] : []), ...notes, ph);
    placeHead();
    scroller.scrollTop = st; scroller.scrollLeft = sl;
    delBtn.disabled = sel == null;
    // Length buttons: the selected note's length, or the length for new notes
    $('notes-len').hidden = role === 'drums';
    const cur = sel != null ? (events[sel]?.d ?? 0.5) : lastLen;
    $('notes-len').querySelectorAll('[data-len]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.len === 'free' ? lenFree : !lenFree && Math.abs(+b.dataset.len - cur) < 1e-6)));
    $('notes-len-label').textContent = sel != null ? 'Length of this note' : 'Length of new notes';
    info.textContent = events.length + (events.length === 1 ? ' note' : ' notes') + ' · ' + beats / 4 + (beats === 4 ? ' bar' : ' bars');
    paintInspect();
  }

  /* ---- Fine-tuning: exact numbers for the selected note, and steps you choose ---- */
  const fmt = x => String(+x.toFixed(3));
  function paintInspect() {
    const e = sel != null ? events[sel] : null, on = Boolean(e);
    $('notes-inspect').dataset.on = String(on);
    $('ni-hint').textContent = on ? 'Bar ' + (Math.floor(e.b / 4) + 1) + ' · beat ' + fmt((e.b % 4) + 1) : 'Select a note';
    $('ni-hint').title = 'Start and Length are counted in beats (4 beats to a bar)';
    $('ni-d-wrap').hidden = role === 'drums';
    $('ni-n-label').textContent = role === 'drums' ? 'Sound' : 'Pitch';
    $('notes-inspect').querySelectorAll('.ni-step, input').forEach(x => { x.disabled = !on; });
    if (document.activeElement !== $('ni-b')) $('ni-b').value = on ? fmt(e.b + 1) : '';
    if (document.activeElement !== $('ni-d')) $('ni-d').value = on && role !== 'drums' ? fmt(e.d ?? 0.5) : '';
    $('ni-n').textContent = on ? (role === 'drums' ? drumNames()[e.n] : label(e.n)) : '—';
    $('ni-tight').textContent = on ? 'Tighten this note' : 'Tighten timing';
  }
  // Change the selected note and keep it selected (it may move in the list when the notes are re-sorted)
  function change(fn) {
    const e = sel != null ? events[sel] : null; if (!e) return;
    const n0 = e.n; fn(e);
    e.b = +Math.max(0, Math.min(beats - 0.01, e.b)).toFixed(4);
    if (role !== 'drums') e.d = +Math.max(0.01, Math.min(beats - e.b, e.d ?? 0.5)).toFixed(4);
    events.sort((a, c) => a.b - c.b || a.n - c.n); sel = events.indexOf(e);
    if (e.n !== n0) hear(e);
    commit(); render(); reveal(e);
  }
  function nudge(what, dir, big) {
    change(e => {
      if (what === 'b') e.b += dir * step;
      else if (what === 'd') e.d = (e.d ?? 0.5) + dir * step;
      else { // pitch: a semitone (an octave with Shift); drums: the next pad
        const lim = role === 'drums' ? 15 : 127;
        e.n = Math.max(0, Math.min(lim, e.n + dir * (big && role !== 'drums' ? 12 : 1)));
        if (role !== 'drums' && rowOf(e.n) < 0) { rows = rowsFor(); }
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
  typed('ni-b', (e, v) => { e.b = v - 1; });
  typed('ni-d', (e, v) => { e.d = v; });
  $('ni-step').value = String(step);
  $('ni-step').addEventListener('change', () => { step = +$('ni-step').value; store.set('noteStep', step); });
  // Tighten timing: put starts and ends on the Snap grid (1/16 when Snap is Free). Just the selected note, or all of them.
  $('ni-tight').addEventListener('click', () => {
    const g = snap || 0.25, on = x => +(Math.round(x / g) * g).toFixed(4);
    const list = sel != null ? [events[sel]] : events, keep = sel != null ? events[sel] : null;
    let moved = 0;
    for (const e of list) {
      const b = Math.min(beats - g, on(e.b)), end = role === 'drums' ? null : Math.max(b + g, Math.min(beats, on(e.b + (e.d ?? 0.5))));
      if (b !== e.b || (end != null && +(end - b).toFixed(4) !== e.d)) moved++;
      e.b = b; if (end != null) e.d = +(end - b).toFixed(4);
    }
    events.sort((a, c) => a.b - c.b || a.n - c.n); if (keep) sel = events.indexOf(keep);
    if (moved) commit();
    render();
    info.textContent = moved ? 'Tightened ' + moved + (moved === 1 ? ' note' : ' notes') + ' to the ' + ({ 1: '1/4', 0.5: '1/8', 0.25: '1/16' }[g] || 'grid') + ' grid' : 'Already on the grid';
  });
  function setZoom(z) {
    const mid = (scroller.scrollLeft + scroller.clientWidth / 2) / pxBeat;
    zoom = Math.max(0.5, Math.min(4, z)); measure(); render();
    scroller.scrollLeft = Math.max(0, mid * pxBeat - scroller.clientWidth / 2);
  }
  $('ni-zin').addEventListener('click', () => setZoom(zoom * 1.5));
  $('ni-zout').addEventListener('click', () => setZoom(zoom / 1.5));
  ['ni-zin', 'ni-zout', 'ni-tight'].forEach(id => $(id).addEventListener('mousedown', ev => ev.preventDefault()));

  // Play a note so you hear what you placed. Each preview stops the pitch it started (the note may have moved on since).
  function hear(e) {
    if (Engine.state() !== 'running') return;
    if (role === 'drums') { Engine.drumOn(e.k, e.n, 100); return; }
    const n = e.n;
    Engine.synthOn(e.k, n, 100); setTimeout(() => Engine.synthOff(n), 220);
  }
  function apply() { app.looper.setLayerEvents(layerId, copy(events)); paintHist(); }
  function commit() { hist.push(base); if (hist.length > 80) hist.shift(); fut = []; base = copy(events); apply(); }
  function undo() { if (!hist.length) return; fut.push(copy(events)); events = hist.pop(); base = copy(events); sel = null; apply(); render(); }
  function redo() { if (!fut.length) return; hist.push(copy(events)); events = fut.pop(); base = copy(events); sel = null; apply(); render(); }
  function paintHist() { $('notes-undo').disabled = !hist.length; $('notes-redo').disabled = !fut.length; }

  // ---- play this track on its own (or the whole loop), with a playhead over the notes
  function paintPlay() {
    const on = app.looper.state() !== 'stopped';
    $('notes-play').textContent = on ? '■ Stop' : '▶ Play'; $('notes-play').setAttribute('aria-pressed', String(on));
    $('notes-solo').setAttribute('aria-pressed', String(solo));
  }
  function frame() {
    if (!dialog.open) { raf = 0; return; }
    raf = requestAnimationFrame(frame);
    placeHead(true);
    paintPlay();
  }
  // The playhead is always on screen: where it's playing, or (stopped) where Play will start. The view follows it.
  function placeHead(follow) {
    const ph = $('notes-ph'); if (!ph) return;
    const p = app.looper.position(), idle = p == null, at = idle ? (range ? range.a : 0) : p;
    ph.classList.toggle('idle', idle); ph.style.left = at * pxBeat + 'px';
    if (follow && !idle && !drag) {
      const x = at * pxBeat, L = scroller.scrollLeft, w = scroller.clientWidth - 64;
      if (x < L || x > L + w - 30) scroller.scrollLeft = Math.max(0, x - 40);
    }
  }
  function setRange(r) {
    range = r;
    app.looper.setRange(r);
    render();
    info.textContent = r ? 'Looping ' + (r.b - r.a === 1 && r.a % 1 === 0 ? 'beat ' + fmt(r.a + 1) : 'beats ' + fmt(r.a + 1) + '–' + fmt(r.b)) + ' · × on the strip plays the whole loop' : events.length + (events.length === 1 ? ' note' : ' notes') + ' · whole loop';
  }
  $('notes-play').addEventListener('click', async () => {
    await Engine.unlock();
    if (app.looper.state() !== 'stopped') { app.looper.togglePlay(); started = false; }
    else { app.looper.audition(solo ? layerId : null); app.looper.setRange(range); app.looper.togglePlay(); started = true; }
    paintPlay();
  });
  dialog.querySelectorAll('.notes-tools button').forEach(b => b.addEventListener('mousedown', e => e.preventDefault())); // clicking doesn't leave focus on a button
  $('notes-solo').addEventListener('click', () => {
    solo = !solo; store.set('notesSolo', solo);
    if (app.looper.state() !== 'stopped') app.looper.audition(solo ? layerId : null);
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
    const hit0 = ev.target.closest('.nn');
    if (ev.pointerType === 'touch' && !hit0) { tap = { x: ev.clientX, y: ev.clientY, id: ev.pointerId }; return; }
    ev.preventDefault();
    const p = at(ev), hit = hit0;
    if (hit) {
      const i = +hit.dataset.i, e = events[i];
      sel = i;
      // Stretch from either end (the head moves the start, the tail the end); anywhere else moves the note.
      const r = hit.getBoundingClientRect(), zone = Math.min(ev.pointerType === 'touch' ? 18 : 12, r.width / 3);
      const can = role !== 'drums' && r.width >= EDGE_MIN;
      const mode = can && r.right - ev.clientX <= zone ? 'size' : can && ev.clientX - r.left <= zone ? 'head' : 'move';
      drag = { mode, i, x0: p.x, row0: p.row, b0: e.b, n0: e.n, d0: e.d ?? 0.5, moved: false, cx: ev.clientX, cy: ev.clientY, live: false };
    } else {
      const n = rows[Math.max(0, Math.min(rows.length - 1, p.row))];
      const b = Math.max(0, Math.min(beats - (snap || 0.25), snap ? Math.floor(p.x / snap) * snap : q(p.x)));
      const e = { b: +b.toFixed(4), r: role, k: sound, n };
      if (role !== 'drums') e.d = Math.min(lastLen, beats - e.b);
      events.push(e); sel = events.length - 1;
      drag = { mode: role === 'drums' ? 'none' : 'size', i: sel, x0: p.x, row0: p.row, b0: e.b, n0: n, d0: e.d, moved: true, added: true, cx: ev.clientX, cy: ev.clientY, live: false };
      hear(e);
    }
    try { grid.setPointerCapture(ev.pointerId); } catch {}
    render();
  });
  grid.addEventListener('pointermove', ev => {
    if (!drag || drag.mode === 'none') return;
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
      render(); return;
    }
    const p = at(ev), e = events[drag.i], dx = ev.clientX - drag.cx, dy = ev.clientY - drag.cy;
    if (!drag.live) { // a click that wobbles a pixel or two is still a click
      if (Math.abs(dx) < (drag.added ? 8 : 5) && Math.abs(dy) < 6) return;
      drag.live = true;
    }
    if (drag.mode === 'move') {
      const d = role === 'drums' ? 0.25 : (e.d ?? 0.5);
      // move by whole grid steps from where the note was, so a note that sits off the grid keeps its feel
      const b = Math.max(0, Math.min(beats - Math.min(d, beats), drag.b0 + q(dx / pxBeat)));
      const r = Math.max(0, Math.min(rows.length - 1, rowOf(drag.n0) + Math.round(dy / rowH)));
      const n = rows[r];
      if (b !== e.b || n !== e.n) { drag.moved = true; if (n !== e.n) { e.n = n; hear(e); } e.b = +b.toFixed(4); render(); }
    } else if (drag.mode === 'size' || drag.mode === 'head') {
      // Free (or holding Option/Alt): any length. Otherwise ends land on the grid you picked under Snap.
      const free = lenFree || ev.altKey || !snap, step = free ? 0.01 : snap, min = free ? 0.05 : snap;
      const qe = x => Math.round(x / step) * step;
      if (drag.mode === 'size') {
        const endB = Math.max(e.b + min, Math.min(beats, free ? drag.b0 + drag.d0 + (p.x - drag.x0) : qe(drag.b0 + drag.d0 + (p.x - drag.x0))));
        const d = +(endB - e.b).toFixed(4);
        if (d !== e.d) { e.d = d; drag.moved = true; drag.sized = true; render(); }
      } else { // the head: the end stays put
        const endB = drag.b0 + drag.d0;
        const raw = drag.b0 + (p.x - drag.x0);
        const b = +Math.max(0, Math.min(endB - min, free ? raw : qe(raw))).toFixed(4);
        if (b !== e.b) { e.b = b; e.d = +(endB - b).toFixed(4); drag.moved = true; drag.sized = true; render(); }
      }
    }
  });
  const end = () => {
    if (drag && (drag.mode === 'range' || drag.mode === 'range-edge')) {
      // a click on the strip (no drag): loop one bar from there
      const r = drag.mode === 'range' && !drag.live ? { a: drag.a0, b: Math.min(beats, drag.a0 + 4) } : range;
      drag = null; setRange(r); return;
    }
    if (!drag) return; const changed = drag.moved, obj = events[drag.i]; if (drag.sized) setLast(obj.d); drag = null; Engine.panic('live'); if (changed) { events.sort((a, b) => a.b - b.b || a.n - b.n); sel = events.indexOf(obj); commit(); } render(); };
  grid.addEventListener('pointerup', ev => {
    if (tap && tap.id === ev.pointerId) { // a tap on empty space: add a note there
      const moved = Math.hypot(ev.clientX - tap.x, ev.clientY - tap.y) > 8; tap = null;
      if (moved) return;
      const p = at(ev); if (p.row < 0) return; const n = rows[Math.min(rows.length - 1, p.row)];
      const b = Math.max(0, Math.min(beats - (snap || 0.25), snap ? Math.floor(p.x / snap) * snap : q(p.x)));
      const e = { b: +b.toFixed(4), r: role, k: sound, n }; if (role !== 'drums') e.d = Math.min(lastLen, beats - e.b);
      events.push(e); hear(e); events.sort((a, c) => a.b - c.b || a.n - c.n); sel = events.indexOf(e); commit(); render();
      return;
    }
    end();
  });
  grid.addEventListener('pointercancel', () => { tap = null; end(); }); // the browser took the touch to scroll

  function del() {
    if (sel == null) return;
    events.splice(sel, 1); sel = null;
    if (!events.length) { info.textContent = 'An empty track is removed when you close the editor.'; }
    commit(); render();
  }
  delBtn.addEventListener('click', del);
  dialog.addEventListener('keydown', ev => {
    // Space plays or stops here too, and never re-presses the button you clicked last
    if (ev.key === ' ' && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.target.closest('select,input,textarea')) {
      ev.preventDefault(); ev.stopPropagation();
      if (!ev.repeat) { document.activeElement?.blur?.(); $('notes-play').click(); }
      return;
    }
    if ((ev.key === 'Backspace' || ev.key === 'Delete') && !ev.target.closest('select,input')) { ev.preventDefault(); del(); }
    if (!ev.target.closest('select,input,textarea') && !ev.metaKey && !ev.ctrlKey) {
      const arrows = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 1, ArrowDown: -1 };
      if (ev.key in arrows && sel != null) {
        ev.preventDefault();
        const dir = arrows[ev.key];
        if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') nudge('n', dir, ev.shiftKey);
        else if (ev.shiftKey && role !== 'drums') nudge('d', dir);
        else nudge('b', dir);
        return;
      }
      if (ev.key === 'Tab' && events.length) { // jump from note to note, in time order
        ev.preventDefault();
        sel = sel == null ? (ev.shiftKey ? events.length - 1 : 0) : (sel + (ev.shiftKey ? -1 : 1) + events.length) % events.length;
        hear(events[sel]); render(); reveal(events[sel]);
        return;
      }
      if (ev.key === 'Escape' && sel != null) { ev.preventDefault(); sel = null; render(); return; }
    }
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'z') { ev.preventDefault(); ev.stopPropagation(); (ev.shiftKey ? redo : undo)(); }
    else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'y') { ev.preventDefault(); ev.stopPropagation(); redo(); }
  });
  $('notes-undo').addEventListener('click', undo);
  $('notes-redo').addEventListener('click', redo);
  dialog.querySelectorAll('[data-snap]').forEach(b => b.addEventListener('click', () => {
    snap = +b.dataset.snap;
    dialog.querySelectorAll('[data-snap]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  }));
  $('notes-len').querySelectorAll('[data-len]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.len === 'free') { lenFree = !lenFree; store.set('noteLenFree', lenFree); render(); return; }
    lenFree = false; store.set('noteLenFree', false);
    const d = +b.dataset.len;
    setLast(d);
    if (sel != null && events[sel]) { const e = events[sel]; e.d = Math.max(0.05, Math.min(d, beats - e.b)); hear(e); commit(); }
    render();
  }));
  $('notes-done').addEventListener('click', () => { dialog.close(); closed(); });
  // Leaving the editor (Done, Escape or the close event, whichever comes first): stop what it started, tidy up.
  function closed() {
    if (dialog.open || layerId == null) return; // reopened before this ran, or already done
    Engine.panic('live');
    if (started && app.looper.state() !== 'stopped') app.looper.togglePlay();
    started = false; app.looper.audition(null); app.looper.setRange(null); range = null;
    if (!events.length) app.looper.removeLayerById(layerId);
    layerId = null;
  }
  dialog.addEventListener('close', closed);

  function open(id) {
    const l = app.looper.layerById(id); if (!l || l.kind === 'audio') return;
    layerId = id; events = l.events.map(e => ({ b: e.b, r: e.r, k: e.k, n: e.n, ...(e.d !== undefined ? { d: e.d } : {}) }));
    hist = []; fut = []; base = copy(events); paintHist();
    role = events[0]?.r || 'synth'; sound = events[0]?.k || ''; beats = app.looper.beats(); sel = null;
    title.textContent = l.name;
    dialog.showModal();
    zoom = 1; range = null; rows = rowsFor(); measure(); render(); paintPlay();
    if (app.looper.state() !== 'stopped') app.looper.audition(solo ? id : null);
    if (!raf) raf = requestAnimationFrame(frame);
    // start at the notes: scroll so the lowest-pitched cluster is in view
    if (events.length && role !== 'drums') {
      const mid = events.reduce((s, e) => s + rowOf(e.n), 0) / events.length;
      scroller.scrollTop = Math.max(0, mid * rowH - scroller.clientHeight / 2);
    } else scroller.scrollTop = 0;
    scroller.scrollLeft = 0;
  }
  new ResizeObserver(() => { if (dialog.open && Math.abs(scroller.clientWidth - measuredW) > 40) { measure(); render(); } }).observe(scroller);
  app.notesEditor = { open };
}
