/* ================= Tighten timing: read the whole part (and the song around it), then put it in time =================
 * events: [{ b, n, d? }] in beats (d: length; drum hits have none). beats: the track's length (it loops).
 * guides: the other tracks' notes over the same bars, [{ b, k: 'drums' | 'synth' | 'both' }].
 *
 * Before moving anything it works out:
 *   - what you've already done: notes sitting exactly on the grid were placed or fixed by hand. They don't move, and
 *     they're the model: their lengths win, and they count toward the grid and the swing
 *   - the grid you played to (quarters, 8ths, 16ths or triplets), unless one is given
 *   - how early or late you sat overall, so a part played a little late doesn't jump a whole step
 *   - the swing: of this part's off-beats, or (if it has too few) of the other tracks'
 *   - the groove: a note right next to a drum or pad hit in another track lands exactly with it
 * then puts every start in place, joins doubled notes, and sets lengths the way you play: held-through notes meet the
 * next note, short ones keep your touch on the grid, a chord's notes end together, and the same note in the same spot
 * of each bar gets the same length (yours, if you set one).
 * Changes the events in place; returns what it did.
 */
const GRIDS = [1, 0.5, 1 / 3, 0.25, 1 / 6]; // coarse to fine
const r4 = x => +x.toFixed(4);
const FINE = 1 / 48; // positions on this grid were put there on purpose (drawn, moved with snap, or tightened)
const placed = b => Math.abs(b - Math.round(b / FINE) * FINE) < 1e-4;
const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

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

// the swing of straight 8ths or 16ths: where the off-beats sit within each pair of steps (0.5 = straight, 0.67 = triplet feel)
function swingOf(times, g) {
  if (!(g === 0.5 || g === 0.25)) return 0;
  const pair = 2 * g, offs = [];
  for (const t of times) { const ph = (((t % pair) + pair) % pair) / pair; if (ph > 0.3 && ph < 0.82) offs.push(ph); }
  if (offs.length < 3) return 0;
  const s = median(offs), spread = median(offs.map(p => Math.abs(p - s)));
  return s > 0.555 && s < 0.73 && spread < 0.07 ? s : 0;
}

export function tighten(events, { beats, grid = 0, drums = false, guides = [] } = {}) {
  const none = { grid: grid || 0.25, offset: 0, moved: 0, merged: 0, kept: 0, locked: 0, swing: 0, style: '' };
  if (!events.length) return none;
  const own = events.filter(e => !placed(e.b)), mine = events.filter(e => placed(e.b)); // played vs. placed by hand
  const found = findGrid((own.length >= 2 ? own : events).map(e => e.b));
  const g = grid || found.grid;
  let off = own.length >= 2 ? found.offset : 0;
  // swung parts: the lean is read from the on-beats alone (the off-beats sit late on purpose)
  if ((g === 0.5 || g === 0.25) && own.length >= 4) {
    const pair = 2 * g; let sx = 0, sy = 0, n = 0;
    for (const e of own) { const ph = ((e.b % pair) + pair) % pair / pair; if (ph < 0.22 || ph > 0.85) { const a = 2 * Math.PI * ph; sx += Math.cos(a); sy += Math.sin(a); n++; } }
    if (n >= 2) { const on = Math.atan2(sy, sx) / (2 * Math.PI) * pair; if (Math.abs(on) < Math.min(0.12, g * 0.4)) off = on; }
  }
  // the swing: this part's own (with the lean taken out), else the song's (the other tracks', and your hand-placed notes)
  let swing = swingOf(own.map(e => e.b - off), g);
  const songSwing = swingOf([...guides.map(x => x.b), ...mine.map(e => e.b)], g);
  let band = false;
  if (songSwing && (!swing || Math.abs(swing - songSwing) < 0.1)) { swing = songSwing; band = guides.length > 0; } // close to the band's swing: play with the band
  const pair = 2 * g;
  const snap = x => {
    if (!swing) return Math.round(x / g) * g;
    const p = Math.floor(x / pair) * pair, c = [p, p + swing * pair, p + pair];
    return c.reduce((a, y) => (Math.abs(y - x) < Math.abs(a - x) ? y : a));
  };
  // the groove to lock to: other tracks' drum and pad hits
  const hits = guides.filter(x => x.k !== 'synth').map(x => x.b);
  const near = x => { let best = null; for (const h of hits) for (const y of [h, h - beats, h + beats]) if (!best || Math.abs(y - x) < Math.abs(best - x)) best = y; return best; };
  const before = new Map(events.map(e => [e, { b: e.b, d: e.d }]));
  let locked = 0;
  // 1) starts in place (after taking out the overall lean); the loop wraps
  for (const e of own) {
    const x = e.b - off, gp = snap(x), h = hits.length ? near(e.b) : null;
    let b = gp;
    // a hit right next to where you played (closer than the grid, or about as close): land exactly with it
    if (h != null && Math.abs(h - e.b) <= Math.min(0.35 * g, 0.1) && Math.abs(h - e.b) <= Math.abs(gp - x) + 0.02) { b = h; if (Math.abs(h - gp) > 1e-3) locked++; }
    b = r4(b);
    if (b >= beats - 1e-6) b = r4(b - beats); if (b < 0) b = r4(b + beats);
    e._played = e.d; e.b = b;
  }
  // 2) doubles: the same note on the same step is one note (keep the hand-placed one, else the longer)
  const seen = new Map(), out = [];
  for (const e of events.sort((a, c) => a.b - c.b || a.n - c.n || (placed(before.get(c).b) - placed(before.get(a).b)))) {
    const k = e.b + '|' + e.n, o = seen.get(k);
    if (o) { if (!placed(before.get(o).b) && (e.d ?? 0) > (o.d ?? 0)) o.d = e.d; continue; }
    seen.set(k, e); out.push(e);
  }
  const merged = events.length - out.length;
  // 3) lengths, the way you play them
  let style = '';
  if (!drums) {
    const starts = [...new Set(out.map(e => e.b))].sort((a, c) => a - c);
    const nextStart = b => { const i = starts.findIndex(s => s > b + 1e-6); return i >= 0 ? starts[i] : starts[0] + beats; };
    const gapOf = e => r4(nextStart(e.b) - e.b);
    const isMine = e => placed(before.get(e)?.b ?? 0);
    // your touch: how much of the space to the next note you hold, over the notes you played (and the ones you set)
    const ratios = out.filter(e => e.d > 0).map(e => Math.min(1.2, e.d / Math.max(0.01, gapOf(e))));
    const touch = median(ratios) || 0.9, held = Math.max(0.5, Math.min(0.8, touch * 0.8));
    style = touch >= 0.8 ? 'smooth (held)' : touch <= 0.45 ? 'short (detached)' : '';
    const lg = g >= 0.5 ? g / 2 : g;
    for (const e of out) {
      if (isMine(e) && e._played === undefined) continue; // yours: as you set it
      const gap = gapOf(e), played = Math.max(0.01, e.d ?? 0.5);
      let d;
      if (played >= gap * held) d = gap;                                  // held through: meet the next note exactly
      else d = Math.max(lg, Math.min(gap, Math.round(played / lg) * lg)); // short: a clean length that doesn't run into the next
      e.d = r4(Math.min(d, beats));
    }
    // a chord's notes (played ones) end together: the length most of them have, else the longest
    const byStart = new Map(); for (const e of out) (byStart.get(e.b) || byStart.set(e.b, []).get(e.b)).push(e);
    for (const list of byStart.values()) {
      const played = list.filter(e => e._played !== undefined); if (played.length < 2) continue;
      const set = list.find(e => !played.includes(e)); // you set one of these by hand: the rest follow it
      const d = set ? set.d : Math.max(...played.map(e => e.d));
      for (const e of played) e.d = r4(Math.min(d, beats));
    }
    // the same note in the same spot of each bar: the same length (yours if you set one, else the most common)
    const groups = new Map();
    for (const e of out) { const k = e.n + '|' + r4(e.b % 4); (groups.get(k) || groups.set(k, []).get(k)).push(e); }
    for (const list of groups.values()) if (list.length > 1) {
      const model = list.find(e => e._played === undefined);
      let common;
      if (model) common = model.d;
      else {
        const count = new Map(); for (const e of list) count.set(e.d, (count.get(e.d) || 0) + 1);
        const [c, times] = [...count.entries()].sort((a, x) => x[1] - a[1] || x[0] - a[0])[0];
        if (times * 2 <= list.length) continue; // no clear majority: each bar keeps how it was played
        common = c;
      }
      for (const e of list) if (e._played !== undefined) e.d = r4(Math.min(common, gapOf(e)));
    }
  }
  let moved = 0;
  for (const e of out) { delete e._played; const was = before.get(e); if (was && (Math.abs(was.b - e.b) > 1e-4 || (e.d !== undefined && Math.abs((was.d ?? 0) - e.d) > 1e-4))) moved++; }
  events.length = 0; events.push(...out);
  return { grid: g, offset: off, moved, merged, kept: mine.length, locked, swing, band, style };
}

export const gridName = g => ({ 1: 'quarter notes', 0.5: '8th notes', 0.25: '16th notes' }[g] || (Math.abs(g - 1 / 3) < 1e-6 ? '8th-note triplets' : Math.abs(g - 1 / 6) < 1e-6 ? '16th-note triplets' : 'the grid'));
