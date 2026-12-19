import { process, transposePair } from './pitch.js';
import { findTempo } from './tempo.js';
import { polyNotes } from './chords.js';

/* Pitch, tuning and finding a recording's tempo take from a moment to a few seconds of number-crunching. They run here,
 * beside the page, so what's playing never waits for them. */
const OPS = { pitch: process, transpose: transposePair, tempo: findTempo, notes: polyNotes };
self.onmessage = e => {
  const { id, op, args } = e.data;
  try { const out = OPS[op](...args); const own = (Array.isArray(out) ? out : [out]).filter(x => x instanceof Float32Array).map(x => x.buffer); self.postMessage({ id, out }, own); }
  catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
};
