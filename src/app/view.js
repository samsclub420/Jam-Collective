import { $ } from '../lib/dom.js';
import { app } from './app.js';
import { Engine } from '../audio/engine.js';

export function initView() {
  /* ---- Four places in the navigation: Make (the loop), Song, Play (the instrument), Library ----
   * Mixer and Input setup open from Make; Sounds is a tab of Library. Internal names stay 'looper' (Make),
   * 'pads' (Play), 'record' (Input setup) and 'projects' (Library), as the rest of the app knows them. */
  app.View = (() => {
    const VIEWS = ['song', 'looper', 'pads', 'record', 'sounds', 'mixer', 'projects'];
    const panes = { song: 'view-song', looper: 'loop-dialog', pads: 'view-play', record: 'view-record', sounds: 'view-sounds', mixer: 'view-mixer', projects: 'view-projects' };
    // Opening the app always starts on Play. A reload in the same tab (sessionStorage survives it) stays where you were.
    let saved = null; try { saved = sessionStorage.getItem('cj-view'); } catch {}
    let cur = VIEWS.includes(saved) ? saved : 'pads';
    const GROUP = { looper: 'looper', mixer: 'looper', record: 'looper', pads: 'pads', song: 'song', projects: 'projects', sounds: 'projects' };
    const MAIN = new Set(['looper', 'pads', 'song', 'projects', 'sounds']);
    let back = MAIN.has(cur) ? cur : 'looper'; // where ‹ Back goes from Mixer or Input setup
    function show(v) {
      const was = cur; cur = VIEWS.includes(v) ? v : 'pads'; if (was !== cur) app.browser?.viewChanged();
      if (MAIN.has(cur)) back = cur;
      document.body.dataset.view = cur; document.body.dataset.place = GROUP[cur];
      document.querySelectorAll('[data-lib]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.lib === cur)));
      document.querySelectorAll('[data-back]').forEach(b => { b.textContent = '‹ Back to ' + ({ looper: 'Make', song: 'Song', pads: 'Play', projects: 'Library', sounds: 'Library' }[back]); });
      document.querySelector('#make-more')?.removeAttribute('open');
      for (const k of VIEWS) $(panes[k]).hidden = k !== cur;
      document.querySelectorAll('#nav [data-go]').forEach(b => {
        const on = b.dataset.go === GROUP[cur];
        b.setAttribute('aria-current', on ? 'page' : 'false');
      });
      try { sessionStorage.setItem('cj-view', cur); } catch {}
      // the instrument drawer docks under whichever of Song or Studio is open
      const drawer = $('drawer');
      if (cur === 'song' && drawer.parentElement !== $('view-song')) $('view-song').append(drawer);
      if (cur === 'looper' && drawer.parentElement !== $('loop-dialog')) $('loop-dialog').append(drawer);
      app.looper?.onView(cur);
      app.song?.onView(cur === 'song');
      if (cur === 'projects') $('lv-library').dispatchEvent(new Event('toggle')); // load and sync the library
      if (cur === 'sounds') app.sounds?.render();
      if (cur === 'mixer') app.mixer?.render();
      app.record?.onView(cur === 'record');
    }
    document.querySelectorAll('#nav [data-go]').forEach(b => b.addEventListener('click', () => show(b.dataset.go)));
    // short messages at the bottom clear themselves after a few seconds (on a phone they pop up over the screen)
    let noteTimer = 0;
    new MutationObserver(() => { clearTimeout(noteTimer); if ($('room-notice').textContent) noteTimer = setTimeout(() => { $('room-notice').textContent = ''; }, 4500); })
      .observe($('room-notice'), { childList: true, characterData: true, subtree: true });
    document.querySelectorAll('[data-lib]').forEach(b => b.addEventListener('click', () => show(b.dataset.lib)));
    document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', () => show(back)));
    $('open-mixer').addEventListener('click', () => show('mixer'));
    $('open-input').addEventListener('click', () => show('record'));
    // the More menu closes when you click elsewhere
    document.addEventListener('click', e => { const m = $('make-more'); if (m.open && !m.contains(e.target)) m.removeAttribute('open'); });
    $('make-more').addEventListener('click', e => { if (e.target.closest('.more-item')) $('make-more').removeAttribute('open'); });
    // the output meter in the top bar: level (fast up, slow down), a peak line that holds, and a clip light
    {
      const bar = $('hdr-meter-bar'), pk = $('hdr-meter-peak'), clip = $('hdr-clip'); let lv = 0, hold = 0, holdT = 0, clipT = 0;
      const pos = a => Math.max(0, Math.min(1, (20 * Math.log10(Math.max(a, 1e-5)) + 48) / 48)); // −48 dB … 0 dB
      $('hdr-meter').addEventListener('click', () => { clipT = 0; clip.classList.remove('on'); });
      const tick = () => {
        requestAnimationFrame(tick);
        if (document.hidden) return;
        const a = Engine.masterLevel?.() ?? 0, x = pos(a), now = performance.now();
        lv = x > lv ? x : lv * 0.92 + x * 0.08;
        if (x >= hold || now - holdT > 1200) { hold = x; holdT = now; }
        if (a >= 0.98) { clipT = now; clip.classList.add('on'); } else if (clipT && now - clipT > 3000) { clipT = 0; clip.classList.remove('on'); }
        bar.style.transform = 'scaleX(' + lv.toFixed(3) + ')'; pk.style.left = (hold * 100).toFixed(1) + '%';
        bar.dataset.hot = lv > 0.94 ? '2' : lv > 0.82 ? '1' : '0';
      };
      requestAnimationFrame(tick);
    }
    return { show, is: v => cur === v, current: () => cur };
  })();
}
