/*
 * Dry Skate — Open-Meteo client (forecast + geocoding).
 *
 * - No API key needed.
 * - Forecast responses are cached in localStorage for 15 minutes; if the
 *   network fails we fall back to the last cached forecast (any age) and flag
 *   it as stale so the UI can show "offline — data from 14:05".
 * - Works in the browser (window.DrySkateApi) and in Node 18+ (module.exports,
 *   using the global fetch; localStorage is simply skipped there).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DrySkateApi = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
  var GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
  var CACHE_PREFIX = 'dryskate:fc:';
  var CACHE_TTL_MS = 15 * 60 * 1000;
  var TIMEOUT_MS = 12000;

  var HOURLY = [
    'temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'soil_temperature_0cm',
    'precipitation', 'precipitation_probability', 'wind_speed_10m', 'shortwave_radiation',
    'cloud_cover', 'weather_code'
  ];
  var DAILY = ['sunrise', 'sunset'];

  function storage() {
    try {
      var ls = typeof localStorage !== 'undefined' ? localStorage : null;
      if (!ls) return null;
      var k = '__dryskate_probe__';
      ls.setItem(k, '1');
      ls.removeItem(k);
      return ls;
    } catch (e) {
      return null; // private mode, blocked storage, Node…
    }
  }

  function buildForecastUrl(spot) {
    var tz = spot.timezone || 'Europe/Brussels';
    return FORECAST_URL +
      '?latitude=' + Number(spot.lat).toFixed(6) +
      '&longitude=' + Number(spot.lon).toFixed(6) +
      '&hourly=' + HOURLY.join(',') +
      '&daily=' + DAILY.join(',') +
      '&past_days=1&forecast_days=7' +
      '&timezone=' + encodeURIComponent(tz) +
      '&wind_speed_unit=kmh&temperature_unit=celsius&precipitation_unit=mm';
  }

  function buildGeocodeUrl(query, count) {
    return GEOCODE_URL + '?name=' + encodeURIComponent(query) +
      '&count=' + (count || 8) + '&language=en&format=json';
  }

  function cacheKey(spot) {
    return CACHE_PREFIX + Number(spot.lat).toFixed(4) + ',' + Number(spot.lon).toFixed(4) +
      ',' + (spot.timezone || 'Europe/Brussels');
  }

  function readCache(spot) {
    var ls = storage();
    if (!ls) return null;
    try {
      var entry = JSON.parse(ls.getItem(cacheKey(spot)) || 'null');
      return entry && entry.data && entry.fetchedAt ? entry : null;
    } catch (e) {
      return null;
    }
  }

  function writeCache(spot, data, fetchedAt) {
    var ls = storage();
    if (!ls) return;
    var value = JSON.stringify({ fetchedAt: fetchedAt, data: data });
    try {
      ls.setItem(cacheKey(spot), value);
    } catch (e) {
      // Quota: drop other cached forecasts and retry once.
      try {
        for (var i = ls.length - 1; i >= 0; i--) {
          var k = ls.key(i);
          if (k && k.indexOf(CACHE_PREFIX) === 0) ls.removeItem(k);
        }
        ls.setItem(cacheKey(spot), value);
      } catch (e2) { /* give up silently; caching is best-effort */ }
    }
  }

  function fetchJson(url) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined)
      .then(function (res) {
        return res.text().then(function (body) {
          var json = null;
          try { json = JSON.parse(body); } catch (e) { /* not JSON */ }
          if (!res.ok || !json) {
            var reason = json && json.reason ? json.reason : 'HTTP ' + res.status;
            throw new Error('Open-Meteo error: ' + reason);
          }
          if (json.error) throw new Error('Open-Meteo error: ' + (json.reason || 'unknown'));
          return json;
        });
      }, function (err) {
        if (err && err.name === 'AbortError') throw new Error('Network timeout after ' + TIMEOUT_MS / 1000 + 's');
        throw new Error('Network unavailable (' + (err && err.message ? err.message : 'fetch failed') + ')');
      })
      .finally(function () { if (timer) clearTimeout(timer); });
  }

  /**
   * Get the forecast for a spot.
   * Resolves { data, fetchedAt, fromCache, stale, error }.
   * Rejects only if the network fails AND there is no cached copy at all.
   */
  function fetchForecast(spot, options) {
    var opts = options || {};
    var now = Date.now();
    var cached = readCache(spot);
    if (!opts.force && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
      return Promise.resolve({ data: cached.data, fetchedAt: cached.fetchedAt, fromCache: true, stale: false, error: null });
    }
    return fetchJson(buildForecastUrl(spot)).then(function (data) {
      if (!data.hourly || !data.hourly.time) throw new Error('Open-Meteo error: response has no hourly data');
      var fetchedAt = Date.now();
      writeCache(spot, data, fetchedAt);
      return { data: data, fetchedAt: fetchedAt, fromCache: false, stale: false, error: null };
    }).catch(function (err) {
      if (cached) {
        return { data: cached.data, fetchedAt: cached.fetchedAt, fromCache: true, stale: true, error: err.message };
      }
      throw err;
    });
  }

  /** Search places by name. Resolves an array of {id, name, admin1, country, countryCode, lat, lon, timezone}. */
  function searchPlaces(query, count) {
    var q = String(query || '').trim();
    if (q.length < 2) return Promise.resolve([]);
    return fetchJson(buildGeocodeUrl(q, count)).then(function (json) {
      return (json.results || []).map(function (r) {
        return {
          id: 'geo-' + r.id,
          name: r.name,
          admin1: r.admin1 || '',
          country: r.country || '',
          countryCode: r.country_code || '',
          lat: r.latitude,
          lon: r.longitude,
          timezone: r.timezone || 'Europe/Brussels'
        };
      });
    });
  }

  return {
    CACHE_TTL_MS: CACHE_TTL_MS,
    HOURLY: HOURLY,
    buildForecastUrl: buildForecastUrl,
    buildGeocodeUrl: buildGeocodeUrl,
    fetchForecast: fetchForecast,
    searchPlaces: searchPlaces,
    readCache: readCache
  };
});
