// The page a share link opens: one song, a waveform to move around in, and comments at moments of it.
import './styles/listen.css';
import { Shares } from './net/shares.js';

const $ = id => document.getElementById(id), audio = $('audio'), wave = $('wave'), clock = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
let id = '', song = null, comments = [], at = 0, held = null; // held: the moment a comment is being written about
const len = () => song?.seconds || audio.duration || 0;
const fail = t => { $('msg').textContent = t; $('msg').hidden = false; $('song').hidden = true; };

function draw() {
  const w = wave.clientWidth, h = wave.clientHeight, dpr = devicePixelRatio || 1; if (!w || !song) return; if (wave.width !== Math.round(w * dpr)) { wave.width = Math.round(w * dpr); wave.height = Math.round(h * dpr); }
  const g = wave.getContext('2d'), p = song.peaks.length ? song.peaks : [30], n = Math.max(20, Math.floor(w / 5)), x = len() ? at / len() : 0; g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  for (let i = 0; i < n; i++) { const v = Math.max(...p.slice(Math.floor(i * p.length / n), Math.max(Math.floor(i * p.length / n) + 1, Math.floor((i + 1) * p.length / n)))), bh = Math.max(3, (v / 99) * h); g.fillStyle = (i + 0.5) / n <= x ? '#D9BC8C' : 'rgba(243,239,230,.24)'; g.fillRect(i * w / n, (h - bh) / 2, Math.max(1.5, w / n - 2), bh); }
}
function tick() {
  at = audio.currentTime || 0; $('now').textContent = clock(at); wave.setAttribute('aria-valuenow', String(Math.round(at))); wave.setAttribute('aria-valuetext', clock(at)); draw();
  if (held == null) $('send').textContent = 'Comment at ' + clock(at);
  const c = comments.filter(c => c.at <= at + 0.05 && at - c.at < 4).pop(); $('near').textContent = c && !audio.paused ? c.name + ': ' + c.body : '';
  if (!audio.paused) requestAnimationFrame(tick);
}
const go = s => { audio.currentTime = Math.max(0, Math.min(len() - 0.05, s)); if (audio.paused) tick(); };
const toggle = () => { if (audio.paused) audio.play().catch(() => { $('near').textContent = 'This song couldn’t be played here.'; }); else audio.pause(); };
function list() {
  comments.sort((a, b) => a.at - b.at);
  $('pins').replaceChildren(...comments.map(c => { const b = document.createElement('button'); b.type = 'button'; b.style.left = (len() ? c.at / len() * 100 : 0) + '%'; b.title = clock(c.at) + ' · ' + c.name + ': ' + c.body; b.setAttribute('aria-label', b.title); b.addEventListener('click', () => go(c.at)); return b; }));
  $('list').replaceChildren(...comments.map(c => { const r = document.createElement('div'), b = document.createElement('button'), t = document.createElement('div'), n = document.createElement('b'), p = document.createElement('p'); r.className = 'c'; b.type = 'button'; b.textContent = clock(c.at); b.title = 'Play from here'; b.addEventListener('click', () => { go(c.at); audio.play().catch(() => {}); }); n.textContent = c.name; p.textContent = c.body; t.append(n, p); r.append(b, t); return r; }));
}
const take = c => ({ ...c, at: +c.at || 0 });

async function open() {
  audio.pause(); id = location.hash.slice(1).toLowerCase(); if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) { fail('This link isn’t complete. Ask for it again.'); return; }
  let x; try { x = await Shares.open(id); } catch (e) { fail(e.status === 0 ? 'You’re offline. Connect, then refresh.' : 'This song can’t be opened right now. Try again in a bit.'); return; }
  if (!x) { fail('This link has been turned off.'); return; }
  song = { ...x, seconds: +x.seconds || 0, peaks: (Array.isArray(x.peaks) ? x.peaks : []).map(v => Math.max(0, Math.min(99, +v || 0))) }; comments = (x.comments || []).map(take);
  $('title').textContent = song.title || 'Untitled song'; $('artist').textContent = song.artist; $('artist').hidden = !song.artist; document.title = (song.title || 'Listen') + (song.artist ? ' · ' + song.artist : ''); $('len').textContent = clock(len()); wave.setAttribute('aria-valuemax', String(Math.round(len())));
  audio.src = Shares.fileUrl(song.path); $('talk').hidden = !song.comments_on; $('msg').hidden = true; $('song').hidden = false; list(); tick();
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: song.title, artist: song.artist });
}
$('play').addEventListener('click', toggle);
for (const ev of ['play', 'pause', 'ended']) audio.addEventListener(ev, () => { const on = !audio.paused; $('play').dataset.on = String(on); $('play').setAttribute('aria-label', on ? 'Pause' : 'Play'); tick(); });
audio.addEventListener('seeked', tick); audio.addEventListener('error', () => { if (song) $('near').textContent = 'This song couldn’t be loaded. Refresh to try again.'; });
let drag = false; const point = e => { const r = wave.getBoundingClientRect(); go((e.clientX - r.left) / r.width * len()); };
wave.addEventListener('pointerdown', e => { drag = true; try { wave.setPointerCapture(e.pointerId); } catch {} point(e); }); wave.addEventListener('pointermove', e => { if (drag) point(e); }); for (const ev of ['pointerup', 'pointercancel']) wave.addEventListener(ev, () => { drag = false; });
wave.addEventListener('keydown', e => { const d = { ArrowLeft: -5, ArrowRight: 5 }[e.key]; if (d) { e.preventDefault(); go(at + d); } });
document.addEventListener('keydown', e => { if (e.key === ' ' && !/INPUT|TEXTAREA|BUTTON/.test(e.target.tagName) && song) { e.preventDefault(); toggle(); } });
// the comment belongs to the moment you started writing it, not to where the song got to meanwhile
$('body').addEventListener('input', () => { held = $('body').value.trim() ? held ?? at : null; $('send').textContent = 'Comment at ' + clock(held ?? at); });
try { $('name').value = localStorage.getItem('cj-listen-name') || ''; } catch {}
$('form').addEventListener('submit', async e => {
  e.preventDefault(); const text = $('body').value.trim(), name = $('name').value.trim(); if (!text) { $('body').focus(); return; } $('send').disabled = true; $('said').textContent = '';
  try { const c = await Shares.comment(id, +(held ?? at).toFixed(2), name, text); try { localStorage.setItem('cj-listen-name', name); } catch {} comments.push(take(c)); $('body').value = ''; held = null; list(); tick(); $('said').textContent = 'Sent.'; } catch (err) { $('said').textContent = err.message || 'That didn’t send. Try again.'; } finally { $('send').disabled = false; }
});
addEventListener('resize', draw); addEventListener('hashchange', open); open();
