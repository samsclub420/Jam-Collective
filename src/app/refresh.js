import { $, store } from '../lib/dom.js';
import { askYes } from '../lib/ask.js';
import { Engine } from '../audio/engine.js';
import { app } from './app.js';

/* ---- ↻ Refresh, and a warning when the sound output is slow ----
 * Refresh reloads the app: the sound starts fresh (which clears a slow output left behind after switching
 * speakers or headphones), and everything you were doing is kept (the loop, the song and settings are saved as you go).
 * The warning: some outputs (Bluetooth headphones and speakers above all) hold the sound back by a large part of a second. */
export function initRefresh() {
  async function refresh() {
    const lp = app.looper;
    if (lp?.busy?.() && !(await askYes('You’re recording. Refresh anyway? The take in progress will be lost.', { yes: 'Refresh' }))) return;
    try { if (lp && lp.state() !== 'stopped') lp.togglePlay(); } catch {}
    location.reload();
  }
  $('refresh-btn').addEventListener('click', refresh);
  $('lag-refresh').addEventListener('click', refresh);
  // Closing it means "got it": it stays closed, on this device, from now on (the delay still shows in the line at the
  // bottom). It only comes back if the delay gets a lot worse than what you closed.
  $('lag-x').addEventListener('click', () => { $('lag-warn').hidden = true; warned = Math.max(warned, lagMs()); store.set('lagSeen', warned); });

  // how late sound reaches your ears on this output, in ms
  const lagMs = () => { const c = Engine.ctx(); return c ? Math.round(((c.outputLatency || 0) + (c.baseLatency || 0)) * 1000) : 0; };
  let warned = +store.get('lagSeen', 0) || 0;
  function check() {
    const c = Engine.ctx(); if (!c || c.state !== 'running') return;
    const ms = lagMs();
    if (ms < 120) { $('lag-warn').hidden = true; return; } // nothing you'd feel
    if (warned && ms <= warned + 150) return; // you closed it already: only a much bigger delay is worth saying again
    $('lag-text').textContent = 'Your sound reaches the speakers about ' + ms + ' ms late. That’s the audio output: Bluetooth headphones or speakers hold it back. Wired headphones or the built-in speakers react straight away; after switching, tap Refresh.';
    $('lag-warn').hidden = false;
  }
  Engine.onState(s => { if (s === 'running') setTimeout(check, 600); }); // the browser knows the output delay a moment after sound starts

  /* ---- A stalled sound output: the browser's audio clock stops moving (after switching speakers or headphones,
   * the computer sleeping, or another app taking the sound). Everything timed by it freezes: a count-in stuck on
   * one number, a loop that never plays. Try to restart the sound; if it won't come back, stop and say so. ---- */
  let lastT = -1, stillFor = 0, tried = false;
  setInterval(() => {
    const c = Engine.ctx(); if (!c || document.hidden) { lastT = -1; stillFor = 0; return; }
    const playing = (app.looper && app.looper.state() !== 'stopped') || app.song?.playing?.();
    if (!playing) { lastT = -1; stillFor = 0; tried = false; return; }
    if (c.currentTime !== lastT) { lastT = c.currentTime; stillFor = 0; tried = false; return; }
    stillFor += 500;
    if (stillFor >= 1000 && !tried) { tried = true; Engine.unlock(); return; } // first, try to wake it
    if (stillFor >= 2500) {
      stillFor = 0; tried = false; lastT = -1;
      try { if (app.looper.state() !== 'stopped') app.looper.togglePlay(); app.song?.stop?.(); } catch {}
      $('lag-text').textContent = 'The sound stopped: your speakers or headphones stopped answering the browser (this happens after switching audio devices, the computer sleeping, or another app taking the sound). Tap Refresh to bring it back. Your loop is saved.';
      $('lag-warn').hidden = false;
    }
  }, 500);
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { setTimeout(check, 1200); }); // headphones in or out
  document.addEventListener('click', e => { if (e.target.closest?.('#loop-main-play,#song-play,#loop-main-rec')) setTimeout(check, 300); }, true);
}
