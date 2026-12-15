/* ================= Saved audio layers (IndexedDB: audio is too big for localStorage) ================= */
export const AudioStore = (() => {
  let dbp;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('collective-jam', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('audio');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const run = (mode, f) => db().then(d => new Promise((res, rej) => {
    const tx = d.transaction('audio', mode), q = f(tx.objectStore('audio'));
    tx.oncomplete = () => res(q && q.result); tx.onerror = () => rej(tx.error);
  }));
  return {
    put: (k, v) => run('readwrite', st => st.put(v, k)).catch(() => {}),
    get: k => run('readonly', st => st.get(k)).catch(() => null),
    del: k => run('readwrite', st => st.delete(k)).catch(() => {})
  };
})();
