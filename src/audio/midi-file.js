/* ================= MIDI files (.mid) =================
 * Notes in and out, so a part can go to Logic, Ableton, FL, MuseScore… and come back. Times in beats.
 * A track: { name, drums, events: [{ b, n, d, v }] }; on drum tracks n is the pad (0–15), mapped to the usual drum notes. */
const PADS = [36, 37, 38, 65, 42, 46, 41, 70, 48, 76, 56, 51, 63, 75, 54, 49]; // pad → General MIDI drum note
const FROM = { 35: 0, 40: 2, 39: 2, 44: 4, 43: 6, 45: 6, 47: 8, 50: 8, 52: 15, 55: 15, 57: 15, 53: 11, 59: 11, 69: 7, 82: 7, 62: 12, 64: 12, 66: 3, 77: 9, 60: 12, 61: 12, 67: 10, 68: 10 };
const PPQ = 480;

export function writeMidi(tracks, bpm, meter = 4) {
  const vlq = v => { const o = [v & 127]; while ((v >>= 7)) o.unshift((v & 127) | 128); return o; }, txt = s => [...new TextEncoder().encode(s)];
  const chunk = (id, d) => [...txt(id), d.length >>> 24, (d.length >>> 16) & 255, (d.length >>> 8) & 255, d.length & 255, ...d], us = Math.round(6e7 / bpm);
  const out = [chunk('MThd', [0, 1, 0, tracks.length + 1, PPQ >> 8, PPQ & 255]), chunk('MTrk', [0, 0xff, 0x51, 3, us >> 16, (us >> 8) & 255, us & 255, 0, 0xff, 0x58, 4, meter % 1 ? meter * 2 : meter, meter % 1 ? 3 : 2, 24, 8, 0, 0xff, 0x2f, 0])];
  let c = 0;
  for (const t of tracks) {
    const ch = t.drums ? 9 : c++ % 15, chan = t.drums ? 9 : ch >= 9 ? ch + 1 : ch, ev = [], name = txt(t.name || 'Track');
    for (const e of t.events) { const n = t.drums ? PADS[e.n] ?? 36 : e.n, a = Math.round(e.b * PPQ), z = Math.max(a + 1, Math.round((e.b + (e.d ?? (t.drums ? 0.1 : 0.5))) * PPQ)); ev.push([a, 1, [0x90 | chan, n, e.v || 105]], [z, 0, [0x80 | chan, n, 0]]); }
    ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]); // a note ends before the same note starts again
    const d = [0, 0xff, 3, ...vlq(name.length), ...name]; let at = 0; for (const [t0, , m] of ev) { for (const x of vlq(t0 - at)) d.push(x); d.push(...m); at = t0; }
    d.push(0, 0xff, 0x2f, 0); out.push(chunk('MTrk', d));
  }
  return new Blob(out.map(x => Uint8Array.from(x)), { type: 'audio/midi' });
}

export function readMidi(buf) { // → { bpm, meter, tracks }
  const b = new Uint8Array(buf), dv = new DataView(buf), id = o => String.fromCharCode(...b.subarray(o, o + 4));
  if (b.length < 14 || id(0) !== 'MThd') throw new Error('That isn’t a MIDI file.');
  const div = dv.getUint16(12); if (div & 0x8000) throw new Error('This MIDI file counts in video frames, which isn’t supported.');
  let o = 8 + dv.getUint32(4), bpm = 0, meter = 4; const tracks = [];
  while (o + 8 <= b.length) {
    const end = Math.min(b.length, o + 8 + dv.getUint32(o + 4)); if (id(o) !== 'MTrk') { o = end; continue; }
    let p = o + 8, t = 0, run = 0, name = ''; const chans = new Map(), on = new Map(), vl = () => { let v = 0, x; do { x = b[p++]; v = (v << 7) | (x & 127); } while (x & 128 && p < end); return v; };
    while (p < end) {
      t += vl(); let s = b[p]; if (s & 128) { p++; if (s < 0xf0) run = s; } else s = run;
      if (s === 0xff) { const ty = b[p++], n = vl(), d = b.subarray(p, p + n); p += n; if (ty === 0x51 && !bpm) bpm = 6e7 / ((d[0] << 16) | (d[1] << 8) | d[2]); else if (ty === 0x58 && t === 0) meter = d[1] === 3 ? d[0] / 2 : d[0] * 4 / (1 << d[1]); else if (ty === 3 && !name) name = new TextDecoder().decode(d); else if (ty === 0x2f) break; continue; }
      if (s === 0xf0 || s === 0xf7) { p += vl(); continue; }
      const k = s & 0xf0, ch = s & 15, n = b[p++], v = k === 0xc0 || k === 0xd0 ? 0 : b[p++]; if (k !== 0x90 && k !== 0x80) continue;
      const key = ch * 128 + n, was = on.get(key); if (was) { was.d = +Math.max(0.03, t / div - was.b).toFixed(4); on.delete(key); }
      if (k === 0x90 && v > 0) { const e = { b: +(t / div).toFixed(4), n, d: 0.25, v }; on.set(key, e); (chans.get(ch) || chans.set(ch, []).get(ch)).push(e); }
    }
    for (const [ch, ev] of chans) {
      const drums = ch === 9; if (drums) for (const e of ev) { const i = PADS.indexOf(e.n); e.n = i >= 0 ? i : FROM[e.n] ?? e.n % 16; delete e.d; }
      tracks.push({ name: name.slice(0, 40) || (drums ? 'Drums' : 'Notes'), drums, events: ev });
    }
    o = end;
  }
  if (!tracks.length) throw new Error('There are no notes in that MIDI file.');
  return { bpm: bpm || 120, meter: meter >= 2 && meter <= 12 ? meter : 4, tracks };
}
