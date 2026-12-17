import { $ } from '../lib/dom.js';
import { Packs } from '../audio/packs.js';
import { app } from './app.js';

/* ---- The sound picker: tap the instrument name on Play. A centred panel on a computer, a sheet on a phone.
 * Sounds that aren't on this device yet can be fetched from here too. ---- */
export function initPicker() {
  const dialog = $('sound-dialog'), list = $('picker-list'), status = $('picker-status');
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  let tab = app.role, getting = null;
  // target: when another screen asks for a sound (the note editor changing a track's instrument),
  // { role, id, done(role, id) }. Otherwise the picker sets what Play plays.
  let target = null;
  const mb = n => (n / 1048576).toFixed(1) + ' MB';

  function card({ name, sub, current, onPick, get }) {
    const b = el('button', 'pick-card' + (get ? ' to-get' : ''));
    b.type = 'button'; b.setAttribute('aria-current', String(Boolean(current)));
    const mark = el('span', 'pick-mark', name[0]); mark.setAttribute('aria-hidden', 'true');
    const t = el('span', 'pick-text'); t.append(el('b', null, name), el('small', null, sub));
    b.append(mark, t);
    if (get) b.append(el('span', 'pick-get', getting === get ? '…' : 'Get'));
    else if (current) b.append(el('span', 'pick-on', 'Playing'));
    b.addEventListener('click', onPick);
    return b;
  }
  function choose(role, id) {
    if (target) { const t = target; target = null; dialog.close(); t.done(role, id); return; }
    app.selectSound(role, id); dialog.close();
  }
  async function fetchAndPlay(c) {
    if (getting) return;
    getting = c.id; status.textContent = 'Getting “' + c.name + '”…'; await render();
    try {
      await Packs.install(c.id, f => { status.textContent = 'Getting “' + c.name + '”… ' + Math.round(f * 100) + '%'; });
      getting = null; status.textContent = '';
      // installing refreshes the Keys list; then play it
      await new Promise(r => setTimeout(r, 50));
      choose('synth', 'pack:' + c.id);
    } catch (e) { getting = null; status.textContent = e.message || 'Downloading didn’t work.'; render(); }
  }

  async function render() {
    dialog.querySelectorAll('.picker-tabs [data-role]').forEach(b => {
      b.setAttribute('aria-selected', String(b.dataset.role === tab));
      b.hidden = Boolean(target?.role) && (target.role === 'drums') !== (b.dataset.role === 'drums'); // drum notes stay drums, keys stay keys (a new track: any)
    });
    $('picker-sounds').hidden = Boolean(target);
    const cur = target ? { id: target.id } : app.currentSound(), out = [];
    const mine = r => (target ? (target.role || app.role) === r : app.role === r);
    const group = (title, cards) => { if (!cards.length) return; out.push(el('h3', 'pick-group', title)); const g = el('div', 'pick-grid'); g.append(...cards); out.push(g); };
    if (tab === 'drums') {
      group('Drum kits', app.catalogs.drums.map(s => card({ name: s.name, sub: '16 pads · Built in', current: mine('drums') && cur.id === s.id, onPick: () => choose('drums', s.id) })));
    } else {
      const bass = tab === 'bass', fits = cat => (cat === 'Bass') === bass;
      let installed = [], catalog = [];
      try { [installed, catalog] = await Promise.all([Packs.installed(), Packs.catalog()]); } catch {}
      installed = installed.filter(p => p.kind === 'user' ? !bass : fits(p.category));
      catalog = catalog.filter(c => fits(c.category));
      const on = id => mine('synth') && cur.id === id;
      group(bass ? 'Bass synths' : 'Synths', app.catalogs.synth.filter(s => !s.pack && (s.family === 'bass') === bass)
        .map(s => card({ name: s.name, sub: 'Built in', current: on(s.id), onPick: () => choose('synth', s.id) })));
      const packs = installed.filter(p => p.kind === 'pack');
      for (const cat of [...new Set(packs.map(p => p.category))])
        group(cat, packs.filter(p => p.category === cat).map(p => card({ name: p.name, sub: 'On this device', current: on('pack:' + p.id), onPick: () => choose('synth', 'pack:' + p.id) })));
      group('Your sounds', installed.filter(p => p.kind === 'user').map(p => card({ name: p.name, sub: 'From a recording', current: on('pack:' + p.id), onPick: () => choose('synth', 'pack:' + p.id) })));
      const more = catalog.filter(c => !installed.some(p => p.id === c.id));
      group('Get more', more.map(c => card({ name: c.name, sub: c.category + ' · ' + mb(c.size), get: c.id, onPick: () => fetchAndPlay(c) })));
    }
    list.replaceChildren(...out);
  }

  const tabOf = () => { const f = app.familyOf(app.currentSound()); return f === 'keys' ? 'synth' : f; };
  $('sound-btn').addEventListener('click', () => { target = null; app.releaseAll(); tab = tabOf(); status.textContent = ''; render(); dialog.showModal(); });
  // Pick a sound for something else: opens on the right tab, hands the choice back
  app.pickSound = (role, id, done) => {
    target = { role, id, done };
    const s = app.catalogs.synth.find(x => x.id === id);
    tab = role === 'drums' ? 'drums' : s && s.family === 'bass' ? 'bass' : role ? 'synth' : tabOf();
    status.textContent = ''; render(); dialog.showModal();
  };
  dialog.addEventListener('close', () => { target = null; });
  dialog.querySelectorAll('.picker-tabs [data-role]').forEach(b => b.addEventListener('click', () => { tab = b.dataset.role; render(); }));
  dialog.querySelector('.close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => { // a tap outside the panel closes it
    const r = dialog.getBoundingClientRect();
    if (e.target === dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) dialog.close();
  });
  $('picker-sounds').addEventListener('click', () => { dialog.close(); app.View.show('sounds'); });
}
