import { $ } from '../lib/dom.js';
import { Engine } from '../audio/engine.js';
import { app } from './app.js';

export function initShell() {
  const keysDialog = $('keys-dialog');
  $('keys-btn').addEventListener('click', () => keysDialog.showModal());
  keysDialog.querySelector('.close').addEventListener('click', () => keysDialog.close());

  app.showInstrument();
  app.View.show(app.View.current());
  window.addEventListener('blur', app.releaseAll);
  window.addEventListener('pagehide', app.releaseAll);
  document.addEventListener('visibilitychange', () => { if (document.hidden) app.releaseAll(); });
  // Build the audio graph between gestures so the first tap only has to resume it.
  (window.requestIdleCallback || (f => setTimeout(f, 0)))(() => Engine.prepare());
}
