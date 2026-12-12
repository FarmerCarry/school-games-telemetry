/*
 * The insights dashboard's shell: sign in, the hash router and tab bar, the filter
 * row, data loading, timers, and the Overview. The other tabs are their own scripts
 * (games.js, habits.js, pcs.js, data.js), each registering
 * window.SGTabs.<name> = { load(ctx), render(ctx, view, data) }; ctx is the shared
 * toolbox built here (requests, words, formats, cards, charts).
 *
 * Data: the /v1/admin/* answers (README.md) with the dashboard password as a
 * Bearer token. ?demo uses the bundled demo/*.json answers instead and sends nothing.
 * ?api=<origin> points the page at another server, only while the page itself is
 * opened from this computer (localhost), so a crafted link can never send the
 * password elsewhere. Game names come from names.js, written from the games site's
 * js/catalog.js by make-names.mjs; an unknown slug is shown as is.
 * Days, hours and "today" follow the school's clock that every answer carries
 * (clock: { tz, source, offsetMin, today }); a server without it means UTC.
 * Each tab loads its endpoints only when it is opened (and on Refresh); only the
 * Overview's numbers (every 5 minutes) and "playing now" (every 30 s) refresh themselves.
 * Play is anonymous: the server keeps sessions, game visits and rounds per PC, never who
 * played, so every number here is about play, not about a child.
 */
(function () {
  'use strict';
  var KPI_EVERY_MS = 5 * 60000, LIVE_EVERY_MS = 30000, MAX_RANGE = 366;
  var PERIODS = [1, 7, 30, 90, 'year', 'custom'], DEMO_PERIODS = [1, 7, 30, 90];
  var TABS = ['overview', 'games', 'habits', 'pcs', 'data'];
  var KEY = { lang: 'sg:dash:lang', theme: 'sg:dash:theme', token: 'sg:dash:token', tab: 'sg:dash:tab', period: 'sg:dash:period', clock: 'sg:dash:clock' };
  var TOP = 10;
  var SLUG_RE = /^[a-z0-9-]{1,40}$/;

  var I = window.SGInsights, R = window.SGResearch, C = window.SGCharts, TEXT = window.SGDashText, h = C.h;
  var TABS_IMPL = window.SGTabs = window.SGTabs || {};
  var $ = function (id) { return document.getElementById(id); };

  // ---- storage (a blocked localStorage only means nothing is remembered) ------
  function load(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function save(key, value) { try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch (e) { /* not kept */ } }

  var params = new URLSearchParams(location.search);
  var local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  var api = '';
  if (params.has('api') && local) {
    try { var u = new URL(params.get('api')); if (/^https?:$/.test(u.protocol)) api = u.origin; } catch (e) { /* same origin */ }
  }

  var storedLang = load(KEY.lang), storedTheme = load(KEY.theme);
  var browserLang = String((navigator.languages && navigator.languages[0]) || navigator.language || '').toLowerCase();
  var state = {
    lang: storedLang === 'ar' || storedLang === 'en' ? storedLang : browserLang.indexOf('ar') === 0 ? 'ar' : 'en',
    theme: storedTheme === 'dark' || storedTheme === 'light' ? storedTheme : null,
    token: load(KEY.token),
    demo: params.has('demo'),
    period: 30, custom: null, customError: null,
    route: { tab: 'overview', arg: '', parent: 'overview' },
    live: null, liveAt: null, viewAt: null,
    clock: null, settings: null, clockPosted: false, clockOpen: false, clockNotice: null, zoneMoved: false,
    loading: false, seq: 0, gen: 0, notice: null, signinError: null,
    views: {}, cache: {}, demoCache: {},
    tables: {}, expanded: {}, choice: {}
  };
  var t = function () { return TEXT[state.lang]; };
  var rtl = function () { return state.lang === 'ar'; };

  // The remembered period: 1, 7, 30, 90, year, or custom:<from>:<to>.
  (function restorePeriod() {
    var p = load(KEY.period) || '';
    var m = /^custom:(\d{4}-\d\d-\d\d):(\d{4}-\d\d-\d\d)$/.exec(p);
    if (m && m[1] <= m[2] && R.daysBetween(m[1], m[2]) < MAX_RANGE) { state.period = 'custom'; state.custom = { from: m[1], to: m[2] }; }
    else if (p === 'year') state.period = 'year';
    else if (['1', '7', '30', '90'].indexOf(p) >= 0) state.period = Number(p);
  }());
  function savePeriod() {
    save(KEY.period, state.period === 'custom' && state.custom ? 'custom:' + state.custom.from + ':' + state.custom.to : String(state.period));
  }
  (function restoreClock() {
    if (state.demo) return;
    try {
      var c = JSON.parse(load(KEY.clock) || 'null');
      if (c && typeof c === 'object' && R.isDay(c.today) && typeof c.tz === 'string') {
        state.clock = { tz: c.tz, source: String(c.source || 'none'), offsetMin: Number(c.offsetMin) || 0, today: c.today };
      }
    } catch (e) { /* ignore */ }
  }());

  // ---- game names ---------------------------------------------------------------
  // Bundled in names.js (make-names.mjs). No script from another site ever runs here:
  // it could read the stored password.
  var BUNDLED = window.SG_GAME_NAMES || {}, INFO = window.SG_GAME_INFO || {}, CATS = window.SG_CATEGORIES || {};
  var own = function (obj, key) { return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : null; };
  function gameName(slug) {
    var names = own(BUNDLED, slug);
    return (names && names[state.lang === 'ar' ? 0 : 1]) || slug;
  }
  function categoryName(id) { var c = own(CATS, id); return (c && c[state.lang === 'ar' ? 0 : 1]) || id || t().otherCategory; }
  function knownSlugs() { return Object.keys(BUNDLED).sort(function (a, b) { return gameName(a).localeCompare(gameName(b), state.lang); }); }

  // ---- formatting ---------------------------------------------------------------
  var locale = function () { return state.lang === 'ar' ? 'ar-u-nu-latn' : 'en-GB'; };
  function dayText(day, opts) {
    return new Intl.DateTimeFormat(locale(), Object.assign({ timeZone: 'UTC' }, opts)).format(new Date(day + 'T00:00:00Z'));
  }
  var shortDay = function (day) { return dayText(day, { day: 'numeric', month: 'short' }); };
  var longDay = function (day) { return dayText(day, { weekday: 'long', day: 'numeric', month: 'long' }); };
  function weekdayName(wd, style) { return dayText(R.shift('2026-01-04', wd), { weekday: style || 'long' }); }   // 4 Jan 2026 is a Sunday
  function timeText(date) {
    return new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  }
  function minutesText(m) { var d = I.duration(m, state.lang); return d.value + ' ' + d.unit; }
  function secondsText(ms) { return ms == null ? '—' : t().secondsValue(I.seconds(ms)); }
  var utcToday = function () { return new Date().toISOString().slice(0, 10); };
  // "Today" is the school's day from the server's clock; UTC only for a server without one.
  var today = function () { return state.clock && R.isDay(state.clock.today) ? state.clock.today : utcToday(); };
  var weekStart = function () { var c = state.settings && state.settings.clock; return c && c.weekStart === 'mon' ? 'mon' : c && c.weekStart === 'sun' ? 'sun' : 'mon'; };

  // ---- theme and language ----------------------------------------------------------
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function isDark() { return state.theme ? state.theme === 'dark' : !!(media && media.matches); }
  function applyTheme() {
    if (state.theme === 'dark' || state.theme === 'light') document.documentElement.setAttribute('data-theme', state.theme);
    else document.documentElement.removeAttribute('data-theme');
    $('themeBtn').setAttribute('aria-pressed', String(isDark()));
  }
  function applyLang() {
    var T = t(), root = document.documentElement;
    root.lang = state.lang;
    root.dir = rtl() ? 'rtl' : 'ltr';
    document.title = T.appTitle + ' · ' + T.appSub;
    document.querySelectorAll('[data-t]').forEach(function (node) {
      var v = T[node.getAttribute('data-t')];
      if (typeof v === 'string') node.textContent = v;
    });
    var lb = $('langBtn');
    lb.textContent = T.otherLang;
    lb.setAttribute('lang', state.lang === 'ar' ? 'en' : 'ar');
    lb.setAttribute('aria-label', T.otherLangName);
    $('themeBtn').setAttribute('aria-label', T.dark);
    $('themeBtn').title = T.dark;
    var pw = $('password');
    $('pwToggle').textContent = pw.type === 'password' ? T.showPassword : T.hidePassword;
  }

  // ---- data -------------------------------------------------------------------------
  // The period as days on the school's clock: { from, to, days }.
  function range() {
    var to = today(), from;
    if (state.period === 'custom' && state.custom) { from = state.custom.from; to = state.custom.to; }
    else if (state.period === 'year') from = R.schoolYearStart(to);
    else from = R.shift(to, -((typeof state.period === 'number' ? state.period : 30) - 1));
    if (R.daysBetween(from, to) >= MAX_RANGE) from = R.shift(to, -(MAX_RANGE - 1));
    return { from: from, to: to, days: R.daysBetween(from, to) + 1 };
  }
  function Failure(kind, status, body) { this.kind = kind; this.status = status; this.body = body || null; }
  // method and body for the POST and DELETE actions (a JSON body of at most 4 KB).
  function request(path, token, method, body) {
    var init = { method: method || 'GET', headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', credentials: 'omit' };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    return fetch(api + path, init)
      .catch(function () { throw new Failure('network'); })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (json) {
          if (res.status === 401) throw new Failure('wrong', 401);
          // 404 is "the password was never set", or a server without this endpoint.
          if (res.status === 404) throw new Failure(json && json.error === 'admin password not set' ? 'notSet' : 'missing', 404, json);
          if (res.status === 429) throw new Failure('busy', 429, json);
          if (res.status === 503 && json && json.error === 'updating') throw new Failure('updating', 503, json);
          if (!res.ok || !json) throw new Failure('server', res.status, json);
          // Every answer of the updated server carries the school's clock.
          if (json.clock && typeof json.clock === 'object') setClock(json.clock);
          return json;
        });
      });
  }
  // One page of a research file (GET /v1/admin/export): { text, next, rows }, its lines
  // without a header and the cursor of the next page (null on the last one). Errors as for
  // request(); 429 carries the guard's answer ({ error: 'reads', until }).
  function requestPage(path, token) {
    return fetch(api + path, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', credentials: 'omit' })
      .catch(function () { throw new Failure('network'); })
      .then(function (res) {
        if (res.ok) {
          return res.text().then(function (text) {
            return { text: text, next: res.headers.get('X-Next') || null, rows: Number(res.headers.get('X-Rows')) || 0 };
          });
        }
        return res.json().catch(function () { return null; }).then(function (json) {
          if (res.status === 401) throw new Failure('wrong', 401);
          if (res.status === 404) throw new Failure(json && json.error === 'admin password not set' ? 'notSet' : 'missing', 404, json);
          if (res.status === 429) throw new Failure('busy', 429, json);
          if (res.status === 503 && json && json.error === 'updating') throw new Failure('updating', 503, json);
          throw new Failure('server', res.status, json);
        });
      });
  }
  function failureText(f) {
    var T = t();
    if (f && f.kind === 'network') return T.errNetwork;
    if (f && f.kind === 'missing') return T.oldServer;
    if (f && f.kind === 'demoMissing') return T.demoMissing;
    if (f && f.kind === 'updating') return T.errUpdating;
    if (f && f.kind === 'busy') return f.body && f.body.error === 'reads' ? T.errReads(f.body.until || '') : f.body && f.body.error === 'writes' ? T.errWrites : T.errBusy;
    if (f && f.kind === 'wrong') return T.errExpired;
    return T.errServer(f && f.status || '?');
  }

  // The admin endpoints by name: their query in a fixed order.
  function query(name, q) {
    var r = q.range || range(), parts = [];
    var put = function (k, v) { if (v !== undefined && v !== null && v !== '') parts.push(k + '=' + encodeURIComponent(v)); };
    if (name === 'game') put('slug', q.slug);
    if (name !== 'live' && name !== 'settings') { put('from', r.from); put('to', r.to); }
    if (name === 'stats') put('metrics', q.metrics.join(','));
    if (name === 'stats') put('slug', q.slug);
    return '/v1/admin/' + name + (parts.length ? '?' + parts.join('&') : '');
  }
  // Demo mode: the bundled answers (demo/, written by make-demo.mjs from the real
  // server), fetched once each; the metric and game filters the server would apply are
  // applied here.
  function demoFile(name, q) {
    var p = DEMO_PERIODS.indexOf(state.period) >= 0 ? state.period : 30;
    if (name === 'kpis' || name === 'stats') return name + '-' + p + '.json';
    if (name === 'pcs') return 'pcs-30.json';
    if (name === 'game') return 'game-' + q.slug + '.json';
    return name + '.json';
  }
  function demoGet(name, q) {
    var file = 'demo/' + demoFile(name, q);
    var promise = state.demoCache[file] || (state.demoCache[file] = fetch(file, { cache: 'no-cache' }).then(function (res) {
      if (res.status === 404 && name === 'game') throw new Failure('demoMissing', 404);
      if (!res.ok) throw new Failure('server', res.status);
      return res.json();
    }).catch(function (e) { delete state.demoCache[file]; throw e instanceof Failure ? e : new Failure('network'); }));
    return promise.then(function (json) {
      if (json.clock && typeof json.clock === 'object') setClock(json.clock);
      if (name === 'stats') {
        var cols = json.columns, mi = cols.indexOf('metric'), si = cols.indexOf('slug');
        return Object.assign({}, json, { rows: json.rows.filter(function (r) {
          return q.metrics.indexOf(r[mi]) >= 0 && (q.slug == null || r[si] === q.slug);
        }) });
      }
      return json;
    });
  }
  // One request per address and generation: the sections of a tab share it, and a
  // new generation (a tab opened, a filter changed, Refresh) asks again.
  function get(name, q) {
    q = q || {};
    var url = query(name, q), hit = state.cache[url];
    if (hit && hit.gen === state.gen) return hit.promise;
    var token = state.token;
    var asked = state.demo ? demoGet(name, q) : request(url, token);
    var promise = asked.then(function (json) {
      if (!state.demo && token !== state.token) throw new Failure('stale');
      return json;
    });
    state.cache[url] = { gen: state.gen, promise: promise };
    promise.catch(function () { if (state.cache[url] && state.cache[url].promise === promise) delete state.cache[url]; });
    return promise;
  }
  // On-demand per-build drilldown loader (live /v1/admin/build or demo/build-<short7>.json).
  function getBuild(build, compare) {
    var r = range();
    var url = state.demo
      ? 'demo/build-' + encodeURIComponent(String(build || '').slice(0, 7)) + '.json'
      : '/v1/admin/build?k=' + encodeURIComponent(build) + '&from=' + encodeURIComponent(r.from) + '&to=' + encodeURIComponent(r.to) +
        (compare ? '&compare=' + encodeURIComponent(compare) : '');
    var hit = state.cache[url];
    if (hit && hit.gen === state.gen) return hit.promise;
    var token = state.token;
    var asked = state.demo
      ? fetch(url, { cache: 'no-cache' }).then(function (res) {
          if (res.status === 404) throw new Failure('demoMissing', 404);
          if (!res.ok) throw new Failure('server', res.status);
          return res.json();
        }).catch(function (e) { throw e instanceof Failure ? e : new Failure('network'); })
      : request(url, token);
    var promise = asked.then(function (json) {
      if (!state.demo && token !== state.token) throw new Failure('stale');
      return json;
    });
    state.cache[url] = { gen: state.gen, promise: promise };
    promise.catch(function () { if (state.cache[url] && state.cache[url].promise === promise) delete state.cache[url]; });
    return promise;
  }
  // On-demand per-game device-tier & Light Mode loader (live /v1/admin/game?by=device or demo/game-device-<slug>.json).
  function getGameDevices(slug) {
    var r = range();
    var url = state.demo
      ? 'demo/game-device-' + encodeURIComponent(slug) + '.json'
      : '/v1/admin/game?slug=' + encodeURIComponent(slug) + '&from=' + encodeURIComponent(r.from) + '&to=' + encodeURIComponent(r.to) + '&by=device';
    var hit = state.cache[url];
    if (hit && hit.gen === state.gen) return hit.promise;
    var token = state.token;
    var asked = state.demo
      ? fetch(url, { cache: 'no-cache' }).then(function (res) {
          if (res.status === 404) throw new Failure('demoMissing', 404);
          if (!res.ok) throw new Failure('server', res.status);
          return res.json();
        }).catch(function (e) { throw e instanceof Failure ? e : new Failure('network'); })
      : request(url, token);
    var promise = asked.then(function (json) {
      if (!state.demo && token !== state.token) throw new Failure('stale');
      return json;
    });
    state.cache[url] = { gen: state.gen, promise: promise };
    promise.catch(function () { if (state.cache[url] && state.cache[url].promise === promise) delete state.cache[url]; });
    return promise;
  }
  // A part a section can do without: resolves to { failed } instead of rejecting.
  function part(promise) {
    return promise.then(function (json) { return json; }, function (f) {
      if (f && f.kind === 'wrong') throw f;
      return { failed: f instanceof Failure ? f : new Failure('server') };
    });
  }
  var failed = function (x) { return !x || !!x.failed; };

  // Lazy script loader for heavy tab-only bundles (dictionary.js, zip.js, export.js on #/data).
  var scriptPromises = {};
  function loadScript(src) {
    if (scriptPromises[src]) return scriptPromises[src];
    scriptPromises[src] = new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = src;
      el.onload = function () { resolve(); };
      el.onerror = function () { delete scriptPromises[src]; reject(new Failure('network')); };
      document.head.appendChild(el);
    });
    return scriptPromises[src];
  }
  function loadScripts(urls) {
    return urls.reduce(function (p, src) { return p.then(function () { return loadScript(src); }); }, Promise.resolve());
  }

  // ---- the school's clock ------------------------------------------------------------
  function setClock(clock) {
    var old = state.clock && JSON.stringify(state.clock);
    state.clock = { tz: String(clock.tz || ''), source: String(clock.source || 'none'), offsetMin: Number(clock.offsetMin) || 0,
      today: String(clock.today || '') };
    var next = JSON.stringify(state.clock);
    if (!state.demo) save(KEY.clock, next);
    if (old !== next) {
      if (state.clockOpen) updateClockText();
      else renderClock();
    }
  }
  function updateClockText() {
    var el = $('clockText'), c = state.clock;
    if (!el || !c) return;
    el.textContent = t().clockNote(c.tz, offsetText(c.offsetMin), c.source, c.source === 'none' ? '' : schoolTime(c), zonePcs(c.tz));
  }
  function renderQuota() {
    var box = $('quotaNotice');
    if (!box) return;
    box.textContent = '';
    box.className = 'notice quota-notice';
    var s = state.settings;
    if (!s || state.demo) { box.hidden = true; return; }
    var T = t(), u = s.usage || {}, st = s.storage || {}, msgs = [], critical = false;
    var wLimit = u.writesLimit || 1e5, rLimit = u.readsLimit || 5e6, sLimit = st.limit || 5e8;
    if ((u.writes || 0) > 70000) { critical = true; msgs.push(T.quotaIngestPaused(I.pct(u.writes / wLimit))); }
    else if ((u.writes || 0) > 60000) msgs.push(T.quotaWritesHigh(I.pct(u.writes / wLimit)));
    if ((u.reads || 0) > 3500000) {
      if ((u.reads || 0) >= 4200000) critical = true;
      msgs.push(T.quotaReadsHigh(I.pct(u.reads / rLimit)));
    }
    if ((st.bytes || 0) > 400000000) {
      if ((st.bytes || 0) >= 425000000) critical = true;
      msgs.push(T.quotaStorageHigh(I.int(st.bytes / 1e6), I.int(sLimit / 1e6)));
    }
    box.hidden = !msgs.length;
    if (!msgs.length) return;
    if (critical) box.classList.add('is-critical');
    msgs.forEach(function (m) { h('p', null, box, m); });
  }
  function applySettings(settings) {
    var prevToday = today();
    state.settings = settings;
    if (settings && settings.clock) setClock(settings.clock);
    renderQuota();
    refreshActiveAlerts();
    renderFilters();
    if (state.clockOpen) updateClockText();
    else renderClock();
    var token = state.token, zone = browserZone();
    if (!state.demo && state.clock && state.clock.source === 'none' && !state.clockPosted && zone) {
      state.clockPosted = true;
      request('/v1/admin/settings', token, 'POST', { tz: zone, source: 'dashboard' }).then(function (next) {
        if (token !== state.token) return;
        var before = today();
        state.settings = next;
        if (next && next.clock) setClock(next.clock);
        renderQuota();
        refreshActiveAlerts();
        renderFilters();
        if (state.clockOpen) updateClockText();
        else renderClock();
        if (today() !== before) { refreshView(); return; }
        var v = state.views && state.views.data;
        if (v && v.data) {
          v.data.settings = next;
          v.json = JSON.stringify(v.data);
          if (state.route.tab === 'data') renderView();
        }
      }).catch(function () { /* ignore: settings stay on current clock */ });
    }
    if (!state.demo && today() !== prevToday) refreshView();
  }
  function browserZone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
  }
  // GET /v1/admin/settings; once a page, while nothing knows the school's clock, this
  // browser's zone is offered as a first guess (the PCs' own zone replaces it later).
  function loadSettings() {
    var token = state.token;
    var promise = state.demo ? demoGet('settings', {}) : request('/v1/admin/settings', token);
    return promise.then(function (settings) {
      if (!state.demo && token !== state.token) return;
      state.settings = settings;
      if (settings.clock) setClock(settings.clock);
      var zone = browserZone();
      if (!state.demo && state.clock && state.clock.source === 'none' && !state.clockPosted && zone) {
        state.clockPosted = true;
        return request('/v1/admin/settings', token, 'POST', { tz: zone, source: 'dashboard' }).then(function (next) {
          if (token !== state.token) return;
          state.settings = next;
          if (next.clock) setClock(next.clock);
        });
      }
    }).catch(function (f) {
      if (f && f.kind === 'wrong') signOut('expired');
      // An older server has no settings: days stay in UTC.
    }).then(function () {
      renderQuota();
      refreshActiveAlerts();
      if (state.clockOpen) updateClockText();
      else renderClock();
    });
  }
  function offsetText(min) {
    var m = Math.abs(min), sign = min < 0 ? '-' : '+';
    return 'UTC' + (m ? sign + Math.floor(m / 60) + (m % 60 ? ':' + String(m % 60).padStart(2, '0') : '') : '');
  }
  // The school's time now, for the clock line (pinned in demo mode when settings.clock.now is present).
  function schoolTime(clock) {
    var pinned = state.demo && state.settings && state.settings.clock && state.settings.clock.now;
    if (typeof pinned === 'string' && /^\d\d:\d\d$/.test(pinned)) return pinned;
    try {
      return new Intl.DateTimeFormat('en-GB', { timeZone: clock.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
    } catch (e) {
      return new Date(Date.now() + clock.offsetMin * 60000).toISOString().slice(11, 16);
    }
  }
  function detectedZones() {
    var list = state.settings && state.settings.clock && state.settings.clock.detected;
    return (Array.isArray(list) ? list : []).filter(function (d) { return d && typeof d.tz === 'string' && d.tz; });
  }
  function zonePcs(tz) {
    var hit = detectedZones().filter(function (d) { return d.tz === tz; })[0];
    return hit ? Number(hit.pcs) || 0 : 0;
  }
  function renderClock() { keepFocus(drawClock); }
  function drawClock() {
    var box = $('clockLine');
    if (!box) return;
    var T = t(), c = state.clock;
    box.textContent = '';
    if (!c) { box.hidden = true; return; }
    box.hidden = false;
    var line = h('p', { class: 'clock-text' }, box);
    h('span', { id: 'clockText' }, line, T.clockNote(c.tz, offsetText(c.offsetMin), c.source, c.source === 'none' ? '' : schoolTime(c), zonePcs(c.tz)));
    if (!state.demo) {
      var b = h('button', { type: 'button', class: 'btn-link', id: 'clockChange', 'aria-expanded': String(state.clockOpen),
        'aria-controls': 'clockPanel', 'data-focus': 'clock:change' }, line, T.clockChange);
      b.addEventListener('click', function () { state.clockOpen = !state.clockOpen; state.clockNotice = null; renderClock(); });
    }
    var rebuild = state.settings && state.settings.rebuild;
    if (rebuild && Number(rebuild.pending) > 0) {
      h('p', { class: 'clock-note', role: 'status' }, box, T.rebuildProgress(Number(rebuild.done) || 0, (Number(rebuild.done) || 0) + Number(rebuild.pending), state.zoneMoved));
    } else if (state.clockNotice) h('p', { class: 'clock-note', role: 'status' }, box, state.clockNotice);
    if (state.clockOpen && !state.demo) zonePicker(box, 'clockPanel', function () { state.clockOpen = false; renderClock(); if ($('clockChange')) $('clockChange').focus(); });
  }
  // The zones the PCs report (with their PC counts), this browser's, then every zone.
  function zonePicker(box, id, onCancel) {
    var T = t(), current = state.clock && state.clock.tz;
    var panel = h('div', { class: 'clock-panel', id: id, role: 'group', 'aria-labelledby': id + 'Title' }, box);
    h('h2', { class: 'clock-title', id: id + 'Title' }, panel, T.clockTitle);
    h('p', { class: 'note' }, panel, T.clockIntro);
    var choices = detectedZones().map(function (d) { return { tz: d.tz, note: T.clockPcs(Number(d.pcs) || 0) }; });
    var mine = browserZone();
    if (mine && !choices.some(function (c) { return c.tz === mine; })) choices.push({ tz: mine, note: T.clockBrowser });
    if (choices.length) {
      h('p', { class: 'clock-sub' }, panel, T.clockReported);
      var list = h('div', { class: 'clock-choices' }, panel);
      choices.forEach(function (c) {
        var b = h('button', { type: 'button', class: 'btn-quiet clock-choice', 'aria-pressed': String(c.tz === current), 'data-tz': c.tz,
          'data-focus': id + ':' + c.tz }, list);
        h('span', { class: 'clock-zone', dir: 'ltr' }, b, c.tz);
        h('span', { class: 'clock-pcs' }, b, c.note);
        b.addEventListener('click', function () { chooseZone(c.tz); });
      });
    }
    var zones = [];
    try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) { /* an older browser: the list above only */ }
    if (zones.length) {
      var row = h('div', { class: 'clock-all' }, panel);
      h('label', { for: id + 'Select' }, row, T.clockAll);
      var select = h('select', { id: id + 'Select', class: 'clock-select', dir: 'ltr', 'data-focus': id + ':select' }, row);
      (zones.indexOf('UTC') < 0 ? ['UTC'].concat(zones) : zones).forEach(function (z) { h('option', { value: z, selected: z === current }, select, z); });
      var use = h('button', { type: 'button', class: 'btn-quiet clock-use', 'data-focus': id + ':use' }, row, T.clockUse);
      use.addEventListener('click', function () { chooseZone(select.value); });
    }
    if (onCancel) h('button', { type: 'button', class: 'btn-link', 'data-focus': id + ':cancel' }, panel, T.clockCancel).addEventListener('click', onCancel);
    return panel;
  }
  // One click: the owner's choice (POST settings { tz }), never changed automatically.
  function chooseZone(tz) { postSettings({ tz: tz }, t().clockSaved); }
  function postSettings(body, done) {
    var token = state.token;
    return request('/v1/admin/settings', token, 'POST', body).then(function (settings) {
      if (token !== state.token) return;
      state.settings = settings;
      if (settings.clock) setClock(settings.clock);
      // Past days now move to the new clock (the progress line says so).
      if (body.tz) state.zoneMoved = true;
      state.clockOpen = false;
      state.clockNotice = done;
      renderClock();
      refreshView();
    }, function (f) {
      if (f && f.kind === 'wrong') { signOut('expired'); return; }
      state.clockNotice = f && f.kind === 'busy' ? failureText(f) : t().clockFailed;
      renderClock();
    });
  }

  // ---- the router -------------------------------------------------------------------
  function parseRoute(hash) {
    var m = /^#\/([a-z]+)(?:\/([^/?#]+))?$/.exec(hash || '');
    if (!m) return null;
    var arg = '';
    try { arg = m[2] ? decodeURIComponent(m[2]) : ''; } catch (e) { return null; }
    if (m[1] === 'game') return SLUG_RE.test(arg) ? { tab: 'game', arg: arg, parent: 'games' } : null;
    return TABS.indexOf(m[1]) >= 0 && !arg ? { tab: m[1], arg: '', parent: m[1] } : null;
  }
  function routeKey(r) { return r.tab + (r.arg ? '/' + r.arg : ''); }
  function hashOf(r) { return '#/' + r.tab + (r.arg ? '/' + encodeURIComponent(r.arg) : ''); }
  function readRoute() {
    var r = parseRoute(location.hash);
    if (!r) {
      var stored = load(KEY.tab);
      r = { tab: TABS.indexOf(stored) >= 0 ? stored : 'overview', arg: '', parent: '' };
      r.parent = r.tab;
      if (location.hash !== hashOf(r)) history.replaceState(null, '', location.pathname + location.search + hashOf(r));
    }
    return r;
  }
  window.addEventListener('hashchange', function () {
    if ($('dash').hidden) return;
    var r = readRoute();
    if (routeKey(r) === routeKey(state.route)) return;
    state.route = r;
    if (r.tab === r.parent) save(KEY.tab, r.tab);
    C.hideTip();
    renderTabs();
    renderFilters();
    refreshView({ top: true, keepCache: true });
    if (r.tab === 'overview' && (!state.liveAt || Date.now() - state.liveAt > LIVE_EVERY_MS)) refreshLive();
  });
  function renderTabs() { keepFocus(drawTabs); }
  function drawTabs() {
    var T = t(), nav = $('tabs');
    nav.textContent = '';
    nav.setAttribute('aria-label', T.tabsLabel);
    var ul = h('ul', { class: 'tab-list' }, nav);
    TABS.forEach(function (tab) {
      var li = h('li', null, ul);
      var a = h('a', { href: '#/' + tab, class: 'tab', 'data-tab': tab, 'data-focus': 'tab:' + tab,
        'aria-current': state.route.parent === tab ? 'page' : null }, li, T.tabs[tab]);
      a.addEventListener('click', function () { if (state.route.tab !== tab) return; refreshView(); });
    });
  }

  // ---- loading a view -------------------------------------------------------------------
  // The current tab's data, then its page; a newer request wins. An unchanged answer
  // (the 5-minute refresh, mostly) keeps the page, its focus and scroll.
  function tabOf(r) { return r.tab === 'overview' ? OVERVIEW : TABS_IMPL[r.tab]; }
  function refreshView(opts) {
    var o = opts || {};
    if (!o.keepCache) {
      // A new generation asks again; the answers of older ones are no longer needed.
      state.gen++;
      Object.keys(state.cache).forEach(function (url) { if (state.cache[url].gen < state.gen) delete state.cache[url]; });
    }
    var route = state.route, key = routeKey(route), seq = ++state.seq, tab = tabOf(route);
    if (!tab) return Promise.resolve();
    state.loading = true;
    $('dash').classList.add('is-loading');
    $('dash').setAttribute('aria-busy', 'true');
    var before = state.views[key];
    if (!before || o.top) { drawView(o.top); }
    return Promise.resolve().then(function () { return tab.load(ctx); }).then(function (data) {
      if (seq !== state.seq) return;
      var json = JSON.stringify(data), view = state.views[key];
      var same = !!view && view.json === json && !state.notice && view.lang === state.lang && !o.redraw;
      state.views[key] = { data: data, json: json, at: new Date(), lang: state.lang, range: range() };
      state.viewAt = new Date(); state.notice = null;
      if (same && !o.top) { renderNotice(); return; }
      drawView(o.top);
    }, function (f) {
      if (seq !== state.seq) return;
      if (f && (f.kind === 'wrong' || f.kind === 'notSet')) { signOut(f.kind === 'wrong' ? 'expired' : 'notSet'); return; }
      if (f && f.kind === 'stale') return;
      if (o.rollback && state.views[key]) {
        state.period = o.rollback.period;
        state.custom = o.rollback.custom;
        savePeriod();
        renderFilters();
      }
      state.notice = failureText(f);
      if (!state.views[key]) drawView(); else { renderNotice(); renderRange(); }
    }).then(function () {
      if (seq !== state.seq) return;
      state.loading = false;
      $('dash').classList.remove('is-loading');
      $('dash').removeAttribute('aria-busy');
    });
  }
  function renderView() { keepFocus(function () { drawView(false); }); }
  function drawView(toTop) {
    var T = t(), route = state.route, view = state.views[routeKey(route)], box = $('view'), scrollY = window.scrollY;
    clearView();
    renderNotice();
    renderRange();
    box.setAttribute('data-route', route.tab);
    var tab = tabOf(route);
    if (!view) { note(box, state.notice || T.loading, state.notice ? 'empty' : null); return; }
    var cut = cutover();
    if (cut) note(box, T.cutoverTop(dayText(cut.factsSince, { day: 'numeric', month: 'short', year: 'numeric' })), 'cutover');
    tab.render(ctx, box, view.data);
    renderFooter();
    redrawCharts();
    if (toTop) window.scrollTo(window.scrollX, 0);
    else if (window.scrollY !== scrollY) window.scrollTo(window.scrollX, scrollY);
  }
  function clearView() {
    drawers = [];
    $('view').textContent = '';
    C.hideTip();
  }
  function renderRange() {
    var T = t(), v = state.views[routeKey(state.route)], r = (v && v.range) || range();
    $('rangeText').textContent = r.from === r.to ? T.rangeOne(dayText(r.from, { day: 'numeric', month: 'long', year: 'numeric' }))
      : T.range(dayText(r.from, { day: 'numeric', month: 'short' }), dayText(r.to, { day: 'numeric', month: 'short', year: 'numeric' }));
  }
  // The footer: what is collected, the day the school's clock began, last night's charts.
  function renderFooter() {
    var T = t(), box = $('footNotes'), r = range(), kpis = viewKpis();
    box.textContent = '';
    var legacy = kpis && kpis.range && R.isDay(kpis.range.legacyUntil) ? kpis.range.legacyUntil : null;
    if (legacy && r.from <= legacy) h('p', null, box, T.cutoverNote(dayText(R.shift(legacy, 1), { day: 'numeric', month: 'short', year: 'numeric' })));
    if (tabOf(state.route).nightly) h('p', null, box, T.nightlyNote);
  }
  function viewKpis() {
    var v = state.views[routeKey(state.route)];
    return v && v.data && v.data.kpis && !v.data.kpis.failed ? v.data.kpis : null;
  }
  // The update day, when the period reaches back before it: { legacyUntil, factsSince }, or
  // null. Up to legacyUntil the server kept milestone 2's daily totals only; the hours, the
  // levels and the game and stats answers start at factsSince.
  function cutover() {
    var r = range(), k = viewKpis(), c = state.settings && state.settings.clock;
    var src = [k && k.range, c].filter(function (x) { return x && R.isDay(x.legacyUntil); })[0];
    if (!src || r.from > src.legacyUntil) return null;
    return { legacyUntil: src.legacyUntil, factsSince: R.isDay(src.factsSince) ? src.factsSince : R.shift(src.legacyUntil, 1) };
  }

  // An answer for a password that was signed out meanwhile is ignored.
  function refreshLive() {
    var token = state.token;
    return (state.demo ? demoGet('live', {}) : request('/v1/admin/live', token)).then(function (live) {
      if (token !== state.token) return;
      state.live = live; state.liveAt = new Date();
      renderLive();
      if (state.clockOpen) updateClockText();
      else renderClock();
      // While past days move to a new clock, the progress line follows it.
      if (state.settings && state.settings.rebuild && Number(state.settings.rebuild.pending) > 0) loadSettings();
    }, function (f) {
      if (token === state.token && !state.demo && f && f.kind === 'wrong') signOut('expired');
    });
  }

  // The Overview's own refresh: its numbers (the KPIs) again, the rest of the page as it was.
  function refreshTiles() {
    Object.keys(state.cache).forEach(function (url) { if (url.indexOf('/v1/admin/kpis') === 0) delete state.cache[url]; });
    return refreshView({ keepCache: true });
  }
  // Timers pause while the page is hidden and catch up when it comes back; /live polls on Overview only.
  var timers = [];
  function startTimers() {
    stopTimers();
    timers.push(setInterval(function () { if (!document.hidden && state.route.tab === 'overview') refreshTiles(); }, KPI_EVERY_MS));
    timers.push(setInterval(function () { if (!document.hidden && state.route.tab === 'overview') refreshLive(); }, LIVE_EVERY_MS));
  }
  function stopTimers() { timers.forEach(clearInterval); timers = []; }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden || !timers.length) return;
    if (state.route.tab === 'overview' && (!state.viewAt || Date.now() - state.viewAt > KPI_EVERY_MS)) refreshTiles();
    if (state.route.tab === 'overview' && (!state.liveAt || Date.now() - state.liveAt > LIVE_EVERY_MS)) refreshLive();
  });

  // ---- sign in ------------------------------------------------------------------------
  // error: null, or { kind: 'wrong' | 'expired' | 'notSet' | 'network' | 'busy' | 'server', status }
  function showSignIn(error) {
    stopTimers();
    state.signinError = error || null;
    $('signin').hidden = false;
    $('dash').hidden = true;
    $('signOutBtn').hidden = true;
    $('demoBanner').hidden = true;
    renderSignInError();
    setTimeout(function () { $('password').focus(); }, 0);
  }
  function renderSignInError() {
    var T = t(), box = $('signinError'), error = state.signinError;
    box.textContent = '';
    box.hidden = !error;
    if (!error) return;
    if (error.kind === 'notSet') {
      h('p', { class: 'error-title' }, box, T.errNotSetTitle);
      var ol = h('ol', null, box);
      T.errNotSetSteps.forEach(function (step) { h('li', null, ol, step); });
      h('p', null, box, T.errNotSetSelf);
    } else {
      h('p', { class: 'error-title' }, box, error.kind === 'wrong' ? T.errWrong : error.kind === 'expired' ? T.errExpired : failureText(error));
    }
  }
  function signOut(reason) {
    if (TABS_IMPL.data && TABS_IMPL.data.reset) TABS_IMPL.data.reset();
    state.token = null; state.live = null; state.viewAt = null; state.seq++; state.gen++;
    state.views = {}; state.cache = {};
    state.clock = null; state.settings = null; state.clockPosted = false; state.clockOpen = false; state.clockNotice = null; state.zoneMoved = false;
    save(KEY.token, null);
    save(KEY.clock, null);
    renderQuota();
    clearView();
    showSignIn(reason ? { kind: reason } : null);
  }
  function showDash(haveLive) {
    $('signin').hidden = true;
    $('dash').hidden = false;
    $('signOutBtn').hidden = state.demo;
    $('demoBanner').hidden = !state.demo;
    state.route = readRoute();
    // Demo mode has the sample periods only.
    if (state.demo && DEMO_PERIODS.indexOf(state.period) < 0) state.period = 30;
    renderTabs();
    renderFilters();
    renderClock();
    renderQuota();
    // Fetch settings and the active tab in parallel (Data tab already loads settings itself).
    var startDay = today();
    refreshView();
    if (state.route.tab !== 'data') {
      loadSettings().then(function () {
        renderFilters();
        if (!state.demo && today() !== startDay) refreshView();
      });
    }
    if (!haveLive && state.route.tab === 'overview') refreshLive();
    startTimers();
  }
  $('signinForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var token = $('password').value.trim(), button = $('signinBtn'), T = t();
    if (!token) { $('password').focus(); return; }
    button.disabled = true;
    button.textContent = T.checking;
    $('signinError').hidden = true;
    request('/v1/admin/live', token).then(function (live) {
      state.token = token; state.live = live; state.liveAt = new Date();
      save(KEY.token, token);
      $('password').value = '';
      showDash(true);
    }, function (f) {
      showSignIn(f instanceof Failure ? f : { kind: 'network' });
    }).then(function () {
      button.disabled = false;
      button.textContent = t().signInButton;
    });
  });
  $('pwToggle').addEventListener('click', function () {
    var pw = $('password');
    pw.type = pw.type === 'password' ? 'text' : 'password';
    $('pwToggle').setAttribute('aria-pressed', String(pw.type === 'text'));
    applyLang();
  });
  $('signOutBtn').addEventListener('click', function () { signOut(); });
  $('langBtn').addEventListener('click', function () {
    state.lang = state.lang === 'ar' ? 'en' : 'ar';
    save(KEY.lang, state.lang);
    applyLang();
    renderSignInError();
    if ($('dash').hidden) return;
    renderTabs();
    renderFilters();
    renderClock();
    renderQuota();
    renderView();
  });
  $('themeBtn').addEventListener('click', function () {
    state.theme = isDark() ? 'light' : 'dark';
    save(KEY.theme, state.theme);
    applyTheme();
  });
  if (media && media.addEventListener) media.addEventListener('change', applyTheme);

  // A redrawn control keeps the keyboard focus: the new button with the same data-focus
  // key takes it back, so a keyboard user is not sent to the top of the page.
  function keepFocus(draw) {
    var active = document.activeElement, key = active && active.getAttribute && active.getAttribute('data-focus');
    draw();
    if (!key || document.activeElement === active) return;
    var next = document.querySelector('[data-focus="' + CSS.escape(key) + '"]');
    if (next) next.focus({ preventScroll: true });
  }

  // ---- filters ---------------------------------------------------------------------
  function segmented(host, label, items, current, onPick) {
    host.textContent = '';
    h('span', { class: 'filter-label', id: host.id + 'Label' }, host, label);
    var group = h('div', { class: 'seg', role: 'group', 'aria-labelledby': host.id + 'Label' }, host);
    items.forEach(function (item) {
      var b = h('button', { type: 'button', 'aria-pressed': String(item.value === current), 'data-value': String(item.value),
        'data-focus': host.id + ':' + item.value }, group, item.text);
      b.addEventListener('click', function () { if (item.value !== current || item.value === 'custom') onPick(item.value); });
    });
    return group;
  }
  function changed(rollback) {
    var cur = routeKey(state.route);
    Object.keys(state.views).forEach(function (k) { if (k !== cur) delete state.views[k]; });
    renderFilters();
    refreshView(rollback ? { rollback: rollback } : null);
  }
  function renderFilters() { keepFocus(drawFilters); }
  function drawFilters() {
    var T = t(), periods = state.demo ? DEMO_PERIODS : PERIODS;
    var pf = $('periodFilter');
    segmented(pf, T.period, periods.map(function (p) {
      return { value: p, text: p === 1 ? T.today : p === 'year' ? T.schoolYear : p === 'custom' ? T.customPeriod : T.days(p) };
    }), state.customOpen ? 'custom' : state.period, function (p) {
      if (p === 'custom') {
        state.customOpen = !state.customOpen;
        state.customError = null;
        renderFilters();
        var from = $('customFrom');
        if (state.customOpen && from) from.focus();
        return;
      }
      var prev = { period: state.period, custom: state.custom ? { from: state.custom.from, to: state.custom.to } : null };
      state.period = p; state.customOpen = false; state.customError = null; savePeriod(); changed(prev);
    });
    drawCustom();
    drawPicker();
    renderStatus();
  }
  // Custom: two dates on the school's clock, at most 366 days, none after today.
  function drawCustom() {
    var T = t(), box = $('customRange');
    box.textContent = '';
    box.hidden = !state.customOpen;
    if (box.hidden) return;
    var c = state.custom || range();
    var form = h('form', { class: 'custom-form', novalidate: true }, box);
    var field = function (id, label, value) {
      var wrap = h('span', { class: 'field' }, form);
      h('label', { for: id }, wrap, label);
      return h('input', { id: id, type: 'date', value: value, max: today(), required: true, 'data-focus': 'custom:' + id }, wrap);
    };
    var from = field('customFrom', T.customFrom, c.from), to = field('customTo', T.customTo, c.to);
    h('button', { type: 'submit', class: 'btn-quiet', 'data-focus': 'custom:show' }, form, T.customShow);
    if (state.customError) h('p', { class: 'field-error', role: 'alert' }, box, state.customError);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var a = from.value, b = to.value;
      state.customError = !R.isDay(a) || !R.isDay(b) ? T.customBad : a > b ? T.customOrder : R.daysBetween(a, b) >= MAX_RANGE ? T.customLong : b > today() ? T.customFuture : null;
      if (state.customError) { renderFilters(); return; }
      var prev = { period: state.period, custom: state.custom ? { from: state.custom.from, to: state.custom.to } : null };
      state.period = 'custom'; state.custom = { from: a, to: b }; state.customOpen = false; savePeriod(); changed(prev);
    });
  }
  // The game picker (a game's page).
  function drawPicker() {
    var T = t(), box = $('pickFilter'), tab = state.route.tab;
    box.textContent = '';
    box.hidden = tab !== 'game';
    if (box.hidden) return;
    h('label', { class: 'filter-label', for: 'gamePick' }, box, T.gamePick);
    var select = h('select', { id: 'gamePick', class: 'game-pick', 'data-focus': 'gamePick' }, box);
    var current = state.route.arg;
    knownSlugs().forEach(function (slug) { h('option', { value: slug, selected: slug === current }, select, gameName(slug)); });
    if (!own(BUNDLED, current)) h('option', { value: current, selected: true }, select, current);
    select.addEventListener('change', function () { location.hash = '#/game/' + encodeURIComponent(select.value); });
  }
  function renderStatus() { keepFocus(drawStatus); }
  function drawStatus() {
    var T = t(), box = $('status');
    box.textContent = '';
    if (state.demo) h('span', { class: 'pill' }, box, T.demoTitle);
    if (state.viewAt) h('span', { class: 'updated' }, box, T.updated(timeText(state.viewAt)));
    var b = h('button', { type: 'button', class: 'btn-quiet', id: 'refreshBtn', 'data-focus': 'refresh' }, box, T.refresh);
    b.addEventListener('click', function () {
      refreshView();
      if (state.route.tab === 'overview') refreshLive();
      if (!state.demo && state.route.tab !== 'data') loadSettings();
    });
  }
  function renderNotice() {
    var box = $('notice');
    box.hidden = !state.notice;
    box.textContent = state.notice && state.viewAt ? t().staleNote(state.notice, timeText(state.viewAt)) : state.notice || '';
    renderStatus();
  }

  // ---- cards and small pieces ---------------------------------------------------------
  // A card with a title, a short explanation and a chart/table switch.
  // Without a title the card belongs to its section's heading.
  function card(parent, id, title, sub, withTable) {
    var T = t();
    var root = h('figure', { class: 'card', id: id }, parent);
    var head = h('div', { class: 'card-head' }, root);
    var titles = h('div', { class: 'card-titles' }, head);
    if (title) h('h3', { class: 'card-title', id: id + '-title' }, titles, title);
    else if (parent.getAttribute('aria-labelledby')) root.setAttribute('aria-labelledby', parent.getAttribute('aria-labelledby'));
    if (sub) h('p', { class: 'card-sub' }, titles, sub);
    var tools = h('div', { class: 'card-tools' }, head);
    var body = h('div', { class: 'card-body' }, root);
    var chart = h('div', { class: 'chart-host' }, body);
    var tableHost = h('div', { class: 'table-host', hidden: true }, body);
    var foot = h('figcaption', { class: 'card-foot' }, root);
    var out = { root: root, chart: chart, table: tableHost, foot: foot, body: body, head: head, tools: tools };
    if (withTable) {
      var on = !!state.tables[id];
      var b = h('button', { type: 'button', class: 'btn-quiet table-toggle', 'aria-pressed': String(on), 'aria-controls': id + '-body',
        'data-focus': 'table:' + id }, tools, on ? T.showChart : T.showTable);
      body.id = id + '-body';
      chart.hidden = on; tableHost.hidden = !on;
      b.addEventListener('click', function () {
        state.tables[id] = !state.tables[id];
        var now = !!state.tables[id];
        b.textContent = now ? t().showChart : t().showTable;
        b.setAttribute('aria-pressed', String(now));
        chart.hidden = now; tableHost.hidden = !now;
        C.hideTip();
        if (!now) redrawCharts(chart);
      });
    }
    return out;
  }
  // A small switch in a card's head (minutes or opens, a measure); redraws the view.
  function choice(parent, id, items, fallback, label) {
    var current = state.choice[id] && items.some(function (i) { return i.value === state.choice[id]; }) ? state.choice[id] : fallback;
    var group = h('div', { class: 'seg seg-small', role: 'group', 'aria-label': label || null }, parent);
    items.forEach(function (item) {
      var b = h('button', { type: 'button', 'aria-pressed': String(item.value === current), 'data-value': item.value, 'data-focus': 'choice:' + id + ':' + item.value }, group, item.text);
      b.addEventListener('click', function () { if (item.value !== current) { state.choice[id] = item.value; renderView(); } });
    });
    return current;
  }
  // A chart with nothing to show in a period that reaches back before the update says from
  // which day it counts, not that nobody played.
  function note(parent, text, cls) {
    var cut = text === t().noData && cutover();
    if (cut) text = t().noDataSince(dayText(cut.factsSince, { day: 'numeric', month: 'short', year: 'numeric' }));
    return h('p', { class: 'note' + (cls ? ' ' + cls : '') }, parent, text);
  }
  // The small-sample chip: "based on 12 tries" (fewer than 20 tries).
  function chipText(tries, long) { var T = t(); return long ? T.smallTries(tries) : T.smallChipTries(tries); }
  function chip(parent, tries) {
    if (!I.small(tries)) return null;
    return h('span', { class: 'chip', 'data-small': 'true' }, parent, chipText(tries));
  }
  // The chip's text when a mark is small, else null (for bar lists and tooltips).
  function chipFor(tries, long) { return I.small(tries) ? chipText(tries, long) : null; }
  // label(k): "Show all 34 games" by default; limit: the rows shown before (TOP).
  function moreButton(parent, id, total, label, limit) {
    if (total <= (limit || TOP)) return;
    var T = t(), open = !!state.expanded[id];
    var b = h('button', { type: 'button', class: 'btn-quiet more', 'aria-expanded': String(open), 'data-focus': 'more:' + id }, parent, open ? T.showFewer : (label || T.showAll)(total));
    b.addEventListener('click', function () { state.expanded[id] = !open; renderView(); });
  }
  var top = function (id, rows, n) { return state.expanded[id] ? rows : rows.slice(0, n || TOP); };
  // A section: its heading and, when given, a one-line intro.
  function section(parent, id, title, intro) {
    var sec = h('section', { class: 'section', id: id, 'aria-labelledby': id + '-h' }, parent);
    h('h2', { class: 'section-title', id: id + '-h' }, sec, title);
    if (intro) h('p', { class: 'section-intro' }, sec, intro);
    return sec;
  }
  function tile(parent, key, label, value, unit, hint, raw) {
    var el = h('div', { class: 'tile', 'data-key': key, 'data-value': raw == null ? '' : String(raw) }, parent);
    h('div', { class: 'tile-label' }, el, label);
    var v = h('div', { class: 'tile-value' }, el);
    h('span', { class: 'tile-number', dir: C.isNumeric(value) ? 'ltr' : null }, v, value);
    if (unit) h('span', { class: 'tile-unit' }, v, unit);
    var hintNode = h('div', { class: 'tile-hint' }, el, hint);
    return { el: el, value: v, hint: hintNode };
  }
  // A link to a page of the dashboard.
  function link(parent, hash, text, cls) {
    return h('a', { href: hash, class: cls || null }, parent, text);
  }
  // A section whose data an older server does not send (or that failed) says so.
  function missing(parent, x) { note(parent, x && x.failed ? failureText(x.failed) : t().noData, 'empty-part'); }
  var has = function (v) { return typeof v === 'number' && isFinite(v); };

  // Charts are drawn to their card's width once the whole page is laid out (a panel
  // measured before its neighbours exist would be too wide); a resize redraws them.
  // Passing a host container redraws only the charts inside that card (e.g. Show chart).
  var drawers = [];
  function redrawCharts(only) {
    drawers.forEach(function (d) {
      if (!only || !d.host || d.host === only || only.contains(d.host)) d.fn();
    });
  }
  function draw(fn, host) { drawers.push({ fn: fn, host: host || null }); }
  function p95LoadText(ms, open) {
    if (ms == null) return '—';
    var s = secondsText(ms);
    return open ? t().atLeast(s) : s;
  }

  var ICONS = {
    regression: 'M3 7l6 6 4-4 8 8M15 17h6v-6',
    stuck: 'M12 3 2 21h20L12 3Zm0 6v5m0 3v.5', hard: 'M12 3 2 21h20L12 3Zm0 6v5m0 3v.5',
    favourite: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z',
    health: 'M3 5h18v11H3zM8 20h8M12 16v4', returning: 'M4 12a8 8 0 0 1 14-5.3M20 4v4h-4M20 12a8 8 0 0 1-14 5.3M4 20v-4h4',
    trend: 'M3 17l6-6 4 4 8-8M15 7h6v6', easy: 'M5 12l5 5 9-10',
    hearts: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z',
    persist: 'M4 12a8 8 0 0 1 14-5.3M20 4v4h-4', tired: 'M12 7v5l3 2M4 12a8 8 0 1 0 16 0a8 8 0 1 0-16 0',
    peak: 'M4 20V10M10 20V4M16 20v-7M22 20H2', session: 'M12 7v5l3 2M4 12a8 8 0 1 0 16 0a8 8 0 1 0-16 0',
    old: 'M12 8v5m0 3v.5M4 12a8 8 0 1 0 16 0a8 8 0 1 0-16 0', empty: 'M4 12h16', quiet: 'M5 12l5 5 9-10'
  };
  function icon(parent, kind, cls) {
    var svg = C.s('svg', { viewBox: '0 0 24 24', class: 'icon ' + (cls || ''), 'aria-hidden': 'true' }, parent);
    C.s('path', { d: ICONS[kind] || ICONS.empty }, svg);
    return svg;
  }
  // Derive an internal hash deep-link for an insight sentence without modifying I.insights() objects.
  function insightHref(item) {
    if (!item || !item.key) return '';
    var k = String(item.key);
    if (['regression', 'hard', 'easy', 'favourite', 'returning', 'hearts', 'persist'].indexOf(item.kind) >= 0 && SLUG_RE.test(k)) {
      return '#/game/' + encodeURIComponent(k);
    }
    if (item.kind === 'stuck') {
      var stuckSlug = k.split(' ')[0];
      return SLUG_RE.test(stuckSlug) ? '#/game/' + encodeURIComponent(stuckSlug) : '';
    }
    if (item.kind === 'health') {
      if (k.indexOf('device ') === 0) return '#/pcs';
      var hSlug = k.split(' ')[1] || '';
      return SLUG_RE.test(hSlug) ? '#/game/' + encodeURIComponent(hSlug) : '';
    }
    return '';
  }
  // Insight sentences (insights.js), each with its small-sample chip and optional drilldown link.
  function sentences(box, list) {
    var T = t();
    var ol = h('ol', { class: 'insight-list' }, box);
    list.forEach(function (item) {
      var li = h('li', { class: 'insight', 'data-kind': item.kind }, ol);
      icon(li, item.kind);
      var text = h('span', { class: 'insight-text' }, li, item.text);
      if (item.small) { text.appendChild(document.createTextNode(' ')); chip(text, item.tries); }
      var href = insightHref(item);
      if (href) { text.appendChild(document.createTextNode(' ')); link(text, href, T.alertsOpen, 'insight-link'); }
    });
    return ol;
  }

  var VERDICT_ICON = { hard: 'M12 4 3 19h18L12 4Z', easy: 'M12 20 3 5h18L12 20Z', right: 'M5 12.5l4.5 4.5L19 7', few: 'M6 12h.01M12 12h.01M18 12h.01',
    none: 'M6 12h12', missing: 'M6 12h12' };
  // A verdict with its icon and label; an early sign (10-19 tries) says so next to it.
  function verdictText(v, compact) {
    var T = t(), label = compact ? T.verdict[v.code] : T.verdictLong[v.code];
    return v.early ? label + ' · ' + (compact ? T.earlyShort : T.earlySign) : label;
  }
  function verdictNode(parent, v, compact) {
    var T = t(), code = v.code;
    var el = h('span', { class: 'verdict v-' + code + (v.early ? ' is-early' : ''), 'data-verdict': code, 'data-early': v.early ? 'true' : null }, parent);
    var svg = C.s('svg', { viewBox: '0 0 24 24', class: 'verdict-icon', 'aria-hidden': 'true' }, el);
    C.s('path', { d: VERDICT_ICON[code] }, svg);
    var label = h('span', { class: 'verdict-label' }, el, compact ? T.verdict[code] : T.verdictLong[code]);
    if (v.early) h('span', { class: 'verdict-early' }, label, (compact ? T.earlyShort : T.earlySign));
    return el;
  }
  var OUTCOMES = [['won', 'var(--s1)'], ['lost', 'var(--s2)'], ['unfinished', 'var(--s3)'], ['other', 'var(--other)']];
  var ORDINAL = ['var(--o1)', 'var(--o2)', 'var(--o3)', 'var(--o4)'];

  // A heatmap legend: the lowest and highest value, and the empty cell.
  function legendOf(format) {
    var T = t();
    return { low: function (v) { return format(v); }, high: function (v) { return format(v); }, empty: T.none };
  }

  // ---- the toolbox handed to the tab scripts -------------------------------------------
  var ctx = {
    I: I, R: R, C: C, h: h,
    t: t, rtl: rtl, lang: function () { return state.lang; }, state: state,
    get: get, getBuild: getBuild, getGameDevices: getGameDevices, part: part, failed: failed, request: function (path, method, body) { return request(path, state.token, method, body); },
    requestPage: function (path) { return requestPage(path, state.token); }, store: { load: load, save: save },
    loadScripts: loadScripts,
    range: range, today: today, weekStart: weekStart, demo: function () { return state.demo; },
    route: function () { return state.route; },
    gameName: gameName, gameInfo: function (slug) { return own(INFO, slug); }, categoryName: categoryName,
    dayText: dayText, shortDay: shortDay, longDay: longDay, weekdayName: weekdayName, minutesText: minutesText, secondsText: secondsText, p95LoadText: p95LoadText,
    card: card, choice: choice, note: note, chipFor: chipFor, moreButton: moreButton, top: top,
    section: section, tile: tile, link: link, missing: missing, has: has,
    draw: draw, sentences: sentences, verdictNode: verdictNode,
    OUTCOMES: OUTCOMES, ORDINAL: ORDINAL, failureText: failureText, renderView: renderView, refreshView: refreshView,
    zonePicker: zonePicker, loadSettings: loadSettings, applySettings: applySettings, cutover: function () { return cutover(); }
  };

  // ---- the Overview ----------------------------------------------------------------------
  var OVERVIEW = {
    load: function () {
      return Promise.all([get('kpis', {}), part(get('stats', { metrics: ['hour'] }))])
        .then(function (x) { return { kpis: x[0], hours: x[1] }; });
    },
    render: function (c, view, data) { renderOverview(view, data); }
  };
  function formatAlertText(item) {
    var T = t(), d = item.data || {};
    if (item.category === 'quota') {
      if (item.kind === 'writesPaused') return T.quotaIngestPaused(I.pct(d.share));
      if (item.kind === 'writesHigh') return T.quotaWritesHigh(I.pct(d.share));
      if (item.kind === 'readsHigh') return T.quotaReadsHigh(I.pct(d.share));
      if (item.kind === 'storageHigh') return T.quotaStorageHigh(I.int(d.bytes / 1e6), I.int((d.limit || 5e8) / 1e6));
    }
    if (item.kind === 'deployRegressed') {
      var parts = [];
      if (d.smoothDelta != null && Math.round(d.smoothDelta * 100) <= -5) parts.push(T.smooth + ' ' + T.deployDeltaSmooth(Math.round(d.smoothDelta * 100)));
      if (d.loadDeltaMs != null && d.loadDeltaMs >= 400) parts.push(T.loadTime + ' ' + T.deployDeltaSec(d.loadDeltaMs / 1000));
      if (d.failDelta != null && d.failDelta >= I.PERF_T.DEPLOY_FAIL_JUMP) parts.push(T.errorRate + ' ' + T.deployDeltaSmooth(Math.round(d.failDelta * 100)));
      if (d.lcpGoodDelta != null) {
        if (d.lcpGoodDelta <= -I.PERF_T.DEPLOY_LCP_DROP) parts.push(T.cwvShort.lcp + ' ' + T.deployDeltaSmooth(Math.round(d.lcpGoodDelta * 100)));
      } else if (d.lcpDeltaMs != null && d.lcpDeltaMs >= 500) {
        parts.push(T.cwvShort.lcp + ' ' + T.deployDeltaSec(d.lcpDeltaMs / 1000));
      }
      if (d.inpDelta != null && d.inpDelta <= -I.PERF_T.DEPLOY_INP_DROP) parts.push(T.cwvShort.inp + ' ' + T.deployDeltaSmooth(Math.round(d.inpDelta * 100)));
      return T.alertsDeployReg(d.shortBuild, parts.join(' · '));
    }
    if (item.kind === 'perfReg') {
      var pBits = [];
      if (d.smoothDropped) pBits.push(T.smooth + ' ' + I.pct(d.recentSmooth) + ' (' + T.deployDeltaSmooth(-Math.round(d.smoothDrop * 100)) + ')');
      if (d.loadJumped) pBits.push(T.loadTime + ' ' + secondsText(d.recentLoadMs) + ' (' + T.deployDeltaSec(d.loadJumpMs / 1000) + ')');
      if (d.errorsSpiked) pBits.push(T.errorRate + ' ' + I.pct(d.recentFailRate) + ' (' + T.deployDeltaSmooth(Math.round(d.failJump * 100)) + ')');
      return gameName(d.slug) + ': ' + pBits.join(' · ');
    }
    if (item.kind === 'gameCrit') {
      var gBits = [];
      (d.critFlags || []).forEach(function (f) {
        if (f === 'choppy') gBits.push(T.smooth + ' ' + I.pct(d.smooth));
        else if (f === 'slowLoad') gBits.push(T.loadTime + ' ' + secondsText(d.loadMs));
        else if (f === 'fails') gBits.push(T.errorRate + ' ' + I.pct(d.failRate) + ' (' + I.int(d.fails) + ')');
        else if (f === 'slowInput') gBits.push(T.inputDelay + ' ' + I.pct(d.slowInput));
      });
      return gameName(d.slug) + ': ' + gBits.join(' · ');
    }
    if (item.kind === 'orgReg') {
      var oBits = [];
      if (d.dropped) oBits.push(T.alertsOrgDrop(T.secondsValue(I.short(d.recentAvgSec)), T.secondsValue(I.short(d.priorAvgSec)), I.pct(d.avgDrop)));
      if (d.jumped) oBits.push(T.bounce25Col + ' ' + I.pct(d.recentBounce25));
      return gameName(d.slug) + ': ' + oBits.join(' · ');
    }
    if (item.kind === 'deviceChoppy') {
      return T.alertsDeviceChoppy(T.dims[d.dim] || d.dim, I.deviceLabel(d.dim, d.value, state.lang), I.pct(d.smooth), d.sessions);
    }
    if (item.kind === 'pcsChoppy') {
      return T.alertsPcsChoppy(d.count, d.worstSmooth != null ? I.pct(d.worstSmooth) : null);
    }
    if (item.kind === 'cwvPoor') {
      var val = d.metric === 'lcp' ? secondsText(d.avgMs) : d.metric === 'inp' ? T.msValue(d.avgMs) : I.decimal(d.avgCls, 3);
      return T.alertsCwvPoor(T.cwvMetrics[d.metric] || d.metric, val, d.goodShare != null ? I.pct(d.goodShare) : null);
    }
    return '';
  }
  function renderActiveAlerts(host, k, fhCached, healthCached) {
    if (!host) return;
    host.textContent = '';
    var pcsView = state.views && state.views.pcs && state.views.pcs.data && state.views.pcs.data.pcs;
    var alerts = I.activeAlerts(k, {
      settings: state.settings, info: INFO, fleetHealth: fhCached, pcHealth: healthCached,
      pcs: pcsView && !pcsView.failed ? pcsView : null, demo: state.demo
    });
    if (!alerts.total) { host.hidden = true; return; }
    host.hidden = false;
    var T = t(), collapsed = !!state.choice.alertsCollapsed;
    var sec = h('section', { class: 'section alerts-strip' + (alerts.critCount ? ' has-crit' : ' has-warn'), id: 'active-alerts', 'aria-labelledby': 'active-alerts-h' }, host);
    var head = h('div', { class: 'alerts-head' }, sec);
    var headLeft = h('div', { class: 'alerts-head-left' }, head);
    h('h2', { class: 'alerts-title', id: 'active-alerts-h' }, headLeft, T.alertsTitle);
    var counts = h('div', { class: 'alerts-counts' }, headLeft);
    if (alerts.critCount > 0) flagChip(counts, T.alertsCrit(alerts.critCount), 'crit');
    if (alerts.warnCount > 0) flagChip(counts, T.alertsWarn(alerts.warnCount), 'warn');
    var toggle = h('button', { type: 'button', class: 'btn-quiet alerts-toggle', 'aria-expanded': String(!collapsed),
      'aria-controls': 'active-alerts-list', 'data-focus': 'alerts:toggle' }, head, collapsed ? T.alertsShow : T.alertsHide);
    toggle.addEventListener('click', function () {
      state.choice.alertsCollapsed = !collapsed;
      keepFocus(function () { renderActiveAlerts(host, k, fhCached, healthCached); });
    });
    if (collapsed) return;
    var listEl = h('ul', { class: 'alerts-list', id: 'active-alerts-list' }, sec);
    var shown = state.expanded.alerts ? alerts.items : alerts.items.slice(0, 4);
    shown.forEach(function (it) {
      var li = h('li', { class: 'alert-row is-' + (it.severity === 'crit' ? 'critical' : 'warn'), 'data-alert-kind': it.kind }, listEl);
      var badges = h('span', { class: 'alert-badges' }, li);
      flagChip(badges, T.alertsSev[it.severity] || it.severity, it.severity);
      h('span', { class: 'alert-cat' }, badges, T.alertsCat[it.category] || it.category);
      h('span', { class: 'alert-msg' }, li, formatAlertText(it));
      var act = link(li, it.href, T.alertsOpen, 'alert-link');
      if (it.category === 'deploy' && it.build) {
        act.addEventListener('click', function () { state.choice.openBuild = it.build; });
      }
    });
    if (alerts.total > 4) {
      var foot = h('div', { class: 'alerts-foot' }, sec);
      var openAll = !!state.expanded.alerts;
      var more = h('button', { type: 'button', class: 'btn-quiet more', 'aria-expanded': String(openAll), 'data-focus': 'more:alerts' },
        foot, openAll ? T.showFewer : T.alertsShowAll(alerts.total));
      more.addEventListener('click', function () {
        state.expanded.alerts = !openAll;
        keepFocus(function () { renderActiveAlerts(host, k, fhCached, healthCached); });
      });
    }
  }
  function refreshActiveAlerts() {
    var host = $('activeAlertsHost');
    if (!host || state.route.tab !== 'overview') return;
    var k = viewKpis();
    var hasPlay = !!(k && I.shown(k.totals) && k.totals.sessions);
    renderActiveAlerts(host, hasPlay ? k : null);
  }
  function renderOverview(view, data) {
    var T = t(), k = data.kpis;
    var hasPlay = !!(k && I.shown(k.totals) && k.totals.sessions);
    var fh = hasPlay ? I.fleetHealth(k, INFO) : null;
    var health = hasPlay ? I.pcHealth(k) : null;
    var alertsHost = h('div', { id: 'activeAlertsHost' }, view);
    renderActiveAlerts(alertsHost, hasPlay ? k : null, fh, health);
    var head = section(view, 'insights-section', T.insightsTitle, T.introOverview);
    var box = h('div', { id: 'insights', class: 'card insights-card' }, head);
    sentences(box, I.insights(k, { lang: state.lang, name: gameName, today: today() }));
    var nums = section(view, 'numbers', T.numbersTitle);
    renderTiles(h('div', { id: 'tiles', class: 'tiles' }, nums), k);
    renderQuality(nums, k);
    if (!hasPlay) {
      note(view, k && I.shown(k.totals) ? T.emptyHint : T.oldServer, 'empty');
      return;
    }
    renderFleetHealth(view, k, fh);
    renderDaily(view, k);
    renderWhen(view, data.hours);
    renderFavourites(view, k);
    renderStuck(view, k);
    renderDifficulty(view, k);
    renderReturning(view, k);
    renderHealth(view, k, fh, health);
  }

  function renderTiles(box, k) {
    var T = t(), tot = k && I.shown(k.totals) ? k.totals : {}, dash = '—';
    tile(box, 'sessions', T.tileSessions, has(tot.sessions) ? I.int(tot.sessions) : dash, '', T.tileSessionsHint, has(tot.sessions) ? tot.sessions : null);
    var d = has(tot.engagedMinutes) ? I.duration(tot.engagedMinutes, state.lang) : null;
    tile(box, 'playTime', T.tilePlayTime, d ? d.value : dash, d ? d.unit : '', T.tilePlayTimeHint, d ? tot.engagedMinutes : null);
    var per = tot.avgEngagedMinutesPerSession;
    tile(box, 'perSession', T.tilePerSession, has(per) ? I.short(per) : dash, has(per) ? T.minutesUnit : '', T.tilePerSessionHint, has(per) ? per : null);
    tile(box, 'opens', T.tileOpens, has(tot.gameOpens) ? I.int(tot.gameOpens) : dash, '', T.tileOpensHint, has(tot.gameOpens) ? tot.gameOpens : null);
    tile(box, 'rounds', T.tileRounds, has(tot.roundsEnded) ? I.int(tot.roundsEnded) : dash, '', T.tileRoundsHint, has(tot.roundsEnded) ? tot.roundsEnded : null);
    var now = tile(box, 'now', T.tileNow, dash, '', T.tileNowHint, null);
    now.el.id = 'nowTile';
    renderLive();
  }
  function renderLive() {
    var el = $('nowTile');
    if (!el) return;
    var T = t(), live = state.live, total = live && live.total;
    var number = el.querySelector('.tile-number'), hint = el.querySelector('.tile-hint');
    el.classList.toggle('is-live', !!(I.shown(total) && total.sessions > 0));
    if (!I.shown(total)) { number.textContent = '—'; el.setAttribute('data-value', ''); return; }
    number.textContent = I.int(total.sessions);
    el.setAttribute('data-value', String(total.sessions));
    var games = (live.games || []).filter(function (g) { return I.shown(g) && g.sessions > 0; })
      .sort(function (a, b) { return b.sessions - a.sessions || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0); });
    // "on 12 PCs" counts the PCs on the new version (older ones send no PC code).
    var where = total.sessions > 0 && has(live.pcs) && live.pcs > 0 ? T.nowPcs(live.pcs) : '';
    hint.textContent = [where, games.length ? T.nowTop(gameName(games[0].slug)) : ''].filter(Boolean).join(' · ') || T.tileNowHint;
    if (state.liveAt) el.title = T.nowChecked(timeText(state.liveAt));
  }

  // How many PCs run the new version, and how much play still comes from older ones.
  function renderQuality(parent, k) {
    var T = t(), q = k && k.quality;
    if (!q || typeof q !== 'object') return;
    var box = h('div', { class: 'quality', id: 'quality', role: 'note' }, parent);
    if (has(q.pcsNew)) h('p', null, box, T.pcsUpdated(q.pcsNew, has(q.oldVersionSessionShare) && q.oldVersionSessionShare > 0 ? I.pct(q.oldVersionSessionShare) : null));
    link(h('p', null, box), '#/data', T.qualityMore);
  }

  // Daily activity: two separate charts, never a dual axis: play sessions and play time.
  function renderDaily(parent, k) {
    var T = t(), sec = section(parent, 'daily', T.dailyTitle);
    var grid = h('div', { class: 'grid-2' }, sec);
    var days = (k.daily || []).filter(Boolean);
    var tick = function (day) { return days.length <= 7 ? dayText(day, { weekday: 'short', day: 'numeric' }) : shortDay(day); };
    [['sessions', T.dailySessions, T.sessions, 'daily-count'], ['engagedMinutes', T.dailyMinutes, T.minutes, 'daily-minutes']].forEach(function (spec) {
      var c = card(grid, spec[3], spec[1], null, true);
      var fmt = function (v) { return I.int(v); };
      if (days.length < 7) note(c.chart, T.dailyNeedsDays);
      else {
        var points = days.map(function (d) { return { title: longDay(d.day), tick: tick(d.day), value: I.shown(d) ? d[spec[0]] || 0 : null }; });
        draw(function () {
          if (c.chart.hidden) return;
          C.lineChart(c.chart, { points: points, color: 'var(--s1)', rtl: rtl(), name: spec[1], format: fmt, unit: '', emptyText: T.noNumbers, keysHint: T.keysDays });
        }, c.chart);
      }
      C.table(c.table, spec[1], [{ label: T.day }, { label: spec[2], num: true }], days.slice().reverse().map(function (d) {
        return [longDay(d.day), I.shown(d) ? fmt(d[spec[0]] || 0) : { text: T.noNumbers }];
      }));
    });
  }

  // When they play: weekday x hour of minutes, the rows from the school's first weekday.
  function whenHeatmap(c, hours, opts) {
    var T = t(), r = range();
    var rolled = hours && hours.range && R.isDay(hours.range.rolledThrough) ? hours.range.rolledThrough : R.shift(today(), -1);
    var to = r.to < rolled ? r.to : rolled;
    var cut = cutover();
    var from = cut && r.from < cut.factsSince ? cut.factsSince : r.from;
    var rows = R.statRows(hours);
    var grid = R.weekHours(rows, { from: from, to: to, weekStart: weekStart() });
    var hoursShown = R.activeHours(grid, opts && opts.lo, opts && opts.hi);
    var hourText = function (hr) { return String(hr).padStart(2, '0') + ':00'; };
    var empty = !grid.some(function (row) { return row.cells.some(function (x) { return x.visits; }); });
    if (empty) { note(c.chart, r.from > rolled ? T.statsTomorrow : T.noData); }
    else draw(function () {
      if (c.chart.hidden) return;
      C.heatmap(c.chart, {
        name: T.whenTitle, rtl: rtl(), cellSize: opts && opts.cellSize || 18, corner: '',
        rows: grid.map(function (row) { return { label: weekdayName(row.weekday, 'short') }; }),
        cols: hoursShown.map(function (hr, i) { return { label: hourText(hr), tick: hoursShown.length > 12 && i % 2 ? '' : String(hr).padStart(2, '0') }; }),
        value: function (ri, ci) { return grid[ri].cells[hoursShown[ci]].minutes; },
        tip: function (ri, ci) {
          var x = grid[ri].cells[hoursShown[ci]];
          return { title: weekdayName(grid[ri].weekday) + ' ' + hourText(x.hour), rows: [
            { value: minutesText(x.minutes), label: T.ofPlay, color: 'var(--q4)', swatch: 'bar' },
            { value: T.nVisits(x.visits) }, { value: I.short(x.perDay), label: T.visitsPerDay(x.occurrences) }] };
        },
        legend: legendOf(function (v) { return minutesText(v); })
      });
    }, c.chart);
    var cells = [];
    grid.forEach(function (row) { row.cells.forEach(function (x) { if (x.visits) cells.push([weekdayName(row.weekday), hourText(x.hour), minutesText(x.minutes), I.int(x.visits), I.short(x.perDay)]); }); });
    C.table(c.table, T.whenTitle, [{ label: T.weekday }, { label: T.hour }, { label: T.playTime, num: true }, { label: T.visits, num: true },
      { label: T.visitsPerDayCol, num: true }], cells);
  }
  function renderWhen(parent, hours) {
    var T = t(), sec = section(parent, 'when', T.whenTitle);
    var c = card(sec, 'when-card', null, T.whenSub, true);
    if (failed(hours)) { missing(c.chart, hours); return; }
    whenHeatmap(c, hours);
    note(c.foot, T.nightlyNote);
  }

  function gameHref(slug) { return '#/game/' + encodeURIComponent(slug); }
  function gameLinkCell(slug) { return { node: link(null, gameHref(slug), gameName(slug), 'game-link') }; }

  function renderFavourites(parent, k) {
    var T = t(), sec = section(parent, 'favourites', T.favTitle);
    var grid = h('div', { class: 'grid-2 grid-wide' }, sec);
    var fav = I.favourites(k);
    var c = card(grid, 'fav-card', null, T.favSub, true);
    var rows = top('fav', fav.rows);
    var max = fav.rows.length ? fav.rows[0].opens : 1;
    if (!fav.rows.length) note(c.chart, T.noData);
    else draw(function () {
      if (c.chart.hidden) return;
      C.barList(c.chart, { name: T.favTitle, rtl: rtl(), color: 'var(--s1)', max: max, sub: false, rows: rows.map(function (g) {
        return { label: gameName(g.slug), href: gameHref(g.slug), value: g.opens, valueText: T.nOpens(g.opens),
          tip: { title: gameName(g.slug), rows: [
            { value: T.nOpens(g.opens), label: g.share != null ? '(' + I.pct(g.share) + ')' : '', color: 'var(--s1)', swatch: 'bar' },
            { value: T.nSessions(g.sessions) }, { value: minutesText(g.engagedMinutes), label: T.ofPlay }] } };
      }) });
    }, c.chart);
    moreButton(c.foot, 'fav', fav.rows.length);
    C.table(c.table, T.favTitle, [{ label: T.game }, { label: T.opens, num: true }, { label: T.share, num: true },
      { label: T.playSessions, num: true }, { label: T.playTime, num: true }],
    fav.rows.map(function (g) { return [gameLinkCell(g.slug), I.int(g.opens), I.pct(g.share), I.int(g.sessions), minutesText(g.engagedMinutes)]; }));
    // Favourite categories: minutes per category; a game in two categories counts in both.
    var cats = R.categories(k.games, INFO);
    var cc = card(grid, 'cat-card', T.catTitle, T.catSub, true);
    var cmax = cats.length ? cats[0].minutes : 1;
    if (!cats.length) note(cc.chart, T.noData);
    else draw(function () {
      if (cc.chart.hidden) return;
      C.barList(cc.chart, { name: T.catTitle, rtl: rtl(), color: 'var(--s1)', max: cmax || 1, rows: cats.map(function (x) {
        return { label: categoryName(x.id), value: x.minutes, valueText: minutesText(x.minutes),
          tip: { title: categoryName(x.id), rows: [{ value: minutesText(x.minutes), label: T.ofPlay, color: 'var(--s1)', swatch: 'bar' },
            { value: T.nOpens(x.opens) }, { value: T.nGames(x.games) }] } };
      }) });
    }, cc.chart);
    C.table(cc.table, T.catTitle, [{ label: T.category }, { label: T.playTime, num: true }, { label: T.opens, num: true }, { label: T.gamesCol, num: true }],
      cats.map(function (x) { return [categoryName(x.id), minutesText(x.minutes), I.int(x.opens), I.int(x.games)]; }));
  }

  function levelName(l) { return gameName(l.slug) + ' · ' + I.levelLabel(l.id, state.lang); }

  function renderStuck(parent, k) {
    var T = t(), sec = section(parent, 'stuck', T.stuckTitle);
    var stuck = I.stuckLevels(k);
    var c = card(sec, 'stuck-card', null, T.stuckSub, true);
    var rows = stuck.rows.slice(0, 8);
    if (!rows.length) note(c.chart, T.stuckNone);
    else draw(function () {
      if (c.chart.hidden) return;
      C.barList(c.chart, { name: T.stuckTitle, rtl: rtl(), color: 'var(--s3)', max: 1, track: true, rows: rows.map(function (l) {
        return { label: levelName(l), href: gameHref(l.slug), value: l.rate, valueText: I.pct(l.rate), sub: T.xOfY(l.quits, l.starts), chip: l.small ? chipText(l.starts) : null,
          tip: { title: levelName(l), note: l.small ? chipText(l.starts, true) : null, rows: [
            { value: I.pct(l.rate), label: T.leftUnfinished, color: 'var(--s3)', swatch: 'bar' }, { value: T.xOfY(l.quits, l.starts) }] } };
      }) });
    }, c.chart);
    C.table(c.table, T.stuckTitle, [{ label: T.game }, { label: T.level }, { label: T.leftUnfinished, num: true }, { label: T.tries, num: true }],
      stuck.rows.map(function (l) { return [gameLinkCell(l.slug), I.levelLabel(l.id, state.lang), I.pct(l.rate), T.xOfY(l.quits, l.starts)]; }));
  }

  // The difficulty grid (also on the Games tab and a game's page): every game, how its
  // rounds end, and its verdict.
  function difficulty(parent, k, opts) {
    var T = t(), o = opts || {};
    var grid = I.difficultyGrid(k);
    if (o.slugs) grid.rows = grid.rows.filter(function (r) { return o.slugs.indexOf(r.slug) >= 0; });
    var c = card(parent, o.id || 'diff-card', o.title || null, T.diffSub, true);
    var legend = h('ul', { class: 'legend', 'aria-label': T.howRoundsEnd }, c.chart);
    OUTCOMES.forEach(function (x) {
      var li = h('li', null, legend);
      h('span', { class: 'swatch' }, li).style.background = x[1];
      h('span', null, li, T.outcome[x[0]]);
    });
    var table = h('div', { class: 'diff-grid cols-1', role: 'table', 'aria-labelledby': parent.id + '-h' }, c.chart);
    var head = h('div', { class: 'diff-row diff-head', role: 'row' }, table);
    h('span', { role: 'columnheader', class: 'diff-game' }, head, T.game);
    h('span', { role: 'columnheader', class: 'diff-bar' }, head, T.howRoundsEnd);
    h('span', { role: 'columnheader', class: 'diff-cell' }, head, T.verdictCol);
    var barItems = [];
    var linkGames = !o.slugs;
    top(o.id || 'diff', grid.rows).forEach(function (r) {
      var row = h('div', { class: 'diff-row mark', role: 'row', 'data-slug': r.slug }, table);
      var nameCell = h('span', { role: 'rowheader', class: 'diff-game' }, row);
      if (linkGames) link(nameCell, gameHref(r.slug), gameName(r.slug), 'game-link');
      else nameCell.textContent = gameName(r.slug);
      if (r.small) { nameCell.appendChild(document.createTextNode(' ')); chip(nameCell, r.tries); }
      var barCell = h('span', { role: 'cell', class: 'diff-bar' }, row);
      var oc = r.outcomes, total = oc.ended || 0;
      var parts = OUTCOMES.map(function (x) { return { value: oc[x[0]], color: x[1] }; });
      var barHost = h('span', { class: 'stack-host' }, barCell);
      barItems.push({ host: barHost, parts: parts });
      var tipRows = OUTCOMES.map(function (x) {
        return { value: total ? I.pct(oc[x[0]] / total) : '—', label: T.outcome[x[0]] + ' (' + I.int(oc[x[0]]) + ')', color: x[1], swatch: 'bar' };
      });
      // The bar's "won" is a share of every ending; the verdict compares wins with wins and losses.
      if (r.winRate != null) tipRows.push({ value: I.pct(r.winRate), label: T.winRate });
      var cell = h('span', { role: 'cell', class: 'diff-cell' }, row);
      verdictNode(cell, r.verdict, true);
      // One stop per row for the keyboard: how its rounds end and the verdict.
      C.interactive(row, { title: gameName(r.slug), rows: tipRows, note: T.nTries(r.tries) + ' · ' + verdictText(r.verdict, false) });
    });
    if (barItems.length) {
      draw(function () {
        if (c.chart.hidden) return;
        var widths = barItems.map(function (it) { return it.host.clientWidth || 200; });
        barItems.forEach(function (it, i) { C.stackedBar(it.host, it.parts, { rtl: rtl(), height: 10, width: widths[i] }); });
      }, c.chart);
    }
    moreButton(c.foot, o.id || 'diff', grid.rows.length);
    var details = h('details', { class: 'rule' }, c.foot);
    h('summary', null, details, T.diffHow);
    h('p', null, details, T.diffRule);
    if (grid.byCompletion) h('p', null, details, T.diffRuleCompletion);
    // Table twin with every number, the win rate the verdict compares included.
    var columns = [{ label: T.game }, { label: T.tries, num: true }, { label: T.winRate, num: true }]
      .concat(OUTCOMES.map(function (x) { return { label: T.outcome[x[0]], num: true }; }))
      .concat([{ label: T.verdictCol }]);
    C.table(c.table, T.diffTitle, columns, grid.rows.map(function (r) {
      var oc = r.outcomes;
      return [linkGames ? gameLinkCell(r.slug) : gameName(r.slug), I.int(r.tries), I.pct(r.winRate)].concat(OUTCOMES.map(function (x) { return oc.ended ? I.pct(oc[x[0]] / oc.ended) : '—'; }))
        .concat([verdictText(r.verdict, true)]);
    }));
    return c;
  }
  ctx.difficulty = difficulty;
  function renderDifficulty(parent, k) { difficulty(section(parent, 'difficulty', t().diffTitle), k); }

  // Coming back: the share of each game's opens on a browser that had opened it before.
  function renderReturning(parent, k) {
    var T = t(), sec = section(parent, 'returning', T.backTitle);
    var back = I.returning(k, I.T.RETURN_MIN_OPENS);
    var c = card(sec, 'back-card', null, T.backSub, true);
    if (back.overall != null) {
      var lead = h('p', { class: 'lead' }, c.chart);
      h('strong', { class: 'lead-number', dir: C.isNumeric(I.pct(back.overall)) ? 'ltr' : null }, lead, I.pct(back.overall));
      lead.appendChild(document.createTextNode(' ' + T.backOverall));
    }
    var host = h('div', { class: 'chart-host' }, c.chart);
    var rows = top('back', back.rows);
    if (!rows.length) note(host, T.backNone);
    else draw(function () {
      if (c.chart.hidden) return;
      C.barList(host, { name: T.backTitle, rtl: rtl(), color: 'var(--s1)', max: 1, track: true, rows: rows.map(function (g) {
        return { label: gameName(g.slug), href: gameHref(g.slug), value: g.share, valueText: I.pct(g.share), sub: T.backDetail(g.back, g.opens),
          tip: { title: gameName(g.slug), rows: [{ value: I.pct(g.share), label: T.playedBefore, color: 'var(--s1)', swatch: 'bar' },
            { value: T.backDetail(g.back, g.opens) }] } };
      }) });
    }, c.chart);
    moreButton(c.foot, 'back', back.rows.length);
    C.table(c.table, T.backTitle, [{ label: T.game }, { label: T.playedBefore, num: true }, { label: T.opens, num: true }, { label: T.firstTime, num: true }],
      back.rows.map(function (g) { return [gameLinkCell(g.slug), I.pct(g.share), I.int(g.opens), I.int(g.opens - g.back)]; }));
  }
  ctx.whenHeatmap = whenHeatmap;

  // Error-cause chips (WebGL / JS / boot subcategories when known, plus timeout / load) without double-counting.
  function errorChips(parent, errors, errorSubs) {
    var parts = I.errorBreakdown(errors, errorSubs);
    if (!parts.length) return null;
    var T = t();
    var labelOf = function (p) {
      if (p.kind === 'webgl') return T.errorSubCauses.webgl;
      if (p.kind === 'boot') return T.errorSubCauses.boot;
      if (p.kind === 'x') return p.sub ? T.errorSubCauses.script : T.errorCauses.x;
      return T.errorCauses[p.kind] || p.kind;
    };
    var wrap = h('span', { class: 'err-chips' }, parent);
    parts.forEach(function (p) {
      var chipEl = h('span', { class: 'err-chip is-' + p.kind }, wrap);
      h('span', { dir: 'ltr' }, chipEl, I.int(p.count));
      chipEl.appendChild(document.createTextNode(' ' + labelOf(p)));
    });
    return wrap;
  }
  var LOAD_COLORS = ['var(--s3)', 'var(--s1)', 'var(--q2)', 'var(--warning)', 'var(--critical)'];
  // Compact 5-segment load-time distribution bar with interactive bucket tooltip.
  function loadMiniBar(parent, buckets, p95Ms, p95Open) {
    if (!Array.isArray(buckets) || buckets.length < 5) return null;
    var total = 0;
    for (var i = 0; i < 5; i++) total += Number(buckets[i]) || 0;
    if (!total) return null;
    var T = t();
    var p95 = I.p95Load(buckets, p95Ms, p95Open);
    var p95Str = p95.ms != null ? p95LoadText(p95.ms, p95.open) : null;
    var bar = h('div', { class: 'load-mini-bar mark', role: 'img', 'aria-label': T.loadDistTitle + (p95Str ? ' · ' + T.p95LoadTip(p95Str) : '') }, parent);
    buckets.forEach(function (c, idx) {
      var n = Number(c) || 0;
      if (!n) return;
      var seg = h('span', { class: 'load-mini-seg' }, bar);
      seg.style.flexGrow = String(n);
      seg.style.background = LOAD_COLORS[idx];
    });
    var tipRows = buckets.map(function (c, idx) {
      var n = Number(c) || 0;
      return { value: I.pct(n / total), label: T.loadBands[idx] + ' (' + I.int(n) + ')', color: LOAD_COLORS[idx], swatch: 'bar' };
    });
    C.interactive(bar, {
      title: T.loadDistTitle,
      rows: tipRows,
      note: p95Str ? T.p95LoadTip(p95Str) : null
    });
    return bar;
  }
  // Portal Core Web Vitals compact sub-row (LCP, INP, CLS, FCP + Light Mode % adoption pill).
  function renderPortalVitals(parent, v) {
    var T = t();
    var strip = h('div', { class: 'cwv-strip', id: 'portal-vitals', 'aria-label': T.cwvTitle }, parent);
    var head = h('div', { class: 'cwv-head' }, strip);
    var left = h('div', { class: 'cwv-head-left' }, head);
    h('span', { class: 'cwv-title' }, left, T.cwvTitle);
    if (!v || !v.hasAny) {
      h('span', { class: 'sample-chip is-low' }, left, T.cwvCollecting);
      var lightEmpty = h('span', { class: 'light-pill is-empty' }, head);
      h('span', null, lightEmpty, T.lightModeLabel + ': ');
      h('strong', null, lightEmpty, '—');
      return strip;
    }
    var headSamples = Math.max(v.samples || 0, v.fcpSamples || 0, v.inpSamples || 0, v.clsSamples || 0);
    if (headSamples > 0) sampleChip(left, T.cwvSamples(headSamples), headSamples < 10);
    var lightPill = h('span', { class: 'light-pill' + (v.lightModeShare == null ? ' is-empty' : ''), title: T.lightModeHint(v.lightSessions) }, head);
    h('span', { class: 'light-pill-label' }, lightPill, T.lightModeLabel);
    h('strong', { class: 'light-pill-val', dir: 'ltr' }, lightPill, v.lightModeShare == null ? '—' : I.pct(v.lightModeShare));
    var grid = h('div', { class: 'cwv-grid' }, strip);
    var fcpN = v.fcpSamples != null ? v.fcpSamples : (v.avgFcpMs != null && v.samples > 0 ? v.samples : null);
    var items = [
      ['lcp', v.avgLcpMs == null ? '—' : secondsText(v.avgLcpMs), v.lcpRating, v.lcpGoodShare, v.samples > 0 ? v.samples : null],
      ['inp', v.avgInpMs == null ? '—' : T.msValue(v.avgInpMs), v.inpRating, v.inpGoodShare, v.inpSamples],
      ['cls', v.avgCls == null ? '—' : I.decimal(v.avgCls, 3), v.clsRating, v.clsGoodShare, v.clsSamples],
      ['fcp', v.avgFcpMs == null ? '—' : secondsText(v.avgFcpMs), v.fcpRating, null, fcpN]
    ];
    items.forEach(function (spec) {
      var key = spec[0], val = spec[1], rating = spec[2], goodShare = spec[3], nSamples = spec[4];
      var hint = T.cwvHints[key] + (nSamples != null ? ' · ' + T.cwvSamples(nSamples) : '');
      var cell = h('div', { class: 'cwv-cell', 'data-cwv': key, title: hint }, grid);
      var topRow = h('div', { class: 'cwv-cell-top' }, cell);
      h('span', { class: 'cwv-label' }, topRow, T.cwvMetrics[key]);
      if (rating) h('span', { class: 'cwv-badge is-' + rating }, topRow, T.cwvRating[rating]);
      var valRow = h('div', { class: 'cwv-cell-val' }, cell);
      h('strong', { class: 'cwv-number', dir: C.isNumeric(val) ? 'ltr' : null }, valRow, val);
      if (val !== '—' && goodShare != null) h('span', { class: 'cwv-avg-tag' }, valRow, T.cwvAvgNote);
      if (goodShare != null) h('span', { class: 'cwv-good' }, valRow, T.cwvGoodShare(I.pct(goodShare)));
    });
    return strip;
  }
  function sampleChip(parent, text, low) {
    return h('span', { class: 'sample-chip' + (low ? ' is-low' : '') }, parent, text);
  }
  function deltaBadge(parent, kind, delta, priorDays) {
    if (delta == null || !isFinite(delta)) return null;
    var T = t(), pDays = priorDays || 21, cls = 'tile-delta', text = '';
    var stableTxt = pDays === 21 ? T.deltaStable : T.deltaStableFor(pDays);
    if (kind === 'smooth') {
      var pp = Math.round(delta * 100);
      if (Math.abs(pp) < 1) { cls += ' is-flat'; text = stableTxt; }
      else { cls += pp > 0 ? ' is-good' : pp <= -5 ? ' is-crit' : ' is-warn'; text = T.delta7d((pp > 0 ? '+' : '') + pp + 'pp', pDays); }
    } else if (kind === 'load') {
      if (Math.abs(delta) < 100) { cls += ' is-flat'; text = stableTxt; }
      else { cls += delta < 0 ? ' is-good' : delta >= 400 ? ' is-crit' : ' is-warn'; text = T.delta7d((delta > 0 ? '+' : '') + I.decimal(delta / 1000, 1) + 's', pDays); }
    } else if (kind === 'fail') {
      var fp = Math.round(delta * 1000) / 10;
      if (Math.abs(fp) < 0.2) { cls += ' is-flat'; text = stableTxt; }
      else { cls += fp < 0 ? ' is-good' : fp >= 2 ? ' is-crit' : ' is-warn'; text = T.delta7d((fp > 0 ? '+' : '') + I.decimal(fp, 1) + 'pp', pDays); }
    }
    return h('span', { class: cls }, parent, text);
  }
  // Above-the-fold 1-row Fleet Health Strip + 3D vs 2D comparison + 7d perf regression banner.
  function renderFleetHealth(parent, k, fhCached) {
    var T = t(), fh = fhCached || I.fleetHealth(k, INFO), o = fh.overall, dl = fh.deltas;
    if (o.smooth == null && o.loadMs == null && o.slowInput == null && !o.fails && !(fh.vitals && fh.vitals.hasAny)) return;
    var sec = h('section', { class: 'section', id: 'fleet-health', 'aria-labelledby': 'fleet-health-h' }, parent);
    var head = h('div', { class: 'section-head' }, sec);
    h('h2', { class: 'section-title', id: 'fleet-health-h' }, head, T.fleetHealthTitle);
    var actions = h('div', { class: 'section-head-actions' }, head);
    var ld = fh.latestDeploy;
    if (ld) {
      var stLabel = ld.status && ld.status !== 'baseline' ? (T.deployStatus[ld.status] || '') : '';
      var chipCls = 'latest-deploy-chip' + (ld.status === 'improved' ? ' is-improved' : ld.status === 'regressed' ? ' is-regressed' : '');
      var chipLink = link(actions, '#/pcs', T.latestDeploy(ld.shortBuild, stLabel), chipCls);
      if (ld.status === 'regressed') chipLink.addEventListener('click', function () { state.choice.openBuild = ld.build; });
      var tipParts = [];
      if (ld.release && ld.release.title) tipParts.push(ld.release.title);
      if (ld.release && ld.release.shortSha) tipParts.push(ld.release.shortSha);
      if (ld.release && ld.release.gamesAdded && ld.release.gamesAdded.length) tipParts.push(T.releaseGamesAdded(ld.release.gamesAdded.length));
      if (tipParts.length) chipLink.title = tipParts.join(' · ');
    }
    var jump = h('button', { type: 'button', class: 'btn-link section-jump' }, actions, T.fleetHealthJump);
    jump.addEventListener('click', function () { var el = $('health'); if (el) el.scrollIntoView({ behavior: 'smooth' }); });
    var pDays = dl.priorDays || 21;
    h('p', { class: 'section-intro' }, sec, pDays !== 21 ? T.fleetHealthSubPrior(pDays) : T.fleetHealthSub);
    if (fh.regressions.length) {
      var banner = h('div', { class: 'perf-reg-banner', role: 'status' }, sec);
      h('strong', { class: 'perf-reg-title' }, banner, (pDays !== 21 ? T.perfRegAlertPrior(pDays) : T.perfRegAlert) + ':');
      var list = h('span', { class: 'perf-reg-list' }, banner);
      fh.regressions.slice(0, 4).forEach(function (r) {
        var item = h('span', { class: 'perf-reg-item' }, list);
        link(item, '#/game/' + encodeURIComponent(r.slug), gameName(r.slug), 'game-link');
        var bits = [];
        if (r.smoothDropped) bits.push(I.pct(r.recentSmooth) + ' (' + (-Math.round(r.smoothDrop * 100)) + 'pp)');
        if (r.loadJumped) bits.push(secondsText(r.recentLoadMs) + ' (+' + I.decimal(r.loadJumpMs / 1000, 1) + 's)');
        if (r.errorsSpiked) bits.push(I.pct(r.recentFailRate) + ' (+' + I.decimal(r.failJump * 100, 1) + 'pp)');
        if (bits.length) h('span', { class: 'perf-reg-metric', dir: 'ltr' }, item, ' ' + bits.join(' · '));
      });
    }
    var tiles = h('div', { class: 'tiles tiles-small tiles-health' }, sec);
    var smoothHint = o.p95Band != null ? T.p95FrameLabel(T.frameBands[o.p95Band]) : T.smoothHint;
    var tSmooth = tile(tiles, 'fleet-smooth', T.smooth, o.smooth == null ? '—' : I.pct(o.smooth), '', smoothHint, o.smooth);
    var mSmooth = h('div', { class: 'tile-meta' }, tSmooth.el);
    if (o.frames) sampleChip(mSmooth, T.nFrames(o.frames), o.frames < I.PERF_T.MIN_FRAMES);
    deltaBadge(mSmooth, 'smooth', dl.smoothDelta, pDays);

    var fleetP95 = o.p95LoadMs != null ? p95LoadText(o.p95LoadMs, o.p95LoadOpen) : null;
    var loadHint = fleetP95 ? T.p95LoadTip(fleetP95) : T.loadHint;
    var tLoad = tile(tiles, 'fleet-load', T.loadTime, o.loadMs == null ? '—' : I.seconds(o.loadMs), o.loadMs == null ? '' : T.secondsUnit, loadHint, o.loadMs);
    loadMiniBar(tLoad.el, o.loadBuckets, o.p95LoadMs, o.p95LoadOpen);
    var mLoad = h('div', { class: 'tile-meta' }, tLoad.el);
    if (o.loads) sampleChip(mLoad, T.nLoads(o.loads), o.loads < I.PERF_T.MIN_LOADS);
    deltaBadge(mLoad, 'load', dl.loadDeltaMs, pDays);

    var tInput = tile(tiles, 'fleet-input', T.inputDelay, o.slowInput == null ? '—' : I.pct(o.slowInput), '', T.inputHint, o.slowInput);
    var mInput = h('div', { class: 'tile-meta' }, tInput.el);
    if (o.inputs) sampleChip(mInput, T.nInputs(o.inputs), o.inputs < I.PERF_T.MIN_INPUTS);

    var failVal = o.failRate != null ? I.pct(o.failRate) : I.int(o.fails);
    var failHint = o.failRate != null ? I.int(o.fails) + ' · ' + T.fails : T.fails;
    var tFail = tile(tiles, 'fleet-fails', T.errorRate, failVal, '', failHint, o.failRate);
    var mFail = h('div', { class: 'tile-meta' }, tFail.el);
    errorChips(mFail, o.errors, o.errorSubs);
    deltaBadge(mFail, 'fail', dl.failDelta, pDays);

    // Portal Core Web Vitals + Light Mode compact sub-row.
    renderPortalVitals(sec, fh.vitals);

    // 3D WebGL vs 2D engine comparison strip.
    var w = fh.engines.webgl, c2 = fh.engines.canvas2d;
    if (w.games > 0 && c2.games > 0) {
      var split = h('div', { class: 'engine-split', 'aria-label': T.engineSplitTitle }, sec);
      [[T.engine3d(w.games), w, 'is-3d'], [T.engine2d(c2.games), c2, 'is-2d']].forEach(function (spec) {
        var cardEl = h('div', { class: 'engine-card ' + spec[2] }, split);
        var ch = h('div', { class: 'engine-head' }, cardEl);
        h('span', { class: 'engine-title' }, ch, spec[0]);
        h('span', { class: 'engine-opens' }, ch, T.nOpens(spec[1].opens));
        var row = h('div', { class: 'engine-metrics' }, cardEl);
        [
          [T.smooth, I.pct(spec[1].smooth)],
          [T.loadTime, secondsText(spec[1].loadMs)],
          [T.inputDelay, I.pct(spec[1].slowInput)],
          [T.errorRate, I.pct(spec[1].failRate)]
        ].forEach(function (m) {
          var cell = h('div', { class: 'engine-metric' }, row);
          h('span', { class: 'engine-metric-label' }, cell, m[0]);
          h('strong', { class: 'engine-metric-val', dir: C.isNumeric(m[1]) ? 'ltr' : null }, cell, m[1]);
        });
        errorChips(cardEl, spec[1].errors, spec[1].errorSubs);
      });
    }
  }
  // Daily Smooth%, Avg Load Time, Error Rate + Causes, and Portal CWV charts with deploy markers.
  function perfTrendCharts(parent, perfDaily, idPrefix, opts) {
    var T = t(), o = opts || {};
    var days = (perfDaily || []).filter(Boolean);
    if (!days.length) return;
    var hasCwvLcp = days.some(function (d) { return d.cwv && d.cwv.avgLcpMs != null; });
    var hasCwvInp = days.some(function (d) { return d.cwv && d.cwv.avgInpMs != null; });
    var hasCwvCls = days.some(function (d) { return d.cwv && d.cwv.avgCls != null; });
    var hasCwv = hasCwvLcp || hasCwvInp || hasCwvCls;
    var hasAny = hasCwv || days.some(function (d) {
      var e = d.errors || {};
      return d.smoothShare != null || d.avgLoadMs != null || ((e.t || 0) + (e.x || 0) + (e.l || 0)) > 0;
    });
    if (!hasAny) return;
    var wrap = h('div', { class: 'perf-daily-wrap' }, parent);
    if (o.heading !== false) {
      h('h3', { class: 'sub-title' }, wrap, T.perfDailyTitle);
      h('p', { class: 'note perf-daily-sub' }, wrap, T.perfDailySub);
    }
    if (days.length < 3) { note(wrap, T.dailyNeedsDays); return; }
    var markers = [];
    if (o.deploys && o.deploys.length) {
      o.deploys.forEach(function (d) { markers.push({ index: d.index, label: d.build.slice(0, 7), day: d.day, build: d.build }); });
    } else if (o.deployByDay) {
      days.forEach(function (d, i) {
        var b = o.deployByDay[d.day];
        if (b) markers.push({ index: i, label: b.slice(0, 7), day: d.day, build: b });
      });
    } else {
      var prev = '';
      days.forEach(function (d, i) {
        if (!d.build) return;
        if (prev && d.build !== prev) markers.push({ index: i, label: d.build.slice(0, 7), day: d.day, build: d.build });
        prev = d.build;
      });
    }
    var markerByIndex = {};
    markers.forEach(function (m) { markerByIndex[m.index] = m; });
    var releaseByBuild = {};
    var addRel = function (build, rel) {
      if (!build || !rel) return;
      var clean = rel.shortSha !== undefined ? rel : I.cleanRelease(rel);
      if (clean) releaseByBuild[build] = clean;
    };
    (o.builds || []).forEach(function (b) { if (b && b.build) addRel(b.build, b.release); });
    (o.deploys || []).forEach(function (d) { if (d && d.build) addRel(d.build, d.release); });
    if (!Object.keys(releaseByBuild).length) {
      var vk = viewKpis();
      if (vk && Array.isArray(vk.builds)) {
        vk.builds.forEach(function (b) { if (b && b.build) addRel(b.build, b.release); });
      }
    }
    var deployTipNote = function (b) {
      var shortHash = String(b).slice(0, 7);
      var rel = releaseByBuild[b] || null;
      var sha = rel && rel.shortSha && rel.shortSha !== shortHash ? rel.shortSha : '';
      return T.deployNote(shortHash, sha, rel && rel.title ? rel.title : '');
    };
    var dayNotes = function (d, i) {
      var notes = [];
      var b = d.build || (o.buildByDay && o.buildByDay[d.day]) || (markerByIndex[i] && markerByIndex[i].build);
      if (b) notes.push(deployTipNote(b));
      if (partialLast && i === days.length - 1) notes.push(T.partialTodayNote);
      return notes.join(' · ') || null;
    };
    var errCauseLabel = function (p) {
      if (p.kind === 'webgl') return T.errorSubCauses.webgl;
      if (p.kind === 'boot') return T.errorSubCauses.boot;
      if (p.kind === 'x') return p.sub ? T.errorSubCauses.script : T.errorCauses.x;
      return T.errorCauses[p.kind] || p.kind;
    };
    var errCauseColor = { webgl: 'var(--critical)', x: 'var(--critical)', boot: 'var(--warning)', t: 'var(--warning)', l: 'var(--s2)' };
    var todayDay = today(), partialLast = days.length >= 2 && days[days.length - 1].day === todayDay;
    var tick = function (day) { return days.length <= 7 ? dayText(day, { weekday: 'short', day: 'numeric' }) : shortDay(day); };
    var grid = h('div', { class: 'grid-2' }, wrap);

    // Chart 1: Daily Smooth motion (%) with 90% target reference line + deploy markers.
    var cSmooth = card(grid, idPrefix + '-smooth', T.dailySmooth, null, true);
    var smoothPts = days.map(function (d, i) {
      var v = d.smoothShare != null ? Math.round(d.smoothShare * 1000) / 10 : null;
      var rows = v == null ? [] : [{ value: I.pct(d.smoothShare), label: T.smooth, color: 'var(--s1)', swatch: 'line' }];
      if (d.frames) rows.push({ value: T.nFrames(d.frames) });
      return { title: longDay(d.day), tick: tick(d.day), value: v,
        tip: v == null ? { title: longDay(d.day), note: T.noNumbers } : { title: longDay(d.day), rows: rows, note: dayNotes(d, i) } };
    });
    draw(function () {
      if (cSmooth.chart.hidden) return;
      C.lineChart(cSmooth.chart, {
        points: smoothPts, color: 'var(--s1)', rtl: rtl(), name: T.dailySmooth, max: 100, height: 185,
        axis: function (v) { return v + '%'; }, format: function (v) { return Math.round(v) + '%'; },
        refLine: { value: 90, label: '90%' }, markers: markers, partialLast: partialLast,
        emptyText: T.noNumbers, keysHint: T.keysDays
      });
    }, cSmooth.chart);
    C.table(cSmooth.table, T.dailySmooth, [{ label: T.day }, { label: T.smooth, num: true }, { label: T.count, num: true }],
      days.slice().reverse().map(function (d) { return [longDay(d.day), I.pct(d.smoothShare), I.int(d.frames || 0)]; }));

    // Chart 2: Daily Avg Load Time (s) with error counts in tooltips + deploy markers.
    var cLoad = card(grid, idPrefix + '-load', T.dailyLoad, null, true);
    var loadPts = days.map(function (d, i) {
      var v = d.avgLoadMs != null ? d.avgLoadMs : null;
      var e = d.errors || { t: 0, x: 0, l: 0 }, errN = (e.t || 0) + (e.x || 0) + (e.l || 0);
      var rows = v == null ? [] : [{ value: secondsText(v), label: T.loadTime, color: 'var(--s1)', swatch: 'line' }];
      var dayP95 = I.p95Load(d.loadBuckets, d.p95LoadMs, d.p95LoadOpen);
      if (dayP95.ms != null) rows.push({ value: T.p95LoadShort(p95LoadText(dayP95.ms, dayP95.open)) });
      if (d.loads) rows.push({ value: T.nLoads(d.loads) });
      if (errN > 0) {
        var cause = I.errorBreakdown(e, d.errorSubs).map(function (p) { return p.count + ' ' + errCauseLabel(p); }).join(', ');
        rows.push({ value: I.int(errN), label: T.dailyErrors + (cause ? ' (' + cause + ')' : ''), color: 'var(--critical)', swatch: 'bar' });
      }
      return { title: longDay(d.day), tick: tick(d.day), value: v,
        tip: v == null && !errN ? { title: longDay(d.day), note: T.noNumbers } : { title: longDay(d.day), rows: rows, note: dayNotes(d, i) } };
    });
    var maxLoad = Math.max.apply(null, loadPts.map(function (p) { return p.value || 0; }).concat([0]));
    var loadAxisStep = maxLoad >= 300 ? 100 : maxLoad >= 50 ? 50 : 10;
    var loadAxisDecimals = maxLoad > 0 && maxLoad < 300 ? 2 : 1;
    draw(function () {
      if (cLoad.chart.hidden) return;
      C.lineChart(cLoad.chart, {
        points: loadPts, color: 'var(--s1)', rtl: rtl(), name: T.dailyLoad, height: 185, minStep: loadAxisStep,
        axis: function (v) { return I.decimal(v / 1000, loadAxisDecimals); }, format: function (v) { return secondsText(v); },
        markers: markers, partialLast: partialLast, emptyText: T.noNumbers, keysHint: T.keysDays
      });
    }, cLoad.chart);
    C.table(cLoad.table, T.dailyLoad, [{ label: T.day }, { label: T.loadTime, num: true }, { label: T.count, num: true }, { label: T.fails, num: true }],
      days.slice().reverse().map(function (d) {
        var e = d.errors || { t: 0, x: 0, l: 0 };
        return [longDay(d.day), secondsText(d.avgLoadMs), I.int(d.loads || 0), I.int((e.t || 0) + (e.x || 0) + (e.l || 0))];
      }));

    // Chart 3: Daily Error Rate (%) with mutually exclusive error-cause breakdown & 3% target ref line.
    var errTotals = { t: 0, x: 0, l: 0 }, errSubTotals = { webgl: 0, script: 0, boot: 0 };
    var errPts = days.map(function (d, i) {
      var e = d.errors || { t: 0, x: 0, l: 0 }, es = d.errorSubs || { webgl: 0, script: 0, boot: 0 };
      var errN = (e.t || 0) + (e.x || 0) + (e.l || 0), opens = d.opens || 0;
      errTotals.t += e.t || 0; errTotals.x += e.x || 0; errTotals.l += e.l || 0;
      errSubTotals.webgl += es.webgl || 0; errSubTotals.script += es.script || 0; errSubTotals.boot += es.boot || 0;
      var rate = opens > 0 ? errN / opens : (errN > 0 ? 1 : null);
      var pctVal = rate != null ? Math.round(rate * 1000) / 10 : null;
      var rows = rate == null ? [] : [{ value: I.pct(rate), label: T.errorRate + ' (' + I.int(errN) + ' / ' + T.nOpens(opens) + ')', color: 'var(--critical)', swatch: 'line' }];
      if (errN > 0) {
        I.errorBreakdown(e, es).forEach(function (p) {
          rows.push({ value: I.int(p.count), label: errCauseLabel(p), color: errCauseColor[p.kind] || 'var(--critical)', swatch: 'bar' });
        });
      }
      return { title: longDay(d.day), tick: tick(d.day), value: pctVal,
        tip: rate == null ? { title: longDay(d.day), note: T.noNumbers } : { title: longDay(d.day), rows: rows, note: dayNotes(d, i) } };
    });
    var cErr = card(grid, idPrefix + '-errors', T.dailyErrorRate, null, true);
    var maxErrPct = Math.max.apply(null, errPts.map(function (p) { return p.value || 0; }).concat([0]));
    draw(function () {
      if (cErr.chart.hidden) return;
      C.lineChart(cErr.chart, {
        points: errPts, color: 'var(--critical)', rtl: rtl(), name: T.dailyErrorRate, height: 185,
        max: Math.max(maxErrPct, 4), minStep: maxErrPct >= 10 ? 2 : 0.5,
        axis: function (v) { return (v < 10 && v % 1 ? I.decimal(v, 1) : Math.round(v)) + '%'; },
        format: function (v) { return (v > 0 && v < 1 ? '<1%' : Math.round(v) + '%'); },
        refLine: { value: 3, label: '3%' }, markers: markers, partialLast: partialLast,
        emptyText: T.noNumbers, keysHint: T.keysDays
      });
    }, cErr.chart);
    if ((errTotals.t + errTotals.x + errTotals.l) > 0) errorChips(cErr.foot, errTotals, errSubTotals);
    C.table(cErr.table, T.dailyErrorRate,
      [{ label: T.day }, { label: T.errorRate, num: true }, { label: T.fails, num: true }, { label: T.opens, num: true }, { label: T.errorCausesCol }],
      days.slice().reverse().map(function (d) {
        var e = d.errors || { t: 0, x: 0, l: 0 }, errN = (e.t || 0) + (e.x || 0) + (e.l || 0), opens = d.opens || 0;
        var rate = opens > 0 ? errN / opens : (errN > 0 ? 1 : null);
        var causes = errN > 0 ? I.errorBreakdown(e, d.errorSubs).map(function (p) { return I.int(p.count) + ' ' + errCauseLabel(p); }).join(', ') : '—';
        return [longDay(d.day), I.pct(rate), I.int(errN), I.int(opens), causes];
      }));

    // Chart 4: Daily Portal Web Vitals (LCP / INP / CLS single-axis segmented switcher + Google Good ref line).
    if (hasCwv) {
      var cCwv = card(grid, idPrefix + '-cwv', T.dailyCwv, null, true);
      var cwvItems = [];
      if (hasCwvLcp) cwvItems.push({ value: 'lcp', text: T.cwvShort.lcp });
      if (hasCwvInp) cwvItems.push({ value: 'inp', text: T.cwvShort.inp });
      if (hasCwvCls) cwvItems.push({ value: 'cls', text: T.cwvShort.cls });
      var cwvKey = idPrefix + '-cwv-m';
      var activeMetric = cwvItems.length > 1 ? choice(cCwv.tools, cwvKey, cwvItems, cwvItems[0].value, T.dailyCwv) : cwvItems[0].value;
      // Place metric switcher before the Show table button for balanced card header order.
      if (cCwv.tools.children.length > 1) cCwv.tools.insertBefore(cCwv.tools.lastElementChild, cCwv.tools.firstElementChild);
      var cwvSpec = {
        lcp: {
          val: function (w) { return w && w.avgLcpMs != null ? w.avgLcpMs : null; },
          ref: { value: 2500, label: '2.5 s' }, floor: 2800, minStep: 100,
          axis: function (v) { return I.decimal(v / 1000, 1) + 's'; },
          format: function (v) { return secondsText(v); }
        },
        inp: {
          val: function (w) { return w && w.avgInpMs != null ? w.avgInpMs : null; },
          ref: { value: 200, label: '200 ms' }, floor: 250, minStep: 50,
          axis: function (v) { return I.int(v) + 'ms'; },
          format: function (v) { return T.msValue(v); }
        },
        cls: {
          val: function (w) { return w && w.avgCls != null ? w.avgCls : null; },
          ref: { value: 0.1, label: '0.10' }, floor: 0.12, minStep: 0.05,
          axis: function (v) { return I.decimal(v, 2); },
          format: function (v) { return I.decimal(v, 3); }
        }
      }[activeMetric];
      var cwvPts = days.map(function (d, i) {
        var w = d.cwv, v = cwvSpec.val(w), rows = [];
        if (w) {
          var addVital = function (k, txt, good, nSamp) {
            if (txt == null) return;
            var lbl = T.cwvMetrics[k] + (good != null ? ' · ' + T.cwvGoodShare(I.pct(good)) : '') + (nSamp ? ' (' + T.cwvSamples(nSamp) + ')' : '');
            rows.push(k === activeMetric
              ? { value: txt, label: lbl, color: 'var(--s1)', swatch: 'line' }
              : { value: txt, label: lbl });
          };
          var order = activeMetric === 'inp' ? ['inp', 'lcp', 'cls'] : activeMetric === 'cls' ? ['cls', 'lcp', 'inp'] : ['lcp', 'inp', 'cls'];
          order.forEach(function (k) {
            if (k === 'lcp' && w.avgLcpMs != null) addVital('lcp', secondsText(w.avgLcpMs), w.lcpGoodShare, w.lcpSamples);
            if (k === 'inp' && w.avgInpMs != null) addVital('inp', T.msValue(w.avgInpMs), w.inpGoodShare, w.inpSamples);
            if (k === 'cls' && w.avgCls != null) addVital('cls', I.decimal(w.avgCls, 3), w.clsGoodShare, w.clsSamples);
          });
          if (w.avgFcpMs != null) rows.push({ value: secondsText(w.avgFcpMs), label: T.cwvMetrics.fcp });
          if (w.lightSessions > 0) rows.push({ value: T.lightModeHint(w.lightSessions) });
        }
        return { title: longDay(d.day), tick: tick(d.day), value: v,
          tip: !rows.length ? { title: longDay(d.day), note: T.noNumbers } : { title: longDay(d.day), rows: rows, note: dayNotes(d, i) } };
      });
      var maxCwv = Math.max.apply(null, cwvPts.map(function (p) { return p.value || 0; }).concat([0]));
      draw(function () {
        if (cCwv.chart.hidden) return;
        C.lineChart(cCwv.chart, {
          points: cwvPts, color: 'var(--s1)', rtl: rtl(), name: T.dailyCwv + ' (' + T.cwvShort[activeMetric] + ')', height: 185,
          max: Math.max(maxCwv, cwvSpec.floor), minStep: cwvSpec.minStep,
          axis: cwvSpec.axis, format: cwvSpec.format,
          refLine: cwvSpec.ref, markers: markers, partialLast: partialLast,
          emptyText: T.noNumbers, keysHint: T.keysDays
        });
      }, cCwv.chart);
      C.table(cCwv.table, T.dailyCwv,
        [{ label: T.day }, { label: T.cwvShort.lcp, num: true }, { label: T.cwvShort.inp, num: true }, { label: T.cwvShort.cls, num: true }, { label: T.playSessions, num: true }],
        days.slice().reverse().map(function (d) {
          var w = d.cwv;
          if (!w) return [longDay(d.day), '—', '—', '—', '0'];
          var samp = Math.max(w.lcpSamples || 0, w.inpSamples || 0, w.clsSamples || 0, w.fcpSamples || 0);
          return [
            longDay(d.day),
            w.avgLcpMs == null ? '—' : secondsText(w.avgLcpMs) + (w.lcpGoodShare != null ? ' (' + I.pct(w.lcpGoodShare) + ')' : ''),
            w.avgInpMs == null ? '—' : T.msValue(w.avgInpMs) + (w.inpGoodShare != null ? ' (' + I.pct(w.inpGoodShare) + ')' : ''),
            w.avgCls == null ? '—' : I.decimal(w.avgCls, 3) + (w.clsGoodShare != null ? ' (' + I.pct(w.clsGoodShare) + ')' : ''),
            I.int(samp)
          ];
        }));
    }
  }
  // PC health deep-dive: daily perf trends with deploy markers + per-game clickable table.
  function renderHealth(parent, k, fhCached, healthCached) {
    var T = t(), sec = section(parent, 'health', T.healthTitle);
    var health = healthCached || I.pcHealth(k), fh = fhCached || I.fleetHealth(k, INFO);
    perfTrendCharts(sec, k.perfDaily, 'overview-perf', { deploys: fh.deploys, builds: fh.builds });
    healthByGame(sec, health);
    link(h('p', { class: 'more-link' }, sec), '#/pcs', T.healthMore);
  }
  // By game: a table, critical problems first, with clickable game links and error-cause chips.
  function healthByGame(parent, health, id) {
    var T = t();
    var g = card(parent, id || 'game-health', T.byGame, T.byGameSub, false);
    var wrap = h('div', { class: 'table-wrap' }, g.chart);
    var tableEl = h('table', { class: 'data health' }, wrap);
    h('caption', { class: 'sr-only' }, tableEl, T.healthTitle + ': ' + T.byGame);
    var labels = [T.game, T.smooth, T.loadTime, T.inputDelay, T.fails, T.lookAt];
    var hr = h('tr', null, h('thead', null, tableEl));
    labels.forEach(function (label, i) { h('th', { scope: 'col', class: i && i < 5 ? 'num' : null }, hr, label); });
    var body = h('tbody', null, tableEl);
    var flagKeys = ['choppy', 'slowLoad', 'slowInput', 'fails'];
    top(id || 'health', health.rows).forEach(function (r) {
      var tr = h('tr', { 'data-slug': r.slug }, body);
      var th = h('th', { scope: 'row' }, tr);
      link(th, '#/game/' + encodeURIComponent(r.slug), gameName(r.slug), 'game-link');
      var p95Str = r.p95LoadMs != null ? p95LoadText(r.p95LoadMs, r.p95LoadOpen) : null;
      var loadTip = [p95Str ? T.p95LoadTip(p95Str) : '', r.loads ? T.nLoads(r.loads) : ''].filter(Boolean).join(' · ');
      var cells = [
        [I.pct(r.smooth), r.flagLevels.choppy || null, r.frames ? T.nFrames(r.frames) : ''],
        [secondsText(r.loadMs), r.flagLevels.slowLoad || null, loadTip],
        [I.pct(r.slowInput), r.flagLevels.slowInput || null, r.inputs ? T.nInputs(r.inputs) : ''],
        [I.int(r.fails), r.flagLevels.fails || null, '']
      ];
      cells.forEach(function (cell, i) {
        var lvl = cell[1];
        var cls = 'num' + (lvl ? ' is-flagged is-' + (lvl === 'crit' ? 'critical' : 'warn') : '');
        var td = h('td', { class: cls, 'data-label': labels[i + 1] }, tr);
        if (lvl) {
          h('span', { class: 'flag-dot is-' + (lvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, td);
          td.title = T.flag[flagKeys[i]] + (cell[2] ? ' · ' + cell[2] : '');
        } else if (cell[2]) td.title = cell[2];
        h('span', { dir: C.isNumeric(cell[0]) ? 'ltr' : null }, td, cell[0]);
        if (i === 1 && p95Str) h('span', { class: 'cell-sub' }, td, T.p95LoadShort(p95Str));
        if (i === 3 && r.fails > 0) errorChips(td, r.errors, r.errorSubs);
      });
      var flags = h('td', { class: 'flags' }, tr);
      if (!r.flags.length) h('span', { class: 'flag-ok' }, flags, T.noProblem);
      r.flags.forEach(function (f) { flagChip(flags, T.flag[f], r.flagLevels[f]); });
    });
    moreButton(g.foot, id || 'health', health.rows.length);
    return g;
  }
  function flagChip(parent, text, level) {
    var cls = 'flag' + (level === 'crit' ? ' is-critical' : level === 'warn' ? ' is-warn' : '');
    var flag = h('span', { class: cls }, parent);
    var svg = C.s('svg', { viewBox: '0 0 24 24', class: 'flag-icon', 'aria-hidden': 'true' }, flag);
    C.s('path', { d: 'M12 4 3 19h18L12 4Z' }, svg);
    h('span', null, flag, text);
    return flag;
  }
  ctx.flagChip = flagChip;
  ctx.deltaBadge = deltaBadge;
  ctx.errorChips = errorChips;
  ctx.loadMiniBar = loadMiniBar;
  ctx.LOAD_COLORS = LOAD_COLORS;
  ctx.sampleChip = sampleChip;
  ctx.perfTrendCharts = perfTrendCharts;

  // ---- start ----------------------------------------------------------------------------
  var lastWidth = 0, resizeTimer = 0;
  function onResize() {
    var w = $('dash').clientWidth;
    if (Math.abs(w - lastWidth) < 2) return;
    lastWidth = w;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { C.hideTip(); redrawCharts(); }, 120);
  }
  if (window.ResizeObserver) new ResizeObserver(onResize).observe($('dash'));
  else window.addEventListener('resize', onResize);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') C.hideTip(); });

  applyTheme();
  applyLang();
  $('demoLink').href = '?demo';
  $('demoSignIn').href = location.pathname;
  document.body.classList.remove('booting');
  if (state.demo || state.token) showDash();
  else showSignIn(null);
}());
