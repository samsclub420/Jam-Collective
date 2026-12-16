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
    // The Metronome button and the loop's click are one switch: while the loop plays, its click is what you hear
    const looping = () => app.looper && app.looper.state() !== 'stopped';
    function update() {
      const active = mode !== 'off' || Boolean(looping() && app.looper.clickOn?.());
      opener.dataset.mode = mode;
      opener.setAttribute('aria-label', active ? 'Metronome, ' + (mode === 'count' ? 'counting in' : 'playing') + ' at ' + tempo + ' BPM' : 'Metronome, off');
      $('click-label').textContent = active ? tempo + ' BPM' : 'Metronome';
      beat.hidden = stopBtn.hidden = !active;
      modes.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === (mode === 'off' && active ? 'continuous' : mode))));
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
      Click.setTempo(tempo);
      if (broadcast) app.partner?.tempo?.(tempo); // in a room the tempo is shared; the metronome itself stays on this device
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
      const on = b.dataset.mode !== 'off';
      app.looper?.setClick?.(on); app.song?.setClick?.(on); // off means off everywhere: the loop and the song too
      if (!on) Click.stop();
      else if (!looping()) { $('room-notice').textContent = ''; Click.start(b.dataset.mode, tempo); } // while the loop plays, its own click keeps time
      update();
    }));
    stopBtn.addEventListener('click', () => { app.looper?.setClick?.(false); app.song?.setClick?.(false); Click.stop(); update(); opener.focus(); });
    update();
    return {
      tempo: () => tempo,
      toggle() { ((Click.mode() === 'off' && !(looping() && app.looper.clickOn?.())) ? $('click-continuous') : $('click-off')).click(); },
      paint: () => update(),
      nudge(d) { setTempo(tempo + d); },
      set(b) { setTempo(b); },
      setQuiet(b) { setTempo(b, false); }, // a tempo from the partner: used here, not sent back
      apply(m, b, startAt) { setTempo(b, false); if (m === 'off') Click.stop(); else Click.start(m, b, startAt); }
    };
  })();
}
