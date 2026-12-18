import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { app } from './app.js';

/* ---- The instrument drawer: under the Studio timeline on a computer, so you can play and record without leaving it.
 * Bass and Keys get a two-octave piano from the pads' octave; Drums get the kit's 16 pads in a row.
 * Notes go everywhere the pads send them: the loop and the song (when recording), and a linked partner. ---- */
export function initDrawer() {
  // Studio's instrument panel can be put away (remembered); 🎹 Instrument in the Studio bar brings it back
  let shown = store.get('drawerShown', true) !== false;
  const paintShown = () => { document.body.dataset.drawer = shown ? 'on' : 'off'; $('drawer-toggle').setAttribute('aria-pressed', String(shown)); $('drawer-toggle').firstChild.textContent = shown ? 'Hide instrument' : 'Show instrument'; };
  $('drawer-toggle').addEventListener('click', () => { shown = !shown; store.set('drawerShown', shown); paintShown(); });
  $('drawer-hide').addEventListener('click', () => { shown = false; store.set('drawerShown', false); paintShown(); });
  paintShown();
  const box = $('drawer-keys'), name = $('drawer-name'), sub = $('drawer-sub');
  const BLACK = [1, 3, 6, 8, 10], PITCH = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  const held = new Map(); // pointer id -> { key, n, role, k }
  // Typing on the computer keyboard like a piano, laid out for resting hands (Keys and Bass):
  //   home row = white keys:  A S D F G H J K L ; '  →  C D E F G A B C D E F
  //   row above = black keys, where they sit on a piano:  W E · T Y U · O P  (no key over E–F or B–C)
  // Settings live on the keys around the edge (Space, Enter, Tab, − =, arrows, ` and \), so a slip plays a note, nothing more.
  const TYPE = { KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7, KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11,
    KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15, Semicolon: 16, Quote: 17 };
  const TYPE_LABEL = []; for (const [code, i] of Object.entries(TYPE)) TYPE_LABEL[i] = code === 'Semicolon' ? ';' : code === 'Quote' ? "'" : code.replace(/^(Key|Digit)/, '');
  app.typing = {
    has: code => code in TYPE,
    on(code, up) { const n = (app.octave + 2) * 12 + TYPE[code] + (up ? 12 : 0); if (n < 0 || n > 127) return; on('kb' + code, n); }, // ⇧ plays it an octave up
    off(code) { off('kb' + code); },
  };
  let shownFor = '';

  // the key's scale: which notes belong (all of them for "No scale")
  const scaleSet = () => new Set((app.scales.get(app.scale)?.[1] || [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]).map(i => (i + app.key) % 12));
  // Stay in key: a note outside the scale plays the nearest one in it (ties go down)
  let stay = store.get('stayInKey', false) === true;
  function snap(n) {
    const pcs = scaleSet(); if (!stay || pcs.has(n % 12)) return n;
    for (let d = 1; d < 12; d++) { if (pcs.has((n - d + 1200) % 12)) return n - d; if (pcs.has((n + d) % 12)) return n + d; }
    return n;
  }
  $('stay-in-key').checked = stay;
  $('stay-in-key').addEventListener('change', () => { stay = $('stay-in-key').checked; store.set('stayInKey', stay); shownFor = ''; playFor = ''; render(); renderPlay(); });
  function on(id, n, el, vel = 105) {
    const s = app.currentSound(), role = app.role, k = s.id;
    if (role !== 'drums') n = snap(n);
    const key = 'drawer' + id; // per finger / key: two keys that land on the same note (stay in key) are two notes
    if (held.has(id)) off(id);
    Engine.unlock();
    if (role === 'drums') Engine.drumOn(k, n, vel); else Engine.synthOn(k, n, vel);
    const ev = { r: role, k, n, v: vel };
    app.looper?.noteOn(key, ev); app.song?.noteOn(key, ev);
    app.partner?.note('on', role, k, role === 'drums' ? 36 + n : n);
    held.set(id, { key, n, role, k, el }); light(n, true); hit(n); app.padHold?.(role, n, true); // its pad stays lit while held
  }
  app.extNote = (down, id, n, vel) => { if (down) on(id, n, null, vel); else off(id); }; // a MIDI keyboard plays through here too
  // a key lights on both pianos (Make's panel and Play's big one); drum pads by their number
  function light(n, on) { document.querySelectorAll('.pk[data-n="' + n + '"],.dpad[data-n="' + n + '"]').forEach(x => x.classList.toggle('down', on)); }
  // a quick bright blink at the start of every note, even on a key that's already lit
  function hit(n) { document.querySelectorAll('.pk[data-n="' + n + '"],.dpad[data-n="' + n + '"]').forEach(x => { x.classList.remove('hit'); void x.offsetWidth; x.classList.add('hit'); }); }
  // notes from the loop (or a partner) light their key for as long as the note sounds
  const noteTimers = new Map();
  const heldHere = n => [...held.values()].some(h => h.n === n);
  app.flashNote = (n, sec = 0.16) => {
    light(n, true); hit(n);
    clearTimeout(noteTimers.get(n));
    noteTimers.set(n, setTimeout(() => { noteTimers.delete(n); if (!heldHere(n)) light(n, false); }, Math.max(110, sec * 1000 - 15)));
  };
  app.noteLightOff = n => { clearTimeout(noteTimers.get(n)); noteTimers.delete(n); if (!heldHere(n)) light(n, false); };
  function off(id) {
    const h = held.get(id); if (!h) return;
    held.delete(id); if (!heldHere(h.n) && !noteTimers.has(h.n)) light(h.n, false); // a loop note still sounding keeps it lit
    app.padHold?.(h.role, h.n, false);
    app.looper?.noteOff(h.key); app.song?.noteOff(h.key);
    if (h.role !== 'drums' && !heldHere(h.n)) { Engine.synthOff(h.n); app.partner?.note('off', h.role, h.k, h.n); } // still held by another key: keeps sounding
  }
  function bind(el, n) {
    el.addEventListener('pointerdown', e => { if (e.button !== 0) return; e.preventDefault(); try { el.setPointerCapture(e.pointerId); } catch {} on(e.pointerId, n, el); });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(t, e => off(e.pointerId));
  }

  function render() {
    const s = app.currentSound(), fam = app.familyOf(s), key = s.id + '|' + app.role + '|' + app.octave + '|' + app.key + '|' + app.scale + '|' + stay + '|' + document.documentElement.classList.contains('phone');
    name.textContent = s.name;
    sub.textContent = fam === 'drums' ? 'Drum kit · click a pad' : (fam === 'bass' ? 'Bass' : 'Keys') + ' · octave ' + (app.octave + 1) + ' · click the keys'; // shown like the note names (middle C = C4)
    document.querySelectorAll('#drawer [data-fam]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.fam === fam)));
    if (key === shownFor) return;
    shownFor = key;
    if (app.role === 'drums') {
      const labels = (app.catalogs.drums.find(k => k.id === s.id) || app.catalogs.drums[0]).labels;
      box.className = 'drawer-keys pads';
      box.replaceChildren(...labels.map((l, i) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'dpad'; b.dataset.n = i; b.textContent = l; b.setAttribute('aria-label', 'Play ' + l); bind(b, i); return b; }));
      return;
    }
    piano(box, 'drawer-keys piano', document.documentElement.classList.contains('phone') ? 13 : 25); // a phone gets one octave, with keys wide enough for a finger
  }
  // a two-octave piano: white keys in a row, black keys laid over them, each showing the computer key that plays it
  function piano(container, cls, count) {
    const base = (app.octave + 2) * 12, whites = [], blacks = [];
    let w = 0, W = 0; for (let n = base; n < base + count; n++) if (!BLACK.includes(n % 12)) W++;
    const pcs = scaleSet();
    container.dataset.stay = String(stay);
    const half = 50 / W * 0.64; // a black key is about two-thirds of a white one, centred on the line between two whites
    for (let n = base; n < base + count; n++) {
      const pc = n % 12, b = document.createElement('button'); b.type = 'button';
      b.setAttribute('aria-label', 'Play ' + PITCH[pc] + (Math.floor(n / 12) - 1));
      if (BLACK.includes(pc)) { b.className = 'pk black'; b.style.left = 'calc(' + (w / W * 100) + '% - ' + half + '%)'; b.style.width = 2 * half + '%'; blacks.push(b); }
      else { b.className = 'pk white'; whites.push(b); w++; }
      // the note, in bold (C keys carry their octave so you always know where you are)
      const nm = document.createElement('b'); nm.className = 'pk-note' + (pc === 0 ? ' c' : ''); nm.textContent = PITCH[pc] + (pc === 0 ? Math.floor(n / 12) - 1 : ''); b.append(nm);
      b.dataset.n = n;
      if (!pcs.has(pc)) b.classList.add('out'); // outside the key's scale: dimmed
      if (pc === app.key) b.classList.add('root'); // the key's home note
      // the computer key that plays it: the home rows, then ⇧ with them for the octave above
      const off = n - base, letter = off < 18 ? TYPE_LABEL[off] : TYPE_LABEL[off - 12] && '⇧' + TYPE_LABEL[off - 12];
      if (letter) { const t = document.createElement('i'); t.className = 'pk-key'; t.textContent = letter; b.append(t); }
      bind(b, n);
    }
    container.className = cls;
    container.replaceChildren(...whites, ...blacks);
    for (const n of new Set([...held.values()].map(h => h.n))) light(n, true);
  }
  // Play's big piano, for Keys and Bass
  let playFor = '';
  function renderPlay() {
    const s = app.currentSound(), key = s.id + '|' + app.role + '|' + app.octave + '|' + app.key + '|' + app.scale + '|' + stay + '|' + document.documentElement.classList.contains('phone');
    if (app.role === 'drums' || key === playFor) return;
    playFor = key; piano($('play-piano'), 'play-piano', 30); // C to the F two and a half octaves up: everything the keys reach
  }
  document.querySelectorAll('#drawer [data-fam]').forEach(b => b.addEventListener('click', () => $({ drums: 'drums', bass: 'bass', keys: 'synth' }[b.dataset.fam]).click()));
  $('drawer-pick').addEventListener('click', () => $('sound-btn').click());
  $('drawer-down').addEventListener('click', () => $('oct-down').click());
  $('drawer-up').addEventListener('click', () => $('oct-up').click());
  // follow the sound, family and octave chosen anywhere in the app: at once when they change, and a slow check as a safety net
  app.onInstrument = () => { if (!document.hidden) { render(); renderPlay(); } };
  setInterval(() => { if (!document.hidden && app.View?.is('looper')) render(); }, 1500);
  window.addEventListener('blur', () => { for (const id of [...held.keys()]) off(id); });

  /* ---- TEMPO and KEY readouts in the top bar: tap to change ---- */
  const SHORT = { 'minor-pentatonic': 'minor pent.', 'major-pentatonic': 'major pent.', aeolian: 'minor', 'harmonic-minor': 'harm. minor', chromatic: '· every note' };
  function readouts() {
    $('ro-tempo').querySelector('b').textContent = String(app.metro.tempo());
    const sc = SHORT[app.scale] || (app.scales.get(app.scale)?.[0] || '').toLowerCase();
    $('ro-key').querySelector('b').textContent = PITCH[app.key] + ' ' + sc;
  }
  // BAR mirrors the loop's position readout (it changes every beat)
  const posEl = $('lv-pos');
  const mirror = () => { const t = posEl.firstChild?.textContent || '—', st = posEl.querySelector('small')?.textContent || ''; $('ro-bar').textContent = t; $('ro-bar-state').textContent = st && st !== 'Stopped' ? st : 'Bar'; };
  new MutationObserver(mirror).observe(posEl, { childList: true, characterData: true, subtree: true }); mirror();
  $('ro-tempo').addEventListener('click', () => $('metronome').click());
  $('ro-key').addEventListener('click', () => { app.releaseAll(); $('tuning-dialog').showModal(); });
  setInterval(() => { if (!document.hidden) readouts(); }, 500);
  readouts();
  render();
}
