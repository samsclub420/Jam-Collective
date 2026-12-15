import { $ } from '../lib/dom.js';
import { app } from './app.js';

/* ---- Sounds (the instruments on this device) and Mixer (the loop's tracks as channel strips) ---- */
export function initPlaces() {
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

  app.sounds = (() => {
    const list = $('sounds-list');
    const groups = [['drums', 'Drum kits'], ['synth', 'Synths']];
    function pick(role, id) {
      if (app.role !== role) $(role).click();
      const sel = $('preset');
      if (sel.value !== id) { sel.value = id; sel.dispatchEvent(new Event('change')); }
      app.View.show('pads');
    }
    function render() {
      const out = [];
      for (const [role, title] of groups) {
        out.push(el('h3', 'sounds-group', title));
        for (const s of app.catalogs[role]) {
          const b = el('button', 'sound-item');
          b.type = 'button';
          const current = app.role === role && $('preset').value === s.id;
          b.setAttribute('aria-current', String(current));
          const mark = el('span', 'sound-mark', s.name[0]); mark.dataset.role = role; mark.setAttribute('aria-hidden', 'true');
          const text = el('span', 'sound-text');
          text.append(el('b', null, s.name), el('small', null, (role === 'drums' ? '16 pads' : 'Plays in key') + ' · Built in'));
          b.append(mark, text, el('span', 'sound-go', current ? 'Playing' : 'Play'));
          b.addEventListener('click', () => pick(role, s.id));
          out.push(b);
        }
      }
      list.replaceChildren(...out);
    }
    return { render };
  })();

  app.mixer = (() => {
    const box = $('mixer-strips');
    function render() {
      const lp = app.looper; if (!lp) return;
      const layers = lp.layers();
      if (!layers.length) {
        box.replaceChildren(el('p', 'page-lede', 'Your loop has no tracks yet. Record in Studio, then mix them here.'));
        return;
      }
      box.replaceChildren(...layers.map((l, n) => {
        const kind = l.kind || l.events?.[0]?.r || 'drums';
        const strip = el('div', 'strip'); strip.dataset.kind = kind;
        if (!lp.audibleLayer(l)) strip.classList.add('off');
        const vol = el('input'); vol.type = 'range'; vol.min = '0'; vol.max = '1'; vol.step = '0.01';
        vol.value = String(l.vol ?? 1); vol.className = 'fader';
        vol.setAttribute('aria-label', 'Volume of ' + l.name);
        vol.addEventListener('input', () => { lp.setLayerVol(l.id, +vol.value, false); readout.textContent = Math.round(vol.value * 100); });
        vol.addEventListener('change', () => lp.setLayerVol(l.id, +vol.value, true));
        const readout = el('span', 'strip-val', String(Math.round((l.vol ?? 1) * 100)));
        const btns = el('div', 'strip-btns');
        const m = el('button', 'strip-m', 'M'); m.type = 'button'; m.setAttribute('aria-pressed', String(Boolean(l.muted)));
        m.setAttribute('aria-label', (l.muted ? 'Unmute ' : 'Mute ') + l.name); m.addEventListener('click', () => lp.setLayerMuted(l.id, !l.muted));
        const so = el('button', 'strip-s', 'S'); so.type = 'button'; so.setAttribute('aria-pressed', String(Boolean(l.solo)));
        so.setAttribute('aria-label', 'Solo ' + l.name); so.addEventListener('click', () => lp.setLayerSolo(l.id));
        btns.append(m, so);
        const name = el('div', 'strip-name'); name.append(el('b', null, l.name), el('small', null, 'Track ' + (n + 1)));
        strip.append(readout, el('div', 'fader-well'), btns, name);
        strip.querySelector('.fader-well').append(vol);
        return strip;
      }));
    }
    return { render };
  })();
}
