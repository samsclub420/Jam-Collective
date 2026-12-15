/* ================= <dialog> fallback ================= */
(() => {
  if (typeof document.createElement('dialog').showModal === 'function') return;
  const back = document.createElement('div'); back.className = 'dlg-backdrop'; back.hidden = true; document.body.appendChild(back);
  let active = null;
  for (const d of document.querySelectorAll('dialog')) {
    d.classList.add('dlg-fallback'); d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
    d.showModal = () => { if (active) return; active = d; d.open = true; d.setAttribute('open', ''); back.hidden = false; };
    d.close = () => { if (active !== d) return; active = null; d.open = false; d.removeAttribute('open'); back.hidden = true; d.dispatchEvent(new Event('close')); };
  }
  document.addEventListener('keydown', e => { if (active && e.key === 'Escape') active.close(); });
})();
