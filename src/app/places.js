import { $, store } from '../lib/dom.js';
import { askYes } from '../lib/ask.js';
import { Engine } from '../audio/engine.js';
import { Packs } from '../audio/packs.js';
import { app } from './app.js';

/* ---- Sounds (the instruments on this device) and Mixer (the loop's tracks as channel strips) ---- */
export function initPlaces() {
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

  app.packs = Packs;
  app.sounds = (() => {
    const list = $('sounds-list'), file = $('sound-file');
    const busy = new Map(); // pack id -> progress 0..1 while downloading
    let installed = [], catalog = [], note = '';
    const mb = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
    const say = (msg, err) => { note = msg; const p = $('sounds-status'); p.textContent = msg; p.dataset.err = err ? '1' : '0'; };

    function row({ mark, role, name, sub, action, onAction, current, extra }) {
      const item = el('div', 'sound-item'); item.setAttribute('aria-current', String(Boolean(current)));
      const m = el('span', 'sound-mark', mark); m.dataset.role = role; m.setAttribute('aria-hidden', 'true');
      const text = el('span', 'sound-text'); text.append(el('b', null, name), el('small', null, sub));
      item.append(m, text);
      if (extra) item.append(extra);
      if (action) {
        const b = el('button', 'sound-go', action); b.type = 'button'; b.setAttribute('aria-label', action + ' ' + name);
        if (onAction) b.addEventListener('click', onAction); else b.disabled = true;
        item.append(b);
      }
      return item;
    }
    const isCurrent = (role, id) => app.role === role && app.currentSound().id === id;
    const play = (role, id) => () => { app.selectSound(role, id); app.View.show('pads'); };
    function removeBtn(p) {
      const b = el('button', 'sound-remove', 'Remove'); b.type = 'button'; b.setAttribute('aria-label', 'Remove ' + p.name);
      b.addEventListener('click', async () => {
        if (!(await askYes('Remove “' + p.name + '” from this device? ' + (p.kind === 'user' ? 'You can import it again from the file.' : 'You can get it again any time.'), { yes: 'Remove', danger: true }))) return;
        if (app.currentSound().id === 'pack:' + p.id) app.selectSound('synth', app.catalogs.synth[0].id);
        await Packs.remove(p.id); say('Removed “' + p.name + '”.');
      });
      return b;
    }
    async function get(c) {
      if (busy.has(c.id)) return;
      busy.set(c.id, 0); render();
      try {
        await Packs.install(c.id, f => { busy.set(c.id, f); const el2 = list.querySelector('[data-get="' + c.id + '"]'); if (el2) el2.textContent = Math.round(f * 100) + '%'; });
        say('“' + c.name + '” is on this device. Tap Play to try it.');
      } catch (e) { say(e.message || 'Downloading didn’t work.', true); }
      finally { busy.delete(c.id); render(); }
    }

    function render() {
      const out = [];
      out.push(el('h3', 'sounds-group', 'On this device'));
      for (const s of app.catalogs.drums)
        out.push(row({ mark: s.name[0], role: 'drums', name: s.name, sub: 'Drum kit · Built in', action: isCurrent('drums', s.id) ? 'Playing' : 'Play', current: isCurrent('drums', s.id), onAction: play('drums', s.id) }));
      for (const bass of [true, false]) for (const s of app.catalogs.synth) if (!s.pack && (s.family === 'bass') === bass)
        out.push(row({ mark: s.name[0], role: 'synth', name: s.name, sub: (bass ? 'Bass' : 'Synth') + ' · Built in', action: isCurrent('synth', s.id) ? 'Playing' : 'Play', current: isCurrent('synth', s.id), onAction: play('synth', s.id) }));
      for (const p of installed.filter(p => p.kind === 'pack'))
        out.push(row({ mark: p.name[0], role: 'pack', name: p.name, sub: p.category + ' · ' + mb(p.size), extra: removeBtn(p),
          action: isCurrent('synth', 'pack:' + p.id) ? 'Playing' : 'Play', current: isCurrent('synth', 'pack:' + p.id), onAction: play('synth', 'pack:' + p.id) }));

      const more = catalog.filter(c => !installed.some(p => p.id === c.id));
      const cats = [...new Set(more.map(c => c.category))];
      for (const cat of cats) {
        out.push(el('h3', 'sounds-group', 'Get · ' + cat));
        for (const c of more.filter(x => x.category === cat)) {
          const r = row({ mark: c.name[0], role: 'pack', name: c.name, sub: c.category + ' · ' + mb(c.size) + (c.about ? ' · ' + c.about : ''),
            action: busy.has(c.id) ? Math.round(busy.get(c.id) * 100) + '%' : 'Get', onAction: busy.has(c.id) ? null : () => get(c) });
          r.querySelector('.sound-go').dataset.get = c.id; r.querySelector('.sound-go').classList.add('get');
          out.push(r);
        }
      }

      out.push(el('h3', 'sounds-group', 'Your sounds'));
      for (const p of installed.filter(p => p.kind === 'user'))
        out.push(row({ mark: p.name[0], role: 'user', name: p.name, sub: 'From a recording · ' + mb(p.size), extra: removeBtn(p),
          action: isCurrent('synth', 'pack:' + p.id) ? 'Playing' : 'Play', current: isCurrent('synth', 'pack:' + p.id), onAction: play('synth', 'pack:' + p.id) }));
      const imp = el('button', 'sound-import', 'Import a sound…'); imp.type = 'button';
      imp.addEventListener('click', () => { file.value = ''; file.click(); });
      out.push(el('p', 'note-small', 'Any recording works: a voice, a guitar note, a found sound. It plays at C on the middle of the keyboard and follows the key you pick.'), imp);

      const credits = [...new Set(installed.filter(p => p.credit).map(p => p.credit))];
      if (credits.length) { out.push(el('h3', 'sounds-group', 'Credits')); for (const c of credits) out.push(el('p', 'note-small', c)); }
      list.replaceChildren(...out);
      $('sounds-status').textContent = note;
    }
    async function refresh() {
      try { installed = await Packs.installed(); } catch { installed = []; say('Sounds can’t be stored in this browser' + (navigator.userAgent.includes('Safari') ? ' in private browsing.' : '.'), true); }
      app.setPackSounds(installed);
      if (app.View.is('sounds')) render();
    }
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0]; if (!f) return;
      say('Adding “' + f.name + '”…');
      try { const p = await Packs.importFile(f); say('Added “' + p.name + '”. Tap Play to try it.'); }
      catch (e) { say(e.message || 'That sound couldn’t be added.', true); }
    });
    Packs.onChange(refresh);
    Packs.catalog().then(c => { catalog = c; if (app.View.is('sounds')) render(); });
    refresh();
    return { render: () => { render(); Packs.catalog().then(c => { if (c.length !== catalog.length) { catalog = c; render(); } }); } };
  })();

  app.mixer = (() => {
    const box = $('mixer-strips');
    const saved = store.get('master', {}) || {};
    const mst = { vol: Number.isFinite(saved.vol) ? saved.vol : 1, rev: Number.isFinite(saved.rev) ? saved.rev : 1, dly: Number.isFinite(saved.dly) ? saved.dly : 1 };
    Engine.setMaster(mst);
    let raf = 0;
    const holds = new Map();
    const dbOfFader = v => (v <= 0.001 ? '−∞ dB' : (40 * Math.log10(v) >= -0.05 ? '0.0' : (40 * Math.log10(v)).toFixed(1).replace('-', '−')) + ' dB');
    const panText = p => (Math.abs(p) < 0.02 ? 'Centre' : (p < 0 ? 'L ' : 'R ') + Math.round(Math.abs(p) * 100));
    const dbText = v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1) + ' dB';
    const pct = v => Math.round(v * 100) + '%';

    // one labelled slider with its value written beside it
    function knob(label, min, max, step, value, fmt, onInput, onChange) {
      const row = el('label', 'mx-row'), name = el('span', 'mx-label', label), val = el('span', 'mx-val', fmt(value));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step; r.value = String(value);
      r.setAttribute('aria-label', label);
      r.addEventListener('input', () => { val.textContent = fmt(+r.value); onInput(+r.value); });
      r.addEventListener('change', () => onChange(+r.value));
      r.addEventListener('dblclick', () => { const d = label === 'Pan' || /Low|Mid|High/.test(label) ? 0 : null; if (d == null) return; r.value = '0'; val.textContent = fmt(0); onInput(0); onChange(0); }); // double-click resets
      row.append(name, r, val);
      return row;
    }
    function fader(value, onInput, onChange, label) {
      const wrap = el('div', 'mx-fader');
      const meter = el('div', 'mx-meter'); meter.append(el('i'));
      const r = el('input'); r.type = 'range'; r.min = '0'; r.max = '1'; r.step = '0.005'; r.value = String(value); r.className = 'fader';
      r.setAttribute('aria-label', label);
      const val = el('b', 'mx-fval', dbOfFader(value)), peak = el('small', 'mx-peak', '—');
      r.addEventListener('input', () => { val.textContent = dbOfFader(+r.value); onInput(+r.value); });
      r.addEventListener('change', () => onChange(+r.value));
      const well = el('div', 'fader-well'); well.append(r);
      wrap.append(well, meter);
      return { wrap, val, peak, meter };
    }

    // One track's channel strip: used by the Mixer and by the channel pop-up in Studio
    function buildStrip(l, n) {
        const lp = app.looper;
        const kind = l.kind || l.events?.[0]?.r || 'drums', m = l.mix || Engine.mixDefaults(), ch = lp.channelOf(l);
        const st = el('section', 'strip'); st.dataset.kind = kind; st.dataset.ch = ch;
        st.setAttribute('aria-label', 'Track ' + (n + 1) + ', ' + l.name);
        if (!lp.audibleLayer(l)) st.classList.add('off');
        const head = el('div', 'strip-name'); head.append(el('b', null, l.name), el('small', null, 'Track ' + (n + 1) + ' · ' + (kind === 'audio' ? 'Audio' : kind === 'drums' ? 'Drums' : 'Keys')));
        const set = (k, save) => v => lp.setLayerMix(l.id, { [k]: v }, save);
        const pan = knob('Pan', -1, 1, 0.01, m.pan, panText, set('pan'), set('pan', true));
        const eq = el('div', 'mx-group'); eq.append(el('span', 'mx-title', 'EQ'),
          knob('Low', -12, 12, 0.5, m.low, dbText, set('low'), set('low', true)),
          knob('Mid', -12, 12, 0.5, m.mid, dbText, set('mid'), set('mid', true)),
          knob('High', -12, 12, 0.5, m.high, dbText, set('high'), set('high', true)));
        const comp = el('button', 'mx-comp', 'Compressor'); comp.type = 'button'; comp.setAttribute('aria-pressed', String(Boolean(m.comp)));
        comp.title = 'Evens out loud and soft moments';
        comp.addEventListener('click', () => { const on = comp.getAttribute('aria-pressed') !== 'true'; comp.setAttribute('aria-pressed', String(on)); lp.setLayerMix(l.id, { comp: on }, true); });
        const fxg = el('div', 'mx-group'); fxg.append(el('span', 'mx-title', 'Effects'), comp,
          knob('Reverb', 0, 1, 0.01, m.rev, pct, set('rev'), set('rev', true)),
          knob('Delay', 0, 1, 0.01, m.dly, pct, set('dly'), set('dly', true)));
        const f = fader(l.vol ?? 1, v => lp.setLayerVol(l.id, v, false), v => lp.setLayerVol(l.id, v, true), 'Volume of ' + l.name);
        const btns = el('div', 'strip-btns');
        const mb = el('button', 'strip-m', 'M'); mb.type = 'button'; mb.setAttribute('aria-pressed', String(Boolean(l.muted)));
        mb.setAttribute('aria-label', (l.muted ? 'Unmute ' : 'Mute ') + l.name); mb.addEventListener('click', () => lp.setLayerMuted(l.id, !l.muted));
        const sb = el('button', 'strip-s', 'S'); sb.type = 'button'; sb.setAttribute('aria-pressed', String(Boolean(l.solo)));
        sb.setAttribute('aria-label', 'Solo ' + l.name); sb.addEventListener('click', () => lp.setLayerSolo(l.id));
        btns.append(mb, sb);
        const readout = el('div', 'mx-readout'); readout.append(f.val, f.peak);
        st.append(head, pan, eq, fxg, readout, f.wrap, btns);
        return st;
    }
    function render() {
      const lp = app.looper; if (!lp) return;
      const layers = lp.layers(), out = [];
      layers.forEach((l, n) => out.push(buildStrip(l, n)));
      if ($('channel-dialog').open) renderChannel();
      if (!layers.length) out.push(el('p', 'page-lede mx-empty', 'Your loop has no tracks yet. Record something in Make, then mix it here.'));
      // the master strip: everything you hear
      const ms = el('section', 'strip master'); ms.dataset.ch = 'master'; ms.setAttribute('aria-label', 'Master');
      const mh = el('div', 'strip-name'); mh.append(el('b', null, 'Master'), el('small', null, 'Everything you hear'));
      const save = () => store.set('master', mst);
      const fxr = el('div', 'mx-group'); fxr.append(el('span', 'mx-title', 'Effect returns'),
        knob('Reverb', 0, 1.5, 0.01, mst.rev, pct, v => { mst.rev = v; Engine.setMaster(mst); }, save),
        knob('Delay', 0, 1.5, 0.01, mst.dly, pct, v => { mst.dly = v; Engine.setMaster(mst); }, save));
      const mf = fader(mst.vol, v => { mst.vol = v; Engine.setMaster(mst); }, save, 'Master volume');
      const mr = el('div', 'mx-readout'); mr.append(mf.val, mf.peak);
      const sp = el('canvas', 'mx-spectrum'); sp.id = 'mx-spectrum'; sp.title = 'What you hear, low notes on the left, high on the right'; ms.append(mh, sp, fxr, mr, mf.wrap);
      out.push(ms);
      box.replaceChildren(...out);
      if (!raf) raf = requestAnimationFrame(meters);
    }

    // The master's spectrum: 40 bars from 40 Hz to 16 kHz
    const spec = new Uint8Array(256), specH = new Float32Array(40);
    function drawSpectrum() {
      const cv = $('mx-spectrum'), w = cv?.clientWidth, h = cv?.clientHeight; if (!w) return; const dpr = devicePixelRatio || 1; if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      const g = cv.getContext('2d'), sr = Engine.spectrum(spec) || 48000, n = specH.length; g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
      for (let i = 0; i < n; i++) { const hz = 40 * Math.pow(400, i / n), bin = hz / (sr / 512), a = Math.floor(bin), v = ((spec[a] || 0) * (1 - bin + a) + (spec[a + 1] || 0) * (bin - a)) / 255; specH[i] = Math.max(v, specH[i] - 0.025); g.fillStyle = specH[i] > 0.92 ? '#E86A50' : '#D9BC8C'; const bh = Math.max(1, specH[i] * h); g.fillRect(i * w / n, h - bh, w / n - 1, bh); }
    }
    // Live meters: a bar beside each fader, and the peak written under the volume. Red once a track gets near clipping.
    function meters(t) {
      if (!app.View.is('mixer') && !$('channel-dialog').open) { raf = 0; return; }
      raf = requestAnimationFrame(meters); drawSpectrum();
      document.querySelectorAll('#mixer-strips .strip[data-ch], #channel-body .strip[data-ch]').forEach(st => {
        const ch = st.dataset.ch, pk = ch === 'master' ? Engine.masterLevel() : Engine.stripLevel(ch);
        const db = pk > 0 ? 20 * Math.log10(pk) : -100;
        const h = Math.max(db, (holds.get(ch) ?? -100) - 0.5); holds.set(ch, h);
        const bar = st.querySelector('.mx-meter i'); if (!bar) return;
        bar.style.height = Math.max(0, Math.min(100, (h + 60) / 60 * 100)) + '%';
        bar.dataset.hot = String(h > -3);
        st.querySelector('.mx-peak').textContent = h > -60 ? 'Peak ' + Math.round(h).toString().replace('-', '−') + ' dB' : 'Silent';
      });
    }
    // ---- the channel pop-up: one track's strip, opened from its number in Studio
    let chanId = null;
    function renderChannel() {
      const lp = app.looper, layers = lp.layers(), n = layers.findIndex(l => l.id === chanId);
      if (n < 0) { $('channel-dialog').close(); return; }
      $('channel-body').replaceChildren(buildStrip(layers[n], n));
      $('channel-title').textContent = 'Track ' + (n + 1);
    }
    function openChannel(id) {
      chanId = id; renderChannel();
      if (!$('channel-dialog').open) $('channel-dialog').showModal();
      if (!raf) raf = requestAnimationFrame(meters);
    }
    $('channel-dialog').querySelector('.close').addEventListener('click', () => $('channel-dialog').close());
    $('channel-dialog').addEventListener('click', e => { const r = $('channel-dialog').getBoundingClientRect(); if (e.target === $('channel-dialog') && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) $('channel-dialog').close(); });
    $('channel-mixer').addEventListener('click', () => { $('channel-dialog').close(); app.View.show('mixer'); });
    return { render, openChannel };
  })();
}
