import { $, store } from '../lib/dom.js';
import { APP_BUILD } from '../config.js';
import { Click } from '../audio/click.js';
import { Engine } from '../audio/engine.js';
import { Realtime } from '../net/realtime.js';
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
    // Two devices' clocks can disagree by seconds. skew = their clock vs ours plus the fastest trip seen,
    // learned from every message, so lateness and shared start times don't depend on matching clocks.
    let skew = null, warnedVersion = false;
    const lateBy = at => Number.isFinite(at) && skew !== null ? Date.now() - at - skew : 0;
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
    function askFor(aid) {
      const r = remoteAudio.get(aid);
      if (r && !r.pcm && Date.now() - r.at < 10000) return; // still arriving
      if (Date.now() - (asked.get(aid) || 0) < 8000) return;
      asked.set(aid, Date.now());
      send({ kind: 'audio-want', aid });
    }
    let recordPartner = store.get('recordPartner', true) !== false;
    const paired = () => Boolean(code) && count === 2 && index >= 0 && index < 2;
    queueMicrotask(() => Engine.onState?.(() => render())); // refresh the hint (and its delay note) once sound starts
    const link = c => { const u = new URL(location.href); u.hash = ''; u.search = '?room=' + c; return u.href; };

    function render() {
      const inRoom = Boolean(code);
      const canInvite = inRoom && index === 0 && count === 1;
      document.body.toggleAttribute('data-partner-active', inRoom);
      opener.dataset.paired = paired() ? 'yes' : 'no';
      const plabel = paired() ? 'Partner connected' : inRoom ? 'Partner · ' + (count === 1 ? 'waiting' : 'connecting') : 'Partner Jam';
      opener.querySelector('.lbl').textContent = plabel; opener.setAttribute('aria-label', plabel);
      $('partner-status').textContent = !Realtime.configured
        ? 'Partner Jam needs a Supabase project. Put your project URL and anon key in SUPABASE_URL and SUPABASE_ANON_KEY at the top of the script. Pads, synth and metronome all work without it.'
        : status || (invite ? 'Join to hear each other’s instruments and the shared metronome.'
          : 'Link your phone and computer, or jam with a friend. Create a room here, then join it on the other device with the code or link.');
      $('partner-join').hidden = !Realtime.configured || inRoom;
      $('partner-device').hidden = !Realtime.configured;
      dialog.querySelectorAll('[data-sound]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.sound === '1') === soundHere)));
      dialog.querySelectorAll('[data-recp]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.recp === '1') === recordPartner)));
      // how late sound reaches your ears on this output (Bluetooth adds a lot); shown only when you'd feel it
      function outputDelay() {
        const c = Engine.ctx(); if (!c) return '';
        const ms = Math.round(((c.outputLatency || 0) + (c.baseLatency || 0)) * 1000);
        return ms >= 60 ? ' · Your speakers or headphones add about ' + ms + ' ms of delay (Bluetooth does this; wired headphones or the built-in speakers react faster).' : '';
      }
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
    const send = d => paired() && Realtime.send({ ...d, v: APP_BUILD, t: Date.now() });
    function shareSettings() { if (index === 0) send({ kind: 'settings', instrument: app.role, tuning: { key: app.key, scale: app.scale, octave: app.octave } }); }
    function sendRoomState() {
      shareSettings();
      send(transport || { kind: 'transport', mode: Click.mode(), bpm: app.metro.tempo(), start: 0 });
    }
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
        reconnecting: 'Connection lost. Rejoining your pair…', error: 'Couldn’t join. Check the Supabase keys and that Realtime is on.'
      }[s] || status;
      if (s !== 'joined') { index = -1; count = 0; }
      render();
    });
    Realtime.onMembers(({ index: i, count: c }) => {
      const was = paired();
      index = i; count = Math.min(c, 2);
      if (i >= 2) { // two players already
        leave('This pair already has two players. You can try again when someone leaves.', false);
        if (!dialog.open) dialog.showModal();
        return;
      }
      if (paired()) {
        status = 'Partner connected. Hits and loops play on both devices.';
        if (!was) {
          Engine.panic('remote'); lastSeq.clear();
          skew = null; warnedVersion = false;
          shared.clear();
          for (const l of app.looper.audioLayers()) audioShare(l);
          lastInfo = ''; app.looper.refresh(); // send our loop's layer list to the new partner
          if (index === 0) sendRoomState(); else send({ kind: 'ready' });
          if (dialog.open) dialog.close();
        }
      } else {
        if (was) { Engine.panic('remote'); transport = null; theirs = null; app.looper.refresh(); }
        status = 'Your partner can open the room link or type the code.';
      }
      render();
    });
    Realtime.onEvent(d => {
      if (!d || typeof d !== 'object' || !paired()) return;
      if (Number.isFinite(d.t)) { const lag = Date.now() - d.t; skew = skew === null ? lag : Math.min(skew, lag); }
      if (d.v !== APP_BUILD && !warnedVersion) {
        warnedVersion = true;
        status = 'Your other device is on a different version of the app. Reload the page on both devices so loops sync.';
        $('room-notice').textContent = 'Reload both devices so they run the same version.';
        render();
      }
      if (d.kind === 'ready' && index === 0) sendRoomState();
      else if (d.kind === 'note') {
        if (!Number.isSafeInteger(d.seq) || (lastSeq.get(d.instrument + d.note) || 0) >= d.seq) return;
        lastSeq.set(d.instrument + d.note, d.seq);
        if (d.action === 'on' && lateBy(d.at) > 650) return; // a late hit sounds worse than a missed one
        if (Engine.state() !== 'running' || document.hidden) return;
        // Your partner's live hits can go into your loop. Time in transit is taken off, up to 0.3 s.
        const rec = recordPartner && !d.loop;
        const ago = Number.isFinite(d.at) ? Math.min(0.3, Math.max(0, (lateBy(d.at) + 50) / 1000)) : 0;
        if (d.instrument === 'drums' && d.action === 'on') {
          const pad = d.note - 36;
          if (app.catalogs.drums.some(k => k.id === d.bank) && pad >= 0 && pad < 16) {
            Engine.drumOn(d.bank, pad, 105);
            if (app.role === 'drums') app.flash(pad, 'remote');
            if (rec) app.looper.noteOn('p' + d.note, { r: 'drums', k: d.bank, n: pad }, ago);
          }
        } else if (d.instrument === 'synth' && app.catalogs.synth.some(s => s.id === d.bank)) {
          if (d.action === 'on') {
            Engine.synthOn(d.bank, d.note, 105, true);
            const i = app.notes.indexOf(d.note); if (app.role === 'synth' && i >= 0) app.flash(i, 'remote');
            if (rec) app.looper.noteOn('p' + d.note, { r: 'synth', k: d.bank, n: d.note }, ago);
          } else if (d.action === 'off') {
            Engine.synthOff(d.note, true);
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
        const l = app.looper.audioLayers().find(x => x.aid === d.aid);
        if (l) { shared.delete(l.aid); audioShare(l); }
      }
      else if (d.kind === 'transport' && index === 1 && ['off', 'count', 'continuous'].includes(d.mode) && Number.isFinite(d.bpm)) {
        transport = d; app.metro.apply(d.mode, d.bpm, d.start ? d.start + (skew || 0) : undefined); // their start time, on our clock
      } else if (d.kind === 'request' && index === 0) lead(d.mode, d.bpm);
      else if (d.kind === 'settings' && index === 1) {
        const t = d.tuning || {};
        if (Number.isInteger(t.key) && t.key >= 0 && t.key < 12 && app.scales.has(t.scale) && Number.isInteger(t.octave) && t.octave >= -2 && t.octave <= 8) {
          app.releaseAll(); app.key = t.key; app.scale = t.scale; app.octave = t.octave;
          $('key').value = String(app.key); $('scale').value = app.scale; app.updateOctaves(); app.renderPads(); app.save();
        }
        if (suggest) { // the joiner takes the other instrument
          suggest = false;
          const other = d.instrument === 'drums' ? 'synth' : 'drums';
          if (other !== app.role) { app.releaseAll(); app.role = other; app.showInstrument(); }
        }
      }
    });

    function begin() {
      if (code || !Realtime.configured) return;
      code = invite || String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
      suggest = Boolean(invite);
      app.enable();
      try { history.replaceState(null, '', '?room=' + code); } catch {}
      status = 'Connecting to the room…'; render();
      Realtime.connect(code);
    }
    function leave(message, forget) {
      const prev = code;
      Realtime.disconnect(); code = null; index = -1; count = 0; transport = null;
      Engine.panic('remote'); Click.stop();
      remoteAudio.clear(); shared.clear(); asked.clear(); pendingPlay.clear(); theirs = null; skew = null; warnedVersion = false; app.looper.refresh();
      if (forget) { invite = null; try { history.replaceState(null, '', location.pathname); } catch {} }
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
      note(action, instrument, bank, note, fromLoop) {
        if (!paired() || (instrument === 'drums' && action === 'off')) return; // partner drums play to the end
        send({ kind: 'note', action, instrument, bank, note, seq: ++seq, at: Date.now(), loop: fromLoop ? 1 : undefined });
      },
      silence() { if (paired()) send({ kind: 'panic', seq: ++seq }); },
      audioShare, loopInfo,
      remotePeaks(aid, peaksOf) { const r = remoteAudio.get(aid); if (!r || !r.pcm) return null; return r.peaks || (r.peaks = peaksOf(r.pcm)); },
      theirLoop: () => theirs,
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
