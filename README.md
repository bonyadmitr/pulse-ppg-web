# PulseCameraPPG — web test

Test version of a finger-on-camera pulse meter for mobile Safari. Not a medical device.

- `public/probe/` — camera probe page: what Safari on this phone can do (cameras, torch, frame access, fps).
- `vendor/ppg-core/` — prebuilt core library (WebAssembly), built from a private repository.

```sh
npm ci
npm run dev
npm run check
```

Deployed to GitHub Pages by `.github/workflows/pages.yml` on every push to `main`.
