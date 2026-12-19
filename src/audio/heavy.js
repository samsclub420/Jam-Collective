import { process, transposePair } from './pitch.js';
import { findTempo } from './tempo.js';
import { polyNotes } from './chords.js';

/* The heavy sums, worked out beside the page (heavy-worker.js). Where that's not possible they're done right here.
 * Each gives a promise of what the plain function returns; what you pass in is left as it was. */
const HERE = { pitch: process, transpose: transposePair, tempo: findTempo, notes: polyNotes }, waiting = new Map(); let worker = null, nextId = 0;
const here = w => { try { w.res(HERE[w.op](...w.args)); } catch (e) { w.rej(e); } };
function run(op, ...args) {
  return new Promise((res, rej) => {
    const job = { op, args, res, rej }; if (typeof Worker !== 'function') { here(job); return; }
    try {
      if (!worker) {
        worker = new Worker(new URL('./heavy-worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = e => { const w = waiting.get(e.data.id); if (!w) return; waiting.delete(e.data.id); if (e.data.error) w.rej(new Error(e.data.error)); else w.res(e.data.out); };
        worker.onerror = () => { worker = null; const all = [...waiting.values()]; waiting.clear(); all.forEach(here); };
      }
      const id = ++nextId; waiting.set(id, job); worker.postMessage({ id, op, args });
    } catch { here(job); }
  });
}
export const pitchAsync = (pcm, sr, o) => run('pitch', pcm, sr, o);
export const transposeAsync = (pcm, side, sr, semi) => run('transpose', pcm, side, sr, semi);
export const findTempoAsync = (pcm, sr, near) => run('tempo', pcm, sr, near);
export const notesAsync = (pcm, sr, o) => run('notes', pcm, sr, o); // guitar or piano, chords too → [{ t, len, n, v }]
