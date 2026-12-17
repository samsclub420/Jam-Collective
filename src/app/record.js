import { $, store } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { Input } from '../audio/input.js';
import { AMP_PRESETS, AMP_KNOBS } from '../audio/amp.js';
import { app } from './app.js';

/* ---- Record: your own instruments through an audio interface. Level meter, tuner, input choice, what you're recording ---- */
const KINDS = ['Electric guitar', 'Acoustic guitar', 'Bass', 'Vocal', 'Keys', 'Other'];
const NOTE = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

// Pitch of the input in Hz, or 0 when there's no clear note. Normalised autocorrelation, 40 Hz to 1.2 kHz.
export function detect(buf, sr) {
  const n = buf.length >> 1;
  let rms = 0; for (let i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
  if (Math.sqrt(rms / buf.length) < 0.008) return 0;
  const minLag = Math.floor(sr / 1200), maxLag = Math.min(n - 1, Math.floor(sr / 40));
  const nsdf = new Float32Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag + 1; lag++) {
    let r = 0, m = 0;
    for (let i = 0; i < n; i++) { const a = buf[i], b = buf[i + lag]; r += a * b; m += a * a + b * b; }
    nsdf[lag] = m ? 2 * r / m : 0;
  }
  let best = -1, bestLag = 0;
  for (let lag = minLag + 1; lag <= maxLag; lag++) if (nsdf[lag] > best) { best = nsdf[lag]; bestLag = lag; }
  if (best < 0.6) return 0;
  // the first peak close to the best one is the fundamental (later ones are octaves below)
  for (let lag = minLag + 1; lag <= maxLag; lag++) if (nsdf[lag] > nsdf[lag - 1] && nsdf[lag] >= nsdf[lag + 1] && nsdf[lag] >= best * 0.9) { bestLag = lag; break; }
  const a = nsdf[bestLag - 1], b = nsdf[bestLag], c = nsdf[bestLag + 1], d = a - 2 * b + c;
  const shift = d ? 0.5 * (a - c) / d : 0;
  return sr / (bestLag + shift);
}

export function initRecord() {
  app.record = (() => {
    let kind = KINDS.includes(store.get('recKind', 'Electric guitar')) ? store.get('recKind', 'Electric guitar') : 'Electric guitar';
    let raf = 0, held = 0, clipUntil = 0, lastTune = 0, smooth = 0;
    const wave = new Float32Array(4096); // long enough for a bass low E
    const half = new Float32Array(2048);

    const kinds = $('rec-kinds');
    function renderKinds() {
      kinds.replaceChildren(...KINDS.map(k => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'rec-kind'; b.textContent = k;
        b.setAttribute('aria-pressed', String(k === kind));
        b.addEventListener('click', () => { kind = k; store.set('recKind', k); renderKinds(); });
        return b;
      }));
    }
    renderKinds();
    $('rec-take').addEventListener('click', () => { app.enable(); app.looper.recAudio(); });
    document.querySelectorAll('#lv-input [data-chan]').forEach(b => b.addEventListener('click', () => { Input.setChannel(b.dataset.chan); paintInputs(); }));
    function paintInputs() {
      const two = Input.channels() >= 2;
      $('input-chan-row').hidden = !Input.connected();
      document.querySelectorAll('#lv-input [data-chan]').forEach(b => {
        b.disabled = !two && b.dataset.chan !== '1';
        b.setAttribute('aria-pressed', String((two ? Input.channel() : '1') === b.dataset.chan));
      });
    }

    /* ---- the amp: on/off, a sound to start from, knobs, and hearing yourself through it ---- */
    const presetOf = p => Object.keys(AMP_PRESETS).find(k => AMP_KNOBS.every(([n]) => AMP_PRESETS[k][n] === p[n]) && AMP_PRESETS[k].cab === p.cab) || '';
    $('amp-presets').replaceChildren(...Object.entries(AMP_PRESETS).map(([id, pr]) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = pr.name; b.dataset.preset = id;
      b.addEventListener('click', () => { Input.setAmpParams({ ...pr }); if (!Input.amp()) Input.setAmp(true); paintAmp(true); });
      return b;
    }));
    $('amp-knobs').replaceChildren(...AMP_KNOBS.map(([id, name]) => {
      const w = document.createElement('label'); w.className = 'amp-knob';
      const t = document.createElement('span'); t.textContent = name;
      const r = document.createElement('input'); r.type = 'range'; r.min = '0'; r.max = '10'; r.step = '0.5'; r.dataset.knob = id; r.setAttribute('aria-label', 'Amp ' + name);
      const v = document.createElement('b');
      r.addEventListener('input', () => { Input.setAmpParams({ [id]: +r.value }); if (!Input.amp()) Input.setAmp(true); paintAmp(false); });
      w.append(t, r, v); return w;
    }));
    async function hear(on) {
      if (on && !Input.connected()) { $('input-connect').click(); for (let i = 0; i < 60 && !Input.connected(); i++) await new Promise(r => setTimeout(r, 100)); }
      if (on && !Input.connected()) return;
      Engine.unlock(); Input.setMonitor(on); app.looper?.refresh(); paintAmp(false);
    }
    $('amp-on').addEventListener('click', () => {
      const on = !Input.amp(); Input.setAmp(on);
      if (on && !Input.monitoring()) hear(true); // turning the amp on means you want to hear it
      paintAmp(false);
    });
    $('amp-hear').addEventListener('click', () => hear(!Input.monitoring()));
    document.querySelectorAll('#rec-amp [data-amprec]').forEach(b => b.addEventListener('click', () => { Input.setAmpRec(b.dataset.amprec === '1'); paintAmp(false); }));
    function paintAmp(knobs) {
      const p = Input.ampParams(), on = Input.amp(), conn = Input.connected();
      $('rec-amp').classList.toggle('off', !on);
      $('amp-on').textContent = on ? 'Amp on' : 'Amp off'; $('amp-on').setAttribute('aria-pressed', String(on));
      const cur = presetOf(p);
      $('amp-presets').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(on && b.dataset.preset === cur)));
      $('amp-knobs').querySelectorAll('input').forEach(r => {
        if (knobs || document.activeElement !== r) r.value = String(p[r.dataset.knob]);
        r.nextElementSibling.textContent = (+p[r.dataset.knob]).toFixed(1).replace(/\.0$/, '');
      });
      const mon = Input.monitoring() && conn;
      $('amp-hear').textContent = mon ? 'Hearing yourself · tap to stop' : conn ? 'Hear yourself' : 'Connect & hear yourself';
      $('amp-hear').setAttribute('aria-pressed', String(mon));
      document.querySelectorAll('#rec-amp [data-amprec]').forEach(b => { b.setAttribute('aria-pressed', String((b.dataset.amprec === '1') === Input.ampRec())); b.disabled = !on; });
      const c = Engine.ctx(), ms = c && conn ? Math.round(((c.baseLatency || 0) + Input.latency()) * 1000) : 0; // what you hear lags your strings by this much
      $('amp-lat').textContent = mon && ms ? 'about ' + ms + ' ms delay' : '';
      $('amp-tip').textContent = !conn ? 'Connect your input, then turn the amp on to play through it before you record. Use headphones, so the speakers don’t feed back.'
        : mon ? (on ? 'You’re playing through the amp. Pick a sound, shape it with the knobs, then record from Make or Song.' : 'You’re hearing your plain input. Turn the amp on to play through it.')
        : 'Tap Hear yourself to play through ' + (on ? 'the amp' : 'your input') + ' before you record. Use headphones, so the speakers don’t feed back.';
    }
    paintAmp(true);

    function frame(t) {
      raf = requestAnimationFrame(frame);
      const conn = Input.connected();
      // the record button mirrors Studio's audio button, so it shows the count-in and the take
      const ir = $('input-rec'), rt = $('rec-take');
      rt.textContent = ir.textContent === '● Audio' ? '● Record a take' : ir.textContent;
      rt.setAttribute('aria-pressed', ir.getAttribute('aria-pressed'));
      paintInputs();
      if (t - (frame.amp || 0) > 250) { frame.amp = t; paintAmp(false); }
      if (!conn) {
        $('rec-meter-bar').style.width = '0%'; $('rec-db').textContent = '—'; $('rec-clip').hidden = true;
        $('rec-level-tip').textContent = 'Connect your interface below to see its level.';
        $('tuner-note').textContent = '—'; $('tuner-hz').textContent = ''; $('tuner-needle').style.left = '50%';
        return;
      }
      const pk = Input.level(), db = pk > 0 ? 20 * Math.log10(pk) : -100;
      held = Math.max(db, held - 0.6); // falls back slowly so you can read it
      $('rec-meter-bar').style.width = Math.max(0, Math.min(100, (held + 60) / 60 * 100)) + '%';
      $('rec-db').textContent = held > -60 ? Math.round(held) + ' dB' : 'Silent';
      if (pk > 0.89) clipUntil = t + 1500;
      $('rec-clip').hidden = t > clipUntil;
      $('rec-level-tip').textContent = t <= clipUntil ? 'Too loud: turn the gain knob on your interface down until this stops showing.'
        : held < -40 ? 'Very quiet. Play, and turn the gain knob on your interface up, or raise Input boost below.'
        : held < -18 ? 'A little quiet: aim for the loudest playing to reach the gold zone.'
        : 'Good level.';
      if (t - lastTune > 90 && Input.wave(wave)) { // the tuner, about 11 times a second
        lastTune = t;
        for (let i = 0; i < half.length; i++) half[i] = (wave[2 * i] + wave[2 * i + 1]) / 2; // half the rate: a quarter of the work
        const hz = detect(half, Engine.ctx().sampleRate / 2);
        if (!hz) { $('tuner-cents').textContent = 'Play one string at a time.'; return; }
        const m = 69 + 12 * Math.log2(hz / 440), near = Math.round(m), cents = (m - near) * 100;
        smooth = smooth * 0.5 + cents * 0.5;
        $('tuner-note').textContent = NOTE[((near % 12) + 12) % 12] + (Math.floor(near / 12) - 1);
        $('tuner-hz').textContent = hz.toFixed(1) + ' Hz';
        $('tuner-needle').style.left = (50 + Math.max(-50, Math.min(50, smooth))) + '%';
        $('tuner-needle').dataset.ok = String(Math.abs(smooth) < 5);
        $('tuner-cents').textContent = Math.abs(smooth) < 5 ? 'In tune' : smooth < 0 ? Math.round(-smooth) + ' cents flat: tighten' : Math.round(smooth) + ' cents sharp: loosen';
      }
    }
    function onView(on) {
      if (on && !raf) raf = requestAnimationFrame(frame);
      if (!on && raf) { cancelAnimationFrame(raf); raf = 0; }
    }
    return { kind: () => (kind === 'Other' ? 'Audio' : kind), onView };
  })();
}
