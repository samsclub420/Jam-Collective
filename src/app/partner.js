import { $, store } from '../lib/dom.js';
import { APP_BUILD } from '../config.js';
import { Click } from '../audio/click.js';
import { Engine } from '../audio/engine.js';
import { Realtime } from '../net/realtime.js';
import { Direct } from '../net/direct.js';
import { Packs } from '../audio/packs.js';
import { app } from './app.js';

export function initPartner() {
  /* ---- Partner Jam ---- */
  app.partner = (() => {
    const dialog = $('partner-dialog'), opener = $('partner-room');
    const clean = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
    let invite = clean(app.params.get('room') || app.params.get('partner')) || null;
    let code = null, index = -1, count = 0, status = '', suggest = false, transport = null, seq = 0;
    const lastSeq = new Map();
    let soundHere = store.get('soundHere', true) !== false;
    // Audio layers travel once, in ~96 KB pieces (16-bit), then play on cue every loop.
    const remoteAudio = new Map(); // aid -> { parts, got, total, sr, pcm, buf, voices, at }
    const shared = new Set();      // our audio layers already sent to this partner
    const asked = new Map();
    const pendingPlay = new Map(); // aid -> { at, offset }: a cue that came while the audio was still arriving
    let theirs = null, lastInfo = '';
    // A room holds up to MAX players. Everyone hears and plays with everyone; the first one in looks after the room
    // (sends the project to whoever joins). Each other player has their own clock difference and direct link.
    const MAX = 4;
    let order = []; // everyone in the room, in the order they joined (presence ids)
    const peers = new Map(); // id -> { offset, bestRtt, skew, lastRtt, direct }
    const peer = id => { let p = peers.get(id); if (!p) peers.set(id, p = { offset: null, bestRtt: Infinity, skew: null, lastRtt: null, direct: null }); return p; };
    const myId = () => Realtime.id();
    const playerNo = id => order.indexOf(id) + 1;
    let warnedVersion = false;
    // Devices' clocks can disagree by seconds. For each other player: skew = their clock vs ours plus the fastest trip
    // seen (learned from every message), and offset = their clock minus ours, measured by pinging (half the round trip
    // is the travel time; the shortest trip wins), so lateness and shared start times don't depend on matching clocks.
    const theirToOurs = (at, from) => { const p = peers.get(from); return p && p.offset !== null ? at - p.offset : at + (p?.skew || 0); };
    // a few pings a moment after someone joins (both sides need to have noticed each other), then a fresh one every 30 s
    let pingTimer = 0;
    function pingSeries() {
      for (const p of peers.values()) p.bestRtt = Infinity;
      clearInterval(pingTimer);
      for (let i = 0; i < 8; i++) setTimeout(() => send({ kind: 'ping', p0: Date.now() }), 700 + i * 250);
      pingTimer = setInterval(() => { if (!paired()) { clearInterval(pingTimer); return; } for (const p of peers.values()) p.bestRtt = Math.max(p.bestRtt, 1) * 1.5; send({ kind: 'ping', p0: Date.now() }); }, 30000);
    }
    // how long ago (ms) another player played something stamped `at` on their clock
    const lateBy = (at, from) => { const p = peers.get(from); return !Number.isFinite(at) || !p ? 0 : p.offset !== null ? Date.now() - (at - p.offset) : p.skew !== null ? Date.now() - at - p.skew : 0; };
    function loopInfo(info) {
      const j = JSON.stringify(info);
      if (j === lastInfo) return;
      lastInfo = j;
      if (paired()) send({ kind: 'loop-info', ...info });
    }
    const b64 = u8 => { let x = ''; for (let i = 0; i < u8.length; i += 0x8000) x += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(x); };
    const unb64 = str => { const x = atob(str), u = new Uint8Array(x.length); for (let i = 0; i < x.length; i++) u[i] = x.charCodeAt(i); return u; };
    function audioShare(l) {
      if (!paired() || !l || !l.pcm || shared.has(l.aid)) return;
      shared.add(l.aid);
      const pcm = l.pcm, i16 = new Int16Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) i16[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
      const bytes = new Uint8Array(i16.buffer), CH = 96000, total = Math.ceil(bytes.length / CH);
      let k = 0;
      const next = () => {
        if (!paired()) { shared.delete(l.aid); return; }
        send({ kind: 'audio', aid: l.aid, sr: l.sr, n: pcm.length, idx: k, total, data: b64(bytes.subarray(k * CH, (k + 1) * CH)) });
        if (++k < total) setTimeout(next, 35); // paced, so pad hits keep flowing alongside
      };
      next();
    }
    function remoteBuffer(r) {
      const c = Engine.ctx();
      if (!r.buf && c) { r.buf = c.createBuffer(1, r.pcm.length, r.sr); r.buf.copyToChannel(r.pcm, 0); }
      return r.buf;
    }
    // Your own imported sounds only live on your device: a partner who needs one asks, and gets the file once
    const soundAsked = new Map(), soundIn = new Map(), soundSent = new Set();
    function askSound(id) {
      if (!paired() || Date.now() - (soundAsked.get(id) || 0) < 15000) return;
      soundAsked.set(id, Date.now());
      send({ kind: 'sound-want', id });
    }
    async function sendSound(id) {
      if (soundSent.has(id)) return; // already on its way
      const x = await Packs.exportUser(id).catch(() => null); if (!x || !paired()) return;
      soundSent.add(id);
      const bytes = new Uint8Array(x.buf), CH = 96000, total = Math.ceil(bytes.length / CH);
      if (total > 420) { soundSent.delete(id); return; }
      let k = 0;
      const next = () => {
        if (!paired()) { soundSent.delete(id); return; }
        send({ kind: 'sound', id, meta: k === 0 ? x.meta : undefined, idx: k, total, data: b64(bytes.subarray(k * CH, (k + 1) * CH)) });
        if (++k < total) setTimeout(next, 35); else setTimeout(() => soundSent.delete(id), 20000);
      };
      next();
    }
    function askFor(aid) {
      const r = remoteAudio.get(aid);
      if (r && !r.pcm && Date.now() - r.at < 10000) return; // still arriving
      if (Date.now() - (asked.get(aid) || 0) < 8000) return;
      asked.set(aid, Date.now());
      send({ kind: 'audio-want', aid });
    }
    let recordPartner = store.get('recordPartner', true) !== false;
    // Together: play, stop and record start for everyone in the room at once. On my own time: this device plays and
    // records on its own (and doesn't follow anyone's); finished takes still reach everyone, as the project is shared.
    let together = store.get('playTogether', true) !== false;
    const paired = () => Boolean(code) && count >= 2 && index >= 0 && index < MAX; // someone else is here
    queueMicrotask(() => Engine.onState?.(() => render())); // refresh the hint (and its delay note) once sound starts
    const link = c => { const u = new URL(location.href); u.hash = ''; u.search = '?room=' + c; return u.href; };

    function render() {
      const inRoom = Boolean(code);
      const canInvite = inRoom && index >= 0 && count < MAX; // anyone in the room can show the code, until it's full
      document.body.toggleAttribute('data-partner-active', inRoom);
      opener.dataset.paired = paired() ? 'yes' : 'no';
      const plabel = paired() ? (count === 2 ? 'Partner connected' : count + ' in the room') : inRoom ? 'Partner · ' + (count === 1 ? 'waiting' : 'connecting') : 'Partner Jam';
      opener.querySelector('.lbl').textContent = plabel; opener.setAttribute('aria-label', plabel);
      $('chat-open').hidden = !paired(); if (!paired()) $('room-chat').hidden = true;
      $('partner-link').hidden = !paired(); if (paired()) $('partner-link').textContent = linkText();
      $('partner-status').textContent = !Realtime.configured
        ? 'Partner Jam needs a Supabase project. Put your project URL and anon key in SUPABASE_URL and SUPABASE_ANON_KEY at the top of the script. Pads, synth and metronome all work without it.'
        : status || (invite ? 'Join to hear each other’s instruments and play at the same tempo.'
          : 'Link your phone and computer, or jam with friends (up to ' + MAX + ' in a room). Create a room here, then join it on the other devices with the code or link.');
      $('partner-join').hidden = !Realtime.configured || inRoom;
      $('partner-device').hidden = !Realtime.configured;
      dialog.querySelectorAll('[data-sound]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.sound === '1') === soundHere)));
      dialog.querySelectorAll('[data-recp]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.recp === '1') === recordPartner)));
      dialog.querySelectorAll('[data-tog]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.tog === '1') === together)));
      // how late sound reaches your ears on this output (Bluetooth adds a lot); shown only when you'd feel it
      function outputDelay() {
        const c = Engine.ctx(); if (!c) return '';
        const ms = Math.round(((c.outputLatency || 0) + (c.baseLatency || 0)) * 1000);
        return ms >= 60 ? ' · Your speakers or headphones add about ' + ms + ' ms of delay (Bluetooth does this; wired headphones or the built-in speakers react faster).' : '';
      }
      paintSound();
      const silent = inRoom && !soundHere;
      Engine.setMuted(silent);
      document.body.toggleAttribute('data-silent', silent);
      if (silent) $('play-hint').textContent = 'Sound off here. Your pads play on your other device.';
      else $('play-hint').textContent = (matchMedia('(hover:hover) and (pointer:fine)').matches ? 'Sound plays on this computer. Press ? for keys.' : 'Sound plays on this phone.') + outputDelay();
      $('partner-start').textContent = invite ? 'Join room' : 'Create room';
      $('partner-start').hidden = inRoom;
      $('partner-start').disabled = !Realtime.configured;
      $('partner-invite').hidden = !canInvite;
      $('partner-copy').hidden = !canInvite;
      $('partner-leave').hidden = !inRoom;
      if (canInvite) { $('partner-code').textContent = code; $('partner-url').value = link(code); }
    }
    // Live things (hits, stop-all, shared play/stop, clock pings) go both ways at once: straight to the other device
    // when the direct link is up, and through the server. The first copy to arrive is used, the other is ignored.
    const FAST = new Set(['note', 'panic', 'ping', 'pong', 'loop-go', 'loop-stop']);
    const meId = Math.random().toString(36).slice(2, 8), seen = new Set();
    let mid = 0;
    // d.to: just for that player (clock pings, setting up a direct link); everything else is for everyone
    const send = d => {
      if (!paired()) return false;
      const m = { ...d, v: APP_BUILD, t: Date.now(), from: myId() };
      if (FAST.has(d.kind)) { m.mid = meId + (++mid); for (const [id, p] of peers) if (!d.to || d.to === id) p.direct?.send(m); }
      return Realtime.send(m);
    };
    const makeDirect = id => Direct({
      signal: m => send({ kind: 'rtc', to: id, ...m }),
      onMessage: d => receive(d),
      onState: s => { if (s === 'open') pingSeries(); render(); } // a faster path: measure the clocks again
    });
    // a direct link to each other player: the one who joined first offers it
    function linkTo(id) { const p = peer(id); if (!p.direct) p.direct = makeDirect(id); if (order.indexOf(myId()) < order.indexOf(id)) setTimeout(() => { if (paired() && peers.get(id) === p) p.direct.start(true); }, 900); }
    function dropPeer(id) { const p = peers.get(id); if (p?.direct) p.direct.stop(); peers.delete(id); }
    function dropAll() { for (const id of [...peers.keys()]) dropPeer(id); }
    // how this device is linked to each other player, for the room window
    function linkText() {
      const one = (p, id) => {
        const ms = p.lastRtt !== null ? ' · about ' + Math.max(1, Math.round(p.lastRtt / 2)) + ' ms each way' : '', dir = p.direct;
        const how = dir?.open() ? { local: 'Direct link on the same network', internet: 'Direct link over the internet', relay: 'Linked through a relay' }[dir.route()] + ms
          : dir?.state() === 'connecting' ? 'Through the server' + ms + ' · finding a direct link…'
          : 'Through the server' + ms + (dir?.state() === 'failed' ? ' · no direct route between these networks' : '');
        return (peers.size > 1 ? 'Player ' + playerNo(id) + ': ' : '') + how;
      };
      return [...peers].map(([id, p]) => one(p, id)).join('\n');
    }
    // The key and scale are the room's: either of you can change them and both follow. Octave and instrument stay your own.
    function shareSettings() { send({ kind: 'settings', instrument: app.role, tuning: { key: app.key, scale: app.scale } }); }
    function sendRoomState() {
      shareSettings();
      send({ kind: 'tempo', bpm: app.metro.tempo() }); // the tempo is shared; each device's metronome is its own
    }
    // the shared project: the whole loop or song goes over after each change (a moment later, so quick edits travel together)
    let loopTimer = 0, songTimer = 0;
    function sendLoop() { if (!paired()) return; send({ kind: 'loop-state', s: { ...app.looper.sharedState(), name: app.library?.projectName?.() || '' } }); for (const l of app.looper.audioLayers()) audioShare(l); }
    function sendSong() { if (!paired() || !app.song) return; send({ kind: 'song-state', s: app.song.sharedState() }); for (const a of app.song.audioList()) audioShare(a); }
    function sendProject() { sendLoop(); sendSong(); }
    function lead(mode, bpm) {
      // Start a little ahead so the partner's phone hears the same downbeat.
      transport = { kind: 'transport', mode, bpm, start: Date.now() + 400 };
      send(transport);
      app.metro.apply(mode, bpm, transport.start);
    }
    function requested(mode, bpm) {
      if (!['off', 'count', 'continuous'].includes(mode)) return;
      if (index === 0) lead(mode, bpm); else send({ kind: 'request', mode, bpm });
    }

    Realtime.onState(s => {
      if (!code) return;
      status = {
        connecting: 'Connecting to the room…', joined: 'Connected. Waiting for the room list…',
        reconnecting: 'Connection lost. Rejoining the room…', error: 'Couldn’t join. Check the Supabase keys and that Realtime is on.'
      }[s] || status;
      if (s !== 'joined') { index = -1; count = 0; }
      render();
    });
    Realtime.onMembers(({ index: i, count: c, ids = [] }) => {
      const was = paired();
      index = i; count = Math.min(c, MAX); order = ids.slice(0, MAX);
      if (i >= MAX) { // the room is full
        leave('This room already has ' + MAX + ' players. You can try again when someone leaves.', false);
        if (!dialog.open) dialog.showModal();
        return;
      }
      // who came and went: each other player gets a direct link (and their clock is measured); leavers are let go
      const others = order.filter(x => x !== myId());
      for (const id of [...peers.keys()]) if (!others.includes(id)) dropPeer(id);
      const fresh = others.filter(id => !peers.get(id)?.direct); // (a message from them may have come first)
      if (paired()) {
        status = count === 2 ? 'Partner connected. Hits and loops play on both devices.' : count + ' players connected. Hits and loops play on every device.';
        if (was && fresh.length) { // someone new joined a room already playing: link to them, and line up clocks
          for (const id of fresh) linkTo(id);
          pingSeries();
          $('room-notice').textContent = 'Player ' + playerNo(fresh[0]) + ' joined: ' + count + ' in the room.';
        }
        if (!was) {
          Engine.panic('remote'); lastSeq.clear();
          warnedVersion = false;
          shared.clear();
          for (const l of app.looper.audioLayers()) audioShare(l);
          lastInfo = ''; app.looper.refresh();
          if (index === 0) { sendRoomState(); sendProject(); } else send({ kind: 'ready' });
          for (const id of others) linkTo(id); // then try for direct links
          pingSeries(); // line up the clocks so shared play starts on the same beat
          seen.clear();
          $('room-notice').textContent = 'You’re in the room: the loop and song are shared.';
          if (dialog.open) dialog.close();
        }
      } else {
        if (was) { Engine.panic('remote'); transport = null; theirs = null; dropAll(); app.looper.refresh(); }
        status = 'Others can open the room link or type the code (up to ' + MAX + ' players).';
      }
      render();
    });
    Realtime.onEvent(d => receive(d));
    // Browsers keep a page silent until you tap it. In a room that means hearing nothing from your partner,
    // so say so plainly; the first tap or key anywhere turns the sound on.
    function paintSound() {
      const need = Boolean(code) && soundHere && Engine.state() !== 'running';
      $('room-sound').hidden = !need;
    }
    $('room-sound').addEventListener('click', () => Engine.unlock().then(paintSound));
    // a sound someone used that this device didn't have: say it's coming (a stand-in plays meanwhile)
    Packs.onDownload((id, name, step) => {
      if (step === 'missing') { askSound(id); return; }
      $('room-notice').textContent = step === 'start' ? 'Getting the ' + name + ' sound… you’ll hear a stand-in until it’s here.' : name + ' is ready on this device.';
    });
    // Your partner saved the shared loop or song: you can keep your own copy, in your own library (and account)
    let offered = null;
    function offerSave(what, name) {
      const mine = what === 'loop' ? (app.looper.saved() && !app.looper.dirty() && app.looper.saved().name === name) : (app.song && !app.song.unsaved() && app.song.currentId?.());
      if (mine) return; // already saved here
      offered = what;
      $('room-saved-text').textContent = 'Your partner saved the ' + what + ' as “' + name + '”.';
      $('room-saved-yes').textContent = 'Save mine too';
      $('room-saved').hidden = false;
    }
    $('room-saved-yes').addEventListener('click', async () => {
      $('room-saved').hidden = true;
      try { if (offered === 'loop') await app.library?.saveLoop(); else if (offered === 'song') await app.song?.saveNow(); }
      catch (e) { $('room-notice').textContent = e.message || 'Saving didn’t work.'; }
    });
    $('room-saved-x').addEventListener('click', () => { $('room-saved').hidden = true; });
    Engine.onState(() => paintSound());
    function receive(d) {
      if (!d || typeof d !== 'object' || !paired()) return;
      if (d.to && d.to !== myId()) return; // meant for another player
      const from = typeof d.from === 'string' ? d.from : '', P = from ? peer(from) : null;
      if (typeof d.mid === 'string') { if (seen.has(d.mid)) return; seen.add(d.mid); if (seen.size > 600) seen.delete(seen.values().next().value); } // the second copy
      if (d.kind === 'rtc') { if (P) { if (!P.direct) P.direct = makeDirect(from); P.direct.handle(d); } return; }
      if (soundHere && Engine.state() !== 'running') paintSound(); // something to hear, but no sound yet
      if (P && Number.isFinite(d.t)) { const lag = Date.now() - d.t; P.skew = P.skew === null ? lag : Math.min(P.skew, lag); }
      if (d.v !== APP_BUILD && !warnedVersion) {
        warnedVersion = true;
        status = (count > 2 ? 'Another device in the room' : 'Your other device') + ' is on a different version of the app. Reload the page on every device so loops sync.';
        $('room-notice').textContent = 'Reload every device in the room so they run the same version.';
        render();
      }
      if (d.kind === 'ready' && index === 0) { shared.clear(); sendRoomState(); sendProject(); } // someone joined: the first one in sends them everything
      else if (d.kind === 'note') {
        const sk = from + d.instrument + d.note;
        if (!Number.isSafeInteger(d.seq) || (lastSeq.get(sk) || 0) >= d.seq) return;
        lastSeq.set(sk, d.seq);
        if (d.action === 'on' && lateBy(d.at, from) > 650) return; // a late hit sounds worse than a missed one
        if (Engine.state() !== 'running' || document.hidden) return;
        // Your partner's live hits can go into your loop. Time in transit is taken off, up to 0.3 s.
        const rec = recordPartner && together && !d.loop && !d.taken;
        const ago = Number.isFinite(d.at) ? Math.min(0.3, Math.max(0, (lateBy(d.at, from) + 50) / 1000)) : 0;
        if (d.instrument === 'drums' && d.action === 'on') {
          const pad = d.note - 36;
          if (app.catalogs.drums.some(k => k.id === d.bank) && pad >= 0 && pad < 16) {
            Engine.drumOn(d.bank, pad, 105);
            if (app.role === 'drums') app.flash(pad, 'remote');
            if (rec) app.looper.noteOn('p' + d.note, { r: 'drums', k: d.bank, n: pad }, ago, 'partner');
          }
        } else if (d.instrument === 'synth' && (app.catalogs.synth.some(s => s.id === d.bank) || /^pack:[A-Za-z0-9-]{1,70}$/.test(String(d.bank)))) {
          // a sound this device doesn't have yet plays as a stand-in while it downloads (see Packs.load)
          if (d.action === 'on') {
            Engine.synthOn(d.bank, d.note, 105, true);
            const i = app.notes.indexOf(d.note); if (app.role === 'synth' && i >= 0) app.flash(i, 'remote', 30); // lit until they let go
            app.flashNote?.(d.note, 30);
            if (rec) app.looper.noteOn('p' + d.note, { r: 'synth', k: d.bank, n: d.note }, ago, 'partner');
          } else if (d.action === 'off') {
            Engine.synthOff(d.note, true);
            const i = app.notes.indexOf(d.note); if (i >= 0) app.flashEnd?.(i);
            app.noteLightOff?.(d.note);
            if (rec) app.looper.noteOff('p' + d.note);
          }
        }
      } else if (d.kind === 'panic') Engine.panic('remote');
      else if (d.kind === 'audio' && typeof d.aid === 'string' && typeof d.data === 'string' && Number.isInteger(d.total) && d.total > 0 && d.total <= 600
        && Number.isInteger(d.idx) && d.idx >= 0 && d.idx < d.total) {
        let r = remoteAudio.get(d.aid);
        if (r && r.pcm) return;
        if (!r || r.total !== d.total) {
          r = { parts: new Array(d.total), got: 0, total: d.total, sr: +d.sr || 48000, pcm: null, buf: null, voices: new Set(), at: Date.now() };
          remoteAudio.set(d.aid, r);
        }
        if (!r.parts[d.idx]) { r.parts[d.idx] = unb64(d.data); r.got++; }
        if (r.got === r.total) {
          const len = r.parts.reduce((a, x) => a + x.length, 0), all = new Uint8Array(len); let o = 0;
          for (const x of r.parts) { all.set(x, o); o += x.length; }
          const i16 = new Int16Array(all.buffer, 0, len >> 1), pcm = new Float32Array(i16.length);
          for (let i = 0; i < i16.length; i++) pcm[i] = i16[i] / 32768;
          r.pcm = pcm; r.parts = null;
          app.looper.fillAudio?.(d.aid, pcm); app.song?.fillAudio?.(d.aid, pcm);
          app.looper.refresh();
          // The loop already cued this audio while it was arriving: join in now at the matching spot, not next bar 1.
          const pend = pendingPlay.get(d.aid), c = Engine.ctx();
          pendingPlay.delete(d.aid);
          if (pend && c && Engine.state() === 'running' && !document.hidden) {
            const buf = remoteBuffer(r);
            if (buf) r.loopV = Engine.bufferAt(buf, c.currentTime + 0.02, pend.offset + (c.currentTime + 0.02 - pend.at), true, true);
          }
        }
      } else if (d.kind === 'audio-play' && typeof d.aid === 'string') {
        const r = remoteAudio.get(d.aid);
        if (!r || !r.pcm) {
          askFor(d.aid);
          const c = Engine.ctx(); if (c) pendingPlay.set(d.aid, { at: c.currentTime, offset: Math.max(0, +d.offset || 0) });
          return;
        }
        pendingPlay.delete(d.aid);
        if (Engine.state() !== 'running' || document.hidden) return;
        const buf = remoteBuffer(r); if (!buf) return;
        const c = Engine.ctx(), dur = buf.duration, target = ((Math.max(0, +d.offset || 0) % dur) + dur) % dur;
        if (Engine.alive(r.loopV)) { // already looping: leave it alone unless it has drifted
          const pos = (((c.currentTime - r.loopV.t0 + r.loopV.off) % dur) + dur) % dur;
          let drift = Math.abs(pos - target); drift = Math.min(drift, dur - drift);
          if (drift < 0.08) { r.drifted = 0; return; }
          if (++r.drifted < 2) return; // one late message isn't drift; jumping would be audible
          r.drifted = 0;
          Engine.stopVoice(r.loopV);
        }
        r.loopV = Engine.bufferAt(buf, c.currentTime + 0.01, target, true, true);
      } else if (d.kind === 'audio-stop') {
        for (const [aid, r] of remoteAudio) if (!d.aid || aid === d.aid) { if (r.loopV) { Engine.stopVoice(r.loopV); r.loopV = null; } }
        if (d.aid) pendingPlay.delete(d.aid); else pendingPlay.clear();
      } else if (d.kind === 'loop-info' && Array.isArray(d.layers)) {
        if (!d.running) for (const r of remoteAudio.values()) if (r.loopV) { Engine.stopVoice(r.loopV); r.loopV = null; }
        theirs = { running: Boolean(d.running), bars: [1, 2, 4, 8].includes(d.bars) ? d.bars : 0, bpm: +d.bpm || 0,
          layers: d.layers.slice(0, 64).filter(l => l && Number.isInteger(l.id)).map(l => ({
            id: l.id, name: String(l.name || 'Layer').slice(0, 60),
            kind: ['drums', 'synth', 'audio'].includes(l.kind) ? l.kind : 'drums', muted: Boolean(l.muted),
            aid: typeof l.aid === 'string' ? l.aid : null,
            ev: Array.isArray(l.ev) ? l.ev.slice(0, 300).filter(e => Array.isArray(e) && e.every(Number.isFinite)) : null })) };
        app.looper.refresh();
      } else if (d.kind === 'loop-mute' && Number.isInteger(d.id)) {
        app.looper.setLayerMuted(d.id, Boolean(d.muted));
      } else if (d.kind === 'audio-want' && typeof d.aid === 'string') {
        const l = app.looper.audioLayers().find(x => x.aid === d.aid) || app.song?.audioList().find(x => x.aid === d.aid);
        if (l) { shared.delete(l.aid); audioShare(l); }
      }
      /* ---- the shared project: one loop and one song for both of you ---- */
      else if (d.kind === 'loop-state' && d.s) { app.looper.applyShared(d.s); if (typeof d.s.name === 'string' && d.s.name) app.library?.setRoomName(d.s.name); }
      else if (d.kind === 'sound-want' && typeof d.id === 'string') sendSound(d.id);
      else if (d.kind === 'sound' && typeof d.id === 'string' && /^user-/.test(d.id) && typeof d.data === 'string' && Number.isInteger(d.total) && d.total > 0 && d.total <= 420
        && Number.isInteger(d.idx) && d.idx >= 0 && d.idx < d.total) {
        let r = soundIn.get(d.id);
        if (!r || r.total !== d.total) { r = { parts: new Array(d.total), got: 0, total: d.total, meta: null }; soundIn.set(d.id, r); }
        if (d.meta && typeof d.meta === 'object') r.meta = d.meta;
        if (!r.parts[d.idx]) { r.parts[d.idx] = unb64(d.data); r.got++; }
        if (r.got === r.total) {
          soundIn.delete(d.id);
          const len = r.parts.reduce((a, x) => a + x.length, 0), all = new Uint8Array(len); let o = 0;
          for (const x of r.parts) { all.set(x, o); o += x.length; }
          Packs.importShared(d.id, r.meta, all.buffer)
            .then(ok => { if (ok) $('room-notice').textContent = 'Your partner’s sound “' + (r.meta?.name || 'sound') + '” is ready on this device.'; })
            .catch(() => { $('room-notice').textContent = 'Your partner’s sound couldn’t be played on this device.'; });
        }
      }
      else if (d.kind === 'chat' && typeof d.text === 'string') app.chat?.got('Player ' + playerNo(from), d.text.slice(0, 400), Number.isFinite(d.beat) ? { beat: Math.max(0, d.beat), text: String(d.where || '').slice(0, 12) } : null);
      else if (d.kind === 'saved' && typeof d.name === 'string' && (d.what === 'loop' || d.what === 'song')) offerSave(d.what, d.name.slice(0, 60));
      else if (d.kind === 'song-state' && d.s) app.song?.applyShared(d.s);
      else if (!together && ['song-go', 'song-stop', 'song-rec', 'loop-go', 'loop-stop', 'rec-count'].includes(d.kind)) return; // on my own time: their play and record don't move mine
      else if (d.kind === 'song-go' && Number.isFinite(d.zero) && Number.isFinite(d.beat)) // they pressed play (or record) in Song: play with them, on the same beat
        app.song?.joinSong({ zero: theirToOurs(d.zero, from), from: Math.max(0, d.beat), bpm: Number.isFinite(d.bpm) && d.bpm >= 40 && d.bpm <= 240 ? d.bpm : null,
          cycle: d.cycle && Number.isFinite(d.cycle.a) && Number.isFinite(d.cycle.b) ? { a: d.cycle.a, b: d.cycle.b } : null });
      else if (d.kind === 'song-stop') app.song?.remoteStop();
      else if (d.kind === 'song-rec') app.song?.remoteRec(Number.isFinite(d.at) ? theirToOurs(d.at, from) : null, String(d.name || '').slice(0, 40));
      else if (d.kind === 'loop-go' && Number.isFinite(d.at)) app.looper.joinAt(theirToOurs(d.at, from)); // their beat 1, on our clock
      else if (d.kind === 'ping' && Number.isFinite(d.p0)) send({ kind: 'pong', to: from || undefined, p0: d.p0, p1: Date.now() });
      else if (d.kind === 'pong' && P && Number.isFinite(d.p0) && Number.isFinite(d.p1)) {
        const now = Date.now(), rtt = now - d.p0;
        if (rtt >= 0) P.lastRtt = P.lastRtt === null ? rtt : Math.round(P.lastRtt * 0.6 + rtt * 0.4);
        if (rtt >= 0 && rtt < P.bestRtt) { P.bestRtt = rtt; P.offset = d.p1 - (d.p0 + rtt / 2); }
        if (dialog.open) render();
      }
      else if (d.kind === 'loop-stop') app.looper.remoteStop();
      else if (d.kind === 'rec-count') app.looper.remoteCount(Number.isFinite(d.at) ? theirToOurs(d.at, from) : null, Math.min(120000, Math.max(0, +d.dur || 0)));
      // The tempo is shared; the metronome stays on the device that turned it on. (Older builds send their
      // metronome as 'transport' or 'request': only the tempo is used.)
      else if ((d.kind === 'tempo' || d.kind === 'transport' || d.kind === 'request') && Number.isFinite(d.bpm) && d.bpm >= 40 && d.bpm <= 240) {
        if (Math.abs(d.bpm - app.metro.tempo()) > 0.01) app.metro.setQuiet(d.bpm);
      }
      else if (d.kind === 'settings') {
        const t = d.tuning || {};
        if (Number.isInteger(t.key) && t.key >= 0 && t.key < 12 && app.scales.has(t.scale) && (t.key !== app.key || t.scale !== app.scale)) {
          app.releaseAll(); app.key = t.key; app.scale = t.scale;
          $('key').value = String(app.key); $('scale').value = app.scale; app.updateOctaves(); app.renderPads(); app.save();
          $('room-notice').textContent = 'Your partner changed the key: everyone’s in ' + ($('key').selectedOptions[0]?.textContent || '') + ' ' + ($('scale').selectedOptions[0]?.textContent || '') + '.';
        }
        if (suggest) { // the joiner takes the other instrument
          suggest = false;
          const other = d.instrument === 'drums' ? 'synth' : 'drums';
          if (other !== app.role) { app.releaseAll(); app.role = other; app.showInstrument(); }
        }
      }
    }

    // A room starts with an empty, shared project: offer to save what's here, then clear it
    const roomDlg = $('room-save-dialog');
    function cleanSlate() {
      const lp = app.looper, loopHas = lp.layers().length > 0, songHas = Boolean(app.song?.hasContent());
      if (!loopHas && !songHas) { app.library?.clearRoomName?.(); return Promise.resolve(true); }
      const unsaved = [lp.dirty() ? (lp.saved() ? 'your changes to “' + lp.saved().name + '”' : 'your loop') : null, app.song?.unsaved() ? 'your song' : null].filter(Boolean);
      const clear = () => { if (lp.state() !== 'stopped') lp.togglePlay(); app.song?.stop(); lp.newLoop(); app.song?.clear(); app.library?.clearRoomName?.(); };
      if (!unsaved.length) { clear(); return Promise.resolve(true); } // everything's saved: just start fresh
      $('room-save-text').textContent = 'A room starts with an empty project you both share. ' + unsaved.join(' and ').replace(/^./, c => c.toUpperCase()) + (unsaved.length > 1 ? ' aren’t' : ' isn’t') + ' saved yet.';
      return new Promise(res => {
        const done = async how => {
          roomDlg.close();
          if (how === 'cancel') return res(false);
          if (how === 'save') {
            try { if (lp.dirty()) await app.library?.saveLoop(); if (app.song?.unsaved()) await app.song.saveNow(); }
            catch (e) { $('room-notice').textContent = e.message || 'Saving didn’t work.'; return res(false); }
            if (lp.dirty()) return res(false); // the save didn't happen (it said why)
          }
          clear(); res(true);
        };
        $('room-save-yes').onclick = () => done('save'); $('room-save-no').onclick = () => done('no');
        $('room-save-cancel').onclick = () => done('cancel'); roomDlg.querySelector('.close').onclick = () => done('cancel');
        roomDlg.showModal();
      });
    }
    async function begin() {
      if (code || !Realtime.configured) return;
      const wasOpen = dialog.open; if (wasOpen) dialog.close();
      // rejoining the room this project already belongs to (a reload) keeps it; any other room starts clean
      if (!(invite && store.get('roomOf', null) === invite) && !(await cleanSlate())) { render(); return; }
      if (code) return;
      if (wasOpen && !dialog.open) dialog.showModal(); // back to the room window, to see the code and who's connected
      code = invite || String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
      suggest = Boolean(invite);
      app.enable();
      try { history.replaceState(null, '', '?room=' + code); } catch {}
      store.set('roomOf', code);
      status = 'Connecting to the room…'; render();
      Realtime.connect(code);
    }
    function leave(message, forget) {
      const prev = code;
      dropAll(); Realtime.disconnect(); code = null; index = -1; count = 0; order = []; transport = null;
      Engine.panic('remote'); Click.stop();
      remoteAudio.clear(); shared.clear(); asked.clear(); pendingPlay.clear(); soundIn.clear(); soundAsked.clear(); soundSent.clear(); theirs = null; warnedVersion = false; app.looper.refresh();
      if (forget) { invite = null; store.set('roomOf', null); try { history.replaceState(null, '', location.pathname); } catch {} }
      else invite = prev || invite;
      status = message; render();
    }
    opener.addEventListener('click', () => { render(); dialog.showModal(); });
    dialog.querySelector('.close').addEventListener('click', () => dialog.close());
    $('partner-start').addEventListener('click', begin);
    function joinCode() {
      const c = $('partner-code-input').value.replace(/\D/g, '');
      if (c.length !== 6) { status = 'Type the 6-digit code shown on your other device.'; render(); return; }
      invite = c; begin();
    }
    $('partner-join-btn').addEventListener('click', joinCode);
    $('partner-code-input').addEventListener('input', e => {
      const v = e.target.value.replace(/\D/g, '').slice(0, 6);
      if (v !== e.target.value) e.target.value = v;
      if (v.length === 6 && !code) joinCode();
    });
    $('partner-code-input').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); joinCode(); } });
    dialog.querySelectorAll('[data-sound]').forEach(b => b.addEventListener('click', () => {
      soundHere = b.dataset.sound === '1'; store.set('soundHere', soundHere); app.enable(); render();
    }));
    dialog.querySelectorAll('[data-recp]').forEach(b => b.addEventListener('click', () => {
      recordPartner = b.dataset.recp === '1'; store.set('recordPartner', recordPartner); render();
    }));
    function setTogether(on) {
      together = on; store.set('playTogether', on); render();
      $('room-notice').textContent = on ? 'Playing together: play, stop and record start for everyone in the room.' : 'On your own time: play and record whenever you like. Your takes still show up for everyone.';
    }
    dialog.querySelectorAll('[data-tog]').forEach(b => b.addEventListener('click', () => setTogether(b.dataset.tog === '1')));
    $('partner-leave').addEventListener('click', () => { leave('', true); dialog.close(); });
    $('partner-url').addEventListener('focus', e => e.target.select());
    $('partner-copy').addEventListener('click', async () => {
      const url = $('partner-url').value;
      try {
        if (navigator.share && matchMedia('(pointer:coarse)').matches) { await navigator.share({ title: 'Collective Jam', text: 'Jam with me: room ' + code, url }); return; }
        await navigator.clipboard.writeText(url); status = 'Room link copied.';
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        $('partner-url').focus(); $('partner-url').select(); status = 'Select and copy the room link.';
      }
      render();
    });
    render();
    if (invite) {
      dialog.showModal();
      if (Realtime.configured) begin(); // opening a ?room= link joins automatically
    }
    return {
      paired, transport: requested, shareSettings,
      tempo(bpm) { if (paired()) send({ kind: 'tempo', bpm }); },
      shared: () => paired(),
      together: () => together, setTogether,
      needSound: () => paintSound(),
      chat(text, at) { if (paired()) send({ kind: 'chat', text, ...(at ? { beat: at.beat, where: at.text } : {}) }); },
      saved(what, name) { if (paired()) send({ kind: 'saved', what, name }); }, // in a room the loop and song are one shared project
      clock: () => { const [id, p] = [...peers][0] || []; return p ? { offset: p.offset, bestRtt: p.bestRtt, skew: p.skew, lastRtt: p.lastRtt, link: p.direct?.state() || 'off', route: p.direct?.route() || '', player: playerNo(id) } : null; },
      players: () => (paired() ? count : code ? 1 : 0),
      loopChanged() { if (!paired()) return; clearTimeout(loopTimer); loopTimer = setTimeout(sendLoop, 250); },
      songChanged() { if (!paired()) return; clearTimeout(songTimer); songTimer = setTimeout(sendSong, 300); },
      loopGo(at) { if (paired() && together) send({ kind: 'loop-go', at }); },
      loopStop() { if (paired() && together) send({ kind: 'loop-stop' }); },
      songGo({ from: beat, ...d }) { if (paired() && together) send({ kind: 'song-go', ...d, beat }); }, // (beat, not "from": that's who sent it)
      songStop() { if (paired() && together) send({ kind: 'song-stop' }); },
      songRec(at, name) { if (paired() && together) send({ kind: 'song-rec', at, name }); },
      recCount(at, dur) { if (paired() && together) send({ kind: 'rec-count', at, dur: Math.round(dur) }); }, // a take's count-in: their screen counts in too
      pcmOf: aid => remoteAudio.get(aid)?.pcm || null,
      note(action, instrument, bank, note, fromLoop) {
        if (!paired() || (instrument === 'drums' && action === 'off')) return; // partner drums play to the end
        // taken: this hit is going into a take here, which reaches the shared loop on its own (so the other side doesn't record it twice)
        send({ kind: 'note', action, instrument, bank, note, seq: ++seq, at: Date.now(), loop: fromLoop ? 1 : undefined,
          taken: paired() && app.looper.capturing?.() ? 1 : undefined });
      },
      silence() { if (paired()) send({ kind: 'panic', seq: ++seq }); },
      audioShare, loopInfo,
      remotePeaks(aid, peaksOf) { const r = remoteAudio.get(aid); if (!r || !r.pcm) return null; return r.peaks || (r.peaks = peaksOf(r.pcm)); },
      theirLoop: () => (paired() ? null : theirs), // shared rooms show one loop, not two
      muteTheirs(id, muted) {
        if (!paired() || !theirs) return;
        send({ kind: 'loop-mute', id, muted });
        const l = theirs.layers.find(x => x.id === id); if (l) { l.muted = muted; app.looper.refresh(); } // show it right away
      },
      audioPlay(l, offset) {
        if (!paired()) return;
        if (!shared.has(l.aid)) audioShare(l);
        send({ kind: 'audio-play', aid: l.aid, offset: +(offset || 0).toFixed(4) });
      },
      audioStop(aid) { if (paired()) send({ kind: 'audio-stop', aid }); }
    };
  })();
}
