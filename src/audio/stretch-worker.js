import { stretchPair } from './stretch.js';

/* Stretching a long take to a new tempo takes a moment of number-crunching. It runs here, beside the page, so what's
 * playing never stutters while it happens. */
self.onmessage = e => {
  const { id, x, side, sr, f } = e.data;
  try { const out = stretchPair(x, side || null, sr, f); self.postMessage({ id, out }, out.filter(Boolean).map(o => o.buffer)); }
  catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
};
