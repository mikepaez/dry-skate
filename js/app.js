/*
 * Dry Skate — UI layer. Owns the DOM, localStorage preferences and spot list.
 * All weather logic lives in DrySkateModel; all network in DrySkateApi.
 */
(function () {
  'use strict';

  var M = window.DrySkateModel;
  var API = window.DrySkateApi;

  var DEFAULT_SPOT = {
    id: 'reko-eppegem',
    name: 'REKO Eppegem (de Waterleest)',
    shortName: 'REKO Eppegem',
    address: 'Waterleestweg 4, 1980 Eppegem, Belgium',
    lat: 50.970715,
    lon: 4.449087,
    timezone: 'Europe/Brussels',
    builtin: true
  };

  var KEYS = { spots: 'dryskate:spots', active: 'dryskate:activeSpot', prefs: 'dryskate:prefs', anchors: 'dryskate:anchors' };
  var ANCHOR_MAX_AGE_MS = 6 * 60 * 60 * 1000;
  var DEFAULT_PREFS = {
    availability: 'afterwork',
    custom: { weekday: [17, 21], weekend: [8, 20] },
    durationH: 2,
    surface: 'track',
    sortBy: 'soonest'
  };
  var TIMELINE_FROM = 7;
  var TIMELINE_TO = 22; // inclusive

  var state = {
    spots: [],
    activeId: DEFAULT_SPOT.id,
    prefs: null,
    anchors: {},      // { [spotId]: { time, state: 'dry'|'wet', setAt } }
    result: null,     // { data, fetchedAt, fromCache, stale, error }
    analysis: null,
    windows: [],
    selectedIndex: null,
    loading: false
  };

  // ---------------------------------------------------------------------------
  // Storage helpers
  // ---------------------------------------------------------------------------

  function load(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }

  function loadPrefs() {
    var p = load(KEYS.prefs, {});
    var prefs = Object.assign({}, DEFAULT_PREFS, p);
    prefs.custom = Object.assign({}, DEFAULT_PREFS.custom, p && p.custom);
    if (M.DURATIONS.indexOf(Number(prefs.durationH)) < 0) prefs.durationH = 2;
    prefs.durationH = Number(prefs.durationH);
    if (!M.SURFACES[prefs.surface]) prefs.surface = 'track';
    if (['afterwork', 'all', 'custom'].indexOf(prefs.availability) < 0) prefs.availability = 'afterwork';
    if (prefs.sortBy !== 'score' && prefs.sortBy !== 'soonest') prefs.sortBy = 'soonest';
    return prefs;
  }

  function loadAnchors() {
    var raw = load(KEYS.anchors, {});
    return raw && typeof raw === 'object' ? raw : {};
  }
  function saveAnchors() { save(KEYS.anchors, state.anchors); }
  function activeAnchor(nowLocal) {
    var a = state.anchors[state.activeId];
    if (!a || !a.time || (a.state !== 'dry' && a.state !== 'wet')) return null;
    if (a.setAt && Date.now() - a.setAt > ANCHOR_MAX_AGE_MS) {
      delete state.anchors[state.activeId];
      saveAnchors();
      return null;
    }
    if (nowLocal && a.time > nowLocal) return null;
    return { time: a.time, state: a.state };
  }
  function setAnchor(kind) {
    var spot = activeSpot();
    var tz = spot.timezone || 'Europe/Brussels';
    if (!kind) {
      delete state.anchors[state.activeId];
    } else {
      state.anchors[state.activeId] = { time: nowIn(tz), state: kind, setAt: Date.now() };
    }
    saveAnchors();
    recompute();
  }

  function loadSpots() {
    var saved = load(KEYS.spots, []);
    var extra = Array.isArray(saved) ? saved.filter(function (s) {
      return s && s.id && s.id !== DEFAULT_SPOT.id && typeof s.lat === 'number' && typeof s.lon === 'number';
    }) : [];
    return [DEFAULT_SPOT].concat(extra);
  }
  function saveSpots() {
    save(KEYS.spots, state.spots.filter(function (s) { return !s.builtin; }));
  }
  function activeSpot() {
    return state.spots.find(function (s) { return s.id === state.activeId; }) || state.spots[0];
  }

  // ---------------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------------

  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmt1(v) { return (Math.round(v * 10) / 10).toFixed(1); }

  /** Current wall-clock time in a timezone as "YYYY-MM-DDTHH:MM". */
  function nowIn(timeZone) {
    try {
      var parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).formatToParts(new Date());
      var o = {};
      parts.forEach(function (p) { o[p.type] = p.value; });
      return o.year + '-' + o.month + '-' + o.day + 'T' + o.hour + ':' + o.minute;
    } catch (e) {
      var d = new Date();
      var z = function (n) { return (n < 10 ? '0' : '') + n; };
      return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()) + 'T' + z(d.getHours()) + ':' + z(d.getMinutes());
    }
  }
  function formatStamp(ms, timeZone) {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).format(new Date(ms));
    } catch (e) { return new Date(ms).toLocaleString(); }
  }

  function availabilityConfig() {
    var p = state.prefs;
    if (p.availability === 'custom') return { weekday: p.custom.weekday, weekend: p.custom.weekend };
    return M.AVAILABILITY_PRESETS[p.availability];
  }

  function lightLabel(light) {
    if (!light || light.kind === 'unknown') return '';
    if (light.kind === 'daylight') return '☀︎ Daylight · sunset ' + light.sunset;
    if (light.kind === 'dusk') return '☾ Sunset ' + light.sunset + ' — lights needed after';
    return '☾ After dark · sunset ' + light.sunset;
  }

  var STATUS_TEXT = { go: 'GO', caution: 'CAUTION', skip: 'SKIP' };

  // ---------------------------------------------------------------------------
  // Data flow
  // ---------------------------------------------------------------------------

  function refresh(force) {
    var spot = activeSpot();
    state.loading = true;
    $('refreshBtn').classList.add('spinning');
    if (!state.analysis) $('windows').innerHTML = '<p class="muted">Loading forecast…</p>';
    return API.fetchForecast(spot, { force: !!force }).then(function (res) {
      if (spot.id !== activeSpot().id) return; // user switched spots meanwhile
      state.result = res;
      recompute();
      if (res.stale) {
        showBanner('Offline — showing the last cached forecast from ' +
          formatStamp(res.fetchedAt, spot.timezone) + '. (' + res.error + ')', 'warn');
      } else {
        hideBanner();
      }
    }).catch(function (err) {
      state.result = null;
      state.analysis = null;
      state.windows = [];
      showBanner('Could not load the forecast: ' + err.message + '. Check your connection and tap ↻.', 'error');
      $('windows').innerHTML = '<p class="muted">No forecast available yet.</p>';
      $('timeline').innerHTML = '';
      setNowPill('pill-muted', 'No data', '');
      $('anchorBtn').hidden = true;
    }).then(function () {
      state.loading = false;
      $('refreshBtn').classList.remove('spinning');
    });
  }

  function recompute() {
    if (!state.result) return;
    var spot = activeSpot();
    var tz = spot.timezone || 'Europe/Brussels';
    var nowLocal = nowIn(tz);
    var anchor = activeAnchor(nowLocal);
    try {
      state.analysis = M.analyzeForecast(state.result.data, {
        surface: state.prefs.surface,
        nowLocal: nowLocal,
        anchor: anchor
      });
      state.windows = M.findBestWindows(state.analysis, {
        durationH: state.prefs.durationH,
        availability: availabilityConfig(),
        limit: 6,
        maxPerDay: 2,
        sortBy: state.prefs.sortBy
      });
    } catch (e) {
      showBanner('Forecast data could not be analysed: ' + e.message, 'error');
      return;
    }
    renderNow();
    renderWindows();
    renderTimeline();
    if (state.selectedIndex != null) openHour(state.selectedIndex);
    $('dataStamp').textContent = 'Forecast fetched ' + formatStamp(state.result.fetchedAt, tz) +
      (state.result.fromCache ? ' (cached)' : '') + ' · times in ' + tz + '.';
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function setNowPill(cls, label, text) {
    var pill = $('nowPill');
    pill.className = 'pill ' + cls;
    pill.textContent = label;
    $('nowText').textContent = text;
  }

  function renderNow() {
    var a = state.analysis;
    var btn = $('anchorBtn');
    if (!a || !a.now) {
      setNowPill('pill-muted', 'Now: n/a', 'Cached forecast is too old — refresh.');
      btn.hidden = true;
      return;
    }
    var h = a.now.hour;
    var cls = h.status === 'go' ? 'pill-go' : h.status === 'caution' ? 'pill-caution' : 'pill-skip';
    var label = 'Right now: ' + a.now.label;
    var text;
    if (h.status === 'go') {
      text = h.reason;
    } else if (a.now.nextDry) {
      var nd = a.now.nextDry;
      text = (nd.kind === 'go' ? 'Next dry go: ' : 'Next dry (marginal): ') + nd.label + ' · ' + h.reason;
    } else {
      text = 'No dry hour in the 7-day forecast · ' + h.reason;
    }
    setNowPill(cls, label, text);
    if (a.anchor) {
      btn.textContent = '✓ Marked ' + a.anchor.state + ' ✕';
      btn.className = 'anchor-btn active';
      btn.setAttribute('data-anchor-action', 'clear');
      btn.title = 'Clear manual surface check and use the forecast model';
    } else if (a.now.label === 'Dry') {
      btn.textContent = 'Wet now?';
      btn.className = 'anchor-btn';
      btn.setAttribute('data-anchor-action', 'wet');
      btn.title = 'Override: mark the surface as wet right now';
    } else {
      btn.textContent = 'Dry now?';
      btn.className = 'anchor-btn';
      btn.setAttribute('data-anchor-action', 'dry');
      btn.title = 'Override: mark the surface as dry right now';
    }
    btn.hidden = false;
  }

  function relativeDayPrefix(dateStr, todayStr) {
    if (!todayStr) return '';
    if (dateStr === todayStr) return 'Today · ';
    var tomorrow = M.addMinutesLocal(todayStr + 'T00:00', 24 * 60).slice(0, 10);
    if (dateStr === tomorrow) return 'Tomorrow · ';
    return '';
  }

  function renderWindows() {
    var el = $('windows');
    var ws = state.windows;
    var p = state.prefs;
    var isSoonest = p.sortBy === 'soonest';
    var today = state.analysis && state.analysis.nowLocal ? state.analysis.nowLocal.slice(0, 10) : null;
    $('windowsTitle').textContent = isSoonest ? 'Upcoming dry windows' : 'Best dry windows · next 7 days';
    $('windowsMeta').textContent = fmtDuration(p.durationH) + ' · ' + M.SURFACES[p.surface].label + ' · ' + availabilityText();
    if (!ws.length) {
      var nd = state.analysis && state.analysis.now && state.analysis.now.nextDry;
      el.innerHTML = '<div class="empty"><p><strong>No dry ' + esc(fmtDuration(p.durationH)) +
        ' window fits your availability in the next 7 days.</strong></p>' +
        '<p class="muted small">Try “All day”, a shorter session, or Road surface.' +
        (nd ? ' Next dry hour: ' + esc(nd.label) + '.' : '') + '</p></div>';
      return;
    }
    el.innerHTML = ws.map(function (w, i) {
      var s = w.stats;
      var dayPrefix = relativeDayPrefix(w.date, today);
      var heading = isSoonest
        ? (i === 0 ? 'Next up · ' : '') + dayPrefix + w.dayLabel
        : '#' + w.rank + ' · ' + dayPrefix + w.dayLabel;
      return '<article class="wcard status-' + w.status + '">' +
        '<div class="wcard-top">' +
          '<div><div class="wrank">' + esc(heading) + '</div>' +
          '<div class="wtime">' + esc(w.startLabel) + '–' + esc(w.endLabel) + '</div>' +
          '<div class="wlight small">' + esc(lightLabel(w.light)) + '</div></div>' +
          '<div class="badge badge-' + w.status + '" aria-label="Score ' + w.score + ' out of 100, ' + STATUS_TEXT[w.status] + '">' +
            '<span class="badge-score">' + w.score + '</span><span class="badge-status">' + STATUS_TEXT[w.status] + '</span></div>' +
        '</div>' +
        '<ul class="wstats">' +
          '<li><span>Temp</span>' + fmt1(s.tempMin) + (s.tempMax !== s.tempMin ? '–' + fmt1(s.tempMax) : '') + '°C</li>' +
          '<li><span>RH</span>' + s.rhMin + (s.rhMax !== s.rhMin ? '–' + s.rhMax : '') + '%</li>' +
          '<li><span>Dew margin</span>≥ ' + fmt1(s.dewSpreadMin) + '°C</li>' +
          '<li><span>Wind</span>≤ ' + s.windMax + ' km/h</li>' +
          '<li><span>Rain</span>' + (s.precipProbMax ? '≤ ' : '') + s.precipProbMax + '%</li>' +
        '</ul>' +
        '<p class="why"><strong>Why:</strong> ' + esc(w.why) + '</p>' +
        (w.notes.length ? '<p class="notes small">⚠ ' + esc(w.notes.join(' · ')) + '</p>' : '') +
        '<div class="wactions"><button type="button" class="btn btn-cal" data-ics="' + i + '">+ Calendar (.ics)</button>' +
        '<button type="button" class="btn btn-ghost small" data-hour="' + w.startIndex + '">Hour details</button></div>' +
      '</article>';
    }).join('');
  }

  function fmtDuration(h) { return (h % 1 ? h.toFixed(1) : h) + 'h session'; }
  function availabilityText() {
    var p = state.prefs;
    if (p.availability === 'all') return 'all day';
    if (p.availability === 'afterwork') return 'after work + weekends';
    return 'Mon–Fri ' + p.custom.weekday[0] + '–' + p.custom.weekday[1] + ', Sat–Sun ' + p.custom.weekend[0] + '–' + p.custom.weekend[1];
  }

  function renderTimeline() {
    var a = state.analysis;
    var el = $('timeline');
    if (!a) { el.innerHTML = ''; return; }
    var today = (a.nowLocal || a.hours[a.hours.length - 1].time).slice(0, 10);
    var inWindow = {};
    state.windows.forEach(function (w) {
      for (var i = w.startIndex; i < w.endIndexExclusive; i++) inWindow[i] = true;
    });
    var byDate = {};
    a.hours.forEach(function (h) { (byDate[h.date] = byDate[h.date] || []).push(h); });
    var dates = a.dates.filter(function (d) { return d >= today; }).slice(0, 7);

    var header = '<div class="tl-row tl-head"><div class="tl-label"></div><div class="tl-hours">';
    for (var hh = TIMELINE_FROM; hh <= TIMELINE_TO; hh++) header += '<span>' + (hh < 10 ? '0' : '') + hh + '</span>';
    header += '</div></div>';

    el.innerHTML = header + dates.map(function (d) {
      var day = a.days[d] || {};
      var cells = '';
      for (var hr = TIMELINE_FROM; hr <= TIMELINE_TO; hr++) {
        var h = (byDate[d] || []).find(function (x) { return x.hour === hr; });
        if (!h) { cells += '<span class="hp hp-none"></span>'; continue; }
        var past = a.nowIndex >= 0 && h.index < a.nowIndex;
        var cls = 'hp hp-' + h.status + (past ? ' hp-past' : '') + (h.index === a.nowIndex ? ' hp-now' : '') +
          (inWindow[h.index] ? ' hp-win' : '') + (h.index === state.selectedIndex ? ' hp-sel' : '');
        var glyph = h.precip > 0 ? '•' : h.dewRisk ? '·' : '';
        cells += '<button type="button" class="' + cls + '" data-hour="' + h.index + '" title="' +
          esc(h.time.slice(11) + ' · ' + STATUS_TEXT[h.status] + ' ' + h.score + ' · ' + h.reason) + '" aria-label="' +
          esc(M.formatDayLabel(d) + ' ' + h.time.slice(11) + ', ' + STATUS_TEXT[h.status] + ', score ' + h.score) + '">' +
          glyph + '</button>';
      }
      return '<div class="tl-row"><div class="tl-label"><strong>' + esc(d === today ? 'Today' : M.formatDayLabel(d).slice(0, 6)) +
        '</strong>' + (day.sunrise ? '<small>☀︎ ' + esc(day.sunrise) + '–' + esc(day.sunset) + '</small>' : '') +
        '</div><div class="tl-hours">' + cells + '</div></div>';
    }).join('');
  }

  function openHour(index) {
    var a = state.analysis;
    if (!a || !a.hours[index]) return;
    state.selectedIndex = index;
    var h = a.hours[index];
    var surface = M.SURFACES[a.surface];
    $('hourTitle').innerHTML = esc(M.formatDayLabel(h.date) + ' · ' + h.time.slice(11)) +
      ' <span class="badge-inline badge-' + h.status + '">' + h.score + ' ' + STATUS_TEXT[h.status] + '</span>';
    var rows = [
      ['Surface film', h.wetnessMm.toFixed(2) + ' mm (' + h.surfaceState + ')' + (h.anchored ? ' · marked ' + h.anchored : '')],
      ['Rain this hour', fmt1(h.precip) + ' mm'],
      ['Rain chance', Math.round(h.precipProb) + '%'],
      ['Air / ground temp', fmt1(h.temp) + '°C' + (h.surfaceTemp != null ? ' / ' + fmt1(h.surfaceTemp) + '°C' : '')],
      ['Humidity', Math.round(h.rh) + '%'],
      ['Dew point / margin', fmt1(h.dewPoint) + '°C / ' + fmt1(h.dewSpread) + '°C'],
      ['Wind', Math.round(h.wind) + ' km/h'],
      ['Sun', Math.round(h.rad) + ' W/m²'],
      ['Cloud', h.cloud == null ? '–' : Math.round(h.cloud) + '%'],
      ['Drying power', h.dewRisk ? 'none (dew forming)' : h.evapMmH.toFixed(2) + ' mm/h'],
      ['Since rain', h.rainSeen ? h.hoursSinceRain + ' h (last spell ' + fmt1(h.lastRainMm) + ' mm)' : '24 h+'],
      ['Sky', M.describeWeatherCode(h.code) || '–']
    ];
    $('hourBody').innerHTML =
      '<p class="reason">' + esc(h.reason) + '</p>' +
      (h.notes.length ? '<p class="notes small">⚠ ' + esc(h.notes.join(' · ')) + '</p>' : '') +
      '<dl class="metrics">' + rows.map(function (r) {
        return '<div><dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd></div>';
      }).join('') + '</dl>' +
      '<p class="small muted">Thresholds for ' + esc(surface.label) + ': dry ≤ ' + surface.dryMaxMm +
      ' mm, damp ≤ ' + surface.dampMaxMm + ' mm, runoff cap ' + surface.maxFilmMm + ' mm.</p>';
    $('hourSheet').hidden = false;
    document.querySelectorAll('.hp-sel').forEach(function (b) { b.classList.remove('hp-sel'); });
    var btn = document.querySelector('.hp[data-hour="' + index + '"]');
    if (btn) btn.classList.add('hp-sel');
  }

  function closeHour() {
    state.selectedIndex = null;
    $('hourSheet').hidden = true;
    document.querySelectorAll('.hp-sel').forEach(function (b) { b.classList.remove('hp-sel'); });
  }

  function renderFilters() {
    var p = state.prefs;
    setActive('availSeg', 'avail', p.availability);
    setActive('durationSeg', 'duration', String(p.durationH));
    setActive('surfaceSeg', 'surface', p.surface);
    setActive('sortSeg', 'sort', p.sortBy);
    $('customHours').hidden = p.availability !== 'custom';
    document.querySelectorAll('[data-custom]').forEach(function (sel) {
      var parts = sel.getAttribute('data-custom').split('-');
      if (!sel.options.length) {
        for (var h = 0; h <= 24; h++) {
          var o = document.createElement('option');
          o.value = h; o.textContent = (h < 10 ? '0' : '') + h + ':00';
          sel.appendChild(o);
        }
      }
      sel.value = p.custom[parts[0]][+parts[1]];
    });
  }
  function setActive(groupId, attr, value) {
    $(groupId).querySelectorAll('button').forEach(function (b) {
      var on = b.getAttribute('data-' + attr) === value;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function renderSpots() {
    var sel = $('spotSelect');
    sel.innerHTML = state.spots.map(function (s) {
      return '<option value="' + esc(s.id) + '"' + (s.id === state.activeId ? ' selected' : '') + '>' +
        esc(M.shortSpotName(s)) + '</option>';
    }).join('');
    $('spotList').innerHTML = state.spots.map(function (s) {
      return '<li class="' + (s.id === state.activeId ? 'active' : '') + '">' +
        '<button type="button" class="spot-pick" data-spot="' + esc(s.id) + '"><strong>' + esc(s.name) + '</strong>' +
        '<small>' + esc(s.address || [s.admin1, s.country].filter(Boolean).join(', ')) + ' · ' +
        s.lat.toFixed(4) + ', ' + s.lon.toFixed(4) + '</small></button>' +
        (s.builtin ? '<span class="tag">default</span>' :
          '<button type="button" class="icon-btn" data-remove="' + esc(s.id) + '" aria-label="Remove ' + esc(s.name) + '">✕</button>') +
        '</li>';
    }).join('');
  }

  function showBanner(text, kind) {
    var b = $('banner');
    b.textContent = text;
    b.className = 'banner banner-' + (kind || 'info');
    b.hidden = false;
  }
  function hideBanner() { $('banner').hidden = true; }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  function setPrefs(patch) {
    state.prefs = Object.assign({}, state.prefs, patch);
    save(KEYS.prefs, state.prefs);
    renderFilters();
    recompute();
  }

  function selectSpot(id) {
    if (!state.spots.some(function (s) { return s.id === id; })) return;
    state.activeId = id;
    save(KEYS.active, id);
    state.analysis = null;
    state.windows = [];
    closeHour();
    renderSpots();
    refresh(false);
  }

  function downloadIcs(i) {
    var w = state.windows[i];
    if (!w) return;
    var spot = activeSpot();
    var ics = M.buildIcsEvent({
      window: w,
      spot: spot,
      timezone: spot.timezone || 'Europe/Brussels',
      utcOffsetSeconds: state.analysis.utcOffsetSeconds,
      surfaceLabel: M.SURFACES[state.prefs.surface].label,
      dtstamp: new Date()
    });
    var blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = M.icsFileName(w, spot);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  function openDialog(id) {
    var d = $(id);
    if (typeof d.showModal === 'function') { if (!d.open) d.showModal(); } else d.setAttribute('open', '');
  }
  function closeDialog(d) {
    if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
  }

  var lastResults = [];
  function doSearch(q) {
    $('searchStatus').textContent = 'Searching…';
    $('searchResults').innerHTML = '';
    API.searchPlaces(q).then(function (results) {
      lastResults = results;
      $('searchStatus').textContent = results.length ? 'Tap a place to save it as a spot:' : 'No places found.';
      $('searchResults').innerHTML = results.map(function (r, i) {
        return '<li><button type="button" data-result="' + i + '"><strong>' + esc(r.name) + '</strong><small>' +
          esc([r.admin1, r.country].filter(Boolean).join(', ')) + ' · ' + r.lat.toFixed(3) + ', ' + r.lon.toFixed(3) +
          '</small></button></li>';
      }).join('');
    }).catch(function (err) {
      $('searchStatus').textContent = 'Search failed: ' + err.message;
    });
  }

  function addSpotFromResult(r) {
    var existing = state.spots.find(function (s) { return s.id === r.id; });
    if (!existing) {
      state.spots.push({
        id: r.id,
        name: r.name + (r.admin1 ? ' (' + r.admin1 + ')' : ''),
        shortName: r.name,
        address: [r.name, r.admin1, r.country].filter(Boolean).join(', '),
        admin1: r.admin1,
        country: r.country,
        lat: r.lat,
        lon: r.lon,
        timezone: r.timezone
      });
      saveSpots();
    }
    closeDialog($('addSpotDialog'));
    selectSpot(r.id);
  }

  function removeSpot(id) {
    state.spots = state.spots.filter(function (s) { return s.builtin || s.id !== id; });
    saveSpots();
    if (state.activeId === id) selectSpot(DEFAULT_SPOT.id); else renderSpots();
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  function bind() {
    $('spotSelect').addEventListener('change', function (e) { selectSpot(e.target.value); });
    $('refreshBtn').addEventListener('click', function () { if (!state.loading) refresh(true); });
    $('settingsBtn').addEventListener('click', function () { renderSpots(); openDialog('settingsDialog'); });
    $('addSpotBtn').addEventListener('click', function () { openDialog('addSpotDialog'); $('searchInput').focus(); });
    $('settingsAddSpot').addEventListener('click', function () {
      closeDialog($('settingsDialog'));
      openDialog('addSpotDialog');
      $('searchInput').focus();
    });

    $('availSeg').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-avail]');
      if (b) setPrefs({ availability: b.getAttribute('data-avail') });
    });
    $('durationSeg').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-duration]');
      if (b) setPrefs({ durationH: Number(b.getAttribute('data-duration')) });
    });
    $('surfaceSeg').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-surface]');
      if (b) setPrefs({ surface: b.getAttribute('data-surface') });
    });
    $('sortSeg').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-sort]');
      if (b) setPrefs({ sortBy: b.getAttribute('data-sort') });
    });
    $('anchorBtn').addEventListener('click', function () {
      var action = $('anchorBtn').getAttribute('data-anchor-action');
      if (action === 'clear') setAnchor(null);
      else if (action === 'dry' || action === 'wet') setAnchor(action);
    });
    $('customHours').addEventListener('change', function (e) {
      var sel = e.target.closest('select[data-custom]');
      if (!sel) return;
      var parts = sel.getAttribute('data-custom').split('-');
      var custom = JSON.parse(JSON.stringify(state.prefs.custom));
      custom[parts[0]][+parts[1]] = Number(sel.value);
      if (custom[parts[0]][0] >= custom[parts[0]][1]) {
        // keep start < end
        if (+parts[1] === 0) custom[parts[0]][1] = Math.min(24, custom[parts[0]][0] + 1);
        else custom[parts[0]][0] = Math.max(0, custom[parts[0]][1] - 1);
      }
      setPrefs({ custom: custom });
    });

    $('windows').addEventListener('click', function (e) {
      var ics = e.target.closest('[data-ics]');
      if (ics) { downloadIcs(Number(ics.getAttribute('data-ics'))); return; }
      var hr = e.target.closest('[data-hour]');
      if (hr) openHour(Number(hr.getAttribute('data-hour')));
    });
    $('timeline').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-hour]');
      if (b) openHour(Number(b.getAttribute('data-hour')));
    });
    $('hourClose').addEventListener('click', closeHour);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('hourSheet').hidden) closeHour();
    });

    document.querySelectorAll('dialog [data-close]').forEach(function (b) {
      b.addEventListener('click', function () { closeDialog(b.closest('dialog')); });
    });
    document.querySelectorAll('dialog').forEach(function (d) {
      d.addEventListener('click', function (e) { if (e.target === d) closeDialog(d); }); // backdrop
    });

    $('spotList').addEventListener('click', function (e) {
      var rm = e.target.closest('[data-remove]');
      if (rm) { removeSpot(rm.getAttribute('data-remove')); return; }
      var pick = e.target.closest('[data-spot]');
      if (pick) { closeDialog($('settingsDialog')); selectSpot(pick.getAttribute('data-spot')); }
    });
    $('clearCacheBtn').addEventListener('click', function () {
      try {
        for (var i = localStorage.length - 1; i >= 0; i--) {
          var k = localStorage.key(i);
          if (k && k.indexOf('dryskate:fc:') === 0) localStorage.removeItem(k);
        }
      } catch (err) { /* ignore */ }
      closeDialog($('settingsDialog'));
      refresh(true);
    });

    $('searchForm').addEventListener('submit', function (e) {
      e.preventDefault();
      doSearch($('searchInput').value);
    });
    $('searchResults').addEventListener('click', function (e) {
      var b = e.target.closest('[data-result]');
      if (b) addSpotFromResult(lastResults[Number(b.getAttribute('data-result'))]);
    });

    // Re-evaluate "now" every few minutes; refetch when the cache has expired.
    setInterval(function () {
      if (document.hidden || state.loading) return;
      if (state.result && Date.now() - state.result.fetchedAt > API.CACHE_TTL_MS) refresh(false);
      else recompute();
    }, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.result && Date.now() - state.result.fetchedAt > API.CACHE_TTL_MS) refresh(false);
    });
  }

  function init() {
    state.prefs = loadPrefs();
    state.spots = loadSpots();
    state.anchors = loadAnchors();
    var savedActive = load(KEYS.active, DEFAULT_SPOT.id);
    state.activeId = state.spots.some(function (s) { return s.id === savedActive; }) ? savedActive : DEFAULT_SPOT.id;
    renderFilters();
    renderSpots();
    bind();
    refresh(false);
  }

  window.DrySkateApp = { state: state, refresh: refresh, openHour: openHour, setAnchor: setAnchor };
  init();
})();
