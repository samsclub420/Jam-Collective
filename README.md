# Jam Collective · Practice

A drum pad, synth and looper for your phone and computer, with Partner Jam to play together.
Live at https://collective-jam-practice.vercel.app

All sound is made in the browser with the Web Audio API. No audio files, no frameworks.

## What's in it

- **Pads** — 16 pads. Five drum kits (Acoustic, House & Darbuka, House, Breakbeat, 808) and four synths
  (Velvet Strings, Fuzz Lead, Glass Chimes, Picked Bass) with key, scale and the full octave range.
- **Looper** — its own screen. Record pad takes and audio takes (guitar, mic or interface) as tracks,
  with mute, solo, volume, a timeline and a playhead. Loops are 1, 2, 4 or 8 bars and run seamlessly.
- **Metronome** — count-in or keep clicking, shared between linked devices.
- **Partner Jam** — link two devices with a 6-digit code. Pads, loops and recorded audio play on both.
  Use it to jam with a friend, or to play pads on your phone into your computer's loop.
- **Keyboard** — on a computer, `1234 / QWER / ASDF / ZXCV` play the pads. Press `?` for every shortcut.

## Working on it

You need Node.js 18 or newer.

    npm install        # once
    npm run dev        # http://localhost:5173, also reachable from phones on your Wi-Fi
    npm run build      # the finished site, in dist/
    npm run preview    # serve dist/ to check the build

The microphone and Partner Jam need HTTPS or localhost. On a phone, test them on the live site.

## Where things are

    index.html                 the page: every button, panel and dialog
    public/                    icons and the web app manifest, served as they are
    src/main.js                starts everything, in order
    src/config.js              Supabase project and the app version (bump APP_BUILD on each release)
    src/styles/                base, pads, controls, looper, dialogs, responsive, then shell.css: the studio
                               look (graphite, ivory, champagne; Instrument Serif and Inter) and the layout
    src/lib/dom.js             $() and the localStorage helper
    src/lib/dialog-fallback.js dialogs for browsers without <dialog>
    src/audio/engine.js        the sound engine: drum kits, synths, voices, looping audio
    src/audio/input.js         audio input: mic or interface, recording, boost, permission
    src/audio/audio-store.js   saved audio takes (IndexedDB)
    src/audio/packs.js         instrument packs and your own sounds: download, store, decode (IndexedDB)
    public/packs/              the pack catalog (index.json) and each pack's notes: grand-piano (Salamander, CC BY 3.0)
                               and 20 General MIDI instruments (FluidR3 GM by Frank Wen, CC BY 3.0)
                               and 20 General MIDI instruments (FluidR3 GM, CC BY 3.0); scratch script: see git log
    src/audio/chords.js        guitar or piano to notes, chords included (Change instrument)
    src/audio/click.js         metronome clock
    src/net/realtime.js        Supabase Realtime connection
    src/net/supabase.js        Supabase over fetch (Auth, the loops table, Storage)
    src/net/auth.js            sign in by email link or code; the session
    src/net/loop-sync.js       saved loops cloud sync (push, pull, tombstones)
    src/audio/loop-library.js  saved loops on this device (IndexedDB) and .jamloop files
    src/app/library.js         the Saved loops panel
    src/app/account.js         sign in / out in that panel, and when to sync
    supabase/migrations/       database and storage setup, run once in the Supabase SQL Editor
    src/app/app.js             state the screen's parts share (instrument, key, scale, octave…)
    src/app/pads.js            pads, keyboard shortcuts, sounds and tuning
    src/app/metronome.js       metronome panel
    src/app/view.js            the five places: Studio, Play, Sounds, Mixer, Projects
    src/app/places.js          the Sounds and Mixer screens (Mixer: per-track EQ, compressor, pan, reverb and delay sends, meters; Master)
    src/app/picker.js          the sound picker (tap the instrument name on Play)
    src/app/notes.js           the note editor (piano roll): Studio → a track's Notes button
    src/app/takes.js           the audio take editor: Studio → an audio track's Edit button
    src/app/record.js          Record: your instruments through an audio interface (input choice, level meter, tuner)
    src/app/export.js          Export: the loop or song rendered offline to a WAV file
    src/app/compose.js         Compose: a built-in pattern generator (drums, bass, chords, melody by style)
    src/app/drawer.js          the instrument drawer under Studio (computer) and the BAR · TEMPO · KEY readouts
    src/app/song.js            Song (its own tab): parts (saved loops, in order) and recordings made straight through the song
    src/app/looper.js          the looper and its screen
    src/app/fullscreen.js      full screen
    src/app/partner.js         Partner Jam
    src/app/shell.js           keyboard help and app start-up

In the browser console, `jam` gives you the engine, input, metronome, connection and shared state.

## Deploy

Vercel builds every push to `main` (settings in `vercel.json`: `npm run build`, output `dist/`).
Pull requests get their own preview link.

## Partner Jam

Partner Jam uses Supabase Realtime (broadcast and presence) to pass messages between devices.
The project URL and publishable key are in `src/config.js`. The publishable key is meant to be public;
never put a secret key in this project.

## Saved loops sync

Saved loops always live on the device first (IndexedDB). Signed in, each loop is also kept in the
`loops` table and its audio in the private `loop-audio` bucket (`<user_id>/<loop_id>/<aid>`, 16-bit PCM),
and other devices pull the changes when the Saved loops panel opens. The newer change wins; deletes travel
as tombstones (`deleted_at`). Row-level security limits every user to their own rows and files.

Setup, once per Supabase project:

1. SQL Editor → New query → paste `supabase/migrations/20261215120000_saved_loops_sync.sql` → Run.
2. Authentication → Sign In / Providers → Email: enabled.
3. Authentication → URL Configuration: Site URL `https://collective-jam-practice.vercel.app`; add
   `https://collective-jam-practice.vercel.app/**` and `http://localhost:5173/**` to Redirect URLs
   (and your Vercel preview domain if you test there).
4. Authentication → Emails → SMTP Settings: turn on custom SMTP (this project sends through Gmail with an
   app password). Supabase only lets you edit the email templates with your own SMTP.
5. Authentication → Emails → Magic link or OTP, and Confirm sign up: put `{{ .Token }}` in the subject and body,
   so the email carries a code. The app asks for that code, which also works from the Home Screen, where an
   email link would open in Safari instead.

To test sync without Supabase in `npm run dev`, point the app at a local stand-in:
`localStorage['cj-dev-supabase-url'] = 'http://localhost:54321'` (dev builds only).

## Share links

Song → Share uploads a finished mix and makes a link (`/listen#<id>`) where anyone can play it and leave comments at a
moment of the song. The page is `listen.html` + `src/listen.js`. Links live in `shares`, comments in `share_comments`, and
the audio in the `shared-songs` bucket. Visitors can't read the tables: they only have the functions `shared_song()` and
`add_share_comment()`. Turning a link off deletes its audio and comments.

Setup, once per Supabase project: SQL Editor → New query → paste `supabase/migrations/20261217200000_share_links.sql` → Run.

## Sounds

Sampled instruments come in packs: `public/packs/<id>/pack.json` lists the recorded notes (MIDI note and file),
and `public/packs/index.json` lists the packs the Sounds screen offers. A pack downloads once into IndexedDB and plays
offline as the Keys sound `pack:<id>`; each key plays the nearest recording, pitched. Your own sounds (Import a sound)
are stored the same way, as a one-note pack played at C4. Credit every pack's source in its `credit` field.
