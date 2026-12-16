import { toNotes } from './pitch.js';

/* Turning singing into notes takes a few hundred milliseconds of number-crunching. It runs here, beside the
 * page, so the loop's timing (on the page) never waits for it. */
self.onmessage = e => {
  const { id, pcm, sr, spb, grid, opts } = e.data;
  try {
    const notes = toNotes(pcm, sr, spb, grid, opts);
    self.postMessage({ id, notes: notes.map(x => ({ ...x })), info: notes.info || null });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
