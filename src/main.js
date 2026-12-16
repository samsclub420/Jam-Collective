// Practice · Collective Jam
import './styles/base.css';
import './styles/pads.css';
import './styles/controls.css';
import './styles/looper.css';
import './styles/dialogs.css';
import './styles/responsive.css';
import './styles/shell.css';
import './lib/dialog-fallback.js';
import { app } from './app/app.js';
import { Engine } from './audio/engine.js';
import { Input } from './audio/input.js';
import { Click } from './audio/click.js';
import { Realtime } from './net/realtime.js';
import { Auth } from './net/auth.js';
import { LoopSync } from './net/loop-sync.js';
import { initPads } from './app/pads.js';
import { initMetronome } from './app/metronome.js';
import { initView } from './app/view.js';
import { initLooper } from './app/looper.js';
import { initLibrary } from './app/library.js';
import { initAccount } from './app/account.js';
import { initPlaces } from './app/places.js';
import { initSong } from './app/song.js';
import { initPicker } from './app/picker.js';
import { initNotes } from './app/notes.js';
import { initTakes } from './app/takes.js';
import { initRecord } from './app/record.js';
import { initExport } from './app/export.js';
import { initCompose } from './app/compose.js';
import { initDrawer } from './app/drawer.js';
import { initFullscreen } from './app/fullscreen.js';
import { initPartner } from './app/partner.js';
import { initShell } from './app/shell.js';
import { initRefresh } from './app/refresh.js';

// Same order the single-file version ran in.
initPads();
initMetronome();
initView();
initLooper();
initLibrary();
initAccount();
initPlaces();
initSong();
initPicker();
initNotes();
initTakes();
initRecord();
initExport();
initCompose();
initDrawer();
initFullscreen();
initPartner();
initShell();
initRefresh();

// Handy from the browser console when something misbehaves.
window.jam = { app, Engine, Input, Click, Realtime, Auth, LoopSync };
