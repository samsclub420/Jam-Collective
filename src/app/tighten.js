/* ================= Tighten timing: read the whole part, then put it in time =================
 * events: [{ b, n, d? }] in beats (d: length; drum hits have none). beats: the track's length (it loops).
 * Works out, from all the notes:
 *   - the grid it was played to (quarters, 8ths, 16ths or triplets), unless one is given
 *   - how early or late the player sat overall, so a part played a little late doesn't jump a whole step
 * then snaps every start to that grid, joins doubled notes, and sets lengths: held-through notes meet the next
 * note exactly, short ones get a clean length, and the same note in the same spot of each bar gets the same length.
 * Changes the events in place; returns what it did.
 */
const GRIDS = [1, 0.5, 1 / 3, 0.25, 1 / 6]; // coarse to fine
const r4 = x => +x.toFixed(4);

export function findGrid(times) {
  if (times.length < 2) return { grid: 0.25, offset: 0 };
  let best = null;
  for (const g of GRIDS) {
    // the player's overall lean (early or late), as the circular mean of where notes sit within a step
    let sx = 0, sy = 0;
    for (const t of times) { const a = 2 * Math.PI * (t / g); sx += Math.cos(a); sy += Math.sin(a); }
    const offset = Math.atan2(sy, sx) / (2 * Math.PI) * g; // in -g/2 .. g/2
    let err = 0, worst = 0;
    for (const t of times) { const x = t - offset, e = Math.abs(x - Math.round(x / g) * g); err += e; worst = Math.max(worst, e); }
    err /= times.length;
    // a finer grid always fits better: only take it if the coarser one really doesn't fit (~a 32nd off on average)
    const fits = err < Math.min(0.07, g * 0.2) && worst < g * 0.45 && Math.abs(offset) < Math.min(0.12, g * 0.4);
    if (fits) return { grid: g, offset };
    if (!best || err / g < best.score) best = { grid: g, offset, score: err / g };
  }
  return { grid: 0.25, offset: best && Math.abs(best.offset) < 0.12 ? best.offset : 0 }; // nothing fits cleanly: sixteenths
}

export function tighten(events, { beats, grid = 0, drums = false } = {}) {
  if (!events.length) return { grid: grid || 0.25, offset: 0, moved: 0, merged: 0 };
  const found = grid ? { grid, offset: findGrid(events.map(e => e.b)).offset } : findGrid(events.map(e => e.b));
  const g = found.grid, off = found.offset;
  const before = new Map(events.map(e => [e, { b: e.b, d: e.d }]));
  // 1) starts on the grid (after taking out the overall lean); the loop wraps
  for (const e of events) {
    let b = r4(Math.round((e.b - off) / g) * g);
    if (b >= beats - 1e-6) b = r4(b - beats); if (b < 0) b = r4(b + beats);
    e._end = e.b + (e.d ?? 0); e.b = b;
  }
  // 2) doubles: the same note on the same step is one note (keep the longer)
  const seen = new Map(), out = [];
  for (const e of events.sort((a, c) => a.b - c.b || a.n - c.n)) {
    const k = e.b + '|' + e.n, o = seen.get(k);
    if (o) { if ((e.d ?? 0) > (o.d ?? 0)) o.d = e.d; continue; }
    seen.set(k, e); out.push(e);
  }
  const merged = events.length - out.length;
  // 3) lengths: up to the next start (of any note: a melody or chord changes there), if it was held most of the way
  if (!drums) {
    const starts = [...new Set(out.map(e => e.b))].sort((a, c) => a - c);
    const nextStart = b => { const i = starts.findIndex(s => s > b + 1e-6); return i >= 0 ? starts[i] : starts[0] + beats; };
    for (const e of out) {
      const gap = r4(nextStart(e.b) - e.b), played = Math.max(0.01, (e.d ?? 0.5));
      let d;
      if (played >= gap * 0.6) d = gap;                                  // held through: meet the next note exactly
      else { // short and detached: a clean length (half a step at most for an 8th or coarser grid) that doesn't run into the next
        const lg = g >= 0.5 ? g / 2 : g;
        d = Math.max(lg, Math.min(gap, Math.round(played / lg) * lg));
      }
      e.d = r4(Math.min(d, beats));
    }
    // 4) the same note in the same spot of each bar: the same length (the most common one)
    const groups = new Map();
    for (const e of out) { const k = e.n + '|' + r4(e.b % 4); (groups.get(k) || groups.set(k, []).get(k)).push(e); }
    for (const list of groups.values()) if (list.length > 1) {
      const count = new Map(); for (const e of list) count.set(e.d, (count.get(e.d) || 0) + 1);
      const [common, times] = [...count.entries()].sort((a, c) => c[1] - a[1] || c[0] - a[0])[0];
      if (times * 2 <= list.length) continue; // no clear majority: each bar keeps how it was played
      for (const e of list) { const gap = r4(nextStart(e.b) - e.b); e.d = r4(Math.min(common, gap)); }
    }
  }
  let moved = 0;
  for (const e of out) { delete e._end; const was = before.get(e); if (was && (Math.abs(was.b - e.b) > 1e-4 || (e.d !== undefined && Math.abs((was.d ?? 0) - e.d) > 1e-4))) moved++; }
  events.length = 0; events.push(...out);
  return { grid: g, offset: off, moved, merged };
}

export const gridName = g => ({ 1: 'quarter notes', 0.5: '8th notes', 0.25: '16th notes' }[g] || (Math.abs(g - 1 / 3) < 1e-6 ? '8th-note triplets' : Math.abs(g - 1 / 6) < 1e-6 ? '16th-note triplets' : 'the grid'));
