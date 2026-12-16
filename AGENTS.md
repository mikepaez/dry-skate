# AGENTS.md — Dry Skate window planner

Guidance for coding agents working in this repo.

## What this is

A static web app that ranks dry inline speed skating windows for the next 7 days. The default
spot is the REKO Roller Club Zemst track: `REKO Eppegem (de Waterleest)`, Waterleestweg 4,
1980 Eppegem, Belgium, `50.970715, 4.449087`, `Europe/Brussels`. Weather comes from Open-Meteo,
which needs no API key.

## Hard constraints (do not break)

- **No frameworks, no build step, no dependencies, no API keys.** Don't add npm packages,
  bundlers or transpilers.
- **`file://` must work.** Load scripts with classic `<script src>` in this order:
  `js/model.js` → `js/api.js` → `js/app.js`. Never use `type="module"`, `import` or `fetch()` of
  local files, because Chrome blocks them under `file://`. The PWA manifest `<link>` is added only
  when `location.protocol` is http(s), for the same reason.
- **`js/model.js` stays pure.** It must not touch the DOM, call `fetch`, read the clock
  (`Date.now()`) or use `localStorage`. "Now" comes in as a `nowLocal` string, and the ICS
  `dtstamp` comes in as a `Date`.
- `model.js` and `api.js` use a UMD wrapper: `module.exports` in Node, `window.DrySkateModel` /
  `window.DrySkateApi` in the browser. Keep that wrapper, and keep the code ES5-ish so it runs as
  a classic script.
- Times are **local wall-clock strings** (`"YYYY-MM-DDTHH:MM"`), exactly as Open-Meteo returns
  them with `timezone=Europe/Brussels`. Don't parse them into host-timezone `Date`s. Use
  `addMinutesLocal`, `weekdayOf` and `formatDayLabel`, which do their arithmetic in UTC.
- Units are metric (°C, mm, km/h, %, W/m²) on a 24-hour clock.
- This repo has no `CLAUDE.md`. This file is the agent guide.

## Architecture

| File | Responsibility |
|---|---|
| `js/model.js` | Magnus/VPD physics, `evaporationRate`, `isDewCondition`, `normalizeForecast`, `simulateSurfaceWetness` (water film 0–1.5 mm, dew trap +0.08 mm/h up to 0.35 mm), `scoreHour` (0–100, `go`/`caution`/`skip` with a reason), `analyzeForecast` (whole pipeline + `now` + `nextDry`), `findBestWindows` (availability filter, rolling 1/1.5/2/3 h windows, non-overlapping, `maxPerDay`), `buildIcsEvent` (RFC 5545), `icsFileName`. |
| `js/api.js` | `buildForecastUrl`, `fetchForecast(spot, {force})` with a 15-min `localStorage` cache and a stale-cache fallback when offline (returns `{data, fetchedAt, fromCache, stale, error}`), `searchPlaces` (Open-Meteo geocoding), a 12 s timeout. Everything degrades gracefully when storage is missing. |
| `js/app.js` | DOM rendering only: header, "Right now" pill, filters, window cards, timeline, hour sheet, spots dialog, add-spot search, `.ics` download (Blob + `a[download]`). Keeps prefs, spots and the active spot in `localStorage` under `dryskate:*`. Exposes `window.DrySkateApp` for tests. |
| `index.html` / `css/styles.css` | Mobile-first layout (16 pills per day fit at 390 px), light and dark themes, green/amber/red status colours. |
| `manifest.webmanifest`, `icons/icon.svg` | Installable PWA on GitHub Pages. |

### Surface thresholds (`SURFACES` in model.js)

| Surface | Dry when film is | Damp (caution) up to | Above that | Drying factor |
|---|---|---|---|---|
| `track` | ≤ 0.02 mm | 0.10 mm | wet = skip | 1.0 |
| `road` | ≤ 0.06 mm | 0.25 mm | wet = skip | 0.85 |

### Hard skip rules

- Any rain this hour.
- A wet film.
- ≤ 2 °C with any moisture (black ice).

Dew risk, a damp film or a rain chance ≥ 70 % caps the score at 69 (caution).

If you change thresholds or formulas, update the README's "How the model works" section and the
tests that pin those numbers.

## Commands

```sh
node --test                       # all suites (tests/*.test.js), incl. live network + headless Chrome
SKIP_LIVE=1 node --test           # deterministic only (no network, no browser)
node --test tests/model.test.js   # a single suite
node tests/browser-check.js DIR   # headless Chrome via CDP over file://, prints JSON, writes screenshots to DIR
python3 -m http.server 8000       # optional local server (to test the PWA manifest)
```

`npm test`, `npm run test:unit` and `npm run check:browser` wrap these. There is no
`npm install` step. Node ≥ 22 is required because the browser check uses the global `WebSocket`.

### Test suites

- `tests/model.test.js` covers Magnus/VPD/dew point, wetness accumulation and drying, the dew
  trap, track vs road, black ice, scoring and reasons, window ranking, non-overlap, availability,
  next dry hour, and the ICS format (CRLF, folding, escaping, TZID/UTC, stable UID). Fixtures are
  built with `makeRaw()`, starting on Mon 14 Dec 2026.
- `tests/api.test.js` covers the cache TTL, forced refetch, the stale fallback when offline and
  the geocoder mapping. It stubs `fetch` and `localStorage`.
- `tests/smoke.test.js` runs a live Open-Meteo forecast and geocoding call for REKO, then the
  headless Chrome check: zero console errors, the app renders, no horizontal overflow at 390 px,
  and the hour sheet opens. These tests skip themselves when the network or Chrome is missing,
  or when `SKIP_LIVE` is set.

## Conventions

- Keep UI strings short and in plain English. Every hour and every window needs a "why".
- Escape all dynamic HTML in `app.js` with `esc()`. Spot names come from user search results.
- Before you finish, run `SKIP_LIVE=1 node --test`, then `node --test` if you have network access.
- Don't commit generated `.ics` files or screenshots.
