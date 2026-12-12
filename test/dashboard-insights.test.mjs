// The dashboard's insight rules (dashboard/insights.js): thresholds, ranking,
// every group described (even one session) with the small-sample flag, both languages,
// empty data; and dashboard/demo/: the real server's own answers (dashboard/make-demo.mjs,
// run again here), in the shapes the tabs read, with research files that follow the data
// dictionary. Play is anonymous (schema 5): no sentence or answer counts children. Pure
// Node: insights.js and i18n.js are plain browser scripts, loaded here in a vm context
// with a stand-in window.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dashboard = path.join(repo, 'dashboard');
// The games site's checkout, found the way dashboard/make-names.mjs finds it (SG_SITE_DIR, or
// school-games next to this repository). The tests that compare with the site's catalog and
// game code skip when it is not there.
const siteRoot = process.env.SG_SITE_DIR ? path.resolve(process.env.SG_SITE_DIR) : path.resolve(repo, '../school-games');
const SITE = fs.existsSync(path.join(siteRoot, 'js/catalog.js')) ? siteRoot : null;
const needsSite = { skip: SITE ? false : 'needs the school-games checkout (set SG_SITE_DIR)' };

// In this realm (so arrays compare with deepStrictEqual), with `window` as a parameter.
function loadScripts(...files) {
  const window = {};
  for (const file of files) {
    vm.runInThisContext('(function (window) {' + fs.readFileSync(path.join(dashboard, file), 'utf8') + '\n})', { filename: file })(window);
  }
  return window;
}
const I = loadScripts('insights.js').SGInsights;
const TEXT = loadScripts('insights.js', 'i18n.js').SGDashText;

const ARABIC = /[؀-ۿ]/;
const ARABIC_INDIC_DIGITS = /[٠-٩۰-۹]/;
const LATIN_WORD = /[A-Za-z]{2,}/;
const strip = text => text.replace(/[\u2066-\u2069]/g, '');

// ---- a small hand-made KPI answer in the documented shape ------------------------
const codes = (w, l, q, d = 0, e = 0) => ({ w, l, d, e, q });
function game(slug, { opens = 40, sessions = 30, starts = 100, c = codes(60, 30, 10), smooth = 0.9, loadMs = 200, il = [80, 10, 5, 3, 1, 1],
  errors = { t: 0, x: 0, l: 0 }, playsBefore = [20, 5, 5, 5, 5], pcRepeatOpens = 0, organic = null, trend = null } = {}) {
  const wl = c.w + c.l;
  return {
    slug, sessions, opens, closes: opens, engagedMinutes: opens * 2, avgEngagedSecPerOpen: 120,
    rounds: { starts, ends: starts, codes: c },
    completionRate: starts ? Math.round(c.w / starts * 1e4) / 1e4 : null, winRate: wl ? Math.round(c.w / wl * 1e4) / 1e4 : null,
    dropOffRate: starts ? Math.round(c.q / starts * 1e4) / 1e4 : null, avgTier: null, hits: 0, misses: 0, accuracy: null,
    rt: [0, 0, 0, 0, 0, 0], il, frames: { counts: [smooth * 1000, (1 - smooth) * 1000, 0, 0], smoothShare: smooth, stallShare: 0 },
    loads: opens, avgLoadMs: loadMs, errors, sources: { catalog: opens }, replay: { replayIndex: [starts, 0, 0, 0, 0, 0], playsBefore, pcRepeatOpens },
    organic: organic || { opens, engagedMinutes: opens * 2, avgSec: 120, bounce25Rate: 0.1, stay2mRate: 0.6 },
    trend
  };
}
function level(slug, id, starts, quits, sessions = 10) {
  return { slug, id, sessions, starts, ends: starts, codes: codes(starts - quits, 0, quits), completionRate: (starts - quits) / starts,
    winRate: 1, dropOffRate: Math.round(quits / starts * 1e4) / 1e4, avgMs: 30000, avgTier: null };
}
function sample(overrides = {}) {
  const games = [
    game('alpha', { opens: 120, sessions: 80, c: codes(30, 60, 10) }),                       // win 33 %: too hard
    game('bravo', { opens: 90, sessions: 60, c: codes(95, 2, 3), playsBefore: [10, 20, 20, 20, 20] }), // too easy, comes back 89 %
    game('charlie', { opens: 60, sessions: 40, c: codes(0, 0, 10, 0, 90) }),                 // endless: no winner
    game('delta', { opens: 60, sessions: 45, smooth: 0.7, loadMs: 4200, errors: { t: 4, x: 0, l: 0 } }), // PC problems
    { slug: 'secret', suppressed: true }
  ];
  return {
    v: 1, range: { from: '2026-10-01', to: '2026-10-21', days: 21 }, minSessions: 3,
    totals: { sessions: 300, engagedMinutes: 2000, avgEngagedMinutesPerSession: 6.67, gameOpens: 330, roundsStarted: 400, roundsEnded: 400, errors: 4 },
    daily: Array.from({ length: 21 }, (_, i) => ({ day: `2026-10-${String(i + 1).padStart(2, '0')}`, sessions: i < 14 ? 10 : 15, engagedMinutes: 50, opens: 12 })),
    games,
    levels: [
      level('alpha', 'L2', 40, 16), level('alpha', 'L10', 40, 16), level('bravo', 'L1', 50, 20), level('delta', 'L3', 19, 15),
      level('charlie', 'endless', 100, 10), { slug: 'secret', id: 'L1', suppressed: true }
    ],
    sources: [{ src: 'catalog', sessions: 300, opens: 330 }],
    devices: {
      cores: [{ value: 1, suppressed: true }, { value: 2, sessions: 50, frames: { counts: [70, 30, 0, 0], smoothShare: 0.7, stallShare: 0 }, il: [1, 0, 0, 0, 0, 0], avgLoadMs: 2000 },
        { value: 8, sessions: 80, frames: { counts: [92, 8, 0, 0], smoothShare: 0.92, stallShare: 0 }, il: [1, 0, 0, 0, 0, 0], avgLoadMs: 900 }],
      memory: [], screen: []
    },
    modes: [{ mode: 'web', sessions: 300 }],
    ...overrides
  };
}
const NAMES = { alpha: 'Alpha Run', bravo: 'Bravo Hop', charlie: 'Charlie Dash', delta: 'Delta Drive', secret: 'Secret Game' };
const AR_NAMES = { alpha: 'جري ألفا', bravo: 'قفز برافو', charlie: 'اندفاع تشارلي', delta: 'قيادة دلتا', secret: 'لعبة سرية' };
const opts = lang => ({ lang, name: slug => (lang === 'ar' ? AR_NAMES : NAMES)[slug] || slug, today: '2026-10-21' });

test('the difficulty verdict follows the documented thresholds', () => {
  assert.deepEqual({ ...I.T }, {
    MIN_TRIES: 20, MIN_EARLY_TRIES: 10, MIN_SESSIONS_NO_TRIES: 5, HARD_WIN: 0.4, HARD_QUIT: 0.3, EASY_WIN: 0.9, EASY_QUIT: 0.1,
    HARD_COMPLETION: 0.3, EASY_COMPLETION: 0.85, STUCK_MIN_TRIES: 20, STUCK_RATE: 0.25, RETURN_MIN_OPENS: 20, RETURN_RATE: 0.5,
    FAIL_MIN_OPENS: 20, FAIL_MIN: 3, FAIL_RATE: 0.03, SLOW_LOAD_MS: 400, SLOW_LOAD_MIN: 10, CHOPPY_SMOOTH: 0.9, SLOW_INPUT: 0.1,
    DEVICE_MIN_SESSIONS: 10, DEVICE_SMOOTH: 0.85, DEVICE_GAP: 0.05, TREND_DAYS: 7, TREND_MIN: 20, TREND_CHANGE: 0.1,
    REGRESS_MIN_OPENS: 10, REGRESS_AVG_DROP: 0.35, REGRESS_BOUNCE_JUMP: 0.2,
    HEARTS_MIN: 3, SMALL_TRIES: 20
  });
  assert.equal('MIN_SESSIONS' in I.T, false, 'no privacy floor: every group is described');
  assert.equal('SMALL_STUDENTS' in I.T, false, 'play is anonymous: no rule counts children');
  const v = cell => I.verdict({ tries: 20, sessions: 10, winnable: true, ...cell }).code;
  // Fewer than 10 tries: not enough yet; 10-19: the same rules as an early sign; 20 or more: a verdict.
  assert.deepEqual(I.verdict({ tries: 9, winnable: true, winRate: 0.1, dropOffRate: 0.5 }), { code: 'few', tries: 9 });
  assert.deepEqual(I.verdict({ tries: 10, winnable: true, winRate: 0.1, dropOffRate: 0.5 }),
    { code: 'hard', basis: 'win', win: 0.1, quit: 0.5, tries: 10, early: true });
  assert.equal(I.verdict({ tries: 19, winnable: true, winRate: 0.95, dropOffRate: 0 }).early, true);
  assert.equal(I.verdict({ tries: 19, winnable: true, winRate: 0.95, dropOffRate: 0 }).code, 'easy');
  assert.equal(I.verdict({ tries: 20, winnable: true, winRate: 0.95, dropOffRate: 0 }).early, undefined, '20 tries: a verdict');
  assert.equal(I.verdict({ tries: 12, winnable: false }).early, undefined, 'an unrated game is no early sign');
  assert.equal(v({ winRate: 0.39, dropOffRate: 0 }), 'hard');
  assert.equal(v({ winRate: 0.40, dropOffRate: 0.29 }), 'right');
  assert.equal(v({ winRate: 0.70, dropOffRate: 0.30 }), 'hard', '30 % left unfinished is too hard');
  assert.equal(v({ winRate: 0.89, dropOffRate: 0.32 }), 'hard');
  assert.equal(v({ winRate: 1, dropOffRate: 0.32 }), 'right', 'a game children always win but often leave (it cannot be lost) is not too hard');
  assert.equal(v({ winRate: 0.90, dropOffRate: 0.5 }), 'right');
  assert.equal(v({ winRate: 0.90, dropOffRate: 0.09 }), 'easy');
  assert.equal(v({ winRate: 0.90, dropOffRate: 0.10 }), 'right');
  assert.equal(v({ winRate: 0.89, dropOffRate: 0 }), 'right');
  assert.equal(v({ winRate: null, dropOffRate: 0.31 }), 'hard', 'every finished round was a quit');
  assert.equal(I.verdict({ tries: 30, winnable: true, winRate: null, dropOffRate: 0.31 }).basis, 'quit');
  assert.equal(v({ winRate: null, dropOffRate: 0.1 }), 'none');
  assert.equal(v({ winnable: false, winRate: null, dropOffRate: 0.9 }), 'none', 'endless and two-player games are not rated');
  assert.equal(I.verdict({ suppressed: true }).code, 'missing', 'an older server\'s group without numbers is not judged');
  assert.equal(I.verdict(null).code, 'missing');
  // An older server: only the completion rate for a game, and no tries.
  const c = cell => I.verdict({ tries: null, winnable: true, ...cell }).code;
  assert.equal(c({ sessions: 4, completionRate: 0.1 }), 'few', 'fewer than 5 play sessions when tries are unknown');
  assert.equal(c({ sessions: 5, completionRate: 0.29 }), 'hard');
  assert.equal(c({ sessions: 5, completionRate: 0.30 }), 'right');
  assert.equal(c({ sessions: 5, completionRate: 0.85 }), 'easy');
  assert.equal(I.verdict({ tries: null, sessions: 9, winnable: true, completionRate: 0.5 }).basis, 'completion');
  // Rates are judged as the whole percentages the page shows.
  assert.equal(v({ winRate: 0.396, dropOffRate: 0 }), 'right', '39.6 % is shown as 40 %');
  assert.equal(v({ winRate: 0.394, dropOffRate: 0 }), 'hard');
  const choppy = smooth => I.pcHealth({ games: [game('g', { smooth })] }).rows[0].flags.includes('choppy');
  assert.deepEqual([0.894, 0.8951, 0.91].map(choppy), [true, false, false]);
  const slowLoad = loadMs => I.pcHealth({ games: [game('g', { loadMs })] }).rows[0].flags.includes('slowLoad');
  assert.deepEqual([349, 350, 400].map(slowLoad), [false, true, true]);
});

test('rankings are deterministic: a number first, then the slug and the id', () => {
  const stuck = I.stuckLevels(sample()).rows.map(l => l.slug + ' ' + l.id);
  // 40 % for three levels: more quits first, then by slug and natural level order; delta L3 has 19 tries.
  assert.deepEqual(stuck, ['bravo L1', 'alpha L2', 'alpha L10', 'charlie endless']);
  const shuffled = sample({ games: sample().games.slice().reverse(), levels: sample().levels.slice().reverse() });
  assert.deepEqual(I.stuckLevels(shuffled).rows, I.stuckLevels(sample()).rows);
  // charlie and delta both have 60 opens: more play sessions first.
  assert.deepEqual(I.favourites(shuffled).rows.map(g => g.slug), ['alpha', 'bravo', 'delta', 'charlie']);
  assert.deepEqual(I.favourites(shuffled).rows.map(g => g.slug), I.favourites(sample()).rows.map(g => g.slug));
  const tie = sample({ games: [game('zulu', { opens: 50, sessions: 10 }), game('yankee', { opens: 50, sessions: 10 }), game('xray', { opens: 50, sessions: 12 })] });
  assert.deepEqual(I.favourites(tie).rows.map(g => g.slug), ['xray', 'yankee', 'zulu']);
  assert.deepEqual(I.returning(sample(), 20).rows[0].slug, 'bravo');
  assert.equal(Math.round(I.returning(sample(), 20).rows[0].share * 100), 89);
  // The grid puts problems first: too hard, then too easy, then the rest.
  const grid = I.difficultyGrid(sample());
  assert.deepEqual(grid.rows.map(r => [r.slug, r.verdict.code]), [['alpha', 'hard'], ['bravo', 'easy'], ['delta', 'right'], ['charlie', 'none']]);
  assert.deepEqual(I.difficultyGrid(shuffled).rows, grid.rows);
  assert.equal(grid.byCompletion, false, 'every verdict rests on tries: the page explains no fallback rule');
});

test('every group is described, even one session, with the small-sample flag', () => {
  // Echo was opened once: it is ranked, judged and named like any other game.
  const one = sample();
  one.games.push(game('echo', { opens: 1, sessions: 1, starts: 1, c: codes(0, 1, 0), playsBefore: [1, 0, 0, 0, 0] }));
  one.levels.push(level('echo', 'L1', 1, 1, 1));
  assert.ok(I.favourites(one).rows.some(g => g.slug === 'echo' && g.opens === 1));
  assert.ok(I.difficultyGrid(one).rows.some(r => r.slug === 'echo' && r.verdict.code === 'few' && r.small === true));
  assert.equal(I.stuckLevels(one, 1).rows.find(l => l.slug === 'echo').small, true);
  // The chip of a level rests on its tries.
  const days = sample();
  days.levels.push(level('foxtrot', 'L1', 40, 20), level('foxtrot', 'L2', 12, 6));
  const fox = I.stuckLevels(days, 1).rows.filter(l => l.slug === 'foxtrot');
  assert.deepEqual(fox.map(l => [l.id, l.small]), [['L1', false], ['L2', true]]);
  const said = I.insights(days, { lang: 'en' }).find(x => x.key === 'foxtrot L1');
  assert.ok(said && said.tries === 40 && !said.small);
  // The rule: fewer than 20 tries; a count not sent says nothing.
  assert.deepEqual([100, 19, 20, null, 5, 0].map(n => I.small(n)), [false, true, false, false, true, true]);
  // An older server's answer may still count students per game and level: nothing reads them,
  // so no chip and no sentence counts children.
  const older = sample();
  older.games.forEach(g => { if (I.shown(g)) g.students = 3; });
  older.levels.forEach(l => { if (I.shown(l)) l.students = 2; });
  for (const lang of ['en', 'ar']) {
    assert.deepEqual(I.insights(older, opts(lang)), I.insights(sample(), opts(lang)));
    assert.ok(I.insights(older, opts(lang)).every(s => !('students' in s)), 'no sentence counts children');
  }
  assert.ok(I.favourites(older).rows.every(r => !('students' in r) && !('small' in r)), 'a favourite rests on opens: no chip');
  assert.ok(I.difficultyGrid(older).rows.every(r => !('students' in r)));
  // An early sign is shown in the grid, never stated as "too hard".
  const early = sample({ games: [game('alpha', { opens: 120, sessions: 80, starts: 15, c: codes(2, 13, 0) })], levels: [] });
  assert.equal(I.difficultyGrid(early).rows[0].verdict.early, true);
  assert.ok(!I.insights(early, opts('en')).some(s => s.kind === 'hard'));
  // Totals, days and groups an older server marked "suppressed" have no numbers: left out, never read as zero.
  const old = sample();
  old.games[4] = { slug: 'secret', suppressed: true };
  old.daily[16] = { day: old.daily[16].day, suppressed: true };
  assert.ok(!I.favourites(old).rows.some(g => g.slug === 'secret'));
  assert.ok(!I.difficultyGrid(old).rows.some(r => r.slug === 'secret'));
  assert.ok(!I.insights(old, opts('en')).some(s => s.kind === 'trend'), 'a day without numbers stops the trend sentence');
  for (const lang of ['en', 'ar']) {
    const list = I.insights(sample({ totals: { suppressed: true } }), opts(lang));
    assert.deepEqual(list.map(s => s.kind), ['old']);
    assert.match(list[0].text, lang === 'ar' ? /حدِّث الخادم/ : /Update the server/);
    // A one-session period is described like any other.
    const tiny = I.insights(sample({ totals: { ...sample().totals, sessions: 1 } }), opts(lang));
    assert.ok(tiny.length >= 1 && !tiny.some(s => s.kind === 'old' || s.kind === 'empty'));
  }
});

test('the most hearted game: hearts pressed minus taken back, in both languages', () => {
  const k = sample({ levels: [] });
  k.games[1].hearts = { on: 23, off: 2 };
  k.games[2].hearts = { on: 4, off: 0 };
  assert.ok(I.KIND_ORDER.includes('hearts'));
  assert.deepEqual(I.insights(k, opts('en')).map(s => s.kind), I.insights(k, opts('ar')).map(s => s.kind));
  assert.ok(I.insights(k, opts('en')).length <= 5);
  // Hearts come after the other kinds: a quiet answer leaves room for them.
  const quiet = sample({ levels: [], devices: { cores: [], memory: [], screen: [] },
    games: [{ ...game('bravo', { playsBefore: [40, 0, 0, 0, 0] }), hearts: { on: 23, off: 2 } }, { ...game('charlie', { playsBefore: [40, 0, 0, 0, 0] }), hearts: { on: 2, off: 0 } }] });
  const q = I.insights(quiet, opts('en')).find(s => s.kind === 'hearts');
  assert.equal(q.text, 'Bravo Hop got the most hearts in this period: 21 after the ones taken back (its heart was pressed 23 times and taken back twice).');
  assert.equal(strip(I.insights(quiet, opts('ar')).find(s => s.kind === 'hearts').text),
    'نالت «قفز برافو» أكثر القلوب في هذه الفترة: 21 قلبًا بعد طرح ما أُلغي، إذ ضُغط قلبها 23 مرة وأُلغي مرتين.');
  assert.ok(!I.insights(quiet, opts('en')).some(s => s.key === 'charlie' && s.kind === 'hearts'), '2 hearts are not a finding');
});

test('a game is called the slowest to open only when no shown game is slower', () => {
  // Only the favourite and the loading-time sentences: one game every child opens for the first time.
  const quiet = extra => sample({ levels: [], devices: { cores: [], memory: [], screen: [] },
    games: [game('delta', { opens: 60, sessions: 45, loadMs: 4200, playsBefore: [60, 0, 0, 0, 0] }), ...extra] });
  const load = k => I.insights(k, opts('en')).find(s => s.key.startsWith('load ')).text;
  assert.equal(load(quiet([])), 'Delta Drive takes 4.2 seconds to open on average, the slowest of all games.');
  // A game opened only 5 times is not judged, but it is slower: no "slowest" for Delta Drive.
  const slower = quiet([game('echo', { opens: 5, sessions: 4, loadMs: 6000, playsBefore: [5, 0, 0, 0, 0] })]);
  assert.equal(load(slower), 'Delta Drive takes 4.2 seconds to open on average.');
  assert.ok(!I.insights(slower, opts('ar')).find(s => s.key.startsWith('load ')).text.includes('الأبطأ'));
});

test('names.js carries every catalog game\'s names (rebuild: node dashboard/make-names.mjs)', needsSite, async () => {
  const { namesSource } = await import('../dashboard/make-names.mjs');
  assert.equal(fs.readFileSync(path.join(dashboard, 'names.js'), 'utf8').replace(/\r\n/g, '\n'), namesSource(), 'names.js is out of date: run node dashboard/make-names.mjs');
  const names = loadScripts('names.js').SG_GAME_NAMES;
  const site = {};
  vm.runInNewContext(fs.readFileSync(path.join(SITE, 'js/catalog.js'), 'utf8'), { window: site });
  assert.deepEqual(Object.keys(names).sort(), [...site.GAMES].map(g => g.slug).sort());
  for (const g of site.GAMES) assert.deepEqual(names[g.slug], [I.catalogName(g, 'ar'), I.catalogName(g, 'en')], g.slug);
});

test('the sentences: at most five, one kind at a time, in the documented order', () => {
  assert.deepEqual(I.KIND_ORDER, ['regression', 'health', 'stuck', 'hard', 'favourite', 'returning', 'trend', 'easy', 'hearts']);
  const en = I.insights(sample(), opts('en'));
  assert.deepEqual(en.map(s => s.kind), ['health', 'stuck', 'hard', 'favourite', 'returning']);
  assert.equal(en[0].text, 'Delta Drive failed to start 4 times (7 in every 100 opens).');
  assert.equal(en[1].text, 'Children leave Bravo Hop level 1 unfinished in 40% of tries (20 of 50).');
  assert.equal(en[2].text, 'Alpha Run looks too hard for children: they win 33% of the rounds they finish and leave 10% of their rounds unfinished.');
  assert.equal(en[3].text, 'Alpha Run is the most opened game: 120 opens, 36% of all game opens.');
  assert.equal(en[4].text, 'Children come back to Bravo Hop the most: 89% of its opens were by someone who had played it before.');
  assert.deepEqual(I.insights(sample(), opts('en')), en, 'the same input gives the same sentences');
  // Without the first kinds, the later ones (trend, too easy) come in.
  const quiet = sample({ levels: [] });
  quiet.games[0] = game('alpha', { opens: 120, sessions: 80 });
  const kinds = I.insights(quiet, opts('en')).map(s => s.kind);
  assert.deepEqual(kinds, ['health', 'favourite', 'returning', 'trend', 'easy']);
  const trend = I.insights(quiet, opts('en')).find(s => s.kind === 'trend');
  // Today (21 October) is left out: 14-20 October against 7-13 October.
  assert.equal(trend.text, 'Play sessions went up 43% in the last 7 full days compared with the 7 days before (100 against 70).');
  // A range from an older server that names an age group changes nothing: sentences speak of every child.
  const band = sample({ range: { ...sample().range, band: '10-11' } });
  assert.deepEqual(I.insights(band, opts('en')), en);
});

test('both languages: Arabic sentences are Arabic with Western digits, English ones are English', () => {
  const en = I.insights(sample(), opts('en')), ar = I.insights(sample(), opts('ar'));
  assert.equal(en.length, ar.length);
  assert.deepEqual(en.map(s => s.kind + s.key), ar.map(s => s.kind + s.key), 'the same findings in both languages');
  for (const s of en) assert.ok(!ARABIC.test(s.text), s.text);
  for (const s of ar) {
    assert.ok(ARABIC.test(s.text), s.text);
    assert.ok(!LATIN_WORD.test(strip(s.text)), 'no English words: ' + s.text);
    assert.ok(!ARABIC_INDIC_DIGITS.test(s.text), 'Western digits: ' + s.text);
    assert.match(s.text, /«\u2068[^»]+\u2069»/, 'a game name in guillemets, isolated');
  }
  assert.equal(strip(ar[0].text), 'تعذّر تشغيل «قيادة دلتا» 4 مرات (7 من كل 100 مرة فتح).');
  assert.equal(strip(ar[1].text), 'يترك الأطفال المرحلة 1 من «قفز برافو» دون إكمال في 40% من المحاولات (20 من أصل 50).');
  assert.equal(strip(ar[2].text), 'تبدو لعبة «جري ألفا» صعبة جدًا على الأطفال: يفوزون في 33% من الجولات التي يُنهونها، ويتركون 10% من جولاتهم دون إكمال.');
  // Labels and Arabic counting.
  assert.equal(I.levelLabel('w1-2', 'en'), 'world 1, level 2');
  assert.equal(I.levelLabel('L3', 'ar'), 'المرحلة 3');
  assert.equal(I.levelLabel('s4', 'en'), '4×4 board');
  assert.equal(I.levelLabel('cpu-hard', 'en'), 'round “cpu-hard”');
  assert.deepEqual([1, 2, 3, 10, 11, 100, 103, 2.5].map(n => I.arWord(n, ['a', 'b', 'c', 'd'])), ['a', 'b', 'c', 'c', 'd', 'd', 'c', 'd']);
  // Hundreds and thousands ending in 00, 01 or 02 take the singular genitive (100 يوم), as rowsAr does ("12,000 صف").
  const days = ['يوم واحد', 'يومان', 'أيام', 'يومًا'];
  assert.deepEqual([99, 100, 101, 102, 103, 111, 200, 1000, 1002].map(n => I.arWord(n, days)),
    ['يومًا', 'يوم', 'يوم', 'يوم', 'أيام', 'يومًا', 'يوم', 'يوم', 'يوم']);
  assert.equal(I.arWord(100, ['صف', 'صفان', 'صفوف', 'صفًّا']), 'صفّ', 'the shadda stays');
  assert.equal(I.arWord(300, ['رمز', 'رمزان', 'رموز', 'رمزًا مربوطًا']), 'رمز مربوط', 'each word of the phrase');
  assert.equal(I.arWord(100, ['مرة', 'مرتان', 'مرات', 'مرة']), 'مرة');
  assert.equal(TEXT.ar.smallTries(200), 'بناءً على 200 محاولة حتى الآن');
  assert.equal(TEXT.ar.clockPcs(100), '100 جهاز');
  assert.deepEqual(I.duration(15215.8, 'ar'), { value: '254', unit: 'ساعة', text: '254 ساعة' });
  assert.deepEqual(I.duration(270, 'ar'), { value: '4.5', unit: 'ساعة', text: '4.5 ساعة' });
  assert.deepEqual(I.duration(5, 'ar').unit, 'دقائق');
  assert.deepEqual(I.duration(8.16, 'en'), { value: '8.2', unit: 'minutes', text: '8.2 minutes' });
  assert.deepEqual([0, 0.004, 0.5, 0.996, 1, null].map(I.pct), ['0%', '<1%', '50%', '>99%', '100%', '—'], 'no rate: the dash the tiles show');
  assert.equal(I.int(1234567), '1,234,567');
  assert.equal(I.catalogName(undefined, 'en'), '');
  for (const gone of ['bandLabel', 'children', 'favouritesByBand', 'partialStudents', 'forPeriod', 'BANDS']) assert.equal(gone in I, false, gone);
});

test('game names from the site\'s catalog, in both languages', needsSite, () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(SITE, 'js/catalog.js'), 'utf8'), { window });
  const bySlug = new Map(window.GAMES.map(g => [g.slug, g]));
  assert.equal(I.catalogName(bySlug.get('bubble-bop'), 'en'), 'Bubble Bop');
  assert.equal(I.catalogName(bySlug.get('dino-3d'), 'en'), 'Dino 3D');
  assert.equal(I.catalogName(bySlug.get('connect-four'), 'en'), 'Connect 4');
  assert.equal(I.catalogName(bySlug.get('fire-and-ice'), 'en'), 'Fire & Ice');
  assert.equal(I.catalogName(bySlug.get('merge-2048'), 'en'), '2048');
  assert.equal(I.catalogName(bySlug.get('bubble-bop'), 'ar'), 'فقاعات بوب');
  for (const g of window.GAMES) assert.ok(I.catalogName(g, 'en') && I.catalogName(g, 'ar'), g.slug);
});

test('the dashboard words exist in both languages', () => {
  const shape = value => typeof value === 'function' ? 'function' : Array.isArray(value) ? 'array' + value.length
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, shape(value[k])])) : typeof value;
  const keys = obj => Object.keys(obj).sort();
  assert.deepEqual(keys(TEXT.ar), keys(TEXT.en));
  for (const key of keys(TEXT.en)) {
    assert.deepEqual(shape(TEXT.ar[key]), shape(TEXT.en[key]), key);
  }
  for (const [key, value] of Object.entries(TEXT.ar)) {
    if (typeof value === 'string' && !['otherLang'].includes(key)) assert.ok(ARABIC.test(value), 'Arabic text for ' + key);
  }
  for (const lang of ['en', 'ar']) assert.equal(TEXT[lang].errNotSetSteps.length, 5);
  // The small-sample chip and Arabic number agreement.
  assert.deepEqual([1, 2, 3, 11].map(k => TEXT.en.smallTries(k)),
    ['Based on 1 try so far', 'Based on 2 tries so far', 'Based on 3 tries so far', 'Based on 11 tries so far']);
  assert.deepEqual([1, 2, 3, 11].map(k => TEXT.ar.smallTries(k)),
    ['بناءً على محاولة واحدة حتى الآن', 'بناءً على محاولتين حتى الآن', 'بناءً على 3 محاولات حتى الآن', 'بناءً على 11 محاولة حتى الآن']);
  assert.equal(TEXT.ar.smallChipTries(2), 'بناءً على محاولتين');
  for (const gone of ['smallSample', 'smallChip', 'nStudents']) assert.equal(gone in TEXT.en || gone in TEXT.ar, false, gone + ': no word counts children');
  assert.equal(TEXT.en.verdictLong.few, 'Not enough tries yet (fewer than 10)');
  assert.equal(TEXT.ar.verdict.few, 'المحاولات قليلة حتى الآن');
  assert.equal(strip(TEXT.ar.earlySign), 'علامة مبكرة (10–19 محاولة)');
  // The school's clock line, in each state.
  assert.equal(TEXT.en.clockNote('UTC', 'UTC', 'none', '', 0), 'Waiting for a PC to report the school’s clock; world time (UTC) until then.');
  assert.equal(strip(TEXT.en.clockNote('Asia/Riyadh', 'UTC+3', 'pcs', '10:42', 12)),
    'Days and hours follow the school’s clock: Asia/Riyadh (UTC+3, now 10:42), from 12 PCs.');
  assert.equal(strip(TEXT.ar.clockNote('Asia/Riyadh', 'UTC+3', 'pc', '10:42', 12)).replace('\u200f', ''),
    'الأيام والساعات بحسب ساعة المدرسة: Asia/Riyadh (UTC+3، الآن 10:42) كما يذكرها 12 جهازًا في المدرسة.');
  assert.match(TEXT.en.clockNote('Asia/Riyadh', 'UTC+3', 'dashboard', '10:42', 0), /from this browser/);
  assert.match(TEXT.en.clockNote('Asia/Riyadh', 'UTC+3', 'owner', '10:42', 0), /as you chose/);
});

test('no word of the dashboard says a number is hidden for privacy', () => {
  // Every string and every function's answer, in both languages, and the page's own scripts.
  const words = [];
  const walk = v => {
    if (typeof v === 'string') words.push(v);
    else if (typeof v === 'function') for (const args of [[1], [2], [3, 'x'], [11, 'x', 'pc', '10:00', 3]]) { try { walk(v(...args)); } catch { /* needs other arguments */ } }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(TEXT);
  for (const s of I.insights(sample(), opts('en')).concat(I.insights(sample(), opts('ar')))) words.push(s.text);
  for (const file of fs.readdirSync(dashboard).filter(f => /\.(js|html)$/.test(f))) words.push(fs.readFileSync(path.join(dashboard, file), 'utf8'));
  for (const text of words) {
    assert.ok(!/hidden for privacy/i.test(text), text.slice(0, 120));
    assert.ok(!text.includes('حفاظًا على الخصوصية'), text.slice(0, 120));
  }
  for (const key of ['hiddenShort', 'hiddenTile', 'hiddenDays', 'hiddenPrivacy', 'moreHidden', 'hiddenHint', 'utcNote']) {
    assert.equal(key in TEXT.en || key in TEXT.ar, false, key);
  }
  assert.equal('hidden' in TEXT.en.verdict || 'hidden' in TEXT.en.verdictLong || 'hidden' in TEXT.ar.verdictLong, false);
});

test('empty and missing data never throw', () => {
  for (const lang of ['en', 'ar']) {
    const none = I.insights(sample({ totals: { sessions: 0, engagedMinutes: 0, avgEngagedMinutesPerSession: null, gameOpens: 0 },
      games: [], levels: [], daily: [] }), opts(lang));
    assert.equal(none.length, 1);
    assert.equal(none[0].kind, 'empty');
    assert.match(none[0].text, lang === 'ar' ? /لم يُسجَّل/ : /No play has been recorded/);
  }
  assert.deepEqual(I.insights(null, opts('en')), []);
  assert.deepEqual(I.insights({}, opts('en')), []);
  const bare = { totals: { sessions: 5, gameOpens: 0 } };
  assert.deepEqual(I.insights(bare, opts('en')).map(s => s.kind), ['quiet']);
  for (const fn of [I.favourites, I.stuckLevels, I.difficultyGrid, I.returning, I.pcHealth]) {
    assert.doesNotThrow(() => fn(bare));
    assert.doesNotThrow(() => fn(null));
  }
  assert.deepEqual(I.pcHealth(null).overall, { smooth: null, loadMs: null, slowInput: null, fails: null, failRate: null });
});

test('automated 7d-vs-21d regression detector, PC-repeat returning share, and quality scorecard', () => {
  // 1. Regression detector: avg time drop >= 35%, bounce<25s jump >= +20pp, both, and below min opens (<10).
  const regSample = sample({
    levels: [],
    games: [
      game('alpha', {
        opens: 80, sessions: 60, c: codes(60, 30, 10),
        organic: { opens: 70, engagedMinutes: 50, avgSec: 42.9, bounce25Rate: 0.55, stay2mRate: 0.15 },
        trend: { recent: { opens: 25, avgSec: 60, bounce25Rate: 0.55 }, prior: { opens: 45, avgSec: 150, bounce25Rate: 0.25 } }
      }), // avgDrop = 60% AND bounceJump = +30pp
      game('bravo', {
        opens: 60, sessions: 40, c: codes(60, 30, 10),
        trend: { recent: { opens: 15, avgSec: 90, bounce25Rate: 0.20 }, prior: { opens: 30, avgSec: 150, bounce25Rate: 0.15 } }
      }), // avgDrop = 40% only
      game('charlie', {
        opens: 50, sessions: 35, c: codes(60, 30, 10),
        trend: { recent: { opens: 12, avgSec: 100, bounce25Rate: 0.45 }, prior: { opens: 25, avgSec: 120, bounce25Rate: 0.20 } }
      }), // bounceJump = +25pp only
      game('delta', {
        opens: 20, sessions: 15, c: codes(60, 30, 10),
        trend: { recent: { opens: 9, avgSec: 10, bounce25Rate: 0.90 }, prior: { opens: 20, avgSec: 200, bounce25Rate: 0.10 } }
      }) // recent opens < 10: ignored
    ]
  });
  const regs = I.regressions(regSample).rows;
  assert.deepEqual(regs.map(r => [r.slug, r.dropped, r.jumped]), [
    ['alpha', true, true], ['bravo', true, false], ['charlie', false, true]
  ]);
  // Deterministic ordering even when input order is reversed.
  assert.deepEqual(I.regressions({ games: regSample.games.slice().reverse() }).rows, regs);
  // Regression leads insights in both languages, respects 5-sentence cap, Arabic hygiene (Western digits, isolates, no Latin words).
  for (const lang of ['en', 'ar']) {
    const ins = I.insights(regSample, opts(lang));
    assert.ok(ins.length <= 5);
    assert.equal(ins[0].kind, 'regression');
    assert.equal(ins[0].key, 'alpha');
    if (lang === 'en') {
      assert.match(ins[0].text, /Alpha Run dropped sharply in the last 7 days: average play fell 60% \(60 s against 150 s\) and quick exits under 25 s rose to 55% \(from 25%\)\./);
    } else {
      assert.ok(ARABIC.test(ins[0].text));
      assert.ok(!ARABIC_INDIC_DIGITS.test(ins[0].text), 'Western digits: ' + ins[0].text);
      assert.ok(!LATIN_WORD.test(strip(ins[0].text)), 'No Latin words: ' + ins[0].text);
      assert.match(ins[0].text, /«\u2068جري ألفا\u2069»/);
    }
  }
  // Single-cause regression sentences (drop-only and bounce-only) in both languages.
  const dropOnly = sample({ levels: [], games: [regSample.games[1]] });
  const bounceOnly = sample({ levels: [], games: [regSample.games[2]] });
  assert.match(I.insights(dropOnly, opts('en'))[0].text, /average play fell 40%/);
  assert.ok(!LATIN_WORD.test(strip(I.insights(dropOnly, opts('ar'))[0].text)));
  assert.match(I.insights(bounceOnly, opts('en'))[0].text, /saw many more quick exits in the last 7 days: visits under 25 s rose to 45% \(from 20%\)/);
  assert.ok(!LATIN_WORD.test(strip(I.insights(bounceOnly, opts('ar'))[0].text)));

  // 2. Returning share combines playsBefore > 0 with server pcRepeatOpens (and caps at playsBefore[0]).
  const retKpis = {
    games: [
      game('alpha', { opens: 50, playsBefore: [50, 0, 0, 0, 0], pcRepeatOpens: 35 }), // historical all-zero plays_b: 35/50 = 70%
      game('bravo', { opens: 50, playsBefore: [20, 10, 10, 5, 5], pcRepeatOpens: 10 }), // mixed: 30 + 10 = 40/50 = 80%
      game('charlie', { opens: 20, playsBefore: [10, 10, 0, 0, 0], pcRepeatOpens: 99 }) // capped at first=10 => 20/20 = 100%
    ]
  };
  const ret = I.returning(retKpis, 1);
  assert.deepEqual(ret.rows.map(r => [r.slug, r.back, Math.round(r.share * 100)]), [
    ['charlie', 20, 100], ['bravo', 40, 80], ['alpha', 35, 70]
  ]);
  assert.equal(Math.round(ret.overall * 100), Math.round(95 / 120 * 100));

  // 3. Scorecard aggregates organic metrics + health flags + regression flags.
  const sc = I.scorecard(regSample).rows;
  const alphaSc = sc.find(r => r.slug === 'alpha');
  assert.deepEqual(alphaSc.flags, ['regression', 'highBounce', 'shortPlay']);
  assert.equal(alphaSc.orgAvgSec, 42.9);
  assert.equal(alphaSc.bounce25, 0.55);
  assert.equal(alphaSc.stay2m, 0.15);
  for (const fn of [I.regressions, I.scorecard]) {
    assert.doesNotThrow(() => fn(null));
    assert.doesNotThrow(() => fn({}));
  }
});

// ---- the real server: the sample data, made again ------------------------------------------
// dashboard/make-demo.mjs runs the real store and Node server over simulate.mjs's school at a
// pinned clock, so it writes the same answers every time; they are both the real answers
// these tests read and what dashboard/demo/ must hold.
let made = {};
const PERIODS = [1, 7, 30, 90];
const serverKpis = {};
before(async () => {
  const { makeDemo } = await import('../dashboard/make-demo.mjs');
  made = await makeDemo();
  for (const period of PERIODS) serverKpis[period] = JSON.parse(made[`kpis-${period}.json`]);
});

test('on real server answers: at most five sentences, deterministic, every game described', () => {
  // The game names the page shows (names.js: [Arabic, English] per catalog game).
  const names = loadScripts('names.js').SG_GAME_NAMES;
  for (const [key, kpis] of Object.entries(serverKpis)) {
    assert.equal(kpis.minSessions, 0, key);
    assert.ok(!JSON.stringify(kpis).includes('"suppressed"'), key + ': nothing is suppressed');
    for (const lang of ['en', 'ar']) {
      const name = slug => (names[slug] || [])[lang === 'ar' ? 0 : 1] || slug;
      const list = I.insights(kpis, { lang, name, today: kpis.clock.today });
      assert.ok(list.length >= 1 && list.length <= 5, key + ' ' + lang + ': ' + list.length);
      assert.deepEqual(I.insights(kpis, { lang, name, today: kpis.clock.today }), list);
      assert.ok(list.every(x => !('students' in x)), key + ' ' + lang + ': no sentence counts children');
      if (lang === 'ar') assert.ok(!ARABIC_INDIC_DIGITS.test(list.map(x => x.text).join('\n')));
    }
    // Every game the server sends has a row in the difficulty check, however few played it.
    const grid = I.difficultyGrid(kpis);
    assert.deepEqual(grid.rows.map(r => r.slug).sort(), kpis.games.map(g => g.slug).sort());
    for (const r of grid.rows) {
      const g = kpis.games.find(x => x.slug === r.slug);
      assert.equal(r.tries, g.rounds.starts);
      assert.equal(!!r.small, I.small(g.rounds.starts), r.slug + ': the small-sample flag');
      if (r.verdict.code === 'hard' || r.verdict.code === 'easy' || r.verdict.code === 'right') {
        assert.ok(g.rounds.starts >= (r.verdict.early ? I.T.MIN_EARLY_TRIES : I.T.MIN_TRIES), r.slug);
        assert.equal(!!r.verdict.early, g.rounds.starts < I.T.MIN_TRIES, r.slug);
      }
    }
    for (const l of I.stuckLevels(kpis).rows) assert.ok(l.starts >= I.T.STUCK_MIN_TRIES);
  }
});

// The answers of the server's admin API (README.md) as the dashboard reads them: the keys
// each object has. dashboard/demo/ is the server's own answers, so this also says when the
// server's shapes move away from what the tabs expect.
const CLOCK = ['tz', 'source', 'offsetMin', 'today'];
const RANGE = ['from', 'to', 'days'];
const SHAPES = {
  live: ['v', 'clock', 'windowSec', 'minSessions', 'total', 'pcs', 'games'],
  settings: ['v', 'clock', 'keep', 'storage', 'usage', 'rebuild', 'accepts', 'pcs', 'clearing'],
  settingsClock: [...CLOCK, 'now', 'weekStart', 'weekSource', 'detected', 'factsSince', 'legacyUntil', 'v3Since'],
  game: ['v', 'clock', 'slug', 'range', 'loadBuckets', 'p95LoadMs', 'p95LoadOpen', 'errorSubs', 'daily', 'perfDaily', 'stats', 'flowsIn', 'flowsOut'],
  gameDevices: ['v', 'clock', 'slug', 'range', 'devicesRange', 'devices'],
  build: ['v', 'build', 'compare', 'range', 'release', 'compareRelease', 'summary', 'compareSummary', 'games', 'clock'],
  stats: ['v', 'clock', 'range', 'metrics', 'slug', 'columns', 'rows'],
  pcs: ['v', 'clock', 'range', 'pcs'],
  pcRow: ['p', 'label', 'firstDay', 'lastDay', 'days', 'sessions', 'minutes', 'smoothShare', 'stallShare', 'avgLoadMs',
    'loadBuckets', 'p95LoadMs', 'p95LoadOpen', 'slowInputShare', 'errors', 'cores', 'mem', 'screen', 'frames', 'loads', 'inputs', 'z', 'build', 'flags']
};
// What the research server adds to the milestone-2 KPI answer, all of which the tabs read.
const KPI_ADDITIONS = ['range.legacyUntil', 'range.factsSince', 'portalVitals.samples', 'portalVitals.inpSamples', 'portalVitals.clsSamples', 'portalVitals.fcpSamples', 'portalVitals.avgLcpMs', 'portalVitals.lightModeShare',
  'trendWindow.recentDays', 'trendWindow.priorDays', 'trendWindow.fleet.recent.allOpens', 'trendWindow.fleet.prior.allOpens',
  'loadBuckets[]', 'p95LoadMs', 'p95LoadOpen', 'perfDaily[].day', 'perfDaily[].build', 'perfDaily[].errors.t', 'perfDaily[].errorSubs.webgl', 'perfDaily[].cwv.avgLcpMs', 'perfDaily[].loadBuckets[]', 'perfDaily[].p95LoadMs', 'perfDaily[].p95LoadOpen',
  'builds[].build', 'builds[].wire', 'builds[].release', 'builds[].firstDay', 'builds[].lastDay', 'builds[].sessions', 'builds[].opens', 'builds[].smoothShare', 'builds[].avgLoadMs', 'builds[].p95LoadMs', 'builds[].p95LoadOpen', 'builds[].fcpSamples', 'builds[].avgFcpMs', 'builds[].errorSubs.webgl',
  'games[].loadBuckets[]', 'games[].p95LoadMs', 'games[].p95LoadOpen', 'games[].errorSubs.webgl', 'games[].errorSubs.script', 'games[].errorSubs.boot',
  'devices.cores[].loadBuckets[]', 'devices.cores[].p95LoadMs', 'devices.cores[].p95LoadOpen',
  'games[].hearts.on', 'games[].hearts.off',
  'games[].tutorials.start', 'games[].tutorials.done', 'games[].wallMinutes', 'games[].actionsPerMinute', 'games[].avgScore', 'games[].unended',
  'games[].duoRounds', 'games[].replay.pcRepeatOpens', 'games[].organic.opens', 'games[].organic.engagedMinutes', 'games[].organic.avgSec',
  'games[].organic.bounce25Rate', 'games[].organic.stay2mRate', 'sources[].avgSec', 'sources[].bounce25Rate', 'levels[].avgScore', 'levels[].unended',
  ...['v2Share', 'clockEstimatedShare', 'unclosedVisits', 'idleHandovers', 'pcsNew', 'oldVersionSessionShare'].map(k => 'quality.' + k)];
// Schema 4's player, student and age-group parts, gone from the KPI answer (README.md).
const KPI_GONE = ['totals.levelUps', 'totals.players', 'totals.students', 'daily[].students', 'daily[].guestMinutes', 'games[].students',
  'levels[].students', 'bands', 'range.band', ...['linkedShare', 'unknownBandShare', 'profilesFullPcs', 'forgetfulPcs'].map(k => 'quality.' + k)];
const keysOf = (value, keys, where) => assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), where);
// Every key path of a value, arrays collapsed to [] ("games[].rounds.codes.w").
function paths(value, prefix = '', out = new Set()) {
  if (Array.isArray(value)) { out.add(prefix + '[]'); for (const v of value) paths(v, prefix + '[]', out); }
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const p = prefix ? prefix + '.' + k : k;
      out.add(p);
      paths(v, p, out);
    }
  }
  return out;
}
const dir = path.join(dashboard, 'demo');
// The answers as values (so a SQLite build that writes a number differently still
// compares equal), without the meters of the run that made the sample: the rows SQLite
// read and wrote and the file's size depend on the SQLite build.
const settled = (file, text) => {
  const x = JSON.parse(text);
  if (file !== 'settings.json') return x;
  for (const k of ['reads', 'writes']) x.usage[k] = typeof x.usage[k];
  x.storage.bytes = typeof x.storage.bytes;
  return x;
};

test('demo/ is the server\'s own answers (rebuild: node dashboard/make-demo.mjs)', () => {
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, Object.keys(made).sort(), 'the files make-demo.mjs writes, and no other');
  assert.equal(fs.existsSync(path.join(dashboard, 'demo.json')), false, 'demo/ replaces demo.json');
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
    const same = f.endsWith('.json') ? isDeepStrictEqual(settled(f, text), settled(f, made[f])) : text === made[f];
    assert.ok(same, 'demo/' + f + ' is not what the server answers now: run node dashboard/make-demo.mjs');
  }
  const size = files.reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0);
  // The sample ships with the dashboard: it stays well under the old 3 MB ceiling.
  assert.ok(size <= 3.1e6, 'the sample data stays small: ' + size + ' bytes');
});

test('demo/ has an answer for every period and page the sample shows, in the shapes the tabs read', async () => {
  const { GAME_SLUGS } = await import('../games.mjs');
  const { METRICS } = await import('../rollups.mjs');
  const { METRICS: ASKED } = await import('../dashboard/make-demo.mjs');
  const files = Object.keys(made).sort();
  const expected = ['live.json', 'settings.json', 'pcs-30.json'];
  for (const p of PERIODS) expected.push(`kpis-${p}.json`, `stats-${p}.json`);
  for (const f of expected) assert.ok(files.includes(f), 'demo/' + f);
  const gameDevices = files.filter(f => /^game-device-/.test(f));
  const games = files.filter(f => /^game-/.test(f) && !/^game-device-/.test(f));
  const builds = files.filter(f => /^build-/.test(f)), exports = files.filter(f => /^export-/.test(f));
  // Three adaptive games and the three most opened others (with matching per-device breakdowns).
  assert.equal(games.length, 6);
  assert.equal(gameDevices.length, 6);
  const D = loadScripts('dictionary.js').SGDictionary;
  assert.deepEqual(exports, D.SERVER_FILES.map(f => `export-${f}.csv`).sort());
  assert.deepEqual(files.sort(), [...expected, ...games, ...gameDevices, ...builds, ...exports].sort(), 'no student, cohort or per-age-group answer is left');
  const read = f => JSON.parse(made[f]);
  const slugs = new Set(GAME_SLUGS);
  const today = read('settings.json').clock.today;
  for (const f of files.filter(f => f.endsWith('.json'))) {
    const answer = read(f);
    assert.equal(answer.v, 1, f);
    keysOf(answer.clock, CLOCK.concat(f === 'settings.json' ? SHAPES.settingsClock.slice(4) : []), f + ' clock');
    assert.equal(answer.clock.today, today, f + ': one school day for the whole sample');
    assert.equal(answer.clock.tz, 'Asia/Riyadh', f);
    if (answer.range) assert.ok(RANGE.every(k => k in answer.range), f + ' range');
  }
  for (const f of builds) {
    const b = read(f);
    keysOf(b, SHAPES.build, f);
    assert.equal(f, 'build-' + b.build.slice(0, 7) + '.json');
    assert.ok(Array.isArray(b.games), f + ' games');
    assert.ok(b.games.every(g => slugs.has(g.slug)), f + ': only known slugs');
    const diff = I.buildGameDiffs(b);
    assert.equal(diff.build, b.build, f + ' buildGameDiffs');
    assert.equal(diff.rows.length, b.games.length, f + ' rows');
  }
  for (const f of files.filter(f => f.startsWith('kpis-'))) {
    const k = read(f), [, period] = /^kpis-(\d+)\.json$/.exec(f), own = paths(k);
    assert.equal(k.range.days, Number(period), f);
    assert.equal(k.range.to, today, f);
    for (const p of ['v', 'range', 'totals', 'daily[].day', 'games[].rounds.codes.w', 'levels[].codes.q',
      'devices.cores[].frames.smoothShare', 'modes[].mode', ...KPI_ADDITIONS]) assert.ok(own.has(p), f + ': ' + p);
    for (const p of KPI_GONE) assert.ok(!own.has(p), f + ': ' + p + ' is gone');
    assert.ok(k.games.every(g => slugs.has(g.slug)), f + ': only the games games.mjs knows');
    assert.ok(k.games.every(g => g.trend && g.trend.recent && g.trend.prior), f + ': every period keeps 7d-vs-21d trend');
  }
  const live = read('live.json');
  keysOf(live, SHAPES.live, 'live');
  assert.equal(live.minSessions, 0);
  assert.ok(live.total.sessions > 0, 'children are playing at the sample\'s "now"');
  assert.ok(live.games.reduce((a, g) => a + g.sessions, 0) <= live.total.sessions, 'live: a session has at most one game open');
  const settings = read('settings.json');
  keysOf(settings, SHAPES.settings, 'settings');
  assert.deepEqual(settings.accepts, [2, 3]);
  for (const p of PERIODS) {
    const st = read(`stats-${p}.json`);
    keysOf(st, SHAPES.stats, 'stats-' + p);
    assert.deepEqual([...st.metrics].sort(), [...ASKED].sort(), 'stats-' + p + ': the metrics the tabs ask for');
    for (const c of ['metric', 'slug', 'k1', 'k2', 'n']) assert.ok(st.columns.includes(c), 'stats column ' + c);
    for (const c of ['a', 'students']) assert.ok(!st.columns.includes(c), 'stats-' + p + ': no ' + c + ' column');
    const mi = st.columns.indexOf('metric');
    for (const r of st.rows) {
      assert.equal(r.length, st.columns.length);
      assert.ok(METRICS.includes(r[mi]), r[mi]);
    }
  }
  for (const f of games) {
    const g = read(f);
    keysOf(g, SHAPES.game, f);
    assert.equal(f, 'game-' + g.slug + '.json');
    assert.ok(slugs.has(g.slug));
    g.daily.forEach(d => keysOf(d, ['day', 'minutes', 'opens'], f + ' daily'));
    g.perfDaily.forEach(d => keysOf(d, ['day', 'opens', 'smoothShare', 'stallShare', 'frames', 'avgLoadMs', 'loads', 'loadBuckets', 'p95LoadMs', 'p95LoadOpen', 'errors', 'errorSubs'], f + ' perfDaily'));
    assert.deepEqual(g.stats.columns.slice(0, 3), ['metric', 'k1', 'k2'], 'a game\'s own stats rows have no slug column');
    g.flowsIn.forEach(x => keysOf(x, ['from', 'n'], f + ' flowsIn'));
    g.flowsOut.forEach(x => keysOf(x, ['to', 'n'], f + ' flowsOut'));
  }
  for (const f of gameDevices) {
    const gd = read(f);
    keysOf(gd, SHAPES.gameDevices, f);
    assert.equal(f, 'game-device-' + gd.slug + '.json');
    assert.ok(slugs.has(gd.slug));
    keysOf(gd.devices, ['cores', 'memory', 'screen', 'lightMode'], f + ' devices');
  }
  for (const slug of ['bubble-bop', 'dino-3d', 'road-hopper']) assert.ok(games.includes('game-' + slug + '.json'), 'the adaptive games have a page: ' + slug);
  const pcs = read('pcs-30.json');
  keysOf(pcs, SHAPES.pcs, 'pcs');
  for (const p of pcs.pcs) {
    keysOf(p, SHAPES.pcRow, 'pc ' + p.p);
    assert.match(p.p, /^[0-9a-f]{12}$/);
    assert.equal(p.label, p.p.slice(0, 4).toUpperCase());
    assert.ok(p.flags.every(x => ['choppy', 'old'].includes(x)));
  }
});

test('the sample research files: every line has the dictionary\'s columns, each value of its type', () => {
  const D = loadScripts('dictionary.js').SGDictionary;
  const TYPE = {
    code: /^[0-9a-f]{12}$/, text: /^[^,"\n]*$/, category: /^[a-z0-9_-]*$/, integer: /^-?\d+$/, decimal: /^-?\d+(?:\.\d+)?$/, flag: /^[01]$/,
    date: /^\d{4}-\d\d-\d\d$/, time: /^\d\d:\d\d:\d\d$/, datetime: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/
  };
  for (const file of D.SERVER_FILES) {
    const text = made[`export-${file}.csv`], columns = D.file(file).columns;
    assert.ok(text.length > 0 && text.endsWith('\n'), file + ': this morning\'s play');
    for (const line of text.slice(0, -1).split('\n')) {
      const cells = line.split(',');
      assert.equal(cells.length, columns.length, file + ': ' + line);
      cells.forEach((v, i) => {
        if (v === '') return;
        const [name, type, , values] = columns[i];
        assert.match(v, TYPE[type], file + '.' + name + ' = ' + v);
        if (type === 'category') assert.ok(values.split(';')[0].split(/,\s*/).includes(v), file + '.' + name + ': ' + v + ' is one of ' + values);
      });
    }
    assert.ok(columns.every(([name, type]) => type !== 'code' || name !== 'student') && !columns.some(([name]) => /^band/.test(name)),
      file + ': no student code and no age group');
  }
});

test('perfRegressions, fleetHealth (3D vs 2D + deploy markers + tiered severity), memory=0 label, and Arabic RTL bidi isolation', () => {
  const { SGDashText: TEXT, SG_GAME_INFO: INFO } = loadScripts('insights.js', 'i18n.js', 'names.js');
  // 1. deviceMemory = 0 displays "Unknown" / "غير معروف", never "<1 GB".
  assert.equal(I.deviceLabel('memory', 0, 'en'), 'Unknown');
  assert.equal(I.deviceLabel('memory', 0, 'ar'), 'غير معروف');
  // 2. Arabic RTL bidi hygiene: no mirrored < / >= glyphs in Arabic labels, and <1% / % isolated.
  const LRI = '\u2066', PDI = '\u2069';
  assert.ok(!/[<>≤≥]/.test(TEXT.ar.byBounce25) && TEXT.ar.byBounce25.includes('25'), 'byBounce25 avoids mirrored < in RTL');
  assert.ok(!/[<>≤≥]/.test(TEXT.ar.byStay2m) && TEXT.ar.byStay2m.includes('2'), 'byStay2m avoids mirrored >= in RTL');
  assert.ok(TEXT.ar.sourceSub(40, '<1%').includes(LRI + '<1%' + PDI) && !TEXT.ar.sourceSub(40, '4%').includes('<'), 'sourceSub isolates <1% and avoids mirrored <25');
  assert.ok(TEXT.ar.freePlan('<1%', '2%').includes(LRI + '<1%' + PDI), 'freePlan isolates percentages');
  assert.ok(TEXT.ar.exportCost(500, '2%').includes(LRI + '2%' + PDI), 'exportCost isolates percentages');

  // 3. 7d-vs-21d performance regressions, 3D vs 2D split, deploy markers, and tiered severity.
  const kpis = {
    totals: { sessions: 200, gameOpens: 200, errors: 12 },
    perfDaily: [
      { day: '2026-10-01', opens: 50, smoothShare: 0.94, stallShare: 0.001, frames: 2000, avgLoadMs: 600, loads: 50, slowInputShare: 0.02, errors: { t: 0, x: 0, l: 0 }, build: 'aaaa111' },
      { day: '2026-10-02', opens: 50, smoothShare: 0.93, stallShare: 0.001, frames: 2000, avgLoadMs: 620, loads: 50, slowInputShare: 0.02, errors: { t: 0, x: 0, l: 0 }, build: 'aaaa111' },
      { day: '2026-10-03', opens: 50, smoothShare: 0.78, stallShare: 0.02, frames: 2000, avgLoadMs: 1650, loads: 50, slowInputShare: 0.12, errors: { t: 2, x: 4, l: 1 }, build: 'bbbb222' }
    ],
    games: [
      {
        slug: 'dino-3d', sessions: 100, opens: 100, closes: 100, engagedMinutes: 100,
        frames: { counts: [760, 140, 80, 20], smoothShare: 0.76, stallShare: 0.02 },
        loads: 80, avgLoadMs: 1700, il: [40, 30, 10, 5, 10, 5], errors: { t: 2, x: 4, l: 1 },
        trend: {
          recent: { opens: 25, avgSec: 80, bounce25Rate: 0.1, allOpens: 30, frames: 1000, smoothShare: 0.76, loads: 25, avgLoadMs: 1700, errors: 5, failRate: 0.1667 },
          prior: { opens: 60, avgSec: 85, bounce25Rate: 0.1, allOpens: 70, frames: 2500, smoothShare: 0.93, loads: 55, avgLoadMs: 800, errors: 1, failRate: 0.0143 }
        }
      },
      {
        slug: 'bubble-bop', sessions: 100, opens: 100, closes: 100, engagedMinutes: 100,
        frames: { counts: [850, 120, 28, 2], smoothShare: 0.85, stallShare: 0.002 },
        loads: 80, avgLoadMs: 650, il: [70, 20, 5, 2, 2, 1], errors: { t: 1, x: 0, l: 0 },
        trend: {
          recent: { opens: 25, avgSec: 90, bounce25Rate: 0.1, allOpens: 30, frames: 1000, smoothShare: 0.85, loads: 25, avgLoadMs: 650, errors: 0, failRate: 0 },
          prior: { opens: 60, avgSec: 92, bounce25Rate: 0.1, allOpens: 70, frames: 2500, smoothShare: 0.86, loads: 55, avgLoadMs: 640, errors: 1, failRate: 0.0143 }
        }
      }
    ],
    levels: [], devices: { cores: [], memory: [], screen: [] }
  };
  const pr = I.perfRegressions(kpis);
  assert.equal(pr.rows.length, 1);
  assert.equal(pr.rows[0].slug, 'dino-3d');
  assert.equal(pr.rows[0].smoothDropped, true);
  assert.equal(pr.rows[0].loadJumped, true);
  assert.equal(pr.rows[0].errorsSpiked, true);

  const ph = I.pcHealth(kpis);
  const dino = ph.rows.find(r => r.slug === 'dino-3d');
  const bubble = ph.rows.find(r => r.slug === 'bubble-bop');
  assert.equal(dino.flagLevels.choppy, 'crit', '76% smooth / 2% stalls is critical');
  assert.equal(dino.flagLevels.slowLoad, 'crit', '1700ms load is critical');
  assert.equal(dino.flagLevels.fails, 'crit', '7% fail + 4 script errs is critical');
  assert.equal(dino.flagLevels.perfReg, 'crit');
  assert.equal(dino.p95Band, 2, 'p95 falls in 35-250ms choppy band');
  assert.equal(bubble.flagLevels.choppy, 'warn', '85% smooth is soft amber warning, not critical');
  assert.equal(bubble.flagLevels.slowLoad, 'warn', '650ms load is soft amber warning');
  assert.equal(bubble.p95Band, 1, 'p95 falls in 21-34ms ok band');

  const fh = I.fleetHealth(kpis, INFO);
  assert.equal(fh.engines.webgl.games, 1, 'dino-3d classified as 3D WebGL');
  assert.equal(fh.engines.canvas2d.games, 1, 'bubble-bop classified as 2D');
  assert.equal(fh.deploys.length, 1);
  assert.deepEqual({ index: fh.deploys[0].index, day: fh.deploys[0].day, build: fh.deploys[0].build }, { index: 2, day: '2026-10-03', build: 'bbbb222' });
  assert.ok(fh.deltas.smoothDelta < -0.05 && fh.deltas.loadDeltaMs > 400);

  // Perf regression sentence appears in both EN and AR insights.
  const enIns = I.insights(kpis, { lang: 'en' }).find(x => x.key === 'perf dino-3d');
  const arIns = I.insights(kpis, { lang: 'ar' }).find(x => x.key === 'perf dino-3d');
  assert.ok(enIns && enIns.text.includes('dino-3d') && enIns.text.includes('76%'));
  assert.ok(arIns && arIns.text.includes('تراجع أداء') && arIns.text.includes('76%'));
});

test('Schema-7 insights: p95LoadMs, portalVitals ratings + empty state, errorSubs, and Arabic RTL hygiene for CWV & load bands', () => {
  const { SGDashText: TEXT, SG_GAME_INFO: INFO } = loadScripts('insights.js', 'i18n.js', 'names.js');
  // 1. p95LoadMs interpolation across load buckets [<250, 250-499, 500-999, 1000-2499, >=2500].
  // Never fabricates a value > 2500 inside open-ended ld4: reports lower bound 2500 with p95LoadOpen = true.
  assert.equal(I.p95LoadMs(null), null);
  assert.equal(I.p95LoadMs([0, 0, 0, 0, 0]), null);
  assert.equal(I.p95LoadMs([100, 0, 0, 0, 0]), 238);
  assert.equal(I.p95LoadMs([50, 45, 5, 0, 0]), 500);
  assert.equal(I.p95LoadMs([10, 20, 50, 15, 5]), 2500);
  assert.equal(I.p95LoadOpen([10, 20, 50, 15, 5]), false);
  assert.equal(I.p95LoadMs([10, 20, 50, 14, 6]), 2500);
  assert.equal(I.p95LoadOpen([10, 20, 50, 14, 6]), true);
  assert.equal(I.p95LoadMs([0, 0, 0, 0, 10]), 2500);
  assert.equal(I.p95LoadOpen([0, 0, 0, 0, 10]), true);

  // 2. portalVitals: empty/collecting state vs populated ratings (good / warn / poor).
  const empty = I.portalVitals({ portalVitals: { samples: 0, avgLcpMs: null, avgInpMs: null, avgCls: null, avgFcpMs: null, lightModeShare: null, lightSessions: 0 } });
  assert.equal(empty.samples, 0);
  assert.equal(empty.lcpRating, null);
  assert.equal(empty.inpRating, null);
  assert.equal(empty.clsRating, null);
  assert.equal(empty.fcpRating, null);

  const mixed = I.portalVitals({
    portalVitals: {
      samples: 120,
      avgLcpMs: 2100, lcpGoodShare: 0.82, lcpPoorShare: 0.02,
      avgInpMs: 280, inpGoodShare: 0.65, inpPoorShare: 0.08,
      avgCls: 0.31, clsGoodShare: 0.40, clsPoorShare: 0.35,
      avgFcpMs: 1200, lightModeShare: 0.25, lightSessions: 30
    }
  });
  assert.equal(mixed.samples, 120);
  assert.equal(mixed.lcpRating, 'good');
  assert.equal(mixed.inpRating, 'warn');
  assert.equal(mixed.clsRating, 'poor');
  assert.equal(mixed.fcpRating, 'good');
  assert.equal(mixed.lightModeShare, 0.25);
  assert.equal(mixed.lightSessions, 30);

  // 3. fleetHealth aggregates loadBuckets, p95LoadMs, errorSubs, and attaches vitals.
  const fh = I.fleetHealth({
    totals: { sessions: 100, gameOpens: 100, errors: 5 },
    portalVitals: { samples: 80, avgLcpMs: 1850, lcpGoodShare: 0.85, lcpPoorShare: 0.01, avgInpMs: 110, inpGoodShare: 0.9, inpPoorShare: 0, avgCls: 0.04, clsGoodShare: 0.95, clsPoorShare: 0, avgFcpMs: 720, lightModeShare: 0.2, lightSessions: 16 },
    loadBuckets: [10, 20, 40, 25, 5],
    p95LoadMs: 2500,
    perfDaily: [],
    games: [
      { slug: 'dino-3d', sessions: 50, opens: 50, closes: 50, engagedMinutes: 60, frames: { counts: [900, 80, 15, 5], smoothShare: 0.9, stallShare: 0.005 }, loads: 50, avgLoadMs: 900, loadBuckets: [5, 10, 20, 10, 5], p95LoadMs: 2500, il: [40, 10, 0, 0, 0, 0], errors: { t: 1, x: 2, l: 0 }, errorSubs: { webgl: 2, script: 1, boot: 0 } },
      { slug: 'bubble-bop', sessions: 50, opens: 50, closes: 50, engagedMinutes: 60, frames: { counts: [950, 40, 8, 2], smoothShare: 0.95, stallShare: 0.002 }, loads: 50, avgLoadMs: 420, loadBuckets: [5, 10, 20, 15, 0], p95LoadMs: 2250, il: [45, 5, 0, 0, 0, 0], errors: { t: 0, x: 1, l: 1 }, errorSubs: { webgl: 0, script: 1, boot: 1 } }
    ],
    levels: [], devices: { cores: [], memory: [], screen: [] }
  }, INFO);
  assert.deepEqual(fh.overall.loadBuckets, [10, 20, 40, 25, 5]);
  assert.equal(fh.overall.p95LoadMs, 2500);
  assert.deepEqual(fh.overall.errorSubs, { webgl: 2, script: 2, boot: 1 });
  assert.deepEqual(fh.engines.webgl.errorSubs, { webgl: 2, script: 1, boot: 0 });
  assert.deepEqual(fh.engines.canvas2d.errorSubs, { webgl: 0, script: 1, boot: 1 });
  assert.equal(fh.vitals.samples, 80);
  assert.equal(fh.vitals.lcpRating, 'good');

  // 4. Arabic RTL bidi hygiene for new load-band labels and CWV hints (no mirrored < / >= glyphs in AR).
  for (const label of TEXT.ar.loadBands) assert.ok(!/[<>≤≥]/.test(label), 'AR loadBands avoids mirrored </>: ' + label);
  for (const hint of Object.values(TEXT.ar.cwvHints)) assert.ok(!/[<>≤≥]/.test(hint), 'AR cwvHints avoids mirrored </>: ' + hint);
});

test('p75 share CWV ratings, stuckLevels false-positive filtering, expanded levelLabel, and per-deploy builds', () => {
  const { SGDashText: TEXT, SG_GAME_INFO: INFO } = loadScripts('insights.js', 'i18n.js', 'names.js');
  const LRI = '\u2066', PDI = '\u2069';

  // 1. portalVitals rates by Google p75 share rule even with outlier avgInpMs; falls back to avg when shares are absent.
  const outlier = I.portalVitals({
    portalVitals: {
      samples: 240,
      avgLcpMs: 3100, lcpGoodShare: 0.78, lcpPoorShare: 0.05,
      avgInpMs: 726, inpGoodShare: 0.909, inpPoorShare: 0.042,
      avgCls: 0.05, clsGoodShare: 0.60, clsPoorShare: 0.25,
      avgFcpMs: 1900, lightModeShare: 0.15, lightSessions: 36
    }
  });
  assert.equal(outlier.lcpRating, 'good', '78% good LCP rates good despite high mean');
  assert.equal(outlier.inpRating, 'good', '90.9% good INP rates good despite 726ms outlier mean');
  assert.equal(outlier.clsRating, 'poor', '25% poor CLS rates poor even when mean is low');
  assert.equal(outlier.fcpRating, 'warn');

  const fallback = I.portalVitals({
    portalVitals: {
      samples: 50,
      avgLcpMs: 2200, lcpGoodShare: null, lcpPoorShare: null,
      avgInpMs: 620, inpGoodShare: null, inpPoorShare: null,
      avgCls: 0.15, clsGoodShare: null, clsPoorShare: null,
      avgFcpMs: 3500, lightModeShare: 0, lightSessions: 0
    }
  });
  assert.equal(fallback.lcpRating, 'good');
  assert.equal(fallback.inpRating, 'poor');
  assert.equal(fallback.clsRating, 'warn');
  assert.equal(fallback.fcpRating, 'poor');

  // 2. stuckLevels excludes 2-player shared-PC rounds and zero-win open-ended/sandbox/clicker modes,
  // while keeping genuinely stuck winnable levels.
  const stuckKpis = {
    games: [
      game('winnable-game', { c: codes(80, 20, 10) }),
      game('sandbox-game', { c: codes(0, 0, 10, 0, 90) })
    ],
    levels: [
      { slug: 'winnable-game', id: 'vs-easy:duo', sessions: 20, starts: 30, ends: 30, codes: codes(0, 0, 25, 0, 5) },
      { slug: 'winnable-game', id: 'arena:2p', sessions: 20, starts: 30, ends: 30, codes: codes(5, 5, 20) },
      { slug: 'winnable-game', id: 'local_match', sessions: 20, starts: 30, ends: 30, codes: codes(10, 0, 20) },
      { slug: 'winnable-game', id: 'pvp', sessions: 20, starts: 30, ends: 30, codes: codes(10, 0, 20) },
      { slug: 'winnable-game', id: 'duel-1', sessions: 20, starts: 30, ends: 30, codes: codes(10, 0, 20) },
      { slug: 'winnable-game', id: 'custom-draw', sessions: 20, starts: 30, ends: 30, codes: codes(0, 0, 20, 10, 0) },
      { slug: 'winnable-game', id: 'creative', sessions: 20, starts: 30, ends: 30, codes: codes(0, 0, 30) },
      { slug: 'winnable-game', id: 'place1', sessions: 20, starts: 30, ends: 30, codes: codes(0, 0, 30) },
      { slug: 'winnable-game', id: 'practice', sessions: 20, starts: 30, ends: 30, codes: codes(0, 0, 30) },
      { slug: 'sandbox-game', id: 'L1', sessions: 20, starts: 30, ends: 30, codes: codes(0, 0, 30) },
      // Genuinely stuck levels: kept!
      { slug: 'winnable-game', id: 'L5', sessions: 20, starts: 30, ends: 30, codes: codes(0, 0, 25) },
      { slug: 'winnable-game', id: 'w2L3', sessions: 20, starts: 40, ends: 40, codes: codes(10, 10, 20) }
    ]
  };
  assert.deepEqual(I.stuckLevels(stuckKpis).rows.map(l => l.slug + ' ' + l.id), ['winnable-game L5', 'winnable-game w2L3']);

  // 3. Expanded levelLabel patterns in both EN and AR (preserving existing 'cpu-hard' fallback).
  const labels = [
    ['w1-2', 'world 1, level 2', 'العالم 1، المرحلة 2'],
    ['w2L5', 'world 2, level 5', 'العالم 2، المرحلة 5'],
    ['w3P', 'world 3 playground', 'ملعب العالم 3'],
    ['vs-easy', 'easy match', 'مباراة سهلة'],
    ['vs-medium', 'medium match', 'مباراة متوسطة'],
    ['vs-hard', 'hard match', 'مباراة صعبة'],
    ['cpu1', 'opponent 1', 'الخصم 1'],
    ['cpu-hard', 'round “cpu-hard”', 'جولة «cpu-hard»'],
    ['stage-4', 'stage 4', 'المرحلة 4'],
    ['heist', 'the heist', 'المهمة الكبرى'],
    ['solo', 'solo match', 'اللعب الفردي'],
    ['free', 'free play', 'اللعب الحر']
  ];
  for (const [id, en, ar] of labels) {
    assert.equal(I.levelLabel(id, 'en'), en, 'en ' + id);
    assert.equal(strip(I.levelLabel(id, 'ar')), ar, 'ar ' + id);
  }

  // 4. deployBuilds & fleetHealth.builds: never throws when absent/empty, computes deltas & statuses.
  assert.deepEqual(I.deployBuilds(null), []);
  assert.deepEqual(I.deployBuilds({}), []);
  assert.deepEqual(I.deployBuilds({ builds: [] }), []);
  assert.deepEqual(I.fleetHealth({}, INFO).builds, []);

  const buildKpis = {
    totals: { sessions: 150, gameOpens: 300, errors: 5 },
    games: [], levels: [], devices: { cores: [], memory: [], screen: [] },
    builds: [
      { build: 'cccc33339999', firstDay: '2026-10-15', lastDay: '2026-10-20', sessions: 60, opens: 120, smoothShare: 0.94, stallShare: 0.002, avgLoadMs: 420, p95LoadMs: 900, errors: 1, failRate: 0.0083, avgLcpMs: 1400, lcpGoodShare: 0.92, inpGoodShare: 0.95 },
      { build: 'bbbb22228888', firstDay: '2026-10-08', lastDay: '2026-10-14', sessions: 50, opens: 100, smoothShare: 0.84, stallShare: 0.012, avgLoadMs: 950, p95LoadMs: 2100, errors: 3, failRate: 0.03, avgLcpMs: 2300, lcpGoodShare: 0.72, inpGoodShare: 0.80 },
      { build: 'aaaa11117777', firstDay: '2026-10-01', lastDay: '2026-10-07', sessions: 40, opens: 80, smoothShare: 0.93, stallShare: 0.003, avgLoadMs: 500, p95LoadMs: 1100, errors: 1, failRate: 0.0125, avgLcpMs: 1700, lcpGoodShare: 0.88, inpGoodShare: 0.90 }
    ]
  };
  const fh = I.fleetHealth(buildKpis, INFO);
  assert.equal(fh.builds.length, 3);
  assert.equal(fh.builds[0].shortBuild, 'cccc333');
  assert.equal(fh.builds[0].status, 'improved');
  assert.equal(fh.builds[0].smoothDelta, 0.1);
  assert.equal(fh.builds[0].loadDeltaMs, -530);
  assert.equal(fh.builds[0].lcpDeltaMs, -900);
  assert.equal(fh.builds[1].shortBuild, 'bbbb222');
  assert.equal(fh.builds[1].status, 'regressed');
  assert.equal(fh.builds[1].smoothDelta, -0.09);
  assert.equal(fh.builds[1].loadDeltaMs, 450);
  assert.equal(fh.builds[1].lcpDeltaMs, 600);
  assert.equal(fh.builds[2].status, 'baseline');
  assert.equal(fh.builds[2].smoothDelta, null);

  // 5. Real server answers (demo) carry builds with non-multiplied CWV sample counts.
  const k30 = serverKpis[30];
  assert.ok(Array.isArray(k30.builds) && k30.builds.length > 0 && k30.builds.length <= 8, 'kpis-30 has builds');
  for (const b of k30.builds) {
    assert.ok(b.lcpSamples <= b.sessions, b.build + ': session LCP count never multiplied by visits');
    assert.ok(b.inpSamples <= b.sessions, b.build + ': session INP count never multiplied by visits');
  }

  // 6. Arabic RTL bidi hygiene for new deploy strings and functions.
  for (const key of ['deploysTitle', 'deploysSub', 'deploysCwvCol', 'deploysStatusCol']) {
    assert.ok(!/[<>≤≥]/.test(TEXT.ar[key]), 'AR ' + key + ' avoids mirrored </>');
  }
  for (const label of Object.values(TEXT.ar.deployStatus)) {
    assert.ok(!/[<>≤≥]/.test(label), 'AR deployStatus avoids mirrored </>: ' + label);
  }
  assert.ok(TEXT.ar.deployLcpGood('<1%').includes(LRI + '<1%' + PDI), 'deployLcpGood isolates <1%');
  assert.ok(TEXT.ar.deployInpGood('<1%').includes(LRI + '<1%' + PDI), 'deployInpGood isolates <1%');
  assert.ok(TEXT.ar.deployDeltaSmooth(5).includes(LRI + '+5' + PDI), 'deployDeltaSmooth isolates signed pp');
  assert.ok(TEXT.ar.deployDeltaSec(-0.4).includes(LRI + '-0.4' + PDI), 'deployDeltaSec isolates signed seconds');
});

test('duoSummary: 2-player shared-PC split sorting, metrics, null safety, demo parity, and Arabic RTL hygiene', () => {
  const LRI = '\u2066', PDI = '\u2069';

  // 1. Null / empty / missing / suppressed inputs never throw.
  assert.deepEqual(I.duoSummary(null), { totalDuoRounds: 0, gamesWithDuo: 0, rows: [] });
  assert.deepEqual(I.duoSummary({}), { totalDuoRounds: 0, gamesWithDuo: 0, rows: [] });
  assert.deepEqual(I.duoSummary({ games: [{ slug: 'x', duoRounds: 0 }, { slug: 'y', suppressed: true, duoRounds: 10 }] }),
    { totalDuoRounds: 0, gamesWithDuo: 0, rows: [] });

  // 2. Deterministic sorting: duoRounds DESC, opens DESC, slug ASC; exact field calculations.
  const kpis = {
    games: [
      { ...game('zeta', { opens: 50, starts: 100, organic: { opens: 45, avgSec: 210, bounce25Rate: 0.05, stay2mRate: 0.72 } }), duoRounds: 40 },
      { ...game('alpha', { opens: 50, starts: 80, organic: { opens: 48, avgSec: 185, bounce25Rate: 0.08, stay2mRate: 0.65 } }), duoRounds: 40 },
      { ...game('beta', { opens: 75, starts: 100, organic: { opens: 70, avgSec: 260, bounce25Rate: 0.02, stay2mRate: 0.84 } }), duoRounds: 40 },
      { ...game('gamma', { opens: 30, starts: 0, organic: null }), duoRounds: 90 },
      { ...game('solo-only', { opens: 90, starts: 200 }), duoRounds: 0 },
      { slug: 'missing-opens', opens: 0, rounds: { starts: 10 }, duoRounds: 5 }
    ]
  };
  const d = I.duoSummary(kpis);
  assert.equal(d.totalDuoRounds, 215);
  assert.equal(d.gamesWithDuo, 5);
  assert.deepEqual(d.rows.map(r => r.slug), ['gamma', 'beta', 'alpha', 'zeta', 'missing-opens']);
  assert.deepEqual(d.rows[1], {
    slug: 'beta', duoRounds: 40, starts: 100, opens: 75,
    duoShare: 0.4, duoPerOpen: 40 / 75, orgAvgSec: 260, stay2m: 0.84
  });
  assert.equal(d.rows[0].duoShare, null, '0 starts -> null duoShare');
  assert.equal(d.rows[0].duoPerOpen, 3);
  assert.equal(d.rows[4].duoPerOpen, null, '0 opens -> null duoPerOpen');
  assert.equal(d.rows[4].orgAvgSec, null);
  assert.equal(d.rows[4].stay2m, null);
  // Reverse input order yields identical result.
  assert.deepEqual(I.duoSummary({ games: kpis.games.slice().reverse() }), d);

  // 3. Real server demo data (kpis-30.json) populates duoSummary cleanly.
  const demoDuo = I.duoSummary(serverKpis[30]);
  assert.ok(demoDuo.gamesWithDuo >= 3, 'demo kpis-30 has 2-player games');
  assert.ok(demoDuo.totalDuoRounds > 0);
  for (const r of demoDuo.rows) {
    assert.ok(r.duoRounds > 0 && r.starts >= r.duoRounds && r.duoShare > 0 && r.duoShare <= 1);
  }

  // 4. Arabic RTL bidi hygiene & number agreement for duo strings.
  for (const key of ['duoTitle', 'duoSub', 'duoRoundsCol', 'duoShareCol', 'duoPerOpenCol', 'duoTileTitle', 'duoTileHintFallback']) {
    assert.ok(!/[<>≤≥]/.test(TEXT.ar[key]), 'AR ' + key + ' avoids mirrored </>');
    assert.ok(!ARABIC_INDIC_DIGITS.test(TEXT.ar[key]), 'AR ' + key + ' uses Western digits');
  }
  assert.ok(TEXT.ar.duoTileHint('<1%').includes(LRI + '<1%' + PDI), 'duoTileHint isolates <1%');
  assert.equal(TEXT.en.duoSummaryNote(1, 1), '1 two-player round across 1 game.');
  assert.equal(TEXT.en.duoSummaryNote(669, 3), '669 two-player rounds across 3 games.');
  assert.equal(TEXT.ar.duoSummaryNote(1, 1), 'جولة ثنائية واحدة عبر لعبة واحدة.');
  assert.equal(TEXT.ar.duoSummaryNote(2, 2), 'جولتان ثنائيتان عبر لعبتين.');
  assert.equal(TEXT.ar.duoSummaryNote(669, 3), '669 جولة ثنائية عبر 3 ألعاب.');
});

test('Phase-2 dashboard fixes: errorBreakdown, open p95, non-LCP portalVitals, deploy sample floors & fail/INP gate, pcHealth floors, error-only copy, and i18n', () => {
  const LRI = '\u2066', PDI = '\u2069';

  // 1. errorBreakdown never double-counts or sums above total fails (t + x + l).
  const sumCounts = list => list.reduce((a, p) => a + p.count, 0);
  const bubbleErr = I.errorBreakdown({ t: 0, x: 1, l: 1 }, { webgl: 0, script: 1, boot: 1 });
  assert.equal(sumCounts(bubbleErr), 2, 'bubble-bop: 1 JS + 1 boot === 2 total fails (no extra 1 load)');
  assert.deepEqual(bubbleErr.map(p => [p.kind, p.count]), [['x', 1], ['boot', 1]]);
  const dinoErr = I.errorBreakdown({ t: 1, x: 2, l: 0 }, { webgl: 2, script: 1, boot: 0 });
  assert.equal(sumCounts(dinoErr), 3, 'dino-3d: 2 WebGL + 1 JS === 3 total fails (no extra 1 timeout)');
  assert.deepEqual(dinoErr.map(p => [p.kind, p.count]), [['webgl', 2], ['x', 1]]);
  const mixedErr = I.errorBreakdown({ t: 2, x: 5, l: 1 }, { webgl: 1, script: 2, boot: 1 });
  assert.equal(sumCounts(mixedErr), 8, 'mixed legacy+v3 breakdown sums to exact total');
  assert.deepEqual(I.errorBreakdown({ t: 2, x: 3, l: 1 }, null).map(p => [p.kind, p.count]), [['x', 3], ['t', 2], ['l', 1]]);
  assert.deepEqual(I.errorBreakdown({ t: 0, x: 0, l: 0 }, { webgl: 2, script: 1, boot: 1 }), []);

  // 2. p95Load handles open ld4, explicit p95LoadOpen, and legacy >2500 clamping cleanly.
  assert.deepEqual(I.p95Load([1, 2, 3, 5, 1]), { ms: 2500, open: true });
  assert.deepEqual(I.p95Load([10, 20, 50, 15, 5]), { ms: 2500, open: false });
  assert.deepEqual(I.p95Load(null, 3500, undefined), { ms: 2500, open: true });
  assert.deepEqual(I.p95Load(null, 2500, true), { ms: 2500, open: true });
  assert.deepEqual(I.p95Load(null, 900, false), { ms: 900, open: false });
  assert.equal(TEXT.en.atLeast('2.5 s'), '≥2.5 s');
  assert.ok(!/[<>≤≥]/.test(TEXT.ar.atLeast('2.5 ث')) && TEXT.ar.atLeast('2.5 ث').includes('فأكثر'));

  // 3. portalVitals evaluates INP/CLS/Light Mode independently even when samples (LCP) === 0.
  const noLcp = I.portalVitals({
    portalVitals: {
      samples: 0, avgLcpMs: null, lcpGoodShare: null, lcpPoorShare: null,
      inpSamples: 14, avgInpMs: 140, inpGoodShare: 0.92, inpPoorShare: 0,
      clsSamples: 10, avgCls: 0.03, clsGoodShare: 0.9, clsPoorShare: 0,
      avgFcpMs: null, lightModeShare: 0.25, lightSessions: 5
    }
  });
  assert.equal(noLcp.hasAny, true);
  assert.equal(noLcp.samples, 0);
  assert.equal(noLcp.inpSamples, 14);
  assert.equal(noLcp.clsSamples, 10);
  assert.equal(noLcp.lcpRating, null);
  assert.equal(noLcp.inpRating, 'good');
  assert.equal(noLcp.clsRating, 'good');
  assert.equal(noLcp.lightModeShare, 0.25);

  // 4. deployBuilds enforces sample floors and detects failRate spikes & INP drops.
  const deployKpis = {
    builds: [
      // Too few sessions (<10) -> low sample, not regressed despite terrible numbers.
      { build: 'eee555555555', sessions: 3, opens: 5, frames: 100, loads: 2, smoothShare: 0.50, avgLoadMs: 3000, errors: 4, failRate: 0.80, avgLcpMs: 4500, lcpSamples: 2, inpSamples: 2, inpGoodShare: 0.20 },
      // Enough sessions/opens, steady smooth/load/LCP, but failRate spiked +5pp (to 6%) -> regressed!
      { build: 'ddd444444444', sessions: 40, opens: 100, frames: 2000, loads: 80, smoothShare: 0.93, avgLoadMs: 500, errors: 6, failRate: 0.06, avgLcpMs: 1600, lcpSamples: 30, inpSamples: 30, inpGoodShare: 0.90 },
      // Enough sessions/inpSamples, steady smooth/load/fail, but INP good share dropped -10pp -> regressed!
      { build: 'ccc333333333', sessions: 40, opens: 100, frames: 2000, loads: 80, smoothShare: 0.93, avgLoadMs: 500, errors: 1, failRate: 0.01, avgLcpMs: 1600, lcpSamples: 30, inpSamples: 30, inpGoodShare: 0.80 },
      // Below frame/load sample floor on smooth/load deltas -> steady (not false regressed).
      { build: 'bbb222222222', sessions: 15, opens: 30, frames: 200, loads: 5, smoothShare: 0.70, avgLoadMs: 1800, errors: 0, failRate: 0, avgLcpMs: 2900, lcpSamples: 5, inpSamples: 20, inpGoodShare: 0.90 },
      // Baseline build.
      { build: 'aaa111111111', sessions: 50, opens: 120, frames: 3000, loads: 100, smoothShare: 0.93, avgLoadMs: 500, errors: 1, failRate: 0.0083, avgLcpMs: 1600, lcpSamples: 40, inpSamples: 40, inpGoodShare: 0.90 }
    ]
  };
  const db = I.deployBuilds(deployKpis);
  assert.deepEqual(db.map(b => [b.shortBuild, b.status]), [
    ['eee5555', 'low'],
    ['ddd4444', 'regressed'],
    ['ccc3333', 'regressed'],
    ['bbb2222', 'steady'],
    ['aaa1111', 'baseline']
  ]);

  // 4b. deployBuilds skips lowSample and incompatible wire versions when selecting prev.
  const wireKpis = {
    builds: [
      { build: 'v3new0000001', wire: 3, sessions: 60, opens: 120, frames: 3000, loads: 100, smoothShare: 0.94, avgLoadMs: 420, errors: 1, failRate: 0.008, avgLcpMs: 1400, lcpSamples: 40, inpSamples: 40, inpGoodShare: 0.94 },
      // Intervening lowSample v3 canary (<10 sessions) MUST be skipped by v3new00.
      { build: 'v3tiny000002', wire: 3, sessions: 4, opens: 8, frames: 200, loads: 8, smoothShare: 0.95, avgLoadMs: 400, errors: 0, failRate: 0, avgLcpMs: 1300, lcpSamples: 3, inpSamples: 3, inpGoodShare: 0.95 },
      // Intervening legacy v2 build MUST be skipped by v3new00 even with >= 10 sessions.
      { build: 'v2old0000003', wire: 2, sessions: 25, opens: 60, frames: 1500, loads: 50, smoothShare: 0.94, avgLoadMs: 430, errors: 0, failRate: 0, avgLcpMs: null, lcpSamples: 0, inpSamples: 0, inpGoodShare: null },
      // Real prior v3 build (regressed): v3new00 compares against this -> improved!
      { build: 'v3prev000004', wire: 3, sessions: 50, opens: 110, frames: 2500, loads: 90, smoothShare: 0.84, avgLoadMs: 950, errors: 3, failRate: 0.027, avgLcpMs: 2200, lcpSamples: 35, inpSamples: 35, inpGoodShare: 0.82 },
      // Older legacy v2 build: v3prev00 MUST NOT compare against it (stays baseline), while v2old00 compares against it.
      { build: 'v2base000005', wire: 2, sessions: 30, opens: 70, frames: 1800, loads: 60, smoothShare: 0.80, avgLoadMs: 1000, errors: 1, failRate: 0.014, avgLcpMs: null, lcpSamples: 0, inpSamples: 0, inpGoodShare: null }
    ]
  };
  const wb = I.deployBuilds(wireKpis);
  assert.deepEqual(wb.map(b => [b.shortBuild, b.wire, b.status, b.smoothDelta, b.lcpDeltaMs]), [
    ['v3new00', 3, 'improved', 0.1, -800],
    ['v3tiny0', 3, 'low', 0.11, -900],
    ['v2old00', 2, 'improved', 0.14, null],
    ['v3prev0', 3, 'baseline', null, null],
    ['v2base0', 2, 'baseline', null, null]
  ]);

  // 5. pcHealth enforces MIN_CHOPPY_FRAMES (300) and MIN_INPUTS (20) floors.
  const lowSampleHealth = I.pcHealth({
    games: [
      { slug: 'tiny', opens: 5, sessions: 3, frames: { counts: [10, 5, 5, 0], smoothShare: 0.5, stallShare: 0 }, loads: 5, avgLoadMs: 200, il: [0, 0, 0, 0, 1, 1], errors: { t: 0, x: 0, l: 0 } },
      { slug: 'enough', opens: 40, sessions: 30, frames: { counts: [250, 50, 50, 0], smoothShare: 0.714, stallShare: 0 }, loads: 30, avgLoadMs: 200, il: [10, 5, 0, 0, 3, 2], errors: { t: 0, x: 0, l: 0 } }
    ]
  });
  assert.deepEqual(lowSampleHealth.rows.find(r => r.slug === 'tiny').flags, [], '20 frames and 2 inputs do not flag choppy or slowInput');
  assert.deepEqual(lowSampleHealth.rows.find(r => r.slug === 'enough').flags.sort(), ['choppy', 'slowInput']);

  // 6. Error-only perf regression wording does NOT say "slowed down" in EN or AR.
  const errOnlyKpis = sample({
    levels: [],
    games: [
      game('alpha', {
        opens: 80, sessions: 60, c: codes(60, 30, 10),
        trend: {
          recent: { opens: 25, avgSec: 120, bounce25Rate: 0.1, allOpens: 40, frames: 1000, smoothShare: 0.94, loads: 30, avgLoadMs: 250, errors: 4, failRate: 0.10 },
          prior: { opens: 60, avgSec: 120, bounce25Rate: 0.1, allOpens: 100, frames: 2500, smoothShare: 0.94, loads: 80, avgLoadMs: 250, errors: 1, failRate: 0.01 }
        }
      })
    ]
  });
  const enErrIns = I.insights(errOnlyKpis, opts('en')).find(s => s.key === 'perf alpha');
  const arErrIns = I.insights(errOnlyKpis, opts('ar')).find(s => s.key === 'perf alpha');
  assert.ok(enErrIns && !enErrIns.text.includes('slowed down') && enErrIns.text.includes('failed to start more often'), enErrIns && enErrIns.text);
  assert.ok(arErrIns && arErrIns.text.includes('تكرّر تعذّر تشغيل') && !LATIN_WORD.test(strip(arErrIns.text)) && !ARABIC_INDIC_DIGITS.test(arErrIns.text), arErrIns && arErrIns.text);

  // 7. Data Quality v2Share vs oldVersionSessionShare labels are distinct and new AR strings preserve RTL hygiene.
  assert.notEqual(TEXT.en.q.v2Share, TEXT.en.q.oldVersionSessionShare);
  assert.notEqual(TEXT.ar.q.v2Share, TEXT.ar.q.oldVersionSessionShare);
  assert.ok(TEXT.en.q.v2Share.toLowerCase().includes('play time'));
  assert.ok(TEXT.ar.q.v2Share.includes('وقت اللعب'));
  assert.ok(TEXT.ar.quotaIngestPaused('75%').includes(LRI + '75%' + PDI));
  assert.ok(TEXT.ar.quotaReadsHigh('72%').includes(LRI + '72%' + PDI));
  for (const k of ['slowLoad', 'slowInput', 'fails']) {
    assert.ok(TEXT.en.pcFlag[k] && ARABIC.test(TEXT.ar.pcFlag[k]), 'pcFlag ' + k);
    assert.ok(TEXT.en.pcFlagHint[k] && ARABIC.test(TEXT.ar.pcFlagHint[k]), 'pcFlagHint ' + k);
  }
});

test('P0-1 Schema-8 dashboard insights: fcpSamples, release provenance sanitization, buildGameDiffs, and EN/AR RTL hygiene', () => {
  const { SG_GAME_INFO: INFO } = loadScripts('names.js');
  const LRI = '\u2066', FSI = '\u2068', PDI = '\u2069';

  // 1. portalVitals.fcpSamples works independently of LCP samples.
  const fcpOnly = I.portalVitals({
    portalVitals: {
      samples: 0, avgLcpMs: null, lcpGoodShare: null, lcpPoorShare: null,
      inpSamples: 0, avgInpMs: null, inpGoodShare: null, inpPoorShare: null,
      clsSamples: 0, avgCls: null, clsGoodShare: null, clsPoorShare: null,
      fcpSamples: 18, avgFcpMs: 1120, lightModeShare: null, lightSessions: 0
    }
  });
  assert.equal(fcpOnly.hasAny, true, 'FCP-only portalVitals marks hasAny=true even when LCP samples=0');
  assert.equal(fcpOnly.samples, 0);
  assert.equal(fcpOnly.fcpSamples, 18);
  assert.equal(fcpOnly.avgFcpMs, 1120);
  assert.equal(fcpOnly.fcpRating, 'good');
  assert.equal(fcpOnly.lcpRating, null);

  const lcpOnly = I.portalVitals({
    portalVitals: {
      samples: 45, avgLcpMs: 1900, lcpGoodShare: 0.85, lcpPoorShare: 0.02,
      inpSamples: 0, clsSamples: 0, fcpSamples: 0, avgFcpMs: null
    }
  });
  assert.equal(lcpOnly.samples, 45);
  assert.equal(lcpOnly.fcpSamples, 0);
  assert.equal(lcpOnly.avgFcpMs, null);
  assert.equal(lcpOnly.fcpRating, null);

  const legacyPv = I.portalVitals({ portalVitals: { samples: 20, avgLcpMs: 2000, avgFcpMs: 900 } });
  assert.equal(legacyPv.fcpSamples, null, 'pre-Schema-8 payload without fcpSamples stays null');

  // 2. cleanRelease: valid GitHub URLs, commit fallback, XSS/phishing rejection, trimming & dedupe.
  assert.equal(I.cleanRelease(null), null);
  assert.equal(I.cleanRelease({}), null);
  assert.equal(I.cleanRelease({ commitSha: 'not-hex', prUrl: 'javascript:alert(1)' }), null);

  const fullRel = I.cleanRelease({
    commitSha: 'ABCDEF1234567890abcdef1234567890abcdef12',
    ref: 'main\n',
    title: '  Perf:\r\noptimize   WebGL shadows  ',
    deployedAt: 1760500000.9,
    gamesAdded: ['dino-3d', 'bubble-bop', 'dino-3d', '  '],
    prUrl: 'https://github.com/FarmerCarry/school-games/pull/113'
  });
  assert.deepEqual(fullRel, {
    commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
    shortSha: 'abcdef1',
    ref: 'main',
    title: 'Perf: optimize WebGL shadows',
    deployedAt: 1760500000,
    gamesAdded: ['dino-3d', 'bubble-bop'],
    prUrl: 'https://github.com/FarmerCarry/school-games/pull/113',
    url: 'https://github.com/FarmerCarry/school-games/pull/113'
  });

  const commitOnlyRel = I.cleanRelease({ commitSha: '1234abcd', title: 'Hotfix' });
  assert.equal(commitOnlyRel.prUrl, '');
  assert.equal(commitOnlyRel.url, 'https://github.com/FarmerCarry/school-games/commit/1234abcd');

  for (const badUrl of [
    'javascript:alert(1)',
    'http://github.com/FarmerCarry/school-games/pull/1',
    'https://github.com.evil.com/FarmerCarry/school-games/pull/1',
    'https://evil.example/FarmerCarry/school-games/pull/1',
    'https://github.com/FarmerCarry/school-games/pull/' + '1'.repeat(200)
  ]) {
    const cleaned = I.cleanRelease({ title: 'Safe title', prUrl: badUrl });
    assert.equal(cleaned.prUrl, '', 'rejected unsafe prUrl: ' + badUrl);
    assert.equal(cleaned.url, '', 'rejected unsafe url: ' + badUrl);
  }

  // 3. deployBuilds & fleetHealth attach release provenance, fcpSamples/avgFcpMs/errorSubs, prevBuild, deploys[].release, and latestDeploy.
  const provKpis = {
    totals: { sessions: 120, gameOpens: 240, errors: 3 },
    perfDaily: [
      { day: '2026-10-10', opens: 60, smoothShare: 0.86, avgLoadMs: 900, loads: 40, frames: 1200, errors: { t: 1, x: 1, l: 0 }, build: '2a94e7c000000001' },
      { day: '2026-10-11', opens: 60, smoothShare: 0.94, avgLoadMs: 450, loads: 40, frames: 1200, errors: { t: 0, x: 0, l: 1 }, build: '5c18c6d000000002' }
    ],
    builds: [
      {
        build: '5c18c6d000000002', wire: 3, firstDay: '2026-10-11', lastDay: '2026-10-11',
        sessions: 60, opens: 120, frames: 2400, loads: 80, smoothShare: 0.94, avgLoadMs: 450, p95LoadMs: 900,
        errors: 1, errorSubs: { webgl: 0, script: 0, boot: 1 }, failRate: 0.0083,
        lcpSamples: 30, avgLcpMs: 1450, lcpGoodShare: 0.9, inpSamples: 25, inpGoodShare: 0.92,
        fcpSamples: 34, avgFcpMs: 820,
        release: { commitSha: '9988776655', title: 'Speed up canvas boot', deployedAt: 1760160000, gamesAdded: ['rail-rush'], prUrl: 'https://github.com/FarmerCarry/school-games/pull/113' }
      },
      {
        build: '2a94e7c000000001', wire: 3, firstDay: '2026-10-10', lastDay: '2026-10-10',
        sessions: 60, opens: 120, frames: 2400, loads: 80, smoothShare: 0.86, avgLoadMs: 900, p95LoadMs: 1800,
        errors: 2, errorSubs: { webgl: 1, script: 1, boot: 0 }, failRate: 0.0167,
        lcpSamples: 30, avgLcpMs: 2100, lcpGoodShare: 0.78, inpSamples: 25, inpGoodShare: 0.88,
        fcpSamples: 31, avgFcpMs: 1200,
        release: null
      }
    ],
    games: [], levels: [], devices: { cores: [], memory: [], screen: [] }
  };
  const pfh = I.fleetHealth(provKpis, INFO);
  assert.equal(pfh.builds[0].prevBuild, '2a94e7c000000001');
  assert.equal(pfh.builds[0].fcpSamples, 34);
  assert.equal(pfh.builds[0].avgFcpMs, 820);
  assert.deepEqual(pfh.builds[0].errorSubs, { webgl: 0, script: 0, boot: 1 });
  assert.equal(pfh.builds[0].release.shortSha, '9988776');
  assert.equal(pfh.builds[0].release.title, 'Speed up canvas boot');
  assert.equal(pfh.builds[1].release, null);
  assert.equal(pfh.deploys.length, 1);
  assert.equal(pfh.deploys[0].release.shortSha, '9988776');
  assert.equal(pfh.deploys[0].release.title, 'Speed up canvas boot');
  assert.equal(pfh.latestDeploy.shortBuild, '5c18c6d');
  assert.equal(pfh.latestDeploy.status, 'improved');

  // 4. buildGameDiffs(answer): sample floors (frames >= 300, loads >= 10, opens >= 20), directional severity, and deterministic ranking.
  assert.deepEqual(I.buildGameDiffs(null), {
    build: '', compare: null, release: null, compareRelease: null,
    summary: null, compareSummary: null, regressedCount: 0, improvedCount: 0, rows: []
  });
  const drillAnswer = {
    v: 1, build: '5c18c6d000000002', compare: '2a94e7c000000001',
    release: { commitSha: '9988776655', title: 'Speed up canvas boot' },
    compareRelease: null,
    games: [
      // Regressed slightly (-6pp smooth) AND improved load (-500ms) -> regression severity must NOT be inflated by load improvement!
      {
        slug: 'mixed-reg', sessions: 30, opens: 40, frames: 600, loads: 20, smoothShare: 0.86, avgLoadMs: 400,
        errors: { t: 0, x: 0, l: 0 }, errorSubs: { webgl: 0, script: 0, boot: 0 }, failRate: 0,
        prev: { opens: 40, frames: 600, loads: 20, smoothShare: 0.92, avgLoadMs: 900, failRate: 0 }
      },
      // Regressed sharply (-10pp smooth) -> must rank #1 ahead of mixed-reg!
      {
        slug: 'heavy-reg', sessions: 30, opens: 40, frames: 600, loads: 20, smoothShare: 0.82, avgLoadMs: 500,
        errors: { t: 0, x: 0, l: 0 }, errorSubs: { webgl: 0, script: 0, boot: 0 }, failRate: 0,
        prev: { opens: 40, frames: 600, loads: 20, smoothShare: 0.92, avgLoadMs: 500, failRate: 0 }
      },
      // Regressed via failRate spike (+4pp to 5%) using prev.errors fallback (no prev.failRate field).
      {
        slug: 'fail-reg', sessions: 25, opens: 40, frames: 100, loads: 5, smoothShare: 0.95, avgLoadMs: 400,
        errors: { t: 0, x: 2, l: 0 }, errorSubs: { webgl: 0, script: 2, boot: 0 }, failRate: 0.05,
        prev: { opens: 100, frames: 100, loads: 5, smoothShare: 0.95, avgLoadMs: 400, errors: { t: 1, x: 0, l: 0 } }
      },
      // Improved via load speedup (-450ms, loads >= 10).
      {
        slug: 'fast-imp', sessions: 30, opens: 40, frames: 500, loads: 15, smoothShare: 0.93, avgLoadMs: 450,
        errors: { t: 0, x: 0, l: 0 }, failRate: 0,
        prev: { opens: 40, frames: 500, loads: 15, smoothShare: 0.92, avgLoadMs: 900, failRate: 0 }
      },
      // Steady (meets floors, tiny deltas).
      {
        slug: 'calm-game', sessions: 40, opens: 80, frames: 800, loads: 30, smoothShare: 0.94, avgLoadMs: 420,
        errors: { t: 0, x: 0, l: 0 }, failRate: 0,
        prev: { opens: 80, frames: 800, loads: 30, smoothShare: 0.93, avgLoadMs: 450, failRate: 0 }
      },
      // Below ALL sample floors (frames 299 < 300, loads 9 < 10, opens 19 < 20) -> low sample, deltas gated to null!
      {
        slug: 'tiny-sample', sessions: 10, opens: 19, frames: 299, loads: 9, smoothShare: 0.50, avgLoadMs: 2200,
        errors: { t: 5, x: 0, l: 0 }, failRate: 0.26,
        prev: { opens: 19, frames: 299, loads: 9, smoothShare: 0.98, avgLoadMs: 300, failRate: 0 }
      },
      // Brand new game (prev === null) -> baseline.
      {
        slug: 'brand-new', sessions: 20, opens: 35, frames: 500, loads: 20, smoothShare: 0.96, avgLoadMs: 350,
        errors: { t: 0, x: 0, l: 0 }, failRate: 0, prev: null
      }
    ]
  };
  const diff = I.buildGameDiffs(drillAnswer);
  assert.equal(diff.regressedCount, 3);
  assert.equal(diff.improvedCount, 1);
  assert.equal(diff.release.shortSha, '9988776');
  assert.deepEqual(diff.rows.map(r => [r.slug, r.status]), [
    ['heavy-reg', 'regressed'],
    ['fail-reg', 'regressed'],
    ['mixed-reg', 'regressed'],
    ['fast-imp', 'improved'],
    ['calm-game', 'steady'],
    ['tiny-sample', 'low'],
    ['brand-new', 'baseline']
  ]);
  const tiny = diff.rows.find(r => r.slug === 'tiny-sample');
  assert.equal(tiny.smoothDelta, null);
  assert.equal(tiny.loadDeltaMs, null);
  assert.equal(tiny.failDelta, null);
  const failReg = diff.rows.find(r => r.slug === 'fail-reg');
  assert.equal(failReg.smoothDelta, null, 'frames=100 below 300 floor gates smoothDelta');
  assert.equal(failReg.loadDeltaMs, null, 'loads=5 below 10 floor gates loadDeltaMs');
  assert.equal(failReg.failDelta, 0.04, 'opens=40 above 20 floor computes failDelta via prev.errors fallback');
  // Reversed input order produces identical ranking.
  assert.deepEqual(
    I.buildGameDiffs({ ...drillAnswer, games: drillAnswer.games.slice().reverse() }).rows.map(r => r.slug),
    diff.rows.map(r => r.slug)
  );

  // 5. Bilingual EN/AR & RTL bidi hygiene for all P0-1 provenance & drilldown strings.
  for (const key of ['releaseCommit', 'deployExpand', 'deployCollapse', 'deployDrillLoading', 'deployDrillNone', 'deployDrillDemoMissing']) {
    assert.ok(TEXT.en[key] && ARABIC.test(TEXT.ar[key]), key);
    assert.ok(!/[<>≤≥]/.test(TEXT.ar[key]), 'AR ' + key + ' avoids mirrored </>');
    assert.ok(!ARABIC_INDIC_DIGITS.test(TEXT.ar[key]), 'AR ' + key + ' uses Western digits');
  }
  assert.equal(TEXT.en.deployNote('5c18c6d'), 'Site build ' + LRI + '5c18c6d' + PDI);
  assert.equal(TEXT.en.deployNote('5c18c6d', '9988776', 'Speed up boot'), 'Site build ' + LRI + '5c18c6d' + PDI + ' · ' + LRI + '9988776' + PDI + ' · Speed up boot');
  assert.equal(TEXT.ar.deployNote('5c18c6d', '9988776', 'Speed up boot'),
    'إصدار الموقع ' + LRI + '5c18c6d' + PDI + ' · تعديل ' + LRI + '9988776' + PDI + ' · ' + FSI + 'Speed up boot' + PDI);
  assert.ok(TEXT.ar.latestDeploy('5c18c6d', TEXT.ar.deployStatus.improved).includes(LRI + '5c18c6d' + PDI));
  assert.equal(TEXT.en.releaseGamesAdded(1), '+1 game');
  assert.equal(TEXT.en.releaseGamesAdded(3), '+3 games');
  assert.equal(TEXT.ar.releaseGamesAdded(1), 'لعبة جديدة');
  assert.equal(TEXT.ar.releaseGamesAdded(2), 'لعبتان جديدتان');
  assert.equal(TEXT.ar.releaseGamesAdded(3), LRI + '+3' + PDI + ' ألعاب جديدة');
  assert.equal(TEXT.ar.releaseGamesAdded(11), LRI + '+11' + PDI + ' لعبة جديدة');
  assert.equal(TEXT.ar.releaseGamesAdded(103), LRI + '+103' + PDI + ' ألعاب جديدة');
  assert.ok(TEXT.ar.deployDrillTitle('5c18c6d', '2a94e7c').includes(LRI + '5c18c6d' + PDI));
  assert.ok(TEXT.ar.deployDrillTitle('5c18c6d', '2a94e7c').includes(LRI + '2a94e7c' + PDI));
  assert.ok(!ARABIC_INDIC_DIGITS.test(TEXT.ar.deployDrillSummary(2, 1, 14)));
  assert.ok(!/[<>≤≥]/.test(TEXT.ar.deployDrillShowAll(14)));
});

test('P1-C: activeAlerts severity ranking, deduplication, quota suppression in demo, trendWindow.priorDays/fleet, and bilingual RTL hygiene', () => {
  const { SGDashText: TEXT, SG_GAME_INFO: INFO } = loadScripts('insights.js', 'i18n.js', 'names.js');
  const LRI = '\u2066', PDI = '\u2069';
  const ARABIC = /[\u0600-\u06FF]/;
  const ARABIC_INDIC_DIGITS = /[\u0660-\u0669]/;

  // 1. Healthy fleet + healthy quota -> zero alerts (strip stays hidden).
  const healthyKpis = {
    totals: { sessions: 40, engagedMinutes: 200, gameOpens: 60, roundsStarted: 60, roundsEnded: 60, errors: 0 },
    portalVitals: { samples: 30, avgLcpMs: 1400, lcpGoodShare: 0.9, lcpPoorShare: 0, inpSamples: 25, avgInpMs: 90, inpGoodShare: 0.95, inpPoorShare: 0, clsSamples: 30, avgCls: 0.02, clsGoodShare: 1, clsPoorShare: 0 },
    builds: [{ build: '5c18c6d2d1c052ad', wire: 3, sessions: 40, opens: 60, smoothShare: 0.96, frames: 12000, avgLoadMs: 400, loads: 50, errors: 0, failRate: 0 }],
    games: [game('alpha', { opens: 60, smooth: 0.96, frames: [9600, 300, 100, 0], loads: 50, loadMs: 400 })],
    devices: { cores: [{ value: 4, sessions: 40, frames: { counts: [9600, 400, 0, 0], smoothShare: 0.96, stallShare: 0 } }] }
  };
  assert.equal(I.activeAlerts(healthyKpis, { settings: { usage: { writes: 5000, reads: 100000 }, storage: { bytes: 5000000 } }, info: INFO }).total, 0);

  // 2. Mixed critical + warning alerts: deterministic ranking (crit before warn; quota -> deploy -> perfReg -> gameHealth -> orgReg -> pcs -> cwv) & per-game deduplication.
  const noisyKpis = {
    totals: { sessions: 120, engagedMinutes: 400, gameOpens: 200, roundsStarted: 180, roundsEnded: 160, errors: 18 },
    trendWindow: {
      recentDays: 7, priorDays: 14,
      fleet: {
        recent: { allOpens: 120, frames: 8000, smoothShare: 0.84, loads: 80, avgLoadMs: 1100, errors: 8, failRate: 0.0667 },
        prior: { allOpens: 120, frames: 8000, smoothShare: 0.93, loads: 80, avgLoadMs: 650, errors: 1, failRate: 0.0083 }
      }
    },
    portalVitals: { samples: 20, avgLcpMs: 4500, lcpGoodShare: 0.3, lcpPoorShare: 0.5, inpSamples: 20, avgInpMs: 120, inpGoodShare: 0.9, inpPoorShare: 0, clsSamples: 20, avgCls: 0.02, clsGoodShare: 1, clsPoorShare: 0 },
    builds: [
      { build: '3f71b40a9e2d6c15', wire: 3, sessions: 60, opens: 100, smoothShare: 0.82, frames: 6000, avgLoadMs: 1400, loads: 50, errors: 8, failRate: 0.08, firstDay: '2026-10-20', lastDay: '2026-10-27' },
      { build: '2a94e7c10b3f8d62', wire: 3, sessions: 60, opens: 100, smoothShare: 0.94, frames: 6000, avgLoadMs: 500, loads: 50, errors: 1, failRate: 0.01, firstDay: '2026-10-01', lastDay: '2026-10-19' }
    ],
    games: [
      // dino-3d has BOTH perfReg AND critical choppy AND orgReg -> must deduplicate to ONE perfReg alert!
      game('dino-3d', {
        opens: 80, smooth: 0.72, frames: [7200, 1200, 1200, 400], loads: 40, loadMs: 1800, errors: { t: 0, x: 6, l: 0 },
        trend: {
          recent: { opens: 30, avgSec: 30, bounce25Rate: 0.5, allOpens: 40, frames: 3000, smoothShare: 0.72, loads: 25, avgLoadMs: 1800, errors: 4, failRate: 0.1 },
          prior: { opens: 30, avgSec: 120, bounce25Rate: 0.1, allOpens: 40, frames: 3000, smoothShare: 0.92, loads: 25, avgLoadMs: 600, errors: 0, failRate: 0 }
        }
      }),
      // rail-rush has critical choppy/fails without perfReg -> appears as gameHealth crit!
      game('rail-rush', { opens: 60, smooth: 0.75, frames: [7500, 1500, 800, 200], loads: 30, loadMs: 900, errors: { t: 0, x: 4, l: 0 } }),
      // bubble-bop has moderate organic engagement drop only -> appears as orgReg warn!
      game('bubble-bop', {
        opens: 60, smooth: 0.96, frames: [9600, 400, 0, 0], loads: 30, loadMs: 300,
        trend: {
          recent: { opens: 25, avgSec: 60, bounce25Rate: 0.25, allOpens: 25, frames: 2500, smoothShare: 0.96, loads: 20, avgLoadMs: 300, errors: 0, failRate: 0 },
          prior: { opens: 25, avgSec: 100, bounce25Rate: 0.1, allOpens: 25, frames: 2500, smoothShare: 0.96, loads: 20, avgLoadMs: 300, errors: 0, failRate: 0 }
        }
      })
    ],
    devices: { cores: [{ value: 2, sessions: 25, frames: { counts: [8200, 1000, 700, 100], smoothShare: 0.82, stallShare: 0.01 } }] }
  };
  const hotSettings = { usage: { writes: 75000, writesLimit: 100000, reads: 3800000, readsLimit: 5000000 }, storage: { bytes: 50000000, limit: 500000000 } };
  const pcsSample = { pcs: [{ p: 'a1b2c3d4e5f6', smoothShare: 0.81, flags: ['choppy'] }] };
  const alerts = I.activeAlerts(noisyKpis, { settings: hotSettings, pcs: pcsSample, info: INFO, demo: false });
  assert.ok(alerts.critCount >= 4 && alerts.warnCount >= 4, 'has both crit and warn alerts');
  // Every critical alert precedes every warning alert.
  const firstWarn = alerts.items.findIndex(x => x.severity === 'warn');
  assert.ok(firstWarn > 0 && alerts.items.slice(firstWarn).every(x => x.severity === 'warn'), 'crit ranked strictly ahead of warn');
  // Exact category ordering within criticals: quota -> deploy -> perfReg -> gameHealth!
  const critCats = alerts.items.slice(0, firstWarn).map(x => x.category);
  assert.deepEqual(critCats, ['quota', 'deploy', 'perfReg', 'gameHealth']);
  // Per-game deduplication: dino-3d appears exactly ONCE (as perfReg, not duplicated in gameHealth or orgReg).
  assert.equal(alerts.items.filter(x => x.slug === 'dino-3d').length, 1);
  assert.equal(alerts.items.find(x => x.slug === 'dino-3d').category, 'perfReg');
  assert.equal(alerts.items.find(x => x.category === 'deploy').build, '3f71b40a9e2d6c15');
  assert.equal(alerts.items.find(x => x.category === 'deploy').href, '#/pcs');
  assert.equal(alerts.items.find(x => x.kind === 'cwvPoor').category, 'cwv');
  assert.equal(alerts.items.find(x => x.kind === 'pcsChoppy').href, '#/pcs');

  // Demo mode suppresses quota alerts completely.
  const demoAlerts = I.activeAlerts(noisyKpis, { settings: hotSettings, info: INFO, demo: true });
  assert.equal(demoAlerts.items.some(x => x.category === 'quota'), false);

  // 3. perfRegressions / regressions consume trendWindow.priorDays & trendWindow.fleet honestly.
  const pr = I.perfRegressions(noisyKpis);
  assert.equal(pr.priorDays, 14);
  assert.equal(pr.fleet.priorDays, 14);
  assert.ok(Math.abs(pr.fleet.smoothDelta - (-0.09)) < 1e-9, 'uses trendWindow.fleet recent vs prior');
  assert.equal(I.regressions(noisyKpis).priorDays, 14);
  // Demo Today (kpis-1.json) and 7d (kpis-7.json) produce identical fleet deltas to 30d!
  const k1 = JSON.parse(made['kpis-1.json']), k7 = JSON.parse(made['kpis-7.json']), k30 = JSON.parse(made['kpis-30.json']);
  assert.deepEqual(I.perfRegressions(k1).fleet, I.perfRegressions(k30).fleet, 'demo Today fleet deltas === 30d');
  assert.deepEqual(I.perfRegressions(k7).fleet, I.perfRegressions(k30).fleet, 'demo 7d fleet deltas === 30d');

  // 4. Bilingual EN/AR & RTL bidi hygiene for all P1-C i18n keys.
  for (const key of ['dailyErrorRate', 'dailyCwv', 'errorCausesCol', 'alertsTitle', 'alertsShow', 'alertsHide', 'alertsOpen',
    'gameDevTitle', 'gameDevExpand', 'gameDevCollapse', 'gameDevLoading', 'gameDevNone', 'gameDevNoFacts', 'gameDevDemoMissing',
    'gameDevLightDim', 'gameDevLightOn', 'gameDevLightOff']) {
    assert.ok(TEXT.en[key] && ARABIC.test(TEXT.ar[key]), key);
    assert.ok(!/[<>≤≥]/.test(TEXT.ar[key]), 'AR ' + key + ' avoids mirrored </>');
    assert.ok(!ARABIC_INDIC_DIGITS.test(TEXT.ar[key]), 'AR ' + key + ' uses Western digits');
  }
  assert.equal(TEXT.en.delta7d('-6pp', 14), '-6pp vs prior 14d');
  assert.equal(TEXT.en.deltaStableFor(14), 'steady vs prior 14d');
  assert.ok(TEXT.ar.delta7d('-6pp', 10).includes(LRI + '-6pp' + PDI) && TEXT.ar.delta7d('-6pp', 10).includes('10 أيام سابقة'));
  assert.ok(TEXT.ar.delta7d('-6pp', 21).includes('21 يومًا سابقًا'));
  assert.ok(TEXT.ar.gameRegTitle(14).includes('14 يومًا سابقًا'));
  assert.ok(!/[<>≤≥]/.test(TEXT.ar.gameRegOrgBounce('45%', '15%', '30', '30 فتحًا')));
  assert.ok(!ARABIC_INDIC_DIGITS.test(TEXT.ar.alertsDeployReg('3f71b40', 'سلاسة -10 نقطة')));
  assert.ok(TEXT.ar.alertsDeployReg('3f71b40', '').includes(LRI + '3f71b40' + PDI));
  assert.ok(TEXT.ar.gameDevClamped(30).includes('30 يومًا'));
  assert.ok(TEXT.ar.gameDevWebglErrs(2).includes(LRI + 'WebGL' + PDI));
  // Arabic-unit strings must NOT be wrapped in LRI...PDI (would flip number/unit order in RTL),
  // while pure-numeric / signed tokens ARE isolated and never leak English 's' units.
  const arLoad = TEXT.ar.gameRegLoad('1.5 ث', '0.9 ث', TEXT.ar.deployDeltaSec(0.6), '20 تحميل');
  assert.ok(!arLoad.includes(LRI + '1.5 ث' + PDI) && !arLoad.includes(LRI + '0.9 ث' + PDI), 'AR gameRegLoad keeps Arabic units outside LRI');
  assert.ok(arLoad.includes(LRI + '+0.6' + PDI + ' ث') && !/\d\s*s\b/.test(arLoad), 'AR gameRegLoad uses localized Arabic seconds');
  const arOrg = TEXT.ar.gameRegOrgAvg('45 ث', '120 ث', '62%', '30 فتحًا');
  assert.ok(!arOrg.includes(LRI + '45 ث' + PDI) && arOrg.includes(LRI + '-62%' + PDI), 'AR gameRegOrgAvg isolates only signed drop');
  const arCwvSec = TEXT.ar.alertsCwvPoor(TEXT.ar.cwvMetrics.lcp, '4.2 ث', '30%');
  assert.ok(!arCwvSec.includes(LRI + '4.2 ث' + PDI) && arCwvSec.includes(LRI + '30%' + PDI), 'AR alertsCwvPoor keeps Arabic seconds outside LRI');
  const arCwvCls = TEXT.ar.alertsCwvPoor(TEXT.ar.cwvMetrics.cls, '0.310', '40%');
  assert.ok(arCwvCls.includes(LRI + '0.310' + PDI), 'AR alertsCwvPoor isolates pure-numeric CLS');
  const arOrgDrop = TEXT.ar.alertsOrgDrop('30 ث', '120 ث', '75%');
  assert.ok(!arOrgDrop.includes(LRI + '30 ث' + PDI) && arOrgDrop.includes('(' + LRI + '-75%' + PDI + ')'), 'AR alertsOrgDrop isolates signed percentage');
  assert.equal(TEXT.en.alertsOrgDrop('30 s', '120 s', '75%'), '30 s / 120 s (-75%)');
});

test('Wave 1 hardening: deployBuilds skips zero-open/low-frame shadow builds, surfaces shadowBuilds separately, and resists CWV mean outliers', () => {
  const { SGDashText: TEXT, SG_GAME_INFO: INFO } = loadScripts('insights.js', 'i18n.js', 'names.js');
  const ARABIC = /[\u0600-\u06FF]/;
  const ARABIC_INDIC_DIGITS = /[\u0660-\u0669]/;

  // 1. Reproduce Dec 6 production shadow-build hijack: 48c875d3 (14 sessions, 0 opens, 2 LCP samples)
  // and 0b18e789 (17 sessions, 9 opens, 250 frames) sit between 4398b1da and 89114352.
  const prodKpis = {
    totals: { sessions: 1559, gameOpens: 3729, errors: 1 },
    builds: [
      {
        build: '4398b1da00000001', wire: 3, firstDay: '2026-12-06', lastDay: '2026-12-10',
        sessions: 809, opens: 2230, frames: 500000, loads: 2100, smoothShare: 0.9914, stallShare: 0.0005,
        avgLoadMs: 228, errors: 0, failRate: 0,
        lcpSamples: 600, avgLcpMs: 1855, lcpGoodShare: 0.912, inpSamples: 550, inpGoodShare: 0.845
      },
      {
        build: '48c875d300000002', wire: 3, firstDay: '2026-12-06', lastDay: '2026-12-06',
        sessions: 14, opens: 0, frames: 0, loads: 0, smoothShare: null, stallShare: null,
        avgLoadMs: null, errors: 0, failRate: null,
        lcpSamples: 2, avgLcpMs: 175, lcpGoodShare: 1.0, inpSamples: 0, inpGoodShare: null
      },
      {
        build: '0b18e78900000003', wire: 3, firstDay: '2026-12-05', lastDay: '2026-12-05',
        sessions: 17, opens: 9, frames: 250, loads: 8, smoothShare: 0.90, stallShare: 0.002,
        avgLoadMs: 600, errors: 0, failRate: 0,
        lcpSamples: 4, avgLcpMs: 900, lcpGoodShare: 0.75, inpSamples: 3, inpGoodShare: 0.67
      },
      {
        build: '8911435200000004', wire: 3, firstDay: '2026-12-03', lastDay: '2026-12-06',
        sessions: 719, opens: 1490, frames: 400000, loads: 1400, smoothShare: 0.9894, stallShare: 0.0006,
        avgLoadMs: 242, errors: 1, failRate: 0.0007,
        lcpSamples: 500, avgLcpMs: 1561, lcpGoodShare: 0.912, inpSamples: 480, inpGoodShare: 0.783
      }
    ],
    games: [], levels: [], devices: { cores: [], memory: [], screen: [] }
  };

  const rows = I.deployBuilds(prodKpis);
  assert.equal(rows.length, 4);
  const cur = rows[0], shadow = rows[1], brief = rows[2], prev = rows[3];
  assert.equal(cur.prevBuild, '8911435200000004', 'skips both zero-open shadow build and low-open/low-frame brief deploy');
  assert.equal(cur.shadow, false);
  assert.equal(cur.smoothDelta, 0.002);
  assert.equal(cur.loadDeltaMs, -14);
  assert.equal(cur.inpDelta, 0.062);
  assert.equal(cur.lcpGoodDelta, 0);
  assert.equal(cur.status, 'improved', 'recognizes real INP +6.2pp improvement instead of fabricating +1680ms LCP regression');

  assert.equal(shadow.shadow, true);
  assert.equal(shadow.status, 'shadow');
  assert.equal(shadow.prevBuild, null, 'zero-open shadow build never computes misleading deltas');
  assert.equal(shadow.lcpDeltaMs, null);
  assert.equal(shadow.smoothDelta, null);

  assert.equal(brief.shadow, false);
  assert.equal(brief.prevBuild, '8911435200000004');
  assert.equal(prev.status, 'baseline');

  // fleetHealth separates shadowBuilds from builds and never picks a shadow build as latestDeploy.
  const fh = I.fleetHealth(prodKpis, INFO);
  assert.deepEqual(fh.builds.map(b => b.shortBuild), ['4398b1d', '0b18e78', '8911435']);
  assert.deepEqual(fh.shadowBuilds.map(b => b.shortBuild), ['48c875d']);
  assert.equal(fh.latestDeploy.build, '4398b1da00000001');

  // Even when a zero-open shadow build is the newest entry in kpis.builds, latestDeploy stays on the real deploy.
  const newestShadow = I.fleetHealth({
    ...prodKpis,
    builds: [{ ...prodKpis.builds[1], build: 'ffffffff00000000' }, ...prodKpis.builds]
  }, INFO);
  assert.equal(newestShadow.latestDeploy.build, '4398b1da00000001');
  assert.equal(newestShadow.shadowBuilds.length, 2);

  // 2. Graceful fallback when no older build meets opens>=20 & frames>=500:
  // falls back to an older build with sessions>=10 & opens>0, but NEVER falls back to a zero-open shadow build.
  const fallbackRows = I.deployBuilds({
    builds: [
      { build: 'aaaa000000000003', wire: 3, sessions: 30, opens: 60, frames: 2000, loads: 50, smoothShare: 0.95, avgLoadMs: 300 },
      { build: 'aaaa000000000002', wire: 3, sessions: 14, opens: 0, frames: 0, loads: 0, smoothShare: null, avgLoadMs: null },
      { build: 'aaaa000000000001', wire: 3, sessions: 12, opens: 10, frames: 300, loads: 10, smoothShare: 0.92, avgLoadMs: 350 }
    ]
  });
  assert.equal(fallbackRows[0].prevBuild, 'aaaa000000000001', 'gracefully falls back to low-volume game build instead of zero-open shadow');

  const onlyShadowBefore = I.deployBuilds({
    builds: [
      { build: 'bbbb000000000002', wire: 3, sessions: 40, opens: 80, frames: 2000, loads: 60, smoothShare: 0.96, avgLoadMs: 250, lcpSamples: 30, avgLcpMs: 1200, lcpGoodShare: 0.93 },
      { build: 'bbbb000000000001', wire: 3, sessions: 15, opens: 0, frames: 0, loads: 0, smoothShare: null, avgLoadMs: null, lcpSamples: 2, avgLcpMs: 200, lcpGoodShare: 1.0 }
    ]
  });
  assert.equal(onlyShadowBefore[0].prevBuild, null, 'never falls back to zero-open shadow build');
  assert.equal(onlyShadowBefore[0].status, 'baseline');

  // 3. Idle-tab LCP mean outlier guard: 5 idle-tab 53-60s samples pull avgLcpMs up +800ms
  // while lcpGoodShare stays at 91.2% -> steady (NOT regressed) and zero deployRegressed alerts!
  const outlierCwvKpis = {
    totals: { sessions: 200, gameOpens: 400, errors: 0 },
    builds: [
      {
        build: 'cccc000000000002', wire: 3, sessions: 100, opens: 200, frames: 20000, loads: 150,
        smoothShare: 0.98, avgLoadMs: 240, errors: 0, failRate: 0,
        lcpSamples: 80, avgLcpMs: 2361, lcpGoodShare: 0.912, inpSamples: 70, inpGoodShare: 0.85
      },
      {
        build: 'cccc000000000001', wire: 3, sessions: 100, opens: 200, frames: 20000, loads: 150,
        smoothShare: 0.98, avgLoadMs: 240, errors: 0, failRate: 0,
        lcpSamples: 80, avgLcpMs: 1561, lcpGoodShare: 0.912, inpSamples: 70, inpGoodShare: 0.85
      }
    ],
    games: [], levels: [], devices: { cores: [], memory: [], screen: [] }
  };
  const outlierBuilds = I.deployBuilds(outlierCwvKpis);
  assert.equal(outlierBuilds[0].lcpDeltaMs, 800);
  assert.equal(outlierBuilds[0].lcpGoodDelta, 0);
  assert.equal(outlierBuilds[0].status, 'steady', 'unchanged 91.2% lcpGoodShare prevents false regression from idle-tab mean spike');
  assert.equal(I.activeAlerts(outlierCwvKpis, { info: INFO }).items.some(a => a.kind === 'deployRegressed'), false);

  // Genuine LCP good-share drop (-9.2pp) STILL triggers regressed and Critical deployRegressed alert.
  const realLcpDropKpis = {
    ...outlierCwvKpis,
    builds: [
      { ...outlierCwvKpis.builds[0], lcpGoodShare: 0.82 },
      outlierCwvKpis.builds[1]
    ]
  };
  assert.equal(I.deployBuilds(realLcpDropKpis)[0].status, 'regressed');
  const regAlert = I.activeAlerts(realLcpDropKpis, { info: INFO }).items.find(a => a.kind === 'deployRegressed');
  assert.ok(regAlert && regAlert.severity === 'crit' && regAlert.data.lcpGoodDelta === -0.092);

  // 4. EN/AR i18n RTL hygiene for shadow status and shadowBuildsNote.
  assert.ok(TEXT.en.deployStatus.shadow && ARABIC.test(TEXT.ar.deployStatus.shadow));
  assert.ok(!/[<>≤≥]/.test(TEXT.ar.deployStatus.shadow) && !ARABIC_INDIC_DIGITS.test(TEXT.ar.deployStatus.shadow));
  assert.ok(ARABIC.test(TEXT.ar.shadowBuildsNote('48c875d (14)')));
  assert.ok(!/[<>≤≥]/.test(TEXT.ar.shadowBuildsNote('48c875d (14)')) && !ARABIC_INDIC_DIGITS.test(TEXT.ar.shadowBuildsNote('48c875d (14)')));
});

test('Wave 1 hardening: perfRegressions guards single-PC frame-heavy outliers while keeping genuine fleet-wide regressions alerting', () => {
  const { SG_GAME_INFO: INFO } = loadScripts('names.js');

  // 1. Low-visit frame-heavy outlier (production tank-splat: 12 visits, 19,543 frames, 1 PC 04CB = 8,349 frames @ 86.56%).
  const tankSplatLowVisits = {
    totals: { sessions: 120, gameOpens: 200, errors: 0 },
    games: [
      game('tank-splat', {
        opens: 52, sessions: 40, smooth: 0.985, frames: [19250, 293, 0, 0], loads: 40, loadMs: 70,
        trend: {
          recent: { opens: 10, avgSec: 60, bounce25Rate: 0.2, allOpens: 12, frames: 19543, smoothShare: 0.9422, loads: 10, avgLoadMs: 70, errors: 0, failRate: 0 },
          prior: { opens: 35, avgSec: 60, bounce25Rate: 0.2, allOpens: 40, frames: 45000, smoothShare: 0.9937, loads: 35, avgLoadMs: 68, errors: 0, failRate: 0 }
        }
      })
    ],
    devices: { cores: [], memory: [], screen: [] }
  };
  assert.equal(I.perfRegressions(tankSplatLowVisits).rows.length, 0, 'low-visit (<25) smoothness dip does not fire perfReg');
  assert.equal(I.pcHealth(tankSplatLowVisits).rows[0].flags.includes('perfReg'), false);
  assert.equal(I.activeAlerts(tankSplatLowVisits, { info: INFO }).critCount, 0);

  // 2. High-visit (>=25) game where PC breakdown shows <3 distinct PCs -> suppressed.
  const twoPcOnly = {
    ...tankSplatLowVisits,
    games: [
      game('tank-splat', {
        opens: 80, sessions: 60, smooth: 0.95,
        trend: {
          recent: { opens: 28, avgSec: 60, bounce25Rate: 0.2, allOpens: 30, pcs: 2, frames: 19543, smoothShare: 0.92, loads: 25, avgLoadMs: 70, errors: 0, failRate: 0 },
          prior: { opens: 40, avgSec: 60, bounce25Rate: 0.2, allOpens: 45, pcs: 15, frames: 45000, smoothShare: 0.99, loads: 40, avgLoadMs: 68, errors: 0, failRate: 0 }
        }
      })
    ]
  };
  assert.equal(I.perfRegressions(twoPcOnly).rows.length, 0, '<3 distinct PCs does not fire fleet-wide perfReg');

  // 3. High-visit (>=25) game across 5 PCs where ONE choppy PC (04CB: 8,349/19,543 frames @ 86.56%)
  // accounts for the entire drop while the 4 healthy 16c PCs run at 99.8% -> leave-one-PC-out suppresses false alert!
  const singlePcDominated = {
    ...tankSplatLowVisits,
    games: [
      game('tank-splat', {
        opens: 80, sessions: 60, smooth: 0.96,
        trend: {
          recent: {
            opens: 28, avgSec: 60, bounce25Rate: 0.2, allOpens: 30, pcs: 5, frames: 19543, smoothShare: 0.9415,
            loads: 25, avgLoadMs: 70, errors: 0, failRate: 0,
            pcRows: [
              { p: '04cb4e6d32b6', frames: 8349, smoothShare: 0.8656 },
              { p: '111111111111', frames: 3000, smoothShare: 0.998 },
              { p: '222222222222', frames: 3000, smoothShare: 0.999 },
              { p: '333333333333', frames: 2694, smoothShare: 0.997 },
              { p: '444444444444', frames: 2500, smoothShare: 1.0 }
            ]
          },
          prior: { opens: 40, avgSec: 60, bounce25Rate: 0.2, allOpens: 45, pcs: 18, frames: 45000, smoothShare: 0.9937, loads: 40, avgLoadMs: 68, errors: 0, failRate: 0 }
        }
      })
    ]
  };
  assert.equal(I.perfRegressions(singlePcDominated).rows.length, 0, 'single choppy PC 04CB cannot fire Critical perfReg when other 4 PCs run 99.8% smooth');
  assert.equal(I.activeAlerts(singlePcDominated, { info: INFO }).items.some(a => a.category === 'perfReg'), false);

  // 4. Same single-PC outlier expressed via topPc / maxPcFrameShare / device-tier breakdown is also suppressed.
  const viaTopPc = {
    games: [game('tank-splat', {
      opens: 80, sessions: 60, smooth: 0.96,
      trend: {
        recent: { allOpens: 30, frames: 19543, smoothShare: 0.9415, loads: 25, avgLoadMs: 70, errors: 0, failRate: 0, topPc: { frames: 8349, smoothShare: 0.8656 } },
        prior: { allOpens: 45, frames: 45000, smoothShare: 0.9937, loads: 40, avgLoadMs: 68, errors: 0, failRate: 0 }
      }
    })]
  };
  assert.equal(I.perfRegressions(viaTopPc).rows.length, 0, 'topPc leave-one-out suppresses outlier');

  const viaShare = {
    games: [game('tank-splat', {
      opens: 80, sessions: 60, smooth: 0.96,
      trend: {
        recent: { allOpens: 30, frames: 19543, smoothShare: 0.9415, loads: 25, avgLoadMs: 70, errors: 0, failRate: 0, maxPcFrameShare: 0.427 },
        prior: { allOpens: 45, frames: 45000, smoothShare: 0.9937, loads: 40, avgLoadMs: 68, errors: 0, failRate: 0 }
      }
    })]
  };
  assert.equal(I.perfRegressions(viaShare).rows.length, 0, 'maxPcFrameShare >= 0.35 without smoothWithoutTopPc suppresses outlier');

  const viaDevices = {
    games: [game('tank-splat', {
      opens: 80, sessions: 60, smooth: 0.96,
      trend: {
        recent: { allOpens: 30, frames: 19543, smoothShare: 0.9415, loads: 25, avgLoadMs: 70, errors: 0, failRate: 0 },
        prior: { allOpens: 45, frames: 45000, smoothShare: 0.9937, loads: 40, avgLoadMs: 68, errors: 0, failRate: 0 }
      }
    })]
  };
  const gameDevices = {
    'tank-splat': {
      cores: [
        { value: 8, sessions: 1, opens: 1, frames: 8349, smoothShare: 0.8656 },
        { value: 16, sessions: 25, opens: 29, frames: 11194, smoothShare: 0.998 }
      ]
    }
  };
  assert.equal(I.perfRegressions(viaDevices, { gameDevices }).rows.length, 0, '1-session outlier core tier does not fire perfReg');

  // 5. Genuine fleet-wide regression across >=25 visits and >=3 PCs STILL alerts loudly as Critical!
  const genuineFleetReg = {
    totals: { sessions: 200, gameOpens: 300, errors: 0 },
    games: [
      game('free-kick', {
        opens: 90, sessions: 70, smooth: 0.82,
        trend: {
          recent: {
            opens: 32, avgSec: 70, bounce25Rate: 0.2, allOpens: 35, pcs: 5, frames: 25000, smoothShare: 0.82,
            loads: 30, avgLoadMs: 300, errors: 0, failRate: 0,
            pcRows: [
              { p: 'a1', frames: 5000, smoothShare: 0.80 },
              { p: 'a2', frames: 5000, smoothShare: 0.82 },
              { p: 'a3', frames: 5000, smoothShare: 0.83 },
              { p: 'a4', frames: 5000, smoothShare: 0.81 },
              { p: 'a5', frames: 5000, smoothShare: 0.84 }
            ]
          },
          prior: { opens: 50, avgSec: 75, bounce25Rate: 0.2, allOpens: 55, pcs: 20, frames: 40000, smoothShare: 0.98, loads: 50, avgLoadMs: 280, errors: 0, failRate: 0 }
        }
      })
    ],
    devices: { cores: [], memory: [], screen: [] }
  };
  const pr = I.perfRegressions(genuineFleetReg);
  assert.equal(pr.rows.length, 1);
  assert.equal(pr.rows[0].slug, 'free-kick');
  assert.equal(pr.rows[0].smoothDropped, true);
  assert.equal(I.pcHealth(genuineFleetReg).rows[0].flagLevels.perfReg, 'crit');
  const fleetAlerts = I.activeAlerts(genuineFleetReg, { info: INFO });
  assert.ok(fleetAlerts.items.some(a => a.id === 'perfReg:free-kick' && a.severity === 'crit'), 'genuine fleet-wide regression fires Critical perfReg alert');
});


