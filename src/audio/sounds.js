/* ================= The sound collection =================
 * Ready-made loops and hits for the sound browser, written as notes for the app's own instruments: nothing to download,
 * nothing to license, and every note can be edited once it's in a song. Lines and chords are written as steps of the
 * scale (0 = the key's own note), so they come out in whatever key you're in.
 *
 * Drums: one row per pad, a character per 16th note. X loud, x normal, o soft, - nothing.
 */
const D = (name, style, mood, kit, bpm, rows) => ({ name, type: 'drums', style, mood, sound: kit, bpm, rows });
const DRUMS = [
  D('Four on the floor', 'House', 'Bright', 'house', 124, { 0: 'X---X---X---X---', 2: '----x-------x---', 4: '--x---x---x---x-' }),
  D('Open-hat drive', 'House', 'Energetic', 'house', 126, { 0: 'X---X---X---X---', 2: '----x-------x---', 5: '--x---x---x---x-', 7: 'o-oxo-oxo-oxo-ox' }),
  D('Deep shuffle', 'House', 'Chill', 'house', 120, { 0: 'X---X---X---X---X---X---X---X--x', 2: '----x-------x-------x-------x--o', 4: '--x--ox---x--o-x--x--ox---x--o-x', 13: '-------o--o------------o--o-----' }),
  D('Warehouse', 'House', 'Dark', 'house', 128, { 0: 'X---X---X---X---', 9: '--o---o---o---o-', 4: 'x-xxx-xxx-xxx-xx', 6: '-----------o--o-' }),
  D('Two-step break', 'Drum & Bass', 'Energetic', 'breaks', 174, { 0: 'X---------x-----', 2: '----X-------X---', 4: 'x-x-x-x-x-x-x-x-' }),
  D('Rolling ghosts', 'Drum & Bass', 'Dark', 'breaks', 172, { 0: 'X-----x---x-----X---------x--x--', 2: '----X-------X-------X-------X---', 1: '-o-----o-o----o--o-----o-o----oo', 4: 'x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-' }),
  D('Chopped amen', 'Drum & Bass', 'Energetic', 'breaks', 168, { 0: 'X-X-------xx----X-X-------x-----', 2: '----X--o-o--X--o----X--o-o----X-', 6: 'x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-' }),
  D('Boom bap', 'Hip-hop', 'Chill', 'studio', 90, { 0: 'X------x--x-----', 2: '----X-------X---', 4: 'x-x-x-x-x-x-x-x-' }),
  D('Trap rolls', 'Hip-hop', 'Dark', 'tr808', 140, { 0: 'X------x--------X-----x---x-----', 3: '--------X---------------X-------', 4: 'x-x-x-x-x-x-xxxxx-x-x-xxx-x-xoxo' }),
  D('Half-time 808', 'Hip-hop', 'Dark', 'tr808', 72, { 0: 'X-----x---------X--x------x-----', 2: '--------X---------------X-------', 4: 'x-x-x-x-x-x-x-x-x-x-x-xxx-x-x-x-' }),
  D('West coast bounce', 'Hip-hop', 'Bright', 'tr808', 96, { 0: 'X--x--x---x-----', 2: '----X-------X---', 4: 'x-xxx-x-x-xxx-x-', 7: '--o---o---o---o-' }),
  D('Dusty shuffle', 'Lo-fi', 'Chill', 'studio', 78, { 0: 'X------x--x-----X---------x--x--', 2: '----x-------x-------x-------x---', 4: 'x--ox--ox--ox--ox--ox--ox--ox--o', 1: '---------------o-------------o--' }),
  D('Late night', 'Lo-fi', 'Dark', 'studio', 72, { 0: 'X---------x-----', 1: '----x-------x---', 4: 'x-o-x-o-x-o-x-o-', 7: 'o-o-o-o-o-o-o-o-' }),
  D('Straight rock', 'Rock', 'Energetic', 'studio', 118, { 0: 'X-------X-x-----', 2: '----X-------X---', 4: 'x-x-x-x-x-x-x-x-' }),
  D('Driving eighths', 'Rock', 'Energetic', 'studio', 140, { 0: 'X-x---x-X-x-----', 2: '----X-------X---', 4: 'X-x-X-x-X-x-X-x-' }),
  D('Half-time heavy', 'Rock', 'Dark', 'studio', 84, { 0: 'X-----x-------x-', 2: '--------X-------', 11: 'x---x---x---x---' }),
  D('Ballad', 'Pop', 'Chill', 'studio', 76, { 0: 'X---------x-----', 1: '----x-------x---', 4: 'x-x-x-x-x-x-x-x-' }),
  D('Pop groove', 'Pop', 'Bright', 'studio', 108, { 0: 'X-----x-X-------', 2: '----X-------X---', 4: 'x-x-x-x-x-x-x-x-', 14: '----o-------o---' }),
  D('Clap-along', 'Pop', 'Bright', 'tr808', 102, { 0: 'X---x---X---x---', 2: '----X--x----X---', 7: 'x-x-x-x-x-x-x-x-' }),
  D('Darbuka circle', 'World', 'Bright', 'foundry', 100, { 8: 'X-----x-X-------', 9: '--x-x-----x-x-xx', 10: '---o---o-------o', 11: '----o-------o---' }),
  D('Slow frame drum', 'World', 'Chill', 'zen', 66, { 0: 'X-------x-------', 2: '------o-----o---' }),
  D('Reggaeton', 'World', 'Energetic', 'house', 94, { 0: 'X---X---X---X---', 3: '---x--x----x--x-', 4: 'x-x-x-x-x-x-x-x-' }),
  D('Tom fill', 'Rock', 'Energetic', 'studio', 110, { 2: 'x-xxx-x---------', 8: '------x-xx------', 6: '----------x-xx--', 0: 'X-------------X-' }),
  D('Snare build', 'House', 'Energetic', 'house', 126, { 3: 'o---o---o---o---o-o-o-o-o-o-o-o-xxxxxxxxxxxxxxxxXXXXXXXXXXXXXXXX', 0: 'X---X---X---X---X---X---X---X---X---X---X---X---X---------------' })
];
// Lines: 'beat step length, …' over a number of bars. oct: the MIDI note of step 0 in C.
const L = (type, name, style, mood, sound, bpm, bars, oct, line) => ({ name, type, style, mood, sound, bpm, bars, oct, line });
const LINES = [
  L('bass', 'Root pulse', 'House', 'Dark', 'housesub', 124, 1, 36, '.5 0 .4,1.5 0 .4,2.5 0 .4,3.5 0 .4'),
  L('bass', 'Octave bounce', 'House', 'Bright', 'housesub', 124, 2, 36, '0 0 .4,.5 7 .3,1 0 .4,1.5 7 .3,2 0 .4,2.5 7 .3,3 0 .4,3.5 7 .3,4 5 .4,4.5 12 .3,5 5 .4,5.5 12 .3,6 3 .4,6.5 10 .3,7 4 .4,7.5 11 .3'),
  L('bass', 'Reese roller', 'Drum & Bass', 'Dark', 'reese', 174, 2, 24, '0 0 1.5,2.5 0 1.2,4 -2 1.5,6.5 -1 1.2'),
  L('bass', 'Long 808', 'Hip-hop', 'Dark', '808', 140, 2, 24, '0 0 1.7,1.75 0 2,4 0 1.4,5.5 -2 1,6.5 -3 1.4'),
  L('bass', '808 slides', 'Hip-hop', 'Energetic', '808', 90, 2, 24, '0 0 .7,.75 0 1.4,2.5 2 1.2,4 0 .7,4.75 0 1,6 4 .7,6.75 3 1'),
  L('bass', 'Walking', 'Lo-fi', 'Chill', 'kalimba', 80, 4, 36, '0 0 .9,1 2 .9,2 4 .9,3 5 .9,4 3 .9,5 5 .9,6 7 .9,7 5 .9,8 4 .9,9 2 .9,10 1 .9,11 -1 .9,12 0 1.8,14 4 .9,15 2 .9'),
  L('bass', 'Lazy pocket', 'Lo-fi', 'Chill', 'kalimba', 76, 2, 36, '0 0 1.3,1.75 0 .4,2.5 4 1,4 3 1.3,5.75 3 .4,6.5 1 1'),
  L('bass', 'Eighth-note drive', 'Rock', 'Energetic', 'kalimba', 130, 2, 36, '0 0 .45,.5 0 .45,1 0 .45,1.5 0 .45,2 0 .45,2.5 0 .45,3 0 .45,3.5 0 .45,4 5 .45,4.5 5 .45,5 5 .45,5.5 5 .45,6 3 .45,6.5 3 .45,7 4 .45,7.5 4 .45'),
  L('bass', 'Pop roots', 'Pop', 'Bright', 'kalimba', 108, 4, 36, '0 0 1.4,1.5 0 .4,2 0 1.8,4 4 1.4,5.5 4 .4,6 4 1.8,8 5 1.4,9.5 5 .4,10 5 1.8,12 3 1.4,13.5 3 .4,14 3 1.8'),
  L('bass', 'Funk hop', 'Pop', 'Energetic', 'kalimba', 104, 1, 36, '0 0 .3,.75 0 .2,1.25 7 .2,1.75 0 .3,2.5 4 .3,3 6 .2,3.5 7 .3'),
  L('melody', 'Glass question', 'Lo-fi', 'Chill', 'glass', 80, 2, 72, '0 4 .5,.5 2 .5,1 0 1,2.5 2 .5,3 4 1,4 5 .5,4.5 4 .5,5 2 1.5,7 0 1'),
  L('melody', 'Night arpeggio', 'House', 'Dark', 'glass', 124, 1, 60, '0 0 .25,.25 2 .25,.5 4 .25,.75 7 .25,1 4 .25,1.25 2 .25,1.5 4 .25,1.75 7 .25,2 0 .25,2.25 2 .25,2.5 4 .25,2.75 9 .25,3 7 .25,3.25 4 .25,3.5 2 .25,3.75 4 .25'),
  L('melody', 'Rising arpeggio', 'Pop', 'Bright', 'glass', 108, 4, 60, '0 0 .5,.5 2 .5,1 4 .5,1.5 7 .5,2 9 1,3 7 1,4 4 .5,4.5 6 .5,5 8 .5,5.5 11 .5,6 8 1,7 6 1,8 5 .5,8.5 7 .5,9 9 .5,9.5 12 .5,10 9 1,11 7 1,12 3 .5,12.5 5 .5,13 7 .5,13.5 10 .5,14 7 1,15 5 1'),
  L('melody', 'Fuzz hook', 'Rock', 'Energetic', 'lead', 118, 2, 60, '0 0 .9,1 2 .4,1.5 3 .4,2 4 1.4,3.5 3 .4,4 2 .9,5 0 .9,6 -1 .4,6.5 0 1.4'),
  L('melody', 'Trap bells', 'Hip-hop', 'Dark', 'glass', 140, 2, 72, '0 0 .5,.75 0 .25,1.5 2 .5,2 1 .5,3 0 1,4 -1 .5,4.75 -1 .25,5.5 0 .5,6 4 1.5'),
  L('melody', 'Kalimba garden', 'World', 'Bright', 'thumbpiano', 96, 2, 60, '0 0 .5,.5 4 .5,1 7 .5,1.75 4 .25,2 5 .5,2.5 4 .5,3 2 .5,3.5 4 .5,4 0 .5,4.5 4 .5,5 9 .5,5.75 7 .25,6 5 .5,6.5 4 .5,7 2 1'),
  L('melody', 'Flute call', 'World', 'Chill', 'bansuri', 70, 4, 60, '0 4 2,2 5 .5,2.5 4 .5,3 2 1,4 0 3,8 2 1,9 4 1,10 7 2,12 5 .5,12.5 4 .5,13 2 3'),
  L('melody', 'Handpan ripple', 'World', 'Chill', 'handpan', 84, 2, 48, '0 0 1,.5 4 .5,1 7 .5,1.5 4 .5,2 9 1,3 7 .5,3.5 4 .5,4 5 1,4.5 9 .5,5 7 .5,5.5 4 .5,6 2 1,7 4 1'),
  L('melody', 'Synth stabs', 'House', 'Energetic', 'lead', 126, 1, 60, '0 0 .2,.75 0 .2,1.5 2 .2,2.25 0 .2,3 -1 .2,3.5 0 .2')
];
// Chords: one step per bar, played in a rhythm ([beat, length] pairs). notes: how the chord is stacked, in scale steps.
const C = (name, style, mood, sound, bpm, roots, rhythm, notes = [0, 2, 4], oct = 48) => ({ name, type: 'chords', style, mood, sound, bpm, roots, rhythm, notes, oct });
const HOLD = [[0, 4]], CHORDS = [
  C('Warm bed', 'Pop', 'Chill', 'strings', 90, [0, 5, 3, 4], HOLD),
  C('Four-chord anthem', 'Pop', 'Bright', 'strings', 108, [0, 4, 5, 3], [[0, 1.9], [2, 1.9]]),
  C('Offbeat stabs', 'House', 'Energetic', 'strings', 124, [0, 0, 5, 3], [[0.5, 0.25], [1.5, 0.25], [2.5, 0.25], [3.5, 0.25]], [0, 2, 4, 6]),
  C('Deep sevenths', 'House', 'Chill', 'breath', 120, [0, 3], HOLD, [0, 2, 4, 6]),
  C('Lo-fi sevenths', 'Lo-fi', 'Chill', 'glass', 78, [1, 4, 0, 5], [[0, 1.5], [2.5, 1]], [0, 2, 4, 6]),
  C('Rainy window', 'Lo-fi', 'Dark', 'harmonium', 72, [0, 5, 3, 4], HOLD, [0, 2, 4, 6]),
  C('Dark drone', 'Hip-hop', 'Dark', 'drone', 80, [0, 0, 5, 5], HOLD, [0, 4], 36),
  C('Ice choir', 'Drum & Bass', 'Dark', 'breath', 174, [0, 0, 5, 5], HOLD, [0, 4, 7, 9]),
  C('Power chords', 'Rock', 'Energetic', 'lead', 118, [0, 0, 5, 4], [[0, 0.9], [1, 0.4], [1.5, 0.9], [2.5, 0.4], [3, 0.9]], [0, 4], 36),
  C('Harmonium prayer', 'World', 'Chill', 'harmonium', 66, [0, 3, 4, 0], HOLD),
  C('Bowl meditation', 'World', 'Chill', 'bowl', 60, [0, 4], HOLD, [0, 4], 48)
];
// Single hits: one pad or one note, to drop exactly where you want it
const H = (name, style, mood, sound, pad, beats = 1) => ({ name, type: 'hits', style, mood, sound, pad, beats });
const HITS = [
  H('Crash', 'Rock', 'Energetic', 'studio', 15, 4), H('808 crash', 'Hip-hop', 'Dark', 'tr808', 14, 4), H('Long 808 kick', 'Hip-hop', 'Dark', 'tr808', 12, 4),
  H('Noise rise', 'Drum & Bass', 'Energetic', 'breaks', 15, 2), H('House clap', 'House', 'Bright', 'house', 2), H('808 clap', 'Hip-hop', 'Bright', 'tr808', 2), H('Finger snap', 'Pop', 'Bright', 'house', 15),
  H('Rim click', 'Lo-fi', 'Chill', 'studio', 1), H('Tambourine', 'Pop', 'Bright', 'studio', 14), H('Cowbell', 'Pop', 'Bright', 'tr808', 7), H('Sub kick', 'Drum & Bass', 'Dark', 'breaks', 12, 2), H('Ride bell', 'House', 'Bright', 'house', 9, 2),
  H('Darbuka slap', 'World', 'Bright', 'foundry', 9), H('Deep frame drum', 'World', 'Chill', 'zen', 0, 2),
  { name: 'Singing bowl', type: 'hits', style: 'World', mood: 'Chill', sound: 'bowl', step: 0, oct: 48, beats: 8 }, { name: 'Wind chimes', type: 'hits', style: 'World', mood: 'Bright', sound: 'windchimes', step: 4, oct: 72, beats: 8 }
];
export const SOUNDS = [...DRUMS, ...LINES, ...CHORDS, ...HITS].map((s, i) => ({ ...s, id: 's' + i }));
export const TYPES = [['all', 'All'], ['drums', 'Drums'], ['bass', 'Bass'], ['chords', 'Chords'], ['melody', 'Melodies'], ['hits', 'Hits'], ['mine', 'Yours']];
export const STYLES = [...new Set(SOUNDS.map(s => s.style))].sort(), MOODS = ['Bright', 'Chill', 'Dark', 'Energetic'];
export const MAJOR = [0, 2, 4, 5, 7, 9, 11], MINOR = [0, 2, 3, 5, 7, 8, 10];

const VEL = { X: 118, x: 98, o: 58 };
/* One sound as notes, in a key: → { beats, role, sound, events: [{ b, r, k, n, d?, v? }] } */
export function notesOf(s, key = 0, scale = MINOR) {
  const at = (step, oct) => { const o = Math.floor(step / 7), n = oct + (key > 6 ? key - 12 : key) + 12 * o + scale[step - o * 7]; return Math.max(0, Math.min(127, n)); };
  if (s.rows) {
    const len = Math.max(...Object.values(s.rows).map(r => r.length)), events = [];
    for (const [pad, row] of Object.entries(s.rows)) for (let i = 0; i < len; i++) { const v = VEL[row[i % row.length]]; if (v) events.push({ b: i / 4, r: 'drums', k: s.sound, n: +pad, v }); }
    return { beats: len / 4, role: 'drums', sound: s.sound, events: events.sort((a, b) => a.b - b.b || a.n - b.n) };
  }
  if (s.type === 'hits') return { beats: s.beats, role: s.pad === undefined ? 'synth' : 'drums', sound: s.sound, events: [s.pad === undefined ? { b: 0, r: 'synth', k: s.sound, n: at(s.step, s.oct), d: s.beats, v: 105 } : { b: 0, r: 'drums', k: s.sound, n: s.pad, v: 112 }] };
  if (s.roots) return { beats: s.roots.length * 4, role: 'synth', sound: s.sound, events: s.roots.flatMap((r, bar) => s.rhythm.flatMap(([b, d]) => s.notes.map(k => ({ b: bar * 4 + b, r: 'synth', k: s.sound, n: at(r + k, s.oct), d, v: 92 })))) };
  return { beats: s.bars * 4, role: 'synth', sound: s.sound, events: s.line.split(',').map(x => x.split(' ').map(Number)).map(([b, step, d]) => ({ b, r: 'synth', k: s.sound, n: at(step, s.oct), d, v: 100 })) };
}
