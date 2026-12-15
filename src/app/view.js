import { $, store } from '../lib/dom.js';
import { app } from './app.js';

export function initView() {
  /* ---- Pads | Looper screens ---- */
  app.View = (() => {
    let cur = store.get('view', 'pads') === 'looper' ? 'looper' : 'pads';
    function show(v) {
      cur = v === 'looper' ? 'looper' : 'pads';
      document.body.dataset.view = cur;
      $('tab-pads').setAttribute('aria-selected', String(cur === 'pads'));
      $('tab-looper').setAttribute('aria-selected', String(cur === 'looper'));
      $('pads').hidden = cur !== 'pads';
      $('loop-dialog').hidden = cur !== 'looper';
      store.set('view', cur);
      app.looper?.onView(cur);
    }
    $('tab-pads').addEventListener('click', () => show('pads'));
    $('tab-looper').addEventListener('click', () => show('looper'));
    return { show, is: v => cur === v, current: () => cur };
  })();
}
