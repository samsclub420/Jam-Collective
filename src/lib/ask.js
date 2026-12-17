/* A yes/no question on the page itself. The browser's own confirm() pop-up takes you out of full screen; this doesn't.
 * Enter answers yes, Esc (or a click outside) answers no. Resolves true or false. */
export function askYes(message, { yes = 'OK', no = 'Cancel', danger = false } = {}) {
  return new Promise(resolve => {
    document.getElementById('ask-yes')?.remove();
    const host = document.querySelector('dialog[open]') || document.body; // inside an open window, so it shows above it
    const veil = document.createElement('div'); veil.className = 'ask-yes'; veil.id = 'ask-yes';
    const box = document.createElement('div'); box.className = 'ask-yes-box'; box.setAttribute('role', 'alertdialog'); box.setAttribute('aria-modal', 'true');
    const p = document.createElement('p'); p.textContent = message;
    const row = document.createElement('div'); row.className = 'ask-yes-row';
    const bNo = document.createElement('button'); bNo.type = 'button'; bNo.className = 'action'; bNo.textContent = no;
    const bYes = document.createElement('button'); bYes.type = 'button'; bYes.className = 'action primary' + (danger ? ' danger' : ''); bYes.textContent = yes;
    row.append(bNo, bYes); box.append(p, row); veil.append(box); host.append(veil);
    const prev = document.activeElement;
    const done = v => { veil.remove(); window.removeEventListener('keydown', keys, true); try { prev?.focus?.(); } catch {} resolve(v); };
    const keys = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); done(true); }
      else e.stopImmediatePropagation(); // nothing else (Space, letters) reaches the app while you answer
    };
    window.addEventListener('keydown', keys, true); // before any of the app's own keys
    bYes.addEventListener('click', () => done(true)); bNo.addEventListener('click', () => done(false));
    veil.addEventListener('pointerdown', e => { if (e.target === veil) done(false); });
    bYes.focus();
  });
}
