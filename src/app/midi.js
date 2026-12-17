import { $ } from '../lib/dom.js';
import { app } from './app.js';

/* ================= MIDI keyboards and pad controllers =================
 * Plug one in (USB or Bluetooth) and it plays the instrument you've chosen, with how hard you play, the sustain pedal,
 * and it records into Make and Song just like the on-screen keys. Drum pads: notes 36 up are pads 1–16 (the usual
 * layout), anything else on the 16 pads in order. Works in browsers with Web MIDI (Chrome, Edge); elsewhere nothing
 * changes. */
export function initMidi() {
  if (typeof navigator.requestMIDIAccess !== 'function') return;
  let access = null, sustain = false; const down = new Set(), kept = new Set(); // kept: released while the pedal's down
  const say = t => { $('room-notice').textContent = t; };
  function note(n, vel) {
    const drums = app.role === 'drums', pad = n >= 36 && n < 52 ? n - 36 : n % 16;
    app.extNote?.(true, 'm' + n, drums ? pad : n, Math.max(1, Math.min(127, vel)));
    down.add(n); kept.delete(n);
  }
  function off(n) {
    down.delete(n);
    if (sustain && app.role !== 'drums') { kept.add(n); return; }
    app.extNote?.(false, 'm' + n);
  }
  function pedal(on) { sustain = on; if (!on) { for (const n of kept) app.extNote?.(false, 'm' + n); kept.clear(); } }
  function message(ev) {
    const [st, a, b = 0] = ev.data, type = st & 0xf0;
    if (type === 0x90 && b > 0) note(a, b);
    else if (type === 0x80 || (type === 0x90 && b === 0)) off(a);
    else if (type === 0xb0 && a === 64) pedal(b >= 64);
    else if (type === 0xb0 && a === 123) { for (const n of [...down]) off(n); pedal(false); } // all notes off
  }
  function attach() { for (const i of access.inputs.values()) i.onmidimessage = message; }
  async function connect(quiet) {
    try { access = await navigator.requestMIDIAccess(); } catch { if (!quiet) say('MIDI isn’t allowed in this browser. Check the site’s permissions.'); return; }
    attach();
    access.onstatechange = e => {
      attach(); const p = e.port; if (p.type !== 'input') return;
      if (p.state === 'connected') say('🎹 ' + (p.name || 'MIDI keyboard') + ' connected: it plays ' + (app.currentSound?.()?.name || 'your instrument') + '.');
      else { for (const n of [...down]) off(n); pedal(false); say((p.name || 'MIDI keyboard') + ' disconnected.'); }
    };
    if (access.inputs.size) say('🎹 ' + [...access.inputs.values()].map(i => i.name).join(', ') + ' ready.');
  }
  // Already allowed on this device: connects on its own. Otherwise it asks the first time you play a key or pad, not on arrival.
  navigator.permissions?.query({ name: 'midi' }).then(p => { if (p.state === 'granted') connect(true); else if (p.state !== 'denied') window.addEventListener('pointerdown', function once(ev) { if (!ev.target.closest('.pk,.dpad,.pad')) return; window.removeEventListener('pointerdown', once); connect(true); }); }).catch(() => {});
}
