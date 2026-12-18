import { $ } from '../lib/dom.js';
import { app } from './app.js';

/* ================= Room chat =================
 * Messages between everyone in a Partner Jam room. In Song a message can point at a spot ("at 12.1"): click it and the
 * play line goes there. Messages live in the open page only: they aren't saved or sent anywhere else. */
export function initChat() {
  const box = $('room-chat'), list = $('chat-list'), text = $('chat-text'), atB = $('chat-at'); let pin = false;
  const paintAt = () => { const on = app.View?.is('song') && app.song?.where; atB.hidden = !on; if (on) atB.textContent = 'At ' + app.song.where().text; atB.setAttribute('aria-pressed', String(pin)); atB.title = 'Point at this spot in the song'; };
  function add(who, msg, at, mine) {
    const m = document.createElement('div'), b = document.createElement('b'), p = document.createElement('p'); m.className = 'chat-msg' + (mine ? ' mine' : ''); b.textContent = who; p.textContent = msg; m.append(b);
    if (at) { const g = document.createElement('button'); g.type = 'button'; g.textContent = 'at ' + (at.text || '…'); g.title = 'Go to this spot in the song'; g.addEventListener('click', () => app.song?.goTo(at.beat)); m.append(g); }
    m.append(p); list.append(m); while (list.children.length > 200) list.firstChild.remove(); list.scrollTop = list.scrollHeight;
  }
  function open(on) { box.hidden = !on; if (on) { $('chat-dot').hidden = true; paintAt(); list.scrollTop = list.scrollHeight; text.focus(); } }
  $('chat-open').addEventListener('click', () => open(box.hidden)); $('chat-close').addEventListener('click', () => open(false));
  atB.addEventListener('click', () => { pin = !pin; paintAt(); text.focus(); }); text.addEventListener('focus', paintAt);
  text.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') open(false); });
  $('chat-form').addEventListener('submit', e => { e.preventDefault(); const t = text.value.trim(); if (!t) return; const at = pin && !atB.hidden ? app.song.where() : null; app.partner.chat(t, at); add('You', t, at, true); text.value = ''; pin = false; paintAt(); });
  app.chat = { got(who, msg, at) { add(who, msg, at, false); if (box.hidden) { $('chat-dot').hidden = false; $('room-notice').textContent = who + ': ' + msg.slice(0, 80); } } };
}
