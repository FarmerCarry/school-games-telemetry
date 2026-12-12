// The admin API's research reads and the owner's action (the M2.5 spec,
// §F.4): one game's page, the r_stat metrics and the PCs; and recounting every day. Each
// read takes the rolled days from the rollups and the days not rolled yet from the facts,
// through the rollups' own SELECT, as the KPIs do; the part of the rolled days is kept per
// rollup version (rv), the open part per 10-minute slot on Workers (store.mjs keeps them).
// Sessions are anonymous: nothing here is per child, per profile or per age group, and the
// rows of a day add up whatever their a (rollups.mjs). Every answer takes at most 20
// statements, and JavaScript only merges small rows per day, game or PC. Pure apart from
// the store context it is given (adminViews(ctx)).
import { A_KEYS, CWV_COLS, ERR_SUB_COLS, F, IL, LD, METRICS, METRIC_SUMS, ROLLUPS, jsonArray, p95Load, rollupSelect, statK2 } from './rollups.mjs';

const DAY_MS = 86400000;
// A PC is choppy under 90% smooth frames (matched by shownRate, with a 60-frame minimum floor).
const CHOPPY_PCT = 90;
const CHOPPY_MIN_FRAMES = 60;

const utcDay = ms => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => utcDay(Date.parse(day + 'T00:00:00Z') + n * DAY_MS);
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
const dayList = (from, to) => Array.from({ length: Math.max(0, daysBetween(from, to)) }, (_, i) => addDays(from, i));
const round = (x, digits) => { const f = 10 ** digits; return Math.round(x * f) / f; };
const ratio = (a, b) => b ? round(a / b, 4) : null;
const minutes = ms => round(ms / 60000, 1);
const natural = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const json = value => JSON.stringify(value);

/* ------------------------------------------------------------ the SQL */
const IN_JSON = n => `(SELECT value FROM json_each(?${n}))`;
// Every value a can hold (rollups.mjs A_KEYS), so that r_stat and r_game_day rows are found by key.
const A_LIST = `(${A_KEYS.map(a => `'${a}'`).join(', ')})`;
// Where a read finds a rollup's rows: the rolled days ?1..?2 of its table (or the days of the
// JSON list ?1, so that a key after the day is found by seeking), or over the days not rolled
// yet (the UTC seconds [?1, ?2)) the rollup's own SELECT over the facts.
const source = (table, alias, scope, list = false) => scope
  ? { from: `(${rollupSelect(table, scope)}) ${alias}`, days: 'true' }
  : { from: `${table} ${alias}`, days: list ? `${alias}.day IN ${IN_JSON(1)}` : `${alias}.day BETWEEN ?1 AND ?2` };
const sums = (alias, columns) => columns.map(c => `TOTAL(${alias}.${c}) AS ${c}`).join(', ');
const intSums = (alias, columns) => columns.map(c => `CAST(TOTAL(${alias}.${c}) AS INTEGER) AS ${c}`).join(', ');

// One game (?3) over the rolled days of the list ?1 (or the open days): minutes and opens per
// day; r_stat rows (the metrics ?4); and the flows into it from every game, found by key (from
// the session's start, and from each game played on that day). Each as one JSON text of
// arrays (the Worker parses one string, and makes no object per row).
const asArrays = (text, columns) => `SELECT json_group_array(json_array(${columns.join(', ')})) AS rows FROM (${text})`;
const asJsonRows = (text, columns) => `SELECT json_group_array(${jsonArray(columns)}) AS rows FROM (${text})`;
const GAME_DAYS = src => asArrays(`SELECT x.day AS day, TOTAL(x.engaged_ms) AS ms, TOTAL(x.opens) AS opens, ` +
  `TOTAL(x.f0) AS f0, TOTAL(x.f0 + x.f1 + x.f2 + x.f3) AS f_all, TOTAL(x.f3) AS f3, ` +
  `TOTAL(x.loads) AS loads, TOTAL(x.load_ms) AS load_ms, ` +
  `TOTAL(x.error_t) AS et, TOTAL(x.error_x) AS ex, TOTAL(x.error_l) AS el, ` +
  `TOTAL(x.ld0) AS ld0, TOTAL(x.ld1) AS ld1, TOTAL(x.ld2) AS ld2, TOTAL(x.ld3) AS ld3, TOTAL(x.ld4) AS ld4, ` +
  `TOTAL(x.err_webgl) AS ew, TOTAL(x.err_script) AS es, TOTAL(x.err_boot) AS eb FROM ${src.from} ` +
  `WHERE ${src.days} AND x.a IN ${A_LIST} AND x.slug = ?3 GROUP BY 1`,
  ['day', 'ms', 'opens', 'f0', 'f_all', 'f3', 'loads', 'load_ms', 'et', 'ex', 'el', 'ld0', 'ld1', 'ld2', 'ld3', 'ld4', 'ew', 'es', 'eb']);
const STAT_SUMS = ROLLUPS.r_stat.sums;
const GAME_METRICS = METRICS.filter(m => !['hour', 'sesslen', 'games'].includes(m));
const STAT_ROWS = (keys, where, sums = STAT_SUMS) => `SELECT json_group_array(json_array(${[...keys, ...sums].join(', ')})) AS rows FROM (` +
  `SELECT ${keys.map(c => c === 'k2' ? `${statK2('x')} AS k2` : `x.${c} AS ${c}`).join(', ')}, ${sums.map(c => `SUM(x.${c}) AS ${c}`).join(', ')} FROM r_stat x ` +
  `WHERE ${where} GROUP BY ${keys.map((_, i) => i + 1).join(', ')} ORDER BY ${keys.map((_, i) => i + 1).join(', ')})`;
const GAME_STATS = STAT_ROWS(['metric', 'k1', 'k2'], `x.day IN ${IN_JSON(1)} AND x.a IN ${A_LIST} AND x.metric IN ${IN_JSON(4)} AND x.slug = ?3`);
const FLOW_FROM = `SELECT DISTINCT g.day AS day, g.slug AS slug FROM r_game_day g WHERE g.day IN ${IN_JSON(1)} AND g.a IN ${A_LIST} ` +
  "UNION SELECT d.value, '' FROM json_each(?1) d";
const GAME_FLOWS_IN = 'SELECT json_group_array(json_array("from", n)) AS rows FROM (SELECT x.slug AS "from", SUM(x.n) AS n ' +
  `FROM (${FLOW_FROM}) f JOIN r_stat x ON x.day = f.day AND x.a IN ${A_LIST} AND x.metric = 'flow' AND x.slug = f.slug AND x.k1 = ?3 AND x.k2 = '' ` +
  'GROUP BY 1 ORDER BY 1)';

const DEFAULT_KEPT_SQL_MAX = 1800000;
// Single-evaluation kpi_cache guard: LIMIT 1 prevents SQLite from pushing LENGTH() down and
// running the inner aggregate twice, while LENGTH(CAST(val AS BLOB)) enforces D1's 2 MB cell cap.
const keptSqlInsert = (keySlot, rvSlot, expr, maxBytes = DEFAULT_KEPT_SQL_MAX) =>
  `INSERT INTO kpi_cache (key, made, rows) SELECT ${keySlot}, ${rvSlot}, val FROM (` +
  `SELECT ${expr} AS val WHERE NOT EXISTS (SELECT 1 FROM kpi_cache WHERE key = ${keySlot}) LIMIT 1` +
  `) WHERE LENGTH(CAST(val AS BLOB)) <= ${maxBytes}`;

// The r_stat metrics ?2 (a JSON array) over the rolled days of the list ?1, all games or
// the game ?3: only the sums those metrics have, made and kept in kpi_cache by SQL (key ?4,
// rv ?5) unless kept already or over maxBytes, then read back.
const statsDirect = (one, sums) => STAT_ROWS(['metric', 'slug', 'k1', 'k2'],
  `x.day IN ${IN_JSON(1)} AND x.a IN ${A_LIST} AND x.metric IN ${IN_JSON(2)}${one ? ' AND x.slug = ?3' : ''}`, sums);
const statsKept = (one, sums, maxBytes = DEFAULT_KEPT_SQL_MAX) =>
  keptSqlInsert('?4', '?5', `(${statsDirect(one, sums)})`, maxBytes);

// PCs (not '' : v2 and unknown PCs) over the rolled days ?1..?2 (or the open days) as compact
// positional JSON arrays (23/32 args) so SQL caches them in kpi_cache in RTT 1; the PCs' own rows
// (?1, a JSON array of codes) and dominant active build run together in RTT 2.
const PC_SUMS = ['sessions', 'engaged_ms', 'opens', 'loads', 'load_ms', 'errors', 'f0', 'f1', 'f2', 'f3',
  'il0', 'il1', 'il2', 'il3', 'il4', 'il5', ...LD];
const PC_COLS = ['p', 'days', ...PC_SUMS];
const PC_AT = Object.fromEntries(PC_COLS.map((c, i) => [c, i]));
const PC_LD = LD.map(c => PC_AT[c]);
const PC_DAYS_JSON = src => asArrays(
  `SELECT x.p AS p, COUNT(*) AS days, ${sums('x', PC_SUMS)} FROM ${src.from} WHERE ${src.days} AND x.p <> '' GROUP BY 1`,
  PC_COLS);
const PC_INFO = L => `SELECT p, z, k, cores, mem, screen, date(${L('first_s')}, 'unixepoch') AS first_day, ` +
  `date(${L('last_s')}, 'unixepoch') AS last_day FROM st_pcs WHERE p IN ${IN_JSON(1)}`;
const PC_BUILD = `SELECT k FROM st_pcs WHERE p IN ${IN_JSON(1)} AND last_s >= ?2 AND k <> '' GROUP BY k ORDER BY COUNT(*) DESC, MAX(last_s) DESC, k LIMIT 1`;

// On-demand per-game device-tier & Light Mode breakdown (GET /v1/admin/game?slug=...&by=device):
// uses st_sessions_time index seek + st_visits PK seek (zero table scans), clamped to <= 30 days.
const GAME_DEVICE_MAX_DAYS = 30;
const GAME_DEVICE_COLS = ['cores', 'mem', 'screen', 'light', 'sessions', 'opens', 'f0', 'f1', 'f2', 'f3',
  'il_slow', 'il_all', 'loads', 'load_ms', ...LD, 'errors', 'err_webgl'];
const GD = Object.fromEntries(GAME_DEVICE_COLS.map((c, i) => [c, i]));
const GD_LD = LD.map(c => GD[c]);
const GAME_DEVICES_SQL = asArrays(
  'SELECT s.cores AS cores, s.mem AS mem, s.screen AS screen, IFNULL(s.gfx_light, 0) AS light, ' +
  'COUNT(DISTINCT v.sid) AS sessions, CAST(TOTAL(v.t_open IS NOT NULL) AS INTEGER) AS opens, ' +
  'CAST(TOTAL(v.f0) AS INTEGER) AS f0, CAST(TOTAL(v.f1) AS INTEGER) AS f1, CAST(TOTAL(v.f2) AS INTEGER) AS f2, CAST(TOTAL(v.f3) AS INTEGER) AS f3, ' +
  'CAST(TOTAL(IFNULL(v.il4, 0) + IFNULL(v.il5, 0)) AS INTEGER) AS il_slow, ' +
  'CAST(TOTAL(IFNULL(v.il0, 0) + IFNULL(v.il1, 0) + IFNULL(v.il2, 0) + IFNULL(v.il3, 0) + IFNULL(v.il4, 0) + IFNULL(v.il5, 0)) AS INTEGER) AS il_all, ' +
  'CAST(TOTAL(v.load_ms IS NOT NULL) AS INTEGER) AS loads, CAST(TOTAL(v.load_ms) AS INTEGER) AS load_ms, ' +
  'CAST(TOTAL(v.load_ms < 250) AS INTEGER) AS ld0, CAST(TOTAL(v.load_ms >= 250 AND v.load_ms < 500) AS INTEGER) AS ld1, ' +
  'CAST(TOTAL(v.load_ms >= 500 AND v.load_ms < 1000) AS INTEGER) AS ld2, CAST(TOTAL(v.load_ms >= 1000 AND v.load_ms < 2500) AS INTEGER) AS ld3, ' +
  'CAST(TOTAL(v.load_ms >= 2500) AS INTEGER) AS ld4, ' +
  "CAST(TOTAL(v.err IS NOT NULL) AS INTEGER) AS errors, CAST(TOTAL(v.err_sub = 'webgl') AS INTEGER) AS err_webgl " +
  'FROM st_sessions s JOIN st_visits v ON v.sid = s.id WHERE s.start_s >= ?1 AND s.start_s < ?2 AND v.slug = ?3 GROUP BY 1, 2, 3, 4',
  GAME_DEVICE_COLS);

// Per-deploy build drilldown (/v1/admin/build) & release provenance (/v1/admin/releases).
// All build rows come back as compact positional JSON arrays (keeping kpi_cache writes in SQL
// so Worker CPU stays well below the 10 ms ceiling even across 64 games).
const BUILD_FIRST_S = 'COALESCE((SELECT MIN(b2.first_s) FROM r_build_day b2 WHERE b2.k = g.k AND b2.first_s > 0), ' +
  '(SELECT MIN(s2.start_s) FROM st_sessions s2 WHERE s2.k = g.k))';
const BUILD_CANDIDATES = src => asArrays(
  `SELECT g.k AS k, g.wire AS wire, ${BUILD_FIRST_S} AS first_start_s, g.max_start_s AS max_start_s, g.sessions AS sessions, g.opens AS opens, g.frames AS frames ` +
  `FROM (SELECT x.k AS k, MAX(x.wire) AS wire, MAX(x.last_s) AS max_start_s, CAST(TOTAL(x.sessions) AS INTEGER) AS sessions, ` +
  `CAST(TOTAL(x.opens) AS INTEGER) AS opens, CAST(TOTAL(x.f0 + x.f1 + x.f2 + x.f3) AS INTEGER) AS frames FROM ${src.from} WHERE ${src.days} GROUP BY x.k) g`,
  ['k', 'wire', 'first_start_s', 'max_start_s', 'sessions', 'opens', 'frames']);
const BUILD_DAY_SUMS = ['sessions', 'engaged_ms', 'opens', 'loads', 'load_ms', ...LD, ...F, ...IL,
  'errors', 'error_t', 'error_x', 'error_l', ...ERR_SUB_COLS, ...CWV_COLS];
const BUILD_SUMMARY_COLS = ['k', 'wire', 'first_day', 'last_day', ...BUILD_DAY_SUMS];
const BS = Object.fromEntries(BUILD_SUMMARY_COLS.map((c, i) => [c, i]));
const BS_LD = LD.map(c => BS[c]);
const BUILD_SUMMARY = src => asJsonRows(
  `SELECT x.k AS k, MAX(x.wire) AS wire, MIN(x.day) AS first_day, MAX(x.day) AS last_day, ${intSums('x', BUILD_DAY_SUMS)} ` +
  `FROM ${src.from} WHERE ${src.days} AND x.k IN ${IN_JSON(3)} GROUP BY x.k`,
  BUILD_SUMMARY_COLS);
const BUILD_GAME_SUMS = ['sessions', 'opens', 'engaged_ms', 'loads', 'load_ms', ...LD, ...F, ...IL,
  'error_t', 'error_x', 'error_l', ...ERR_SUB_COLS];
const BUILD_GAME_COLS = ['k', 'slug', ...BUILD_GAME_SUMS];
const BG = Object.fromEntries(BUILD_GAME_COLS.map((c, i) => [c, i]));
const BG_LD = LD.map(c => BG[c]);
const BUILD_GAMES = src => asJsonRows(
  `SELECT x.k AS k, x.slug AS slug, ${intSums('x', BUILD_GAME_SUMS)} ` +
  `FROM ${src.from} WHERE ${src.days} AND x.k IN ${IN_JSON(3)} GROUP BY x.k, x.slug`,
  BUILD_GAME_COLS);
const RELEASES_ALL = 'SELECT k, commit_sha, ref, title, deployed_at, games_added, pr_url FROM releases ORDER BY deployed_at DESC, k ASC LIMIT 200';
const RELEASES_BY_K = `SELECT k, commit_sha, ref, title, deployed_at, games_added, pr_url FROM releases WHERE k IN ${IN_JSON(1)}`;
const RELEASE_UPSERT = 'INSERT INTO releases (k, commit_sha, ref, title, deployed_at, games_added, pr_url) ' +
  'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (k) DO UPDATE SET ' +
  'commit_sha = excluded.commit_sha, ref = excluded.ref, title = excluded.title, deployed_at = excluded.deployed_at, ' +
  'games_added = excluded.games_added, pr_url = excluded.pr_url ' +
  'WHERE (commit_sha, ref, title, deployed_at, games_added, pr_url) IS NOT ' +
  '(excluded.commit_sha, excluded.ref, excluded.title, excluded.deployed_at, excluded.games_added, excluded.pr_url)';
const RELEASE_INVALIDATE = [
  "UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rv'",
  'DELETE FROM kpi_cache'
];

// Recount: every rolled day since facts_since (and not trimmed) waits for a recount (dirty
// 3: a diff re-roll, which writes only the rows that changed, so a recount costs a few
// hundred rows a day, not the day's every row twice), unless it already waits for a full
// re-roll; then the days waiting.
const RECOUNT = ["UPDATE roll_days SET dirty = 3 WHERE day >= (SELECT MAX(value) FROM settings WHERE key IN ('facts_since', 'trimmed_before')) AND dirty < 2",
  "INSERT INTO settings (key, value) VALUES ('rebuild', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  "SELECT COUNT(*) AS n FROM roll_days WHERE dirty > 0 AND day >= (SELECT value FROM settings WHERE key = 'facts_since')"];

// A value that is already JSON text: the handler writes it into the answer as it is (an
// answer that is a JsonText is sent as it is). SENT: the JSON text of a whole answer object,
// made with it.
export class JsonText {
  constructor(text) { this.text = text; }
}
export const SENT = Symbol('sent');

/* ------------------------------------------------------------ the views */
// ctx: the store's helpers (store.mjs): sql, bound, run, ensure, conf (the settings as last
// read), spans (rolled and open days of a period), wide (the school's clock over every
// stored second), partKeys, lookup and keepParts (kept parts of answers), clock and
// renewed() (after statements that forget kept parts ran).
export function adminViews(ctx) {
  const { sql, bound, run, ensure, spans, wide, partKeys, lookup, keepParts } = ctx;
  const keptSqlMax = ctx.keptSqlMax ?? DEFAULT_KEPT_SQL_MAX;

  // Runs the tasks ([statement, take(result)]) in one batch.
  async function perform(tasks, now, options) {
    if (!tasks.length) return;
    const results = await run(tasks.map(([statement]) => statement), now, options);
    results.forEach((result, i) => tasks[i][1](result));
  }
  // Kept parts of an answer: the closed and open part found.
  async function kept(keys, now) {
    const { found } = await lookup([keys.closed, keys.open], now);
    return { closed: keys.closed && found.get(keys.closed.key), open: keys.open && found.get(keys.open.key) };
  }
  const range = (from, to) => ({ from, to, days: daysBetween(from, to) });
  const answer = (now, fields) => ({ v: 1, ...fields, clock: ctx.clock(now) });

  // Resolves SQL-cached parts from a batch result, falling back to direct uncached SQL if an
  // oversized (> keptSqlMax) payload skipped kpi_cache to respect D1's 2 MB cell cap.
  async function resolveParts(results, made, fallbackSql, now) {
    const missing = [], texts = [];
    for (const m of made) {
      const rows = results[m.at].results[0]?.rows;
      if (rows !== undefined) texts.push([m.which, m.entry, rows]);
      else missing.push(m);
    }
    if (missing.length) {
      const fb = await run(missing.map(m => bound(fallbackSql(m), m.values)), now);
      missing.forEach((m, i) => texts.push([m.which, null, fb[i].results[0].rows]));
    }
    const cacheable = texts.filter(([, entry]) => entry).map(([, entry, rows]) => [entry, rows]);
    if (cacheable.length) await keepParts(cacheable, now, { here: true });
    return texts;
  }

  // GET /v1/admin/game?slug: one game's page: minutes and opens per day, its r_stat rows over
  // the rolled days, and the games before and after it. A game's part over the rolled days
  // (scope null: with its r_stat rows and flows) or a scope's facts: one statement that
  // makes and keeps it in kpi_cache (key ?5, rv ?6) unless kept already or over keptSqlMax,
  // as the JSON text of its lists, so it never passes through the Worker on its way in.
  const gameMade = new Map();
  function gamePart(scope, keep) {
    const key = [scope ? scope.day : '', keep].join(' ');
    let text = gameMade.get(key);
    if (!text) {
      if (gameMade.size >= 16) gameMade.clear();
      const lists = [['days', GAME_DAYS(source('r_game_day', 'x', scope, true))], ...(scope ? [] : [['stats', GAME_STATS], ['flowsIn', GAME_FLOWS_IN]])];
      const part = 'json_object(' + lists.map(([name, list]) => `'${name}', json((${list}))`).join(', ') + ')';
      gameMade.set(key, text = keep ? keptSqlInsert('?5', '?6', part, keptSqlMax) : `SELECT ${part} AS rows`);
    }
    return text;
  }
  async function game({ slug, from, to }, now = Date.now()) {
    await ensure(now);
    const period = spans(from, to, now), keys = partKeys(['game', slug, from, to], period.rolled, period.open, now, { raw: true });
    let { closed, open } = await kept(keys, now);
    const metrics = json(GAME_METRICS), rolledDays = period.rolled ? json(dayList(...period.rolled)) : '[]';
    // A part is the JSON text of its lists, made (and kept) by SQL, parsed when used.
    const work = [], made = [];
    const make = (scope, entry, which) => {
      const values = [...(scope ? period.bounds : [rolledDays, null]), slug, metrics, entry?.key ?? '', ctx.conf().rv];
      work.push(bound(gamePart(scope, !!entry), values));
      if (entry) work.push(bound('SELECT rows FROM kpi_cache WHERE key = ?1', [entry.key]));
      made.push({ which, scope, entry, values, at: work.length - 1 });
    };
    if (period.rolled && !closed) make(null, keys.closed, 'closed');
    if (period.open && !open) make(period.scope, keys.open, 'open');
    if (work.length) {
      const results = await run(work, now);
      for (const [which, , rows] of await resolveParts(results, made, m => gamePart(m.scope, false), now)) {
        if (which === 'closed') closed = rows; else open = rows;
      }
    }
    const parts = [closed, open].filter(Boolean).map(part => JSON.parse(part)), closedPart = closed ? parts[0] : null;
    const byDay = new Map(), totalLd = [0, 0, 0, 0, 0], totalSubs = { webgl: 0, script: 0, boot: 0 };
    for (const [day, ms, opens, f0 = 0, fAll = 0, f3 = 0, loads = 0, loadMs = 0, et = 0, ex = 0, el = 0,
      ld0 = 0, ld1 = 0, ld2 = 0, ld3 = 0, ld4 = 0, ew = 0, es = 0, eb = 0] of parts.flatMap(part => part.days || [])) {
      const d = byDay.get(day) || byDay.set(day, { ms: 0, opens: 0, f0: 0, fAll: 0, f3: 0, loads: 0, loadMs: 0, et: 0, ex: 0, el: 0,
        ld: [0, 0, 0, 0, 0], ew: 0, es: 0, eb: 0 }).get(day);
      d.ms += ms; d.opens += opens; d.f0 += f0; d.fAll += fAll; d.f3 += f3;
      d.loads += loads; d.loadMs += loadMs; d.et += et; d.ex += ex; d.el += el;
      d.ld[0] += ld0; d.ld[1] += ld1; d.ld[2] += ld2; d.ld[3] += ld3; d.ld[4] += ld4;
      d.ew += ew; d.es += es; d.eb += eb;
      totalLd[0] += ld0; totalLd[1] += ld1; totalLd[2] += ld2; totalLd[3] += ld3; totalLd[4] += ld4;
      totalSubs.webgl += ew; totalSubs.script += es; totalSubs.boot += eb;
    }
    const stats = closedPart?.stats || [], flowsOut = new Map();
    for (const row of stats) if (row[0] === 'flow') flowsOut.set(row[1], (flowsOut.get(row[1]) || 0) + row[3]);
    const flowsIn = new Map();
    for (const [from, n] of closedPart?.flowsIn || []) flowsIn.set(from, (flowsIn.get(from) || 0) + n);
    const top = (map, name) => [...map].sort((a, b) => b[1] - a[1] || natural(a[0], b[0])).map(([key, n]) => ({ [name]: key, n }));
    const days = dayList(from, to);
    const totalP95 = p95Load(totalLd);
    return answer(now, {
      slug, range: range(from, to),
      loadBuckets: totalLd, p95LoadMs: totalP95.ms, p95LoadOpen: totalP95.open, errorSubs: totalSubs,
      daily: days.map(day => { const d = byDay.get(day) || { ms: 0, opens: 0 }; return { day, minutes: minutes(d.ms), opens: d.opens }; }),
      perfDaily: days.map(day => {
        const d = byDay.get(day);
        if (!d) return { day, opens: 0, smoothShare: null, stallShare: null, frames: 0, avgLoadMs: null, loads: 0,
          loadBuckets: [0, 0, 0, 0, 0], p95LoadMs: null, p95LoadOpen: false, errors: { t: 0, x: 0, l: 0 }, errorSubs: { webgl: 0, script: 0, boot: 0 } };
        const dayP95 = p95Load(d.ld);
        return {
          day, opens: d.opens, smoothShare: ratio(d.f0, d.fAll), stallShare: ratio(d.f3, d.fAll), frames: d.fAll,
          avgLoadMs: d.loads ? Math.round(d.loadMs / d.loads) : null, loads: d.loads,
          loadBuckets: d.ld, p95LoadMs: dayP95.ms, p95LoadOpen: dayP95.open,
          errors: { t: d.et, x: d.ex, l: d.el }, errorSubs: { webgl: d.ew, script: d.es, boot: d.eb }
        };
      }),
      stats: { columns: ['metric', 'k1', 'k2', ...STAT_SUMS], rows: stats },
      flowsIn: top(flowsIn, 'from'), flowsOut: top(flowsOut, 'to')
    });
  }

  // GET /v1/admin/game?slug=...&by=device: on-demand per-game device-tier & Light Mode breakdown,
  // clamped to <= 30 days of raw session facts (and >= factsSince) with SQL-side kpi_cache.
  const GAME_DEVICES_KEPT = keptSqlInsert('?4', '?5', `(${GAME_DEVICES_SQL})`, keptSqlMax);
  async function gameDevices({ slug, from, to }, now = Date.now()) {
    await ensure(now);
    const factsSince = ctx.conf().factsSince || '';
    const clampFrom = addDays(to, -(GAME_DEVICE_MAX_DAYS - 1));
    let devFrom = from > clampFrom ? from : clampFrom;
    if (factsSince && devFrom < factsSince) devFrom = factsSince;
    if (devFrom > to) {
      return answer(now, {
        slug, range: range(from, to), devicesRange: null,
        devices: { cores: [], memory: [], screen: [], lightMode: [] }
      });
    }
    const period = spans(devFrom, to, now);
    const keys = partKeys(['game-device', slug, devFrom, to], period.rolled, period.open, now, { raw: true });
    let closed = keys.closed && ctx.keptHere(keys.closed.key, now);
    let open = keys.open && ctx.keptHere(keys.open.key, now);
    const work = [], made = [];
    const make = (bounds, entry, which) => {
      const values = [bounds[0], bounds[1], slug, entry?.key ?? '', ctx.conf().rv];
      work.push(bound(entry ? GAME_DEVICES_KEPT : GAME_DEVICES_SQL, values));
      if (entry) work.push(bound('SELECT rows FROM kpi_cache WHERE key = ?1', [entry.key]));
      made.push({ which, entry, values, at: work.length - 1 });
    };
    if (period.rolled && !closed) {
      const rolledBounds = [ctx.bounds(period.rolled[0]).lo, ctx.bounds(period.rolled[1]).hi];
      make(rolledBounds, keys.closed, 'closed');
    }
    if (period.open && !open) make(period.bounds, keys.open, 'open');
    if (work.length) {
      const results = await run(work, now);
      for (const [which, , rows] of await resolveParts(results, made, () => GAME_DEVICES_SQL, now)) {
        if (which === 'closed') closed = rows; else open = rows;
      }
    }
    const rawRows = [closed, open].filter(Boolean).flatMap(part => JSON.parse(part));
    const dims = [[GD.cores, 'cores'], [GD.mem, 'memory'], [GD.screen, 'screen'], [GD.light, 'lightMode']];
    const devices = {};
    for (const [colIdx, name] of dims) {
      const byVal = new Map();
      for (const row of rawRows) {
        const key = row[colIdx];
        let into = byVal.get(key);
        if (!into) byVal.set(key, into = row.slice(4));
        else for (let i = 4; i < GAME_DEVICE_COLS.length; i++) into[i - 4] += row[i];
      }
      devices[name] = [...byVal.keys()].sort((a, b) => a - b).map(value => {
        const v = byVal.get(value);
        const sessions = v[GD.sessions - 4], opens = v[GD.opens - 4];
        const f0 = v[GD.f0 - 4], f1 = v[GD.f1 - 4], f2 = v[GD.f2 - 4], f3 = v[GD.f3 - 4], frames = f0 + f1 + f2 + f3;
        const ilSlow = v[GD.il_slow - 4], inputs = v[GD.il_all - 4];
        const loads = v[GD.loads - 4], loadMs = v[GD.load_ms - 4];
        const loadBuckets = GD_LD.map(idx => v[idx - 4]), p95 = p95Load(loadBuckets);
        const errors = v[GD.errors - 4], webglErrors = v[GD.err_webgl - 4];
        return {
          value, sessions, opens, frames,
          smoothShare: ratio(f0, frames), stallShare: ratio(f3, frames),
          loads, avgLoadMs: loads ? Math.round(loadMs / loads) : null,
          loadBuckets, p95LoadMs: p95.ms, p95LoadOpen: p95.open,
          slowInputShare: ratio(ilSlow, inputs), inputs,
          errors, webglErrors, failRate: ratio(errors, opens)
        };
      });
    }
    return answer(now, {
      slug, range: range(from, to),
      devicesRange: { from: devFrom, to, days: daysBetween(devFrom, to), clamped: devFrom > from },
      devices
    });
  }

  // GET /v1/admin/stats: r_stat rows of the metrics over the rolled days of the period
  // (up to last night), summed over its days; every game, or one.
  async function stats({ from, to, metrics, slug = null }, now = Date.now()) {
    await ensure(now);
    // The rows stay one JSON text, from SQL to kpi_cache to the answer: an answer of every
    // metric over months has thousands of rows, too many to parse and write again in 10 ms.
    // Its columns: the keys and the sums the metrics have.
    const sums = STAT_SUMS.filter(c => metrics.some(metric => METRIC_SUMS[metric].includes(c)));
    const period = spans(from, to, now), keys = partKeys(['stats', from, to, metrics.join(','), slug], period.rolled, null, now, { raw: true });
    let closed = keys.closed && ctx.keptHere(keys.closed.key, now);
    if (keys.closed && !closed) {
      const values = [json(dayList(...period.rolled)), json(metrics), slug, keys.closed.key, ctx.conf().rv];
      const results = await run([bound(statsKept(!!slug, sums, keptSqlMax), values), bound('SELECT rows FROM kpi_cache WHERE key = ?1', [keys.closed.key])], now);
      closed = results[1].results[0]?.rows;
      if (closed === undefined) {
        // Oversized (> keptSqlMax): skipped kpi_cache; read directly without caching.
        const [direct] = await run([bound(statsDirect(!!slug, sums), values)], now);
        closed = direct.results[0].rows;
      } else {
        await keepParts([[keys.closed, closed]], now, { here: true });
      }
    }
    return answer(now, { range: { ...range(from, to), rolledThrough: ctx.conf().rolledThrough }, metrics, slug,
      columns: ['metric', 'slug', 'k1', 'k2', ...sums], rows: new JsonText(closed || '[]') });
  }

  // GET /v1/admin/pcs: every PC with a code that played in the period: days, sessions,
  // minutes, picture smoothness, loading, slow responses, failures; its zone, hardware,
  // sample counts, build and flags. Collapsed to <= 2 D1 RTTs (SQL-cached RTT 1 + info/build RTT 2).
  const pcsMade = new Map();
  function pcsPart(scope, keep) {
    const key = [scope ? scope.day : '', keep].join(' ');
    let text = pcsMade.get(key);
    if (!text) {
      if (pcsMade.size >= 16) pcsMade.clear();
      const part = `(${PC_DAYS_JSON(source('r_pc_day', 'x', scope))})`;
      pcsMade.set(key, text = keep ? keptSqlInsert('?3', '?4', part, keptSqlMax) : `SELECT ${part} AS rows`);
    }
    return text;
  }
  async function pcs({ from, to }, now = Date.now()) {
    await ensure(now);
    const period = spans(from, to, now), keys = partKeys(['pcs', from, to], period.rolled, period.open, now, { raw: true });
    let closed = keys.closed && ctx.keptHere(keys.closed.key, now);
    let open = keys.open && ctx.keptHere(keys.open.key, now);
    // RTT 1: fetch or build & SQL-cache rolled and open parts in a single D1 batch.
    const work = [], made = [];
    const make = (scope, entry, which) => {
      const values = [...(scope ? period.bounds : period.rolled), entry?.key ?? '', ctx.conf().rv];
      work.push(bound(pcsPart(scope, !!entry), values));
      if (entry) work.push(bound('SELECT rows FROM kpi_cache WHERE key = ?1', [entry.key]));
      made.push({ which, scope, entry, values, at: work.length - 1 });
    };
    if (period.rolled && !closed) make(null, keys.closed, 'closed');
    if (period.open && !open) make(period.scope, keys.open, 'open');
    if (work.length) {
      const results = await run(work, now);
      for (const [which, , rows] of await resolveParts(results, made, m => pcsPart(m.scope, false), now)) {
        if (which === 'closed') closed = rows; else open = rows;
      }
    }
    const by = new Map();
    for (const part of [closed, open].filter(Boolean)) {
      for (const row of JSON.parse(part)) {
        const p = row[0], into = by.get(p);
        if (!into) { by.set(p, row.slice()); continue; }
        for (let i = 1; i < PC_COLS.length; i++) into[i] += row[i];
      }
    }
    // RTT 2: PC hardware/zone metadata and dominant active build in a single D1 batch.
    const info = new Map();
    let build = null;
    if (by.size) {
      const lo = ctx.bounds(from).lo, activePcs = json([...by.keys()]);
      await perform([[bound(PC_INFO(wide(now).local), [activePcs]), r => { for (const row of r.results) info.set(row.p, row); }],
        [bound(PC_BUILD, [activePcs, lo]), r => { build = r.results[0]?.k ?? null; }]], now);
    }
    return answer(now, {
      range: range(from, to),
      pcs: [...by.values()].sort((a, b) => natural(a[0], b[0])).map(x => {
        const p = x[PC_AT.p], pc = info.get(p) || {};
        const f0 = x[PC_AT.f0], f3 = x[PC_AT.f3], frames = f0 + x[PC_AT.f1] + x[PC_AT.f2] + f3;
        const ilSlow = x[PC_AT.il4] + x[PC_AT.il5];
        const il = x[PC_AT.il0] + x[PC_AT.il1] + x[PC_AT.il2] + x[PC_AT.il3] + ilSlow;
        const loadBuckets = PC_LD.map(idx => x[idx] || 0), p95 = p95Load(loadBuckets);
        const loads = x[PC_AT.loads], smoothShare = ratio(f0, frames), flags = [];
        if (smoothShare !== null && frames >= CHOPPY_MIN_FRAMES && Math.round(smoothShare * 100) < CHOPPY_PCT) flags.push('choppy');
        if (build && pc.k && pc.k !== build) flags.push('old');
        return { p, label: p.slice(0, 4).toUpperCase(), firstDay: pc.first_day ?? null, lastDay: pc.last_day ?? null, days: x[PC_AT.days],
          sessions: x[PC_AT.sessions], minutes: minutes(x[PC_AT.engaged_ms]), smoothShare,
          stallShare: ratio(f3, frames), avgLoadMs: loads ? Math.round(x[PC_AT.load_ms] / loads) : null,
          loadBuckets, p95LoadMs: p95.ms, p95LoadOpen: p95.open, slowInputShare: ratio(ilSlow, il),
          errors: x[PC_AT.errors], z: pc.z ?? '', build: pc.k ?? '',
          cores: pc.cores ?? null, mem: pc.mem ?? null, screen: pc.screen ?? null,
          frames, loads, inputs: il, flags };
      })
    });
  }

  const releaseOf = (r, withK = false) => r ? {
    ...(withK ? { k: r.k } : {}),
    commitSha: r.commit_sha, ref: r.ref, title: r.title, deployedAt: r.deployed_at,
    gamesAdded: r.games_added ? r.games_added.split(',') : [], prUrl: r.pr_url
  } : null;

  const flatSummary = row => row.length === 2 && Array.isArray(row[0]) ? row[0].concat(row[1]) : row;

  function formatBuildSummary(k, x) {
    if (!x) return null;
    const frames = x[BS.f0] + x[BS.f1] + x[BS.f2] + x[BS.f3];
    const inputs = x[BS.il0] + x[BS.il1] + x[BS.il2] + x[BS.il3] + x[BS.il4] + x[BS.il5];
    const loadBuckets = [x[BS_LD[0]], x[BS_LD[1]], x[BS_LD[2]], x[BS_LD[3]], x[BS_LD[4]]], p95 = p95Load(loadBuckets);
    const et = x[BS.error_t], ex = x[BS.error_x], el = x[BS.error_l], errTotal = et + ex + el;
    const cwvN = x[BS.cwv_n], inpN = x[BS.inp_n], clsN = x[BS.cls_n], fcpN = x[BS.fcp_n], lightSessions = x[BS.light_sessions];
    const hasPw = cwvN > 0 || inpN > 0 || clsN > 0 || fcpN > 0 || lightSessions > 0;
    const loads = x[BS.loads], opens = x[BS.opens], sessions = x[BS.sessions];
    return {
      build: k, wire: x[BS.wire], firstDay: x[BS.first_day], lastDay: x[BS.last_day],
      sessions, engagedMinutes: minutes(x[BS.engaged_ms]), opens,
      smoothShare: ratio(x[BS.f0], frames), stallShare: ratio(x[BS.f3], frames), frames,
      avgLoadMs: loads ? Math.round(x[BS.load_ms] / loads) : null, loads,
      loadBuckets, p95LoadMs: p95.ms, p95LoadOpen: p95.open,
      slowInputShare: ratio(x[BS.il4] + x[BS.il5], inputs), inputs,
      errors: { t: et, x: ex, l: el },
      errorSubs: { webgl: x[BS.err_webgl], script: x[BS.err_script], boot: x[BS.err_boot] },
      failRate: ratio(errTotal, opens),
      lcpSamples: cwvN, avgLcpMs: cwvN > 0 ? Math.round(x[BS.lcp_sum] / cwvN) : null, lcpGoodShare: ratio(x[BS.lcp_good], cwvN),
      inpSamples: inpN, avgInpMs: inpN > 0 ? Math.round(x[BS.inp_sum] / inpN) : null, inpGoodShare: ratio(x[BS.inp_good], inpN),
      clsSamples: clsN, avgCls: clsN > 0 ? round(x[BS.cls_sum] / (clsN * 1000), 3) : null, clsGoodShare: ratio(x[BS.cls_good], clsN),
      fcpSamples: fcpN, avgFcpMs: fcpN > 0 ? Math.round(x[BS.fcp_sum] / fcpN) : null,
      lightSessions, lightModeShare: hasPw ? ratio(lightSessions, sessions) : null
    };
  }
  function formatBuildGame(x) {
    const frames = x[BG.f0] + x[BG.f1] + x[BG.f2] + x[BG.f3];
    const inputs = x[BG.il0] + x[BG.il1] + x[BG.il2] + x[BG.il3] + x[BG.il4] + x[BG.il5];
    const loadBuckets = [x[BG_LD[0]], x[BG_LD[1]], x[BG_LD[2]], x[BG_LD[3]], x[BG_LD[4]]], p95 = p95Load(loadBuckets);
    const et = x[BG.error_t], ex = x[BG.error_x], el = x[BG.error_l], errTotal = et + ex + el;
    const loads = x[BG.loads], opens = x[BG.opens];
    return {
      sessions: x[BG.sessions], opens, engagedMinutes: minutes(x[BG.engaged_ms]),
      smoothShare: ratio(x[BG.f0], frames), stallShare: ratio(x[BG.f3], frames), frames,
      loads, avgLoadMs: loads ? Math.round(x[BG.load_ms] / loads) : null,
      loadBuckets, p95LoadMs: p95.ms, p95LoadOpen: p95.open,
      slowInputShare: ratio(x[BG.il4] + x[BG.il5], inputs), inputs,
      errors: { t: et, x: ex, l: el },
      errorSubs: { webgl: x[BG.err_webgl], script: x[BG.err_script], boot: x[BG.err_boot] },
      failRate: ratio(errTotal, opens)
    };
  }

  // GET /v1/admin/build?k=<hash>&from=...&to=...[&compare=<hash>]: on-demand per-deploy
  // summary and per-game breakdown, compared against `compare` (or the previous compatible-wire
  // build in [from, to] when omitted). Parts stay JSON text in kpi_cache (made by SQL).
  const buildMade = new Map();
  function buildPart(scope, keep) {
    const key = [scope ? scope.day : '', keep].join(' ');
    let text = buildMade.get(key);
    if (!text) {
      if (buildMade.size >= 16) buildMade.clear();
      const part = `json_object('summary', json((${BUILD_SUMMARY(source('r_build_day', 'x', scope, true))})), ` +
        `'games', json((${BUILD_GAMES(source('r_build_game_day', 'x', scope, true))})))`;
      buildMade.set(key, text = keep ? keptSqlInsert('?4', '?5', part, keptSqlMax) : `SELECT ${part} AS rows`);
    }
    return text;
  }
  async function build({ k, compare = null, from, to }, now = Date.now()) {
    await ensure(now);
    const period = spans(from, to, now);
    let compareK = compare || null;
    if (!compareK) {
      const candTasks = [], cands = new Map();
      const mergeCand = rows => {
        for (const [ck, wire, firstStartS, maxStartS, sessions = 0, opens = 0, frames = 0] of rows) {
          if (!ck) continue;
          const cur = cands.get(ck);
          if (!cur) cands.set(ck, { k: ck, wire: wire || 0, firstStartS: firstStartS || Infinity, maxStartS: maxStartS || 0, sessions, opens, frames });
          else {
            if (wire > cur.wire) cur.wire = wire;
            if (firstStartS && firstStartS < cur.firstStartS) cur.firstStartS = firstStartS;
            if (maxStartS > cur.maxStartS) cur.maxStartS = maxStartS;
            cur.sessions += sessions;
            cur.opens += opens;
            cur.frames += frames;
          }
        }
      };
      if (period.rolled) candTasks.push([bound(BUILD_CANDIDATES(source('r_build_day', 'x', null)), period.rolled), r => mergeCand(JSON.parse(r.results[0].rows))]);
      if (period.open) candTasks.push([bound(BUILD_CANDIDATES(source('r_build_day', 'x', period.scope)), period.bounds), r => mergeCand(JSON.parse(r.results[0].rows))]);
      await perform(candTasks, now);
      const ordered = [...cands.values()].sort((a, b) => b.wire - a.wire ||
        (b.firstStartS === Infinity ? 0 : b.firstStartS) - (a.firstStartS === Infinity ? 0 : a.firstStartS) ||
        b.maxStartS - a.maxStartS || natural(a.k, b.k));
      const idx = ordered.findIndex(b => b.k === k);
      if (idx >= 0) {
        const targetWire = ordered[idx].wire;
        const compat = ordered.slice(idx + 1).filter(b => !targetWire || !b.wire || b.wire === targetWire);
        const prev = compat.find(b => b.sessions >= 10 && b.opens >= 20 && b.frames >= 500) ||
          compat.find(b => b.opens > 0) || compat[0] || null;
        if (prev) compareK = prev.k;
      }
    }
    const keys = partKeys(['build', k, compareK || '', from, to], period.rolled, period.open, now, { raw: true });
    let { closed, open } = await kept(keys, now);
    const targets = compareK ? [k, compareK] : [k], targetsJson = json(targets);
    const rolledDays = period.rolled ? json(dayList(...period.rolled)) : '[]';
    const work = [], made = [];
    const make = (scope, entry, which) => {
      const values = [...(scope ? period.bounds : [rolledDays, null]), targetsJson, entry?.key ?? '', ctx.conf().rv];
      work.push(bound(buildPart(scope, !!entry), values));
      if (entry) work.push(bound('SELECT rows FROM kpi_cache WHERE key = ?1', [entry.key]));
      made.push({ which, scope, entry, values, at: work.length - 1 });
    };
    if (period.rolled && !closed) make(null, keys.closed, 'closed');
    if (period.open && !open) make(period.scope, keys.open, 'open');
    const relAt = work.length;
    work.push(bound(RELEASES_BY_K, [targetsJson]));
    const results = await run(work, now);
    for (const [which, , rows] of await resolveParts(results, made, m => buildPart(m.scope, false), now)) {
      if (which === 'closed') closed = rows; else open = rows;
    }
    const relByK = new Map();
    for (const row of results[relAt].results) relByK.set(row.k, row);

    const parts = [closed, open].filter(Boolean).map(p => JSON.parse(p));
    const summaryByK = new Map();
    for (const part of parts) {
      for (const raw of part.summary || []) {
        const row = flatSummary(raw), rk = row[BS.k];
        const into = summaryByK.get(rk);
        if (!into) { summaryByK.set(rk, row.slice()); continue; }
        if (row[BS.wire] > into[BS.wire]) into[BS.wire] = row[BS.wire];
        if (row[BS.first_day] && (!into[BS.first_day] || row[BS.first_day] < into[BS.first_day])) into[BS.first_day] = row[BS.first_day];
        if (row[BS.last_day] && (!into[BS.last_day] || row[BS.last_day] > into[BS.last_day])) into[BS.last_day] = row[BS.last_day];
        for (let i = 4; i < BUILD_SUMMARY_COLS.length; i++) into[i] += row[i];
      }
    }
    const gamesByK = new Map();
    for (const part of parts) {
      for (const row of part.games || []) {
        const rk = row[BG.k], slug = row[BG.slug];
        let bySlug = gamesByK.get(rk);
        if (!bySlug) gamesByK.set(rk, bySlug = new Map());
        const into = bySlug.get(slug);
        if (!into) { bySlug.set(slug, row.slice()); continue; }
        for (let i = 2; i < BUILD_GAME_COLS.length; i++) into[i] += row[i];
      }
    }
    const currGames = gamesByK.get(k) || new Map();
    const prevGames = compareK ? (gamesByK.get(compareK) || new Map()) : new Map();
    const games = [...currGames.entries()]
      .sort((a, b) => natural(a[0], b[0]))
      .map(([slug, row]) => ({
        slug, ...formatBuildGame(row),
        prev: prevGames.has(slug) ? formatBuildGame(prevGames.get(slug)) : null
      }));
    return answer(now, {
      build: k,
      compare: compareK,
      range: range(from, to),
      release: releaseOf(relByK.get(k)),
      compareRelease: compareK ? releaseOf(relByK.get(compareK)) : null,
      summary: formatBuildSummary(k, summaryByK.get(k)),
      compareSummary: compareK ? formatBuildSummary(compareK, summaryByK.get(compareK)) : null,
      games
    });
  }

  // GET /v1/admin/releases: known deploy provenance records, newest first.
  async function releases(now = Date.now()) {
    await ensure(now);
    const [res] = await run([sql(RELEASES_ALL)], now);
    return answer(now, { releases: res.results.map(r => releaseOf(r, true)) });
  }

  // POST /v1/admin/releases: idempotent upsert of build provenance metadata; invalidates
  // kpi_cache and bumps rv only when a row is inserted or changed.
  async function upsertRelease(data, now = Date.now()) {
    await ensure(now);
    const { k, commitSha = '', ref = '', title = '', deployedAt = Math.floor(now / 1000), gamesAdded = [], prUrl = '' } = data;
    const list = Array.isArray(gamesAdded) ? gamesAdded : [];
    const [res] = await run([sql(RELEASE_UPSERT).bind(k, commitSha, ref, title, deployedAt, list.join(','), prUrl)], now);
    if (res.meta.changes > 0) {
      await run(RELEASE_INVALIDATE.map(text => sql(text)), now);
      ctx.renewed();
    }
    return answer(now, { release: { k, commitSha, ref, title, deployedAt, gamesAdded: list, prUrl } });
  }

  // POST /v1/admin/rebuild {}: every rolled day since facts_since (not trimmed) is counted
  // again by the 5-minute cron, newest first, as far as each day's writes leave room;
  // answers the days waiting.
  async function rebuild(now = Date.now()) {
    await ensure(now);
    const results = await run(RECOUNT.map(text => sql(text)), now);
    ctx.renewed();
    return answer(now, { pending: results[2].results[0].n });
  }

  return { game, gameDevices, stats, pcs, build, releases, upsertRelease, rebuild };
}
