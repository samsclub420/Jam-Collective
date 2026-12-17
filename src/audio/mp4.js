/* ================= MP4 (AAC) export =================
 * Encodes a finished AudioBuffer with the browser's own AAC encoder (WebCodecs, faster than real time) and wraps it in
 * an MP4 file. Where there's no such encoder, the browser records it as MP4 instead, which takes as long as the song.
 * Throws with a plain message when this browser can do neither. */
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];

export async function mp4(buf, { kbps = 256, onProgress } = {}) {
  const cfg = { codec: 'mp4a.40.2', sampleRate: buf.sampleRate, numberOfChannels: 2, bitrate: kbps * 1000 };
  let ok = false;
  try { ok = typeof AudioEncoder === 'function' && (await AudioEncoder.isConfigSupported(cfg)).supported; } catch {}
  if (ok) return encode(buf, cfg, onProgress);
  const type = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'].find(t => typeof MediaRecorder === 'function' && MediaRecorder.isTypeSupported(t));
  if (type) return record(buf, type, kbps, onProgress);
  throw new Error('This browser can’t make MP4 files. Pick WAV instead, or export from Safari or Chrome.');
}

async function encode(buf, cfg, onProgress) {
  const frames = []; let desc = null, fail = null;
  const enc = new AudioEncoder({
    output: (c, meta) => { const b = new Uint8Array(c.byteLength); c.copyTo(b); frames.push(b); const d = meta?.decoderConfig?.description; if (d && !desc) desc = new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d.slice(0)); },
    error: e => { fail = e; }
  });
  enc.configure(cfg);
  const N = 1024 * 32, L = buf.getChannelData(0), R = buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0);
  for (let i = 0; i < buf.length && !fail; i += N) {
    const n = Math.min(N, buf.length - i), data = new Float32Array(n * 2); data.set(L.subarray(i, i + n), 0); data.set(R.subarray(i, i + n), n);
    const a = new AudioData({ format: 'f32-planar', sampleRate: buf.sampleRate, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round(i / buf.sampleRate * 1e6), data });
    enc.encode(a); a.close();
    if (enc.encodeQueueSize > 16) { onProgress?.(i / buf.length); while (enc.encodeQueueSize > 8 && !fail) await new Promise(r => setTimeout(r, 4)); }
  }
  if (!fail) await enc.flush(); if (enc.state !== 'closed') enc.close();
  if (fail || !frames.length) throw new Error('Making the MP4 didn’t work. Pick WAV instead.');
  const ri = Math.max(0, RATES.indexOf(buf.sampleRate)); // AAC-LC, stereo, if the encoder didn't say
  return wrap(frames, desc || new Uint8Array([(2 << 3) | (ri >> 1), ((ri & 1) << 7) | (2 << 3)]), buf.sampleRate, cfg.bitrate);
}

// The MP4 box structure around the encoded frames (one audio track, 1024 samples a frame)
function wrap(frames, asc, sr, bitrate) {
  const cat = a => { const n = a.reduce((s, x) => s + x.length, 0), o = new Uint8Array(n); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
  const u32 = (...v) => { const d = new DataView(new ArrayBuffer(v.length * 4)); v.forEach((x, i) => d.setUint32(i * 4, x >>> 0)); return new Uint8Array(d.buffer); };
  const u16 = (...v) => { const d = new DataView(new ArrayBuffer(v.length * 2)); v.forEach((x, i) => d.setUint16(i * 2, x)); return new Uint8Array(d.buffer); };
  const str = s => Uint8Array.from(s, c => c.charCodeAt(0));
  const box = (type, ...parts) => { const b = cat(parts); return cat([u32(b.length + 8), str(type), b]); };
  const D = frames.length * 1024, M = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000], total = frames.reduce((s, f) => s + f.length, 0);
  const tag = (t, b) => cat([new Uint8Array([t, 0x80, 0x80, 0x80, b.length]), b]);
  const esds = box('esds', u32(0), tag(3, cat([u16(1), new Uint8Array([0]), tag(4, cat([new Uint8Array([0x40, 0x15, 0, 0, 0]), u32(bitrate, bitrate), tag(5, asc)])), tag(6, new Uint8Array([2]))])));
  const mp4a = box('mp4a', new Uint8Array(6), u16(1), u32(0, 0), u16(2, 16, 0, 0), u32(sr * 65536), esds);
  const PER = 64, chunks = Math.ceil(frames.length / PER), last = frames.length - (chunks - 1) * PER;
  const ftyp = box('ftyp', str('M4A '), u32(512), str('M4A mp42isom'));
  const moov = base => {
    const offs = []; let o = base; for (let i = 0; i < frames.length; i++) { if (i % PER === 0) offs.push(o); o += frames[i].length; }
    const stsc = chunks > 1 && last !== PER ? u32(0, 2, 1, PER, 1, chunks, last, 1) : u32(0, 1, 1, chunks > 1 ? PER : last, 1);
    const stbl = box('stbl', box('stsd', u32(0, 1), mp4a), box('stts', u32(0, 1, frames.length, 1024)), box('stsc', stsc),
      box('stsz', u32(0, 0, frames.length), u32(...frames.map(f => f.length))), box('stco', u32(0, offs.length), u32(...offs)));
    const minf = box('minf', box('smhd', u32(0, 0)), box('dinf', box('dref', u32(0, 1), box('url ', u32(1)))), stbl);
    const mdia = box('mdia', box('mdhd', u32(0, 0, 0, sr, D), u16(0x55c4, 0)), box('hdlr', u32(0, 0), str('soun'), u32(0, 0, 0), str('Sound\0')), minf);
    const tkhd = box('tkhd', u32(7, 0, 0, 1, 0, D, 0, 0), u16(0, 0, 0x0100, 0), u32(...M, 0, 0));
    return box('moov', box('mvhd', u32(0, 0, 0, sr, D, 0x10000), u16(0x0100, 0), u32(0, 0, ...M, 0, 0, 0, 0, 0, 0, 2)), box('trak', tkhd, mdia));
  };
  const size = moov(0).length; // same length whatever the offsets are
  return new Blob([ftyp, moov(ftyp.length + size + 8), u32(total + 8), str('mdat'), ...frames], { type: 'audio/mp4' });
}

// No encoder: play it, silently, into the browser's own MP4 recorder (takes as long as the song)
async function record(buf, type, kbps, onProgress) {
  const c = new AudioContext({ sampleRate: buf.sampleRate });
  try {
    await c.resume(); const dest = c.createMediaStreamDestination(), src = c.createBufferSource(), parts = []; src.buffer = buf; src.connect(dest);
    const r = new MediaRecorder(dest.stream, { mimeType: type, audioBitsPerSecond: kbps * 1000 });
    r.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
    const done = new Promise((res, rej) => { r.onstop = res; r.onerror = () => rej(new Error('Making the MP4 didn’t work. Pick WAV instead.')); });
    r.start(1000); src.start(); const t0 = c.currentTime, tm = setInterval(() => onProgress?.((c.currentTime - t0) / buf.duration, true), 500);
    src.onended = () => { clearInterval(tm); setTimeout(() => r.state !== 'inactive' && r.stop(), 150); };
    await done; clearInterval(tm); return new Blob(parts, { type: 'audio/mp4' });
  } finally { c.close(); }
}
