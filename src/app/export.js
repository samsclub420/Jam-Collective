import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { LoopLibrary } from '../audio/loop-library.js';
import { app } from './app.js';
import { stretch } from '../audio/stretch.js';
import { master, MASTER_PRESETS } from '../audio/master.js';
import { mp4 } from '../audio/mp4.js';
import { writeMidi } from '../audio/midi-file.js';

/* ================= Export: the loop or the song as a WAV file =================
 * Rendered offline (faster than real time) through the same strips, effects and master as playback,
 * then written as a 16 or 24-bit stereo WAV at 44.1 kHz: it opens everywhere (Files, AirDrop, any DAW, SoundCloud).
 */
const TAIL = 2.5; // seconds after the last bar, so reverb and delay ring out

export function initExport() {
  const dialog = $('export-dialog'), status = $('export-status'), go = $('export-go');
  let part = false; // song: only the looped section
  let what = 'loop', reps = 4, busy = false, files = store.get('exportFiles', 'mix') === 'stems' ? 'stems' : 'mix';
  let fmt = ['wav24', 'mp4', 'mid'].includes(store.get('exportFmt', 'wav')) ? store.get('exportFmt') : 'wav';
  let preset = MASTER_PRESETS[store.get('exportMaster', 'stream')] ? store.get('exportMaster', 'stream') : 'stream', amount = +store.get('exportAmount', 1) || 1;

  const tempoOf = l => l.bpm || l.audioBpm || 90; // the loop's tempo now (recordings are fitted to it, as when it plays)
  // Lay the music out in seconds: [{ start, period, beats, reps, tracks, buffers }]
  function plan(items) {
    const c = Engine.ctx(), out = []; let t = 0.05;
    items.forEach((it, si) => {
      const rec = it.rec, period = 60 / tempoOf(rec), beats = rec.bars * 4, dur = beats * period * it.reps;
      const buffers = new Map();
      for (const tr of rec.tracks) if (tr.kind === 'audio') {
        let pcm = it.audio.get(tr.aid);
        if (!(pcm instanceof Float32Array) || !pcm.length) continue;
        const own = tr.bpm > 0 ? tr.bpm : rec.audioBpm || tempoOf(rec), f = own / tempoOf(rec); // recorded at another tempo: stretched, like playback
        if (Math.abs(f - 1) >= 0.002) pcm = stretch(pcm, tr.sr || c.sampleRate, f);
        const b = c.createBuffer(1, pcm.length, tr.sr || c.sampleRate); b.copyToChannel(pcm, 0); buffers.set(tr.aid, b);
      }
      const solo = rec.tracks.some(x => x.solo);
      const pick = rec.tracks.filter(x => !x.muted && (!solo || x.solo));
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
        
      }
      const L = part.beats * part.period;
      for (let r = 0; r < part.reps; r++) {
        const rs = part.start + r * L;
        for (const tr of part.tracks) {
          const g = Number.isFinite(tr.vol) ? tr.vol : 1;
          const T = ([1, 2, 4, 8].includes(tr.bars) && tr.bars * 4 < part.beats ? tr.bars * 4 : part.beats) * part.period; // shorter tracks repeat
          if (tr.kind === 'audio') { const b = part.buffers.get(tr.aid); if (b) for (let o = 0; o < L - 1e-6; o += T) Engine.bufferAt(b, rs + o, 0, false, false, g, tr.ch); continue; }
          for (let o = 0; o < L - 1e-6; o += T) for (const e of tr.events) {
            const at = rs + o + e.b * part.period;
            if (e.r === 'drums') Engine.drumAt(e.k, e.n, e.v || 105, at, g, tr.ch);
            else Engine.synthAt(e.k, e.n, e.v || 105, at, Math.max(0.05, (e.d ?? 0.5) * part.period), g, tr.ch);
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
    if (app.song.empty()) throw new Error('The song is empty. Add a loop or record in Song.');
    return []; // the song schedules itself
  }

  const ext = () => (fmt === 'wav24' ? 'wav' : fmt);
  function wav(buf, bits = 16) { // PCM, stereo, little-endian
    const ch = [buf.getChannelData(0), buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0)], n = buf.length, B = bits / 4; // bytes for one moment, both sides
    const out = new DataView(new ArrayBuffer(44 + n * B)), w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); out.setUint32(4, 36 + n * B, true); w(8, 'WAVE'); w(12, 'fmt '); out.setUint32(16, 16, true);
    out.setUint16(20, 1, true); out.setUint16(22, 2, true); out.setUint32(24, buf.sampleRate, true); out.setUint32(28, buf.sampleRate * B, true);
    out.setUint16(32, B, true); out.setUint16(34, bits, true); w(36, 'data'); out.setUint32(40, n * B, true);
    let o = 44;
    for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) { const x = Math.max(-1, Math.min(1, ch[c][i])); if (bits === 24) { const v = Math.round(x * 8388607); out.setUint16(o, v & 0xffff, true); out.setInt8(o + 2, v >> 16); o += 3; continue; } out.setInt16(o, x < 0 ? x * 32768 : x * 32767, true); o += 2; }
    return new Blob([out.buffer], { type: 'audio/wav' });
  }
  // just the looped section of the song, cut exactly to length so it loops cleanly (4 ms fades keep the ends from clicking)
  function cutTo(buf, sec) {
    const sr = buf.sampleRate, i0 = Math.round((0.05 + sec.a) * sr), n = Math.min(buf.length - i0, Math.round((sec.b - sec.a) * sr)), out = Engine.ctx().createBuffer(buf.numberOfChannels, n, sr), E = Math.round(sr * 0.004);
    for (let c = 0; c < buf.numberOfChannels; c++) { const x = buf.getChannelData(c).slice(i0, i0 + n); for (let i = 0; i < E; i++) { x[i] *= i / E; x[n - 1 - i] *= i / E; } out.copyToChannel(x, c); }
    return out;
  }
  // the finished audio as a file in the chosen format (label: what's being made, while it works)
  const toFile = (b, label) => (ext() === 'wav' ? wav(b, fmt === 'wav24' ? 24 : 16) : mp4(b, { onProgress: (p, slow) => { status.textContent = label + ' ' + Math.round(Math.min(1, p) * 100) + '%' + (slow ? ' (this browser needs the song’s full length)' : ''); } }));
  // A zip that only stores (WAVs don't shrink much): every stem in one download
  function zip(list) { // [{ name, bytes: Uint8Array }]
    const crcT = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcT[i] = c >>> 0; }
    const crc = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = crcT[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
    const enc = new TextEncoder(), parts = [], cen = []; let off = 0;
    for (const f of list) {
      const nm = enc.encode(f.name), c = crc(f.bytes), h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint32(14, c, true); h.setUint32(18, f.bytes.length, true); h.setUint32(22, f.bytes.length, true); h.setUint16(26, nm.length, true);
      parts.push(h.buffer, nm, f.bytes);
      const d = new DataView(new ArrayBuffer(46)); d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); d.setUint16(6, 20, true); d.setUint16(8, 0x0800, true); d.setUint32(16, c, true); d.setUint32(20, f.bytes.length, true); d.setUint32(24, f.bytes.length, true); d.setUint16(28, nm.length, true); d.setUint32(42, off, true);
      cen.push(d.buffer, nm); off += 30 + nm.length + f.bytes.length;
    }
    const size = cen.reduce((a, x) => a + x.byteLength, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, list.length, true); e.setUint16(10, list.length, true); e.setUint32(12, size, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...cen, e.buffer], { type: 'application/zip' });
  }
  async function deliver(blob, name) {
    const file = new File([blob], name, { type: blob.type || 'audio/wav' });
    if (matchMedia('(pointer:coarse)').matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return 'shared'; }
      catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
    }
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return 'downloaded';
  }

  // The whole song, mixed and mastered the way Export is set, for a share link
  app.mixdown = async say => {
    app.song.stop(); if (app.looper.state() !== 'stopped') app.looper.togglePlay();
    await Engine.unlock(); Engine.prepare(); await app.song.prepare();
    let buf = await Engine.render(0.05 + app.song.length() + TAIL, () => app.song.renderAll(0.05));
    if (preset !== 'none') { say?.('Mastering (' + MASTER_PRESETS[preset].name + ')…'); await new Promise(x => setTimeout(x, 20)); buf = (await master(buf, preset, amount)).buf; }
    return buf;
  };
  async function run() {
    if (busy) return;
    busy = true; go.disabled = true; status.dataset.err = '0';
    try {
      app.song?.stop(); if (app.looper.state() !== 'stopped') app.looper.togglePlay();
      if (fmt === 'mid') { // just the notes: nothing to render
        const typed0 = $('studio-name')?.value?.trim(), nm = ((what === 'song' ? app.song.title?.() : typed0 || app.looper.saved()?.name) || (what === 'song' ? 'Song' : 'Loop')).replace(/[\\/:*?"<>|]+/g, '').trim(), it = what === 'song' ? app.song.midiTracks() : (await app.looper.snapshot()).loop;
        const tr = what === 'song' ? it.tracks : it.tracks.filter(t => t.events?.length).map(t => ({ name: t.name, drums: t.events[0].r === 'drums', events: t.events }));
        if (!tr.length) throw new Error('There are no notes to export: recordings can’t become MIDI (open ♪ Notes on one and use → Notes track first).');
        const how = await deliver(writeMidi(tr, it.bpm, it.meter || 4), nm + '.mid'); status.textContent = how === 'cancelled' ? 'Export cancelled.' : '“' + nm + '.mid” · ' + tr.length + (tr.length === 1 ? ' track' : ' tracks') + (how === 'shared' ? '.' : '. It’s in your Downloads.'); return;
      }
      status.textContent = 'Getting ready…';
      const list = await items();
      for (const it of list) for (const t of it.rec.tracks) for (const e of t.events || [])
        if (e.r === 'synth' && typeof e.k === 'string' && e.k.startsWith('pack:')) await app.packs?.load(e.k.slice(5));
      Engine.prepare();
      const p = plan(list);
      if (what === 'song') await app.song.prepare();
      const sec = what === 'song' && part ? app.song.section() : null, songEnd = what === 'song' ? 0.05 + Math.max(app.song.length(), sec ? sec.b : 0) : p.length;
      const secs = songEnd + TAIL;
      const t0 = performance.now();
      const typed = $('studio-name')?.value?.trim();
      const base = (what === 'song' ? (app.song.title?.() || 'Song') : (typed || app.looper.saved()?.name || 'Loop')).replace(/[\\/:*?"<>|]+/g, '').trim() || 'Export';
      if (what === 'song' && files === 'stems') { // every track on its own, all the same length, so they line up anywhere
        const stems = app.song.stems(), out = [];
        for (let i = 0; i < stems.length; i++) {
          status.textContent = 'Rendering stem ' + (i + 1) + ' of ' + stems.length + ': ' + stems[i].name + '…';
          let b = await Engine.render(secs, () => stems[i].render(0.05)); if (sec) b = cutTo(b, sec);
          out.push({ name: String(i + 1).padStart(2, '0') + ' ' + stems[i].name.replace(/[\\/:*?"<>|]+/g, '') + '.' + ext(), bytes: new Uint8Array(await (await toFile(b, 'Stem ' + (i + 1) + ' of ' + stems.length + '…')).arrayBuffer()) });
        }
        const how = await deliver(zip(out), base + ' stems.zip');
        status.textContent = how === 'cancelled' ? 'Export cancelled.' : out.length + ' stems · made in ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s' + (how === 'shared' ? '.' : '. The zip is in your Downloads.');
        return;
      }
      status.textContent = 'Rendering ' + Math.round(secs) + ' seconds of audio…';
      let buf = await Engine.render(secs, () => {
        if (what === 'song') return app.song.renderAll(0.05);
        if (p.parts.length) schedule(p);
      });
      if (sec) buf = cutTo(buf, sec);
      let loud = '';
      if (preset !== 'none') {
        status.textContent = 'Mastering (' + MASTER_PRESETS[preset].name + ')…'; await new Promise(x => setTimeout(x, 20));
        const m = await master(buf, preset, amount); buf = m.buf; loud = ' · ' + m.after.toFixed(1) + ' LUFS (your mix was ' + (Number.isFinite(m.before) ? m.before.toFixed(1) : 'silent') + ')';
      }
      const name = base + (what === 'loop' ? ' ×' + reps : sec ? ' section' : '') + '.' + ext();
      if (fmt === 'mp4') status.textContent = 'Making the MP4…';
      const file = await toFile(buf, 'Making the MP4…'), how = await deliver(file, name);
      const mb = (file.size / 1048576).toFixed(file.size < 1048576 ? 2 : 1);
      status.textContent = how === 'cancelled' ? 'Export cancelled.'
        : '“' + name + '” · ' + Math.round(buf.duration) + ' s · ' + mb + ' MB' + loud + ' · made in ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s' + (how === 'shared' ? '.' : '. It’s in your Downloads.');
    } catch (e) { status.textContent = e.message || 'Exporting didn’t work.'; status.dataset.err = '1'; }
    finally { busy = false; go.disabled = false; }
  }

  function paint() {
    dialog.querySelectorAll('[data-what]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.what === what)));
    dialog.querySelectorAll('[data-reps]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.reps === reps)));
    $('export-reps').hidden = what !== 'loop' || fmt === 'mid';
    const stems = what === 'song' && files === 'stems', sc = what === 'song' && fmt !== 'mid' ? app.song.section() : null;
    $('export-part-row').hidden = !sc; if (!sc) part = false; dialog.querySelectorAll('[data-part]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.part === '1') === part)));
    dialog.querySelectorAll('[data-fmt]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.fmt === fmt)));
    const mid = fmt === 'mid'; $('export-files-row').hidden = what !== 'song' || mid;
    dialog.querySelectorAll('[data-files]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.files === files)));
    $('export-master-row').hidden = stems || mid; $('export-amount-row').hidden = stems || mid || preset === 'none';
    const box = $('export-masters');
    if (!box.children.length) for (const [id, x] of Object.entries(MASTER_PRESETS)) { const b = document.createElement('button'); b.type = 'button'; b.className = 'action'; b.dataset.master = id; b.textContent = x.name; b.addEventListener('click', () => { preset = id; store.set('exportMaster', id); paint(); }); box.append(b); }
    box.querySelectorAll('[data-master]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.master === preset)));
    $('export-amount').value = String(amount); $('export-amount-n').textContent = Math.round(amount * 100) + '%';
    $('export-master-note').textContent = mid ? 'Every keys, bass and drum part as notes, one track each. Recordings aren’t included.' : stems ? 'Stems come out unmastered, at the same length, so they line up in any app.'
      : { none: 'Your mix exactly as it plays.', clean: 'A light polish at a comfortable loudness.', warm: 'A little more low end and body.', bright: 'More air and sparkle.', loud: 'As loud as modern pop and hip-hop. It trades some punch for volume.', stream: 'The level Spotify, YouTube and Apple Music play at, so they won’t turn it down.' }[preset];
    go.textContent = what === 'loop' ? 'Export loop' : stems ? 'Export stems' : 'Export song';
  }
  dialog.querySelectorAll('[data-what]').forEach(b => b.addEventListener('click', () => { what = b.dataset.what; store.set('exportWhat', what); paint(); }));
  dialog.querySelectorAll('[data-reps]').forEach(b => b.addEventListener('click', () => { reps = +b.dataset.reps; paint(); }));
  dialog.querySelectorAll('[data-fmt]').forEach(b => b.addEventListener('click', () => { fmt = b.dataset.fmt; store.set('exportFmt', fmt); paint(); }));
  dialog.querySelectorAll('[data-files]').forEach(b => b.addEventListener('click', () => { files = b.dataset.files; store.set('exportFiles', files); paint(); }));
  $('export-amount').addEventListener('input', () => { amount = +$('export-amount').value; store.set('exportAmount', amount); $('export-amount-n').textContent = Math.round(amount * 100) + '%'; });
  dialog.querySelectorAll('[data-part]').forEach(b => b.addEventListener('click', () => { part = b.dataset.part === '1'; paint(); }));
  go.addEventListener('click', run);
  dialog.querySelector('.close').addEventListener('click', () => dialog.close());
  for (const id of ['export-open', 'song-export']) $(id).addEventListener('click', () => {
    what = id === 'song-export' || app.View.is('song') ? 'song' : 'loop';
    status.textContent = ''; paint(); dialog.showModal();
  });
}
