import { $ } from '../lib/dom.js';
import { askYes } from '../lib/ask.js';
import { LoopLibrary, LOOP_VERSION, newId, encodeLoopFile, decodeLoopFile } from '../audio/loop-library.js';
import { LoopSync } from '../net/loop-sync.js';
import { Auth } from '../net/auth.js';
import { app } from './app.js';

export function initLibrary() {
  /* ---- Saved loops: save the working loop under a name, and load, rename, duplicate, export or delete saved ones ---- */
  app.library = (() => {
    const panel = $('lv-library'), nameIn = $('lib-name'), list = $('lib-list'), status = $('lib-status');
    const looper = () => app.looper;
    let loops = [], editing = null, working = false, shownFor, reloadAfterEdit = false;

    function say(msg, err = false) { status.textContent = msg || ''; status.dataset.err = err ? '1' : '0'; }
    const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
    const when = t => {
      const d = new Date(t), today = new Date();
      return d.toDateString() === today.toDateString()
        ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
    };
    const cleanName = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    function uniqueName(base) {
      const taken = new Set(loops.map(l => l.name.toLowerCase()));
      if (!taken.has(base.toLowerCase())) return base;
      for (let i = 2; ; i++) if (!taken.has((base + ' ' + i).toLowerCase())) return base + ' ' + i;
    }
    // Ask before throwing away a loop that has changes nobody saved.
    async function okToReplace(what) {
      const lp = looper();
      if (!lp.dirty()) return true;
      const s = lp.saved();
      return askYes((s ? 'Your changes to “' + s.name + '” aren’t saved.' : 'The loop you’re working on isn’t saved.') + ' ' + what + ' anyway?', { yes: what });
    }

    /* The header line and the name field follow the working loop. Cheap: called on every looper change. */
    // In a room: the name the shared loop has (typed or saved on either device), until you start a new loop
    let roomName = null;
    function setRoomName(n) {
      n = n ? cleanName(n) : null;
      if (n === roomName) return;
      roomName = n;
      const sn = $('studio-name');
      if (n && document.activeElement !== sn) { sn.value = n; sn.dataset.for = 'room'; }
      refresh();
    }
    // the name to share: what's typed, else the saved name, else the room's
    const projectName = () => cleanName($('studio-name').value) || looper()?.saved()?.name || roomName || '';
    function refresh() {
      const lp = looper(); if (!lp) return;
      const s = lp.saved(), dirty = lp.dirty(), has = lp.layers().length > 0;
      const shownName = roomName && app.partner?.shared?.() ? roomName : null;
      const cur = $('lib-current');
      cur.textContent = s ? s.name + (dirty ? ' · edited' : '') : has ? 'Not saved' : loops.length ? plural(loops.length, 'loop') : '';
      cur.dataset.dirty = dirty ? '1' : '0';
      $('proj-name').textContent = shownName || (s ? s.name : has ? 'Untitled loop' : 'New loop');
      $('proj-name').dataset.dirty = dirty ? '1' : '0';
      const key = s ? s.id + '\n' + s.name : '';
      if (key !== shownFor) { shownFor = key; nameIn.value = s ? s.name : ''; } // only when a different loop (or name) is on screen
      $('lib-save').textContent = s ? (dirty ? 'Save' : 'Saved') : 'Save';
      $('lib-save').disabled = working || !has || (s && !dirty && cleanName(nameIn.value) === s.name);
      $('lib-save-new').hidden = !s;
      $('lib-save-new').disabled = working || !has;
      $('lib-new').disabled = working || (!has && !s);
      list.querySelectorAll('li').forEach(li => li.setAttribute('aria-current', String(Boolean(s) && li.dataset.id === s.id)));
      // Studio's own name field and Save button
      const sn = $('studio-name'), sb = $('studio-save');
      if (document.activeElement !== sn && sn.dataset.for !== key && sn.dataset.for !== 'room') { sn.dataset.for = key; sn.value = s ? s.name : ''; }
      const renamed = s && cleanName(sn.value) && cleanName(sn.value) !== s.name;
      const state = working ? 'saving' : !has ? 'empty' : s && !dirty && !renamed && !(shownName && shownName !== s.name) ? 'saved' : 'unsaved';
      sb.dataset.state = state;
      sb.textContent = state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved ✓' : 'Save';
      sb.disabled = state === 'empty' || state === 'saving';
      sb.title = state === 'saved' ? 'Everything is saved' : 'Save this loop (⌘S)';
    }
    // Save from Studio: the name typed there (or the loop's own name, or "Loop N" the first time)
    function quickSave() {
      const lp = looper(); if (!lp.layers().length) { say('Nothing to save yet: record or add a track first.', true); return; }
      const typed = cleanName($('studio-name').value);
      nameIn.value = typed || (lp.saved()?.name ?? '');
      return save(false);
    }
    // ＋ New loop in Make: a fresh, empty loop in one tap. Unsaved changes get one clear question: save, don't, or cancel.
    const nlDlg = $('newloop-dialog');
    function freshLoop(saved) {
      looper().newLoop(); roomName = null;
      $('studio-name').dataset.for = ''; $('studio-name').value = '';
      refresh(); app.View.show('looper');
      app.library.say(saved ? 'Saved “' + saved + '”. New loop: tap ● Record (or Enter) and play.' : 'New loop: tap ● Record (or Enter) and play.');
      const n = $('room-notice'); if (n) n.textContent = saved ? 'Saved “' + saved + '”. Fresh loop ready.' : 'Fresh loop ready.';
    }
    $('studio-new').addEventListener('click', () => {
      const lp = looper();
      if (lp.busy()) { say('Finish recording first.', true); return; }
      if (lp.state() !== 'stopped') lp.togglePlay();
      if (!lp.layers().length || !lp.dirty()) { freshLoop(null); return; } // nothing to lose
      const s = lp.saved();
      $('newloop-text').textContent = s ? 'Your changes to “' + s.name + '” aren’t saved yet.' : 'This loop isn’t saved yet.';
      $('newloop-save').textContent = s ? 'Save “' + s.name + '”, then start new' : 'Save it, then start new';
      nlDlg.showModal();
    });
    $('newloop-save').addEventListener('click', async () => {
      nlDlg.close();
      await quickSave();
      const s = looper().saved(); if (!s || looper().dirty()) return; // the save didn't happen (it says why)
      freshLoop(s.name);
    });
    $('newloop-discard').addEventListener('click', () => { nlDlg.close(); freshLoop(null); });
    $('newloop-cancel').addEventListener('click', () => nlDlg.close());
    nlDlg.querySelector('.close').addEventListener('click', () => nlDlg.close());

    // Make's "Add to song": a copy of the loop as it is now goes in as the song's next part. Nothing has to be saved first.
    $('add-to-song').addEventListener('click', async () => {
      const lp = looper();
      if (!lp.layers().length) { say('Record something first, then add it to your song.', true); return; }
      if (lp.busy()) return;
      try {
        const snap = await lp.snapshot();
        if (await app.song.addCopy(snap, cleanName($('studio-name')?.value) || lp.saved()?.name || 'This loop')) app.View.show('song');
      } catch (e) { say(e.message || 'Adding it to the song didn’t work.', true); }
    });
    $('studio-save').addEventListener('click', quickSave);
    $('studio-name').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('studio-name').blur(); quickSave(); } if (e.key === 'Escape') { $('studio-name').dataset.for = ''; $('studio-name').blur(); refresh(); } });
    $('studio-name').addEventListener('input', () => {
      if (app.partner?.shared?.()) { const n = cleanName($('studio-name').value); if (n) roomName = n; } // both devices show the same name
      refresh(); app.partner?.loopChanged?.();
    }); // in a room: your partner sees the name as you type it
    // ⌘S / Ctrl+S saves whatever you're working on: the song on the Song tab, otherwise the loop
    document.addEventListener('keydown', e => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      if (app.View?.is('song')) { if (!$('song-save').disabled) $('song-save').click(); return; }
      quickSave();
    }, true);

    function render() {
      const s = looper().saved();
      if (!loops.length) {
        const p = document.createElement('li'); p.className = 'lib-empty';
        p.textContent = 'No saved loops yet. Record something, give it a name and tap Save.';
        list.replaceChildren(p); refresh(); return;
      }
      list.replaceChildren(...loops.map(l => {
        const li = document.createElement('li'); li.dataset.id = l.id;
        li.setAttribute('aria-current', String(Boolean(s) && s.id === l.id));
        const title = document.createElement('div'); title.className = 'lib-title';
        if (editing === l.id) {
          const inp = document.createElement('input');
          inp.type = 'text'; inp.maxLength = 60; inp.value = l.name; inp.setAttribute('aria-label', 'New name for ' + l.name);
          inp.enterKeyHint = 'done';
          let done = false;
          const finish = ok => {
            if (done) return; done = true; editing = null;
            if (ok) rename(l, inp.value); else if (reloadAfterEdit) { reloadAfterEdit = false; reload(); } else render();
          };
          inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') finish(false); });
          inp.addEventListener('blur', () => finish(true));
          title.append(inp);
          requestAnimationFrame(() => { inp.focus(); inp.select(); });
        } else {
          const b = document.createElement('b'); b.textContent = l.name; b.title = l.name;
          const sy = document.createElement('span'); sy.className = 'lib-sync';
          title.append(b, sy);
        }
        const song = l.kind === 'song';
        if (song) li.classList.add('lib-song');
        const audio = l.tracks.filter(t => t.kind === 'audio').length;
        const meta = document.createElement('small');
        if (song && Array.isArray(l.arr)) {
          const blocks = l.arr.reduce((n, t) => n + (t.regions || []).length, 0);
          meta.textContent = 'Song · ' + plural(l.arr.length, 'track') + ' · ' + plural(blocks, 'block') + ' · ' + Math.round(l.bpm || 0) + ' BPM · ' + when(l.updatedAt);
        } else if (song) {
          const secs = Array.isArray(l.sections) ? l.sections : [], uses = [...new Set(secs.map(s => loops.find(x => x.id === s.loopId)?.name).filter(Boolean))];
          const rt = (l.tracks || []).length;
          meta.textContent = 'Song · ' + plural(secs.length, 'section') + (rt ? ' · ' + plural(rt, 'recorded track') : '') + (uses.length ? ' · uses ' + uses.slice(0, 3).join(', ') + (uses.length > 3 ? '…' : '') : '') + ' · ' + when(l.updatedAt);
        } else meta.textContent = plural(l.tracks.length, 'track') + (audio ? ' (' + audio + ' audio)' : '') + ' · ' + plural(l.bars, 'bar')
          + ' · ' + Math.round(l.audioBpm || l.bpm) + ' BPM · ' + when(l.updatedAt);
        const btns = document.createElement('div'); btns.className = 'lib-btns';
        const btn = (label, cls, aria, fn) => {
          const b = document.createElement('button'); b.type = 'button'; b.className = 'action ' + cls; b.textContent = label;
          b.setAttribute('aria-label', aria + ' ' + l.name); b.disabled = working;
          b.addEventListener('click', fn); btns.append(b);
        };
        if (song) btn('Open', 'lib-load', 'Open', () => app.song?.open(l.id));
        else btn('Load', 'lib-load', 'Load', () => load(l));
        btn('Rename', 'lib-rename', 'Rename', () => { editing = l.id; render(); });
        btn('Duplicate', 'lib-dup', 'Duplicate', () => duplicate(l));
        if (!song) btn('Export', 'lib-export', 'Export', () => exportLoop(l));
        btn('Delete', 'lib-del', 'Delete', () => remove(l));
        li.append(title, meta, btns);
        return li;
      }));
      badges();
      refresh();
    }
    // Each loop's cloud sync state, updated in place (so a rename in progress keeps its text field).
    const SYNC_TEXT = { synced: 'Synced', waiting: 'Waiting to sync', syncing: 'Syncing…', failed: 'Sync failed' };
    function badges() {
      list.querySelectorAll('li[data-id] .lib-sync').forEach(el => {
        const l = loops.find(x => x.id === el.closest('li').dataset.id);
        const st = l ? LoopSync.status(l) : null;
        el.hidden = !st; el.dataset.state = st || '';
        el.textContent = st ? SYNC_TEXT[st] : '';
        el.title = st === 'failed' ? LoopSync.errorOf(l.id) || 'It will try again.' : '';
      });
    }

    async function reload() {
      if (editing) { reloadAfterEdit = true; return; }
      try { loops = await LoopLibrary.list(); await LoopSync.loadRecs(); }
      catch (e) { loops = []; say('Saved loops aren’t available in this browser' + (e && e.name === 'InvalidStateError' ? ' in private browsing.' : '.'), true); }
      render();
    }
    // Run one library action at a time, with its buttons disabled, and report failures in the panel.
    async function act(f) {
      if (working) return;
      working = true; render();
      try { await f(); }
      catch (e) {
        const full = e && (e.name === 'QuotaExceededError' || /quota|space/i.test(e.message || ''));
        say(full ? 'This device is out of space for saved loops. Delete or export some loops, then try again.' : (e && e.message) || 'Something went wrong.', true);
      }
      finally { working = false; await reload(); LoopSync.kick(); }
    }

    function save(asNew) {
      const lp = looper();
      if (!lp.layers().length) return;
      if (lp.busy()) { say('Finish recording first, then save.', true); return; }
      const typed = cleanName(nameIn.value);
      return act(async () => {
        // a different name typed for a saved loop: saved as a new loop, and the original is kept (rename it in the Library)
        const renamed = !asNew && lp.saved() && typed && typed !== lp.saved().name;
        const s = asNew || renamed ? null : lp.saved();
        const { loop, audio } = await lp.snapshot();
        const now = Date.now();
        const prev = s ? loops.find(x => x.id === s.id) : null;
        const from = lp.saved();
        // Overwriting keeps the name you typed (or the old one). A new loop gets a name no other loop has.
        const name = prev ? typed || prev.name
          : uniqueName(asNew && from && (!typed || typed === from.name) ? from.name + ' copy' : typed || 'Loop ' + (loops.length + 1));
        const rec = { v: LOOP_VERSION, id: prev ? prev.id : newId(), name, createdAt: prev ? prev.createdAt : now, updatedAt: now, ...loop };
        if (prev) await keepTakeIds(rec, audio);
        await LoopLibrary.put(rec, audio);
        lp.markSaved(rec);
        nameIn.value = rec.name;
        if (roomName !== null || app.partner?.shared?.()) { roomName = rec.name; $('studio-name').dataset.for = ''; app.partner?.saved?.('loop', rec.name); } // tell your partner
        say(prev ? 'Saved “' + rec.name + '”.' : renamed ? 'Saved as a new loop, “' + rec.name + '”. “' + from.name + '” is kept as it was.' : 'Saved “' + rec.name + '” to this device.');
      });
    }
    // Loading a loop gives its takes new ids in the looper. When a take is the same audio as before, save it under
    // its old id again, so cloud sync knows it's already uploaded.
    async function keepTakeIds(rec, audio) {
      const old = await LoopLibrary.get(rec.id); if (!old) return;
      const same = (a, b) => {
        if (a.length !== b.length) return false;
        const x = new Uint32Array(a.buffer, a.byteOffset, a.length), y = new Uint32Array(b.buffer, b.byteOffset, b.length);
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
        return true;
      };
      const free = old.tracks.filter(t => t.kind === 'audio');
      for (const t of rec.tracks) if (t.kind === 'audio') {
        const pcm = audio.get(t.aid);
        for (const o of free) {
          if (o.len !== pcm.length || rec.tracks.some(x => x !== t && x.aid === o.aid)) continue;
          const was = await LoopLibrary.getAudio(rec.id, o.aid);
          if (was instanceof Float32Array && same(was, pcm)) {
            audio.delete(t.aid); audio.set(o.aid, pcm); t.aid = o.aid;
            free.splice(free.indexOf(o), 1); break;
          }
        }
      }
    }
    async function load(l) {
      const lp = looper();
      if (lp.busy()) { say('Finish recording first.', true); return; }
      if (!(await okToReplace('Load “' + l.name + '”'))) return;
      act(async () => {
        const rec = await LoopLibrary.get(l.id);
        if (!rec) throw new Error('That loop is gone. It may have been deleted in another tab.');
        const audio = await LoopLibrary.audioOf(rec);
        lp.restore(rec, audio, rec);
        say('Loaded “' + rec.name + '”. Tap Play.' + (app.partner?.paired() ? ' Your partner has it too.' : ''));
        app.View.show('looper'); // open it in Make
      });
    }
    async function newLoop() {
      const lp = looper();
      if (lp.busy()) { say('Finish recording first.', true); return; }
      if (!(await okToReplace('Start a new loop'))) return;
      lp.newLoop();
      say('New loop. Your saved loops are still here.');
    }
    function rename(l, value) {
      const name = cleanName(value);
      if (!name || name === l.name) { if (reloadAfterEdit) { reloadAfterEdit = false; reload(); } else render(); return; }
      reloadAfterEdit = false;
      act(async () => {
        const rec = await LoopLibrary.rename(l.id, name);
        if (rec) { looper().libraryChanged(l.id, rec.name); app.song?.renamed(l.id, rec.name); say('Renamed to “' + rec.name + '”.'); }
      });
    }
    function duplicate(l) {
      act(async () => {
        const copy = await LoopLibrary.duplicate(l.id, uniqueName(l.name + ' copy'));
        if (copy) say('Made “' + copy.name + '”.');
      });
    }
    async function remove(l) {
      const u = Auth.user(), synced = LoopSync.status(l) != null;
      if (!(await askYes('Delete “' + l.name + '” from this device' + (u && synced ? ' and your other signed-in devices' : '') + '? This can’t be undone.', { yes: 'Delete', danger: true }))) return;
      act(async () => {
        await LoopLibrary.del(l.id, synced ? u.id : null);
        looper().libraryChanged(l.id, null); // the loop on screen stays, as an unsaved loop
        say('Deleted “' + l.name + '”.');
      });
    }

    /* ---- Export and Import: one .jamloop file per loop, audio included ---- */
    const fileName = n => (n.replace(/[\\/:*?"<>|]+/g, '').trim() || 'loop') + '.jamloop';
    function exportLoop(l) {
      act(async () => {
        const rec = await LoopLibrary.get(l.id);
        if (!rec) throw new Error('That loop is gone.');
        const blob = encodeLoopFile(rec, await LoopLibrary.audioOf(rec));
        const file = new File([blob], fileName(rec.name), { type: 'application/octet-stream' });
        // Phones: the share sheet (Save to Files, AirDrop, Messages). Computers: a download.
        if (matchMedia('(pointer:coarse)').matches && navigator.canShare?.({ files: [file] })) {
          try { await navigator.share({ files: [file], title: rec.name }); say('Exported “' + rec.name + '”.'); return; }
          catch (e) { if (e && e.name === 'AbortError') return; } // cancelled; otherwise fall through to a download
        }
        const url = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = url; a.download = file.name; document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        say('Exported “' + file.name + '”.');
      });
    }
    $('lib-import').addEventListener('click', () => { $('lib-file').value = ''; $('lib-file').click(); });
    $('lib-file').addEventListener('change', e => {
      const f = e.target.files && e.target.files[0]; if (!f) return;
      act(async () => {
        if (f.size > 400 * 1024 * 1024) throw new Error('That file is too big to be a saved loop.');
        const { loop, audio } = decodeLoopFile(await f.arrayBuffer());
        const now = Date.now();
        // A new id every time, so importing the same file twice gives two loops instead of overwriting one.
        const rec = { ...loop, v: LOOP_VERSION, id: newId(), name: uniqueName(cleanName(loop.name) || cleanName(f.name.replace(/\.jamloop$/i, '')) || 'Imported loop'),
          createdAt: Number.isFinite(loop.createdAt) ? loop.createdAt : now, updatedAt: now,
          tracks: loop.tracks.filter(t => t && (t.kind === 'beat' ? Array.isArray(t.events) : t.kind === 'audio' && audio.has(t.aid))) };
        if (!rec.tracks.length) throw new Error('That loop file has no tracks in it.');
        await LoopLibrary.put(rec, audio);
        say('Imported “' + rec.name + '”. Tap Load to play it.');
      });
    });

    $('lib-save-form').addEventListener('submit', e => { e.preventDefault(); nameIn.blur(); save(false); });
    nameIn.addEventListener('input', refresh);
    $('lib-save-new').addEventListener('click', () => save(true));
    $('lib-new').addEventListener('click', newLoop);
    panel.addEventListener('toggle', () => { if (panel.open) { reload(); LoopSync.run(); } });
    // Changes that came from the cloud.
    LoopSync.onChange(what => {
      if (what === 'status') { badges(); return; }
      if (what && what.deleted) looper().libraryChanged(what.deleted, null);
      if (what && what.renamed) looper().libraryChanged(what.renamed, what.name);
      if (what === 'loops' && !working) reload();
    });
    reload();
    return { refresh, reload, say, uniqueName, saveLoop: () => quickSave(), setRoomName, projectName, clearRoomName: () => { roomName = null; refresh(); } };
  })();
}
