/*
 * Insights for the dashboard: pure functions over the KPI JSON of
 * GET /v1/admin/kpis (the repository README.md). No DOM, no clock, no network: the same
 * input always gives the same output, so test/dashboard-insights.test.mjs
 * can check every rule. The page uses window.SGInsights; Node loads this file as
 * a plain script (module.exports when CommonJS is around).
 *
 * Nothing is hidden: every group the server sends is described, even one session.
 * Play sessions are anonymous: every number is about play, never about who played.
 * A number based on fewer than SMALL_TRIES tries carries small: true (the page
 * shows a "based on 12 tries so far" chip next to it).
 * An answer from an older server may still mark a group { suppressed: true }:
 * such a group has no numbers, so it is left out.
 *
 * Difficulty check (one game):
 *   tries        rounds started. MIN_TRIES or more: a verdict. MIN_EARLY_TRIES to
 *                MIN_TRIES - 1: the same rules, marked early: true ("early sign").
 *                Fewer: "not enough tries yet", with the numbers shown. When the
 *                server does not report tries, at least MIN_SESSIONS_NO_TRIES play
 *                sessions instead.
 *   win rate     wins / (wins + losses) — rounds that ended with a winner.
 *   quit rate    rounds left unfinished / rounds started (dropOffRate).
 *   too hard     win rate under 40 %, or 30 % or more of the rounds left unfinished
 *                while they win under 90 % of the rounds they finish (a game they
 *                nearly always win but often leave, such as one that cannot be lost,
 *                is not too hard: "where children stop" shows it).
 *   too easy     win rate 90 % or more and fewer than 10 % left unfinished.
 *   about right  everything in between.
 *   no winner    games whose rounds never end in a win or a loss (endless runs,
 *                two players on one PC): not rated.
 *   When a game has only the completion rate (wins / rounds started, from an older
 *   server), too hard is under 30 % and too easy 85 % or more.
 *
 * Every rate is compared as the whole percentage the page shows (79.6 % counts as
 * 80 %), so a label never contradicts the number next to it.
 *
 * Insights: at most five sentences. Each kind has its own rule below (STUCK_*,
 * RETURN_*, ...) and a deterministic order (a number, then the slug, then the id).
 * One sentence per kind, in KIND_ORDER; while fewer than five, a second pass adds
 * each kind's next candidate in the same order.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.SGInsights = api;
}(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const T = Object.freeze({
    MIN_TRIES: 20,
    MIN_EARLY_TRIES: 10,       // 10-19 tries: an early sign
    MIN_SESSIONS_NO_TRIES: 5,
    HARD_WIN: 0.40,
    HARD_QUIT: 0.30,
    EASY_WIN: 0.90,
    EASY_QUIT: 0.10,
    HARD_COMPLETION: 0.30,
    EASY_COMPLETION: 0.85,
    STUCK_MIN_TRIES: 20,       // a level needs 20 tries ...
    STUCK_RATE: 0.25,          // ... and a quarter of them left unfinished
    RETURN_MIN_OPENS: 20,
    RETURN_RATE: 0.5,
    FAIL_MIN_OPENS: 20,
    FAIL_MIN: 3,               // at least 3 failed starts ...
    FAIL_RATE: 0.03,           // ... and 3 in every 100 opens
    SLOW_LOAD_MS: 400,
    SLOW_LOAD_MIN: 10,         // loads measured
    CHOPPY_SMOOTH: 0.90,       // under 90 % smooth picture updates
    SLOW_INPUT: 0.10,          // 10 % of clicks and key presses answered in 50 ms or more
    DEVICE_MIN_SESSIONS: 10,
    DEVICE_SMOOTH: 0.85,       // a PC type under 85 % smooth motion ...
    DEVICE_GAP: 0.05,          // ... and 5 points below the best
    TREND_DAYS: 7,
    TREND_MIN: 20,             // play sessions in the earlier week
    TREND_CHANGE: 0.10,
    REGRESS_MIN_OPENS: 10,     // organic opens in both recent 7d and prior window
    REGRESS_AVG_DROP: 0.35,    // >= 35 % drop in recent 7d avg play time vs prior
    REGRESS_BOUNCE_JUMP: 0.20, // >= +20 pp jump in bounce <25s vs prior
    HEARTS_MIN: 3,             // net hearts before a game is called the most hearted
    SMALL_TRIES: 20            // fewer tries than this carries the small-sample chip
  });
  // Performance regression (7d vs prior 21d) & tiered severity thresholds (kept separate from T).
  const PERF_T = Object.freeze({
    MIN_FRAMES: 500,           // min frames in both windows for smoothness regression
    SMOOTH_MIN_OPENS: 25,      // min visits/opens in both windows for smoothness regression (prevents single-visit outlier alerts)
    SMOOTH_MIN_PCS: 3,         // min distinct PCs (when per-game PC/device breakdown is available) for smoothness regression
    OUTLIER_PC_SHARE: 0.35,    // max single-PC frame share without leave-one-PC-out confirmation
    MIN_CHOPPY_FRAMES: 300,    // min frames before flagging a game choppy in pcHealth
    SMOOTH_DROP: 0.05,         // >= 5 pp drop in smooth motion
    MIN_LOADS: 10,             // min loads in both windows for load-time regression
    LOAD_PCT: 0.40,            // >= +40% relative load jump ...
    LOAD_MS: 400,              // ... and >= +400 ms absolute jump
    MIN_OPENS: 20,             // min opens in both windows for error-rate spike
    FAIL_JUMP: 0.02,           // >= +2 pp error-rate jump
    CRIT_SMOOTH: 0.80,         // < 80% smooth = critical red (80-89% = soft amber warning)
    CRIT_STALL: 0.01,          // >= 1% severe >250ms stalls = critical
    CRIT_LOAD_MS: 1500,        // >= 1.5s load = critical (0.4-1.4s = warning)
    CRIT_SLOW_INPUT: 0.20,     // >= 20% slow input = critical (10-19% = warning)
    CRIT_FAIL_RATE: 0.05,      // >= 5% fail rate = critical
    CRIT_SCRIPT_ERRS: 3,       // >= 3 JS script crashes (x) = critical
    MIN_INPUTS: 20,            // sample-size floor for input-latency confidence
    DEPLOY_MIN_SESSIONS: 10,   // min sessions per build before deploy gate judges regressed/improved
    DEPLOY_MIN_FRAMES: 500,    // min frames per build for smoothness delta judgment
    DEPLOY_MIN_LOADS: 10,      // min loads per build for load-time delta judgment
    DEPLOY_MIN_LCP: 10,        // min LCP samples per build for LCP delta judgment
    DEPLOY_MIN_INP: 10,        // min INP samples per build for INP delta judgment
    DEPLOY_MIN_OPENS: 20,      // min opens per build for fail-rate delta & baseline eligibility
    DEPLOY_FAIL_JUMP: 0.02,    // >= +2 pp fail-rate jump ...
    DEPLOY_FAIL_MIN: 0.03,     // ... with >= 3% current fail rate triggers regressed
    DEPLOY_LCP_DROP: 0.05,     // >= 5 pp drop in LCP good share triggers regressed (immune to idle-tab mean spikes)
    DEPLOY_INP_DROP: 0.05      // >= 5 pp drop in INP good share triggers regressed
  });
  const KIND_ORDER = ['regression', 'health', 'stuck', 'hard', 'favourite', 'returning', 'trend', 'easy', 'hearts'];
  const MAX_INSIGHTS = 5;
  const VERDICT_RANK = { hard: 0, easy: 1, right: 2, few: 3, none: 4, missing: 5 };
  // An early sign sorts after the firm verdict of the same kind.
  const rank = v => VERDICT_RANK[v.code] + (v.early ? 0.5 : 0);

  // Unicode isolates keep numbers and Latin slugs in order inside Arabic text.
  const LRI = '\u2066', FSI = '\u2068', PDI = '\u2069';
  const iso = text => LRI + text + PDI;

  // Every group has numbers, except one an older server sent as { suppressed: true }.
  const shown = g => !!g && typeof g === 'object' && g.suppressed !== true;
  const list = v => Array.isArray(v) ? v : [];
  const num = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
  // A rate as shown: a whole percentage (null stays null).
  const shownRate = v => { const r = num(v); return r === null ? null : Math.round(r * 100) / 100; };
  const sum = arr => list(arr).reduce((a, b) => a + (num(b) || 0), 0);
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const byLevel = (a, b) => cmp(a.slug, b.slug) ||
    String(a.id).localeCompare(String(b.id), 'en', { numeric: true }) || cmp(a.id, b.id);

  // ---- numbers -------------------------------------------------------------
  // Western digits in both languages (the site's convention), comma groups.
  function int(n) {
    const v = Math.round(num(n) || 0);
    return v.toLocaleString('en-US');
  }
  function decimal(n, digits) {
    const v = num(n) || 0;
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  // One decimal only when it says something: 8.2, 4.5, 12.
  function short(n) {
    const v = num(n) || 0;
    return Math.abs(v) >= 10 ? int(v) : v.toLocaleString('en-US', { maximumFractionDigits: 1 });
  }
  // 0..1 -> "64%"; a non-zero share that rounds to 0 or 100 says so. No rate: the dash the tiles show.
  function pct(rate) {
    const r = num(rate);
    if (r === null) return '—';
    const p = Math.round(r * 100);
    if (p === 0 && r > 0) return '<1%';
    if (p === 100 && r < 1) return '>99%';
    return p + '%';
  }
  // Bidi-safe percentage for Arabic prose: isolates <1% and >99% so RTL does not mirror < / >.
  const pctAr = rate => { const s = pct(rate); return /^[<>]/.test(s) ? iso(s) : s; };
  // Minutes as the reader thinks of them: "45 min", "4.5 h", "378 h".
  function duration(minutes, lang) {
    const m = num(minutes) || 0;
    const hours = m >= 120;
    const value = short(hours ? m / 60 : m);
    // The unit agrees with the number as shown ("4.5 ساعة", "5 ساعات", "1 minute").
    const shownNumber = Number(value.replace(/,/g, ''));
    const unit = lang === 'ar'
      ? arWord(shownNumber, hours ? ['ساعة', 'ساعتان', 'ساعات', 'ساعة'] : ['دقيقة', 'دقيقتان', 'دقائق', 'دقيقة'])
      : (hours ? 'hours' : shownNumber === 1 ? 'minute' : 'minutes');
    return { value, unit, text: value + ' ' + unit };
  }
  function seconds(ms) { return decimal((num(ms) || 0) / 1000, 1); }

  // Arabic number agreement after a written number: [one, two, 3-10, other].
  // Fractions and 11+ take the singular; the last two digits decide past 100. A hundred or
  // more ending in 00, 01 or 02 takes the singular genitive: the "other" form without its
  // accusative ending (يومًا -> 100 يوم, صفًّا -> 100 صفّ; مرة stays مرة).
  function arWord(n, forms) {
    if (!Number.isInteger(n)) return forms[3];
    const m = n % 100;
    if (n === 1) return forms[0];
    if (n === 2) return forms[1];
    if (m >= 3 && m <= 10) return forms[2];
    if (n >= 100 && m <= 2) return forms[3].replace(/ً(ّ?)ا(?=\s|$)/g, '$1');
    return forms[3];
  }
  // "5 مرات", "مرة واحدة", "مرتين" (after a verb).
  function arTimes(n) {
    if (n === 1) return 'مرة واحدة';
    if (n === 2) return 'مرتين';
    return int(n) + ' ' + arWord(n, ['مرة', 'مرتان', 'مرات', 'مرة']);
  }
  const enTimes = n => n === 1 ? 'once' : n === 2 ? 'twice' : int(n) + ' times';

  // ---- labels ----------------------------------------------------------------
  // A game's name from the site's catalog entry ({ slug, title, en }): the Arabic
  // title, or in English the first words of the search name, up to the first word
  // in lower case or one that repeats an earlier word ("Bubble Bop beginner …" ->
  // "Bubble Bop", "Dino 3D Dino3D …" -> "Dino 3D"). '' when there is none.
  function catalogName(entry, lang) {
    if (!entry || typeof entry !== 'object') return '';
    if (lang === 'ar') return typeof entry.title === 'string' ? entry.title.trim() : '';
    const out = [];
    for (const w of String(entry.en || '').split(/\s+/).filter(Boolean)) {
      if (out.length >= 4 || /^[a-z]/.test(w)) break;
      const low = w.toLowerCase();
      if (out.some(o => low.startsWith(o.toLowerCase()))) break;
      out.push(w);
    }
    return out.join(' ');
  }
  // Round ids are the games' own (Kit.stats.round): L3, w1-2, w1L2, w1P, arena2, s4, vs-easy, cpu1, endless, ...
  const VS_DIFF = {
    easy: { en: 'easy match', ar: 'مباراة سهلة' },
    medium: { en: 'medium match', ar: 'مباراة متوسطة' },
    hard: { en: 'hard match', ar: 'مباراة صعبة' }
  };
  function levelLabel(id, lang) {
    const ar = lang === 'ar';
    const raw = String(id);
    const colon = raw.indexOf(':');
    const base = colon < 0 ? raw : raw.slice(0, colon);
    const extra = colon < 0 ? '' : ' (' + (ar ? iso(raw.slice(colon + 1)) : raw.slice(colon + 1)) + ')';
    let m;
    if ((m = /^L(\d+)$/.exec(base))) return (ar ? 'المرحلة ' : 'level ') + m[1] + extra;
    if ((m = /^w(\d+)-(\d+)$/.exec(base))) return (ar ? 'العالم ' + m[1] + '، المرحلة ' + m[2] : 'world ' + m[1] + ', level ' + m[2]) + extra;
    if ((m = /^w(\d+)L(\d+)$/i.exec(base))) return (ar ? 'العالم ' + m[1] + '، المرحلة ' + m[2] : 'world ' + m[1] + ', level ' + m[2]) + extra;
    if ((m = /^w(\d+)P$/i.exec(base))) return (ar ? 'ملعب العالم ' + m[1] : 'world ' + m[1] + ' playground') + extra;
    if ((m = /^stage-?(\d+)$/i.exec(base))) return (ar ? 'المرحلة ' : 'stage ') + m[1] + extra;
    if ((m = /^arena-?(\d+)$/.exec(base))) return (ar ? 'الساحة ' : 'arena ') + m[1] + extra;
    if ((m = /^trick-?(\d+)$/.exec(base))) return (ar ? 'الخدعة ' : 'trick shot ') + m[1] + extra;
    if ((m = /^s(\d+)$/.exec(base))) return (ar ? 'اللوحة ' + iso(m[1] + '×' + m[1]) : m[1] + '×' + m[1] + ' board') + extra;
    if ((m = /^vs-(easy|medium|hard)$/i.exec(base))) return VS_DIFF[m[1].toLowerCase()][ar ? 'ar' : 'en'] + extra;
    if ((m = /^cpu(\d+)$/i.exec(base))) return (ar ? 'الخصم ' : 'opponent ') + m[1] + extra;
    if (base === 'endless') return (ar ? 'اللعب المتواصل' : 'endless mode') + extra;
    if (base === 'heist') return (ar ? 'المهمة الكبرى' : 'the heist') + extra;
    if (base === 'solo') return (ar ? 'اللعب الفردي' : 'solo match') + extra;
    if (base === 'free') return (ar ? 'اللعب الحر' : 'free play') + extra;
    return ar ? 'جولة «' + FSI + raw + PDI + '»' : 'round “' + raw + '”';
  }
  // Processor, memory and screen buckets are "the largest bucket at or below the
  // PC's value" (js/telemetry.js): 4 cores means 4 to 7.
  const DEVICE_LABELS = {
    cores: {
      en: { 1: '1 core', 2: '2–3 cores', 4: '4–7 cores', 8: '8–15 cores', 16: '16 or more cores' },
      ar: { 1: 'نواة واحدة', 2: iso('2–3') + ' أنوية', 4: iso('4–7') + ' أنوية', 8: iso('8–15') + ' نواة', 16: '16 نواة أو أكثر' }
    },
    memory: {
      en: { 0: 'Unknown', 1: '1 GB', 2: '2 GB', 4: '4 GB', 8: '8 GB or more' },
      ar: { 0: 'غير معروف', 1: '1 غيغابايت', 2: '2 غيغابايت', 4: '4 غيغابايت', 8: '8 غيغابايت أو أكثر' }
    },
    screen: {
      en: { 1366: 'under 1600 px', 1600: '1600–1919 px', 1920: '1920–2559 px', 2560: '2560 px or more' },
      ar: { 1366: 'أقل من 1600 بكسل', 1600: iso('1600–1919') + ' بكسل', 1920: iso('1920–2559') + ' بكسل', 2560: '2560 بكسل أو أكثر' }
    }
  };
  function deviceLabel(dimension, value, lang) {
    const table = DEVICE_LABELS[dimension] && DEVICE_LABELS[dimension][lang === 'ar' ? 'ar' : 'en'];
    return table && Object.hasOwn(table, value) ? table[value] : String(value);
  }
  // "PCs with 2–3 processor cores" / "الأجهزة التي يحوي معالجها 2–3 أنوية".
  function devicePhrase(dimension, value, lang) {
    const label = deviceLabel(dimension, value, lang);
    if (lang === 'ar') return dimension === 'cores' ? 'يحوي معالجها ' + label : dimension === 'memory' ? (value === 0 ? 'ذاكرتها غير معروفة' : 'ذاكرتها ' + label) : 'عرض شاشتها ' + label;
    return dimension === 'cores' ? label.replace(/cores?$/, c => 'processor ' + c) : dimension === 'memory' ? (value === 0 ? 'unknown memory' : label + ' of memory') : 'a screen ' + label + ' wide';
  }

  // ---- derived views (the page draws these; the sentences use them too) -----
  const totalsShown = k => !!k && shown(k.totals);
  const opensOf = g => num(g.opens) || 0;
  // The small-sample rule: fewer than 20 tries (a count the server did not send says
  // nothing either way).
  function small(tries) {
    const t = num(tries);
    return t !== null && t < T.SMALL_TRIES;
  }

  // Favourite games: the most opened first.
  function favourites(kpis) {
    const total = totalsShown(kpis) ? num(kpis.totals.gameOpens) : null;
    const rows = list(kpis && kpis.games).filter(shown).map(g => ({
      slug: g.slug, opens: opensOf(g), sessions: num(g.sessions) || 0,
      engagedMinutes: num(g.engagedMinutes) || 0, avgSec: num(g.avgEngagedSecPerOpen),
      share: total ? opensOf(g) / total : null
    })).sort((a, b) => b.opens - a.opens || b.sessions - a.sessions || cmp(a.slug, b.slug));
    return { rows };
  }

  // Levels most often left unfinished; a level's small-sample chip rests on its tries.
  // Excludes local 2-player shared-PC rounds and open-ended/sandbox/clicker modes that never emit win/loss.
  const DUO_ROUND_RE = /(?:^|[:_-])(?:duo|local|pvp|duel|2p)(?:$|[:_-])/i;
  const OPEN_ENDED_ROUND_RE = /^(?:endless|free|creative|sandbox|main|place\d+|practice)$/i;
  function stuckLevels(kpis, minTries) {
    const min = minTries == null ? T.STUCK_MIN_TRIES : minTries;
    const openEndedGames = new Set();
    for (const g of list(kpis && kpis.games).filter(shown)) {
      const gc = (g.rounds && g.rounds.codes) || {};
      if (((num(gc.w) || 0) + (num(gc.l) || 0)) === 0 && ((num(gc.d) || 0) + (num(gc.e) || 0)) > 0) {
        openEndedGames.add(g.slug);
      }
    }
    const rows = list(kpis && kpis.levels).filter(shown).filter(l => {
      const idStr = String(l.id || '');
      if (DUO_ROUND_RE.test(idStr)) return false;
      const lc = l.codes || {};
      const wl = (num(lc.w) || 0) + (num(lc.l) || 0);
      if (wl === 0) {
        const de = (num(lc.d) || 0) + (num(lc.e) || 0);
        if (de > 0 || OPEN_ENDED_ROUND_RE.test(idStr) || openEndedGames.has(l.slug)) return false;
      }
      return true;
    }).map(l => {
      const starts = num(l.starts) || 0, quits = num(l.codes && l.codes.q) || 0;
      return { slug: l.slug, id: l.id, starts, quits, rate: starts ? quits / starts : null, sessions: num(l.sessions) || 0,
        small: small(starts) };
    }).filter(l => l.starts >= min && l.quits > 0)
      .sort((a, b) => b.rate - a.rate || b.quits - a.quits || b.starts - a.starts || byLevel(a, b));
    return { rows };
  }

  // One cell of the difficulty check.
  // input: { tries (null when unknown), sessions, winRate, dropOffRate, completionRate, winnable }
  // 10-19 tries give the same verdict with early: true ("early sign").
  function verdict(cell) {
    if (!cell || cell.suppressed) return { code: 'missing' };
    const tries = num(cell.tries), sessions = num(cell.sessions) || 0;
    if (cell.winnable === false) return { code: 'none', tries };
    if (tries !== null ? tries < T.MIN_EARLY_TRIES : sessions < T.MIN_SESSIONS_NO_TRIES) return { code: 'few', tries };
    const v = judge(cell, tries);
    if (tries !== null && tries < T.MIN_TRIES && v.code !== 'none' && v.code !== 'few') v.early = true;
    return v;
  }
  function judge(cell, tries) {
    const win = shownRate(cell.winRate), quit = shownRate(cell.dropOffRate), done = shownRate(cell.completionRate);
    // undefined: an older server without the win rate for this group; null: no
    // round of this group ended in a win or a loss.
    if (cell.winRate !== undefined) {
      const q = quit === null ? 0 : quit;
      if (win === null) return q >= T.HARD_QUIT ? { code: 'hard', basis: 'quit', win, quit: q, tries } : { code: 'none', tries };
      if (win < T.HARD_WIN || (q >= T.HARD_QUIT && win < T.EASY_WIN)) return { code: 'hard', basis: 'win', win, quit: q, tries };
      if (win >= T.EASY_WIN && q < T.EASY_QUIT) return { code: 'easy', basis: 'win', win, quit: q, tries };
      return { code: 'right', basis: 'win', win, quit: q, tries };
    }
    if (done === null) return { code: 'few', tries };
    if (done < T.HARD_COMPLETION) return { code: 'hard', basis: 'completion', done, tries };
    if (done >= T.EASY_COMPLETION) return { code: 'easy', basis: 'completion', done, tries };
    return { code: 'right', basis: 'completion', done, tries };
  }

  // The difficulty grid: every game, its verdict and how its rounds end.
  function difficultyGrid(kpis) {
    const rows = list(kpis && kpis.games).filter(shown).map(g => {
      const codes = (g.rounds && g.rounds.codes) || {};
      const w = num(codes.w) || 0, l = num(codes.l) || 0, q = num(codes.q) || 0, d = num(codes.d) || 0, e = num(codes.e) || 0;
      const ended = w + l + q + d + e;
      const tries = num(g.rounds && g.rounds.starts) || 0;
      const winnable = w + l > 0;
      const winRate = g.winRate === undefined ? (winnable ? w / (w + l) : null) : num(g.winRate);
      const main = verdict({ tries, sessions: g.sessions, winRate, dropOffRate: g.dropOffRate, completionRate: g.completionRate, winnable });
      return {
        slug: g.slug, tries, verdict: main, small: small(tries),
        outcomes: { won: w, lost: l, unfinished: q, other: d + e, ended },
        winRate   // wins / (wins + losses), the number the verdict compares (null: no winner)
      };
    }).sort((a, b) => rank(a.verdict) - rank(b.verdict) || (a.verdict.win ?? 2) - (b.verdict.win ?? 2) || b.tries - a.tries || cmp(a.slug, b.slug));
    // Whether a verdict needed the fallback rule, so the page explains it only then.
    return { rows, byCompletion: rows.some(r => r.verdict.basis === 'completion') };
  }

  // Coming back: the share of a game's opens on a PC where it had been opened before.
  // Combines client playsBefore (>0) with server-derived cross-session PC repeat opens on
  // historical pre-fix visits where playsBefore was reported as 0.
  function returning(kpis, minOpens) {
    const min = minOpens == null ? 1 : minOpens;
    let all = 0, back = 0;
    const rows = list(kpis && kpis.games).filter(shown).map(g => {
      const pb = list(g.replay && g.replay.playsBefore);
      const total = sum(pb), first = num(pb[0]) || 0;
      const pcExtra = Math.min(first, Math.max(0, num(g.replay && g.replay.pcRepeatOpens) || 0));
      const ret = total - first + pcExtra;
      all += total; back += ret;
      return { slug: g.slug, opens: total, back: ret, share: total ? ret / total : null, buckets: pb.slice() };
    }).filter(r => r.opens >= min && r.share !== null)
      .sort((a, b) => b.share - a.share || b.opens - a.opens || cmp(a.slug, b.slug));
    return { rows, overall: all ? back / all : null, opens: all, back };
  }

  // Automated 7d-vs-prior regression detector over organic (non-Surprise) play: flags any game
  // whose recent 7d avg time drops >= 35% or whose bounce <25s jumps >= +20pp vs the prior window.
  function regressions(kpis) {
    const tw = kpis && kpis.trendWindow && typeof kpis.trendWindow === 'object' ? kpis.trendWindow : null;
    const recentDays = (tw && num(tw.recentDays)) || 7;
    const priorDays = (tw && num(tw.priorDays)) || 21;
    const rows = [];
    for (const g of list(kpis && kpis.games).filter(shown)) {
      const tr = g.trend, rec = tr && tr.recent, pri = tr && tr.prior;
      if (!rec || !pri) continue;
      const recOpens = num(rec.opens) || 0, priOpens = num(pri.opens) || 0;
      if (recOpens < T.REGRESS_MIN_OPENS || priOpens < T.REGRESS_MIN_OPENS) continue;
      const recAvg = num(rec.avgSec), priAvg = num(pri.avgSec);
      const recB25 = num(rec.bounce25Rate), priB25 = num(pri.bounce25Rate);
      const avgDrop = priAvg && priAvg > 0 && recAvg !== null ? (priAvg - recAvg) / priAvg : null;
      const bounceJump = recB25 !== null && priB25 !== null ? recB25 - priB25 : null;
      const dropped = avgDrop !== null && shownRate(avgDrop) >= T.REGRESS_AVG_DROP;
      const jumped = bounceJump !== null && Math.round((shownRate(recB25) - shownRate(priB25)) * 100) >= Math.round(T.REGRESS_BOUNCE_JUMP * 100);
      if (!dropped && !jumped) continue;
      rows.push({
        slug: g.slug, recentOpens: recOpens, priorOpens: priOpens,
        recentAvgSec: recAvg, priorAvgSec: priAvg, avgDrop,
        recentBounce25: recB25, priorBounce25: priB25, bounceJump,
        dropped, jumped, recentDays, priorDays,
        severity: Math.max(dropped ? avgDrop : 0, jumped ? bounceJump : 0)
      });
    }
    rows.sort((a, b) => b.severity - a.severity || (b.avgDrop ?? -1) - (a.avgDrop ?? -1) ||
      (b.bounceJump ?? -1) - (a.bounceJump ?? -1) || b.recentOpens - a.recentOpens || cmp(a.slug, b.slug));
    return { rows, recentDays, priorDays };
  }

  // Guard against low-visit / single-PC frame dominance on smoothness regressions:
  // when per-game PC or device-tier breakdown is present, requires >= SMOOTH_MIN_PCS distinct
  // PCs and confirms the >=5pp drop persists after excluding the single worst/outlier PC or tier.
  function smoothOutlierBlocked(g, rec, rFrames, rSmooth, pSmooth, opts) {
    const dropThresh = Math.round(PERF_T.SMOOTH_DROP * 100);
    const o = opts && typeof opts === 'object' ? opts : null;
    const rawPcs = Array.isArray(rec.pcRows) ? rec.pcRows
      : Array.isArray(g.pcRows) ? g.pcRows
        : (o && o.gamePcs && Array.isArray(o.gamePcs[g.slug]) ? o.gamePcs[g.slug] : null);
    const activePcs = rawPcs
      ? rawPcs.filter(p => p && (num(p.frames) || 0) > 0 && num(p.smoothShare) !== null)
      : null;
    const pcCount = num(rec.pcs) ?? (activePcs ? activePcs.length : null);
    if (pcCount !== null && pcCount < PERF_T.SMOOTH_MIN_PCS) return true;
    if (activePcs && activePcs.length) {
      let totalF = 0, totalF0 = 0, worstBad = -1, worstF = 0, worstF0 = 0;
      for (const p of activePcs) {
        const pf = num(p.frames) || 0, ps = num(p.smoothShare);
        const pf0 = pf * ps, bad = pf - pf0;
        totalF += pf; totalF0 += pf0;
        if (bad > worstBad || (bad === worstBad && pf > worstF)) {
          worstBad = bad; worstF = pf; worstF0 = pf0;
        }
      }
      const remF = totalF - worstF;
      if (remF < PERF_T.MIN_FRAMES) return true;
      const remSmooth = (totalF0 - worstF0) / remF;
      if (Math.round((pSmooth - remSmooth) * 100) < dropThresh) return true;
    }
    const topPc = rec.topPc && typeof rec.topPc === 'object' ? rec.topPc : null;
    if (topPc) {
      const tf = num(topPc.frames) || 0, ts = num(topPc.smoothShare);
      if (tf > 0 && ts !== null && rFrames > tf) {
        const remF = rFrames - tf;
        if (remF < PERF_T.MIN_FRAMES) return true;
        const remSmooth = Math.max(0, Math.min(1, (rFrames * rSmooth - tf * ts) / remF));
        if (Math.round((pSmooth - remSmooth) * 100) < dropThresh) return true;
      }
    } else {
      const topShare = num(rec.maxPcFrameShare);
      if (topShare !== null && topShare >= PERF_T.OUTLIER_PC_SHARE) {
        const withoutTop = num(rec.smoothWithoutTopPc);
        if (withoutTop === null || Math.round((pSmooth - withoutTop) * 100) < dropThresh) return true;
      }
    }
    const devSrc = (rec.devices && typeof rec.devices === 'object' ? rec.devices : null) ||
      (g.devices && typeof g.devices === 'object' ? g.devices : null) ||
      (o && o.gameDevices && o.gameDevices[g.slug] && typeof o.gameDevices[g.slug] === 'object' ? o.gameDevices[g.slug] : null);
    const coreTiers = devSrc && Array.isArray(devSrc.cores)
      ? devSrc.cores.filter(d => d && (num(d.frames) || 0) > 0 && num(d.smoothShare) !== null)
      : [];
    if (coreTiers.length >= 2) {
      let healthyF = 0, healthyF0 = 0, outlierF = 0;
      for (const d of coreTiers) {
        const df = num(d.frames) || 0, ds = num(d.smoothShare), dSess = num(d.sessions) || 0;
        if (dSess < PERF_T.SMOOTH_MIN_PCS) outlierF += df;
        else { healthyF += df; healthyF0 += df * ds; }
      }
      if (outlierF > 0 && healthyF >= PERF_T.MIN_FRAMES) {
        const healthySmooth = healthyF0 / healthyF;
        if (Math.round((pSmooth - healthySmooth) * 100) < dropThresh) return true;
      }
    }
    return false;
  }

  // 7d-vs-prior performance regression detector: smoothness drop >=5pp (with multi-visit & multi-PC
  // outlier guards), load jump >=+40% & >=+400ms, or error-rate spike >=+2pp, plus fleet-wide deltas.
  function perfRegressions(kpis, opts) {
    const tw = kpis && kpis.trendWindow && typeof kpis.trendWindow === 'object' ? kpis.trendWindow : null;
    const recentDays = (tw && num(tw.recentDays)) || 7;
    const priorDays = (tw && num(tw.priorDays)) || 21;
    const rows = [];
    const fleet = {
      rec: { f0: 0, frames: 0, loadSum: 0, loads: 0, errors: 0, opens: 0 },
      pri: { f0: 0, frames: 0, loadSum: 0, loads: 0, errors: 0, opens: 0 }
    };
    let hasTrend = false;
    for (const g of list(kpis && kpis.games).filter(shown)) {
      const tr = g.trend, rec = tr && tr.recent, pri = tr && tr.prior;
      if (!rec || !pri) continue;
      const rFrames = num(rec.frames) || 0, pFrames = num(pri.frames) || 0;
      const rSmooth = num(rec.smoothShare), pSmooth = num(pri.smoothShare);
      const rLoads = num(rec.loads) || 0, pLoads = num(pri.loads) || 0;
      const rLoad = num(rec.avgLoadMs), pLoad = num(pri.avgLoadMs);
      const rOpens = num(rec.allOpens) || 0, pOpens = num(pri.allOpens) || 0;
      const rVisits = num(rec.allOpens) ?? num(rec.opens) ?? 0;
      const pVisits = num(pri.allOpens) ?? num(pri.opens) ?? 0;
      const rErrs = num(rec.errors) || 0, pErrs = num(pri.errors) || 0;
      const rFail = num(rec.failRate), pFail = num(pri.failRate);
      if (rFrames || pFrames || rLoads || pLoads || rOpens || pOpens) hasTrend = true;
      if (rFrames && rSmooth !== null) { fleet.rec.f0 += rFrames * rSmooth; fleet.rec.frames += rFrames; }
      if (pFrames && pSmooth !== null) { fleet.pri.f0 += pFrames * pSmooth; fleet.pri.frames += pFrames; }
      if (rLoads && rLoad !== null) { fleet.rec.loadSum += rLoads * rLoad; fleet.rec.loads += rLoads; }
      if (pLoads && pLoad !== null) { fleet.pri.loadSum += pLoads * pLoad; fleet.pri.loads += pLoads; }
      fleet.rec.errors += rErrs; fleet.rec.opens += rOpens;
      fleet.pri.errors += pErrs; fleet.pri.opens += pOpens;

      const smoothSampleOk = rFrames >= PERF_T.MIN_FRAMES && pFrames >= PERF_T.MIN_FRAMES &&
        rVisits >= PERF_T.SMOOTH_MIN_OPENS && pVisits >= PERF_T.SMOOTH_MIN_OPENS &&
        rSmooth !== null && pSmooth !== null;
      const smoothDrop = smoothSampleOk ? pSmooth - rSmooth : null;
      const smoothDropped = smoothDrop !== null &&
        Math.round(smoothDrop * 100) >= Math.round(PERF_T.SMOOTH_DROP * 100) &&
        !smoothOutlierBlocked(g, rec, rFrames, rSmooth, pSmooth, opts);
      const loadJumpMs = rLoads >= PERF_T.MIN_LOADS && pLoads >= PERF_T.MIN_LOADS && pLoad && pLoad > 0 && rLoad !== null
        ? rLoad - pLoad : null;
      const loadJumpPct = loadJumpMs !== null ? loadJumpMs / pLoad : null;
      const loadJumped = loadJumpMs !== null && loadJumpMs >= PERF_T.LOAD_MS && loadJumpPct >= PERF_T.LOAD_PCT;
      const failJump = rOpens >= PERF_T.MIN_OPENS && pOpens >= PERF_T.MIN_OPENS && rErrs >= 2 && rFail !== null && pFail !== null
        ? rFail - pFail : null;
      const errorsSpiked = failJump !== null && Math.round(failJump * 100) >= Math.round(PERF_T.FAIL_JUMP * 100);
      if (!smoothDropped && !loadJumped && !errorsSpiked) continue;
      const severity = Math.max(smoothDropped ? smoothDrop * 4 : 0, loadJumped ? loadJumpPct : 0, errorsSpiked ? failJump * 10 : 0);
      rows.push({
        slug: g.slug,
        recentSmooth: rSmooth, priorSmooth: pSmooth, smoothDrop, smoothDropped, recentFrames: rFrames, priorFrames: pFrames,
        recentLoadMs: rLoad, priorLoadMs: pLoad, loadJumpMs, loadJumpPct, loadJumped, recentLoads: rLoads, priorLoads: pLoads,
        recentFailRate: rFail, priorFailRate: pFail, recentErrors: rErrs, priorErrors: pErrs, failJump, errorsSpiked,
        recentOpens: rOpens, priorOpens: pOpens, recentDays, priorDays, severity
      });
    }
    rows.sort((a, b) => b.severity - a.severity || (b.smoothDrop ?? -1) - (a.smoothDrop ?? -1) ||
      (b.loadJumpMs ?? -1) - (a.loadJumpMs ?? -1) || (b.failJump ?? -1) - (a.failJump ?? -1) || cmp(a.slug, b.slug));
    const sumOf = w => ({
      smooth: w.frames ? w.f0 / w.frames : null, frames: w.frames,
      loadMs: w.loads ? Math.round(w.loadSum / w.loads) : null, loads: w.loads,
      failRate: w.opens ? w.errors / w.opens : null, errors: w.errors, opens: w.opens
    });
    const twFleet = tw && tw.fleet && tw.fleet.recent && tw.fleet.prior ? tw.fleet : null;
    const fromTw = w => ({
      smooth: num(w.smoothShare), frames: num(w.frames) || 0,
      loadMs: num(w.avgLoadMs), loads: num(w.loads) || 0,
      failRate: num(w.failRate), errors: num(w.errors) || 0, opens: num(w.allOpens) || 0
    });
    const rec = twFleet ? fromTw(twFleet.recent) : sumOf(fleet.rec);
    const pri = twFleet ? fromTw(twFleet.prior) : sumOf(fleet.pri);
    if (twFleet && (rec.frames || pri.frames || rec.loads || pri.loads || rec.opens || pri.opens)) hasTrend = true;
    return {
      rows,
      recentDays,
      priorDays,
      fleet: {
        hasTrend, recentDays, priorDays, recent: rec, prior: pri,
        smoothDelta: rec.smooth !== null && pri.smooth !== null && rec.frames >= PERF_T.MIN_FRAMES && pri.frames >= PERF_T.MIN_FRAMES ? rec.smooth - pri.smooth : null,
        loadDeltaMs: rec.loadMs !== null && pri.loadMs !== null && rec.loads >= PERF_T.MIN_LOADS && pri.loads >= PERF_T.MIN_LOADS ? rec.loadMs - pri.loadMs : null,
        failDelta: rec.failRate !== null && pri.failRate !== null && rec.opens >= PERF_T.MIN_OPENS && pri.opens >= PERF_T.MIN_OPENS ? rec.failRate - pri.failRate : null
      }
    };
  }

  // Derived p95 frame-time bucket index from 4-bucket counts ([<=20ms, <=34ms, <=250ms, >250ms]).
  function p95FrameBand(counts) {
    const total = sum(counts);
    if (!total) return null;
    const target = total * 0.95;
    let seen = 0;
    for (let i = 0; i < 4; i++) {
      seen += num(counts[i]) || 0;
      if (seen >= target) return i;
    }
    return 3;
  }

  // Bucket-interpolated p95 load time (ms) from 5-bucket counts ([<250, 250-499, 500-999, 1000-2499, >=2500]).
  // Never fabricates a value above 2500 ms inside the open-ended >=2500 ms bucket (ld4): returns
  // lower bound 2500 with open: true so the UI renders ">=2.5 s" honestly.
  const LOAD_EDGES = [0, 250, 500, 1000, 2500];
  function p95LoadCalc(buckets) {
    const arr = list(buckets);
    if (arr.length < 5) return null;
    let total = 0;
    for (let i = 0; i < 5; i++) total += num(arr[i]) || 0;
    if (!total) return null;
    const target = total * 0.95;
    let seen = 0;
    for (let i = 0; i < 4; i++) {
      const c = num(arr[i]) || 0;
      if (seen + c >= target && c > 0) {
        const lo = LOAD_EDGES[i], hi = LOAD_EDGES[i + 1];
        return { ms: Math.round(lo + (hi - lo) * Math.max(0, Math.min(1, (target - seen) / c))), open: false };
      }
      seen += c;
    }
    return { ms: LOAD_EDGES[4], open: true };
  }
  function p95LoadMs(buckets) {
    const r = p95LoadCalc(buckets);
    return r ? r.ms : null;
  }
  function p95LoadOpen(buckets) {
    const r = p95LoadCalc(buckets);
    return !!(r && r.open);
  }
  function p95Load(buckets, givenMs, givenOpen) {
    const fromBuckets = p95LoadCalc(buckets);
    if (typeof givenOpen === 'boolean') {
      const ms = num(givenMs) ?? (fromBuckets ? fromBuckets.ms : null);
      return { ms: givenOpen && ms !== null ? Math.min(ms, LOAD_EDGES[4]) : ms, open: givenOpen };
    }
    if (fromBuckets) return fromBuckets;
    const ms = num(givenMs);
    if (ms === null) return { ms: null, open: false };
    return ms > LOAD_EDGES[4] ? { ms: LOAD_EDGES[4], open: true } : { ms, open: false };
  }

  // Mutually exclusive failure breakdown combining primary error kinds (t/x/l) with specific
  // errorSubs (webgl/script/boot) so rendered chips NEVER double-count or exceed total fails.
  function errorBreakdown(errors, errorSubs) {
    const e = errors || {}, s = errorSubs || {};
    let t = Math.max(0, Math.round(num(e.t) || 0));
    let x = Math.max(0, Math.round(num(e.x) || 0));
    let l = Math.max(0, Math.round(num(e.l) || 0));
    const total = t + x + l;
    if (!total) return [];
    let ew = Math.max(0, Math.round(num(s.webgl) || 0));
    let es = Math.max(0, Math.round(num(s.script) || 0));
    let eb = Math.max(0, Math.round(num(s.boot) || 0));
    const subSum = ew + es + eb;
    if (!subSum) {
      const out = [];
      if (x > 0) out.push({ kind: 'x', count: x, sub: false });
      if (t > 0) out.push({ kind: 't', count: t, sub: false });
      if (l > 0) out.push({ kind: 'l', count: l, sub: false });
      return out;
    }
    // Cap subcategory counts so their combined sum can never exceed total failures.
    let cap = total;
    ew = Math.min(ew, cap); cap -= ew;
    es = Math.min(es, cap); cap -= es;
    eb = Math.min(eb, cap);
    // Attribute webgl/script to x first; absorb any excess + boot across remaining x -> l -> t.
    let remX = Math.max(0, x - ew - es);
    let absorb = Math.max(0, (ew + es) - x) + eb;
    const takeX = Math.min(remX, absorb); remX -= takeX; absorb -= takeX;
    const takeL = Math.min(l, absorb); l -= takeL; absorb -= takeL;
    const takeT = Math.min(t, absorb); t -= takeT;
    const out = [];
    if (ew > 0) out.push({ kind: 'webgl', count: ew, sub: true });
    const jsCount = es + remX;
    if (jsCount > 0) out.push({ kind: 'x', count: jsCount, sub: es > 0 });
    if (eb > 0) out.push({ kind: 'boot', count: eb, sub: true });
    if (t > 0) out.push({ kind: 't', count: t, sub: false });
    if (l > 0) out.push({ kind: 'l', count: l, sub: false });
    return out;
  }

  // Portal Core Web Vitals + Light Mode adoption summary with Google CWV 75th-percentile share ratings.
  // Evaluates LCP, INP, CLS, FCP, and Light Mode independently so non-LCP sessions are never wiped.
  function portalVitals(kpis) {
    const pv = kpis && kpis.portalVitals && typeof kpis.portalVitals === 'object' ? kpis.portalVitals : null;
    const samples = pv ? num(pv.samples) || 0 : 0;
    const inpSamples = pv && num(pv.inpSamples) !== null ? num(pv.inpSamples) : null;
    const clsSamples = pv && num(pv.clsSamples) !== null ? num(pv.clsSamples) : null;
    const fcpSamples = pv && num(pv.fcpSamples) !== null ? num(pv.fcpSamples) : null;
    const rate = (v, good, poor) => v === null ? null : v <= good ? 'good' : v <= poor ? 'warn' : 'poor';
    const shareRating = (goodShare, poorShare, avgVal, goodMax, warnMax) => {
      if (typeof goodShare === 'number' && typeof poorShare === 'number') {
        return goodShare >= 0.75 ? 'good' : poorShare >= 0.25 ? 'poor' : 'warn';
      }
      return rate(avgVal, goodMax, warnMax);
    };
    const avgLcpMs = pv ? num(pv.avgLcpMs) : null;
    const avgInpMs = pv ? num(pv.avgInpMs) : null;
    const avgCls = pv ? num(pv.avgCls) : null;
    const avgFcpMs = pv ? num(pv.avgFcpMs) : null;
    const lcpGoodShare = pv ? num(pv.lcpGoodShare) : null;
    const lcpPoorShare = pv ? num(pv.lcpPoorShare) : null;
    const inpGoodShare = pv ? num(pv.inpGoodShare) : null;
    const inpPoorShare = pv ? num(pv.inpPoorShare) : null;
    const clsGoodShare = pv ? num(pv.clsGoodShare) : null;
    const clsPoorShare = pv ? num(pv.clsPoorShare) : null;
    const lightModeShare = pv ? num(pv.lightModeShare) : null;
    const lightSessions = pv ? num(pv.lightSessions) || 0 : 0;
    const hasAny = samples > 0 || (inpSamples || 0) > 0 || (clsSamples || 0) > 0 || (fcpSamples || 0) > 0 ||
      avgLcpMs !== null || avgInpMs !== null || avgCls !== null || avgFcpMs !== null ||
      lightSessions > 0 || lightModeShare !== null;
    return {
      samples, inpSamples, clsSamples, fcpSamples, hasAny,
      avgLcpMs, lcpRating: shareRating(lcpGoodShare, lcpPoorShare, avgLcpMs, 2500, 4000), lcpGoodShare, lcpPoorShare,
      avgInpMs, inpRating: shareRating(inpGoodShare, inpPoorShare, avgInpMs, 200, 500), inpGoodShare, inpPoorShare,
      avgCls, clsRating: shareRating(clsGoodShare, clsPoorShare, avgCls, 0.1, 0.25), clsGoodShare, clsPoorShare,
      avgFcpMs, fcpRating: rate(avgFcpMs, 1800, 3000),
      lightModeShare, lightSessions
    };
  }

  // Sanitize optional release provenance from /v1/admin/kpis or /v1/admin/build (strict GitHub HTTPS URL check).
  const GITHUB_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s"'<>]*)?$/;
  const SHA_RE = /^[0-9a-f]{7,40}$/i;
  function cleanRelease(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const rawSha = typeof raw.commitSha === 'string' ? raw.commitSha.trim() : '';
    const commitSha = SHA_RE.test(rawSha) ? rawSha.toLowerCase() : '';
    const shortSha = commitSha ? commitSha.slice(0, 7) : '';
    const ref = typeof raw.ref === 'string' ? raw.ref.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) : '';
    const title = typeof raw.title === 'string' ? raw.title.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const dAt = num(raw.deployedAt);
    const deployedAt = dAt !== null && dAt > 0 ? Math.floor(dAt) : null;
    const gamesAdded = [];
    for (const s of list(raw.gamesAdded)) {
      const slug = typeof s === 'string' ? s.trim() : '';
      if (slug && !gamesAdded.includes(slug)) gamesAdded.push(slug);
    }
    const rawPr = typeof raw.prUrl === 'string' ? raw.prUrl.trim() : '';
    const prUrl = rawPr.length <= 200 && GITHUB_URL_RE.test(rawPr) ? rawPr : '';
    const url = prUrl || (commitSha ? 'https://github.com/FarmerCarry/school-games/commit/' + commitSha : '');
    if (!commitSha && !ref && !title && deployedAt === null && !gamesAdded.length && !prUrl) return null;
    return { commitSha, shortSha, ref, title, deployedAt, gamesAdded, prUrl, url };
  }

  // Per-deploy build quality summary with delta vs prior build (newest-first), sample floors,
  // meaningful-traffic baseline selection (preventing zero-open shadow-build hijacks),
  // wire-version isolation (v3 never compared to legacy v2), and fail-rate / CWV good-share gates.
  function deployBuilds(kpis) {
    const raw = list(kpis && kpis.builds).filter(b => b && typeof b === 'object' && typeof b.build === 'string' && b.build);
    const hasEnough = (curCount, prevCount, min) => (curCount === null || curCount >= min) && (prevCount === null || prevCount >= min);
    const isBaselineCandidate = cand => {
      const cSess = num(cand.sessions) || 0;
      const cOpens = num(cand.opens) || 0;
      const cFrames = num(cand.frames);
      return cSess >= PERF_T.DEPLOY_MIN_SESSIONS &&
        cOpens >= PERF_T.DEPLOY_MIN_OPENS &&
        (cFrames === null || cFrames >= PERF_T.DEPLOY_MIN_FRAMES);
    };
    const isFallbackCandidate = cand => (num(cand.sessions) || 0) >= PERF_T.DEPLOY_MIN_SESSIONS && (num(cand.opens) || 0) > 0;
    return raw.map((b, i) => {
      const wire = num(b.wire);
      const sessions = num(b.sessions) || 0, opens = num(b.opens) || 0;
      const frames = num(b.frames), loads = num(b.loads);
      const shadow = opens === 0;
      let prev = null;
      if (!shadow) {
        let fallback = null;
        for (let j = i + 1; j < raw.length; j++) {
          const cand = raw[j];
          const candWire = num(cand.wire);
          if (wire !== null && candWire !== null && candWire !== wire) continue;
          if (isBaselineCandidate(cand)) { prev = cand; break; }
          if (!fallback && isFallbackCandidate(cand)) fallback = cand;
        }
        if (!prev) prev = fallback;
      }
      const lcpSamples = num(b.lcpSamples), inpSamples = num(b.inpSamples), fcpSamples = num(b.fcpSamples);
      const smoothShare = num(b.smoothShare), stallShare = num(b.stallShare);
      const avgLoadMs = num(b.avgLoadMs);
      const rawLb = list(b.loadBuckets);
      const loadBuckets = rawLb.length >= 5 ? [0, 1, 2, 3, 4].map(j => num(rawLb[j]) || 0) : [0, 0, 0, 0, 0];
      const p95 = p95Load(loadBuckets, b.p95LoadMs, b.p95LoadOpen);
      const errors = num(b.errors) || 0;
      const rawSub = b.errorSubs && typeof b.errorSubs === 'object' ? b.errorSubs : {};
      const errorSubs = { webgl: num(rawSub.webgl) || 0, script: num(rawSub.script) || 0, boot: num(rawSub.boot) || 0 };
      const failRate = num(b.failRate) ?? (opens ? errors / opens : null);
      const avgLcpMs = num(b.avgLcpMs), lcpGoodShare = num(b.lcpGoodShare), inpGoodShare = num(b.inpGoodShare), avgFcpMs = num(b.avgFcpMs);
      const prevOpens = prev ? num(prev.opens) || 0 : 0;
      const prevFrames = prev ? num(prev.frames) : null;
      const prevLoads = prev ? num(prev.loads) : null;
      const prevLcpSamples = prev ? num(prev.lcpSamples) : null;
      const prevInpSamples = prev ? num(prev.inpSamples) : null;
      const prevSmooth = prev ? num(prev.smoothShare) : null;
      const prevLoad = prev ? num(prev.avgLoadMs) : null;
      const prevLcp = prev ? num(prev.avgLcpMs) : null;
      const prevLcpGood = prev ? num(prev.lcpGoodShare) : null;
      const prevFail = prev ? (num(prev.failRate) ?? (prevOpens ? (num(prev.errors) || 0) / prevOpens : null)) : null;
      const prevInp = prev ? num(prev.inpGoodShare) : null;
      const smoothDelta = prev && smoothShare !== null && prevSmooth !== null
        ? Math.round((smoothShare - prevSmooth) * 10000) / 10000 : null;
      const loadDeltaMs = prev && avgLoadMs !== null && prevLoad !== null ? Math.round(avgLoadMs - prevLoad) : null;
      const lcpDeltaMs = prev && avgLcpMs !== null && prevLcp !== null ? Math.round(avgLcpMs - prevLcp) : null;
      const lcpGoodDelta = prev && lcpGoodShare !== null && prevLcpGood !== null
        ? Math.round((lcpGoodShare - prevLcpGood) * 10000) / 10000 : null;
      const failDelta = prev && failRate !== null && prevFail !== null
        ? Math.round((failRate - prevFail) * 10000) / 10000 : null;
      const inpDelta = prev && inpGoodShare !== null && prevInp !== null
        ? Math.round((inpGoodShare - prevInp) * 10000) / 10000 : null;
      const lowSample = shadow || sessions < PERF_T.DEPLOY_MIN_SESSIONS;
      let status = shadow ? 'shadow' : 'baseline';
      if (!shadow && prev) {
        if (lowSample) {
          status = 'low';
        } else {
          const smoothOk = hasEnough(frames, prevFrames, PERF_T.DEPLOY_MIN_FRAMES);
          const loadOk = hasEnough(loads, prevLoads, PERF_T.DEPLOY_MIN_LOADS);
          const lcpOk = hasEnough(lcpSamples, prevLcpSamples, PERF_T.DEPLOY_MIN_LCP);
          const inpOk = hasEnough(inpSamples, prevInpSamples, PERF_T.DEPLOY_MIN_INP);
          const failOk = opens >= PERF_T.DEPLOY_MIN_OPENS && prevOpens >= PERF_T.DEPLOY_MIN_OPENS;
          // Use LCP good-share delta when both builds report it so idle-tab 53-60s mean spikes
          // cannot fire false deploy regressions while good% stays healthy; fall back to raw mean
          // delta only for older servers/fixtures without lcpGoodShare.
          const lcpRegressed = lcpOk && (lcpGoodDelta !== null
            ? lcpGoodDelta <= -PERF_T.DEPLOY_LCP_DROP
            : (lcpDeltaMs !== null && lcpDeltaMs >= 500));
          const lcpImproved = lcpOk && (lcpGoodDelta !== null
            ? (lcpGoodDelta >= PERF_T.DEPLOY_LCP_DROP || (lcpDeltaMs !== null && lcpDeltaMs <= -300 && lcpGoodDelta >= 0))
            : (lcpDeltaMs !== null && lcpDeltaMs <= -300));
          const regressed = (smoothOk && smoothDelta !== null && Math.round(smoothDelta * 100) <= -5) ||
            (loadOk && loadDeltaMs !== null && loadDeltaMs >= 400) ||
            lcpRegressed ||
            (failOk && failDelta !== null && failDelta >= PERF_T.DEPLOY_FAIL_JUMP && failRate >= PERF_T.DEPLOY_FAIL_MIN) ||
            (inpOk && inpDelta !== null && inpDelta <= -PERF_T.DEPLOY_INP_DROP);
          const improved = (smoothOk && smoothDelta !== null && Math.round(smoothDelta * 100) >= 3) ||
            (loadOk && loadDeltaMs !== null && loadDeltaMs <= -250) ||
            lcpImproved ||
            (failOk && failDelta !== null && failDelta <= -PERF_T.DEPLOY_FAIL_JUMP && prevFail >= PERF_T.DEPLOY_FAIL_MIN) ||
            (inpOk && inpDelta !== null && inpDelta >= PERF_T.DEPLOY_INP_DROP);
          status = regressed ? 'regressed' : improved ? 'improved' : 'steady';
        }
      }
      return {
        build: b.build,
        shortBuild: b.build.slice(0, 7),
        wire,
        shadow,
        prevBuild: prev ? prev.build : null,
        release: cleanRelease(b.release),
        firstDay: typeof b.firstDay === 'string' ? b.firstDay : '',
        lastDay: typeof b.lastDay === 'string' ? b.lastDay : '',
        sessions, opens, frames, loads, lcpSamples, inpSamples, fcpSamples, lowSample,
        smoothShare, stallShare,
        avgLoadMs, p95LoadMs: p95.ms, p95LoadOpen: p95.open,
        errors, errorSubs, failRate,
        avgLcpMs, lcpGoodShare, inpGoodShare, avgFcpMs,
        smoothDelta, loadDeltaMs, lcpDeltaMs, lcpGoodDelta, failDelta, inpDelta, status
      };
    });
  }

  // Per-game deploy diff ranking for GET /v1/admin/build drilldown (regressed first, then improved, then opens).
  // Sample floors match Schema 8 design: frames >= 300, loads >= 10, opens >= 20 on both builds.
  const DRILL_RANK = { regressed: 0, improved: 1, steady: 2, low: 3, baseline: 4 };
  function buildGameDiffs(answer) {
    const a = answer && typeof answer === 'object' ? answer : {};
    const rows = list(a.games).filter(g => g && typeof g === 'object' && typeof g.slug === 'string' && g.slug).map(g => {
      const opens = num(g.opens) || 0, sessions = num(g.sessions) || 0;
      const frames = num(g.frames) || 0, loads = num(g.loads) || 0, inputs = num(g.inputs) || 0;
      const smoothShare = num(g.smoothShare), stallShare = num(g.stallShare);
      const avgLoadMs = num(g.avgLoadMs);
      const rawLb = list(g.loadBuckets);
      const loadBuckets = rawLb.length >= 5 ? [0, 1, 2, 3, 4].map(j => num(rawLb[j]) || 0) : [0, 0, 0, 0, 0];
      const p95 = p95Load(loadBuckets, g.p95LoadMs, g.p95LoadOpen);
      const rawErr = g.errors && typeof g.errors === 'object' ? g.errors : {};
      const errors = { t: num(rawErr.t) || 0, x: num(rawErr.x) || 0, l: num(rawErr.l) || 0 };
      const fails = errors.t + errors.x + errors.l;
      const rawSub = g.errorSubs && typeof g.errorSubs === 'object' ? g.errorSubs : {};
      const errorSubs = { webgl: num(rawSub.webgl) || 0, script: num(rawSub.script) || 0, boot: num(rawSub.boot) || 0 };
      const failRate = num(g.failRate) ?? (opens ? fails / opens : null);
      const prev = g.prev && typeof g.prev === 'object' ? g.prev : null;
      const prevOpens = prev ? num(prev.opens) || 0 : 0;
      const prevFrames = prev ? num(prev.frames) || 0 : 0;
      const prevLoads = prev ? num(prev.loads) || 0 : 0;
      const prevSmooth = prev ? num(prev.smoothShare) : null;
      const prevLoad = prev ? num(prev.avgLoadMs) : null;
      const prevErr = prev && prev.errors && typeof prev.errors === 'object' ? prev.errors : null;
      const prevFails = prevErr ? (num(prevErr.t) || 0) + (num(prevErr.x) || 0) + (num(prevErr.l) || 0) : null;
      const prevFail = prev ? (num(prev.failRate) ?? (prevOpens && prevFails !== null ? prevFails / prevOpens : null)) : null;
      const smoothDelta = prev && smoothShare !== null && prevSmooth !== null
        ? Math.round((smoothShare - prevSmooth) * 10000) / 10000 : null;
      const loadDeltaMs = prev && avgLoadMs !== null && prevLoad !== null ? Math.round(avgLoadMs - prevLoad) : null;
      const failDelta = prev && failRate !== null && prevFail !== null
        ? Math.round((failRate - prevFail) * 10000) / 10000 : null;
      const smoothOk = prev !== null && frames >= PERF_T.MIN_CHOPPY_FRAMES && prevFrames >= PERF_T.MIN_CHOPPY_FRAMES;
      const loadOk = prev !== null && loads >= PERF_T.DEPLOY_MIN_LOADS && prevLoads >= PERF_T.DEPLOY_MIN_LOADS;
      const failOk = prev !== null && opens >= PERF_T.DEPLOY_MIN_OPENS && prevOpens >= PERF_T.DEPLOY_MIN_OPENS;
      let status = 'baseline';
      if (prev) {
        if (!smoothOk && !loadOk && !failOk) {
          status = 'low';
        } else {
          const regressed = (smoothOk && smoothDelta !== null && Math.round(smoothDelta * 100) <= -5) ||
            (loadOk && loadDeltaMs !== null && loadDeltaMs >= 400) ||
            (failOk && failDelta !== null && failDelta >= PERF_T.DEPLOY_FAIL_JUMP && failRate >= PERF_T.DEPLOY_FAIL_MIN);
          const improved = (smoothOk && smoothDelta !== null && Math.round(smoothDelta * 100) >= 3) ||
            (loadOk && loadDeltaMs !== null && loadDeltaMs <= -250) ||
            (failOk && failDelta !== null && failDelta <= -PERF_T.DEPLOY_FAIL_JUMP && prevFail >= PERF_T.DEPLOY_FAIL_MIN);
          status = regressed ? 'regressed' : improved ? 'improved' : 'steady';
        }
      }
      const regSeverity = (smoothOk && smoothDelta !== null && smoothDelta < 0 ? -smoothDelta * 100 : 0) +
        (loadOk && loadDeltaMs !== null && loadDeltaMs > 0 ? loadDeltaMs / 100 : 0) +
        (failOk && failDelta !== null && failDelta > 0 ? failDelta * 200 : 0);
      const impSeverity = (smoothOk && smoothDelta !== null && smoothDelta > 0 ? smoothDelta * 100 : 0) +
        (loadOk && loadDeltaMs !== null && loadDeltaMs < 0 ? -loadDeltaMs / 100 : 0) +
        (failOk && failDelta !== null && failDelta < 0 ? -failDelta * 200 : 0);
      const severity = status === 'regressed' ? regSeverity : status === 'improved' ? impSeverity : 0;
      return {
        slug: g.slug, sessions, opens, frames, loads, inputs,
        smoothShare, stallShare, avgLoadMs, loadBuckets, p95LoadMs: p95.ms, p95LoadOpen: p95.open,
        slowInputShare: num(g.slowInputShare), errors, errorSubs, fails, failRate,
        prevOpens, prevFrames, prevLoads,
        smoothDelta: smoothOk ? smoothDelta : null,
        loadDeltaMs: loadOk ? loadDeltaMs : null,
        failDelta: failOk ? failDelta : null,
        status, severity
      };
    }).sort((x, y) => DRILL_RANK[x.status] - DRILL_RANK[y.status] ||
      (x.status === 'regressed' || x.status === 'improved' ? y.severity - x.severity : 0) ||
      y.opens - x.opens || cmp(x.slug, y.slug));
    return {
      build: typeof a.build === 'string' ? a.build : '',
      compare: typeof a.compare === 'string' ? a.compare : null,
      release: cleanRelease(a.release),
      compareRelease: cleanRelease(a.compareRelease),
      summary: a.summary || null,
      compareSummary: a.compareSummary || null,
      regressedCount: rows.filter(r => r.status === 'regressed').length,
      improvedCount: rows.filter(r => r.status === 'improved').length,
      rows
    };
  }

  // Quality scorecard per game: organic (non-Surprise) avg time, bounce <25s, stay >=2m,
  // smooth motion, load time, failures, opens, and tiered warning/critical flags.
  function scorecard(kpis) {
    const healthBySlug = new Map(pcHealth(kpis).rows.map(r => [r.slug, r]));
    const regBySlug = new Map(regressions(kpis).rows.map(r => [r.slug, r]));
    const rows = list(kpis && kpis.games).filter(shown).map(g => {
      const org = g.organic || {};
      const orgOpens = num(org.opens) || 0;
      const orgAvgSec = num(org.avgSec);
      const bounce25 = num(org.bounce25Rate);
      const stay2m = num(org.stay2mRate);
      const h = healthBySlug.get(g.slug) || {};
      const reg = regBySlug.get(g.slug) || null;
      const flags = [];
      const flagLevels = Object.assign({}, h.flagLevels || {});
      if (reg) { flags.push('regression'); flagLevels.regression = 'crit'; }
      if (orgOpens >= T.REGRESS_MIN_OPENS && bounce25 !== null && shownRate(bounce25) >= 0.50) { flags.push('highBounce'); flagLevels.highBounce = 'warn'; }
      if (orgOpens >= T.REGRESS_MIN_OPENS && orgAvgSec !== null && orgAvgSec < 60) { flags.push('shortPlay'); flagLevels.shortPlay = 'warn'; }
      for (const f of h.flags || []) flags.push(f);
      const severity = flags.some(f => flagLevels[f] === 'crit') ? 'crit' : flags.length ? 'warn' : 'ok';
      return {
        slug: g.slug, opens: opensOf(g), sessions: num(g.sessions) || 0,
        orgOpens, orgAvgSec, bounce25, stay2m,
        smooth: h.smooth !== undefined ? h.smooth : num(g.frames && g.frames.smoothShare),
        stall: h.stall !== undefined ? h.stall : num(g.frames && g.frames.stallShare),
        frames: h.frames || 0, frameCounts: h.frameCounts || [0, 0, 0, 0], p95Band: h.p95Band ?? null,
        loadMs: h.loadMs !== undefined ? h.loadMs : num(g.avgLoadMs),
        loads: h.loads !== undefined ? h.loads : (num(g.loads) || 0),
        loadBuckets: h.loadBuckets || [0, 0, 0, 0, 0], p95LoadMs: h.p95LoadMs ?? null, p95LoadOpen: !!h.p95LoadOpen,
        slowInput: h.slowInput !== undefined ? h.slowInput : slowInput(list(g.il)),
        inputs: h.inputs || 0,
        fails: h.fails || 0, failRate: h.failRate ?? null, errors: h.errors || { t: 0, x: 0, l: 0 },
        errorSubs: h.errorSubs || { webgl: 0, script: 0, boot: 0 },
        regression: reg, perfRegression: h.perfReg || null, flags, flagLevels, severity
      };
    });
    return { rows };
  }

  // Two-player shared-PC play summary across games that recorded local 2-player rounds.
  function duoSummary(kpis) {
    let totalDuoRounds = 0;
    const rows = list(kpis && kpis.games).filter(shown).map(g => {
      const duoRounds = num(g.duoRounds) || 0;
      if (duoRounds <= 0) return null;
      const starts = num(g.rounds && g.rounds.starts) || 0;
      const opens = opensOf(g);
      const org = g.organic || {};
      totalDuoRounds += duoRounds;
      return {
        slug: g.slug, duoRounds, starts, opens,
        duoShare: starts ? duoRounds / starts : null,
        duoPerOpen: opens ? duoRounds / opens : null,
        orgAvgSec: num(org.avgSec),
        stay2m: num(org.stay2mRate)
      };
    }).filter(Boolean)
      .sort((a, b) => b.duoRounds - a.duoRounds || b.opens - a.opens || cmp(a.slug, b.slug));
    return { totalDuoRounds, gamesWithDuo: rows.length, rows };
  }

  // Input delay: clicks and key presses answered in 50 ms or more (il buckets 4 and 5).
  const slowInput = il => { const total = sum(il); return total ? ((num(il[4]) || 0) + (num(il[5]) || 0)) / total : null; };

  // PC health per game and per PC type, with tiered severity, error causes, and sample counts.
  function pcHealth(kpis, opts) {
    let frames = [0, 0, 0, 0], il = [0, 0, 0, 0, 0, 0], loadSum = 0, loads = 0;
    const perfRegBySlug = new Map(perfRegressions(kpis, opts).rows.map(r => [r.slug, r]));
    const rows = list(kpis && kpis.games).filter(shown).map(g => {
      const counts = list(g.frames && g.frames.counts);
      const fc = [0, 1, 2, 3].map(i => num(counts[i]) || 0);
      fc.forEach((c, i) => { frames[i] += c; });
      const gIl = list(g.il);
      gIl.forEach((c, i) => { if (i < 6) il[i] += num(c) || 0; });
      const n = num(g.loads) || 0, ms = num(g.avgLoadMs);
      if (n && ms !== null) { loadSum += n * ms; loads += n; }
      const rawLb = list(g.loadBuckets);
      const loadBuckets = [0, 1, 2, 3, 4].map(i => num(rawLb[i]) || 0);
      const gP95 = p95Load(loadBuckets, g.p95LoadMs, g.p95LoadOpen);
      const rawErr = g.errors || {}, rawSub = g.errorSubs || {};
      const errors = { t: num(rawErr.t) || 0, x: num(rawErr.x) || 0, l: num(rawErr.l) || 0 };
      const errorSubs = { webgl: num(rawSub.webgl) || 0, script: num(rawSub.script) || 0, boot: num(rawSub.boot) || 0 };
      const fails = sum(Object.values(rawErr)), opens = opensOf(g);
      const smooth = num(g.frames && g.frames.smoothShare), stall = num(g.frames && g.frames.stallShare);
      const slow = slowInput(gIl), failRate = opens ? fails / opens : null;
      const gFrames = sum(fc), gInputs = sum(gIl);
      const perfReg = perfRegBySlug.get(g.slug) || null;
      const flags = [], flagLevels = {};
      if (perfReg) { flags.push('perfReg'); flagLevels.perfReg = 'crit'; }
      if (smooth !== null && gFrames >= PERF_T.MIN_CHOPPY_FRAMES && shownRate(smooth) < T.CHOPPY_SMOOTH) {
        flags.push('choppy');
        flagLevels.choppy = (shownRate(smooth) < PERF_T.CRIT_SMOOTH || (stall !== null && stall >= PERF_T.CRIT_STALL)) ? 'crit' : 'warn';
      }
      if (ms !== null && n >= T.SLOW_LOAD_MIN && Math.round(ms / 100) * 100 >= T.SLOW_LOAD_MS) {
        flags.push('slowLoad');
        flagLevels.slowLoad = ms >= PERF_T.CRIT_LOAD_MS ? 'crit' : 'warn';
      }
      if (slow !== null && gInputs >= PERF_T.MIN_INPUTS && shownRate(slow) >= T.SLOW_INPUT) {
        flags.push('slowInput');
        flagLevels.slowInput = shownRate(slow) >= PERF_T.CRIT_SLOW_INPUT ? 'crit' : 'warn';
      }
      if (opens >= T.FAIL_MIN_OPENS && fails >= T.FAIL_MIN && shownRate(fails / opens) >= T.FAIL_RATE) {
        flags.push('fails');
        flagLevels.fails = (shownRate(failRate) >= PERF_T.CRIT_FAIL_RATE || errors.x >= PERF_T.CRIT_SCRIPT_ERRS) ? 'crit' : 'warn';
      }
      const critCount = flags.filter(f => flagLevels[f] === 'crit').length;
      const severity = critCount ? 'crit' : flags.length ? 'warn' : 'ok';
      return {
        slug: g.slug, smooth, stall, frames: gFrames, frameCounts: fc, p95Band: p95FrameBand(fc),
        loadMs: ms, loads: n, loadBuckets, p95LoadMs: gP95.ms, p95LoadOpen: gP95.open, slowInput: slow, inputs: gInputs,
        fails, errors, errorSubs, opens, failRate, perfReg, flags, flagLevels, severity
      };
    }).sort((a, b) => {
      const ca = a.flags.filter(f => a.flagLevels[f] === 'crit').length;
      const cb = b.flags.filter(f => b.flagLevels[f] === 'crit').length;
      return cb - ca || b.flags.length - a.flags.length || (a.smooth ?? 2) - (b.smooth ?? 2) || cmp(a.slug, b.slug);
    });
    const totalFrames = sum(frames);
    const devices = {};
    for (const dim of ['cores', 'memory', 'screen']) {
      devices[dim] = list(kpis && kpis.devices && kpis.devices[dim]).filter(shown).map(d => {
        const rawLb = list(d.loadBuckets), lb = [0, 1, 2, 3, 4].map(i => num(rawLb[i]) || 0);
        const dP95 = p95Load(lb, d.p95LoadMs, d.p95LoadOpen);
        return {
          value: d.value, sessions: num(d.sessions) || 0, smooth: num(d.frames && d.frames.smoothShare),
          loadMs: num(d.avgLoadMs), loadBuckets: lb, p95LoadMs: dP95.ms, p95LoadOpen: dP95.open, slowInput: slowInput(list(d.il))
        };
      });
    }
    const t = totalsShown(kpis) ? kpis.totals : null;
    return {
      rows, devices,
      overall: {
        smooth: totalFrames ? frames[0] / totalFrames : null, loadMs: loads ? loadSum / loads : null,
        slowInput: slowInput(il), fails: t ? num(t.errors) : null,
        failRate: t && num(t.gameOpens) ? (num(t.errors) || 0) / t.gameOpens : null
      }
    };
  }

  // Rich fleet health summary: aggregate metrics + error breakdown + 7d-vs-21d deltas + 3D vs 2D split + deploy markers + portal CWV.
  function fleetHealth(kpis, info, opts) {
    const pr = perfRegressions(kpis, opts);
    const blank = () => ({ games: 0, opens: 0, fc: [0, 0, 0, 0], il: [0, 0, 0, 0, 0, 0], lb: [0, 0, 0, 0, 0],
      loadSum: 0, loads: 0, errors: { t: 0, x: 0, l: 0 }, errorSubs: { webgl: 0, script: 0, boot: 0 } });
    const all = blank(), webgl = blank(), canvas2d = blank();
    const addTo = (bucket, g) => {
      bucket.games++;
      bucket.opens += opensOf(g);
      list(g.frames && g.frames.counts).forEach((c, i) => { if (i < 4) bucket.fc[i] += num(c) || 0; });
      list(g.il).forEach((c, i) => { if (i < 6) bucket.il[i] += num(c) || 0; });
      list(g.loadBuckets).forEach((c, i) => { if (i < 5) bucket.lb[i] += num(c) || 0; });
      const n = num(g.loads) || 0, ms = num(g.avgLoadMs);
      if (n && ms !== null) { bucket.loadSum += n * ms; bucket.loads += n; }
      const e = g.errors || {}, s = g.errorSubs || {};
      bucket.errors.t += num(e.t) || 0; bucket.errors.x += num(e.x) || 0; bucket.errors.l += num(e.l) || 0;
      bucket.errorSubs.webgl += num(s.webgl) || 0; bucket.errorSubs.script += num(s.script) || 0; bucket.errorSubs.boot += num(s.boot) || 0;
    };
    for (const g of list(kpis && kpis.games).filter(shown)) {
      addTo(all, g);
      const is3d = !!(info && Object.prototype.hasOwnProperty.call(info, g.slug) && info[g.slug] && info[g.slug].webgl === 1);
      addTo(is3d ? webgl : canvas2d, g);
    }
    const finish = b => {
      const fTotal = sum(b.fc), ilTotal = sum(b.il), fails = b.errors.t + b.errors.x + b.errors.l;
      const p95 = p95Load(b.lb);
      return {
        games: b.games, opens: b.opens, frames: fTotal, frameCounts: b.fc, p95Band: p95FrameBand(b.fc),
        smooth: fTotal ? b.fc[0] / fTotal : null, stall: fTotal ? b.fc[3] / fTotal : null,
        loadMs: b.loads ? Math.round(b.loadSum / b.loads) : null, loads: b.loads,
        loadBuckets: b.lb, p95LoadMs: p95.ms, p95LoadOpen: p95.open,
        slowInput: slowInput(b.il), inputs: ilTotal,
        fails, failRate: b.opens ? fails / b.opens : null, errors: b.errors, errorSubs: b.errorSubs
      };
    };
    const allBuilds = deployBuilds(kpis);
    const builds = allBuilds.filter(b => !b.shadow);
    const shadowBuilds = allBuilds.filter(b => b.shadow);
    const releaseByBuild = new Map(allBuilds.map(b => [b.build, b.release]));
    const deploys = [];
    let prevBuild = '';
    list(kpis && kpis.perfDaily).forEach((d, index) => {
      if (!d || !d.build) return;
      if (prevBuild && d.build !== prevBuild) {
        deploys.push({ index, day: d.day, build: d.build, prevBuild, release: releaseByBuild.get(d.build) || null });
      }
      prevBuild = d.build;
    });
    const overall = finish(all);
    if (kpis && Array.isArray(kpis.loadBuckets) && !sum(overall.loadBuckets)) {
      overall.loadBuckets = [0, 1, 2, 3, 4].map(i => num(kpis.loadBuckets[i]) || 0);
      const kP95 = p95Load(overall.loadBuckets, kpis.p95LoadMs, kpis.p95LoadOpen);
      overall.p95LoadMs = kP95.ms;
      overall.p95LoadOpen = kP95.open;
    }
    const latestDeploy = builds.find(b => b.wire === 3 || b.wire === null) || builds[0] || null;
    return {
      overall,
      vitals: portalVitals(kpis),
      engines: { webgl: finish(webgl), canvas2d: finish(canvas2d) },
      deltas: pr.fleet,
      regressions: pr.rows,
      deploys,
      builds,
      shadowBuilds,
      latestDeploy
    };
  }

  // Unified severity-ranked Active Alerts aggregator (Overview triage strip).
  // Consolidates D1 quota pause/warnings, regressed latest deploy, 7d perf/error regressions,
  // critical choppy/failing/slow games (deduplicated per game), 7d organic regressions,
  // choppy PC hardware tiers / individual choppy PCs, and poor Portal CWV.
  const ALERT_SEV_RANK = { crit: 0, warn: 1 };
  const ALERT_CAT_RANK = { quota: 0, deploy: 1, perfReg: 2, gameHealth: 3, orgReg: 4, pcs: 5, cwv: 6 };
  function activeAlerts(kpis, opts) {
    const o = opts || {};
    const items = [];
    const push = item => items.push(item);

    // 1. D1 quota pause / warnings (live mode only; suppressed in demo mode).
    const s = !o.demo && o.settings && typeof o.settings === 'object' ? o.settings : null;
    if (s) {
      const u = s.usage || {}, st = s.storage || {};
      const wLimit = num(u.writesLimit) || 100000, rLimit = num(u.readsLimit) || 5000000, sLimit = num(st.limit) || 500000000;
      const writes = num(u.writes) || 0, reads = num(u.reads) || 0, bytes = num(st.bytes) || 0;
      if (writes > 70000) {
        push({ id: 'quota:writes-paused', severity: 'crit', category: 'quota', kind: 'writesPaused',
          href: '#/data', score: 100 + writes / wLimit, data: { share: writes / wLimit, writes, limit: wLimit } });
      } else if (writes > 60000) {
        push({ id: 'quota:writes-high', severity: 'warn', category: 'quota', kind: 'writesHigh',
          href: '#/data', score: 50 + writes / wLimit, data: { share: writes / wLimit, writes, limit: wLimit } });
      }
      if (reads > 3500000) {
        push({ id: 'quota:reads-high', severity: reads >= 4200000 ? 'crit' : 'warn', category: 'quota', kind: 'readsHigh',
          href: '#/data', score: (reads >= 4200000 ? 95 : 45) + reads / rLimit, data: { share: reads / rLimit, reads, limit: rLimit } });
      }
      if (bytes > 400000000) {
        push({ id: 'quota:storage-high', severity: bytes >= 425000000 ? 'crit' : 'warn', category: 'quota', kind: 'storageHigh',
          href: '#/data', score: (bytes >= 425000000 ? 90 : 40) + bytes / sLimit, data: { bytes, limit: sLimit } });
      }
    }

    if (kpis && typeof kpis === 'object') {
      const fh = o.fleetHealth || fleetHealth(kpis, o.info, o);
      const health = o.pcHealth || pcHealth(kpis, o);
      const alertedGames = new Set();

      // 2. Latest deploy regressed (links to #/pcs with build hash for auto-expand).
      const ld = fh.latestDeploy;
      if (ld && ld.status === 'regressed') {
        push({
          id: 'deploy:' + ld.build, severity: 'crit', category: 'deploy', kind: 'deployRegressed',
          build: ld.build, href: '#/pcs', score: 85,
          data: {
            build: ld.build, shortBuild: ld.shortBuild, release: ld.release,
            smoothDelta: ld.smoothDelta, loadDeltaMs: ld.loadDeltaMs,
            failDelta: ld.failDelta, lcpDeltaMs: ld.lcpDeltaMs, lcpGoodDelta: ld.lcpGoodDelta, inpDelta: ld.inpDelta
          }
        });
      }

      // 3. 7d-vs-prior performance / error regressions.
      for (const r of fh.regressions || []) {
        alertedGames.add(r.slug);
        push({
          id: 'perfReg:' + r.slug, severity: 'crit', category: 'perfReg', kind: 'perfReg',
          slug: r.slug, href: '#/game/' + encodeURIComponent(r.slug), score: r.severity || 0,
          data: r
        });
      }

      // 4. Critical choppy / failing / very-slow games (deduplicated against perfReg).
      for (const r of health.rows || []) {
        if (alertedGames.has(r.slug)) continue;
        const critFlags = (r.flags || []).filter(f => f !== 'perfReg' && r.flagLevels && r.flagLevels[f] === 'crit');
        if (!critFlags.length) continue;
        alertedGames.add(r.slug);
        const sevScore = critFlags.length * 10 + (r.failRate || 0) * 100 + (r.smooth !== null ? (1 - r.smooth) * 50 : 0);
        push({
          id: 'gameHealth:' + r.slug, severity: 'crit', category: 'gameHealth', kind: 'gameCrit',
          slug: r.slug, href: '#/game/' + encodeURIComponent(r.slug), score: sevScore,
          data: {
            slug: r.slug, critFlags, smooth: r.smooth, stall: r.stall, frames: r.frames,
            loadMs: r.loadMs, loads: r.loads, slowInput: r.slowInput,
            fails: r.fails, failRate: r.failRate, errors: r.errors, errorSubs: r.errorSubs
          }
        });
      }

      // 5. 7d-vs-prior organic engagement regressions (deduplicated against perfReg/gameHealth).
      for (const r of regressions(kpis).rows) {
        if (alertedGames.has(r.slug)) continue;
        alertedGames.add(r.slug);
        const isCrit = (r.dropped && r.avgDrop >= 0.5) || (r.jumped && r.bounceJump >= 0.3);
        push({
          id: 'orgReg:' + r.slug, severity: isCrit ? 'crit' : 'warn', category: 'orgReg', kind: 'orgReg',
          slug: r.slug, href: '#/game/' + encodeURIComponent(r.slug), score: r.severity || 0,
          data: r
        });
      }

      // 6. Choppy PC hardware tiers (from kpis.devices) + optional individual choppy PCs (from opts.pcs).
      for (const dim of ['cores', 'memory']) {
        const weak = list(health.devices && health.devices[dim])
          .filter(d => d.smooth !== null && d.sessions >= T.DEVICE_MIN_SESSIONS && shownRate(d.smooth) < T.DEVICE_SMOOTH)
          .sort((a, b) => a.smooth - b.smooth || a.value - b.value);
        if (weak.length) {
          const w = weak[0];
          const isCrit = shownRate(w.smooth) < PERF_T.CRIT_SMOOTH;
          push({
            id: 'pcs:device:' + dim + ':' + w.value, severity: isCrit ? 'crit' : 'warn', category: 'pcs', kind: 'deviceChoppy',
            href: '#/pcs', score: (1 - w.smooth) * 100,
            data: { dim, value: w.value, smooth: w.smooth, sessions: w.sessions }
          });
        }
      }
      const pcList = list(o.pcs && Array.isArray(o.pcs.pcs) ? o.pcs.pcs : o.pcs);
      if (pcList.length) {
        const choppyPcs = pcList.filter(p => p && Array.isArray(p.flags) && p.flags.includes('choppy'));
        if (choppyPcs.length) {
          const worst = choppyPcs.reduce((m, p) => (num(p.smoothShare) !== null && (m === null || p.smoothShare < m)) ? p.smoothShare : m, null);
          const isCrit = worst !== null && shownRate(worst) < PERF_T.CRIT_SMOOTH;
          push({
            id: 'pcs:choppy', severity: isCrit ? 'crit' : 'warn', category: 'pcs', kind: 'pcsChoppy',
            href: '#/pcs', score: choppyPcs.length * 5 + (worst !== null ? (1 - worst) * 50 : 0),
            data: { count: choppyPcs.length, worstSmooth: worst }
          });
        }
      }

      // 7. Poor Portal Core Web Vitals (>= 10 samples).
      const pv = fh.vitals;
      if (pv && pv.hasAny) {
        if (pv.lcpRating === 'poor' && pv.samples >= 10) {
          push({ id: 'cwv:lcp', severity: 'warn', category: 'cwv', kind: 'cwvPoor',
            href: '#/pcs', score: pv.avgLcpMs || 0, data: { metric: 'lcp', avgMs: pv.avgLcpMs, goodShare: pv.lcpGoodShare, samples: pv.samples } });
        }
        if (pv.inpRating === 'poor' && (pv.inpSamples || 0) >= 10) {
          push({ id: 'cwv:inp', severity: 'warn', category: 'cwv', kind: 'cwvPoor',
            href: '#/pcs', score: pv.avgInpMs || 0, data: { metric: 'inp', avgMs: pv.avgInpMs, goodShare: pv.inpGoodShare, samples: pv.inpSamples } });
        }
        if (pv.clsRating === 'poor' && (pv.clsSamples || 0) >= 10) {
          push({ id: 'cwv:cls', severity: 'warn', category: 'cwv', kind: 'cwvPoor',
            href: '#/pcs', score: (pv.avgCls || 0) * 1000, data: { metric: 'cls', avgCls: pv.avgCls, goodShare: pv.clsGoodShare, samples: pv.clsSamples } });
        }
      }
    }

    items.sort((a, b) => ALERT_SEV_RANK[a.severity] - ALERT_SEV_RANK[b.severity] ||
      ALERT_CAT_RANK[a.category] - ALERT_CAT_RANK[b.category] ||
      (b.score || 0) - (a.score || 0) || cmp(a.id, b.id));
    let critCount = 0, warnCount = 0;
    for (const it of items) if (it.severity === 'crit') critCount++; else warnCount++;
    return { critCount, warnCount, total: items.length, items };
  }

  // ---- sentences -------------------------------------------------------------
  function sentenceSet(kpis, options) {
    const o = options || {};
    const lang = o.lang === 'ar' ? 'ar' : 'en', ar = lang === 'ar';
    const nameOf = typeof o.name === 'function' ? o.name : slug => slug;
    const game = slug => ar ? '«' + FSI + nameOf(slug) + PDI + '»' : nameOf(slug);
    const out = {};
    // sample: the tries a sentence is based on (null: not known); small marks one under the
    // small-sample rule, for the chip next to it.
    const add = (kind, key, text, sample) => {
      const item = { kind, key, text };
      if (sample) Object.assign(item, { tries: num(sample.tries), small: small(sample.tries) });
      (out[kind] || (out[kind] = [])).push(item);
    };

    // Regressions: sharp 7d drop in avg play time or spike in quick exits (<25 s) vs prior window.
    for (const r of regressions(kpis).rows) {
      const secEn = v => short(v) + ' s', secAr = v => short(v) + ' ث';
      let text;
      if (r.dropped && r.jumped) {
        text = ar
          ? 'تراجع الإقبال على ' + game(r.slug) + ' بشدّة في آخر 7 أيام: انخفض متوسط اللعب بنسبة ' + pctAr(r.avgDrop) +
            ' (' + secAr(r.recentAvgSec) + ' مقابل ' + secAr(r.priorAvgSec) + ')، وارتفع الخروج قبل 25 ثانية إلى ' +
            pctAr(r.recentBounce25) + ' (بعد ' + pctAr(r.priorBounce25) + ').'
          : nameOf(r.slug) + ' dropped sharply in the last 7 days: average play fell ' + pct(r.avgDrop) +
            ' (' + secEn(r.recentAvgSec) + ' against ' + secEn(r.priorAvgSec) + ') and quick exits under 25 s rose to ' +
            pct(r.recentBounce25) + ' (from ' + pct(r.priorBounce25) + ').';
      } else if (r.dropped) {
        text = ar
          ? 'تراجع الإقبال على ' + game(r.slug) + ' بشدّة في آخر 7 أيام: انخفض متوسط اللعب بنسبة ' + pctAr(r.avgDrop) +
            ' (' + secAr(r.recentAvgSec) + ' مقابل ' + secAr(r.priorAvgSec) + ').'
          : nameOf(r.slug) + ' dropped sharply in the last 7 days: average play fell ' + pct(r.avgDrop) +
            ' (' + secEn(r.recentAvgSec) + ' against ' + secEn(r.priorAvgSec) + ').';
      } else {
        text = ar
          ? 'ارتفع الخروج السريع من ' + game(r.slug) + ' في آخر 7 أيام: بلغت الزيارات الأقل من 25 ثانية ' +
            pctAr(r.recentBounce25) + ' (بعد ' + pctAr(r.priorBounce25) + ').'
          : nameOf(r.slug) + ' saw many more quick exits in the last 7 days: visits under 25 s rose to ' +
            pct(r.recentBounce25) + ' (from ' + pct(r.priorBounce25) + ').';
      }
      add('regression', r.slug, text);
    }

    // Where children get stuck.
    for (const l of stuckLevels(kpis).rows) {
      if (shownRate(l.rate) < T.STUCK_RATE) break;
      add('stuck', l.slug + ' ' + l.id, ar
        ? 'يترك الأطفال ' + levelLabel(l.id, lang) + ' من ' + game(l.slug) + ' دون إكمال في ' + pct(l.rate) +
          ' من المحاولات (' + int(l.quits) + ' من أصل ' + int(l.starts) + ').'
        : 'Children leave ' + nameOf(l.slug) + ' ' + levelLabel(l.id, lang) + ' unfinished in ' + pct(l.rate) +
          ' of tries (' + int(l.quits) + ' of ' + int(l.starts) + ').', { tries: l.starts });
    }

    // Too hard and too easy. An early sign (10-19 tries) is shown in the grid, never stated as a finding.
    const grid = difficultyGrid(kpis);
    const firm = v => v && (v.code === 'hard' || v.code === 'easy') && !v.early;
    for (const code of ['hard', 'easy']) {
      grid.rows.filter(r => firm(r.verdict) && r.verdict.code === code)
        .sort((a, b) => (code === 'hard' ? score(a.verdict) - score(b.verdict) : score(b.verdict) - score(a.verdict)) || cmp(a.slug, b.slug))
        .forEach(r => add(code, r.slug, difficultySentence({ slug: r.slug, code, v: r.verdict }, lang, game, nameOf), { tries: r.verdict.tries }));
    }

    // Favourite game.
    const fav = favourites(kpis).rows;
    if (fav.length && fav[0].opens > 0 && fav[0].share !== null) {
      const f = fav[0];
      add('favourite', f.slug, ar
        ? game(f.slug) + ' هي اللعبة الأكثر فتحًا: فُتحت ' + arTimes(f.opens) + '، أي ' + pct(f.share) + ' من كل مرات فتح الألعاب.'
        : nameOf(f.slug) + ' is the most opened game: ' + int(f.opens) + (f.opens === 1 ? ' open, ' : ' opens, ') + pct(f.share) + ' of all game opens.');
    }

    // Coming back.
    for (const r of returning(kpis, T.RETURN_MIN_OPENS).rows) {
      if (shownRate(r.share) < T.RETURN_RATE) break;
      add('returning', r.slug, ar
        ? 'يعود الأطفال إلى ' + game(r.slug) + ' أكثر من غيرها: ' + pct(r.share) + ' من مرات فتحها كانت لمن لعبها من قبل.'
        : 'Children come back to ' + nameOf(r.slug) + ' the most: ' + pct(r.share) + ' of its opens were by someone who had played it before.');
      break;
    }

    // PC health: 7d-vs-21d performance regressions first, then failed starts, device gap, choppy, slowest load.
    for (const p of perfRegressions(kpis).rows) {
      const partsEn = [], partsAr = [];
      if (p.smoothDropped) {
        partsEn.push('smooth motion fell to ' + pct(p.recentSmooth) + ' (from ' + pct(p.priorSmooth) + ')');
        partsAr.push('انخفضت سلاسة الحركة إلى ' + pctAr(p.recentSmooth) + ' (بعد ' + pctAr(p.priorSmooth) + ')');
      }
      if (p.loadJumped) {
        partsEn.push('loading rose to ' + seconds(p.recentLoadMs) + ' s (from ' + seconds(p.priorLoadMs) + ' s)');
        partsAr.push('ارتفع وقت التحميل إلى ' + seconds(p.recentLoadMs) + ' ث (بعد ' + seconds(p.priorLoadMs) + ' ث)');
      }
      if (p.errorsSpiked) {
        partsEn.push('start failures rose to ' + pct(p.recentFailRate) + ' (from ' + pct(p.priorFailRate) + ')');
        partsAr.push('ارتفع تعذّر التشغيل إلى ' + pctAr(p.recentFailRate) + ' (بعد ' + pctAr(p.priorFailRate) + ')');
      }
      const onlyErrors = p.errorsSpiked && !p.smoothDropped && !p.loadJumped;
      add('health', 'perf ' + p.slug, onlyErrors
        ? (ar
          ? 'تكرّر تعذّر تشغيل ' + game(p.slug) + ' في آخر 7 أيام: ' + pctAr(p.recentFailRate) + ' من مرات الفتح (بعد ' + pctAr(p.priorFailRate) + ').'
          : nameOf(p.slug) + ' failed to start more often in the last 7 days: ' + pct(p.recentFailRate) + ' of opens (up from ' + pct(p.priorFailRate) + ').')
        : (ar
          ? 'تراجع أداء ' + game(p.slug) + ' في آخر 7 أيام: ' + partsAr.join('، و') + '.'
          : nameOf(p.slug) + ' slowed down in the last 7 days: ' + partsEn.join(' and ') + '.'));
    }
    const health = pcHealth(kpis);
    health.rows.filter(r => r.flags.includes('fails'))
      .sort((a, b) => b.failRate - a.failRate || b.fails - a.fails || cmp(a.slug, b.slug))
      .forEach(r => add('health', 'fails ' + r.slug, ar
        ? 'تعذّر تشغيل ' + game(r.slug) + ' ' + arTimes(r.fails) + ' (' + int(r.failRate * 100) + ' من كل 100 مرة فتح).'
        : nameOf(r.slug) + ' failed to start ' + enTimes(r.fails) + ' (' + int(r.failRate * 100) + ' in every 100 opens).'));
    const gaps = [];
    for (const dim of ['cores', 'memory']) {
      const rows = health.devices[dim].filter(d => d.smooth !== null && d.sessions >= T.DEVICE_MIN_SESSIONS);
      if (rows.length < 2) continue;
      const worst = rows.slice().sort((a, b) => a.smooth - b.smooth || a.value - b.value)[0];
      const best = rows.slice().sort((a, b) => b.smooth - a.smooth || b.value - a.value)[0];
      const gap = Math.round((shownRate(best.smooth) - shownRate(worst.smooth)) * 100);
      if (worst.value !== best.value && shownRate(worst.smooth) < T.DEVICE_SMOOTH && gap >= Math.round(T.DEVICE_GAP * 100)) gaps.push({ dim, worst, best });
    }
    gaps.sort((a, b) => (b.best.smooth - b.worst.smooth) - (a.best.smooth - a.worst.smooth) || cmp(a.dim, b.dim));
    for (const g of gaps) {
      add('health', 'device ' + g.dim, ar
        ? 'الألعاب أقل سلاسة على الأجهزة التي ' + devicePhrase(g.dim, g.worst.value, lang) + ': حركة سلسة بنسبة ' + pct(g.worst.smooth) +
          '، مقابل ' + pct(g.best.smooth) + ' على الأجهزة التي ' + devicePhrase(g.dim, g.best.value, lang) + '.'
        : 'Games are least smooth on PCs with ' + devicePhrase(g.dim, g.worst.value, lang) + ': ' + pct(g.worst.smooth) +
          ' smooth motion, against ' + pct(g.best.smooth) + ' on PCs with ' + devicePhrase(g.dim, g.best.value, lang) + '.');
    }
    const choppy = health.rows.filter(r => r.flags.includes('choppy')).sort((a, b) => a.smooth - b.smooth || cmp(a.slug, b.slug))[0];
    if (choppy) {
      add('health', 'choppy ' + choppy.slug, ar
        ? game(choppy.slug) + ' هي الأقل سلاسة: حركة سلسة بنسبة ' + pct(choppy.smooth) +
          (health.overall.smooth !== null ? ' (كل الألعاب: ' + pct(health.overall.smooth) + ').' : '.')
        : nameOf(choppy.slug) + ' is the least smooth game: ' + pct(choppy.smooth) + ' smooth motion' +
          (health.overall.smooth !== null ? ' (all games: ' + pct(health.overall.smooth) + ').' : '.'));
    }
    const slow = health.rows.filter(r => r.flags.includes('slowLoad')).sort((a, b) => b.loadMs - a.loadMs || cmp(a.slug, b.slug))[0];
    if (slow) {
      // "The slowest" only when no shown game is slower, even one opened too few times to flag.
      const slowest = health.rows.every(r => r.loadMs === null || !r.loads || r.loadMs <= slow.loadMs);
      add('health', 'load ' + slow.slug, ar
        ? 'تحتاج ' + game(slow.slug) + ' إلى ' + seconds(slow.loadMs) + ' ثانية في المتوسط حتى تفتح' + (slowest ? '، وهي الأبطأ بين الألعاب.' : '.')
        : nameOf(slow.slug) + ' takes ' + seconds(slow.loadMs) + ' seconds to open on average' + (slowest ? ', the slowest of all games.' : '.'));
    }

    // Trend: the last full week against the one before (today is still filling up).
    const days = list(kpis.daily).filter(d => d && d.day !== o.today);
    if (days.length >= 2 * T.TREND_DAYS) {
      const recent = days.slice(-T.TREND_DAYS), before = days.slice(-2 * T.TREND_DAYS, -T.TREND_DAYS);
      if (recent.every(shown) && before.every(shown)) {
        const a = sum(before.map(d => d.sessions)), b = sum(recent.map(d => d.sessions));
        const change = a ? (b - a) / a : null;
        if (a >= T.TREND_MIN && change !== null && shownRate(Math.abs(change)) >= T.TREND_CHANGE) {
          const up = change > 0;
          add('trend', up ? 'up' : 'down', ar
            ? (up ? 'زادت' : 'انخفضت') + ' جلسات اللعب بنسبة ' + pct(Math.abs(change)) + ' في آخر 7 أيام كاملة مقارنة بالأيام السبعة التي قبلها (' +
              int(b) + ' مقابل ' + int(a) + ').'
            : 'Play sessions went ' + (up ? 'up' : 'down') + ' ' + pct(Math.abs(change)) + ' in the last 7 full days compared with the 7 days before (' +
              int(b) + ' against ' + int(a) + ').');
        }
      }
    }

    // Hearts: the game children gave the most hearts (pressed minus taken back).
    const hearted = list(kpis.games).filter(g => shown(g) && g.hearts).map(g => {
      const on = num(g.hearts.on) || 0, off = num(g.hearts.off) || 0;
      return { slug: g.slug, on, off, net: on - off };
    }).filter(g => g.net >= T.HEARTS_MIN).sort((a, b) => b.net - a.net || b.on - a.on || cmp(a.slug, b.slug));
    for (const h of hearted.slice(0, 2)) {
      add('hearts', h.slug, ar
        ? 'نالت ' + game(h.slug) + ' أكثر القلوب في هذه الفترة: ' + int(h.net) + ' ' + arWord(h.net, ['قلب', 'قلبان', 'قلوب', 'قلبًا']) +
          (h.off ? ' بعد طرح ما أُلغي، إذ ضُغط قلبها ' + arTimes(h.on) + ' وأُلغي ' + arTimes(h.off) + '.' : '.')
        : nameOf(h.slug) + ' got the most hearts in this period: ' + int(h.net) +
          (h.off ? ' after the ones taken back (its heart was pressed ' + enTimes(h.on) + ' and taken back ' + enTimes(h.off) + ').' : '.'));
    }
    return out;
  }

  // How far a judged cell is from "about right": lower is harder.
  function score(v) {
    if (v.basis === 'completion') return v.done;
    if (v.basis === 'quit') return -v.quit;
    return v.win - (v.quit || 0);
  }

  function difficultySentence(j, lang, game, nameOf) {
    const ar = lang === 'ar', v = j.v, who = ar ? 'الأطفال' : 'children';
    if (j.code === 'hard') {
      if (v.basis === 'quit') {
        return ar ? 'تبدو لعبة ' + game(j.slug) + ' صعبة جدًا على ' + who + ': يتركون ' + pct(v.quit) + ' من جولاتهم دون إكمال.'
          : nameOf(j.slug) + ' looks too hard for ' + who + ': they leave ' + pct(v.quit) + ' of their rounds unfinished.';
      }
      if (v.basis === 'completion') {
        return ar ? 'تبدو لعبة ' + game(j.slug) + ' صعبة جدًا على ' + who + ': تنتهي ' + pct(v.done) + ' فقط من جولاتهم بالفوز.'
          : nameOf(j.slug) + ' looks too hard for ' + who + ': only ' + pct(v.done) + ' of their rounds end in a win.';
      }
      return ar ? 'تبدو لعبة ' + game(j.slug) + ' صعبة جدًا على ' + who + ': يفوزون في ' + pct(v.win) + ' من الجولات التي يُنهونها، ويتركون ' +
          pct(v.quit || 0) + ' من جولاتهم دون إكمال.'
        : nameOf(j.slug) + ' looks too hard for ' + who + ': they win ' + pct(v.win) + ' of the rounds they finish and leave ' +
          pct(v.quit || 0) + ' of their rounds unfinished.';
    }
    if (v.basis === 'completion') {
      return ar ? 'تبدو لعبة ' + game(j.slug) + ' سهلة جدًا على ' + who + ': تنتهي ' + pct(v.done) + ' من جولاتهم بالفوز.'
        : nameOf(j.slug) + ' looks too easy for ' + who + ': ' + pct(v.done) + ' of their rounds end in a win.';
    }
    return ar ? 'تبدو لعبة ' + game(j.slug) + ' سهلة جدًا على ' + who + ': يفوزون في ' + pct(v.win) + ' من الجولات التي يُنهونها، ولا يتركون دون إكمال إلا ' +
        pct(v.quit || 0) + ' من جولاتهم.'
      : nameOf(j.slug) + ' looks too easy for ' + who + ': they win ' + pct(v.win) + ' of the rounds they finish and leave only ' +
        pct(v.quit || 0) + ' of their rounds unfinished.';
  }

  // Up to five sentences: [{ kind, key, text }].
  // options: { lang: 'ar' | 'en', name: slug -> display name, today: 'YYYY-MM-DD' }
  function insights(kpis, options) {
    const lang = options && options.lang === 'ar' ? 'ar' : 'en', ar = lang === 'ar';
    if (!kpis || typeof kpis !== 'object' || !kpis.totals) return [];
    // Only an older server leaves the totals out; this dashboard shows every number.
    if (!shown(kpis.totals)) {
      return [{ kind: 'old', key: 'totals', text: ar ? 'هذا الخادم إصدار أقدم لا يرسل أرقام المجموعات الصغيرة. حدِّث الخادم لترى كل الأرقام.'
        : 'This server is an older version that leaves out small groups. Update the server to see every number.' }];
    }
    if (!num(kpis.totals.sessions)) {
      return [{ kind: 'empty', key: 'totals', text: ar ? 'لم يُسجَّل أي لعب في هذه الفترة بعد.' : 'No play has been recorded in this period yet.' }];
    }
    const sets = sentenceSet(kpis, options);
    const picked = [];
    for (let pass = 0; pass < 2 && picked.length < MAX_INSIGHTS; pass++) {
      for (const kind of KIND_ORDER) {
        const item = sets[kind] && sets[kind][pass];
        if (item && picked.length < MAX_INSIGHTS) picked.push(item);
      }
    }
    if (!picked.length) {
      return [{ kind: 'quiet', key: 'none', text: ar ? 'لا يوجد ما يلفت الانتباه في هذه الفترة بعد.' : 'Nothing stands out in this period yet.' }];
    }
    return picked;
  }

  // ---- research sentences (the Habits and Games tabs) ----------------------------
  // At most five sentences from facts the page derives with research.js:
  //   persist   [{ slug, share, n }]: after a loss or a quit, the share that tried the
  //             same level again (n rounds)
  //   tired     { early: { value, n }, late: { value, n } }: the win rate in the first
  //             10 minutes of a session and after 20
  //   session   { median, open, n }: the median length of the play sessions (minutes)
  //   peak      { weekday, hour, share }: the busiest weekday and hour, and its share of play
  // options: { lang, name: slug -> name, weekday: (0-6) -> name }
  // Every comparison is an association: children choose what they play.
  const RESEARCH_ORDER = ['persist', 'tired', 'session', 'peak'];
  function researchInsights(facts, options) {
    const o = options || {}, ar = o.lang === 'ar', lang = ar ? 'ar' : 'en';
    const nameOf = typeof o.name === 'function' ? o.name : slug => slug;
    const game = slug => ar ? '«' + FSI + nameOf(slug) + PDI + '»' : nameOf(slug);
    const dayName = typeof o.weekday === 'function' ? o.weekday : d => String(d);
    const f = facts || {};
    const out = [];
    const add = (kind, key, text, sample) => out.push({ kind, key, text, tries: num(sample && sample.tries), small: !!sample && small(sample.tries) });
    // Persistence: the game children most often try again after a loss.
    const tries = list(f.persist).filter(p => p && num(p.share) !== null && p.n >= T.SMALL_TRIES).sort((a, b) => b.share - a.share || b.n - a.n || cmp(a.slug, b.slug));
    if (tries.length >= 2) {
      const p = tries[0];
      add('persist', p.slug, ar
        ? 'بعد خسارة جولة أو تركها في ' + game(p.slug) + ' يعيد الأطفال المرحلة نفسها في ' + pct(p.share) + ' من المرات، أكثر من أي لعبة أخرى.'
        : 'After losing or leaving a round of ' + nameOf(p.slug) + ', children try the same level again ' + pct(p.share) + ' of the time, more than in any other game.',
      { tries: p.n });
    }
    // Tiredness: the win rate later in a session against its first minutes.
    const t = f.tired;
    if (t && t.early && t.late && num(t.early.value) !== null && num(t.late.value) !== null && t.early.n >= T.SMALL_TRIES && t.late.n >= T.SMALL_TRIES) {
      const drop = Math.round(t.early.value * 100) - Math.round(t.late.value * 100);
      if (Math.abs(drop) >= 5) {
        add('tired', drop > 0 ? 'down' : 'up', ar
          ? 'يفوز الأطفال في ' + pct(t.late.value) + ' من جولاتهم بعد 20 دقيقة من اللعب، مقابل ' + pct(t.early.value) + ' في أول 10 دقائق من الجلسة.'
          : 'Children win ' + pct(t.late.value) + ' of their rounds after 20 minutes of play, against ' + pct(t.early.value) + ' in the first 10 minutes of a session.',
        { tries: Math.min(t.early.n, t.late.n) });
      }
    }
    // Session length: the median of the play sessions.
    const ss = f.session;
    if (ss && num(ss.median) !== null && ss.n > 0) {
      const m = Math.max(1, Math.round(ss.median));
      add('session', 'median', ar
        ? (ss.open ? 'تمتد نصف جلسات اللعب ' + int(m) + ' دقيقة أو أكثر.' : 'تنتهي نصف جلسات اللعب خلال ' + int(m) + ' ' + arWord(m, ['دقيقة', 'دقيقتين', 'دقائق', 'دقيقة']) + ' أو أقل.')
        : (ss.open ? 'Half of the play sessions last ' + int(m) + ' minutes or more.' : 'Half of the play sessions last ' + int(m) + (m === 1 ? ' minute' : ' minutes') + ' or less.'),
      { tries: ss.n >= T.SMALL_TRIES ? null : ss.n });
    }
    // The busiest weekday and hour.
    const pk = f.peak;
    if (pk && num(pk.share) !== null && pk.share > 0) {
      const at = String(pk.hour).padStart(2, '0') + ':00';
      add('peak', pk.weekday + ' ' + pk.hour, ar
        ? 'أكثر أوقات اللعب ازدحامًا يوم ' + dayName(pk.weekday) + ' عند الساعة ' + iso(at) + '، وفيه ' + pct(pk.share) + ' من وقت اللعب.'
        : 'The busiest time is ' + dayName(pk.weekday) + ' at ' + at + ', with ' + pct(pk.share) + ' of the play time.');
    }
    out.sort((a, b) => RESEARCH_ORDER.indexOf(a.kind) - RESEARCH_ORDER.indexOf(b.kind));
    if (!out.length) return [{ kind: 'quiet', key: 'none', text: ar ? 'لا يوجد ما يلفت الانتباه في هذه الفترة بعد.' : 'Nothing stands out in this period yet.' }];
    return out.slice(0, MAX_INSIGHTS);
  }

  return Object.freeze({
    T, PERF_T, KIND_ORDER, shown, shownRate, small, researchInsights,
    int, decimal, short, pct, duration, seconds, arWord, arTimes, enTimes,
    catalogName, levelLabel, deviceLabel, p95LoadMs, p95LoadOpen, p95Load, errorBreakdown, portalVitals, cleanRelease, deployBuilds, buildGameDiffs,
    favourites, stuckLevels, verdict, difficultyGrid, returning, regressions, perfRegressions, scorecard, duoSummary, pcHealth, fleetHealth, activeAlerts, insights
  });
}));
