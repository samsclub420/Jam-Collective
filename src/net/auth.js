import { api, ApiError, configured } from './supabase.js';

/* ================= Sign in with email (Supabase Auth): a magic link, or the code from the same email =================
 * The session (access + refresh token) is kept in localStorage, so every tab of the app shares it.
 * Signed out, the app works as before; signing in only adds cloud sync of saved loops.
 */
export const Auth = (() => {
  const KEY = 'collective-jam.auth';
  const handlers = [];
  let session = read(), refreshing = null;

  function read() {
    try { const s = JSON.parse(localStorage.getItem(KEY)); return s && s.refresh_token && s.user?.id ? s : null; } catch { return null; }
  }
  function write(s) {
    const was = session?.user?.id || null;
    session = s;
    try { s ? localStorage.setItem(KEY, JSON.stringify(s)) : localStorage.removeItem(KEY); } catch {}
    if ((s?.user?.id || null) !== was) fire();
  }
  const fire = () => handlers.forEach(f => { try { f(user()); } catch (e) { console.error(e); } });
  const user = () => session ? { id: session.user.id, email: session.user.email || '' } : null;

  // Turn a token response into the session we keep.
  function keep(t, u) {
    const expires_at = Number(t.expires_at) || Math.floor(Date.now() / 1000) + (Number(t.expires_in) || 3600);
    const usr = u || t.user;
    if (!t.access_token || !t.refresh_token || !usr?.id) throw new Error('Signing in didn’t work. Try again.');
    write({ access_token: t.access_token, refresh_token: t.refresh_token, expires_at, user: { id: usr.id, email: usr.email || '' } });
    return user();
  }

  // The page address the email link comes back to (without ?room= or a #fragment).
  const here = () => location.origin + location.pathname;

  async function sendLink(email) {
    await api('/auth/v1/otp?redirect_to=' + encodeURIComponent(here()), { method: 'POST', json: { email, create_user: true } });
  }
  async function verifyCode(email, code) {
    const t = await api('/auth/v1/verify', { method: 'POST', json: { type: 'email', email, token: code } });
    return keep(t);
  }

  // Coming back from the email link: the tokens are in the #fragment. Read them, then take them out of the address bar.
  async function fromRedirect() {
    const h = location.hash.slice(1);
    if (!/(^|&)(access_token|error_description|error_code)=/.test(h)) return null;
    const p = new URLSearchParams(h);
    try { history.replaceState(null, '', location.pathname + location.search); } catch {}
    if (p.get('error_description') || p.get('error')) throw new Error((p.get('error_description') || 'That sign-in link didn’t work.').replace(/\+/g, ' ') + ' Ask for a new link.');
    const t = Object.fromEntries(p);
    const u = await api('/auth/v1/user', { token: t.access_token });
    return keep(t, u);
  }

  // A fresh access token, refreshed when it's about to run out. null when signed out (or offline with an expired token).
  async function token() {
    if (!session) return null;
    if (session.expires_at * 1000 - Date.now() > 60000) return session.access_token;
    if (!refreshing) refreshing = (async () => {
      const s = read(); // another tab may have refreshed already
      if (s && s.expires_at * 1000 - Date.now() > 60000) { session = s; return s.access_token; }
      try {
        const t = await api('/auth/v1/token?grant_type=refresh_token', { method: 'POST', json: { refresh_token: session.refresh_token } });
        keep(t, t.user || session.user);
        return session.access_token;
      } catch (e) {
        if (e instanceof ApiError && e.status >= 400 && e.status < 500) { write(null); return null; } // the sign-in has ended
        throw e;
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function signOut() {
    const t = session?.access_token;
    write(null);
    if (t) api('/auth/v1/logout', { method: 'POST', token: t }).catch(() => {});
  }

  // Signing in or out in another tab.
  addEventListener('storage', e => { if (e.key === KEY) { const was = session?.user?.id; session = read(); if ((session?.user?.id) !== was) fire(); } });

  return { configured, user, token, sendLink, verifyCode, fromRedirect, signOut, onChange: f => handlers.push(f) };
})();
