import { Engine } from './engine.js';
import { newId } from './loop-library.js';

/* ================= Instrument packs: downloaded once, kept on this device, played offline =================
 * The catalog lives at /packs/index.json; each pack at /packs/<id>/pack.json with its recorded notes beside it.
 * Installed packs and your own imported sounds are kept in IndexedDB (collective-jam-packs):
 *   packs: { id, name, category, kind: 'pack'|'user', credit?, release, gain, samples: [{ note, file }], size, installedAt }
 *   files: the raw audio file of each sample, keyed "<id>/<file>" (an ArrayBuffer)
 * In the engine a pack plays as the synth preset 'pack:<id>'. Decoded notes are mono and at most MAX_SEC long,
 * which keeps a full piano to about 25 MB of memory on a phone.
 */
export const Packs = (() => {
  const MAX_SEC = 6;
  const handlers = [];
  let dbp, catalogP;
  const loading = new Map();
  const getting = new Set(), gotHandlers = [], missing = new Set(); // sounds being downloaded because a partner, loop or song used them
  const fire = () => handlers.forEach(f => { try { f(); } catch (e) { console.error(e); } });

  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('collective-jam-packs', 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('packs', { keyPath: 'id' }); d.createObjectStore('files'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error); };
  }));
  const tx = (mode, f) => db().then(d => new Promise((res, rej) => {
    const t = d.transaction(['packs', 'files'], mode); let out;
    t.oncomplete = () => res(out && 'result' in out ? out.result : out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('This device is out of space for sounds.'));
    out = f(t.objectStore('packs'), t.objectStore('files'));
  }));
  const range = id => IDBKeyRange.bound(id + '/', id + '/￿');

  const installed = () => tx('readonly', st => st.getAll()).then(a => (a || []).sort((x, y) => x.installedAt - y.installedAt));
  function catalog() {
    return catalogP || (catalogP = fetch('/packs/index.json').then(r => { if (!r.ok) throw new Error(); return r.json(); })
      .then(j => j.packs || []).catch(() => { catalogP = null; return []; }));
  }

  // Download every note of a pack, then store it all at once (half a pack is never kept).
  async function install(id, onProgress = () => {}) {
    const base = '/packs/' + encodeURIComponent(id) + '/';
    const res = await fetch(base + 'pack.json');
    if (!res.ok) throw new Error('That sound isn’t available right now.');
    const pack = await res.json();
    const files = [];
    let done = 0, size = 0;
    for (const s of pack.samples) {
      const r = await fetch(base + encodeURIComponent(s.file));
      if (!r.ok) throw new Error('Downloading stopped. Check your connection and try again.');
      const buf = await r.arrayBuffer();
      files.push([s.file, buf]); size += buf.byteLength;
      onProgress(++done / pack.samples.length);
    }
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    const meta = { id, name: pack.name, category: pack.category || 'Instruments', kind: 'pack', credit: pack.credit || '',
      release: pack.release, gain: pack.gain, samples: pack.samples, size, installedAt: Date.now() };
    await tx('readwrite', (st, fs) => { for (const [f, b] of files) fs.put(b, id + '/' + f); st.put(meta); });
    fire();
    return meta;
  }

  async function remove(id) {
    await tx('readwrite', (st, fs) => { st.delete(id); fs.delete(range(id)); });
    Engine.setPack(id, null);
    fire();
  }

  // Your own sound: any audio file becomes an instrument, its recording played at C4 and pitched across the keys.
  async function importFile(file) {
    if (file.size > 30 * 1024 * 1024) throw new Error('That file is too big. Use a sound under 30 MB.');
    const buf = await file.arrayBuffer();
    await decode(buf.slice(0)); // check it's audio before keeping it
    const id = 'user-' + newId();
    const name = (file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'My sound').slice(0, 40);
    const meta = { id, name, category: 'Yours', kind: 'user', release: 0.25, gain: 0.85, samples: [{ note: 60, file: 'sound' }], size: buf.byteLength, installedAt: Date.now() };
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    await tx('readwrite', (st, fs) => { fs.put(buf, id + '/sound'); st.put(meta); });
    fire();
    return meta;
  }

  async function rename(id, name) {
    const meta = await tx('readonly', st => st.get(id)); if (!meta) return;
    meta.name = name; await tx('readwrite', st => { st.put(meta); }); fire();
  }

  function decode(buf) {
    if (!Engine.prepare()) return Promise.reject(new Error('Sound isn’t available in this browser.'));
    const ctx = Engine.ctx();
    return new Promise((res, rej) => {
      const p = ctx.decodeAudioData(buf, res, () => rej(new Error('That file isn’t a sound this device can play.')));
      if (p && p.catch) p.catch(() => {});
    });
  }
  // Mono, at most MAX_SEC, with a short fade so a long note never cuts off with a click.
  function slim(ab) {
    const ctx = Engine.ctx(), n = Math.min(ab.length, Math.round(MAX_SEC * ab.sampleRate));
    const out = ctx.createBuffer(1, n, ab.sampleRate), o = out.getChannelData(0);
    for (let c = 0; c < ab.numberOfChannels; c++) { const d = ab.getChannelData(c); for (let i = 0; i < n; i++) o[i] += d[i] / ab.numberOfChannels; }
    if (n < ab.length) { const f = Math.min(n, Math.round(0.25 * ab.sampleRate)); for (let i = 0; i < f; i++) o[n - f + i] *= 1 - i / f; }
    return out;
  }

  // Decode a pack into the engine, once. Resolves false if it isn't on this device.
  function load(id) {
    if (Engine.hasPack(id)) return Promise.resolve(true);
    if (loading.has(id)) return loading.get(id);
    const p = (async () => {
      let meta = await tx('readonly', st => st.get(id));
      if (!meta) {
        // Not on this device. If it's one of the app's own sounds, get it now (someone is playing it): it's kept from then on.
        // Your own imported sounds only exist on the device that made them.
        const known = (await catalog()).find(p => p.id === id);
        if (!known) { // someone's own sound: only their device has it, so ask for it (see the room)
          if (/^user-/.test(id) && !missing.has(id)) { missing.add(id); gotHandlers.forEach(f => f(id, null, 'missing')); }
          return false;
        }
        getting.add(id); gotHandlers.forEach(f => f(id, known.name, 'start'));
        try { meta = await install(id); } finally { getting.delete(id); }
        gotHandlers.forEach(f => f(id, known.name, 'done'));
      }
      const zones = [];
      for (const s of meta.samples) {
        const raw = await tx('readonly', (_, fs) => fs.get(id + '/' + s.file));
        if (!raw) continue;
        zones.push({ note: s.note, buffer: slim(await decode(raw.slice(0))) });
      }
      if (!zones.length) return false;
      // Bring the pack up to a proper level: one factor for the whole pack, so its notes keep their natural balance.
      let peak = 0;
      for (const z of zones) { const d = z.buffer.getChannelData(0); for (let i = 0; i < d.length; i++) { const x = Math.abs(d[i]); if (x > peak) peak = x; } }
      const lift = peak > 0.001 ? Math.min(8, 0.95 / peak) : 1;
      if (lift > 1.05 || lift < 0.95) for (const z of zones) { const d = z.buffer.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] *= lift; }
      Engine.setPack(id, { zones, release: meta.release, gain: meta.gain });
      fire();
      return true;
    })().catch(e => { console.warn('Couldn’t load the sound', id, e); return false; }).finally(() => loading.delete(id));
    loading.set(id, p);
    return p;
  }
  // A loop or a partner asked for a pack that isn't loaded: load it if it's here.
  Engine.onMissingPack(id => { if (!loading.has(id) && !missing.has(id)) load(id); });

  // Your own sound, to send to a partner: its settings and the original file
  async function exportUser(id) {
    const meta = await tx('readonly', st => st.get(id));
    if (!meta || meta.kind !== 'user') return null;
    const buf = await tx('readonly', (_, fs) => fs.get(id + '/' + meta.samples[0].file));
    return buf ? { meta: { name: meta.name, release: meta.release, gain: meta.gain, note: meta.samples[0].note }, buf } : null;
  }
  // A partner's own sound arrived: keep it here under the same id, so their loops and hits play it
  async function importShared(id, m, buf) {
    if (!/^user-[A-Za-z0-9-]{1,60}$/.test(id) || buf.byteLength > 40 * 1024 * 1024) return false;
    await decode(buf.slice(0)); // it must be a sound
    const meta = { id, name: String(m?.name || 'Partner’s sound').slice(0, 40), category: 'From your partner', kind: 'user',
      release: Number.isFinite(m?.release) ? m.release : 0.25, gain: Number.isFinite(m?.gain) ? m.gain : 0.85,
      samples: [{ note: Number.isFinite(m?.note) ? m.note : 60, file: 'sound' }], size: buf.byteLength, installedAt: Date.now() };
    await tx('readwrite', (st, fs) => { fs.put(buf, id + '/sound'); st.put(meta); });
    missing.delete(id); fire();
    return load(id);
  }

  return { exportUser, importShared, wanted: id => missing.has(id), catalog, getting: id => getting.has(id), onDownload: f => gotHandlers.push(f), installed, install, remove, importFile, rename, load, loaded: id => Engine.hasPack(id), onChange: f => handlers.push(f) };
})();
