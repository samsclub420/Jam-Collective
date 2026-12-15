import { $ } from '../lib/dom.js';
import { app } from './app.js';

export function initFullscreen() {
  /* ---- full screen ---- */
  (() => {
    const btn = $('full-screen'), help = $('screen-help'), root = document.documentElement;
    const current = () => document.fullscreenElement || document.webkitFullscreenElement;
    const standalone = matchMedia('(display-mode: standalone)'), immersive = matchMedia('(display-mode: fullscreen)');
    const apple = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    document.addEventListener('gesturestart', e => e.preventDefault(), { passive: false });
    function update() {
      const full = Boolean(current());
      btn.hidden = !full && (navigator.standalone === true || standalone.matches || immersive.matches); // home-screen launch has no toolbar
      const label = full ? 'Exit full screen' : 'Full screen';
      btn.querySelector('span').textContent = label; btn.title = label;
      btn.setAttribute('aria-label', label); btn.setAttribute('aria-pressed', String(full));
    }
    function showHelp() {
      help.querySelector('[data-screen-steps]').textContent = apple
        ? 'Open this page in Safari. Tap Share, then Add to Home Screen. Turn on Open as Web App if shown, tap Add, and open the new icon.'
        : 'Open this page in its own browser tab and tap Full screen. If your browser offers Add to Home screen or Install app, you can also open the pads from that icon.';
      if (!help.open) help.showModal();
    }
    btn.addEventListener('click', async () => {
      try {
        if (current()) await (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen());
        else if (root.requestFullscreen && document.fullscreenEnabled !== false) await root.requestFullscreen({ navigationUI: 'hide' });
        else if (root.webkitRequestFullscreen && document.webkitFullscreenEnabled !== false) await root.webkitRequestFullscreen();
        else showHelp();
      } catch { showHelp(); }
      update();
    });
    for (const t of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(t, update);
    for (const t of ['fullscreenerror', 'webkitfullscreenerror']) document.addEventListener(t, showHelp);
    help.querySelector('.close').addEventListener('click', () => help.close());
    update();
  })();
}
