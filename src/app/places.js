import { $ } from '../lib/dom.js';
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
        if (!confirm('Remove “' + p.name + '” from this device? ' + (p.kind === 'user' ? 'You can import it again from the file.' : 'You can get it again any time.'))) return;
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
      for (const [role, title] of [['drums', 'Drum kit'], ['synth', 'Synth']])
        for (const s of app.catalogs[role]) if (!s.pack)
          out.push(row({ mark: s.name[0], role, name: s.name, sub: title + ' · Built in', action: isCurrent(role, s.id) ? 'Playing' : 'Play', current: isCurrent(role, s.id), onAction: play(role, s.id) }));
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
