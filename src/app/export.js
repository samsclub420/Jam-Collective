import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { LoopLibrary } from '../audio/loop-library.js';
import { app } from './app.js';

/* ================= Export: the loop or the song as a WAV file =================
 * Rendered offline (faster than real time) through the same strips, effects and master as playback,
 * then written as 16-bit stereo WAV at 44.1 kHz: it opens everywhere (Files, AirDrop, any DAW, SoundCloud).
 */
const TAIL = 2.5; // seconds after the last bar, so reverb and delay ring out

export function initExport() {
  const dialog = $('export-dialog'), status = $('export-status'), go = $('export-go');
  let what = 'loop', reps = 4, busy = false;

  const tempoOf = l => (l.tracks.some(t => t.kind === 'audio') && l.audioBpm) || l.bpm || 90;
  // Lay the music out in seconds: [{ start, period, beats, reps, tracks, buffers }]
  function plan(items) {
    const c = Engine.ctx(), out = []; let t = 0.05;
    items.forEach((it, si) => {
      const rec = it.rec, period = 60 / tempoOf(rec), beats = rec.bars * 4, dur = beats * period * it.reps;
      const buffers = new Map();
      for (const tr of rec.tracks) if (tr.kind === 'audio') {
        const pcm = it.audio.get(tr.aid);
        if (pcm instanceof Float32Array && pcm.length) { const b = c.createBuffer(1, pcm.length, tr.sr || c.sampleRate); b.copyToChannel(pcm, 0); buffers.set(tr.aid, b); }
      }
      const solo = rec.tracks.some(x => x.solo);
      const pick = it.sec ? app.song.partTracks(it.sec, rec) : rec.tracks.filter(x => !x.muted && (!solo || x.solo)); // a song part plays what you left on in it
      const tracks = pick.map((x, i) => ({ ...x, ch: 'X' + si + ':' + i }));
      out.push({ start: t, period, beats, reps: it.reps, tracks, buffers, dur, sec: it.sec });
      t += dur;
    });
    return { parts: out, length: t };
  }
  function schedule(p) {
    if (p.parts[0]) Engine.setDelayTime(p.parts[0].period * 0.75);
    for (const part of p.parts) {
      for (const tr of part.tracks) {
        Engine.setStrip(tr.ch, tr.mix || {});
        if (part.sec) Engine.automate(tr.ch, app.song.partEnv(part.sec, part.start, part.dur, tr.name)); // the song's part volume and fades
      }
      const L = part.beats * part.period;
      for (let r = 0; r < part.reps; r++) {
        const rs = part.start + r * L;
        for (const tr of part.tracks) {
          const g = Number.isFinite(tr.vol) ? tr.vol : 1;
          if (tr.kind === 'audio') { const b = part.buffers.get(tr.aid); if (b) Engine.bufferAt(b, rs, 0, false, false, g, tr.ch); continue; }
          for (const e of tr.events) {
            const at = rs + e.b * part.period;
            if (e.r === 'drums') Engine.drumAt(e.k, e.n, 105, at, g, tr.ch);
            else Engine.synthAt(e.k, e.n, 105, at, Math.max(0.05, (e.d ?? 0.5) * part.period), g, tr.ch);
          }
        }
      }
    }
  }
  async function items() {
    if (what === 'loop') {
      const { loop, audio } = await app.looper.snapshot();
      if (!loop.tracks.length) throw new Error('The loop is empty. Record something first.');
      return [{ rec: loop, audio, reps }];
    }
    const out = [];
    for (const s of app.song.sections()) {
      const rec = await LoopLibrary.get(s.loopId); if (!rec) continue;
      out.push({ rec, sec: s, audio: await LoopLibrary.audioOf(rec).catch(() => new Map()), reps: s.reps });
    }
    if (!out.length && !app.song.songTracks().length) throw new Error('The song is empty. Add sections or record in Studio → Song.');
    return out;
  }

  function wav(buf) { // 16-bit PCM, stereo, little-endian
    const ch = [buf.getChannelData(0), buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0)], n = buf.length;
    const out = new DataView(new ArrayBuffer(44 + n * 4)), w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); out.setUint32(4, 36 + n * 4, true); w(8, 'WAVE'); w(12, 'fmt '); out.setUint32(16, 16, true);
    out.setUint16(20, 1, true); out.setUint16(22, 2, true); out.setUint32(24, buf.sampleRate, true); out.setUint32(28, buf.sampleRate * 4, true);
    out.setUint16(32, 4, true); out.setUint16(34, 16, true); w(36, 'data'); out.setUint32(40, n * 4, true);
    let o = 44;
    for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) { const x = Math.max(-1, Math.min(1, ch[c][i])); out.setInt16(o, x < 0 ? x * 32768 : x * 32767, true); o += 2; }
    return new Blob([out.buffer], { type: 'audio/wav' });
  }
  async function deliver(blob, name) {
    const file = new File([blob], name, { type: 'audio/wav' });
    if (matchMedia('(pointer:coarse)').matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return 'shared'; }
      catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
    }
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return 'downloaded';
  }

  async function run() {
    if (busy) return;
    busy = true; go.disabled = true; status.dataset.err = '0';
    try {
      app.song?.stop(); if (app.looper.state() !== 'stopped') app.looper.togglePlay();
      status.textContent = 'Getting ready…';
      const list = await items();
      for (const it of list) for (const t of it.rec.tracks) for (const e of t.events || [])
        if (e.r === 'synth' && typeof e.k === 'string' && e.k.startsWith('pack:')) await app.packs?.load(e.k.slice(5));
      Engine.prepare();
      const p = plan(list);
      // a song also brings the tracks recorded straight through it
      const extra = what === 'song' ? app.song.songTracks() : [];
      for (const t of extra) for (const e of t.events || []) if (e.r === 'synth' && typeof e.k === 'string' && e.k.startsWith('pack:')) await app.packs?.load(e.k.slice(5));
      const songEnd = Math.max(p.length, ...extra.map(t => 0.05 + t.start + (t.kind === 'audio' ? (t.pcm?.length || 0) / (t.sr || 48000) : Math.max(0, ...t.events.map(e => e.t + (e.d || 0.3))))));
      const secs = songEnd + TAIL;
      status.textContent = 'Rendering ' + Math.round(secs) + ' seconds of audio…';
      const t0 = performance.now();
      const buf = await Engine.render(secs, () => {
        if (p.parts.length) schedule(p);
        const c = Engine.ctx();
        for (const t of extra) {
          Engine.setStrip('XT' + t.id, {});
          Engine.automate('XT' + t.id, app.song.trackEnv(t, 0.05 + t.start, app.song.trackDur(t.pcm ? { ...t, len: t.pcm.length } : t)));
          if (t.kind === 'audio' && t.pcm) { const b = c.createBuffer(1, t.pcm.length, t.sr || c.sampleRate); b.copyToChannel(t.pcm, 0); Engine.bufferAt(b, 0.05 + t.start, 0, false, false, t.vol, 'XT' + t.id); }
          else for (const e of t.events || []) {
            const at = 0.05 + t.start + e.t;
            if (e.r === 'drums') Engine.drumAt(e.k, e.n, 105, at, t.vol, 'XT' + t.id);
            else Engine.synthAt(e.k, e.n, 105, at, Math.max(0.05, e.d ?? 0.3), t.vol, 'XT' + t.id);
          }
        }
      });
      const base = (what === 'song' ? 'Song' : (app.looper.saved()?.name || 'Loop')).replace(/[\\/:*?"<>|]+/g, '').trim() || 'Export';
      const name = base + (what === 'loop' ? ' ×' + reps : '') + '.wav';
      const how = await deliver(wav(buf), name);
      const mb = (buf.length * 4 / 1048576).toFixed(1);
      status.textContent = how === 'cancelled' ? 'Export cancelled.'
        : '“' + name + '” · ' + Math.round(secs) + ' s · ' + mb + ' MB · made in ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s' + (how === 'shared' ? '.' : '. It’s in your Downloads.');
    } catch (e) { status.textContent = e.message || 'Exporting didn’t work.'; status.dataset.err = '1'; }
    finally { busy = false; go.disabled = false; }
  }

  function paint() {
    dialog.querySelectorAll('[data-what]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.what === what)));
    dialog.querySelectorAll('[data-reps]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.reps === reps)));
    $('export-reps').hidden = what !== 'loop';
    go.textContent = what === 'loop' ? 'Export loop' : 'Export song';
  }
  dialog.querySelectorAll('[data-what]').forEach(b => b.addEventListener('click', () => { what = b.dataset.what; store.set('exportWhat', what); paint(); }));
  dialog.querySelectorAll('[data-reps]').forEach(b => b.addEventListener('click', () => { reps = +b.dataset.reps; paint(); }));
  go.addEventListener('click', run);
  dialog.querySelector('.close').addEventListener('click', () => dialog.close());
  for (const id of ['export-open', 'song-export']) $(id).addEventListener('click', () => {
    what = id === 'song-export' || app.View.is('song') ? 'song' : 'loop';
    status.textContent = ''; paint(); dialog.showModal();
  });
}
