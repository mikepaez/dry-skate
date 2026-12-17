/*
 * Dry Skate — pure domain model.
 *
 * No DOM, no fetch, no clock reads: every function is deterministic given its
 * inputs, so the same file runs in the browser (window.DrySkateModel) and in
 * Node (module.exports) for tests.
 *
 * Times are handled as *local wall-clock strings* exactly as Open-Meteo returns
 * them with `timezone=Europe/Brussels` ("YYYY-MM-DDTHH:MM"). We never convert
 * them through the host's Date timezone, so results don't depend on where the
 * code runs.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DrySkateModel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------

  var MAX_FILM_MM = 0.85;      // upper bound water film before run-off (road texture cap)
  var DEW_CAP_MM = 0.35;       // dew/condensation never builds more than this
  var DEW_RATE_MM_H = 0.08;    // condensation added per hour while the dew trap is active
  var DEW_SPREAD_C = 1.2;      // temp - dew point at/below which condensation forms (clear/calm)
  var DEW_RH = 93;             // ...or relative humidity at/above this (clear/calm)
  var DEW_FOG_RH = 97;         // saturated/foggy air wets surfaces regardless of clouds or wind
  var DEW_FOG_SPREAD_C = 0.4;  // ...or air temp virtually on the dew point
  var DEW_MAX_RADIATION = 50;  // W/m²; any real sunshine prevents the dew trap
  var DEW_CLEAR_CLOUD = 75;    // % cloud cover below which radiative sky cooling is effective
  var DEW_CALM_WIND = 14;      // km/h wind below which radiative cooling isn't mixed away
  var DEW_SURFACE_MARGIN_C = 0.6; // ground temp - dew point margin on clear, calm nights

  var SURFACES = {
    track: {
      id: 'track',
      label: 'REKO track',
      noun: 'track',
      dryMaxMm: 0.02,   // smooth coated track: basically has to be bone dry
      dampMaxMm: 0.10,  // above this it is outright wet (skip)
      maxFilmMm: 0.55,  // crowned smooth surface sheds excess rain above ~0.55 mm
      wetAnchorMm: 0.35, // film seeded when the user marks "wet right now"
      dryingFactor: 1.0,
      dewPenalty: 22
    },
    road: {
      id: 'road',
      label: 'Road',
      noun: 'road',
      dryMaxMm: 0.06,   // rough asphalt hides a thin film in its texture
      dampMaxMm: 0.25,
      maxFilmMm: 0.85,  // rough asphalt retains more water in its macro-texture
      wetAnchorMm: 0.50,
      dryingFactor: 0.85, // ...but holds water in the texture, so dries slower
      dewPenalty: 12
    }
  };

  var AVAILABILITY_PRESETS = {
    afterwork: { id: 'afterwork', label: 'After work + Weekends', weekday: [17, 21], weekend: [8, 20] },
    all: { id: 'all', label: 'All hours (07–22)', weekday: [7, 22], weekend: [7, 22] }
  };

  var DURATIONS = [1, 1.5, 2, 3];
  var WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var WMO = {
    0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast',
    45: 'Fog', 48: 'Rime fog',
    51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
    71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
    80: 'Light showers', 81: 'Showers', 82: 'Violent showers', 85: 'Snow showers', 86: 'Snow showers',
    95: 'Thunderstorm', 96: 'Thunderstorm + hail', 99: 'Thunderstorm + hail'
  };

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function num(v, fallback) {
    return typeof v === 'number' && isFinite(v) ? v : fallback;
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function round1(v) { return Math.round(v * 10) / 10; }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function getSurface(id) { return SURFACES[id] || SURFACES.track; }

  /** "YYYY-MM-DD" → 0 (Sun) .. 6 (Sat), computed in UTC so host TZ is irrelevant. */
  function weekdayOf(dateStr) {
    var p = dateStr.split('-');
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();
  }
  function isWeekend(dateStr) {
    var d = weekdayOf(dateStr);
    return d === 0 || d === 6;
  }
  /** "2026-12-17" → "Thu 17 Dec" */
  function formatDayLabel(dateStr) {
    var p = dateStr.split('-');
    return WEEKDAYS[weekdayOf(dateStr)] + ' ' + (+p[2]) + ' ' + MONTHS[+p[1] - 1];
  }
  /** Local "YYYY-MM-DDTHH:MM" + minutes → local string (naive wall-clock arithmetic). */
  function addMinutesLocal(localStr, minutes) {
    var d = new Date(Date.UTC(
      +localStr.slice(0, 4), +localStr.slice(5, 7) - 1, +localStr.slice(8, 10),
      +localStr.slice(11, 13), +localStr.slice(14, 16)
    ) + minutes * 60000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
      'T' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
  }
  function timeOf(localStr) { return localStr.slice(11, 16); }
  function dateOf(localStr) { return localStr.slice(0, 10); }
  function describeWeatherCode(code) { return WMO[code] || ''; }

  // ---------------------------------------------------------------------------
  // Physics
  // ---------------------------------------------------------------------------

  /** Saturation vapour pressure over water (kPa), Magnus–Tetens (FAO-56 form). */
  function saturationVaporPressure(tempC) {
    return 0.6108 * Math.exp((17.27 * tempC) / (tempC + 237.3));
  }

  /** Vapour pressure deficit (kPa): how "thirsty" the air is. */
  function vaporPressureDeficit(tempC, rhPct) {
    var rh = clamp(rhPct, 0, 100);
    return Math.max(0, saturationVaporPressure(tempC) * (1 - rh / 100));
  }

  /** Dew point (°C) from temperature and RH (inverse Magnus). Used if the API omits it. */
  function dewPointFromRh(tempC, rhPct) {
    var a = 17.27, b = 237.3;
    var rh = clamp(rhPct, 1, 100);
    var g = Math.log(rh / 100) + (a * tempC) / (b + tempC);
    return (b * g) / (a - g);
  }

  /**
   * True when a surface will collect dew/condensation this hour.
   * `opts` is optional: { surfaceTemp, cloud, wind }.
   * - Sunshine (rad >= 50 W/m²) always prevents dew.
   * - Fog / near-saturated air (RH >= 97% or spread <= 0.4°C) wets any surface.
   * - If ground temperature (`surfaceTemp`, e.g. Open-Meteo soil_temperature_0cm)
   *   is at or below the dew point, condensation happens even under cloud.
   * - Otherwise radiative cooling dew needs open enough skies (cloud < 75%)
   *   and light wind (< 14 km/h). Omitted cloud/wind default to conservative (clear/calm).
   */
  function isDewCondition(tempC, dewPointC, rhPct, radiationWm2, opts) {
    if (radiationWm2 >= DEW_MAX_RADIATION) return false;
    var o = opts || {};
    var spread = tempC - dewPointC;
    if (rhPct >= DEW_FOG_RH || spread <= DEW_FOG_SPREAD_C) return true;
    var surfTemp = num(o.surfaceTemp, null);
    if (surfTemp !== null && surfTemp <= dewPointC) return true;
    var cloud = num(o.cloud, null);
    var wind = num(o.wind, null);
    var skyClear = cloud === null || cloud < DEW_CLEAR_CLOUD;
    var lightWind = wind === null || wind < DEW_CALM_WIND;
    if (!skyClear || !lightWind) return false;
    if (surfTemp !== null) {
      if (surfTemp - dewPointC > 1.5) return false;
      if (surfTemp - dewPointC <= DEW_SURFACE_MARGIN_C) return true;
    }
    return spread <= DEW_SPREAD_C || rhPct >= DEW_RH;
  }

  /**
   * Potential evaporation from a wet surface, mm per hour.
   * Bulk-transfer style: surface-to-air vapour pressure gradient drives it,
   * wind ventilates it, sunshine heats the surface. When `surfaceTemp`
   * (e.g. Open-Meteo soil_temperature_0cm) is given, uses e_s(surfaceTemp) - e_a
   * (Dalton's law) so sun-warmed pavement dries faster and cold pavement slower.
   */
  function evaporationRate(conditions, surfaceId) {
    var s = getSurface(surfaceId);
    var airTemp = num(conditions.temp, 10);
    var rh = clamp(num(conditions.rh, 80), 0, 100);
    var surfTemp = num(conditions.surfaceTemp, null);
    var vpd;
    if (surfTemp !== null) {
      var ea = saturationVaporPressure(airTemp) * (rh / 100);
      vpd = Math.max(0, saturationVaporPressure(surfTemp) - ea);
    } else {
      vpd = vaporPressureDeficit(airTemp, rh);
    }
    var wind = Math.max(0, num(conditions.wind, 0));
    var rad = Math.max(0, num(conditions.rad, 0));
    var rate = vpd * (0.30 + 0.04 * wind) + 0.0007 * rad;
    return rate * s.dryingFactor;
  }

  function surfaceStateFor(wetnessMm, surfaceId) {
    var s = getSurface(surfaceId);
    if (wetnessMm > s.dampMaxMm) return 'wet';
    if (wetnessMm > s.dryMaxMm) return 'damp';
    return 'dry';
  }

  // ---------------------------------------------------------------------------
  // Forecast normalisation
  // ---------------------------------------------------------------------------

  /**
   * Turn a raw Open-Meteo response into an array of plain hour records.
   * Missing values (nulls in past hours etc.) get safe fallbacks.
   */
  function normalizeForecast(raw) {
    if (!raw || !raw.hourly || !Array.isArray(raw.hourly.time)) {
      throw new Error('Forecast response has no hourly data');
    }
    var H = raw.hourly;
    var hours = H.time.map(function (time, i) {
      var temp = num(H.temperature_2m && H.temperature_2m[i], 10);
      var rh = clamp(num(H.relative_humidity_2m && H.relative_humidity_2m[i], 80), 0, 100);
      var dew = num(H.dew_point_2m && H.dew_point_2m[i], dewPointFromRh(temp, rh));
      var surfTemp = num(H.soil_temperature_0cm && H.soil_temperature_0cm[i], null);
      var precip = Math.max(0, num(H.precipitation && H.precipitation[i], 0));
      var prob = num(H.precipitation_probability && H.precipitation_probability[i], precip > 0 ? 100 : 0);
      var date = dateOf(time);
      return {
        index: i,
        time: time,
        date: date,
        hour: +time.slice(11, 13),
        weekday: weekdayOf(date),
        temp: temp,
        surfaceTemp: surfTemp,
        rh: rh,
        dewPoint: dew,
        dewSpread: round1(temp - dew),
        surfaceDewSpread: surfTemp !== null ? round1(surfTemp - dew) : null,
        precip: precip,
        precipProb: clamp(prob, 0, 100),
        wind: Math.max(0, num(H.wind_speed_10m && H.wind_speed_10m[i], 0)),
        rad: Math.max(0, num(H.shortwave_radiation && H.shortwave_radiation[i], 0)),
        cloud: num(H.cloud_cover && H.cloud_cover[i], null),
        code: num(H.weather_code && H.weather_code[i], null)
      };
    });
    var days = {};
    if (raw.daily && Array.isArray(raw.daily.time)) {
      raw.daily.time.forEach(function (d, i) {
        days[d] = {
          date: d,
          sunrise: raw.daily.sunrise && raw.daily.sunrise[i] ? timeOf(raw.daily.sunrise[i]) : null,
          sunset: raw.daily.sunset && raw.daily.sunset[i] ? timeOf(raw.daily.sunset[i]) : null
        };
      });
    }
    return {
      hours: hours,
      days: days,
      timezone: raw.timezone || 'Europe/Brussels',
      utcOffsetSeconds: num(raw.utc_offset_seconds, 3600)
    };
  }

  // ---------------------------------------------------------------------------
  // Surface wetness simulation
  // ---------------------------------------------------------------------------

  /**
   * Hour-by-hour water film model. Feed it the *whole* series including the
   * past day so last night's rain still counts this morning.
   *
   * options: {
   *   surface: 'track'|'road',
   *   initialWetnessMm: number,
   *   anchor: { time: 'YYYY-MM-DDTHH:MM', state: 'dry'|'wet' } // optional ground-truth reset
   * }
   *
   * Returns new hour objects (input is not mutated) with:
   *   wetSource ('rain'|'dew'|'observed'|null), anchored ('dry'|'wet'|null),
   *   wetnessMm, surfaceState, dewRisk, evapMmH, hoursSinceRain, rainSeen,
   *   lastRainMm (size of the most recent rain spell), hoursSinceObserved
   */
  function simulateSurfaceWetness(hours, options) {
    var opts = options || {};
    var s = getSurface(opts.surface);
    var surfaceId = s.id;
    var maxFilm = s.maxFilmMm;
    var w = clamp(num(opts.initialWetnessMm, 0), 0, maxFilm);
    var hoursSinceRain = 0;
    var rainSeen = false;
    var spellMm = 0;      // running total of the current/last rain spell
    var lastRainMm = 0;
    var prevRaining = false;
    var source = null;    // what the current film is made of: 'rain' | 'dew' | 'observed' | null
    var hoursSinceObserved = 0;
    var anchor = opts.anchor && opts.anchor.time && (opts.anchor.state === 'dry' || opts.anchor.state === 'wet')
      ? opts.anchor : null;
    var anchorKey = anchor ? anchor.time.slice(0, 13) : null;

    return hours.map(function (h) {
      var out = Object.assign({}, h);
      var isAnchoredHour = anchorKey !== null && h.time.slice(0, 13) === anchorKey;
      var dew = isDewCondition(h.temp, h.dewPoint, h.rh, h.rad, {
        surfaceTemp: h.surfaceTemp,
        cloud: h.cloud,
        wind: h.wind
      });
      var evap = 0;

      if (isAnchoredHour && anchor.state === 'dry') {
        // User confirmed the surface is dry right now: clear film and skip forecast rain/dew this hour.
        w = 0;
        source = null;
        dew = false;
        prevRaining = false;
        hoursSinceRain += 1;
        out.anchored = 'dry';
      } else {
        if (h.precip > 0) {
          w = Math.min(maxFilm, w + h.precip);
          spellMm = prevRaining ? spellMm + h.precip : h.precip;
          lastRainMm = spellMm;
          hoursSinceRain = 0;
          rainSeen = true;
          prevRaining = true;
          source = 'rain';
        } else {
          prevRaining = false;
          hoursSinceRain += 1;
          if (source === 'observed') hoursSinceObserved += 1;
          if (dew) {
            // Condensation: nothing evaporates, a thin film builds up to the dew cap.
            if (w < DEW_CAP_MM) {
              // A film that was (nearly) dry is now dew; a rain/observed film topped up stays as-is.
              if ((source !== 'rain' && source !== 'observed') || w <= s.dryMaxMm) source = 'dew';
              w = Math.min(DEW_CAP_MM, w + DEW_RATE_MM_H);
            }
          } else {
            evap = evaporationRate(h, surfaceId);
            w = Math.max(0, w - evap);
          }
        }
        if (isAnchoredHour && anchor.state === 'wet') {
          if (w < s.wetAnchorMm) {
            w = s.wetAnchorMm;
            if (h.precip === 0) {
              source = 'observed';
              hoursSinceObserved = 0;
            }
          }
          out.anchored = 'wet';
        } else {
          out.anchored = null;
        }
      }
      if (w === 0) source = null;

      out.wetnessMm = Math.round(w * 1000) / 1000;
      out.surfaceState = surfaceStateFor(w, surfaceId);
      out.dewRisk = dew;
      out.evapMmH = Math.round(evaporationRate(h, surfaceId) * 1000) / 1000;
      out.evapApplied = Math.round(evap * 1000) / 1000;
      out.hoursSinceRain = hoursSinceRain;
      out.rainSeen = rainSeen;
      out.lastRainMm = round1(lastRainMm);
      out.wetSource = source;
      out.hoursSinceObserved = source === 'observed' ? hoursSinceObserved : 0;
      return out;
    });
  }

  /** For each hour, the index of the first hour (>= it) whose surface is dry and rain-free. */
  function annotateNextDry(hours) {
    var next = null;
    for (var i = hours.length - 1; i >= 0; i--) {
      if (hours[i].surfaceState === 'dry' && (hours[i].precip === 0 || hours[i].anchored === 'dry')) next = i;
      hours[i].nextDryIndex = next;
    }
    return hours;
  }

  // ---------------------------------------------------------------------------
  // Hour scoring
  // ---------------------------------------------------------------------------

  function fmtMm(v) { return (Math.round(v * 10) / 10).toFixed(1); }

  /** "~16:00" if same date, else "Thu 09:00". */
  function relativeTimeLabel(fromTime, toTime) {
    if (dateOf(fromTime) === dateOf(toTime)) return '~' + timeOf(toTime);
    return WEEKDAYS[weekdayOf(dateOf(toTime))] + ' ' + timeOf(toTime);
  }

  /**
   * Score one hour 0–100 and classify it go / caution / skip.
   * `h` is a simulated hour (see simulateSurfaceWetness). `context.estDryTime`
   * (local time string) is optional and only used for the reason text.
   */
  function scoreHour(h, surfaceId, context) {
    var s = getSurface(surfaceId);
    var ctx = context || {};
    var score = 100;
    var hardSkip = false;
    var capCaution = false;
    var notes = [];
    var wet = num(h.wetnessMm, 0);
    var state = h.surfaceState || surfaceStateFor(wet, surfaceId);
    var spread = num(h.dewSpread, h.temp - h.dewPoint);
    var raining = h.precip > 0 && h.anchored !== 'dry';
    var dewTrap = h.dewRisk != null ? h.dewRisk : isDewCondition(h.temp, h.dewPoint, h.rh, h.rad, {
      surfaceTemp: h.surfaceTemp,
      cloud: h.cloud,
      wind: h.wind
    });

    // Surface water film
    if (raining) {
      score -= 70; hardSkip = true;
    }
    if (state === 'wet') {
      score -= 60; hardSkip = true;
    } else if (state === 'damp') {
      score -= 30; capCaution = true;
    }

    // Rain risk
    if (h.precipProb > 15) score -= (h.precipProb - 15) * 0.6;
    if (h.precipProb >= 70) capCaution = true;

    // Dew / condensation
    if (dewTrap) {
      score -= s.dewPenalty; capCaution = true;
      notes.push('Dew/condensation risk (margin ' + spread.toFixed(1) + '°C, ' + Math.round(h.rh) + '% RH)');
    } else if (spread <= 3) {
      score -= 8;
    }

    // Humidity (slow drying, clammy surface)
    if (h.rh >= 93) score -= 10;
    else if (h.rh >= 85) score -= 5;

    // Wind
    if (h.wind > 25) score -= (h.wind - 25) * 1.2;
    if (h.wind >= 40) { capCaution = true; notes.push('Strong wind ' + Math.round(h.wind) + ' km/h'); }

    // Temperature
    var anyMoisture = wet > 0 || raining || spread <= 2 || h.rh >= 90 || h.precipProb >= 50;
    var effTemp = h.surfaceTemp != null ? Math.min(h.temp, h.surfaceTemp) : h.temp;
    var iceRisk = effTemp <= 2 && anyMoisture;
    if (iceRisk) {
      hardSkip = true;
      if (h.surfaceTemp != null && h.surfaceTemp < h.temp) {
        notes.push('Black-ice risk: ground ' + round1(h.surfaceTemp) + '°C (air ' + round1(h.temp) + '°C) with moisture');
      } else {
        notes.push('Black-ice risk: ' + round1(h.temp) + '°C with moisture');
      }
    } else if (h.temp < 5) {
      score -= 8;
      notes.push('Cold wheels <5°C: less grip and roll');
    } else if (h.temp > 30) {
      score -= 10;
      notes.push('Hot >30°C: soft wheels, hydrate');
    }

    score = clamp(Math.round(score), 0, 100);
    if (hardSkip) score = Math.min(score, iceRisk ? 5 : 30);
    if (capCaution) score = Math.min(score, 69);

    var status;
    if (hardSkip) status = 'skip';
    else if (score >= 70) status = 'go';
    else if (score >= 45) status = 'caution';
    else status = 'skip';

    return {
      score: score,
      status: status,
      iceRisk: iceRisk,
      reason: buildReason(h, s, state, dewTrap, ctx.estDryTime),
      notes: notes
    };
  }

  function buildReason(h, s, state, dewTrap, estDryTime) {
    var head;
    var since = h.rainSeen ? h.hoursSinceRain + 'h' : h.hoursSinceRain + 'h+';
    var ago = h.hoursSinceRain === 0 ? 'now' : h.hoursSinceRain + 'h ago';
    var raining = h.precip > 0 && h.anchored !== 'dry';
    if (h.anchored === 'dry') {
      head = 'Dry ' + s.noun + ' · marked dry now';
    } else if (raining) {
      head = 'Raining · ' + fmtMm(h.precip) + ' mm/h';
    } else if (state === 'wet' || state === 'damp') {
      var word = state === 'wet' ? 'Wet ' + s.noun : 'Still damp';
      if (h.wetSource === 'observed') {
        var obsAgo = !h.hoursSinceObserved ? 'now' : h.hoursSinceObserved + 'h ago';
        head = word + ' · marked wet ' + obsAgo;
      } else {
        var fromRain = h.wetSource ? h.wetSource === 'rain' : (h.rainSeen && !dewTrap);
        if (fromRain && h.rainSeen) {
          head = word + ' · ' + fmtMm(h.lastRainMm) + ' mm rain ' + ago;
        } else {
          head = (state === 'wet' ? 'Wet ' : 'Damp ') + s.noun + ' · dew/condensation film';
        }
      }
    } else if (dewTrap) {
      head = 'Dew forming · ' + s.noun + ' about to get damp';
    } else {
      head = 'Dry ' + s.noun + ' · 0 mm last ' + since;
    }
    var parts = [head, Math.round(h.rh) + '% RH', 'dew margin ' + num(h.dewSpread, 0).toFixed(1) + '°C',
      Math.round(h.wind) + ' km/h wind'];
    if (h.precipProb >= 20 && !raining) parts.push(Math.round(h.precipProb) + '% rain chance');
    var text = parts.join(' · ');
    if ((state !== 'dry' || raining)) {
      text += estDryTime ? ' (est. dry ' + relativeTimeLabel(h.time, estDryTime) + ')' : ' (no dry spell in forecast)';
    }
    return text;
  }

  // ---------------------------------------------------------------------------
  // Whole-forecast analysis
  // ---------------------------------------------------------------------------

  /** Index of the hour containing `nowLocal` ("YYYY-MM-DDTHH:MM"), or -1. */
  function findNowIndex(hours, nowLocal) {
    if (!nowLocal) return -1;
    var key = nowLocal.slice(0, 13) + ':00';
    var idx = -1;
    for (var i = 0; i < hours.length; i++) {
      if (hours[i].time <= key) idx = i; else break;
    }
    if (idx >= 0 && hours[idx].time.slice(0, 13) !== key.slice(0, 13)) {
      // `now` is past the end of the data (stale cache) → no current hour
      if (idx === hours.length - 1) return -1;
    }
    return idx;
  }

  /**
   * First hour at/after `fromIndex` worth skating: status 'go' (fallback: first
   * dry, rain-free surface). Returns null if nothing in the forecast.
   */
  function nextDryHour(hours, fromIndex) {
    var start = Math.max(0, fromIndex);
    var firstDry = null;
    for (var i = start; i < hours.length; i++) {
      var h = hours[i];
      if (h.status === 'go') return describeNextDry(hours, start, i, 'go');
      if (firstDry === null && h.surfaceState === 'dry' && h.precip === 0 && h.status !== 'skip') firstDry = i;
    }
    return firstDry === null ? null : describeNextDry(hours, start, firstDry, 'caution');
  }
  function describeNextDry(hours, from, i, kind) {
    return {
      index: i,
      time: hours[i].time,
      hoursAway: i - from,
      kind: kind,
      label: i === from ? 'now' : relativeTimeLabel(hours[from].time, hours[i].time)
    };
  }

  /**
   * Full pipeline: normalise → simulate → score.
   * options: {
   *   surface: 'track'|'road',
   *   nowLocal: 'YYYY-MM-DDTHH:MM',
   *   anchor: { time: 'YYYY-MM-DDTHH:MM', state: 'dry'|'wet' }
   * }
   */
  function analyzeForecast(raw, options) {
    var opts = options || {};
    var surfaceId = getSurface(opts.surface).id;
    var norm = normalizeForecast(raw);
    var hours = annotateNextDry(simulateSurfaceWetness(norm.hours, {
      surface: surfaceId,
      anchor: opts.anchor || null
    }));
    hours.forEach(function (h) {
      var est = h.nextDryIndex != null ? hours[h.nextDryIndex].time : null;
      var r = scoreHour(h, surfaceId, { estDryTime: est });
      h.score = r.score;
      h.status = r.status;
      h.reason = r.reason;
      h.notes = r.notes;
      h.iceRisk = r.iceRisk;
    });
    var nowIndex = findNowIndex(hours, opts.nowLocal);
    var now = null;
    if (nowIndex >= 0) {
      var cur = hours[nowIndex];
      var curRaining = cur.precip > 0 && cur.anchored !== 'dry';
      now = {
        index: nowIndex,
        hour: cur,
        label: curRaining ? 'Raining' : cur.surfaceState === 'dry' ? 'Dry' : cur.surfaceState === 'damp' ? 'Damp' : 'Wet',
        nextDry: cur.status === 'go' ? null : nextDryHour(hours, nowIndex)
      };
    }
    var appliedAnchor = hours.some(function (h) { return h.anchored != null; }) ? opts.anchor : null;
    return {
      surface: surfaceId,
      timezone: norm.timezone,
      utcOffsetSeconds: norm.utcOffsetSeconds,
      hours: hours,
      days: norm.days,
      dates: Object.keys(hours.reduce(function (acc, h) { acc[h.date] = 1; return acc; }, {})),
      nowIndex: nowIndex,
      nowLocal: opts.nowLocal || null,
      anchor: appliedAnchor,
      now: now
    };
  }

  // ---------------------------------------------------------------------------
  // Best windows
  // ---------------------------------------------------------------------------

  function resolveAvailability(av) {
    if (!av) return AVAILABILITY_PRESETS.afterwork;
    if (typeof av === 'string') return AVAILABILITY_PRESETS[av] || AVAILABILITY_PRESETS.afterwork;
    return av;
  }

  function lightFor(day, startTime, endTime) {
    var start = timeOf(startTime), end = timeOf(endTime);
    if (dateOf(endTime) !== dateOf(startTime)) end = '24:00';
    if (!day || !day.sunrise || !day.sunset) return { kind: 'unknown', sunrise: null, sunset: null };
    var kind;
    if (start >= day.sunrise && end <= day.sunset) kind = 'daylight';
    else if (start >= day.sunset || end <= day.sunrise) kind = 'dark';
    else kind = 'dusk';
    return { kind: kind, sunrise: day.sunrise, sunset: day.sunset };
  }

  /**
   * Rank rolling windows of `durationH` hours.
   * options: {
   *   durationH: 1 | 1.5 | 2 | 3            (default 2)
   *   availability: 'afterwork' | 'all' | {weekday:[s,e], weekend:[s,e]}
   *   nowLocal: windows must start after this local time
   *   limit: max windows returned (default 5)
   *   maxPerDay: max windows on one date (default 2)
   *   includeCaution: allow caution windows (default true)
   *   sortBy: 'score' | 'soonest'           (default 'score')
   * }
   * Accepts an analysis (from analyzeForecast) or a plain scored hours array.
   */
  function findBestWindows(analysisOrHours, options) {
    var opts = options || {};
    var hours = Array.isArray(analysisOrHours) ? analysisOrHours : analysisOrHours.hours;
    var days = (!Array.isArray(analysisOrHours) && analysisOrHours.days) || opts.days || {};
    var nowLocal = opts.nowLocal || (!Array.isArray(analysisOrHours) && analysisOrHours.nowLocal) || null;
    var duration = num(opts.durationH, 2);
    var slotsNeeded = Math.ceil(duration - 1e-9);
    var lastWeight = duration - (slotsNeeded - 1); // e.g. 0.5 for a 1.5 h window
    var av = resolveAvailability(opts.availability);
    var limit = num(opts.limit, 5);
    var maxPerDay = num(opts.maxPerDay, 2);
    var includeCaution = opts.includeCaution !== false;
    var sortBy = opts.sortBy === 'soonest' ? 'soonest' : 'score';

    var candidates = [];
    for (var i = 0; i < hours.length; i++) {
      var h0 = hours[i];
      if (nowLocal && h0.time <= nowLocal) continue;
      var range = isWeekend(h0.date) ? av.weekend : av.weekday;
      if (!range || h0.hour < range[0] || h0.hour + duration > range[1]) continue;
      if (i + slotsNeeded > hours.length) break;

      var slots = hours.slice(i, i + slotsNeeded);
      var contiguous = slots.every(function (s, k) { return s.date === h0.date && s.hour === h0.hour + k; });
      if (!contiguous) continue;

      var status = 'go', wSum = 0, wTot = 0, minScore = 100;
      slots.forEach(function (s, k) {
        var wt = k === slots.length - 1 ? lastWeight : 1;
        wSum += s.score * wt; wTot += wt;
        minScore = Math.min(minScore, s.score);
        if (s.status === 'skip') status = 'skip';
        else if (s.status === 'caution' && status === 'go') status = 'caution';
      });
      if (status === 'skip') continue;
      if (status === 'caution' && !includeCaution) continue;

      var endTime = addMinutesLocal(h0.time, Math.round(duration * 60));
      candidates.push({
        startIndex: i,
        endIndexExclusive: i + slotsNeeded,
        startTime: h0.time,
        endTime: endTime,
        date: h0.date,
        dayLabel: formatDayLabel(h0.date),
        startLabel: timeOf(h0.time),
        endLabel: timeOf(endTime),
        durationH: duration,
        score: Math.round(0.65 * (wSum / wTot) + 0.35 * minScore),
        status: status,
        slots: slots
      });
    }

    if (sortBy === 'soonest') {
      // Closest days first; within a day prefer clean GO over marginal CAUTION so
      // an early damp hour doesn't block a dry GO window right after it.
      candidates.sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        if (a.status !== b.status) return a.status === 'go' ? -1 : 1;
        return a.startIndex - b.startIndex;
      });
    } else {
      candidates.sort(function (a, b) {
        if (a.status !== b.status) return a.status === 'go' ? -1 : 1;
        if (b.score !== a.score) return b.score - a.score;
        return a.startIndex - b.startIndex;
      });
    }

    var chosen = [];
    var perDay = {};
    for (var c = 0; c < candidates.length && chosen.length < limit; c++) {
      var cand = candidates[c];
      if ((perDay[cand.date] || 0) >= maxPerDay) continue;
      var overlaps = chosen.some(function (w) {
        return cand.startIndex < w.endIndexExclusive && w.startIndex < cand.endIndexExclusive;
      });
      if (overlaps) continue;
      perDay[cand.date] = (perDay[cand.date] || 0) + 1;
      chosen.push(cand);
    }

    if (sortBy === 'soonest') {
      chosen.sort(function (a, b) { return a.startIndex - b.startIndex; });
    }

    return chosen.map(function (w, rank) {
      var stats = windowStats(w.slots);
      var light = lightFor(days[w.date], w.startTime, w.endTime);
      return {
        rank: rank + 1,
        startTime: w.startTime,
        endTime: w.endTime,
        date: w.date,
        dayLabel: w.dayLabel,
        startLabel: w.startLabel,
        endLabel: w.endLabel,
        durationH: w.durationH,
        score: w.score,
        status: w.status,
        light: light,
        stats: stats,
        why: explainWindow(w.slots, stats),
        notes: uniqueNotes(w.slots),
        startIndex: w.startIndex,
        endIndexExclusive: w.endIndexExclusive
      };
    });
  }

  function windowStats(slots) {
    function pick(key) { return slots.map(function (s) { return s[key]; }); }
    function mn(a) { return Math.min.apply(null, a); }
    function mx(a) { return Math.max.apply(null, a); }
    return {
      tempMin: round1(mn(pick('temp'))), tempMax: round1(mx(pick('temp'))),
      rhMin: Math.round(mn(pick('rh'))), rhMax: Math.round(mx(pick('rh'))),
      dewSpreadMin: round1(mn(pick('dewSpread'))),
      windMax: Math.round(mx(pick('wind'))),
      precipProbMax: Math.round(mx(pick('precipProb'))),
      precipSum: round1(pick('precip').reduce(function (a, b) { return a + b; }, 0)),
      wetnessMax: Math.round(mx(pick('wetnessMm')) * 100) / 100,
      hoursSinceRainAtStart: slots[0].hoursSinceRain,
      rainSeen: slots[0].rainSeen
    };
  }

  function explainWindow(slots, st) {
    var allDry = slots.every(function (s) { return s.surfaceState === 'dry'; });
    var anyDew = slots.some(function (s) { return s.dewRisk; });
    var lead;
    if (allDry && !anyDew) lead = 'Dry surface all session';
    else if (allDry && anyDew) lead = 'Dry now but dew may form toward the end';
    else lead = 'Surface still slightly damp at times';
    var parts = [lead];
    parts.push((st.rainSeen ? 'no rain for ' + st.hoursSinceRainAtStart + 'h' : 'no rain for 24h+') + ' before start');
    parts.push(st.precipProbMax === 0 ? '0% rain chance' : 'rain chance ≤ ' + st.precipProbMax + '%');
    parts.push('dew margin ≥ ' + st.dewSpreadMin.toFixed(1) + '°C');
    parts.push(st.rhMin === st.rhMax ? st.rhMax + '% RH' : 'RH ' + st.rhMin + '–' + st.rhMax + '%');
    parts.push('wind ≤ ' + st.windMax + ' km/h');
    return parts.join(' · ');
  }

  function uniqueNotes(slots) {
    var seen = {}, out = [];
    slots.forEach(function (s) {
      (s.notes || []).forEach(function (n) {
        var key = n.replace(/[\d.]+/g, '#');
        if (!seen[key]) { seen[key] = 1; out.push(n); }
      });
    });
    return out;
  }

  // ---------------------------------------------------------------------------
  // RFC 5545 calendar export
  // ---------------------------------------------------------------------------

  var BRUSSELS_VTIMEZONE = [
    'BEGIN:VTIMEZONE',
    'TZID:Europe/Brussels',
    'BEGIN:DAYLIGHT',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0200',
    'TZNAME:CEST',
    'DTSTART:19700329T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
    'END:DAYLIGHT',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100',
    'TZNAME:CET',
    'DTSTART:19701025T030000',
    'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
    'END:STANDARD',
    'END:VTIMEZONE'
  ];

  /** RFC 5545 §3.3.11 TEXT escaping. */
  function escapeIcsText(text) {
    return String(text == null ? '' : text)
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\r\n|\r|\n/g, '\\n');
  }

  function utf8Len(ch) {
    var cp = ch.codePointAt(0);
    return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }

  /** RFC 5545 §3.1 folding: max 75 octets per line, continuation lines start with a space. */
  function foldIcsLine(line) {
    var out = [], cur = '', len = 0, limit = 75;
    Array.from(line).forEach(function (ch) {
      var l = utf8Len(ch);
      if (len + l > limit) {
        out.push(cur);
        cur = ' ';
        len = 1;
      }
      cur += ch;
      len += l;
    });
    out.push(cur);
    return out.join('\r\n');
  }

  /** "YYYY-MM-DDTHH:MM" → "YYYYMMDDTHHMM00" */
  function icsLocalStamp(localStr) {
    return localStr.slice(0, 4) + localStr.slice(5, 7) + localStr.slice(8, 10) + 'T' +
      localStr.slice(11, 13) + localStr.slice(14, 16) + '00';
  }
  function icsUtcStamp(date) {
    return date.getUTCFullYear() + pad2(date.getUTCMonth() + 1) + pad2(date.getUTCDate()) + 'T' +
      pad2(date.getUTCHours()) + pad2(date.getUTCMinutes()) + pad2(date.getUTCSeconds()) + 'Z';
  }
  /** Local wall-clock string with a fixed UTC offset → UTC ICS stamp. */
  function localToUtcStamp(localStr, utcOffsetSeconds) {
    var shifted = addMinutesLocal(localStr, -Math.round(utcOffsetSeconds / 60));
    return icsLocalStamp(shifted) + 'Z';
  }

  function hashString(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  function shortSpotName(spot) {
    if (spot.shortName) return spot.shortName;
    return String(spot.name || 'Skate spot').replace(/\s*\(.*\)\s*$/, '');
  }

  /**
   * Build a complete VCALENDAR with one VEVENT for a skate window.
   * params: {
   *   window,               // from findBestWindows
   *   spot: {name, shortName?, address?, lat, lon},
   *   timezone,             // 'Europe/Brussels' → TZID + VTIMEZONE; anything else → UTC times
   *   utcOffsetSeconds,     // needed when not Europe/Brussels
   *   surfaceLabel,
   *   dtstamp: Date         // creation time (pass explicitly for deterministic output)
   * }
   */
  function buildIcsEvent(params) {
    var w = params.window;
    var spot = params.spot || {};
    var tz = params.timezone || 'Europe/Brussels';
    var useTzid = tz === 'Europe/Brussels';
    var stamp = params.dtstamp instanceof Date ? params.dtstamp : new Date(0);
    var st = w.stats || {};
    var uid = 'dryskate-' + icsLocalStamp(w.startTime).slice(0, 13) + '-' +
      Math.round(w.durationH * 60) + 'm-' +
      hashString([spot.lat, spot.lon, spot.name].join('|')) + '@dry-skate.app';

    var location = [spot.name, spot.address].filter(Boolean).join(', ');
    var descLines = [
      'Skate score ' + w.score + '/100 (' + String(w.status).toUpperCase() + ')' +
        (params.surfaceLabel ? ' on ' + params.surfaceLabel : '') + '.',
      'Why: ' + (w.why || ''),
      'Temp ' + st.tempMin + '–' + st.tempMax + '°C, RH ' + st.rhMin + '–' + st.rhMax +
        '%, dew margin ≥ ' + st.dewSpreadMin + '°C, wind ≤ ' + st.windMax +
        ' km/h, rain chance ≤ ' + st.precipProbMax + '%.'
    ];
    if (w.light && w.light.sunset) {
      descLines.push(w.light.kind === 'daylight' ? 'In daylight (sunset ' + w.light.sunset + ').'
        : 'Sunset ' + w.light.sunset + ' – lights needed for part/all of the session.');
    }
    (w.notes || []).forEach(function (n) { descLines.push('Note: ' + n); });
    descLines.push('Forecast: Open-Meteo. Re-check the planner before you leave.');

    var lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Dry Skate Window Planner//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH'
    ];
    if (useTzid) lines = lines.concat(BRUSSELS_VTIMEZONE);
    lines.push('BEGIN:VEVENT');
    lines.push('UID:' + uid);
    lines.push('DTSTAMP:' + icsUtcStamp(stamp));
    if (useTzid) {
      lines.push('DTSTART;TZID=Europe/Brussels:' + icsLocalStamp(w.startTime));
      lines.push('DTEND;TZID=Europe/Brussels:' + icsLocalStamp(w.endTime));
    } else {
      var off = num(params.utcOffsetSeconds, 0);
      lines.push('DTSTART:' + localToUtcStamp(w.startTime, off));
      lines.push('DTEND:' + localToUtcStamp(w.endTime, off));
    }
    lines.push('SUMMARY:' + escapeIcsText('Dry Skate — ' + shortSpotName(spot)));
    if (location) lines.push('LOCATION:' + escapeIcsText(location));
    if (typeof spot.lat === 'number' && typeof spot.lon === 'number') {
      lines.push('GEO:' + spot.lat.toFixed(6) + ';' + spot.lon.toFixed(6));
    }
    lines.push('DESCRIPTION:' + escapeIcsText(descLines.join('\n')));
    lines.push('STATUS:CONFIRMED');
    lines.push('TRANSP:OPAQUE');
    lines.push('BEGIN:VALARM');
    lines.push('ACTION:DISPLAY');
    lines.push('DESCRIPTION:' + escapeIcsText('Dry Skate in 1 hour — check the latest forecast'));
    lines.push('TRIGGER:-PT1H');
    lines.push('END:VALARM');
    lines.push('END:VEVENT');
    lines.push('END:VCALENDAR');

    return lines.map(foldIcsLine).join('\r\n') + '\r\n';
  }

  function icsFileName(window, spot) {
    var slug = shortSpotName(spot || {}).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return 'dry-skate-' + (slug || 'spot') + '-' + window.date + '-' + window.startLabel.replace(':', '') + '.ics';
  }

  // ---------------------------------------------------------------------------

  return {
    // constants
    MAX_FILM_MM: MAX_FILM_MM,
    DEW_CAP_MM: DEW_CAP_MM,
    DEW_RATE_MM_H: DEW_RATE_MM_H,
    DEW_SPREAD_C: DEW_SPREAD_C,
    SURFACES: SURFACES,
    AVAILABILITY_PRESETS: AVAILABILITY_PRESETS,
    DURATIONS: DURATIONS,
    // physics
    saturationVaporPressure: saturationVaporPressure,
    vaporPressureDeficit: vaporPressureDeficit,
    dewPointFromRh: dewPointFromRh,
    isDewCondition: isDewCondition,
    evaporationRate: evaporationRate,
    surfaceStateFor: surfaceStateFor,
    // pipeline
    normalizeForecast: normalizeForecast,
    simulateSurfaceWetness: simulateSurfaceWetness,
    annotateNextDry: annotateNextDry,
    scoreHour: scoreHour,
    analyzeForecast: analyzeForecast,
    findNowIndex: findNowIndex,
    nextDryHour: nextDryHour,
    findBestWindows: findBestWindows,
    // calendar
    buildIcsEvent: buildIcsEvent,
    icsFileName: icsFileName,
    escapeIcsText: escapeIcsText,
    foldIcsLine: foldIcsLine,
    // formatting helpers
    weekdayOf: weekdayOf,
    isWeekend: isWeekend,
    formatDayLabel: formatDayLabel,
    addMinutesLocal: addMinutesLocal,
    describeWeatherCode: describeWeatherCode,
    shortSpotName: shortSpotName
  };
});
