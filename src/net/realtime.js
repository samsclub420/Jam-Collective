import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config.js';

/* ================= Realtime layer: connect / send / onEvent (Supabase Realtime over a raw WebSocket) ================= */
export const Realtime = (() => {
  const configured = /^https?:\/\/[^/]+/.test(SUPABASE_URL) && !/^YOUR_/.test(SUPABASE_ANON_KEY) && SUPABASE_ANON_KEY.length > 20;
  const me = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  const joinedAt = Date.now();
  let ws, topic, ref = 0, hb, joined = false, room = null, tries = 0, retry;
  const members = new Map(); // presence key -> join time
  const handlers = { event: [], members: [], state: [] };
  const fire = (k, x) => handlers[k].forEach(f => { try { f(x); } catch (e) { console.error(e); } });

  function raw(event, payload, t = topic) {
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify({ topic: t, event, payload, ref: String(++ref), join_ref: t === topic ? '1' : undefined }));
    return true;
  }
  function membership() {
    const list = [...members.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(e => e[0]);
    fire('members', { index: list.indexOf(me), count: list.length, ids: list }); // in the order they joined
  }
  function presence(m) {
    if (m.event === 'presence_state') {
      members.clear();
      for (const [k, v] of Object.entries(m.payload || {})) members.set(k, +(v.metas?.[0]?.t) || 0);
    } else {
      for (const [k, v] of Object.entries(m.payload?.joins || {})) members.set(k, +(v.metas?.[0]?.t) || 0);
      for (const k of Object.keys(m.payload?.leaves || {})) members.delete(k);
    }
    membership();
  }
  function connect(code) {
    if (!configured) { fire('state', 'setup'); return false; }
    clearTimeout(retry);
    if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
    room = code; topic = 'realtime:jam-' + code; joined = false; members.clear();
    fire('state', 'connecting');
    const url = SUPABASE_URL.replace(/^http/, 'ws').replace(/\/+$/, '') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(SUPABASE_ANON_KEY) + '&vsn=1.0.0';
    try { ws = new WebSocket(url); } catch { fire('state', 'error'); return false; }
    ws.onopen = () => {
      tries = 0;
      ws.send(JSON.stringify({ topic, event: 'phx_join', ref: String(++ref), join_ref: '1',
        payload: { config: { broadcast: { self: false, ack: false }, presence: { key: me }, private: false },
          // An old anon key is a JWT and doubles as the access token. A publishable key (sb_publishable_…) only goes in the URL.
          ...(/^eyJ/.test(SUPABASE_ANON_KEY) ? { access_token: SUPABASE_ANON_KEY } : {}) } }));
      clearInterval(hb); hb = setInterval(() => raw('heartbeat', {}, 'phoenix'), 25000);
    };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.topic !== topic) return;
      if (m.event === 'phx_reply' && !joined) {
        if (m.payload?.status === 'ok') {
          joined = true; fire('state', 'joined');
          raw('presence', { type: 'presence', event: 'track', payload: { t: joinedAt } });
        } else fire('state', 'error');
      } else if (m.event === 'presence_state' || m.event === 'presence_diff') presence(m);
      else if (m.event === 'broadcast' && m.payload?.event === 'jam') {
        const d = m.payload.payload;
        if (d && d.from !== me) fire('event', d);
      } else if (m.event === 'phx_error' || m.event === 'phx_close') { try { ws.close(); } catch {} }
    };
    ws.onclose = () => {
      clearInterval(hb); joined = false; members.clear();
      if (!room) return;
      fire('state', 'reconnecting');
      const r = room;
      retry = setTimeout(() => { if (room === r) connect(r); }, Math.min(5000, 500 * 2 ** Math.min(tries++, 4)));
    };
    ws.onerror = () => {};
    return true;
  }
  function send(data) {
    if (!joined) return false;
    return raw('broadcast', { type: 'broadcast', event: 'jam', payload: { ...data, from: me } });
  }
  function disconnect() {
    room = null; clearTimeout(retry); clearInterval(hb);
    if (ws) { try { raw('phx_leave', {}); } catch {} ws.onclose = null; try { ws.close(); } catch {} }
    ws = null; joined = false; members.clear();
    fire('state', 'idle');
  }
  return {
    configured, connect, send, disconnect,
    onEvent: f => handlers.event.push(f), onMembers: f => handlers.members.push(f), onState: f => handlers.state.push(f),
    room: () => room, id: () => me
  };
})();
