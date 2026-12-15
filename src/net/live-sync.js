import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config.js';

/* ================= Live sync: "your library changed" between your own devices =================
 * Each signed-in device listens on a channel named after the account. When one device finishes sending a
 * change to the cloud it says so there, and the others fetch it at once instead of waiting for the next look.
 * The message only says "changed": the loops themselves still come through the signed-in API (row-level security).
 */
export function liveSync({ onPoke, onConnect }) {
  const configured = /^https?:\/\/[^/]+/.test(SUPABASE_URL) && !/^YOUR_/.test(SUPABASE_ANON_KEY) && SUPABASE_ANON_KEY.length > 20;
  const me = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  let ws = null, topic = null, uid = null, ref = 0, hb, retry, tries = 0, joined = false;

  const raw = (event, payload, t = topic) => {
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify({ topic: t, event, payload, ref: String(++ref), join_ref: t === topic ? '1' : undefined }));
    return true;
  };
  function open() {
    clearTimeout(retry);
    if (!configured || !uid) return;
    const u = uid;
    topic = 'realtime:library-' + u; joined = false;
    const url = SUPABASE_URL.replace(/^http/, 'ws').replace(/\/+$/, '') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(SUPABASE_ANON_KEY) + '&vsn=1.0.0';
    try { ws = new WebSocket(url); } catch { return; }
    ws.onopen = () => {
      tries = 0;
      ws.send(JSON.stringify({ topic, event: 'phx_join', ref: String(++ref), join_ref: '1',
        payload: { config: { broadcast: { self: false, ack: false }, presence: { key: '' }, private: false },
          ...(/^eyJ/.test(SUPABASE_ANON_KEY) ? { access_token: SUPABASE_ANON_KEY } : {}) } }));
      clearInterval(hb); hb = setInterval(() => raw('heartbeat', {}, 'phoenix'), 25000);
    };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.topic !== topic) return;
      if (m.event === 'phx_reply' && !joined && m.payload?.status === 'ok') { joined = true; onConnect?.(); } // (re)connected: catch up on anything missed
      else if (m.event === 'broadcast' && m.payload?.event === 'changed' && m.payload.payload?.from !== me) onPoke?.();
      else if (m.event === 'phx_error' || m.event === 'phx_close') { try { ws.close(); } catch {} }
    };
    ws.onclose = () => {
      clearInterval(hb); joined = false;
      if (uid !== u) return;
      retry = setTimeout(() => { if (uid === u) open(); }, Math.min(15000, 1000 * 2 ** Math.min(tries++, 4)));
    };
    ws.onerror = () => {};
  }
  function close() {
    clearTimeout(retry); clearInterval(hb); joined = false;
    if (ws) { ws.onclose = null; try { raw('phx_leave', {}); ws.close(); } catch {} }
    ws = null;
  }
  return {
    // follow an account (or null when signed out)
    follow(id) { if (id === uid) return; close(); uid = id || null; if (uid) open(); },
    poke() { if (joined) raw('broadcast', { type: 'broadcast', event: 'changed', payload: { from: me, t: Date.now() } }); },
    // a phone that slept may have a dead socket: reconnect when it wakes
    wake() { if (uid && (!ws || ws.readyState > 1)) { close(); open(); } },
    connected: () => joined
  };
}
