import { $ } from '../lib/dom.js';
import { askYes } from '../lib/ask.js';
import { Auth } from '../net/auth.js';
import { LoopSync } from '../net/loop-sync.js';
import { app } from './app.js';

/* ---- Sign in / out in the Saved loops panel, and when to sync ---- */
export function initAccount() {
  if (!Auth.configured) return; // no Supabase project: the panel works on this device only, as before
  const box = $('lib-account'), say = (m, err) => app.library?.say(m, err);
  let sentTo = '';
  box.hidden = false;

  function show() {
    const u = Auth.user();
    $('acct-out').hidden = Boolean(u);
    $('acct-in').hidden = !u;
    $('acct-code-form').hidden = !sentTo;
    if (!u) return;
    $('acct-who').textContent = 'Signed in as ' + u.email;
    const err = LoopSync.lastError(), at = LoopSync.lastSynced();
    $('acct-state').textContent = LoopSync.syncing() ? 'Syncing…'
      : err || (at ? 'Synced at ' + new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + '.' : 'Not synced yet.');
    $('acct-state').dataset.err = err ? '1' : '0';
    $('acct-sync').disabled = LoopSync.syncing();
  }

  $('acct-form').addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('acct-email').value.trim();
    if (!email) return;
    $('acct-send').disabled = true;
    try {
      await Auth.sendLink(email);
      sentTo = email;
      say('We emailed a sign-in code to ' + email + '. Type it below.');
    } catch (err) {
      say(err.status === 429 ? 'Too many emails asked for. Wait a few minutes, then try again.' : err.message, true);
    } finally { $('acct-send').disabled = false; show(); if (sentTo) $('acct-code').focus(); }
  });
  $('acct-code-form').addEventListener('submit', async e => {
    e.preventDefault();
    const code = $('acct-code').value.replace(/\s+/g, '');
    if (!code) return;
    $('acct-verify').disabled = true;
    try {
      const u = await Auth.verifyCode(sentTo || $('acct-email').value.trim(), code);
      sentTo = ''; $('acct-code').value = '';
      say('Signed in as ' + u.email + '.');
    } catch (err) {
      say(err.status === 403 || err.status === 400 ? 'That code didn’t work. It may have run out: ask for a new email.' : err.message, true);
    } finally { $('acct-verify').disabled = false; show(); }
  });
  $('acct-sync').addEventListener('click', () => LoopSync.run());
  $('acct-signout').addEventListener('click', async () => {
    if (!(await askYes('Sign out? Your saved loops stay on this device. Changes you make while signed out sync when you sign in again.', { yes: 'Sign out' }))) return;
    await Auth.signOut();
    say('Signed out. Your loops are still on this device.');
  });

  Auth.onChange(() => { show(); app.library?.reload(); });
  LoopSync.onChange(what => { if (what === 'status') show(); });

  // Back from the email link: finish signing in, and open the panel so the sync can be seen.
  Auth.fromRedirect().then(u => {
    if (!u) return;
    say('Signed in as ' + u.email + '.');
    app.View?.show('projects');
  }).catch(err => say(err.message, true));

  show();
  if (Auth.user()) LoopSync.run(); // pick up changes made on other devices since last time
  document.addEventListener('visibilitychange', () => { if (!document.hidden && $('lv-library').open) LoopSync.kick(300); });
}
