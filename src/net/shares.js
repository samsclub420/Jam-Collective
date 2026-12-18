import { api, BASE } from './supabase.js';
import { Auth } from './auth.js';

/* ================= Share links, over the network =================
 * Owners (signed in) work on their own rows and files; listeners only have two functions: open one song, add a comment.
 * Schema and rules: supabase/migrations/*_share_links.sql */
const BUCKET = 'shared-songs', COLS = 'id,song_id,title,artist,path,seconds,comments_on,updated_at';
const fileUrl = path => BASE + '/storage/v1/object/public/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/');
const token = async () => { const t = await Auth.token(); if (!t) throw new Error('Sign in first.'); return t; };
const row = (method, query, json) => token().then(t => api('/rest/v1/shares' + query, { method, token: t, json, headers: { Prefer: 'return=representation' } }));

export const Shares = {
  fileUrl,
  linkOf: id => location.origin + '/listen#' + id,
  // owner
  async mine(songId) { return (await api('/rest/v1/shares?select=' + COLS + '&song_id=eq.' + encodeURIComponent(songId), { token: await token() }))[0] || null; },
  async create(songId, x) { return (await row('POST', '', { song_id: songId, ...x }))[0]; },
  async change(id, x) { const r = (await row('PATCH', '?id=eq.' + id, x))[0]; if (!r) throw new Error('That link is gone. Make a new one.'); return r; },
  async upload(id, blob) { // a new address each time, so nobody gets an old copy from a cache
    const path = id + '/' + Date.now() + '.m4a';
    await api('/storage/v1/object/' + BUCKET + '/' + path, { method: 'POST', token: await token(), headers: { 'Content-Type': 'audio/mp4', 'Cache-Control': 'max-age=3600' }, body: new Blob([blob], { type: 'audio/mp4' }) });
    return path;
  },
  async removeFiles(paths) { if (paths.length) await api('/storage/v1/object/' + BUCKET, { method: 'DELETE', token: await token(), json: { prefixes: paths } }); },
  async filesOf(id) { return (await api('/storage/v1/object/list/' + BUCKET, { method: 'POST', token: await token(), json: { prefix: id + '/', limit: 100, offset: 0 } }) || []).map(f => id + '/' + f.name); },
  async turnOff(id) { await Shares.removeFiles(await Shares.filesOf(id)); await row('DELETE', '?id=eq.' + id); }, // the audio first: without its row nobody may remove it
  async comments(id) { return api('/rest/v1/share_comments?select=id,at_seconds,name,body,created_at&order=at_seconds.asc,created_at.asc&share_id=eq.' + id, { token: await token() }); },
  async removeComment(id) { await api('/rest/v1/share_comments?id=eq.' + id, { method: 'DELETE', token: await token() }); },
  // listeners
  open: id => api('/rest/v1/rpc/shared_song', { method: 'POST', json: { p_id: id } }),
  comment: (id, at, name, body) => api('/rest/v1/rpc/add_share_comment', { method: 'POST', json: { p_id: id, p_at: at, p_name: name, p_body: body } })
};
