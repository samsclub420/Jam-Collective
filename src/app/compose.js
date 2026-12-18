import { $, store } from '../lib/dom.js';
import { app } from './app.js';

/* ================= Compose: a built-in pattern generator =================
 * Writes drums, a bassline, chords and a melody into the loop as separate tracks, in the key and scale on Play,
 * using sounds that suit the style. No AI service: patterns are built from each style's grooves with some chance
 * in them, so Generate again gives a new variation. Everything it writes is ordinary notes: edit, mix, undo.
 */
const STYLES = {
  house:  { name: 'House', bpm: 124, kit: 'house', bass: 'housesub', keys: ['pack:electric-piano', 'strings'], lead: ['glass'] },
  dnb:    { name: 'Drum & Bass', bpm: 174, kit: 'breaks', bass: 'reese', keys: ['pack:warm-pad', 'strings'], lead: ['glass'] },
  hiphop: { name: 'Hip-hop', bpm: 90, kit: 'tr808', bass: '808', keys: ['pack:electric-piano', 'glass'], lead: ['glass'] },
  lofi:   { name: 'Lo-fi', bpm: 80, kit: 'studio', bass: 'kalimba', keys: ['pack:electric-piano', 'pack:grand-piano', 'glass'], lead: ['pack:vibraphone', 'glass'] },
  pop:    { name: 'Pop', bpm: 110, kit: 'studio', bass: 'kalimba', keys: ['pack:grand-piano', 'strings'], lead: ['lead'] }
};
// Chord roots as scale steps, one per bar (repeats over longer loops)
const PROGRESSIONS = { house: [[0, 0, 5, 3], [0, 5, 3, 4], [0, 3, 0, 4]], dnb: [[0, 5, 3, 4], [0, 0, 5, 5], [0, 3, 5, 4]],
  hiphop: [[0, 3, 5, 4], [0, 0, 3, 3], [0, 5, 0, 3]], lofi: [[0, 3, 1, 4], [0, 5, 3, 4], [1, 4, 0, 5]], pop: [[0, 4, 5, 3], [0, 5, 3, 4], [5, 3, 0, 4]] };

export function initCompose() {
  const dialog = $('compose-dialog'), status = $('compose-status'), go = $('compose-go');
  let style = STYLES[store.get('composeStyle', 'house')] ? store.get('composeStyle', 'house') : 'house';
  let parts = Object.assign({ drums: true, bass: true, chords: true, melody: false }, store.get('composeParts', {}) || {});
  // how full the parts are, how much the drums fill before a new section, and how far the off-beats lean back
  const knobs = Object.assign({ busy: 0.5, fills: 0.4, swing: 0 }, store.get('composeKnobs', {}) || {});
  function shape(ev, kind, L) {
    const b = knobs.busy, off = e => Math.abs(e.b % 1) > 0.01; let out = ev;
    if (b < 0.5) out = out.filter(e => !off(e) || (kind === 'drums' ? (e.n === 0 || e.n === 2) && chance(0.5 + b) : false) || chance(0.25 + b * 1.5)); // sparser: off-beats go first
    if (kind === 'drums') {
      const hit = (x, n, v) => { if (x < L && !out.some(e => e.n === n && Math.abs(e.b - x) < 0.02)) out.push({ b: +x.toFixed(3), r: 'drums', k: ev[0].k, n, ...(v ? { v } : {}) }); };
      if (b > 0.5) for (let x = 0; x < L; x += 0.25) { const f = (b - 0.5) * 2; if (chance(f * 0.7)) hit(x, 4, x % 0.5 ? 62 : 88); if (x % 0.5 && chance(f * 0.16)) hit(x, 2, 45); if (x % 1 && chance(f * 0.1)) hit(x, 0, 92); }
      for (let bar = 0; bar < L / 4; bar++) { // fills: the last beat or two of every second bar (always the last one, when turned up)
        const lastBar = bar === L / 4 - 1; if (bar % 2 === 0 && !lastBar) continue; if (!chance(lastBar ? Math.min(1, knobs.fills * 1.6) : knobs.fills * 0.6)) continue;
        const len = knobs.fills > 0.6 && chance(0.5) ? 2 : 1, o = bar * 4 + 4 - len; out = out.filter(e => e.b < o || e.b >= o + len || e.n === 0); const steps = len * 4;
        for (let i = 0; i < steps; i++) if (i % 2 === 0 || chance(0.4 + knobs.fills * 0.5)) hit(o + i / 4, i < steps * 0.4 ? 2 : i < steps * 0.7 ? 8 : 6, 72 + Math.round(40 * i / steps));
      }
    }
    if (knobs.swing) for (const e of out) { const q = e.b % 0.5; if (Math.abs(q - 0.25) < 0.02) e.b = +(e.b + knobs.swing * 0.085).toFixed(3); } // every second 16th
    return out.sort((x, y) => x.b - y.b);
  }
  let added = []; // the tracks the last Generate added, replaced by the next one

  const rnd = () => Math.random(), chance = p => rnd() < p, pick = a => a[Math.floor(rnd() * a.length)];
  // with no scale picked (every note), write in natural minor so chords and lines stay musical
  const scaleSteps = () => (app.scale === 'chromatic' ? [0, 2, 3, 5, 7, 8, 10] : app.scales.get(app.scale)[1]);
  // MIDI note for a scale degree (0 = the key's root) at a base octave note
  const degree = (d, base) => { const s = scaleSteps(), n = s.length, o = Math.floor(d / n), i = ((d % n) + n) % n; return base + app.key + 12 * o + s[i]; };
  const sound = list => list.find(id => !id.startsWith('pack:') || app.catalogs.synth.some(s => s.id === id)) || list[list.length - 1];

  function drums(st, L, kit) {
    const ev = [], hit = (b, n) => { if (b < L) ev.push({ b: +b.toFixed(3), r: 'drums', k: kit, n }); };
    for (let bar = 0; bar < L / 4; bar++) {
      const o = bar * 4, last = bar === L / 4 - 1;
      if (st === 'house') {
        for (let q = 0; q < 4; q++) { hit(o + q, 0); hit(o + q + 0.5, 4); }
        hit(o + 1, 2); hit(o + 3, 2);
        if (chance(0.6)) hit(o + 3.5, 5);
        for (let s = 0; s < 16; s++) if (chance(0.35)) hit(o + s / 4, 7);
        if (last && chance(0.6)) { hit(o + 3.75, 2); hit(o + 3.25, 13); }
      } else if (st === 'dnb') {
        hit(o, 0); hit(o + 2.5, 0); if (chance(0.4)) hit(o + 2.75, 0);
        hit(o + 1, 2); hit(o + 3, 2);
        for (let e = 0; e < 8; e++) hit(o + e / 2, 4);
        for (const g of [0.75, 1.75, 3.25, 3.75]) if (chance(0.35)) hit(o + g, 1);
        if (bar === 0) hit(o, 6);
      } else if (st === 'hiphop') {
        hit(o, 0); if (chance(0.7)) hit(o + 0.75, 0); hit(o + 2.5, 0); if (chance(0.4)) hit(o + 3.25, 0);
        hit(o + 1, 2); hit(o + 3, 2);
        for (let e = 0; e < 8; e++) { hit(o + e / 2, 4); if (chance(0.25)) { hit(o + e / 2 + 1 / 6, 4); hit(o + e / 2 + 1 / 3, 4); } }
        if (last && chance(0.5)) hit(o + 3.5, 5);
      } else if (st === 'lofi') {
        const sw = 0.08; // swing: the offbeats sit a little late
        hit(o, 0); hit(o + 2.5 + sw, 0); if (chance(0.3)) hit(o + 1.5 + sw, 0);
        hit(o + 1, 2); hit(o + 3, 2);
        for (let e = 0; e < 8; e++) if (e % 2 === 0 || chance(0.8)) hit(o + e / 2 + (e % 2 ? sw : 0), 4);
        if (chance(0.5)) hit(o + 3.5 + sw, 1);
      } else { // pop
        hit(o, 0); hit(o + 2, 0); if (chance(0.5)) hit(o + 2.5, 0);
        hit(o + 1, 2); hit(o + 3, 2);
        for (let e = 0; e < 8; e++) hit(o + e / 2, 4);
        if (bar === 0) hit(o, 15);
      }
    }
    return ev;
  }
  function bass(st, L, prog, id) {
    const ev = [], base = id === 'housesub' || id === 'reese' || id === '808' ? 24 : 36;
    const note = (b, d, deg) => { if (b < L) ev.push({ b: +b.toFixed(3), r: 'synth', k: id, n: degree(deg, base), d: +Math.min(d, L - b).toFixed(3) }); };
    for (let bar = 0; bar < L / 4; bar++) {
      const o = bar * 4, root = prog[bar % prog.length];
      if (st === 'house') for (let q = 0; q < 4; q++) note(o + q + 0.5, 0.4, chance(0.15) ? root + 4 : root);
      else if (st === 'dnb') { note(o, 1.5, root); note(o + 2.5, 1.25, chance(0.3) ? root + 2 : root); }
      else if (st === 'hiphop') { note(o, 0.7, root); note(o + 0.75, 1.5, root); note(o + 2.5, 1.4, chance(0.3) ? root - 1 : root); }
      else if (st === 'lofi') { note(o, 1.4, root); note(o + 2.5, 0.9, root + (chance(0.5) ? 4 : 2)); }
      else for (let e = 0; e < 8; e++) note(o + e / 2, 0.45, e === 7 && chance(0.5) ? root + 1 : root);
    }
    return ev;
  }
  function chords(st, L, prog, id) {
    const ev = [], seven = st === 'lofi' || st === 'house';
    const chord = (b, d, root) => {
      if (b >= L) return;
      for (const k of seven ? [0, 2, 4, 6] : [0, 2, 4]) ev.push({ b: +b.toFixed(3), r: 'synth', k: id, n: degree(root + k, 48), d: +Math.min(d, L - b).toFixed(3) });
    };
    for (let bar = 0; bar < L / 4; bar++) {
      const o = bar * 4, root = prog[bar % prog.length];
      if (st === 'house') { for (const s of [0.75, 1.75, 2.75, 3.75]) if (s !== 1.75 || chance(0.6)) chord(o + s, 0.35, root); }
      else if (st === 'pop') { chord(o, 1.9, root); chord(o + 2, 1.9, root); }
      else chord(o, 4, root); // pads and keys held across the bar
    }
    return ev;
  }
  function melody(L, prog, id) {
    const ev = [], motif = [];
    let d = pick([4, 2, 0, 7]);
    for (let s = 0; s < 8; s++) { // a 2-bar idea on 8th notes, with rests
      if (chance(0.62)) motif.push({ at: s * 0.5 + (chance(0.15) ? 0.25 : 0), deg: d, len: pick([0.5, 0.5, 1, 1.5]) });
      d += pick([-2, -1, -1, 0, 1, 1, 2]); d = Math.max(-2, Math.min(9, d));
    }
    for (let half = 0; half < Math.max(1, L / 8); half++) {
      const o = half * 8, shift = half % 2 === 1 && chance(0.5) ? pick([-1, 1, 2]) : 0;
      for (const m of motif) for (const rep of [0, 4]) {
        const b = o + rep + m.at; if (b >= L) continue;
        ev.push({ b: +b.toFixed(3), r: 'synth', k: id, n: degree(m.deg + shift + (rep ? prog[(half * 2 + 1) % prog.length] % 2 : 0), 72), d: +Math.min(m.len, L - b).toFixed(3) });
      }
    }
    return ev;
  }

  for (const k of Object.keys(knobs)) { const i = $('compose-' + k), n = i.nextElementSibling, p = () => { n.textContent = k === 'busy' && Math.abs(knobs.busy - 0.5) < 0.03 ? 'As is' : knobs[k] <= 0 && k !== 'busy' ? 'Off' : Math.round(knobs[k] * 100) + '%'; }; i.value = String(knobs[k]); p(); i.addEventListener('input', () => { knobs[k] = +i.value; store.set('composeKnobs', knobs); p(); }); }
  function generate() {
    const lp = app.looper;
    if (lp.busy()) { say('Finish recording first.', true); return; }
    if (!Object.values(parts).some(Boolean)) { say('Pick at least one part.', true); return; }
    const S = STYLES[style];
    const L0 = lp.beats(), prog = pick(PROGRESSIONS[style]), keysId = sound(S.keys), leadId = sound(S.lead);
    lp.batch(() => { // one Generate is one step for Undo
      const again = added.length > 0; // Generate again: keeps the tempo and length you've set since
      for (const id of added) lp.removeLayerById(id); // Generate again replaces what it wrote last time
      added = [];
      if (!lp.layers().length && !again) { lp.setBars(4); if (!lp.tempoLocked()) app.metro.set(S.bpm); }
      const L = lp.layers().length ? L0 : lp.beats(), tracks = [];
      if (parts.drums) tracks.push(shape(drums(style, L, S.kit), 'drums', L));
      if (parts.bass) tracks.push(shape(bass(style, L, prog, S.bass), 'bass', L));
      if (parts.chords) tracks.push(shape(chords(style, L, prog, keysId), 'chords', L));
      if (parts.melody) tracks.push(shape(melody(L, prog, leadId), 'melody', L));
      for (const ev of tracks) if (ev.length) added.push(lp.addNotes(ev));
    });
    for (const id of [keysId, leadId]) if (id.startsWith('pack:')) app.packs?.load(id.slice(5));
    const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
    say('Added ' + added.length + (added.length === 1 ? ' track' : ' tracks') + ': ' + S.name + ' in ' + names[app.key] + ' ' + app.scales.get(app.scale)[0].toLowerCase()
      + ' at ' + (lp.tempoLocked() ? 'your loop’s' : app.metro.tempo()) + ' BPM. Tap Play to hear it, or Generate again.');
    go.textContent = 'Generate again';
  }
  const say = (m, err) => { status.textContent = m; status.dataset.err = err ? '1' : '0'; };

  function paint() {
    dialog.querySelectorAll('[data-style]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.style === style)));
    dialog.querySelectorAll('[data-part]').forEach(b => b.setAttribute('aria-pressed', String(Boolean(parts[b.dataset.part]))));
    const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
    $('compose-key').textContent = names[app.key] + ' ' + app.scales.get(app.scale)[0].toLowerCase() + ' · change it with Tune on Play';
  }
  dialog.querySelectorAll('[data-style]').forEach(b => b.addEventListener('click', () => { style = b.dataset.style; store.set('composeStyle', style); paint(); }));
  dialog.querySelectorAll('[data-part]').forEach(b => b.addEventListener('click', () => { parts[b.dataset.part] = !parts[b.dataset.part]; store.set('composeParts', parts); paint(); }));
  go.addEventListener('click', generate);
  dialog.querySelector('.close').addEventListener('click', () => dialog.close());
  $('compose-open').addEventListener('click', () => { added = []; go.textContent = 'Generate'; status.textContent = ''; paint(); dialog.showModal(); });
}
