# Dry Skate — window planner

Find the **dry** inline speed skating windows for the next 7 days at the
**REKO Roller Club Zemst** outdoor track in Eppegem, or at any other track or road loop you add.

Most weather apps only tell you whether it rains. A smooth coated speed-skating track is
also ruined by **water left over from earlier rain** and by **dew/condensation** on clear,
humid Belgian evenings. Dry Skate simulates the water film on the surface hour by hour and
ranks the best sessions that fit your schedule. Each session has a one-tap **+ Calendar (.ics)** button.

- Default spot: **REKO Eppegem (de Waterleest)**, Waterleestweg 4, 1980 Eppegem, Belgium
  (50.970715, 4.449087), times in `Europe/Brussels`, metric units, 24-hour clock.
- Free weather data from [Open-Meteo](https://open-meteo.com/). No account or API key is needed.
- Plain HTML/CSS/JS. There are no frameworks, no build step and no dependencies.

## Use it

### Open locally

Double-click `index.html` or open it in any modern browser (`file://` works). All scripts are
classic `<script src>` files, so the browser raises no module/CORS errors. Only the PWA manifest
is skipped under `file://`.

You can also serve the folder:

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

### Free hosting on GitHub Pages (phone home-screen app)

1. Create a GitHub repository and push this folder to it:
   ```sh
   git remote add origin git@github.com:<you>/dry-skate.git
   git push -u origin main
   ```
2. On GitHub, go to **Settings → Pages → Build and deployment**, set **Source: Deploy from a branch**,
   choose **Branch: `main` / `(root)`** and click **Save**.
3. After about a minute the app is live at `https://<you>.github.io/dry-skate/`.
4. Add it to your phone's home screen:
   - **iPhone (Safari):** Share → **Add to Home Screen**.
   - **Android (Chrome):** ⋮ menu → **Add to Home screen** / **Install app**.

   It then opens full-screen like an app (via `manifest.webmanifest`).

## What you see

| Area | What it does |
|---|---|
| **Header** | Spot selector, **Right now** pill (Dry / Damp / Wet / Raining, plus the next dry time), refresh, and the spots & settings drawer. |
| **Quick filters** | Availability (*After work + Weekends* = Mon–Fri 17–21 and Sat–Sun 08–20, *All day* = 07–22, or *Custom* hours), session length (1 h / 1.5 h / 2 h / 3 h), surface (*REKO Track* or *Road*), and **+ Add spot**. |
| **Top dry windows** | Ranked, non-overlapping sessions. Each card shows a score badge (green GO / amber CAUTION), a daylight or after-dark note, temp, RH, dew margin, wind and rain chance, a plain-English **Why** and **+ Calendar (.ics)**. |
| **7-day timeline** | One row per day with colour-coded hours from 07 to 22. Tap an hour to see its wetness film, rain, rain %, temperature, RH, dew point and margin, wind, sun W/m², drying rate and the reason. |

Preferences, saved spots and the last forecasts are stored in your browser's `localStorage`.
Forecasts are cached for 15 minutes. When you're offline, the app shows the last cached forecast
and the time it was fetched.

## How the model works (`js/model.js`)

1. **Data.** Open-Meteo hourly `temperature_2m`, `relative_humidity_2m`, `dew_point_2m`,
   `precipitation`, `precipitation_probability`, `wind_speed_10m`, `shortwave_radiation`,
   `cloud_cover` and `weather_code`, plus daily `sunrise`/`sunset`, with `past_days=1&forecast_days=7`.
2. **Surface wetness simulation.** The simulation starts 24 h in the past, so last night's rain
   still counts this morning. A water film `wetnessMm` (0 to 1.5 mm) changes each hour:
   - **Rain** adds its amount to the film, up to 1.5 mm.
   - **Dew trap.** When the dew margin (temp − dew point) is ≤ 1.2 °C or RH ≥ 93 %, and sun < 50 W/m²,
     the film grows by +0.08 mm/h up to 0.35 mm.
   - **Evaporation.** In any other dry hour the film shrinks by
     `VPD × (0.30 + 0.04 × wind) + 0.0007 × sun`. VPD comes from the Magnus formula.
     The film can lose more than 1 mm/h on a sunny, breezy afternoon but only about 0.05 mm/h
     in still 88 % RH winter air.
   - **Surfaces.** *Track* counts as dry at ≤ 0.02 mm and damp up to 0.10 mm.
     *Road* counts as dry at ≤ 0.06 mm and damp up to 0.25 mm, and dries 15 % slower.
3. **Hour score (0–100).** Each hour is rated `go` (≥ 70), `caution` (45–69) or `skip` (< 45).
   - The score drops for surface water, rain probability, dew risk, high RH, strong wind and cold.
   - Any rain this hour, or a wet film, is an automatic skip. So is ≤ 2 °C with any moisture (black-ice risk).
   - Below 5 °C the hour carries a cold-wheel note.
   - Every hour comes with a reason, e.g.
     *“Still damp · 1.4 mm rain 2h ago · 88% RH · … (est. dry ~16:00)”*.
4. **Best windows.** Rolling windows that fit your availability are scored
   0.65 × mean + 0.35 × worst hour. Any skip hour excludes a window. GO windows rank before
   CAUTION windows. The app shows at most 2 windows per day and never shows two that overlap.
5. **Calendar.** `.ics` export follows RFC 5545: CRLF line endings, `TZID=Europe/Brussels`
   with a `VTIMEZONE` block, UTC times for spots in other time zones, escaped text, lines folded
   at 75 octets, a stable `UID` and a 1-hour reminder.

The model is an estimate. Always look at the track before you skate.

## Development

```
index.html            markup; loads js/model.js → js/api.js → js/app.js
css/styles.css        mobile-first styles, light + dark
js/model.js           pure physics, scoring, window finder, .ics builder (browser + Node)
js/api.js             Open-Meteo forecast + geocoding client, localStorage cache
js/app.js             UI rendering, filters, spots, .ics download
manifest.webmanifest  PWA manifest; icons/icon.svg
tests/                node:test suites + headless Chrome checker
```

```sh
npm test                 # = node --test : unit + API + live Open-Meteo + headless Chrome
npm run test:unit        # = SKIP_LIVE=1 node --test : offline/deterministic only
node tests/browser-check.js /tmp/shots   # browser check + phone/desktop screenshots
```

The live tests skip themselves when there is no network. The browser check skips itself when
Chrome/Chromium isn't installed; set `CHROME_BIN` to use another binary.

Weather data © Open-Meteo.com, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
