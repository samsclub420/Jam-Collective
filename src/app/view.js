import { $, store } from '../lib/dom.js';
import { app } from './app.js';

export function initView() {
  /* ---- The five places: Studio (the loop), Play (the instrument), Sounds, Mixer, Projects ----
   * Internal names stay 'looper' and 'pads' for Studio and Play, as the rest of the app knows them. */
  app.View = (() => {
    const VIEWS = ['looper', 'pads', 'record', 'sounds', 'mixer', 'projects'];
    const panes = { looper: 'loop-dialog', pads: 'view-play', record: 'view-record', sounds: 'view-sounds', mixer: 'view-mixer', projects: 'view-projects' };
    const saved = store.get('view', 'pads');
    let cur = VIEWS.includes(saved) ? saved : 'pads';
    function show(v) {
      cur = VIEWS.includes(v) ? v : 'pads';
      document.body.dataset.view = cur;
      for (const k of VIEWS) $(panes[k]).hidden = k !== cur;
      document.querySelectorAll('#nav [data-go]').forEach(b => {
        const on = b.dataset.go === cur;
        b.setAttribute('aria-current', on ? 'page' : 'false');
      });
      store.set('view', cur);
      app.looper?.onView(cur);
      if (cur === 'projects') $('lv-library').dispatchEvent(new Event('toggle')); // load and sync the library
      if (cur === 'sounds') app.sounds?.render();
      if (cur === 'mixer') app.mixer?.render();
      app.record?.onView(cur === 'record');
    }
    document.querySelectorAll('#nav [data-go]').forEach(b => b.addEventListener('click', () => show(b.dataset.go)));
    return { show, is: v => cur === v, current: () => cur };
  })();
}
