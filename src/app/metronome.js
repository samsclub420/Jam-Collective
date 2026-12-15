import { $, store } from '../lib/dom.js';
import { Click } from '../audio/click.js';
import { app } from './app.js';

export function initMetronome() {
  /* ---- metronome ---- */
  app.metro = (() => {
    const dialog = $('metronome-dialog'), opener = $('metronome'), bpm = $('click-bpm'), beat = $('click-beat'), stopBtn = $('click-stop');
    const modes = dialog.querySelectorAll('[data-mode]');
    let mode = 'off', tempo = Math.max(40, Math.min(240, +store.get('bpm', 90) || 90));
    bpm.value = tempo;
    function update() {
      const active = mode !== 'off';
      opener.dataset.mode = mode;
      opener.setAttribute('aria-label', active ? 'Metronome, ' + (mode === 'count' ? 'counting in' : 'playing') + ' at ' + tempo + ' BPM' : 'Metronome, off');
      $('click-label').textContent = active ? tempo + ' BPM' : 'Metronome';
      beat.hidden = stopBtn.hidden = !active;
      modes.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
    }
    Click.bind(m => { mode = m; beat.textContent = ''; update(); }, n => { beat.textContent = n; });
    function setTempo(v, broadcast = true) {
      const next = Number.isFinite(v) ? Math.max(40, Math.min(240, Math.round(v))) : tempo;
      bpm.value = String(next);
      if (next === tempo) return;
      if (app.looper?.tempoLocked()) {
        bpm.value = String(tempo);
        $('room-notice').textContent = 'Tempo is locked to the audio in your loop. Remove the audio layers to change it.';
        return;
      }
      tempo = next; store.set('bpm', tempo);
      app.looper?.refresh();
      if (broadcast && app.partner?.paired()) app.partner.transport(mode, tempo);
      else Click.setTempo(tempo);
      update();
    }
    bpm.addEventListener('change', () => setTempo(bpm.valueAsNumber));
    $('click-slower').addEventListener('click', () => setTempo(tempo - 5));
    $('click-faster').addEventListener('click', () => setTempo(tempo + 5));
    opener.addEventListener('click', () => { for (const id of [...app.owners.keys()]) app.release(id); dialog.showModal(); });
    dialog.querySelector('.close').addEventListener('click', () => dialog.close());
    modes.forEach(b => b.addEventListener('click', () => {
      setTempo(bpm.valueAsNumber);
      dialog.close();
      app.enable();
      if (app.partner?.paired()) { app.partner.transport(b.dataset.mode, tempo); return; }
      if (b.dataset.mode === 'off') Click.stop();
      else { $('room-notice').textContent = ''; Click.start(b.dataset.mode, tempo); }
    }));
    stopBtn.addEventListener('click', () => { if (app.partner?.paired()) app.partner.transport('off', tempo); else Click.stop(); opener.focus(); });
    update();
    return {
      tempo: () => tempo,
      toggle() { (Click.mode() === 'off' ? $('click-continuous') : $('click-off')).click(); },
      nudge(d) { setTempo(tempo + d); },
      set(b) { setTempo(b); },
      apply(m, b, startAt) { setTempo(b, false); if (m === 'off') Click.stop(); else Click.start(m, b, startAt); }
    };
  })();
}
