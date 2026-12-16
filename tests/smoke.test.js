'use strict';
/*
 * Live smoke tests (network + headless Chrome). They skip — rather than fail —
 * when the sandbox has no network or no Chrome, and say so in the output.
 * Run: node --test tests/          (or SKIP_LIVE=1 to skip these)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../js/model.js');
const API = require('../js/api.js');
const { runBrowserCheck, findChrome } = require('./browser-check.js');

const REKO = { name: 'REKO Eppegem (de Waterleest)', lat: 50.970715, lon: 4.449087, timezone: 'Europe/Brussels' };
const skipLive = process.env.SKIP_LIVE ? 'SKIP_LIVE set' : false;

function brusselsNow() {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).format(new Date()).replace(' ', 'T');
}

test('forecast URL requests the right fields for REKO', () => {
  const url = API.buildForecastUrl(REKO);
  assert.match(url, /latitude=50\.970715&longitude=4\.449087/);
  assert.match(url, /past_days=1&forecast_days=7/);
  assert.match(url, /timezone=Europe%2FBrussels/);
  for (const f of API.HOURLY) assert.ok(url.includes(f), f);
  assert.match(url, /daily=sunrise,sunset/);
});

test('LIVE: Open-Meteo forecast for REKO Eppegem (50.970715, 4.449087)', { skip: skipLive }, async (t) => {
  let res;
  try {
    res = await API.fetchForecast(REKO, { force: true });
  } catch (e) {
    t.skip('network restricted: ' + e.message);
    return;
  }
  const d = res.data;
  assert.equal(d.timezone, 'Europe/Brussels');
  assert.equal(d.hourly.time.length, 8 * 24, 'past_days=1 + 7 forecast days');
  assert.equal(d.daily.time.length, 8);
  const a = M.analyzeForecast(d, { nowLocal: brusselsNow() });
  assert.ok(a.now, 'current hour found in forecast');
  const ws = M.findBestWindows(a, { availability: 'all', durationH: 2 });
  t.diagnostic(`now: ${a.now.label} — ${a.now.hour.reason}`);
  t.diagnostic(`windows (all day, 2h): ${ws.length ? ws.map((w) => `${w.dayLabel} ${w.startLabel}-${w.endLabel} ${w.score} ${w.status}`).join(' | ') : 'none'}`);
  for (const w of ws) assert.ok(['go', 'caution'].includes(w.status));
});

test('LIVE: Open-Meteo geocoding search', { skip: skipLive }, async (t) => {
  let results;
  try {
    results = await API.searchPlaces('Eppegem');
  } catch (e) {
    t.skip('network restricted: ' + e.message);
    return;
  }
  assert.ok(results.length > 0);
  assert.ok(results.some((r) => r.country === 'Belgium'));
});

test('BROWSER: headless Chrome loads index.html via file:// with zero console errors',
  { skip: skipLive || (!findChrome() && 'Chrome not installed'), timeout: 90000 }, async (t) => {
    const r = await runBrowserCheck({ screenshotDir: process.env.SCREENSHOT_DIR });
    t.diagnostic('page: ' + JSON.stringify(r.info));
    t.diagnostic('interaction: ' + JSON.stringify(r.interaction));
    if (r.screenshots.length) t.diagnostic('screenshots: ' + r.screenshots.join(', '));
    assert.deepEqual(r.errors, [], 'console/runtime errors');
    assert.ok(r.rendered, 'app rendered');
    if (r.info.banner && /Could not load/.test(r.info.banner)) {
      t.diagnostic('forecast fetch failed inside Chrome (network restricted?) — UI error path rendered');
      return;
    }
    assert.equal(r.info.spot, 'REKO Eppegem');
    assert.ok(r.info.dayRows >= 6, 'timeline has a week of rows');
    assert.ok(r.info.hourPills >= 6 * 16 - 16);
    assert.equal(r.info.horizontalOverflow, false, 'no horizontal scroll on a 390px phone');
    assert.ok(r.info.windowCards > 0 || r.info.emptyState);
    assert.equal(r.interaction.sheetOpen, true, 'hour detail opens on tap');
  });
