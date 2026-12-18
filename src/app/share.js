import { $, store } from '../lib/dom.js';
import { askYes } from '../lib/ask.js';
import { app } from './app.js';
import { Auth } from '../net/auth.js';
import { ApiError } from '../net/supabase.js';
import { Shares } from '../net/shares.js';
import { mp4 } from '../audio/mp4.js';

/* ================= Share: a link where anyone can hear the finished song =================
 * The mix is made here, uploaded, and stays as it was until you press Update. Comments come back with their moment in
 * the song: click one to go there. */
export function initShare() {
  const dlg = $('share-dialog'), status = $('shr-status'); let link = null, busy = false, seq = 0;
  const say = (t, err) => { status.textContent = t; status.dataset.err = err ? '1' : '0'; };
  const why = e => (e instanceof ApiError && (e.status === 404 || /schema cache|does not exist|relation|bucket not found/i.test(e.message)) ? 'Sharing isn’t set up in Supabase yet: run the share_links file in its SQL Editor (see the README).' : e.message || 'That didn’t work.');
  const clock = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  const el = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt !== undefined) n.textContent = txt; return n; };

  function paint() {
    const inn = Boolean(Auth.user()), on = Boolean(link?.path);
    $('shr-out').hidden = inn; $('shr-form').hidden = !inn; $('shr-live').hidden = !inn || !on; $('shr-off').hidden = !inn || !link;
    $('shr-go').hidden = !inn; $('shr-go').textContent = on ? 'Update the link' : 'Make the link'; $('shr-go').disabled = $('shr-off').disabled = busy;
    if (on) { $('shr-url').value = Shares.linkOf(link.id); $('shr-open').href = Shares.linkOf(link.id); $('shr-when').textContent = 'Plays the mix from ' + new Date(parseInt(link.path.split('/')[1], 10)).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '. Later changes stay private until you update it.'; }
  }
  async function loadComments() {
    const id = link?.path ? link.id : null, box = $('shr-comments'); box.replaceChildren(); if (!id) return;
    const list = await Shares.comments(id); if (link?.id !== id) return;
    box.append(el('span', 'eyebrow', list.length ? list.length + (list.length === 1 ? ' comment' : ' comments') : 'No comments yet'));
    for (const c of list) {
      const r = el('div', 'shr-c'), at = el('button', 'shr-at', clock(c.at_seconds)), tx = el('div'), x = el('button', 'action tk-x', '×'); at.type = x.type = 'button'; at.title = 'Go to this moment in the song'; x.title = 'Delete this comment'; x.setAttribute('aria-label', 'Delete the comment from ' + c.name);
      at.addEventListener('click', () => { dlg.close(); app.song.goTo(Math.max(0, +c.at_seconds) * app.song.bpm() / 60); });
      x.addEventListener('click', async () => { x.disabled = true; try { await Shares.removeComment(c.id); await loadComments(); } catch (e) { x.disabled = false; say(why(e), true); } });
      tx.append(el('b', null, c.name), el('p', null, c.body)); r.append(at, tx, x); box.append(r);
    }
  }
  async function open() {
    const me = ++seq; link = null; say(''); $('shr-comments').replaceChildren();
    $('shr-title').value = app.song.title() || ''; $('shr-artist').value = store.get('shareArtist', ''); $('shr-allow').checked = true; paint(); dlg.showModal();
    if (!Auth.user() || !app.song.currentId()) return;
    say('Looking for this song’s link…');
    try { const r = await Shares.mine(app.song.currentId()); if (me !== seq) return; link = r; if (r) { $('shr-title').value = r.title; $('shr-artist').value = r.artist; $('shr-allow').checked = r.comments_on; } say(''); paint(); await loadComments(); } catch (e) { if (me === seq) say(why(e), true); }
  }
  const peaksOf = buf => { // the waveform the page draws: 240 steps, 0–99
    const a = buf.getChannelData(0), b = buf.getChannelData(buf.numberOfChannels - 1), N = 240, w = buf.length / N, p = []; for (let i = 0; i < N; i++) { let m = 0; for (let j = Math.floor(i * w); j < (i + 1) * w && j < a.length; j += 4) m = Math.max(m, Math.abs(a[j]), Math.abs(b[j])); p.push(m); }
    const top = Math.max(...p, 0.01); return p.map(v => Math.round(99 * v / top));
  };
  async function publish() {
    if (busy) return; if (app.song.empty()) { say('The song is empty: there’s nothing to share yet.', true); return; } if (app.song.recording()) { say('Finish recording first.', true); return; }
    busy = true; paint();
    try {
      if (!app.song.currentId()) { say('Saving the song…'); await app.song.saveNow(); }
      const songId = app.song.currentId(), x = { title: $('shr-title').value.trim().slice(0, 80) || app.song.title() || 'Untitled song', artist: $('shr-artist').value.trim().slice(0, 60), comments_on: $('shr-allow').checked }; store.set('shareArtist', x.artist);
      say('Mixing the song…'); const buf = await app.mixdown(t => say(t));
      const file = await mp4(buf, { kbps: 192, onProgress: (p, slow) => say('Getting it ready… ' + Math.round(Math.min(1, p) * 100) + '%' + (slow ? ' (this browser needs the song’s full length)' : '')) });
      if (file.size > 41943040) throw new Error('This song is too long to share (about 25 minutes at most).');
      say('Uploading ' + (file.size / 1048576).toFixed(1) + ' MB…');
      link ||= await Shares.mine(songId); link ||= await Shares.create(songId, x); const old = link.path, path = await Shares.upload(link.id, file);
      try { link = await Shares.change(link.id, { ...x, path, seconds: +buf.duration.toFixed(2), peaks: peaksOf(buf) }); } catch (e) { Shares.removeFiles([path]).catch(() => {}); throw e; }
      if (old) Shares.removeFiles([old]).catch(() => {}); // (the page already plays the new one)
      say(old ? 'Updated: the link plays this mix now.' : 'Your link is ready. Anyone who has it can listen.'); busy = false; paint(); await loadComments();
    } catch (e) { say(why(e), true); } finally { busy = false; paint(); }
  }
  async function save(x) { if (!link?.path || busy) return; try { link = await Shares.change(link.id, x); say('Saved.'); paint(); } catch (e) { say(why(e), true); } } // the words only: the mix stays

  $('song-share').addEventListener('click', open);
  dlg.querySelector('.close').addEventListener('click', () => dlg.close());
  $('shr-signin').addEventListener('click', () => { dlg.close(); app.View.show('projects'); });
  $('shr-form').addEventListener('submit', e => { e.preventDefault(); publish(); }); $('shr-go').addEventListener('click', publish);
  $('shr-title').addEventListener('change', () => save({ title: $('shr-title').value.trim().slice(0, 80) })); $('shr-artist').addEventListener('change', () => { store.set('shareArtist', $('shr-artist').value.trim()); save({ artist: $('shr-artist').value.trim().slice(0, 60) }); }); $('shr-allow').addEventListener('change', () => save({ comments_on: $('shr-allow').checked }));
  $('shr-copy').addEventListener('click', async () => {
    const url = $('shr-url').value; if (matchMedia('(pointer:coarse)').matches && navigator.share) { try { await navigator.share({ title: link.title, url }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
    try { await navigator.clipboard.writeText(url); } catch { $('shr-url').select(); document.execCommand('copy'); } say('Link copied.');
  });
  $('shr-off').addEventListener('click', async () => {
    if (busy || !link || !(await askYes('Turn off this link? It stops working for everyone, and its comments are deleted. Your song isn’t touched.', { yes: 'Turn it off', danger: true }))) return;
    busy = true; paint(); try { await Shares.turnOff(link.id); link = null; $('shr-comments').replaceChildren(); say('The link is off.'); } catch (e) { say(why(e), true); } finally { busy = false; paint(); }
  });
  Auth.onChange(() => { if (dlg.open) paint(); });
}
