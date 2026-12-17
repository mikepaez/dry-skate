'use strict';
/*
 * Unit tests for js/model.js — Node stdlib only (node:test + node:assert).
 * Run: node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../js/model.js');

// ---------------------------------------------------------------------------
// Synthetic Open-Meteo responses
// ---------------------------------------------------------------------------

const BASE = { temp: 12, rh: 65, precip: 0, prob: 5, wind: 12, rad: 0, cloud: 30, code: 1 };

/**
 * Build a raw Open-Meteo-shaped response.
 * start: local "YYYY-MM-DDT00:00", days: number of days, fn(i, time, hour) → overrides.
 * By default: daytime sunshine 07–16, a 3 °C dew margin.
 */
function makeRaw({ start = '2026-12-14T00:00', days = 8, fn = () => ({}) } = {}) {
  const hourly = {
    time: [], temperature_2m: [], relative_humidity_2m: [], dew_point_2m: [], soil_temperature_0cm: [],
    precipitation: [], precipitation_probability: [], wind_speed_10m: [], shortwave_radiation: [],
    cloud_cover: [], weather_code: []
  };
  const daily = { time: [], sunrise: [], sunset: [] };
  for (let i = 0; i < days * 24; i++) {
    const time = M.addMinutesLocal(start, i * 60);
    const hour = +time.slice(11, 13);
    const o = Object.assign({}, BASE, { rad: hour >= 9 && hour <= 15 ? 150 : 0 }, fn(i, time, hour));
    const dew = o.dew != null ? o.dew : M.dewPointFromRh(o.temp, o.rh);
    hourly.time.push(time);
    hourly.temperature_2m.push(o.temp);
    hourly.relative_humidity_2m.push(o.rh);
    hourly.dew_point_2m.push(Math.round(dew * 10) / 10);
    hourly.soil_temperature_0cm.push(o.surfaceTemp != null ? o.surfaceTemp : o.temp);
    hourly.precipitation.push(o.precip);
    hourly.precipitation_probability.push(o.prob);
    hourly.wind_speed_10m.push(o.wind);
    hourly.shortwave_radiation.push(o.rad);
    hourly.cloud_cover.push(o.cloud);
    hourly.weather_code.push(o.code);
    if (hour === 0) {
      daily.time.push(time.slice(0, 10));
      daily.sunrise.push(time.slice(0, 10) + 'T08:40');
      daily.sunset.push(time.slice(0, 10) + 'T16:40');
    }
  }
  return { timezone: 'Europe/Brussels', utc_offset_seconds: 3600, hourly, daily };
}

/** Minimal hour record for simulateSurfaceWetness / scoreHour. */
function hour(over) {
  const h = Object.assign({ time: '2026-12-16T12:00', date: '2026-12-16', hour: 12 }, BASE, over);
  if (h.dew != null) h.dewPoint = h.dew;
  if (h.dewPoint == null) h.dewPoint = M.dewPointFromRh(h.temp, h.rh);
  h.dewSpread = Math.round((h.temp - h.dewPoint) * 10) / 10;
  h.precipProb = h.prob;
  return h;
}
function series(n, over) {
  return Array.from({ length: n }, (_, i) => hour(Object.assign({
    time: M.addMinutesLocal('2026-12-16T00:00', i * 60), hour: i % 24
  }, typeof over === 'function' ? over(i) : over)));
}

// ---------------------------------------------------------------------------
// Physics
// ---------------------------------------------------------------------------

test('Magnus saturation vapour pressure matches reference values', () => {
  assert.ok(Math.abs(M.saturationVaporPressure(0) - 0.6108) < 1e-4);
  assert.ok(Math.abs(M.saturationVaporPressure(20) - 2.338) < 0.005);
  assert.ok(Math.abs(M.saturationVaporPressure(30) - 4.243) < 0.01);
  assert.ok(M.saturationVaporPressure(25) > M.saturationVaporPressure(15), 'monotonic in temperature');
});

test('VPD is zero at saturation and grows with dryness and warmth', () => {
  assert.equal(M.vaporPressureDeficit(15, 100), 0);
  assert.ok(Math.abs(M.vaporPressureDeficit(20, 50) - 1.169) < 0.005);
  assert.ok(M.vaporPressureDeficit(20, 40) > M.vaporPressureDeficit(20, 80));
  assert.ok(M.vaporPressureDeficit(25, 60) > M.vaporPressureDeficit(5, 60));
  assert.equal(M.vaporPressureDeficit(20, 130), 0, 'RH clamped to 100');
});

test('Dew point from RH round-trips through Magnus', () => {
  for (const [t, rh] of [[20, 50], [5, 90], [-3, 80], [28, 35]]) {
    const td = M.dewPointFromRh(t, rh);
    const rhBack = 100 * M.saturationVaporPressure(td) / M.saturationVaporPressure(t);
    assert.ok(Math.abs(rhBack - rh) < 0.01, `round trip ${t}°C/${rh}%`);
  }
  assert.ok(Math.abs(M.dewPointFromRh(20, 50) - 9.26) < 0.05);
  assert.ok(Math.abs(M.dewPointFromRh(10, 100) - 10) < 1e-9);
});

test('Evaporation: sunny breezy afternoon is >10x faster than still humid winter air; surface temp scales Dalton VPD', () => {
  const summer = M.evaporationRate({ temp: 21, rh: 50, wind: 18, rad: 650 }, 'track');
  const winter = M.evaporationRate({ temp: 6, rh: 88, wind: 3, rad: 10 }, 'track');
  assert.ok(summer > 1.0, `summer ${summer}`);
  assert.ok(winter < 0.08, `winter ${winter}`);
  assert.ok(summer / winter > 10);
  assert.ok(M.evaporationRate({ temp: 12, rh: 70, wind: 20, rad: 0 }) > M.evaporationRate({ temp: 12, rh: 70, wind: 2, rad: 0 }), 'wind helps');
  assert.ok(M.evaporationRate({ temp: 12, rh: 70, wind: 5, rad: 500 }) > M.evaporationRate({ temp: 12, rh: 70, wind: 5, rad: 0 }), 'sun helps');
  const warmPavement = M.evaporationRate({ temp: 10, surfaceTemp: 12, rh: 80, wind: 8, rad: 0 }, 'track');
  const airOnly = M.evaporationRate({ temp: 10, rh: 80, wind: 8, rad: 0 }, 'track');
  const coldPavement = M.evaporationRate({ temp: 10, surfaceTemp: 8, rh: 80, wind: 8, rad: 0 }, 'track');
  assert.ok(warmPavement > airOnly && airOnly > coldPavement, 'warmer ground dries faster, colder slower');
  // Ground below dew point gives zero VPD-driven evaporation when dark
  assert.equal(M.evaporationRate({ temp: 10, surfaceTemp: 5, rh: 85, wind: 10, rad: 0 }, 'track'), 0);
});

// ---------------------------------------------------------------------------
// Wetness simulation
// ---------------------------------------------------------------------------

test('Rain accumulates into the film and is capped per surface (0.55 mm track, 0.85 mm road)', () => {
  const input = series(4, (i) => ({ precip: i < 3 ? 0.4 : 0, rh: 90, temp: 8, wind: 2, cloud: 100 }));
  const track = M.simulateSurfaceWetness(input, { surface: 'track' });
  assert.equal(track[0].wetnessMm, 0.4);
  assert.equal(track[1].wetnessMm, M.SURFACES.track.maxFilmMm);
  assert.equal(track[2].wetnessMm, M.SURFACES.track.maxFilmMm);
  assert.equal(track[2].surfaceState, 'wet');
  assert.equal(track[2].hoursSinceRain, 0);
  assert.equal(track[3].hoursSinceRain, 1);
  assert.ok(Math.abs(track[3].lastRainMm - 1.2) < 1e-9, 'rain spell total remembered');

  const road = M.simulateSurfaceWetness(input, { surface: 'road' });
  assert.equal(road[0].wetnessMm, 0.4);
  assert.equal(road[1].wetnessMm, 0.8);
  assert.equal(road[2].wetnessMm, M.SURFACES.road.maxFilmMm);
  assert.equal(road[2].wetnessMm, M.MAX_FILM_MM);
});

test('Same rain dries in ~1h in sun + wind but stays wet for many hours at 88% RH in still winter air', () => {
  const rainThen = (after) => (i) => (i === 0 ? { precip: 1.2, rh: 95 } : after);
  const sunny = M.simulateSurfaceWetness(series(6, rainThen({ temp: 20, rh: 50, wind: 18, rad: 600 })));
  const winter = M.simulateSurfaceWetness(series(12, rainThen({ temp: 6, rh: 88, wind: 3, rad: 10, dew: 2.5, cloud: 100 })));
  assert.equal(sunny[1].wetnessMm, 0, 'dry after one sunny breezy hour');
  assert.equal(sunny[1].surfaceState, 'dry');
  assert.ok(winter[6].wetnessMm > 0.2, `still ${winter[6].wetnessMm} mm after 6 h`);
  assert.equal(winter[6].surfaceState, 'wet');
  assert.ok(winter[8].wetnessMm > 0.1, `still ${winter[8].wetnessMm} mm after 8 h`);
  // monotonic drying without rain
  for (let i = 2; i < winter.length; i++) assert.ok(winter[i].wetnessMm <= winter[i - 1].wetnessMm);
});

test('Overnight rain from the past day still affects the next morning (past_days=1 warm-up)', () => {
  const raw = makeRaw({
    days: 3,
    fn: (i, t, h) => (i >= 20 && i <= 23 ? { precip: 1.0, rh: 95, prob: 90 } // rain 20:00–23:00 on day 1
      : i > 23 && i < 34 ? { temp: 7, rh: 89, wind: 4 } : {})
  });
  const a = M.analyzeForecast(raw, { nowLocal: '2026-12-15T07:30' });
  const morning = a.hours.find((h) => h.time === '2026-12-15T07:00');
  assert.notEqual(morning.surfaceState, 'dry');
  assert.equal(morning.status, 'skip');
  assert.match(morning.reason, /^(Wet track|Still damp) · \d+\.\d mm rain \d+h ago/);
  assert.match(morning.reason, /\(est\. dry ~\d\d:00\)$/);
  assert.equal(a.now.index, morning.index);
  assert.ok(a.now.nextDry && a.now.nextDry.index > morning.index, 'next dry hour lies in the future');
});

test('Dew trap: a clear humid evening (dew margin ≤ 1.2°C, no sun) builds a damp film', () => {
  const out = M.simulateSurfaceWetness(series(8, { temp: 7, dew: 6.2, rh: 95, wind: 2, rad: 0, prob: 0 }));
  assert.ok(out.every((h) => h.dewRisk));
  assert.equal(out[0].wetnessMm, M.DEW_RATE_MM_H);
  assert.equal(out[7].wetnessMm, M.DEW_CAP_MM, 'capped at the dew maximum');
  assert.ok(out.every((h) => h.wetSource === 'dew'));
  const scored = M.scoreHour(out[0], 'track');
  assert.notEqual(scored.status, 'go', 'even the first dewy hour is not a go');
  assert.match(scored.reason, /dew\/condensation film/);
  assert.ok(scored.notes.some((n) => /Dew\/condensation risk/.test(n)));
});

test('Dew trap respects cloud cover, wind, ground temperature and fog', () => {
  // Legacy 4-arg calls stay conservative (assume clear & calm)
  assert.equal(M.isDewCondition(10, 7, 93, 0), true, 'RH 93 with 3°C spread');
  assert.equal(M.isDewCondition(10, 8.8, 80, 0), true, 'spread exactly 1.2');
  assert.equal(M.isDewCondition(10, 8.7, 80, 0), false, 'spread 1.3, RH 80');
  assert.equal(M.isDewCondition(10, 9.5, 97, 120), false, 'sun ≥ 50 W/m² prevents dew');
  // Overcast + moderate wind with ground above dew point does NOT condense
  assert.equal(M.isDewCondition(8.6, 7.4, 93, 0, { surfaceTemp: 7.8, cloud: 100, wind: 12 }), false, 'overcast prevents radiative dew');
  assert.equal(M.isDewCondition(8.5, 7.4, 93, 0, { surfaceTemp: 8.0, cloud: 10, wind: 18 }), false, 'wind mixes away radiative dew');
  // Direct surface condensation (ground ≤ dew point) triggers even under clouds/breeze
  assert.equal(M.isDewCondition(5.0, 3.5, 90, 0, { surfaceTemp: 3.4, cloud: 90, wind: 16 }), true, 'ground below dew point condenses');
  // Fog / saturated air (RH ≥ 97%) triggers even under clouds
  assert.equal(M.isDewCondition(7.5, 7.0, 98, 0, { surfaceTemp: 7.2, cloud: 100, wind: 10 }), true, 'foggy air wets surfaces');
  const sunny = M.simulateSurfaceWetness(series(3, { temp: 10, dew: 9.5, rh: 97, rad: 200 }));
  assert.ok(sunny.every((h) => h.wetnessMm === 0));
});

test('Reality-check anchor resets the simulated film at the anchored hour and propagates forward', () => {
  const wetRaw = makeRaw({
    days: 2,
    fn: (i, t, h) => (i >= 18 && i <= 25 ? { precip: 0.4, rh: 92, cloud: 100, wind: 8 } : { temp: 9, rh: 82, cloud: 100, wind: 10 })
  });
  // Without anchor, 2026-12-15T01:00 (i=25) is raining & wet; 02:00 is still wet
  const base = M.analyzeForecast(wetRaw, { nowLocal: '2026-12-15T01:20' });
  assert.equal(base.now.label, 'Raining');
  assert.equal(base.now.hour.status, 'skip');

  // Anchor "dry" at 01:20 clears film and overrides light forecast rain for that hour
  const dryAnchored = M.analyzeForecast(wetRaw, {
    nowLocal: '2026-12-15T01:20',
    anchor: { time: '2026-12-15T01:20', state: 'dry' }
  });
  assert.equal(dryAnchored.now.label, 'Dry');
  assert.equal(dryAnchored.now.hour.wetnessMm, 0);
  assert.equal(dryAnchored.now.hour.anchored, 'dry');
  assert.match(dryAnchored.now.hour.reason, /marked dry now/);
  assert.equal(dryAnchored.hours[dryAnchored.nowIndex + 1].surfaceState, 'dry', 'stays dry into next hour');

  // Anchor "wet" on a dry forecast seeds wetAnchorMm and dries over subsequent hours
  const dryRaw = makeRaw({ days: 2, fn: () => ({ temp: 10, rh: 85, wind: 8, rad: 0, cloud: 100 }) });
  const wetAnchored = M.analyzeForecast(dryRaw, {
    nowLocal: '2026-12-15T10:15',
    anchor: { time: '2026-12-15T10:15', state: 'wet' }
  });
  assert.equal(wetAnchored.now.label, 'Wet');
  assert.equal(wetAnchored.now.hour.wetnessMm, M.SURFACES.track.wetAnchorMm);
  assert.equal(wetAnchored.now.hour.status, 'skip');
  assert.match(wetAnchored.now.hour.reason, /marked wet now/);
  const nextH = wetAnchored.hours[wetAnchored.nowIndex + 1];
  assert.ok(nextH.wetnessMm < wetAnchored.now.hour.wetnessMm, 'begins drying after anchored hour');
  assert.match(nextH.reason, /marked wet 1h ago/);
});

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

test('Dry, mild, breezy hour scores GO with a plain-English reason', () => {
  const [h] = M.simulateSurfaceWetness(series(1, { temp: 14, rh: 64, dew: 7.8, wind: 12, prob: 0 }));
  const r = M.scoreHour(h, 'track');
  assert.equal(r.status, 'go');
  assert.ok(r.score >= 90, `score ${r.score}`);
  assert.match(r.reason, /^Dry track · 0 mm last 1h\+ · 64% RH · dew margin 6\.2°C · 12 km\/h wind$/);
});

test('Track is stricter than road for the same thin film; road dries slower', () => {
  const h = hour({ wetnessMm: 0.05, temp: 12, rh: 70, wind: 10, prob: 0, rainSeen: true, hoursSinceRain: 3, lastRainMm: 0.4 });
  const track = M.scoreHour(Object.assign({}, h, { surfaceState: M.surfaceStateFor(0.05, 'track') }), 'track');
  const road = M.scoreHour(Object.assign({}, h, { surfaceState: M.surfaceStateFor(0.05, 'road') }), 'road');
  assert.equal(M.surfaceStateFor(0.05, 'track'), 'damp');
  assert.equal(M.surfaceStateFor(0.05, 'road'), 'dry');
  assert.equal(track.status, 'caution');
  assert.equal(road.status, 'go');
  assert.ok(road.score > track.score);
  assert.equal(M.surfaceStateFor(0.15, 'track'), 'wet');
  assert.equal(M.surfaceStateFor(0.15, 'road'), 'damp');
  const c = { temp: 12, rh: 70, wind: 10, rad: 100 };
  assert.ok(M.evaporationRate(c, 'road') < M.evaporationRate(c, 'track'));
});

test('Black ice: ≤ 2°C with any moisture is an automatic skip; cold dry air only warns', () => {
  const icy = M.scoreHour(hour({ temp: 1.5, rh: 92, wetnessMm: 0, surfaceState: 'dry', prob: 0 }), 'track');
  assert.equal(icy.status, 'skip');
  assert.ok(icy.iceRisk);
  assert.ok(icy.score <= 5);
  assert.ok(icy.notes.some((n) => /Black-ice/.test(n)));

  const coldDry = M.scoreHour(hour({ temp: 1.5, rh: 55, wetnessMm: 0, surfaceState: 'dry', prob: 0 }), 'road');
  assert.equal(coldDry.iceRisk, false);

  const chilly = M.scoreHour(hour({ temp: 4, rh: 60, wetnessMm: 0, surfaceState: 'dry', prob: 0 }), 'track');
  assert.equal(chilly.status, 'go');
  assert.ok(chilly.notes.some((n) => /Cold wheels/.test(n)));

  // Cold ground (≤ 2°C) triggers black ice even when 2m air is slightly warmer
  const coldGround = M.scoreHour(hour({ temp: 3.2, surfaceTemp: 1.4, rh: 91, wetnessMm: 0, surfaceState: 'dry', prob: 0 }), 'track');
  assert.equal(coldGround.status, 'skip');
  assert.equal(coldGround.iceRisk, true);
  assert.ok(coldGround.notes.some((n) => /ground 1\.4°C/.test(n)));
});

test('Rain this hour and wet film are hard skips; high rain probability caps at caution', () => {
  const raining = M.scoreHour(hour({ precip: 0.3, wetnessMm: 0.3, surfaceState: 'wet', prob: 90 }), 'road');
  assert.equal(raining.status, 'skip');
  assert.match(raining.reason, /^Raining · 0\.3 mm\/h/);
  const risky = M.scoreHour(hour({ prob: 75, wetnessMm: 0, surfaceState: 'dry' }), 'track');
  assert.notEqual(risky.status, 'go');
  const damp = M.scoreHour(hour({
    wetnessMm: 0.06, surfaceState: 'damp', rh: 88, rainSeen: true, hoursSinceRain: 2, lastRainMm: 1.4, time: '2026-12-16T13:00'
  }), 'track', { estDryTime: '2026-12-16T16:00' });
  assert.match(damp.reason, /^Still damp · 1\.4 mm rain 2h ago · 88% RH .*\(est\. dry ~16:00\)$/);
  const tomorrow = M.scoreHour(hour({ wetnessMm: 1, surfaceState: 'wet', rainSeen: true, hoursSinceRain: 1, lastRainMm: 3 }),
    'track', { estDryTime: '2026-12-17T09:00' });
  assert.match(tomorrow.reason, /\(est\. dry Thu 09:00\)$/);
});

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

// Mon 14 Dec – Mon 21 Dec 2026. Rain Tue 15 Dec 12:00–18:00, Thu 17 all day, otherwise dry but
// a bit humid (86 % RH), except a perfect sunny Saturday late morning.
const WEEK = makeRaw({
  fn: (i, t, h) => {
    const d = t.slice(0, 10);
    if (d === '2026-12-15' && h >= 12 && h <= 18) return { precip: 1.0, prob: 90, rh: 94 };
    if (d === '2026-12-17') return { precip: 0.5, prob: 95, rh: 95 };
    if (d === '2026-12-19' && h >= 10 && h <= 13) return { wind: 4, rad: 400, temp: 14, rh: 55 }; // perfect Sat
    return { rh: 86 };
  }
});

test('Windows: non-overlapping, ranked, inside after-work/weekend availability', () => {
  const a = M.analyzeForecast(WEEK, { nowLocal: '2026-12-14T12:10' });
  const ws = M.findBestWindows(a, { durationH: 2, availability: 'afterwork', limit: 20, maxPerDay: 10 });
  assert.ok(ws.length >= 5);
  for (const w of ws) {
    const weekend = M.isWeekend(w.date);
    const [s, e] = weekend ? [8, 20] : [17, 21];
    const startH = +w.startLabel.slice(0, 2);
    assert.ok(startH >= s && startH + 2 <= e, `${w.dayLabel} ${w.startLabel} within ${s}-${e}`);
    assert.ok(w.startTime > '2026-12-14T12:10', 'after now');
    assert.notEqual(w.status, 'skip');
    assert.ok(w.why.length > 20);
    assert.equal(w.endTime, M.addMinutesLocal(w.startTime, 120));
  }
  // no window on the rainy Thursday
  assert.ok(!ws.some((w) => w.date === '2026-12-17'));
  // non-overlap
  const sorted = ws.slice().sort((x, y) => x.startIndex - y.startIndex);
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].startIndex >= sorted[i - 1].endIndexExclusive);
  // ranking: go before caution, then score descending
  for (let i = 1; i < ws.length; i++) {
    const p = ws[i - 1], c = ws[i];
    if (p.status === c.status) assert.ok(p.score >= c.score);
    else assert.equal(p.status, 'go');
    assert.equal(c.rank, i + 1);
  }
  // the sunny Saturday late morning is the best slot
  assert.equal(ws[0].date, '2026-12-19');
  assert.equal(ws[0].light.kind, 'daylight');
});

test('Windows: sortBy "soonest" returns closest playable options first in chronological order', () => {
  const a = M.analyzeForecast(WEEK, { nowLocal: '2026-12-14T12:10' });
  const best = M.findBestWindows(a, { durationH: 2, availability: 'afterwork', limit: 6, maxPerDay: 2, sortBy: 'score' });
  const soonest = M.findBestWindows(a, { durationH: 2, availability: 'afterwork', limit: 6, maxPerDay: 2, sortBy: 'soonest' });
  assert.equal(best[0].date, '2026-12-19', 'score sort puts sunny Saturday first');
  assert.equal(soonest[0].date, '2026-12-14', 'soonest sort puts Monday evening first');
  // strictly chronological & non-overlapping
  for (let i = 1; i < soonest.length; i++) {
    assert.ok(soonest[i].startIndex >= soonest[i - 1].endIndexExclusive, 'chronological non-overlapping');
  }

  // On the same day, a clean GO window beats an overlapping early CAUTION window,
  // while an earlier CAUTION-only day still ranks before a later GO day.
  const mixed = M.analyzeForecast(makeRaw({
    days: 4,
    fn: (i, t, h) => {
      const d = t.slice(0, 10);
      if (d === '2026-12-15') return { prob: 72, rh: 80 }; // Tue: caution only
      if (d === '2026-12-16' && h === 8) return { prob: 72, rh: 80 }; // Wed 08:00 caution, 09:00+ GO
      return { rh: 65, prob: 0 };
    }
  }), { nowLocal: '2026-12-15T07:00' });
  const list = M.findBestWindows(mixed, { durationH: 2, availability: 'all', limit: 4, maxPerDay: 1, sortBy: 'soonest' });
  assert.equal(list[0].date, '2026-12-15', 'earlier caution-only day still comes first');
  assert.equal(list[0].status, 'caution');
  assert.equal(list[1].date, '2026-12-16');
  assert.equal(list[1].status, 'go', 'clean GO beats overlapping 08:00 caution on same day');
  assert.equal(list[1].startLabel, '09:00');
});

test('Windows: weekday-only custom availability, 1.5h sessions, per-day cap, daylight flag', () => {
  const a = M.analyzeForecast(WEEK, { nowLocal: '2026-12-14T00:00' });
  const ws = M.findBestWindows(a, {
    durationH: 1.5, availability: { weekday: [9, 13], weekend: [0, 0] }, limit: 10, maxPerDay: 1
  });
  assert.ok(ws.length > 0);
  const days = new Set();
  for (const w of ws) {
    assert.ok(!M.isWeekend(w.date));
    assert.ok(!days.has(w.date), 'max one per day');
    days.add(w.date);
    assert.match(w.endLabel, /:30$/);
    assert.equal(w.light.kind, 'daylight');
  }
  const evening = M.findBestWindows(a, { durationH: 3, availability: 'afterwork', limit: 3 });
  assert.ok(evening.some((w) => !M.isWeekend(w.date) && w.light.kind === 'dark'));
});

test('Windows: rain right after Tuesday shower excludes wet hours; next-dry-hour estimate', () => {
  const a = M.analyzeForecast(WEEK, { nowLocal: '2026-12-15T13:20' });
  assert.equal(a.now.label, 'Raining');
  assert.equal(a.now.hour.status, 'skip');
  const nd = a.now.nextDry;
  assert.ok(nd, 'has a next dry estimate');
  assert.ok(nd.time > '2026-12-15T18:00', `next dry ${nd.time} after the rain ends`);
  assert.equal(a.hours[nd.index].surfaceState, 'dry');
  assert.match(nd.label, /^(~\d\d:00|\w{3} \d\d:00)$/);
  const ws = M.findBestWindows(a, { durationH: 2, availability: 'all', limit: 20, maxPerDay: 10 });
  for (const w of ws) {
    for (let i = w.startIndex; i < w.endIndexExclusive; i++) assert.equal(a.hours[i].precip, 0);
  }
  // nothing at all when every hour is wet
  const soaked = M.analyzeForecast(makeRaw({ fn: () => ({ precip: 1, prob: 100, rh: 96 }) }), { nowLocal: '2026-12-14T08:00' });
  assert.deepEqual(M.findBestWindows(soaked, { availability: 'all' }), []);
  assert.equal(soaked.now.nextDry, null);
});

test('findNowIndex handles stale data and normalizer fills missing values', () => {
  const a = M.analyzeForecast(WEEK, { nowLocal: '2027-01-30T10:00' });
  assert.equal(a.nowIndex, -1);
  assert.equal(a.now, null);
  const raw = makeRaw({ days: 1 });
  raw.hourly.dew_point_2m = raw.hourly.dew_point_2m.map(() => null);
  raw.hourly.precipitation_probability[0] = null;
  const n = M.normalizeForecast(raw);
  assert.ok(Number.isFinite(n.hours[0].dewPoint));
  assert.equal(n.hours[0].precipProb, 0);
  assert.throws(() => M.normalizeForecast({}), /no hourly data/);
});

// ---------------------------------------------------------------------------
// RFC 5545
// ---------------------------------------------------------------------------

const SPOT = {
  name: 'REKO Eppegem (de Waterleest)',
  address: 'Waterleestweg 4, 1980 Eppegem, Belgium',
  lat: 50.970715, lon: 4.449087
};

function sampleWindow() {
  const a = M.analyzeForecast(WEEK, { nowLocal: '2026-12-14T00:00' });
  return M.findBestWindows(a, { durationH: 2, availability: 'afterwork' })[0];
}
function unfold(ics) { return ics.replace(/\r\n[ \t]/g, ''); }

test('ICS: valid VCALENDAR with CRLF, folding ≤ 75 octets, TZID times and UTC DTSTAMP', () => {
  const w = sampleWindow();
  const ics = M.buildIcsEvent({ window: w, spot: SPOT, surfaceLabel: 'REKO track', dtstamp: new Date(Date.UTC(2026, 11, 16, 9, 5, 7)) });
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.ok(!/[^\r]\n/.test(ics), 'every LF is preceded by CR');
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `too long: ${line}`);
  const u = unfold(ics);
  assert.match(u, /\r\nVERSION:2\.0\r\n/);
  assert.match(u, /\r\nPRODID:[^\r]+\r\n/);
  assert.match(u, /\r\nBEGIN:VTIMEZONE\r\nTZID:Europe\/Brussels\r\n/);
  assert.match(u, /\r\nDTSTAMP:20261216T090507Z\r\n/);
  const stamp = w.startTime.replace(/[-:]/g, '') + '00';
  assert.ok(u.includes('\r\nDTSTART;TZID=Europe/Brussels:' + stamp + '\r\n'));
  assert.ok(u.includes('\r\nDTEND;TZID=Europe/Brussels:' + w.endTime.replace(/[-:]/g, '') + '00\r\n'));
  assert.match(u, /\r\nSUMMARY:Dry Skate — REKO Eppegem\r\n/);
  assert.match(u, /\r\nLOCATION:REKO Eppegem \(de Waterleest\)\\, Waterleestweg 4\\, 1980 Eppegem\\, Belgium\r\n/);
  assert.match(u, /\r\nGEO:50\.970715;4\.449087\r\n/);
  assert.match(u, /\r\nDESCRIPTION:Skate score \d+\/100 \(GO\) on REKO track\.\\nWhy: /);
  // balanced components
  for (const comp of ['VCALENDAR', 'VTIMEZONE', 'VEVENT', 'VALARM', 'DAYLIGHT', 'STANDARD']) {
    assert.equal((u.match(new RegExp('BEGIN:' + comp + '\\r\\n', 'g')) || []).length,
      (u.match(new RegExp('END:' + comp + '\\r\\n', 'g')) || []).length, comp);
  }
  // stable UID for the same window/spot, regardless of DTSTAMP
  const again = M.buildIcsEvent({ window: w, spot: SPOT, dtstamp: new Date() });
  const uid = (s) => unfold(s).match(/\r\nUID:([^\r]+)/)[1];
  assert.equal(uid(ics), uid(again));
  assert.match(uid(ics), /@dry-skate\.app$/);
});

test('ICS: text escaping, UTF-8-safe folding and UTC times for non-Brussels spots', () => {
  assert.equal(M.escapeIcsText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
  assert.equal(M.escapeIcsText('x\r\ny'), 'x\\ny');
  const long = 'DESCRIPTION:' + 'é—'.repeat(60);
  const folded = M.foldIcsLine(long);
  for (const line of folded.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
  assert.equal(folded.replace(/\r\n /g, ''), long, 'unfolds losslessly without splitting characters');

  const w = sampleWindow();
  const ics = unfold(M.buildIcsEvent({
    window: w, spot: { name: 'Track; "Heerde", NL', lat: 52.39, lon: 6.04 },
    timezone: 'Europe/Amsterdam', utcOffsetSeconds: 3600, dtstamp: new Date(0)
  }));
  assert.ok(!ics.includes('VTIMEZONE'));
  const utcStart = M.addMinutesLocal(w.startTime, -60).replace(/[-:]/g, '') + '00Z';
  assert.ok(ics.includes('\r\nDTSTART:' + utcStart + '\r\n'));
  assert.match(ics, /\r\nSUMMARY:Dry Skate — Track\\; "Heerde"\\, NL\r\n/);
  assert.equal(M.icsFileName(w, SPOT), `dry-skate-reko-eppegem-${w.date}-${w.startLabel.replace(':', '')}.ics`);
});
