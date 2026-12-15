/* ================= Saved loops library (IndexedDB, on this device) =================
 * Its own database, so the working loop's audio store (collective-jam / audio) is never touched by it.
 *   loops: one record per saved loop, keyed by id (see LOOP SHAPE below)
 *   audio: the PCM of each audio track, keyed "<loopId>:<aid>" (a Float32Array)
 *   sync:  cloud sync bookkeeping, keyed by loop id (see src/audio/loop-sync.js):
 *          { id, uid, syncedAt, audio: [aid…] }  the cloud copy matches the loop whose updatedAt is syncedAt
 *          { id, uid, deleted: true, updatedAt }  a tombstone: the loop was deleted here, tell the cloud
 *
 * LOOP SHAPE (v: 1). id and updatedAt are there so a later cloud sync can match and order records.
 *   { v, id, name, createdAt, updatedAt, bars, quant, bpm, audioBpm,
 *     tracks: [ { kind: 'beat',  name, muted, solo, vol, events: [{ b, r, k, n, d? }] }
 *             | { kind: 'audio', aid, name, muted, solo, vol, sr, len } ] }
 */
export const LOOP_VERSION = 1;

export const newId = () => (crypto.randomUUID ? crypto.randomUUID()
  : ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)));

export const LoopLibrary = (() => {
  let dbp;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('collective-jam-loops', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('loops')) d.createObjectStore('loops', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio');
      if (!d.objectStoreNames.contains('sync')) d.createObjectStore('sync', { keyPath: 'id' });
    };
    r.onblocked = () => console.warn('Saved loops: close other tabs of this app to finish updating.');
    r.onsuccess = () => { const d = r.result; d.onversionchange = () => { d.close(); dbp = null; }; res(d); };
    r.onerror = () => { dbp = null; rej(r.error); };
  }));
  // One transaction over all stores; resolves with f's return value once everything is written.
  const tx = (mode, f) => db().then(d => new Promise((res, rej) => {
    const t = d.transaction(['loops', 'audio', 'sync'], mode);
    let out;
    t.oncomplete = () => res(out && 'result' in out ? out.result : out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Saving was cancelled. The device may be out of space.'));
    out = f(t.objectStore('loops'), t.objectStore('audio'), t.objectStore('sync'));
  }));
  const audioRange = id => IDBKeyRange.bound(id + ':', id + ':￿');
  let asked = false;
  // Ask the browser not to clear saved loops when space runs low (Safari clears unused site data otherwise).
  const keep = () => { if (!asked && navigator.storage?.persist) { asked = true; navigator.storage.persist().catch(() => {}); } };

  async function list() {
    const all = await tx('readonly', st => st.getAll());
    return (all || []).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  const get = id => tx('readonly', st => st.get(id));
  const getAudio = (id, aid) => tx('readonly', (_, au) => au.get(id + ':' + aid));
  // Write the loop and exactly the audio it names, replacing any audio it had before.
  // sync (optional): the sync record to store with it, in the same transaction (used when the loop came from the cloud).
  function put(loop, audio, sync) {
    keep();
    return tx('readwrite', (st, au, sy) => {
      au.delete(audioRange(loop.id));
      for (const t of loop.tracks) if (t.kind === 'audio') au.put(audio.get(t.aid), loop.id + ':' + t.aid);
      st.put(loop);
      if (sync) sy.put(sync);
    });
  }
  async function rename(id, name) {
    const l = await get(id); if (!l) return null;
    l.name = name; l.updatedAt = Date.now();
    await tx('readwrite', st => { st.put(l); });
    return l;
  }
  async function audioOf(loop) {
    const m = new Map();
    for (const t of loop.tracks) if (t.kind === 'audio') {
      const pcm = await getAudio(loop.id, t.aid);
      if (!(pcm instanceof Float32Array)) throw new Error('The audio for “' + t.name + '” is missing from this device.');
      m.set(t.aid, pcm);
    }
    return m;
  }
  async function duplicate(id, name) {
    const src = await get(id); if (!src) return null;
    const audio = await audioOf(src), now = Date.now();
    const copy = { ...structuredClone(src), id: newId(), name, createdAt: now, updatedAt: now };
    await put(copy, audio);
    return copy;
  }
  // Delete a loop and its audio. uid: the signed-in account, if any. A loop that was synced (or is deleted while
  // signed in) leaves a tombstone, so the delete reaches the account's other devices. quiet: the cloud already knows.
  const del = (id, uid = null, quiet = false) => tx('readwrite', (st, au, sy) => {
    st.delete(id); au.delete(audioRange(id));
    if (quiet) { sy.delete(id); return; }
    const r = sy.get(id);
    r.onsuccess = () => {
      const owner = r.result?.uid || uid;
      if (owner) sy.put({ id, uid: owner, deleted: true, updatedAt: Date.now() }); else sy.delete(id);
    };
  });

  /* ---- sync bookkeeping ---- */
  const syncAll = () => tx('readonly', (_, __, sy) => sy.getAll()).then(a => a || []);
  // Record that the cloud has this loop as it was at syncedAt. Skipped if the loop was deleted meanwhile (its tombstone stays).
  const syncMark = rec => tx('readwrite', (st, _, sy) => {
    const r = st.get(rec.id);
    r.onsuccess = () => { if (r.result) sy.put(rec); };
  });
  // Drop a tombstone once the cloud has it, unless the loop was deleted again since.
  const syncForget = (id, updatedAt) => tx('readwrite', (_, __, sy) => {
    const r = sy.get(id);
    r.onsuccess = () => { if (r.result && (updatedAt == null || r.result.updatedAt === updatedAt)) sy.delete(id); };
  });
  return { list, get, getAudio, audioOf, put, rename, duplicate, del, syncAll, syncMark, syncForget };
})();

/* ================= .jamloop files: one loop with its audio, for Export and Import =================
 * "CJLOOP" 0x00 0x01 | u32 LE header length | header JSON (UTF-8) | padding to 4 bytes | audio
 * Audio is 16-bit little-endian PCM, one block per audio track in track order; header.tracks[i].len gives each length.
 */
const MAGIC = [0x43, 0x4a, 0x4c, 0x4f, 0x4f, 0x50, 0x00, 0x01];

export function encodeLoopFile(loop, audio) {
  const header = new TextEncoder().encode(JSON.stringify({ ...loop, fmt: 's16' }));
  const pad = (4 - ((12 + header.length) % 4)) % 4;
  const head = new Uint8Array(12 + header.length + pad);
  head.set(MAGIC, 0);
  new DataView(head.buffer).setUint32(8, header.length, true);
  head.set(header, 12);
  const parts = [head];
  for (const t of loop.tracks) if (t.kind === 'audio') {
    const pcm = audio.get(t.aid), i16 = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) i16[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
    parts.push(i16); // the web is little-endian on every device we run on
  }
  return new Blob(parts, { type: 'application/octet-stream' });
}

const BAD = 'That file isn’t a saved loop from this app.';
export function decodeLoopFile(buf) {
  const u8 = new Uint8Array(buf);
  if (u8.length < 12 || MAGIC.some((b, i) => u8[i] !== b)) throw new Error(BAD);
  const n = new DataView(buf).getUint32(8, true);
  if (12 + n > u8.length) throw new Error(BAD);
  let loop;
  try { loop = JSON.parse(new TextDecoder().decode(u8.subarray(12, 12 + n))); } catch { throw new Error(BAD); }
  if (!loop || !Array.isArray(loop.tracks)) throw new Error(BAD);
  let o = 12 + n; o += (4 - (o % 4)) % 4;
  const audio = new Map();
  for (const t of loop.tracks) if (t && t.kind === 'audio') {
    const len = Number.isInteger(t.len) && t.len > 0 ? t.len : -1;
    if (len < 0 || o + len * 2 > u8.length) throw new Error('That loop file is incomplete. Export it again.');
    const i16 = new Int16Array(buf.slice(o, o + len * 2)), pcm = new Float32Array(len);
    for (let i = 0; i < len; i++) pcm[i] = i16[i] / 32768;
    audio.set(t.aid, pcm); o += len * 2;
  }
  delete loop.fmt;
  return { loop, audio };
}

/* 16-bit PCM, the same samples a .jamloop file holds: half the size of Float32 for upload. */
export function toS16(pcm) {
  const i16 = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) i16[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
  return i16;
}
export function fromS16(buf) {
  const i16 = new Int16Array(buf, 0, buf.byteLength >> 1), pcm = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) pcm[i] = i16[i] / 32768;
  return pcm;
}
