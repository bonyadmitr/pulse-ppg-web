# PulseCameraPPG — web test

Test version of a finger-on-camera pulse meter for mobile Safari (iPhone 12 and 16). Not a medical device.

- `index.html`, `src/` — the measurement app: Vite + TypeScript without a framework.
  - `src/worker/` — the worker owns the core: camera frames via `MediaStreamTrackProcessor` on the transferred track,
    measurements one after another without taps (the next one starts when the finger is placed again), torch,
    watchdog, replay of recording files.
  - `src/platform/` — frame features (4×4 grid from NV12/I420/RGBA), dropped frames, finger contact for the start.
  - `src/session/` — one session around the core and its recording (`pulse-ppg-recording` v2).
  - `src/app/`, `src/ui/` — page side: camera choice, IndexedDB (last 10 sessions), screen.
- `public/probe/` — camera probe page and a 50 s recording without the core.
- `vendor/ppg-core/` — prebuilt core library (WebAssembly), built from a private repository. Do not edit.

Every session is recorded on the phone; it leaves the phone only through "Save". A recording replays in the app
("Проиграть файл записи") and in the core's `ppg-replay`, which must reach the same decisions.

```sh
npm ci
npm run dev
npm run check    # Biome, tsc, Vitest (the session tests run the vendored WebAssembly in Node)
npm run build
```

Deployed to GitHub Pages by `.github/workflows/pages.yml` on every push to `main`.
