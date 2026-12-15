import { api, ApiError } from './supabase.js';
import { Auth } from './auth.js';
import { LoopLibrary, toS16, fromS16 } from '../audio/loop-library.js';
import { liveSync } from './live-sync.js';

/* ================= Saved loops cloud sync: the device first, the cloud second =================
 * Loops are always saved on the device. Signed in, each change is then pushed to the `loops` table, with each
 * audio track as a file in the private `loop-audio` bucket at <user_id>/<loop_id>/<aid>. Other devices pull
 * what changed since they last looked. The newer updatedAt wins (the database enforces it too), and a delete
 * travels as a tombstone row (deleted_at). Audio is uploaded only for takes the cloud doesn't have yet.
 *
 * Per-loop state for the panel: 'synced' | 'waiting' | 'syncing' | 'failed', or null when signed out.
 * Schema: supabase/migrations/*_saved_loops_sync.sql
 */
export const LoopSync = (() => {
  const BUCKET = 'loop-audio';
  const handlers = [];
  let recs = new Map();        // loop id -> sync record (see loop-library.js)
  const busy = new Set();      // loop ids being pushed or pulled right now
  const failed = new Map();    // loop id -> error message, until it next succeeds
  let running = null, again = false, lastError = '', lastSynced = 0, timer, sent = 0;
  // your other devices hear about a change the moment it's in the cloud, and fetch it
  const live = liveSync({ onPoke: () => kick(100), onConnect: () => kick(100) });

  const fire = what => handlers.forEach(f => { try { f(what); } catch (e) { console.error(e); } });
  const iso = ms => new Date(ms).toISOString();
  const cursorKey = uid => 'collective-jam.sync-cursor.' + uid;
  const retryKey = uid => 'collective-jam.sync-retry.' + uid;
  const getLS = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const setLS = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  const path = (uid, id, aid) => [uid, id, aid].map(encodeURIComponent).join('/');
  const audioIds = loop => loop.tracks.filter(t => t && t.kind === 'audio' && typeof t.aid === 'string').map(t => t.aid);

  async function loadRecs() { recs = new Map((await LoopLibrary.syncAll()).map(r => [r.id, r])); }

  // What the panel shows for a loop.
  function status(loop) {
    const u = Auth.user(); if (!u) return null;
    const r = recs.get(loop.id);
    if (r && r.uid && r.uid !== u.id) return null; // synced with another account: stays on this device
    if (busy.has(loop.id)) return 'syncing';
    if (failed.has(loop.id)) return 'failed';
    return r && r.uid === u.id && r.syncedAt === loop.updatedAt ? 'synced' : 'waiting';
  }
  const errorOf = id => failed.get(id) || '';

  /* ---------- pull: apply what changed in the cloud since the last pull ---------- */
  async function pull(uid, token) {
    const since = getLS(cursorKey(uid), null);
    const retry = getLS(retryKey(uid), []);
    const cols = 'select=id,name,data,created_at,updated_at,deleted_at,synced_at';
    // Rows written in the same moment as the cursor may commit a little later, so look back a minute; applying a row twice is harmless.
    const q = since ? '&synced_at=gt.' + encodeURIComponent(iso(Date.parse(since) - 60000)) : '';
    const rows = await api('/rest/v1/loops?' + cols + q + '&order=synced_at.asc', { token });
    if (retry.length) {
      const again = await api('/rest/v1/loops?' + cols + '&id=in.(' + retry.join(',') + ')', { token });
      for (const r of again) if (!rows.some(x => x.id === r.id)) rows.push(r);
    }
    const local = new Map((await LoopLibrary.list()).map(l => [l.id, l]));
    const stillFailing = [];
    let newest = since, changed = 0;
    for (const row of rows) {
      if (!newest || Date.parse(row.synced_at) > Date.parse(newest)) newest = row.synced_at;
      try { if (await apply(uid, token, row, local.get(row.id))) changed++; }
      catch (e) {
        console.warn('Saved loops: couldn’t get “' + row.name + '” from the cloud', e);
        failed.set(row.id, e.message || 'Couldn’t download it.');
        stillFailing.push(row.id);
      }
    }
    if (newest) setLS(cursorKey(uid), newest);
    setLS(retryKey(uid), stillFailing);
    if (changed) { await loadRecs(); fire('loops'); }
  }

  // Bring one cloud row onto this device, if it's newer than what's here. Returns true if the library changed.
  async function apply(uid, token, row, mine) {
    const r = recs.get(row.id);
    if (r && r.uid && r.uid !== uid) return false;
    const at = Date.parse(row.updated_at);
    if (row.deleted_at) {
      if (mine && mine.updatedAt > at) return false;          // changed here after it was deleted there: this copy wins and gets pushed
      if (mine) { await LoopLibrary.del(row.id, uid, true); fire({ deleted: row.id }); return true; }
      if (r && r.deleted && r.updatedAt <= at) await LoopLibrary.syncForget(row.id, r.updatedAt);
      return false;
    }
    if (r && r.deleted && r.updatedAt >= at) return false;    // deleted here after that change: the tombstone gets pushed
    if (mine && mine.updatedAt > at) return false;            // newer here: gets pushed
    const data = row.data;
    if (!data || !Array.isArray(data.tracks)) throw new Error('That loop’s data in the cloud is damaged.');
    const aids = audioIds(data);
    if (mine && mine.updatedAt === at) {                      // the same version: just remember it's in sync
      if (!r || r.syncedAt !== at || r.uid !== uid) await LoopLibrary.syncMark({ id: row.id, uid, syncedAt: at, audio: aids });
      return !r || r.syncedAt !== at;
    }
    busy.add(row.id); fire('status');
    try {
      const audio = new Map();
      for (const aid of aids) {
        const have = mine ? await LoopLibrary.getAudio(row.id, aid) : null; // download only takes this device doesn't have
        if (have instanceof Float32Array) { audio.set(aid, have); continue; }
        const res = await api('/storage/v1/object/authenticated/' + BUCKET + '/' + path(uid, row.id, aid), { token, raw: true });
        audio.set(aid, fromS16(await res.arrayBuffer()));
      }
      const loop = { ...data, id: row.id, name: row.name || data.name || 'Loop',
        createdAt: Date.parse(row.created_at) || data.createdAt || at, updatedAt: at };
      await LoopLibrary.put(loop, audio, { id: row.id, uid, syncedAt: at, audio: aids });
      failed.delete(row.id);
      if (mine && mine.name !== loop.name) fire({ renamed: row.id, name: loop.name });
      return true;
    } finally { busy.delete(row.id); }
  }

  /* ---------- push: send this device's changes and deletes ---------- */
  async function push(uid, token) {
    let rejected = false;
    for (const loop of await LoopLibrary.list()) {
      const r = recs.get(loop.id);
      if (r && r.uid && r.uid !== uid) continue;
      if (r && r.uid === uid && r.syncedAt === loop.updatedAt) continue;
      busy.add(loop.id); fire('status');
      try {
        const inCloud = new Set(r && r.uid === uid && Array.isArray(r.audio) ? r.audio : []);
        const aids = audioIds(loop);
        for (const aid of aids) if (!inCloud.has(aid)) {
          const pcm = await LoopLibrary.getAudio(loop.id, aid);
          if (!(pcm instanceof Float32Array)) throw new Error('A take’s audio is missing on this device.');
          await api('/storage/v1/object/' + BUCKET + '/' + path(uid, loop.id, aid), { method: 'POST', token,
            headers: { 'Content-Type': 'application/octet-stream', 'x-upsert': 'true', 'Cache-Control': 'no-cache' }, body: new Blob([toS16(pcm)]) });
        }
        const { id, name, createdAt, updatedAt, ...rest } = loop;
        const rows = await api('/rest/v1/loops?on_conflict=id', { method: 'POST', token,
          headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
          json: { id, name, data: { ...rest, name }, created_at: iso(createdAt || updatedAt), updated_at: iso(updatedAt), deleted_at: null } });
        if (!rows || !rows.length) { rejected = true; continue; } // the cloud has a newer version: the next pull brings it
        const gone = [...inCloud].filter(a => !aids.includes(a));
        if (gone.length) await removeFiles(token, gone.map(a => uid + '/' + loop.id + '/' + a)).catch(() => {});
        await LoopLibrary.syncMark({ id, uid, syncedAt: updatedAt, audio: aids });
        failed.delete(loop.id); sent++;
      } catch (e) {
        failed.set(loop.id, e.message || 'Couldn’t upload it.');
        if (e instanceof ApiError && e.status === 0) throw e; // offline: stop here, try again later
      } finally { busy.delete(loop.id); }
    }
    for (const r of [...recs.values()]) if (r.deleted && r.uid === uid) {
      const rows = await api('/rest/v1/loops?on_conflict=id', { method: 'POST', token,
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        json: { id: r.id, name: '', data: null, updated_at: iso(r.updatedAt), deleted_at: iso(r.updatedAt) } });
      if (rows && rows.length) {
        sent++;
        const files = await api('/storage/v1/object/list/' + BUCKET, { method: 'POST', token, json: { prefix: uid + '/' + r.id + '/', limit: 1000, offset: 0 } }).catch(() => []);
        if (files && files.length) await removeFiles(token, files.map(f => uid + '/' + r.id + '/' + f.name)).catch(() => {});
      } else rejected = true; // changed on another device after this delete: that version comes back with the next pull
      await LoopLibrary.syncForget(r.id, r.updatedAt);
    }
    await loadRecs();
    return rejected;
  }
  const removeFiles = (token, prefixes) => api('/storage/v1/object/' + BUCKET, { method: 'DELETE', token, json: { prefixes } });

  /* ---------- one sync at a time; asking during one runs another right after ---------- */
  function run() {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        const u = Auth.user(); if (!u) break;
        try {
          const token = await Auth.token();
          if (!token) { lastError = Auth.user() ? 'You’re offline. Loops will sync when you’re back.' : ''; break; }
          await loadRecs();
          await pull(u.id, token);
          sent = 0;
          if (await push(u.id, token)) await pull(u.id, token);
          if (sent) live.poke(); // tell your other devices
          lastError = failed.size ? 'Some loops didn’t sync. They’ll try again.' : '';
          lastSynced = Date.now();
        } catch (e) {
          lastError = e instanceof ApiError && e.status === 0 ? 'You’re offline. Loops will sync when you’re back.'
            : e instanceof ApiError && (e.status === 404 || /relation|schema cache|does not exist/i.test(e.message)) ? 'Cloud sync isn’t set up in the database yet.'
            : (e.message || 'Sync didn’t work.');
          console.warn('Saved loops sync:', e);
        }
        fire('status');
      } while (again);
    })().finally(() => { running = null; fire('status'); });
    return running;
  }
  // After a change here: sync soon, once the burst of changes is over.
  function kick(ms = 300) { if (!Auth.user()) return; clearTimeout(timer); timer = setTimeout(run, ms); }

  Auth.onChange(u => { failed.clear(); lastError = ''; live.follow(u?.id || null); if (u) run(); fire('status'); });
  live.follow(Auth.user()?.id || null);
  addEventListener('online', () => { live.wake(); kick(500); });
  // back on screen (a phone waking, a tab you switch to): reconnect and catch up
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { live.wake(); kick(200); } });
  // and a slow check while on screen, in case a message was missed
  setInterval(() => { if (!document.hidden) kick(0); }, 60000);

  return {
    run, kick, status, errorOf, loadRecs,
    syncing: () => Boolean(running), live: () => live.connected(), lastError: () => lastError, lastSynced: () => lastSynced,
    onChange: f => handlers.push(f)
  };
})();
