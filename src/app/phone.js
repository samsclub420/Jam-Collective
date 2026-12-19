import { $ } from '../lib/dom.js';
import { app } from './app.js';

/* ================= The phone app =================
 * On a phone the same app wears a different frame: the name and a ⋯ menu on top, the music filling the screen, the player
 * at the bottom by your thumb, and everything else in sheets that slide up. The controls themselves are the computer's
 * own (moved here, or pressed for you), so both always do exactly the same. Looks: src/styles/phone.css, all under html.phone. */
const ICON = {
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>', back: '<path d="M15 5l-7 7 7 7"/>', plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>',
  share: '<path d="M12 15V4M8 8l4-4 4 4M5 13v6h14v-6"/>', export: '<path d="M12 4v11M8 11l4 4 4-4M5 19h14"/>', clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>', file: '<path d="M7 3h7l4 4v14H7zM12 11v6M9 14h6"/>', undo: '<path d="M9 5l-5 5 5 5M4 10h11a5 5 0 0 1 0 10h-3"/>', redo: '<path d="M15 5l5 5-5 5M20 10H9a5 5 0 0 0 0 10h3"/>',
  section: '<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/>', paste: '<rect x="6" y="5" width="12" height="16" rx="2"/><path d="M9 5V3h6v2"/>', mark: '<path d="M6 21V4h11l-2 4 2 4H6"/>', follow: '<path d="M4 12h13M12 6l6 6-6 6M21 5v14"/>', metro: '<path d="M9 3h6l3.5 18h-13zM12 15l5-9"/>', people: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-4 3-6 6-6s6 2 6 6M16 5a3 3 0 0 1 0 6M18 14c2 1 3 3 3 6"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>', input: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>', refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>', mixer: '<path d="M6 4v16M12 4v16M18 4v16"/><circle cx="6" cy="14" r="2"/><circle cx="12" cy="8" r="2"/><circle cx="18" cy="15" r="2"/>', trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  notes: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>', loop: '<path d="M17 3l3 3-3 3M4 11V9a3 3 0 0 1 3-3h13M7 21l-3-3 3-3M20 13v2a3 3 0 0 1-3 3H4"/>', spark: '<path d="M12 3l2 6 6 3-6 3-2 6-2-6-6-3 6-3z"/>', keys: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v8M15 5v8"/>', sing: '<path d="M4 12c2-6 4-6 6 0s4 6 6 0 3-4 4-2"/>',
  split: '<path d="M12 3v18M8 8l-4 4 4 4M16 8l4 4-4 4"/>', copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>', mute: '<path d="M4 9v6h4l5 4V5L8 9zM17 9l4 6M21 9l-4 6"/>', vol: '<path d="M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12"/>', down: '<path d="M12 5v14M6 13l6 6 6-6"/>', up: '<path d="M12 19V5M6 11l6-6 6 6"/>', fx: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  join: '<path d="M4 8h6v8H4M20 8h-6v8h6"/>', cut: '<circle cx="6" cy="7" r="2.5"/><circle cx="6" cy="17" r="2.5"/><path d="M8 9l12 9M8 15l12-9"/>', takes: '<path d="M4 6h16M4 12h16M4 18h10"/>', auto: '<path d="M3 17c4 0 4-10 9-10s4 7 9 7"/>', pen: '<path d="M4 20l1-5L16 4l4 4L9 19z"/>', color: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>', rec: '<circle cx="12" cy="12" r="6"/>', solo: '<path d="M4 14v-2a8 8 0 0 1 16 0v2M4 14h4v6H4zM16 14h4v6h-4z"/>', select: '<path d="M5 12l4 4L19 6"/>'
};
const svg = n => '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICON[n] || '') + '</svg>';

export function initPhone() {
  const q = matchMedia('(max-width:899px)'), root = document.documentElement;
  const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html !== undefined) n.innerHTML = html; if (tag === 'button') n.type = 'button'; return n; };
  const btn = (cls, icon, label, fn) => { const b = el('button', cls, svg(icon)); b.setAttribute('aria-label', label); b.addEventListener('click', fn); return b; };
  const press = id => { const n = typeof id === 'string' ? $(id) : id; if (n && !n.disabled) n.click(); };
  const on = id => { const n = $(id); return Boolean(n && !n.hidden && !n.disabled); }, pressed = id => $(id)?.getAttribute('aria-pressed') === 'true';

  /* ---- borrowing the computer's controls: each leaves a marker behind and goes back there on a wide screen ---- */
  const home = new Map();
  const borrow = (n, host) => { if (!n) return; if (!home.has(n)) { const m = document.createComment('phone'); n.before(m); home.set(n, m); } host.append(n); };
  const giveBack = n => { const m = home.get(n); if (!m) return; if (m.parentNode) m.replaceWith(n); home.delete(n); };

  /* ---- sheets ---- */
  const veil = el('div', 'ph-veil'), sheet = el('section', 'ph-sheet'); veil.hidden = true; sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true'); veil.append(sheet); let lent = [], backTo = null;
  function closeSheet() { if (veil.hidden) return; veil.hidden = true; lent.forEach(giveBack); lent = []; sheet.replaceChildren(); try { backTo?.focus?.({ preventScroll: true }); } catch {} }
  function openSheet(title, parts) { // parts: { items } rows, { tiles } big buttons, { nodes } the computer's own controls, or an element
    if (!veil.hidden) closeSheet(); backTo = document.activeElement; const head = el('header', 'ph-sheet-head', '<i></i>'), h = el('h2'); h.textContent = title; head.append(h, btn('ph-ic', 'x', 'Close', closeSheet)); sheet.append(head); swipe(head, sheet, closeSheet); sheet.setAttribute('aria-label', title);
    const body = el('div', 'ph-sheet-body'); sheet.append(body);
    for (const p of parts.filter(Boolean)) {
      if (p instanceof Element) { body.append(p); continue; }
      if (p.label) { const l = el('p', 'ph-label'); l.textContent = p.label; body.append(l); }
      if (p.nodes) { const w = el('div', 'ph-lent ' + (p.cls || '')); body.append(w); for (const n of p.nodes) { borrow(n, w); lent.push(n); } }
      const box = p.items ? el('div', 'ph-items') : p.tiles ? el('div', 'ph-tiles') : null; if (!box) continue;
      for (const it of (p.items || p.tiles).filter(Boolean)) {
        const b = el('button', (it.danger ? 'danger ' : '') + (it.cls || ''), svg(it.icon)), t = el('span'); t.textContent = it.label; if (it.sub) { const s = el('small'); s.textContent = it.sub; t.append(s); } b.append(t);
        if (it.on !== undefined) b.setAttribute('aria-pressed', String(Boolean(it.on))); b.disabled = Boolean(it.off); b.addEventListener('click', () => { if (!it.stay) closeSheet(); it.run(); if (it.stay) it.stay(); }); box.append(b);
      }
      body.append(box);
    }
    veil.hidden = false; body.scrollTop = 0;
  }
  veil.addEventListener('click', e => { if (e.target === veil) closeSheet(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !veil.hidden) { e.stopPropagation(); closeSheet(); } }, true);
  // pull a sheet down by its top to close it
  function swipe(handle, box, close) {
    let y0 = null; const move = e => { if (y0 == null) return; const d = Math.max(0, e.clientY - y0); box.style.transition = 'none'; box.style.transform = d ? 'translateY(' + d + 'px)' : ''; };
    const end = e => { if (y0 == null) return; const d = e.clientY - y0; y0 = null; box.style.transition = ''; box.style.transform = ''; if (e.type === 'pointerup' && d > 80) close(); };
    handle.addEventListener('pointerdown', e => { if (!root.classList.contains('phone') || e.target.closest('button,input,select,a')) return; y0 = e.clientY; try { handle.setPointerCapture(e.pointerId); } catch {} }); handle.addEventListener('pointermove', move); for (const t of ['pointerup', 'pointercancel']) handle.addEventListener(t, end);
  }
  document.querySelectorAll('dialog').forEach(d => { const h = d.querySelector('.dialog-title'); if (h) swipe(h, d, () => (d.querySelector('.close') || { click: () => d.close() }).click()); });

  /* ---- the frame ---- */
  const top = el('header', 'ph-top'), dock = el('section', 'ph-dock'), ctx = el('div', 'ph-ctx'), toast = el('p', 'ph-toast'); dock.setAttribute('aria-label', 'Player'); ctx.hidden = true; toast.setAttribute('aria-hidden', 'true');
  const back = btn('ph-ic ph-back', 'back', 'Back', () => press(document.querySelector('main > section:not([hidden]) [data-back]'))), name = el('h1', 'ph-name');
  const slot = (host, f) => { const s = el('div', 'ph-slot'); s.dataset.for = f; host.append(s); return s; };
  top.append(back, name); const tSong = slot(top, 'song'), tLoop = slot(top, 'looper'), tPlay = slot(top, 'pads'); top.append(btn('ph-ic ph-more', 'more', 'More', more));
  const dSong = slot(dock, 'song'), dLoop = slot(dock, 'loop'), src = btn('ph-ic ph-src', 'keys', 'What to record', source); dock.append(src);
  const strip = el('div', 'ph-strip'); // Play: how far into the loop (or your take) you are
  const songTools = el('div', 'ph-tools'), loopTools = el('div', 'ph-tools');
  const chip = (cls, icon, text, fn) => { const b = el('button', 'ph-chip ' + cls, icon ? svg(icon) : ''), t = el('span'); t.textContent = text; b.append(t); b.addEventListener('click', fn); return b; };
  const songSet = chip('', '', '', () => openSheet('Song tempo', [{ nodes: [document.querySelector('.arr-tempo')], cls: 'tempo' }, { label: 'Blocks line up to', nodes: [$('arr-snap').closest('label')] }, { items: [{ icon: 'follow', label: 'Follow the song while it plays', on: pressed('arr-follow'), run: () => press('arr-follow') }] }])), loopSet = chip('', '', '', () => openSheet('Loop settings', [{ nodes: [document.querySelector('.lv-settings')] }]));
  songTools.append(chip('gold', 'plus', 'Add', addSong), songSet, el('i'), btn('ph-ic', 'minus', 'Zoom out', () => press('arr-zout')), btn('ph-ic', 'plus', 'Zoom in', () => press('arr-zin')));
  loopTools.append(chip('gold', 'plus', 'Add', addLoop), loopSet, el('i'), chip('', '', 'To song', () => press($('lab-back').hidden ? 'add-to-song' : 'lab-back')));

  function addSong() { openSheet('Add to your song', [{ items: [{ icon: 'notes', label: 'Sounds', sub: 'Ready-made beats, bass, chords and hits', run: () => app.browser.open(true) }, { icon: 'keys', label: 'New track', sub: 'Keys, drums, your instrument, or a file', run: () => press('arr-add-track') }, { icon: 'loop', label: 'One of your loops', sub: 'Each of its instruments gets a track', run: () => press('arr-add-loop') }, on('arr-paste') && { icon: 'paste', label: 'Paste', run: () => press('arr-paste') }] }]); }
  function addLoop() { openSheet('Add to your loop', [{ items: [{ icon: 'notes', label: 'Sounds', sub: 'Ready-made beats, bass, chords and hits', run: () => app.browser.open(true) }, { icon: 'keys', label: 'Play it yourself', sub: 'Pads and keys, then press Record', run: () => app.View.show('pads') }, { icon: 'spark', label: 'Compose', sub: 'Writes parts in your key', run: () => press('compose-open') }, { icon: 'sing', label: 'Sing it', sub: 'Hum a line: it becomes notes', run: () => press('sing-rec') }] }]); }
  function more() {
    const v = app.View.current(), song = v === 'song', loop = v === 'looper', pads = v === 'pads', go = (icon, label, id, x = {}) => ({ icon, label, run: () => press(id), ...x });
    openSheet(song ? 'Song' : loop ? 'Loop' : pads ? 'Play' : 'Menu', [
      pads && { label: 'Next recording: how many bars', nodes: [document.querySelector('.play-bars')], cls: 'bars' },
      pads && { items: [{ icon: src.dataset.k || 'keys', label: 'Record with', sub: pressed('input-rec') ? 'My instrument' : 'Keys & pads', run: source }, on('tune') && go('notes', 'Key and scale', 'tune', { sub: $('tune').textContent.trim() }), go('undo', 'Undo the last take', 'loop-undo', { off: !on('loop-undo') })] },
      song && { tiles: [go('share', 'Share', 'song-share'), go('export', 'Export', 'song-export'), go('clock', 'Versions', 'song-versions'), go('file', 'New song', 'song-new')] },
      loop && { tiles: [go('mixer', 'Mixer', 'open-mixer'), go('export', 'Export', 'export-open'), go('file', 'New loop', 'studio-new'), go('trash', 'Clear', 'loop-clear', { off: !on('loop-clear') })] },
      song && { items: [go('redo', 'Redo', 'song-redo', { off: !on('song-redo') }), go('section', 'Select a stretch of a track', 'arr-range-btn', { sub: 'Then drag along the track', on: pressed('arr-range-btn') }), go('mark', 'Drop a mark at the play line', 'arr-pin-add')] },
      loop && { items: [go('redo', 'Redo', 'loop-redo', { off: !on('loop-redo') })] },
      { label: 'App', items: [go('metro', 'Metronome', 'metronome'), go('people', 'Partner Jam', 'partner-room', { sub: 'Play together from different places' }), !$('chat-open').hidden && go('chat', 'Room chat', 'chat-open'), { icon: 'input', label: 'Input setup', sub: 'Microphone, guitar, tuner and amp', run: () => app.View.show('record') }, go('refresh', 'Refresh the app', 'refresh-btn')] }
    ]);
  }
  // Play is about the 16 pads: no player bar there, just a small Play and Record beside the sound's name
  function seat() {
    if (!root.classList.contains('phone')) return; const pads = app.View.is('pads'); for (const id of ['loop-main-play', 'loop-main-rec']) borrow($(id), pads ? tPlay : dLoop); if (!pads) borrow($('lv-pos'), dLoop);
  }
  function source() {
    if (app.View.is('song')) { openSheet('Record with', [{ nodes: [document.querySelector('.song-recwith')], cls: 'with' }]); return; }
    const inst = pressed('input-rec'), set = want => { if (pressed('input-rec') !== want) press('input-rec'); };
    openSheet('Record with', [{ items: [{ icon: 'keys', label: 'Keys & pads', on: !inst, run: () => set(false) }, { icon: 'input', label: 'My instrument', sub: 'Guitar, voice: from your mic or interface', on: inst, run: () => set(true) }, { icon: 'sing', label: 'Sing: it becomes notes', run: () => press('sing-rec') }] }, { items: [{ icon: 'mixer', label: 'Input setup', run: () => app.View.show('record') }] }]);
  }

  /* ---- a track: tap its name ---- */
  const headOf = ti => document.querySelector('.arr-head[data-ti="' + ti + '"]');
  function slider(label, get, opts) { // moves the track's own slider
    const w = el('label', 'ph-slide'), s = el('span'), i = el('input'), n = el('b'), o = get(); s.textContent = label; i.type = 'range'; for (const k of ['min', 'max', 'step']) i[k] = o[k]; i.value = o.value; const show = () => { n.textContent = opts(+i.value); }; show();
    for (const t of ['input', 'change']) i.addEventListener(t, () => { const x = get(); if (!x) return; x.value = i.value; x.dispatchEvent(new Event(t, { bubbles: true })); show(); }); w.append(s, i, n); return w;
  }
  function trackSheet(ti) {
    const h = headOf(ti); if (!h) return; const f = c => () => headOf(ti)?.querySelector(c), press1 = c => () => press(f(c)()), is = c => f(c)()?.getAttribute('aria-pressed') === 'true', by = t => [...headOf(ti).querySelectorAll('.arr-hb')].find(b => b.textContent === t), last = document.querySelectorAll('.arr-head[data-ti]').length - 1, again = () => trackSheet(ti);
    openSheet(h.querySelector('.arr-tname').textContent, [
      { tiles: [{ icon: 'rec', label: 'Record', cls: 'rec', on: is('.arm'), run: press1('.arm'), stay: again }, { icon: 'mute', label: 'Mute', on: by('M').getAttribute('aria-pressed') === 'true', run: () => press(by('M')), stay: again }, { icon: 'solo', label: 'Solo', on: by('S').getAttribute('aria-pressed') === 'true', run: () => press(by('S')), stay: again }, { icon: 'fx', label: 'Mix', run: press1('.mixb') }] },
      slider('Volume', f('.arr-vol'), v => Math.round(v * 100) + '%'), slider('Pan', f('.arr-pan'), v => (Math.abs(v) < 0.03 ? 'Center' : Math.round(Math.abs(v) * 100) + (v < 0 ? ' L' : ' R'))),
      { items: [{ icon: 'keys', label: h.dataset.kind === 'audio' ? 'Input' : 'Instrument', sub: h.querySelector('.arr-sound').textContent.replace(' ▾', ''), run: press1('.arr-sound') }, h.dataset.kind === 'audio' && { icon: 'notes', label: 'Change instrument', sub: 'Plays what you recorded with another sound', run: () => app.song.changeInstrument(ti) }, { icon: 'auto', label: 'Automation', sub: 'Draw volume, pan and effects over time', on: is('.auto'), run: press1('.auto') }, { icon: 'copy', label: 'Duplicate track', run: press1('.dup') }, { icon: 'pen', label: 'Rename', run: press1('.arr-tname') }, { icon: 'color', label: 'Color', run: press1('.arr-dot') }, ti > 0 && { icon: 'up', label: 'Move up', run: () => app.song.moveTrack(ti, ti - 1) }, ti < last && { icon: 'down', label: 'Move down', run: () => app.song.moveTrack(ti, ti + 1) }, { icon: 'trash', label: 'Delete track', danger: true, run: press1('.del') }] }
    ]);
  }
  $('arr-grid').addEventListener('click', e => { if (!root.classList.contains('phone')) return; const h = e.target.closest('.arr-head[data-ti]'); if (!h || !e.isTrusted && !e.detail || e.target.closest('.arr-hb')) return; e.preventDefault(); e.stopPropagation(); trackSheet(+h.dataset.ti); }, true);
  function layerSheet(row) {
    const c = s => row.querySelector(s), p = s => () => press(c(s)), is = s => c(s)?.getAttribute('aria-pressed') === 'true', audio = row.dataset.kind === 'audio';
    openSheet(c('.lv-name').textContent, [{ tiles: [{ icon: 'mute', label: 'Mute', on: is('.lv-m'), run: p('.lv-m') }, { icon: 'solo', label: 'Solo', on: is('.lv-s'), run: p('.lv-s') }, { icon: 'fx', label: 'Mix', run: p('.lv-num') }, { icon: audio ? 'cut' : 'notes', label: audio ? 'Edit' : 'Notes', run: p('.lv-e') }] }, { items: [audio && { icon: 'notes', label: 'Change instrument', sub: 'Plays what you recorded with another sound', run: p('.lv-i') }, { icon: 'copy', label: 'Duplicate track', run: p('.lv-d') }, { icon: 'trash', label: 'Delete track', danger: true, run: p('.lv-x') }] }]);
  }
  $('lv-tracks').addEventListener('click', e => { if (!root.classList.contains('phone') || (!e.isTrusted && !e.detail)) return; const h = e.target.closest('.lv-row:not(.partner):not(.recording) .lv-head'); if (!h || e.target.closest('.lv-m,.lv-s')) return; e.preventDefault(); e.stopPropagation(); layerSheet(h.closest('.lv-row')); }, true);

  /* ---- what you can do with the selected block (or stretch): a row of actions over the player ---- */
  const REGION = [['rg-edit', 'notes', 'Notes'], ['rg-take-notes', 'notes', 'Notes'], ['rg-inst', 'keys', 'Instrument'], ['rg-takes', 'takes', 'Takes'], ['rg-split', 'split', 'Split'], ['rg-dup', 'copy', 'Duplicate'], ['rg-join', 'join', 'Join'], ['rg-mute', 'mute', null], ['vol', 'vol', 'Volume'], ['rg-mix', 'fx', 'Mix'], ['rg-oct-down', 'down', 'Octave'], ['rg-oct-up', 'up', 'Octave'], ['rg-silence', 'cut', 'No gaps'], ['rg-lab', 'loop', 'To Make'], ['more', 'select', 'Select more'], ['rg-del', 'trash', 'Delete']];
  const RANGE = [['rs-cut', 'cut', 'Cut'], ['rs-copy', 'copy', 'Copy'], ['rs-mute', 'mute', 'Mute'], ['rs-mix', 'fx', 'Mix'], ['rs-del', 'trash', 'Delete'], ['rs-close', 'join', 'Close gap']];
  let ctxKey = '', rq = 0;
  function paintCtx() {
    rq = 0; const song = app.View?.is('song') && root.classList.contains('phone'), range = song && $('arr-range-tools').dataset.on === 'true', reg = song && !range && $('arr-region-tools').dataset.on === 'true';
    const oct = !document.querySelector('.rg-oct').hidden, list = (range ? RANGE : reg ? REGION : []).filter(([id]) => (id.startsWith('rg-oct') ? oct : !$(id) || !$(id).hidden)), multi = Boolean(app.song?.multi?.());
    const key = list.map(([id, , l]) => id + ($(id)?.disabled ? '-' : '') + (l ?? $(id).textContent)).join() + multi; if (key === ctxKey) return; ctxKey = key; const x = ctx.scrollLeft; ctx.hidden = !list.length; if (!list.length) { ctx.replaceChildren(); return; }
    ctx.replaceChildren(btn('ph-ctx-x', 'x', 'Done', () => (range ? press('rs-clear') : app.song.deselect())), ...list.map(([id, icon, label]) => {
      const b = el('button', id === 'rg-del' || id === 'rs-del' ? 'danger' : '', svg(icon)), t = el('span'), n = $(id); t.textContent = label ?? n.textContent; b.append(t); if (id === 'more') b.setAttribute('aria-pressed', String(multi)); if (n?.disabled) b.classList.add('dim');
      b.addEventListener('click', () => {
        if (id === 'vol') { openSheet('Volume and fades', [{ nodes: [document.querySelector('.rg-vol')] }, { nodes: [...document.querySelectorAll('#arr-region-tools .rg-fade')], cls: 'two' }]); return; }
        if (id === 'more') { app.song.multi(!multi); ctxKey = ''; paintCtx(); if (!multi) show('Tap more blocks to add them'); return; }
        if (n.disabled) { show('Tap the numbers on top to put the play line inside this block, then Split'); return; } press(n);
      }); return b;
    })); ctx.scrollLeft = x;
  }
  const soon = () => { if (!rq) rq = requestAnimationFrame(() => { paintCtx(); sync(); }); };
  for (const id of ['arr-region-tools', 'arr-range-tools']) new MutationObserver(soon).observe($(id), { attributes: true, childList: true, characterData: true, subtree: true });

  /* ---- short messages: they float over the player for a moment ---- */
  let toastT = 0; function show(t) { toast.textContent = t; toast.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => toast.classList.remove('on'), Math.max(2600, t.length * 48)); }
  for (const id of ['song-status', 'room-notice']) { let was = ''; new MutationObserver(() => { const t = $(id).textContent.trim(); if (t && t !== was && root.classList.contains('phone')) show(t); was = t; }).observe($(id), { childList: true, characterData: true, subtree: true }); }

  function sync() { // the labels that say how things are set
    if (!root.classList.contains('phone')) return; const v = app.View.current(), song = v === 'song', set = (n, t) => { const s = n.querySelector('span'); if (s.textContent !== t) s.textContent = t; };
    document.body.dataset.ph = v; name.textContent = { projects: 'Library', sounds: 'Library', mixer: 'Mixer', record: 'Input setup' }[v] || '';
    set(songSet, $('arr-bpm').textContent + ' BPM · ' + $('arr-meter').value); set(loopSet, $('lv-bpm').textContent + ' BPM · ' + (document.querySelector('[data-bars][aria-pressed="true"]')?.dataset.bars || 2) + ' bars'); set(loopTools.lastChild, $('lab-back').hidden ? 'To song' : 'Update song');
    const audio = song ? document.querySelector('.song-src [data-src="audio"]').getAttribute('aria-pressed') === 'true' : pressed('input-rec'), k = audio ? 'input' : 'keys'; if (src.dataset.k !== k) { src.dataset.k = k; src.innerHTML = svg(k); src.setAttribute('aria-label', 'Recording with ' + (audio ? 'your instrument' : 'keys and pads') + ': change'); }
  }
  const watch = new MutationObserver(soon); for (const n of [$('arr-bpm'), $('lv-bpm'), document.querySelector('.song-src'), document.querySelector('.lv-settings'), $('input-rec'), $('lab-back')]) watch.observe(n, { attributes: true, childList: true, characterData: true, subtree: true }); $('arr-meter').addEventListener('change', soon);
  new MutationObserver(() => { closeSheet(); seat(); if (root.classList.contains('phone')) document.body.dataset.ph = app.View.current(); soon(); }).observe(document.body, { attributes: true, attributeFilter: ['data-view'] });

  function dress() {
    const phone = q.matches; if (phone === root.classList.contains('phone') && top.isConnected === phone) return; closeSheet(); root.classList.toggle('phone', phone);
    if (phone) {
      document.body.prepend(top); document.body.append(ctx, dock, toast, veil); $('arr').before(songTools); $('lv-timeline').before(loopTools);
      for (const id of ['song-title', 'song-save', 'song-undo']) borrow($(id), tSong); for (const id of ['studio-name', 'studio-save', 'loop-undo']) borrow($(id), tLoop); borrow($('sound-btn'), tPlay);
      for (const n of [$('song-home'), $('song-play'), $('song-rec'), document.querySelector('.song-clock')]) borrow(n, dSong); borrow($('oct-shift'), document.querySelector('.play-tools')); borrow($('play-barline'), strip); document.querySelector('.play-bar').after(strip); seat();
    } else { [...home.keys()].forEach(giveBack); for (const n of [top, strip, ctx, dock, toast, veil, songTools, loopTools]) n.remove(); delete document.body.dataset.ph; }
    ctxKey = ''; paintCtx(); sync(); app.song?.refresh(); app.looper?.refresh(); app.onInstrument?.();
  }
  q.addEventListener('change', dress); dress();
  app.phone = { on: () => root.classList.contains('phone'), show, sheet: openSheet, close: closeSheet };
}
