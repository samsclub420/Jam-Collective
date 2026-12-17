import { stretch } from './stretch.js';

/* Stretching a long take to a new tempo takes a moment of number-crunching. It runs here, beside the page, so what's
 * playing never stutters while it happens. */
self.onmessage = e => {
  const { id, x, sr, f } = e.data;
  try { const out = stretch(x, sr, f); self.postMessage({ id, out }, [out.buffer]); }
  catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
};
