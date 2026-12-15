/* ================= Direct link between the two devices in a room (WebRTC data channel) =================
 * The room's server channel only introduces the two devices (offer, answer, network addresses); after that,
 * live hits go device to device. On the same Wi-Fi that's a few milliseconds; across the internet it takes
 * the shortest route the networks allow. Public STUN servers only tell each device its own internet address.
 * If no direct route can be found (some strict networks), the room keeps using the server path, as before.
 *
 * Messages here are fire-and-forget (unordered, no resending): a late hit is worse than a missing one, and
 * every message also goes the server way, so whichever copy arrives first is used.
 */
const ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

export function Direct({ signal, onMessage, onState }) {
  let pc = null, dc = null, offerer = false, state = 'off', route = '', tries = 0, retry = 0, pending = [];
  const set = s => { if (s !== state) { state = s; onState?.(s); } };

  function start(isOfferer) {
    close();
    if (typeof RTCPeerConnection !== 'function') return;
    offerer = isOfferer; set('connecting');
    pc = new RTCPeerConnection({ iceServers: ICE });
    // one channel, set up the same way on both sides (no extra handshake needed)
    dc = pc.createDataChannel('live', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
    dc.onopen = () => { tries = 0; set('open'); findRoute(); };
    dc.onclose = () => { if (state === 'open') lost(); };
    dc.onmessage = e => { let d; try { d = JSON.parse(e.data); } catch { return; } onMessage(d); };
    pc.onicecandidate = e => { if (e.candidate) signal({ ice: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      const s = pc?.connectionState;
      if (s === 'failed') lost();
      else if (s === 'disconnected') { clearTimeout(retry); retry = setTimeout(() => { if (pc?.connectionState === 'disconnected') lost(); }, 4000); }
      else if (s === 'connected') findRoute();
    };
    if (offerer) offer();
    // no link within 10 s (an offer lost on the way, a network that blocks it): give up this try
    const mine = pc; setTimeout(() => { if (pc === mine && state === 'connecting') lost(); }, 10000);
  }
  async function offer() {
    try {
      const o = await pc.createOffer(); await pc.setLocalDescription(o);
      signal({ sdp: pc.localDescription.toJSON() });
    } catch { lost(); }
  }
  // a message from the other device, through the server
  async function handle(m) {
    try {
      if (m.sdp) {
        if (m.sdp.type === 'offer') { start(false); await pc.setRemoteDescription(m.sdp); for (const c of pending.splice(0)) await pc.addIceCandidate(c).catch(() => {}); const a = await pc.createAnswer(); await pc.setLocalDescription(a); signal({ sdp: pc.localDescription.toJSON() }); }
        else if (m.sdp.type === 'answer' && pc && offerer) { await pc.setRemoteDescription(m.sdp); for (const c of pending.splice(0)) await pc.addIceCandidate(c).catch(() => {}); }
      } else if (m.ice && pc) {
        if (pc.remoteDescription) await pc.addIceCandidate(m.ice).catch(() => {}); else pending.push(m.ice);
      } else if (m.again && offerer) start(true); // the other side lost the link: start over
    } catch {}
  }
  // lost or never made: the server path carries on; the side that offers tries again a few times
  function lost() {
    const was = offerer; close(); set('failed');
    if (was && tries < 4) { clearTimeout(retry); retry = setTimeout(() => start(true), 1500 * 2 ** tries++); }
    else if (!was) signal({ again: 1 });
  }
  // how the link goes: same network, or across the internet (or through a relay)
  async function findRoute() {
    route = '';
    try {
      const stats = await pc.getStats(); let pair = null; const cands = new Map();
      stats.forEach(r => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands.set(r.id, r); });
      if (!pair) stats.forEach(r => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
      const a = cands.get(pair?.localCandidateId)?.candidateType, b = cands.get(pair?.remoteCandidateId)?.candidateType;
      route = a === 'relay' || b === 'relay' ? 'relay' : a === 'host' && b === 'host' ? 'local' : a ? 'internet' : '';
    } catch {}
    onState?.(state);
  }
  function send(d) {
    if (!dc || dc.readyState !== 'open') return false;
    try { dc.send(JSON.stringify(d)); return true; } catch { return false; }
  }
  function close() {
    clearTimeout(retry); pending = [];
    if (dc) { dc.onclose = null; try { dc.close(); } catch {} }
    if (pc) { pc.onconnectionstatechange = null; try { pc.close(); } catch {} }
    pc = null; dc = null; route = ''; set('off');
  }
  return { start, handle, send, close, stop() { tries = 0; close(); }, state: () => state, route: () => route, open: () => state === 'open' };
}
