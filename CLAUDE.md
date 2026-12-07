# pulse-ppg-web

Public repo (GitHub Pages). Map: `README.md`. Requirements: the private docs (`../docs/design/2026-12-07-web-version-design.md`
§4.3–§6); start a session from the latest `../docs/plans/*-handoff.md`. Nothing from `../docs/` goes here.

- `vendor/ppg-core/` is a release of the private core (`core/scripts/release-web.sh`): never edit it by hand.
- Recording values must equal what the core received: features are rounded (`roundFeature`) before both.
- A recording made by the app must replay through `core/ppg-replay --strict` with 0 divergences.
- Checks: `npm run check && npm run build`. No phone recordings in this repo (they are personal data).
