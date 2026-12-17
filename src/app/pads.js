import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { app } from './app.js';

export function initPads() {
  const order = [12, 13, 14, 15, 8, 9, 10, 11, 4, 5, 6, 7, 0, 1, 2, 3]; // pad 01 sits bottom left
  const pitches = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  const scales = new Map([
    ['chromatic', ['No scale (every note)', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]],
    ['minor-pentatonic', ['Minor pentatonic', [0, 3, 5, 7, 10]]],
    ['major-pentatonic', ['Major pentatonic', [0, 2, 4, 7, 9]]],
    ['blues', ['Blues', [0, 3, 5, 6, 7, 10]]],
    ['major', ['Major', [0, 2, 4, 5, 7, 9, 11]]],
    ['aeolian', ['Aeolian minor', [0, 2, 3, 5, 7, 8, 10]]],
    ['harmonic-minor', ['Harmonic minor', [0, 2, 3, 5, 7, 8, 11]]],
    ['dorian', ['Dorian', [0, 2, 3, 5, 7, 9, 10]]],
    ['phrygian', ['Phrygian minor', [0, 1, 3, 5, 7, 8, 10]]],
    ['lydian', ['Lydian', [0, 2, 4, 6, 7, 9, 11]]],
    ['mixolydian', ['Mixolydian', [0, 2, 4, 5, 7, 9, 10]]],
    ['locrian', ['Locrian', [0, 1, 3, 5, 6, 8, 10]]]
  ]);
  const catalogs = {
    drums: [
      { id: 'studio', name: 'Acoustic Kit', labels: ['Kick', 'Rim', 'Snare', 'Timbale', 'Closed hat', 'Open hat', 'Floor tom', 'Shaker',
        'Rack tom', 'Woodblock', 'Cowbell', 'Ride', 'Conga', 'Claves', 'Tambourine', 'Crash'] },
      { id: 'foundry', name: 'House & Darbuka', labels: ['House kick', 'Rim click', 'Club snare', 'Clap', 'Closed hat', 'Open hat', 'Low tom', 'Shaker',
        'Darbuka doum', 'Darbuka tek', 'Darbuka ka', 'Riq shake', 'Bendir', 'Finger cymbals', 'Riq slap', 'Splash'] },
      { id: 'house', name: 'House Kit', labels: ['Kick', 'Rim', 'Clap', 'Snare', 'Closed hat', 'Open hat', 'Low tom', 'Shaker',
        'Mid tom', 'Ride', 'Crash', 'Cowbell', 'Deep kick', 'Conga', 'Tambourine', 'Snap'] },
      { id: 'breaks', name: 'Breakbeat Kit', labels: ['Kick', 'Ghost snare', 'Snare', 'Rim', 'Closed hat', 'Open hat', 'Ride', 'Shaker',
        'Low tom', 'Mid tom', 'High tom', 'Crash', 'Sub kick', 'Clap', 'Tambourine', 'Riser'] },
      { id: 'tr808', name: '808 Kit', labels: ['808 kick', 'Rim', 'Clap', 'Snare', 'Closed hat', 'Open hat', 'Low tom', 'Cowbell',
        'Mid tom', 'High tom', 'Conga', 'Claves', 'Long 808', 'Maracas', 'Cymbal', 'Shaker'] },
      { id: 'zen', name: 'Meditation Kit', labels: ['Frame drum', 'Frame edge', 'Ocean drum', 'Rain stick', 'Soft shaker', 'Tingsha', 'Low bowl', 'High bowl',
        'Gong', 'Temple block', 'Chime run', 'Heartbeat', 'Water drop', 'Temple bell', 'Wind', 'Low om'] }
    ],
    synth: [
      { id: 'strings', name: 'Velvet Strings' }, { id: 'lead', name: 'Fuzz Lead' },
      { id: 'glass', name: 'Glass Chimes' }, { id: 'kalimba', name: 'Picked Bass', family: 'bass' },
      { id: 'housesub', name: 'House Sub', octave: 1, family: 'bass' }, { id: 'reese', name: 'Reese Bass', octave: 1, family: 'bass' }, { id: '808', name: '808 Bass', octave: 1, family: 'bass' },
      // meditation
      { id: 'bowl', name: 'Singing Bowl' }, { id: 'crystal', name: 'Crystal Bowl' }, { id: 'handpan', name: 'Handpan' },
      { id: 'drone', name: 'Om Drone', octave: 1 }, { id: 'breath', name: 'Breath Pad' }, { id: 'windchimes', name: 'Wind Chimes' },
      { id: 'shakuhachi', name: 'Shakuhachi', octave: 3 }, { id: 'nativeflute', name: 'Native Flute', octave: 3 }, { id: 'bansuri', name: 'Bansuri', octave: 3 },
      { id: 'harmonium', name: 'Harmonium', octave: 2 }, { id: 'tanpura', name: 'Tanpura', octave: 1 }, { id: 'thumbpiano', name: 'Kalimba', octave: 3 },
      { id: 'didgeridoo', name: 'Didgeridoo', octave: 1 },
      { id: 'binaural-delta', name: 'Binaural · Delta 3 Hz (deep rest)', octave: 2, headphones: true },
      { id: 'binaural-theta', name: 'Binaural · Theta 6 Hz (meditation)', octave: 2, headphones: true },
      { id: 'binaural-alpha', name: 'Binaural · Alpha 10 Hz (calm focus)', octave: 2, headphones: true }
    ]
  };
  const colors = ['#D9BC8C', '#9FB4C7', '#B9A6C9', '#E2A27E'];
  const KEYS = '1234qwerasdfzxcv'; // laptop keys follow the visual grid, top row first
  const number = i => String(i + 1).padStart(2, '0');
  // Note names: standard, middle C (MIDI 60) = C4, the same as the note editor, the piano and the tuner.
  const pitchLabel = n => pitches[n % 12] + (Math.floor(n / 12) - 1);
  // The octave as shown: the octave the lowest pad's C is in (app.octave is the stored setting, one lower)
  const shownOct = o => o + 1;

  /* ---- settings: URL > saved > defaults. ?home=1 restores the last session. ---- */
  const params = new URLSearchParams(location.search);
  const saved = store.get('practice', {}) || {};
  const intParam = (name, lo, hi) => { const r = params.get(name); return r !== null && /^-?\d+$/.test(r) && +r >= lo && +r <= hi ? +r : undefined; };
  app.role = ['drums', 'synth'].includes(params.get('instrument')) ? params.get('instrument') : (saved.role === 'synth' ? 'synth' : 'drums');
  app.key = intParam('key', 0, 11) ?? (Number.isInteger(saved.key) && saved.key >= 0 && saved.key < 12 ? saved.key : 0);
  app.scale = scales.has(params.get('scale')) ? params.get('scale') : (scales.has(saved.scale) ? saved.scale : 'minor-pentatonic');
  app.octave = intParam('octave', -2, 8) ?? (Number.isInteger(saved.octave) && saved.octave >= -2 && saved.octave <= 8 ? saved.octave : 3);
  const selected = {
    drums: catalogs.drums.find(p => p.id === saved.drums) || catalogs.drums[0],
    synth: catalogs.synth.find(p => p.id === saved.synth) || catalogs.synth[0]
  };
  const save = () => store.set('practice', { role: app.role, key: app.key, scale: app.scale, octave: app.octave, drums: selected.drums.id, synth: selected.synth.id });

  const pads = [], lamps = [], notes = [];
  const owners = new Map(), counts = Array(16).fill(0), timers = [];

  /* ---- sound unlock ---- */
  function enable() {
    if (Engine.state() === 'running') return;
    Engine.unlock().then(ok => {
      $('enable-sound').hidden = ok;
      $('room-notice').textContent = ok ? '' : 'Tap Enable sound to play.';
    });
  }
  window.addEventListener('pointerdown', () => Engine.unlock(), true);
  window.addEventListener('pointerup', () => { if (Engine.state() !== 'running') enable(); }, true);
  window.addEventListener('keydown', () => Engine.unlock(), true);
  $('enable-sound').addEventListener('click', enable);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Engine.state() === 'suspended') Engine.unlock(); });

  /* ---- playing ---- */
  function press(i, id) {
    if (owners.has(id)) return;
    owners.set(id, i);
    if (++counts[i] === 1) {
      if (app.role === 'drums') Engine.drumOn(selected.drums.id, i, 105);
      else Engine.synthOn(selected.synth.id, notes[i], 105);
      app.partner?.note('on', app.role, selected[app.role].id, notes[i]);
      const ev = { r: app.role, k: selected[app.role].id, n: app.role === 'drums' ? i : notes[i] };
      app.looper?.noteOn(i, ev); app.song?.noteOn(i, ev);
    }
    flash(i, 'held');
  }
  function release(id) {
    if (!owners.has(id)) return;
    const i = owners.get(id); owners.delete(id);
    if (--counts[i] > 0) return;
    app.looper?.noteOff(i); app.song?.noteOff(i);
    if (app.role === 'synth') { Engine.synthOff(notes[i]); app.partner?.note('off', app.role, selected[app.role].id, notes[i]); }
    if (!kbdHeld.get(i)) pads[i].classList.remove('held'); // a key may still hold it
    if (!pads[i].classList.contains('pulse')) lamps[i].classList.remove('lit');
  }
  // Light a pad. sec: how long the note sounds (the light holds that long); every new hit blinks, even on a lit pad
  function flash(i, cls, sec = 0) {
    const p = pads[i];
    if (cls) p.classList.add(cls);
    p.classList.add('pulse'); lamps[i].classList.add('lit');
    p.classList.remove('hit'); void p.offsetWidth; p.classList.add('hit');
    clearTimeout(timers[i]);
    timers[i] = setTimeout(() => flashEnd(i), sec ? Math.max(110, sec * 1000 - 15) : cls === 'remote' || cls === 'loop' ? 120 : 42);
  }
  function flashEnd(i) {
    clearTimeout(timers[i]);
    pads[i].classList.remove('pulse', 'remote', 'loop');
    if (!counts[i] && !kbdHeld.get(i)) lamps[i].classList.remove('lit');
  }
  // A key held on the computer keyboard (or the piano) holds its pad down too, lit until you let go
  const kbdHeld = new Map(); // pad -> how many keys hold it
  function padHold(role, n, on) {
    if (role !== app.role) return;
    const i = role === 'drums' ? n : notes.indexOf(n); if (i < 0 || i > 15) return;
    const c = Math.max(0, (kbdHeld.get(i) || 0) + (on ? 1 : -1)); kbdHeld.set(i, c);
    if (c) { pads[i].classList.add('held'); lamps[i].classList.add('lit'); }
    else if (!counts[i]) { pads[i].classList.remove('held'); if (!pads[i].classList.contains('pulse')) lamps[i].classList.remove('lit'); }
  }
  function releaseAll() {
    kbdHeld.clear();
    app.partner?.silence();
    owners.clear(); counts.fill(0);
    Engine.panic('live');
    pads.forEach((p, i) => { clearTimeout(timers[i]); p.classList.remove('held', 'pulse', 'remote'); lamps[i].classList.remove('lit'); });
  }

  /* ---- multi-touch: each finger owns its pad until it lifts ---- */
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) window.addEventListener(ev, e => release(e.pointerId), true);
  window.addEventListener('pointermove', e => { if (e.pointerType !== 'touch' && !e.buttons) release(e.pointerId); }, { capture: true, passive: true });
  function reconcile(e) { // a phone can drop the pointerup; trust the live touch list
    if (!owners.size) return;
    const touching = new Set(Array.from(e.touches, t => t.target.closest?.('.pad')));
    for (const [id, i] of owners) if (typeof id === 'number' && !touching.has(pads[i]) && e.touches.length < owners.size) release(id);
  }
  for (const ev of ['touchend', 'touchcancel']) window.addEventListener(ev, reconcile, { capture: true, passive: true });

  function addPad(i) {
    const pad = document.createElement('button');
    pads[i] = pad;
    pad.type = 'button'; pad.className = 'pad'; pad.dataset.bank = Math.floor(i / 4); pad.dataset.i = i;
    pad.innerHTML = '<span class="pad-top"><span class="note"></span></span><span class="pad-main"><span class="pad-number"></span><span class="pad-label"></span></span><kbd class="pad-key" aria-hidden="true"></kbd>';
    pad.querySelector('.pad-number').textContent = number(i);
    pad.querySelector('.pad-key').textContent = KEYS[order.indexOf(i)];
    pad.setAttribute('aria-keyshortcuts', KEYS[order.indexOf(i)].toUpperCase());
    $('pads').append(pad);
    pad.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      release(e.pointerId);
      try { pad.setPointerCapture(e.pointerId); } catch {}
      press(i, e.pointerId);
    });
    pad.addEventListener('contextmenu', e => e.preventDefault());
    pad.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault(); if (!e.repeat) press(i, 'key' + i);
    });
    pad.addEventListener('keyup', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); release('key' + i); } });
    pad.addEventListener('blur', () => release('key' + i));
  }
  for (const i of order) addPad(i);
  for (let i = 0; i < 16; i++) {
    const lamp = document.createElement('i'); lamp.dataset.bank = Math.floor(i / 4);
    $('meter').append(lamp); lamps.push(lamp);
  }
  /* ---- computer keyboard: pads on 1234 / QWER / ASDF / ZXCV, plus control keys ---- */
  // ← →: the previous or next sound in the family you're on (kits on Drums, basses on Bass, keys on Keys), downloaded ones included
  function stepPreset(d) {
    const fam = familyOf(selected[app.role]);
    const list = app.role === 'drums' ? catalogs.drums : catalogs.synth.filter(s => (s.family === 'bass') === (fam === 'bass'));
    if (!list.length) return;
    const i = Math.max(0, list.indexOf(selected[app.role]));
    const sel = $('preset');
    sel.value = list[(i + d + list.length) % list.length].id;
    sel.dispatchEvent(new Event('change'));
  }
  function shortcut(e) {
    if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) { const n = +e.code.slice(5) - 1; return () => app.looper.toggleLayer(n); }
    switch (e.key) {
      // settings and transport live on the keys around the edge; letters and numbers play
      case ' ': return () => app.looper.togglePlay();
      case 'Enter': return e.shiftKey ? () => app.looper.recAudio() : () => (app.looper.singing?.() ? app.looper.recSing() : app.looper.rec()); // while singing, Enter finishes
      case '`': return () => app.metro.toggle();
      case 'ArrowUp': return () => app.metro.nudge(5);
      case 'ArrowDown': return () => app.metro.nudge(-5);
      case 'Tab': return () => { const f = familyOf(selected[app.role]); $({ drums: 'bass', bass: 'synth', keys: 'drums' }[f]).click(); }; // Drums → Bass → Keys
      case 'ArrowRight': return () => stepPreset(1);
      case 'ArrowLeft': return () => stepPreset(-1);
      case '-': case '_': return () => shiftOctave(-1);
      case '=': case '+': return () => shiftOctave(1);
      case '?': return () => $('keys-dialog').showModal();
      case '\\': return () => app.View.show(app.View.is('looper') ? 'pads' : 'looper');
    }
    return null;
  }
  // the key a pad is on, whatever Shift does to it ('1' stays '1', not '!')
  const keyOf = e => (/^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : /^Digit\d$/.test(e.code) ? e.code.slice(5) : e.key.toLowerCase());
  document.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input,select,dialog')) return;
    if (document.querySelector('dialog[open]')) return; // a window is open (notes, mixer…): its keys are its own
    if (e.target.closest?.('.pad') && (e.key === ' ' || e.key === 'Enter')) return; // a focused pad plays itself
    if (app.role === 'synth' && app.typing?.has(e.code)) { // Keys and Bass: the keyboard is a piano; hold ⇧ for an octave up (− and = move everything)
      e.preventDefault(); if (!e.repeat) { Engine.unlock(); app.typing.on(e.code, e.shiftKey); } return;
    }
    const k = app.role === 'drums' ? KEYS.indexOf(keyOf(e)) : -1; // Drums: the 4×4 pads
    if (k >= 0 && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat) { Engine.unlock(); press(order[k], 'kb' + k); }
      return;
    }
    if (e.repeat) return;
    const act = shortcut(e);
    if (!act) return;
    e.preventDefault();
    // Space must not also click whichever button the mouse touched last.
    if (document.activeElement && document.activeElement.matches('button')) document.activeElement.blur();
    enable();
    act();
  });
  document.addEventListener('keyup', e => {
    if (app.typing?.has(e.code)) app.typing.off(e.code);
    const k = KEYS.indexOf(keyOf(e)); if (k >= 0) release('kb' + k);
  });
  window.addEventListener('blur', () => { for (let k = 0; k < KEYS.length; k++) release('kb' + k); }); // ⌘-Tab away: nothing stays held

  /* ---- tuning ---- */
  function noteAt(i, oct) {
    const steps = scales.get(app.scale)[1];
    return (oct + 2 + Math.floor(i / steps.length)) * 12 + app.key + steps[i % steps.length];
  }
  function updateOctaves() { // every octave from -2 up, as far as all 16 pads stay inside MIDI 0 to 127
    const sel = $('octave'); sel.replaceChildren();
    for (let o = -2; o <= 8 && noteAt(15, o) <= 127; o++) sel.add(new Option(String(shownOct(o)), String(o)));
    app.octave = Math.min(app.octave, +sel.lastElementChild.value);
    sel.value = String(app.octave);
  }
  function renderPads() {
    $('sound-name').textContent = selected[app.role].name;
    for (let i = 0; i < 16; i++) {
      notes[i] = app.role === 'drums' ? 36 + i : noteAt(i, app.octave);
      const label = app.role === 'drums' ? selected.drums.labels[i] : pitchLabel(notes[i]);
      const pad = pads[i];
      pad.style.setProperty('--pad-color', colors[i >> 2]);
      pad.style.setProperty('--neon', 'hsl(' + Math.round((195 + i * 360 / 16) % 360) + ' 92% 62%)'); // each pad its own colour, a spectrum across the grid (the phone's look)
      lamps[i].style.setProperty('--pad-color', colors[i >> 2]);
      pad.querySelector('.pad-label').textContent = label;
      pad.dataset.long = String(Math.max(...label.split(/\s+/).map(w => w.length)) >= 9); // long single words get a smaller size on phones
      pad.querySelector('.note').textContent = app.role === 'synth' ? '' : pitchLabel(notes[i]);
      pad.title = label + ' · Pad ' + number(i);
      pad.setAttribute('aria-label', pad.title);
    }
    const t = pitches[app.key] + ' · ' + scales.get(app.scale)[0] + ' · Octave ' + shownOct(app.octave);
    $('tune').textContent = pitches[app.key] + ' · Tune';
    const octs = [...$('octave').options].map(o => +o.value);
    $('oct-label').textContent = String(shownOct(app.octave));
    $('oct-down').disabled = app.octave <= octs[0];
    $('oct-up').disabled = app.octave >= octs[octs.length - 1];
    $('tune').title = t;
    $('tune').setAttribute('aria-label', 'Synth tuning, ' + t);
    $('pads').setAttribute('aria-label', app.role === 'drums' ? 'Drum kit' : 'Synth pads');
    app.onInstrument?.(); // the instrument panel follows straight away
  }
  // Three families on the switch: Drums, Bass and Keys. Bass and Keys both play notes (role 'synth').
  const familyOf = s => (app.role === 'drums' ? 'drums' : s && s.family === 'bass' ? 'bass' : 'keys');
  const lastSound = store.get('lastSound', {}) || {};
  function showInstrument() {
    document.body.dataset.instrument = app.role;
    const fam = familyOf(selected[app.role]);
    document.body.dataset.family = fam;
    for (const [btn, f] of [['drums', 'drums'], ['bass', 'bass'], ['synth', 'keys']]) $(btn).setAttribute('aria-pressed', String(fam === f));
    if (fam !== 'drums') { lastSound[fam] = selected.synth.id; store.set('lastSound', lastSound); }
    $('preset-label').textContent = fam === 'drums' ? 'Drum kit' : fam === 'bass' ? 'Bass' : 'Instrument';
    const preset = $('preset');
    preset.replaceChildren(...catalogs[app.role].map(s => new Option(s.name, s.id)));
    preset.value = selected[app.role].id;
    $('tune').hidden = app.role !== 'synth';
    $('oct-shift').hidden = app.role !== 'synth';
    renderPads(); save();
  }
  $('preset').addEventListener('change', e => {
    e.target.blur(); // hand the keyboard back to the pads
    const s = catalogs[app.role].find(x => x.id === e.target.value);
    if (!s || s === selected[app.role]) return;
    releaseAll(); selected[app.role] = s; renderPads(); save(); enable(); toOctave(s);
    if (s.pack) app.packs?.load(s.pack);
  });
  $('drums').addEventListener('click', () => {
    if (app.role !== 'drums') { releaseAll(); app.role = 'drums'; showInstrument(); app.partner?.shareSettings(); }
    enable();
  });
  for (const [btn, fam] of [['bass', 'bass'], ['synth', 'keys']]) $(btn).addEventListener('click', () => {
    if (app.role === 'synth' && familyOf(selected.synth) === fam) { enable(); return; } // already there (Tune is its own button)
    const list = catalogs.synth.filter(s => (s.family === 'bass') === (fam === 'bass'));
    const pick = list.find(s => s.id === lastSound[fam]) || list[0];
    if (pick) selectSound('synth', pick.id);
  });
  pitches.forEach((n, i) => $('key').add(new Option(n, String(i))));
  for (const [id, [label]] of scales) $('scale').add(new Option(label, id));
  $('key').value = String(app.key); $('scale').value = app.scale;
  updateOctaves();
  for (const f of ['key', 'scale', 'octave']) $(f).addEventListener('change', () => {
    releaseAll();
    app.key = +$('key').value; app.scale = $('scale').value; app.octave = +$('octave').value;
    updateOctaves(); renderPads(); save(); app.partner?.shareSettings();
  });
  function shiftOctave(d) {
    if (app.role !== 'synth') return;
    const sel = $('octave'), next = app.octave + d;
    if (![...sel.options].some(o => +o.value === next)) return;
    sel.value = String(next);
    sel.dispatchEvent(new Event('change'));
  }
  $('oct-down').addEventListener('click', () => shiftOctave(-1));
  $('oct-up').addEventListener('click', () => shiftOctave(1));
  const tuning = $('tuning-dialog');
  $('tune').addEventListener('click', () => { releaseAll(); tuning.showModal(); });
  tuning.querySelectorAll('button').forEach(b => b.addEventListener('click', () => tuning.close()));

  /* ---- installed packs and your own sounds join the Synth list as 'pack:<id>' ---- */
  const builtIn = catalogs.synth.slice();
  function setPackSounds(list) {
    catalogs.synth = [...builtIn, ...list.map(p => ({ id: 'pack:' + p.id, name: p.name, pack: p.id, family: p.category === 'Bass' ? 'bass' : 'keys', octave: p.category === 'Bass' ? 1 : undefined }))];
    const want = selected.synth.id === builtIn[0].id && saved.synth ? saved.synth : selected.synth.id; // restore a pack picked last time
    selected.synth = catalogs.synth.find(x => x.id === want) || catalogs.synth.find(x => x.id === selected.synth.id) || builtIn[0];
    if (app.role === 'synth') showInstrument();
    if (selected.synth.pack) app.packs?.load(selected.synth.pack);
  }
  // Bass sounds start low: picking one moves the pads to its octave.
  function toOctave(s) {
    if (!Number.isInteger(s.octave) || app.octave === s.octave) return;
    app.octave = s.octave; $('octave').value = String(s.octave);
    updateOctaves(); renderPads(); save(); app.partner?.shareSettings();
  }
  function selectSound(role, id) {
    const s = catalogs[role].find(x => x.id === id); if (!s) return;
    releaseAll();
    if (app.role !== role) { app.role = role; selected[role] = s; showInstrument(); app.partner?.shareSettings(); }
    else { selected[role] = s; showInstrument(); }
    toOctave(s);
    if (s.headphones) $('room-notice').textContent = 'Binaural beats need headphones: each ear hears a slightly different pitch, and the beat happens between them.';
    if (s.pack) app.packs?.load(s.pack);
    enable();
  }
  const currentSound = () => selected[app.role];
  const synthSound = () => selected.synth; // what Keys / Bass plays now (for notes made from your voice)

  Object.assign(app, { padHold, flashEnd, familyOf, setPackSounds, selectSound, currentSound, synthSound, catalogs, enable, flash, notes, owners, params, release, releaseAll, renderPads, save, scales, showInstrument, updateOctaves });
}
