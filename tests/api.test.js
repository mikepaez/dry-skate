'use strict';
/*
 * Offline tests for js/api.js caching/fallback, with stubbed fetch + localStorage.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

function memoryStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: (i) => Array.from(m.keys())[i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k)
  };
}

const SPOT = { lat: 50.970715, lon: 4.449087, timezone: 'Europe/Brussels' };
const DATA = { timezone: 'Europe/Brussels', hourly: { time: ['2026-12-16T00:00'] }, daily: { time: [] } };

test('fetchForecast caches for 15 min, refetches on force, falls back to stale cache offline', async () => {
  global.localStorage = memoryStorage();
  let calls = 0;
  let online = true;
  global.fetch = async () => {
    calls++;
    if (!online) throw new TypeError('fetch failed');
    return { ok: true, status: 200, text: async () => JSON.stringify(DATA) };
  };
  delete require.cache[require.resolve('../js/api.js')];
  const API = require('../js/api.js');
  try {
    const first = await API.fetchForecast(SPOT);
    assert.equal(first.fromCache, false);
    assert.equal(calls, 1);

    const second = await API.fetchForecast(SPOT);
    assert.equal(second.fromCache, true);
    assert.equal(second.stale, false);
    assert.equal(calls, 1, 'served from cache within TTL');

    online = false;
    const offline = await API.fetchForecast(SPOT, { force: true });
    assert.equal(calls, 2);
    assert.equal(offline.stale, true);
    assert.equal(offline.fetchedAt, first.fetchedAt, 'keeps original timestamp for the "data from …" label');
    assert.match(offline.error, /Network unavailable/);
    assert.deepEqual(offline.data, DATA);

    global.localStorage = memoryStorage(); // no cache at all
    await assert.rejects(API.fetchForecast(SPOT), /Network unavailable/);

    online = true;
    global.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: true, reason: 'bad latitude' }) });
    await assert.rejects(API.fetchForecast(SPOT), /Open-Meteo error: bad latitude/);
  } finally {
    delete global.localStorage;
    delete global.fetch;
  }
});

test('searchPlaces maps geocoding results and ignores too-short queries', async () => {
  global.fetch = async (url) => {
    assert.match(url, /geocoding-api\.open-meteo\.com\/v1\/search\?name=Eppegem&count=8/);
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ results: [{ id: 1, name: 'Eppegem', admin1: 'Flanders', country: 'Belgium', country_code: 'BE', latitude: 50.96, longitude: 4.45, timezone: 'Europe/Brussels' }] })
    };
  };
  const API = require('../js/api.js');
  try {
    assert.deepEqual(await API.searchPlaces('E'), []);
    const r = await API.searchPlaces('Eppegem');
    assert.deepEqual(r[0], { id: 'geo-1', name: 'Eppegem', admin1: 'Flanders', country: 'Belgium', countryCode: 'BE', lat: 50.96, lon: 4.45, timezone: 'Europe/Brussels' });
  } finally {
    delete global.fetch;
  }
});
