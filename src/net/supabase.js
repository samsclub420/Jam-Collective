import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config.js';

/* ================= Supabase over plain fetch (no SDK): Auth, the loops table, and Storage =================
 * Only the publishable key is in the page. Signed in, requests also carry the user's access token,
 * and row-level security in the database limits them to that user's rows and files.
 */
// In `npm run dev` only, a local stand-in server can be used instead: localStorage['cj-dev-supabase-url'] = 'http://localhost:54321'.
const devUrl = import.meta.env.DEV ? localStorage.getItem('cj-dev-supabase-url') : null;
export const BASE = (devUrl || SUPABASE_URL).replace(/\/+$/, '');
export const configured = /^https?:\/\/[^/]+/.test(BASE) && !/^YOUR_/.test(SUPABASE_ANON_KEY) && SUPABASE_ANON_KEY.length > 20;

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// fetch with the project key (and a user's token), and a readable error when it fails.
export async function api(path, { method = 'GET', token, headers = {}, body, json, raw = false } = {}) {
  const h = { apikey: SUPABASE_ANON_KEY, ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  let res;
  try { res = await fetch(BASE + path, { method, headers: h, body }); }
  catch { throw new ApiError(0, 'You’re offline, or the server can’t be reached.'); }
  if (!res.ok) {
    let msg = '';
    try { const j = await res.json(); msg = j.msg || j.message || j.error_description || j.error || ''; } catch {}
    throw new ApiError(res.status, msg || 'The server said no (' + res.status + ').');
  }
  if (raw) return res;
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
