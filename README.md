# Jam Collective · Practice

A drum pad, synth and looper for your phone and computer, with Partner Jam to play together.
Live at https://collective-jam-practice.vercel.app

The whole app is `index.html`: no build step, no dependencies. All sound is made with the Web Audio API.

## What's in it

- **Pads** — 16 pads. Two drum kits (Acoustic Kit, House & Darbuka) and four synths
  (Velvet Strings, Fuzz Lead, Glass Chimes, Picked Bass) with key, scale and the full octave range.
- **Looper** — its own screen. Record pad takes and audio takes (guitar, mic or interface) as tracks,
  with mute, solo, volume, a timeline and a playhead. Loops are 1, 2, 4 or 8 bars and run seamlessly.
- **Metronome** — count-in or keep clicking, shared between linked devices.
- **Partner Jam** — link two devices with a 6-digit code. Pads, loops and recorded audio play on both.
  Use it to jam with a friend, or to play pads on your phone into your computer's loop.
- **Keyboard** — on a computer, `1234 / QWER / ASDF / ZXCV` play the pads. Press `?` for every shortcut.

## Run it locally

Open `index.html` in a browser, or serve the folder so phones on your Wi-Fi can reach it:

    npx serve .

## Deploy

On Vercel it deploys as a static site with the settings in `vercel.json`:

    npx vercel deploy --prod

Or import this repository at vercel.com/new and every push to `main` goes live by itself.

## Partner Jam

Partner Jam uses Supabase Realtime (broadcast and presence) to pass messages between devices.
The project URL and the publishable key are near the top of the script in `index.html`.
The publishable key is meant to be public; never put a secret key in this file.
