# PulseCameraPPG — web test

Test version of a finger-on-camera pulse meter for mobile Safari (iPhone 12 and 16). Not a medical device.

- `index.html`, `src/` — the measurement app: Vite + TypeScript without a framework.
  - `src/worker/` — the worker owns the core: camera frames via `MediaStreamTrackProcessor` on the transferred track,
    one measurement per tap (camera and torch on with «Измерить», off with the result), torch, watchdog.
  - `src/platform/` — frame features (4×4 grid from NV12/I420/RGBA), dropped frames.
  - `src/session/` — one session around the core and its recording (`pulse-ppg-recording` v2).
  - `src/app/`, `src/ui/` — page side: camera choice, IndexedDB (last 10 sessions), screen.
- `public/probe/` — camera probe page and a 50 s recording without the core.
- `vendor/ppg-core/` — prebuilt core library (WebAssembly), built from a private repository. Do not edit.

Every measurement is recorded on the phone (the last 10) with a general journal; they leave the phone only through
«Отправить журнал и замеры» (one file). A recording replays in the core's `ppg-replay`, which must reach the same
decisions. Debug pages: `public/probe/`.

```sh
npm ci
npm run dev
npm run check    # Biome, tsc, Vitest (the session tests run the vendored WebAssembly in Node)
npm run build
```

Deployed to GitHub Pages by `.github/workflows/pages.yml` on every push to `main`.
