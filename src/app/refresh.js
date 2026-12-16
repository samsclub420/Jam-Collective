import { $ } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { app } from './app.js';

/* ---- ↻ Refresh, and a warning when the sound output is slow ----
 * Refresh reloads the app: the sound starts fresh (which clears a slow output left behind after switching
 * speakers or headphones), and everything you were doing is kept (the loop, the song and settings are saved as you go).
 * The warning: some outputs (Bluetooth headphones and speakers above all) hold the sound back by a large part of a second. */
export function initRefresh() {
  function refresh() {
    const lp = app.looper;
    if (lp?.busy?.() && !confirm('You’re recording. Refresh anyway? The take in progress will be lost.')) return;
    try { if (lp && lp.state() !== 'stopped') lp.togglePlay(); } catch {}
    location.reload();
  }
  $('refresh-btn').addEventListener('click', refresh);
  $('lag-refresh').addEventListener('click', refresh);
  $('lag-x').addEventListener('click', () => { $('lag-warn').hidden = true; warned = Math.max(warned, lagMs() + 40); });

  // how late sound reaches your ears on this output, in ms
  const lagMs = () => { const c = Engine.ctx(); return c ? Math.round(((c.outputLatency || 0) + (c.baseLatency || 0)) * 1000) : 0; };
  let warned = 0;
  function check() {
    const c = Engine.ctx(); if (!c || c.state !== 'running') return;
    const ms = lagMs();
    if (ms < 120) { $('lag-warn').hidden = true; return; } // nothing you'd feel
    if (ms <= warned) return; // already said (and closed), unless it got worse
    $('lag-text').textContent = 'Your sound reaches the speakers about ' + ms + ' ms late. That’s the audio output: Bluetooth headphones or speakers hold it back. Wired headphones or the built-in speakers react straight away; after switching, tap Refresh.';
    $('lag-warn').hidden = false;
  }
  Engine.onState(s => { if (s === 'running') setTimeout(check, 600); }); // the browser knows the output delay a moment after sound starts
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { warned = 0; setTimeout(check, 1200); }); // headphones in or out
  document.addEventListener('click', e => { if (e.target.closest?.('#loop-main-play,#song-play,#loop-main-rec')) setTimeout(check, 300); }, true);
}
