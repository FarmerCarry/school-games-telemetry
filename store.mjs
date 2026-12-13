// Storage for the ingest server over a D1-style async SQL driver (Cloudflare D1 on
// Workers, sqlite-d1.mjs on Node), schema 5 (the M2.5 spec, "Storage on
// D1", without the per-student tables). An accepted batch is stored as row-level facts:
// its play session (st_sessions), game visits (st_visits), rounds (st_rounds) and marks
// (st_marks), and the row of its PC. Every session is anonymous: there is no student, no
// player profile and no age group, and nothing is counted per child. Each table takes one
// INSERT ... ON CONFLICT DO UPDATE
// whose rows are one JSON parameter, all in one transaction, so a request costs O(rows),
// never one statement per event. Every write of a v3 batch is idempotent (first-known
// values with COALESCE, running totals with MAX, natural keys with INSERT OR IGNORE), so a
// batch delivered twice changes nothing; v2 batches are numbered by the server and
// de-duplicated through `batches`. The 5-minute cron rolls the facts of one of the
// school's local days at a time into small per-day rollups (rollups.mjs); the KPIs read
// them, the facts of the days not rolled yet, and the daily aggregates of milestone 2
// (agg_*), which are frozen: read for the days before the update and never written.
// Nothing is suppressed: every group is shown with its numbers. Rows hold only validated
// contract values, random codes of sessions and PCs, counts and times counted from the
// session's start (start_s: the receipt time minus the PC's own elapsed seconds): no
// column for an IP, a header, a name or anything a child types. `live` keeps the last
// receipt minute and open game per session while it is in the five-minute window. The
// daily purge keeps the facts RETENTION_DAYS (or the owner's choice) and the rollups at
// least 800 days.
// Schema 4 also kept a code per child's profile, the age band and the profile's fields of
// every session, students, links between their codes and per-student rollups. The upgrade
// to schema 5 drops their tables at once, and the 5-minute cron then clears what schema 4
// wrote in the columns that stay (st_sessions u, a and the profile fields, st_rounds
// attempt, level-up marks, the rollups' age bands and student counts), a bounded step at a
// time (see `scrub` below); nothing reads those columns any more.
import { CODES, ERRORS, SOURCES, WIRES } from './schema.mjs';
import { dayBounds, isAutoZone, localDay, localParts, offsetMin, offsetsBetween, weekStartOf } from './clock.mjs';
import { A_KEYS, ARGS, CWV_COLS, CWV_OUTLIER_MS, DROPPED_ROLLUPS, ERR_SUB_COLS, F, IL, LD, PLAYS, REPLAY, ROLLUPS, ROLLUP_TABLES, RT, TABLES, WIRE_KIND,
  clearStatements, jsonArray, p95Load, rollStatements, rollupSelect, spanScope, statK2, unionAll } from './rollups.mjs';
import { JsonText, SENT, adminViews } from './admin.mjs';
import { exportPage } from './export.mjs';

export { ROLLUPS, TABLES };
// Nothing is suppressed: a group of one session is shown with its numbers.
export const MIN_SESSIONS = 0;
export const LIVE_WINDOW_MIN = 5;
export const DEDUP_DAYS = 30;
export const USAGE_DAYS = 60;
// The facts are kept this many days unless the owner chooses otherwise; the rollups at
// least ROLLUP_DAYS.
export const RETENTION_DAYS = 400;
export const ROLLUP_DAYS = 800;
export const SCHEMA_VERSION = 8;
// The free plan's daily limits (rows read and written, reset at 00:00 UTC) and size.
export const LIMITS = { reads: 5000000, writes: 100000, bytes: 500000000 };
// The guards (§D.8): above these, exports and then admin reads answer 429, admin actions
// that write answer 429, and the daily purge starts trimming the oldest round details. The
// cron's extra work (a re-roll, a recount, and deletions it catches up on) starts only
// while today's writes, plus its estimate, plus reserveWrites for the rest of a school
// day's batches, roll and purge, stay at or under rollWrites, and while today's reads stay
// under rollReads (and re-rolls' reads under rebuildReads); otherwise it waits, if need be
// for the next UTC day.
export const GUARDS = { exportReads: 3500000, adminReads: 4200000, adminWrites: 90000, rollWrites: 85000, reserveWrites: 40000,
  rollReads: 3000000, rebuildReads: 2000000, bytes: 425000000,
  // Batches pause here, under the free plan's 100,000 writes and above a busy school day
  // (about 26,000), so nightly work still has room and a script cannot hit the hard stop.
  ingestWrites: 70000 };
const DAY_MS = 86400000;
const DAY_S = 86400;
const MINUTE_MS = 60000;
// The instance reads the settings again when its copy is older than this.
const SETTINGS_MS = 5 * MINUTE_MS;
const CLOSED_KEEP_MS = 3600000;
const KEPT_CAP = 24;
// Kept KPI rows stay well under D1's 2 MB limit for a value (1 MB JS writes, 1.8 MB SQL-side writes).
const KEPT_MAX = 1000000;
export const KEPT_SQL_MAX = 1800000;
// X-Batch-Every: the seconds a PC waits between batches, by today's rows written.
const BATCH_EVERY = [[60000, 60], [80000, 180], [Infinity, 300]];
// Every value the rollups' a can hold, as an SQL list (r_stat rows are found by day and a).
const A_LIST = `(${A_KEYS.map(a => `'${a}'`).join(', ')})`;
const DEVICES = [['cores', 'cores'], ['mem', 'memory'], ['screen', 'screen']];
// A local two-player round (the same rule as TWO_PLAYER in the site's former js/teacher.js).
const DUO = /(?:^|[:_-])(?:duo|local|pvp|duel|2p)(?:$|[:_-])/i;
// A diff re-roll looks this many local days back: late data reaches no older day (a
// session is at most 7 days long and a PC keeps a batch at most 7 days).
const LATE_DAYS = 16;
// The school's zone is locked once this many PCs seen in the last 14 days report it.
const LOCK_PCS = 3;
const VOTE_DAYS = 14;
// The storage guard removes the round details of this many of the oldest days at a time,
// TRIM_SESSIONS sessions a run (about 11 rounds each); the purge deletes the facts of
// PURGE_SESSIONS sessions a run (about 25 rows and index entries each). A day's re-roll is
// estimated from the rows its rollups took (twice that for a full one: delete and insert),
// or ROLL_GUESS before it is known.
const TRIM_DAYS = 30, TRIM_SESSIONS = 800, PURGE_SESSIONS = 600, SESSION_ROWS = 25, ROUND_ROWS = 11, ROLL_GUESS = 15000;
// The upgrade's clearing: the facts of SCRUB_SESSIONS sessions a run (about 16 rows and
// index entries each), or the rollups of as many days as SCRUB_ROWS rows (twice the rows
// a day's rollups took: the rows written again and the rows of age bands deleted) allow, at
// least one day; a day of milestone 2's frozen totals counts as FROZEN_ROWS.
const SCRUB_SESSIONS = 500, SCRUB_SESSION_ROWS = 16, SCRUB_ROWS = 20000, FROZEN_ROWS = 5000;
const AGGREGATES = Object.keys(TABLES);
const TEXT_KEYS = new Set(['slug', 'id', 'src']);

export const utcDay = ms => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => utcDay(Date.parse(day + 'T00:00:00Z') + n * DAY_MS);
// The number of parameters a statement has (its highest ?N): exactly that many are bound.
const SLOTS = new Map();
function slots(text) {
  let n = SLOTS.get(text);
  if (n === undefined) {
    n = 0;
    for (const [, i] of text.matchAll(/\?(\d+)/g)) n = Math.max(n, Number(i));
    if (SLOTS.size > 512) SLOTS.clear();
    SLOTS.set(text, n);
  }
  return n;
}

const keyList = key => ['day', 'a', ...key].join(', ');
// Schema 3 (milestone 2): the target of the milestone-1 upgrade and of schema 1 and 2.
const SCHEMA_3 = [
  'CREATE TABLE IF NOT EXISTS batches (b TEXT PRIMARY KEY, day TEXT NOT NULL) STRICT, WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS seen (day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, s TEXT NOT NULL, ' +
    'PRIMARY KEY (day, kind, key, s)) STRICT, WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS live (s TEXT PRIMARY KEY, slug TEXT NOT NULL, seen_minute INTEGER NOT NULL) STRICT, WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS kpi_cache (key TEXT PRIMARY KEY, made TEXT NOT NULL, rows TEXT NOT NULL) STRICT, WITHOUT ROWID',
  ...Object.entries(TABLES).map(([table, { key, sums, cleared = [] }]) => `CREATE TABLE IF NOT EXISTS ${table} (day TEXT NOT NULL, a TEXT NOT NULL, ` +
    key.map(c => `${c} ${TEXT_KEYS.has(c) ? 'TEXT' : 'INTEGER'} NOT NULL, `).join('') +
    [...sums, ...cleared].map(c => `${c} INTEGER NOT NULL DEFAULT 0, `).join('') + `PRIMARY KEY (${keyList(key)})) STRICT, WITHOUT ROWID`)
];
// Schema 5: settings and bookkeeping, the facts, and the rollups: schema 4's tables (§D.2)
// without the per-student ones. st_sessions keeps u and a ('' since schema 5) and the
// session start's profile fields (is_new to cls, NULL since schema 5), st_rounds attempt
// (NULL), so that a schema 4 database keeps its rows as they are and a new one has the
// same columns.
const PCS_INDEX = 'CREATE INDEX IF NOT EXISTS st_pcs_last ON st_pcs (last_s)';
const SESSIONS_K_INDEX = 'CREATE INDEX IF NOT EXISTS st_sessions_k ON st_sessions (k, start_s)';
const BUILD_DAY_K_INDEX = 'CREATE INDEX IF NOT EXISTS r_build_day_k ON r_build_day (k, first_s)';
const RELEASES_DDL = "CREATE TABLE IF NOT EXISTS releases (k TEXT PRIMARY KEY, commit_sha TEXT NOT NULL DEFAULT '', " +
  "ref TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', deployed_at INTEGER NOT NULL DEFAULT 0, " +
  "games_added TEXT NOT NULL DEFAULT '', pr_url TEXT NOT NULL DEFAULT '') STRICT, WITHOUT ROWID";
const FACTS = [
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, reads INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0, ' +
    'rebuild_reads INTEGER NOT NULL DEFAULT 0, export_reads INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID',
  // rows: the rows (with their index entries) the day's rollups took when it was last rolled in full, which a re-roll's cost is estimated from.
  'CREATE TABLE IF NOT EXISTS roll_days (day TEXT PRIMARY KEY, dirty INTEGER NOT NULL, rolled_s INTEGER NOT NULL, rows INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS st_pcs (p TEXT PRIMARY KEY, first_s INTEGER NOT NULL, last_s INTEGER NOT NULL, z TEXT NOT NULL, ' +
    'cores INTEGER NOT NULL, mem INTEGER NOT NULL, screen INTEGER NOT NULL, k TEXT NOT NULL) STRICT, WITHOUT ROWID',
  PCS_INDEX,
  'CREATE TABLE IF NOT EXISTS st_sessions (id INTEGER PRIMARY KEY, s TEXT NOT NULL UNIQUE, u TEXT NOT NULL, p TEXT NOT NULL, ' +
    'wire INTEGER NOT NULL, a TEXT NOT NULL, k TEXT NOT NULL, m TEXT NOT NULL, cores INTEGER NOT NULL, mem INTEGER NOT NULL, ' +
    'screen INTEGER NOT NULL, start_s INTEGER NOT NULL, clock TEXT NOT NULL, z TEXT NOT NULL, is_new INTEGER, age_days INTEGER, ' +
    'since_days INTEGER, age_b INTEGER, since_b INTEGER, level0 INTEGER, np INTEGER, cls INTEGER, se_t INTEGER, se_ms INTEGER, ' +
    'why TEXT, vn INTEGER NOT NULL DEFAULT 0, open_n INTEGER, open_slug TEXT, open_k INTEGER, last_k INTEGER NOT NULL DEFAULT 0, ' +
    'lcp_ms INTEGER, inp_ms INTEGER, cls_x1000 INTEGER, fcp_ms INTEGER, gfx_light INTEGER) STRICT',
  'CREATE INDEX IF NOT EXISTS st_sessions_time ON st_sessions (start_s, u)',
  SESSIONS_K_INDEX,
  'CREATE TABLE IF NOT EXISTS st_visits (sid INTEGER NOT NULL, n INTEGER NOT NULL, slug TEXT NOT NULL, t_open INTEGER, ' +
    't_close INTEGER, src TEXT, plays INTEGER, plays_b INTEGER, fav INTEGER, load_ms INTEGER, err TEXT, ' +
    'engaged_ms INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0, ' +
    [...IL, ...F].map(c => c + ' INTEGER, ').join('') + 'err_sub TEXT, PRIMARY KEY (sid, n)) STRICT, WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS st_rounds (sid INTEGER NOT NULL, n INTEGER NOT NULL, k INTEGER NOT NULL, slug TEXT NOT NULL, ' +
    'id TEXT NOT NULL, t0 INTEGER, tier0 INTEGER, replay INTEGER, t INTEGER, code TEXT, ms INTEGER, score INTEGER, tier INTEGER, ' +
    'hits INTEGER, misses INTEGER, ' + RT.map(c => c + ' INTEGER, ').join('') + 'wall_ms INTEGER, inputs INTEGER, idle INTEGER, ' +
    'pauses INTEGER, rt_sum INTEGER, rt_n INTEGER, dda INTEGER, duo INTEGER NOT NULL, attempt INTEGER, ' +
    'PRIMARY KEY (sid, n, k)) STRICT, WITHOUT ROWID',
  // x: fv '1'/'0' | tu 's'/'d' | ct what || ':' || minutes (schema 4 also had lv, pr and cd)
  'CREATE TABLE IF NOT EXISTS st_marks (sid INTEGER NOT NULL, kind TEXT NOT NULL, t INTEGER NOT NULL, n INTEGER NOT NULL, ' +
    'x TEXT NOT NULL, PRIMARY KEY (sid, kind, t, n, x)) STRICT, WITHOUT ROWID',
  RELEASES_DDL
];
const LIVE_5 = 'CREATE TABLE IF NOT EXISTS live (s TEXT PRIMARY KEY, slug TEXT NOT NULL, seen_minute INTEGER NOT NULL, ' +
  "p TEXT NOT NULL DEFAULT '', wire INTEGER NOT NULL DEFAULT 2) STRICT, WITHOUT ROWID";
const ROLLUP_DDL = Object.fromEntries(Object.entries(ROLLUPS).map(([table, { key, text = [], sums, cleared = [] }]) => [table,
  `CREATE TABLE IF NOT EXISTS ${table} (` + key.map(([c, type]) => `${c} ${type} NOT NULL, `).join('') +
    text.map(c => `${c} TEXT NOT NULL DEFAULT '', `).join('') + [...sums, ...cleared].map(c => `${c} INTEGER NOT NULL DEFAULT 0, `).join('') +
    `PRIMARY KEY (${key.map(([c]) => c).join(', ')})) STRICT, WITHOUT ROWID`]));
const ROLLUP_SCHEMA = [...Object.values(ROLLUP_DDL), BUILD_DAY_K_INDEX];
const SCHEMA_5 = [...FACTS, ...ROLLUP_SCHEMA];
// Safe additive schema-6 columns (metadata-only ALTER TABLE ... DEFAULT 0: zero row rewrites on live D1).
const SCHEMA_6_COLUMNS = {
  r_game_day: ['org_opens', 'org_engaged_ms', 'org_b25', 'org_s2m'],
  r_source_day: ['engaged_ms', 'bounces_25s']
};
// Safe additive schema-7 columns (metadata-only ALTER TABLE ADD COLUMN: nullable on facts, DEFAULT 0 on rollups).
const INT0 = 'INTEGER NOT NULL DEFAULT 0';
const SCHEMA_7_COLUMNS = {
  st_sessions: [['lcp_ms', 'INTEGER'], ['inp_ms', 'INTEGER'], ['cls_x1000', 'INTEGER'], ['fcp_ms', 'INTEGER'], ['gfx_light', 'INTEGER']],
  st_visits: [['err_sub', 'TEXT']],
  r_day: CWV_COLS.filter(c => c !== 'fcp_n').map(c => [c, INT0]),
  r_game_day: [...LD, ...ERR_SUB_COLS].map(c => [c, INT0]),
  r_device_day: LD.map(c => [c, INT0]),
  r_pc_day: LD.map(c => [c, INT0])
};
// Marks rolled days since facts_since (not trimmed) for an incremental diff recount (dirty = 3),
// so historical days automatically backfill new additive rollup columns in bounded cron steps.
const MIGRATE_RECOUNT = "UPDATE roll_days SET dirty = 3 WHERE day >= (SELECT MAX(value) FROM settings WHERE key IN ('facts_since', 'trimmed_before')) AND dirty < 2";
const MIGRATE_6_MARK = [
  MIGRATE_RECOUNT,
  "INSERT INTO settings (key, value) VALUES ('rebuild', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value"
];
// Schema 6 -> 7: safely unlock legacy UTC 'pcs' lock (never touching 'owner'), bump rv, and enable rebuild when columns were added.
const MIGRATE_7_SETTINGS = withRebuild =>
  "UPDATE settings SET value = CASE key WHEN 'tz_source' THEN 'pc' WHEN 'rv' THEN CAST(CAST(value AS INTEGER) + 1 AS TEXT) " +
  (withRebuild ? "WHEN 'rebuild' THEN '1' " : '') +
  `END WHERE key IN (${withRebuild ? "'rv', 'rebuild'" : "'rv'"}) ` +
  "OR (key = 'tz_source' AND value = 'pcs' AND (SELECT value FROM settings WHERE key = 'tz') = 'UTC')";
// Schema 7 -> 8: bump rv and enable rebuild when fcp_n or r_build_day was newly added so cron recounts historical days.
const MIGRATE_8_SETTINGS = withRebuild =>
  "UPDATE settings SET value = CASE key WHEN 'rv' THEN CAST(CAST(value AS INTEGER) + 1 AS TEXT) " +
  (withRebuild ? "WHEN 'rebuild' THEN '1' " : '') +
  `END WHERE key IN (${withRebuild ? "'rv', 'rebuild'" : "'rv'"})`;
// The settings of a new schema 5 (TEXT values): the school's zone is unknown until a PC or
// the dashboard reports one; facts_since is the first day of the facts and legacy_until
// the last day of the frozen aggregates ('' when there are none). The other keys are the
// cron's bookkeeping: rebuild is '1' while days may wait for a full re-roll or a recount,
// trimmed_size the database size when the storage guard last started removing round
// details, and trim_to the day it removes them up to (trimmed_before moves there a few
// hundred sessions at a time); scrub (?3) is '1' while rows schema 4 wrote wait to be
// cleared: the sessions after scrub_id up to scrub_end, and the rolled (and frozen) days
// after scrub_day.
const SETTINGS_INIT = 'INSERT OR IGNORE INTO settings (key, value) VALUES ' +
  "('tz', 'UTC'), ('tz_source', 'none'), ('tz_epoch', '0'), ('week_start', 'mon'), ('week_source', 'auto'), ('keep_days', ''), " +
  "('facts_since', ?1), ('legacy_until', ?2), ('v3_since', ''), ('rv', '1'), ('rolled_through', ''), ('trimmed_before', ''), " +
  "('rebuild', ''), ('trimmed_size', ''), ('trim_to', ''), ('scrub', ?3), ('scrub_id', '0'), ('scrub_end', '0'), ('scrub_day', '')";
// The upgrade from schema 4, in one request (D1 runs a batch as one transaction: all of it
// or nothing, and the version moves with it, so a failed upgrade is tried again whole):
// the per-student tables go (students, their PCs and games, the links between their codes,
// the per-student rollups), and so do the marks that hold a student's code (a profile
// removed on a PC, an older code of a student), the live rows (made again without codes: a
// session in the window is back with its next batch) and every kept answer (rv goes up).
// Each statement's work does not grow with the facts (a DROP frees pages; the marks are
// read once and only those few rows written), so it stays far inside D1's limits on a
// database of any size. The rest of what schema 4 wrote is cleared by the 5-minute cron
// (scrub), from the first session to the last one there is now.
const MIGRATE_5 = [
  'DROP TABLE IF EXISTS st_students', 'DROP TABLE IF EXISTS st_student_pcs', 'DROP TABLE IF EXISTS st_student_games', 'DROP TABLE IF EXISTS aliases',
  ...DROPPED_ROLLUPS.map(table => `DROP TABLE IF EXISTS ${table}`), 'DROP INDEX IF EXISTS st_sessions_student',
  "DELETE FROM st_marks WHERE kind IN ('pr', 'cd')",
  'DROP TABLE IF EXISTS live', LIVE_5,
  'DELETE FROM kpi_cache', "UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rv'",
  "INSERT INTO settings (key, value) VALUES ('scrub', '1'), ('scrub_id', '0'), ('scrub_end', (SELECT CAST(IFNULL(MAX(id), 0) AS TEXT) FROM st_sessions)), " +
    "('scrub_day', '') ON CONFLICT (key) DO UPDATE SET value = excluded.value"
];
const META = 'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT, WITHOUT ROWID';
const setVersion = version => `INSERT INTO meta (key, value) VALUES ('schema', ${version}) ` +
  'ON CONFLICT (key) DO UPDATE SET value = excluded.value';
// The first statement of an instance, and the settings refresh: the schema version with
// the settings, today's usage, and whether the st_pcs_last, st_sessions_k & r_build_day_k indexes are present.
// Before schema 4 it fails (there is no settings table).
const PROBE = "SELECT (SELECT value FROM meta WHERE key = 'schema') AS schema, " +
  '(SELECT json_group_object(key, value) FROM settings) AS settings, ' +
  '(SELECT json_array(reads, writes, rebuild_reads, export_reads, size) FROM usage WHERE day = ?1) AS usage, ' +
  "(SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('st_pcs_last', 'st_sessions_k', 'r_build_day_k')) AS idx_n";

// The first schema (one table per event kind) is folded into the aggregates on upgrade.
// For each aggregate: [FROM clause, its day/band/key expressions, the sums it adds].
const isCode = Object.fromEntries(CODES.map(c => [c, `code = '${c}'`]));
const flags = (columns, column) => Object.fromEntries(columns.map((c, i) => [c, `${column} = ${i}`]));
const tier = { tier_sum: 'CASE WHEN tier > 0 THEN tier ELSE 0 END', tier_n: 'tier > 0' };
const same = columns => Object.fromEntries(columns.map(c => [c, c]));
const device = 'e JOIN session_days d ON d.s = e.s AND d.day = e.day';
// The first server's age bands are not carried over: every folded row has a = ''.
const deviceKeys = { day: 'e.day', a: "''", cores: 'd.cores', mem: 'd.mem', screen: 'd.screen' };
const LEGACY = {
  agg_days: [
    ['session_days', {}, { sessions: '1', web: "m = 'web'", app: "m = 'app'" }],
    ['ev_gx', {}, { engaged_ms: 'ms' }], ['ev_go', {}, { opens: '1' }], ['ev_rs', {}, { starts: '1' }],
    ['ev_re', {}, { ends: '1' }], ['ev_er', {}, { errors: '1' }]
  ],
  agg_games: [
    ['session_games', {}, { sessions: '1' }],
    ['ev_go', {}, { opens: '1', ...Object.fromEntries(SOURCES.map(src => ['src_' + src, `src = '${src}'`])), ...flags(PLAYS, 'plays') }],
    ['ev_gx', {}, { closes: '1', engaged_ms: 'ms', ...same([...IL, ...F]) }],
    ['ev_rs', {}, { starts: '1', ...tier,
      ...flags(REPLAY, 'CASE WHEN replay < 3 THEN replay WHEN replay < 5 THEN 3 WHEN replay < 10 THEN 4 ELSE 5 END') }],
    ['ev_re', {}, { ends: '1', ...isCode, ...same(['hits', 'misses', ...RT]) }],
    ['ev_ld', {}, { loads: '1', load_ms: 'ms' }],
    ['ev_er', {}, Object.fromEntries(ERRORS.map(kind => ['error_' + kind, `kind = '${kind}'`]))]
  ],
  agg_levels: [
    ['session_levels', {}, { sessions: '1' }],
    ['ev_rs', {}, { starts: '1', ...tier }],
    ['ev_re', {}, { ends: '1', ...isCode, ms: 'ms' }]
  ],
  agg_sources: [
    ['(SELECT day, a, src, COUNT(DISTINCT s) AS n, COUNT(*) AS opens FROM ev_go GROUP BY day, a, src)', {}, { sessions: 'n', opens: 'opens' }]
  ],
  agg_devices: [
    ['session_days', {}, { sessions: '1' }],
    ['ev_gx ' + device, deviceKeys, Object.fromEntries([...F, ...IL].map(c => [c, 'e.' + c]))],
    ['ev_ld ' + device, deviceKeys, { loads: '1', load_ms: 'e.ms' }]
  ]
};
const LEGACY_TABLES = ['session_days', 'session_games', 'session_levels', 'ev_ss', 'ev_go', 'ev_ld', 'ev_er', 'ev_rs', 'ev_re', 'ev_gx', 'ev_lv', 'ev_se'];
// Today's and yesterday's sessions, as seen by the last receipt day in the old tables.
const LEGACY_SEEN = "(SELECT date(MAX(day), '-1 day') FROM session_days)";

function legacyUpgrade() {
  const sql = Object.entries(LEGACY).map(([table, sources]) => {
    const { key, sums } = TABLES[table], columns = ['day', 'a', ...key];
    const parts = sources.map(([from, keys, values]) => 'SELECT ' +
      columns.map(c => `${keys[c] || (c === 'a' ? "''" : c)} AS ${c}`).concat(sums.map(c => `${values[c] || 0} AS ${c}`)).join(', ') + ' FROM ' + from);
    return `INSERT INTO ${table} (${[...columns, ...sums].join(', ')}) SELECT ${columns.join(', ')}, ` +
      sums.map(c => `SUM(${c})`).join(', ') + ` FROM (${unionAll(parts)}) GROUP BY ${columns.join(', ')}`;
  });
  sql.push(`INSERT OR IGNORE INTO seen (day, kind, key, s) SELECT day, 'd', '', s FROM session_days WHERE day >= ${LEGACY_SEEN} ` +
    `UNION SELECT day, 'g', slug, s FROM session_games WHERE day >= ${LEGACY_SEEN} ` +
    `UNION SELECT day, 'l', slug || ' ' || id, s FROM session_levels WHERE day >= ${LEGACY_SEEN} ` +
    `UNION SELECT day, 's', src, s FROM ev_go WHERE day >= ${LEGACY_SEEN}`);
  sql.push(...LEGACY_TABLES.map(table => `DROP TABLE ${table}`), 'DROP INDEX IF EXISTS batches_day',
    // The first server refuses a database whose user_version is newer than its own (1).
    'PRAGMA user_version = 3');
  return sql;
}

/* ------------------------------------------------------------ the writes */
// The v2 bucket of the plays before, kept for v3 so the milestone-2 numbers stay exact: 0,
// 1, 2-4, 5-9, 10+.
const playsBucket = n => n < 2 ? n : n < 5 ? 2 : n < 10 ? 3 : 4;
// The columns a batch writes; u and a are always '' (and the profile fields NULL).
const SESSION = ['s', 'p', 'wire', 'k', 'm', 'cores', 'mem', 'screen', 'start_s', 'clock', 'z', 'se_t', 'se_ms', 'why',
  'vn', 'open_n', 'open_slug', 'open_k', 'last_k', 'lcp_ms', 'inp_ms', 'cls_x1000', 'fcp_ms', 'gfx_light'];
const FIRST_KNOWN = ['se_t', 'se_ms', 'why', 'fcp_ms'];
const PW_MAX = ['lcp_ms', 'inp_ms', 'cls_x1000', 'gfx_light'];
const NUMBERING = ['vn', 'open_n', 'open_slug', 'open_k', 'last_k'];
const VISIT = ['n', 'slug', 't_open', 't_close', 'src', 'plays', 'plays_b', 'fav', 'load_ms', 'err', 'engaged_ms', 'closed', ...IL, ...F, 'err_sub'];
const ROUND = ['n', 'k', 'slug', 'id', 't0', 'tier0', 'replay', 't', 'code', 'ms', 'score', 'tier', 'hits', 'misses', ...RT,
  'wall_ms', 'inputs', 'idle', 'pauses', 'rt_sum', 'rt_n', 'dda', 'duo'];
const EXTRA = ['wall_ms', 'inputs', 'idle', 'pauses', 'rt_sum', 'rt_n', 'dda'];
// An update that would leave the row as it is writes nothing (D1 bills every row written).
const unchanged = set => `(${set.map(([c]) => c).join(', ')}) IS NOT (${set.map(([, e]) => e).join(', ')})`;
const assign = set => set.map(([c, e]) => `${c} = ${e}`).join(', ');
const first = c => [c, `COALESCE(${c}, excluded.${c})`];
const most = c => [c, `MAX(${c}, excluded.${c})`];
// Monotonic NULL-safe max: preserves known values if either side is NULL, takes larger when both known.
const maxOrKnown = c => [c, `CASE WHEN ${c} IS NULL THEN excluded.${c} WHEN excluded.${c} IS NULL THEN ${c} ELSE MAX(${c}, excluded.${c}) END`];

// W2: the session, first. se/fcp fields keep their first known value and CWV/light fields merge
// monotonically via maxOrKnown; a v2 batch also writes the server's numbering state. The trailing
// flag is 0 for a v3 batch without se or pw, so a later batch writes no session row.
function sessionUpsert(v2) {
  const set = [...FIRST_KNOWN.map(first), ...PW_MAX.map(maxOrKnown), ...(v2 ? NUMBERING.map(c => [c, `excluded.${c}`]) : [])];
  return `INSERT INTO st_sessions (u, a, ${SESSION.join(', ')}) VALUES ('', '', ${SESSION.map((_, i) => '?' + (i + 1)).join(', ')}) ` +
    `ON CONFLICT (s) DO UPDATE SET ${assign(set)} WHERE ?${SESSION.length + 1} AND ${unchanged(set)}`;
}
const SESSION_V3 = sessionUpsert(false), SESSION_V2 = sessionUpsert(true);
// The facts of session ?1 from a JSON array of rows (?2, each in `columns` order).
const SID = '(SELECT id FROM st_sessions WHERE s = ?1)';
function factUpsert(table, key, columns, set) {
  return `INSERT INTO ${table} (sid, ${columns.join(', ')}) SELECT ${SID}, ${columns.map((_, i) => `value ->> ${i}`).join(', ')} ` +
    `FROM json_each(?2) WHERE true ON CONFLICT (${key}) DO UPDATE SET ${assign(set)} WHERE ${unchanged(set)}`;
}
// W5: game visits; first known values, running engaged time and closed flag, and monotonic
// MAX() for cumulative frame/input-latency histograms (so gp heartbeats & gx merge idempotently).
const VISITS = factUpsert('st_visits', 'sid, n', VISIT, [
  ...VISIT.filter(c => !['n', 'slug', 'engaged_ms', 'closed', ...IL, ...F].includes(c)).map(first),
  most('engaged_ms'), most('closed'), ...IL.map(maxOrKnown), ...F.map(maxOrKnown)
]);
// W6: rounds; rs and re of one (n, k) are one row.
const ROUNDS = factUpsert('st_rounds', 'sid, n, k', ROUND, ROUND.filter(c => !['n', 'k', 'slug', 'id', 'duo'].includes(c)).map(first));
// W8: marks (fv tu ct), on their natural key.
const MARKS = `INSERT OR IGNORE INTO st_marks (sid, kind, t, n, x) SELECT ${SID}, value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?2)`;
// W1: the PC; its zone, device buckets and build come from its newest session. Written by
// the batch with the session's start (ss), which every portal sends.
const newer = c => [c, `CASE WHEN excluded.last_s >= last_s THEN excluded.${c} ELSE ${c} END`];
const PC_SET = [['first_s', 'MIN(first_s, excluded.first_s)'], ['last_s', 'MAX(last_s, excluded.last_s)'],
  ['z', "CASE WHEN excluded.last_s >= last_s AND excluded.z <> '' THEN excluded.z ELSE z END"], ...['cores', 'mem', 'screen', 'k'].map(newer)];
const PC = `INSERT INTO st_pcs (p, first_s, last_s, z, cores, mem, screen, k) SELECT p, start_s, start_s, z, cores, mem, screen, k ` +
  `FROM st_sessions WHERE s = ?1 ON CONFLICT (p) DO UPDATE SET ${assign(PC_SET)} WHERE ${unchanged(PC_SET)}`;
// W11: a rolled day that late data reaches is rolled again.
const LATE = 'UPDATE roll_days SET dirty = 1 WHERE day IN (SELECT value FROM json_each(?1)) AND dirty = 0';
// Who may set the zone: a PC (W12) or the dashboard's guess while nothing better is known;
// the nightly vote also while it is the PCs' provisional choice; the owner always.
const BY_PC = ',none,dashboard,', BY_VOTE = ',none,dashboard,pc,', BY_OWNER = ',none,dashboard,pc,pcs,owner,';
// W12 and every other change of the school's zone: the zone ?1 from source ?2 (week start
// ?3, used while the week start is automatic), allowed while the current source is one of
// ?4 (such as ',none,dashboard,'). A real non-UTC PC zone also supersedes a provisional 'UTC'
// set by an earlier PC so privacy/headless browsers cannot trap the school in UTC. A new zone
// marks every rolled day since facts_since (and not trimmed) for a full rebuild, and bumps
// tz_epoch and rv; the same zone from another source only changes the source. ?5, when not '',
// is v3_since (the first v3 batch). SQLite reads each scalar subquery once, at its first use:
// the WHERE clause of the first row it changes, so before any row changes.
const SETTING = key => `(SELECT value FROM settings WHERE key = '${key}')`;
const ALLOWED = `?1 <> '' AND (instr(?4, ',' || ${SETTING('tz_source')} || ',') > 0 OR ` +
  `(?4 = '${BY_PC}' AND ${SETTING('tz_source')} = 'pc' AND ${SETTING('tz')} = 'UTC' AND ?1 <> 'UTC'))`;
const MOVED = `${ALLOWED} AND ${SETTING('tz')} <> ?1`;
const ZONE_DIRTY = "UPDATE roll_days SET dirty = 2 WHERE day >= (SELECT MAX(value) FROM settings WHERE key IN ('facts_since', 'trimmed_before')) " +
  `AND ${MOVED}`;
const ZONE = "UPDATE settings SET value = CASE key WHEN 'tz' THEN ?1 WHEN 'tz_source' THEN ?2 WHEN 'week_start' THEN ?3 WHEN 'v3_since' THEN ?5 " +
  "WHEN 'rebuild' THEN '1' ELSE CAST(CAST(value AS INTEGER) + 1 AS TEXT) END WHERE CASE key " +
  `WHEN 'tz_source' THEN ${ALLOWED} AND value <> ?2 WHEN 'week_start' THEN ${MOVED} AND ${SETTING('week_source')} = 'auto' AND value <> ?3 ` +
  `WHEN 'v3_since' THEN value = '' AND ?5 <> '' WHEN 'tz' THEN ${MOVED} WHEN 'tz_epoch' THEN ${MOVED} WHEN 'rv' THEN ${MOVED} ` +
  `WHEN 'rebuild' THEN ${MOVED} ELSE 0 END`;
const ADD_BATCH = 'INSERT INTO batches (b, day) VALUES (?1, ?2)';
const ADD_EMPTY_BATCH = 'INSERT OR IGNORE INTO batches (b, day) VALUES (?1, ?2) RETURNING b';
const DUPLICATE = /UNIQUE constraint failed: batches\.b\b/;
// W13. ?4 is 1 when the batch decides the open game (?2). Otherwise the game stays open
// unless ?5 names it (closed), or the session had left the live window (?6) and was forgotten.
const LIVE = 'INSERT INTO live (s, slug, seen_minute, p, wire) VALUES (?1, ?2, ?3, ?7, ?8) ON CONFLICT (s) DO UPDATE SET ' +
  'seen_minute = excluded.seen_minute, slug = CASE WHEN ?4 THEN excluded.slug WHEN seen_minute <= ?6 THEN \'\' ' +
  "WHEN instr(?5, ' ' || slug || ' ') THEN '' ELSE slug END";
// W14. Rows that have left the window (?1 is the current minute - LIVE_WINDOW_MIN) are
// dead: LIVE forgets them anyway. Every sweep deletes them.
const LIVE_SWEEP = 'DELETE FROM live WHERE seen_minute <= ?1';
const LIVE_COUNT = 'SELECT slug, COUNT(*) AS n FROM live WHERE seen_minute > ?1 GROUP BY slug';
// W15: this instance's D1 usage of a UTC day.
const USAGE = 'INSERT INTO usage (day, reads, writes, rebuild_reads, export_reads, size) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ' +
  'ON CONFLICT (day) DO UPDATE SET reads = reads + excluded.reads, writes = writes + excluded.writes, ' +
  'rebuild_reads = rebuild_reads + excluded.rebuild_reads, export_reads = export_reads + excluded.export_reads, ' +
  'size = CASE WHEN excluded.size > 0 THEN excluded.size ELSE size END';
// R1: the session's state (its start, and the v2 numbering with the id of its open round).
const STATE = 'SELECT s.id, s.start_s, s.vn, s.open_n, s.open_slug, s.open_k, s.last_k, r.id AS open_id ' +
  'FROM st_sessions s LEFT JOIN st_rounds r ON r.sid = s.id AND r.n = s.open_n AND r.k = s.open_k WHERE s.s = ?1';

// The facts of one batch, folded per visit (n) and round (n, k). v3 batches carry their
// own numbers; for v2 the server numbers them from the session's state, in event order: go
// opens visit ++vn; ld, er, gx, rs and re of a game that is not the open one open an
// orphan visit; rs is round ++last_k; re ends the open round when its id matches, else it
// is round ++last_k; gx closes the visit.
function fold(wire, events, state) {
  const visits = new Map(), rounds = new Map(), marks = new Map();
  let ss = null, se = null, pw = null, maxT = 0;
  const visitRow = (n, slug) => visits.get(n) || visits.set(n, {
    n, slug, t_open: null, t_close: null, src: null, plays: null, plays_b: null, fav: null, load_ms: null, err: null, err_sub: null,
    engaged_ms: 0, closed: 0, il: null, f: null
  }).get(n);
  const roundRow = (n, k, slug, id) => {
    const key = n + ' ' + k;
    return rounds.get(key) || rounds.set(key, { n, k, slug, id, t0: null, tier0: null, replay: null, t: null, code: null, ms: null,
      score: null, tier: null, hits: null, misses: null, rt: null, x: null, order: Infinity }).get(key);
  };
  const mark = (kind, t, n, x) => marks.set([kind, t, n, x].join(' '), [kind, t, n, x]);
  const set = (row, field, value) => { if (row[field] === null) row[field] = value; };
  const st = state || { vn: 0, open_n: null, open_slug: null, open_k: null, last_k: 0, open_id: null };
  // v2: the visit of an event's game, opening an orphan visit when it is not the open one.
  const open = slug => {
    if (st.open_n === null || st.open_slug !== slug) Object.assign(st, { open_n: ++st.vn, open_slug: slug, open_k: null, last_k: 0, open_id: null });
    return st.open_n;
  };
  const start = (v, t, tierAt, replay) => { set(v, 't0', t); set(v, 'tier0', tierAt); set(v, 'replay', replay); };
  const end = (r, t, code, ms, score, tierAt, hits, misses, rt, x, order) => {
    if (r.code !== null) return;
    Object.assign(r, { t, code, ms, score: score === -1 ? null : score, tier: tierAt, hits, misses, rt, x, order });
  };
  const mergeHist = (cur, next) => cur ? cur.map((x, i) => Math.max(x, next[i])) : next.slice();
  const close = (v, t, ms, il, f) => {
    set(v, 't_close', t);
    v.engaged_ms = Math.max(v.engaged_ms, ms);
    v.closed = 1;
    v.il = mergeHist(v.il, il);
    v.f = mergeHist(v.f, f);
  };
  events.forEach((ev, order) => {
    maxT = Math.max(maxT, ev[1]);
    if (wire === 3) {
      switch (ev[0]) {
        case 'ss': ss ||= {}; break;
        case 'go': {
          const v = visitRow(ev[2], ev[3]);
          if (v.t_open === null) Object.assign(v, { t_open: ev[1], src: ev[4], plays: ev[5], plays_b: playsBucket(ev[5]), fav: ev[6] });
          break;
        }
        case 'ld': set(visitRow(ev[2], ev[3]), 'load_ms', ev[4]); break;
        case 'er': {
          const v = visitRow(ev[2], ev[3]);
          set(v, 'err', ev[4]);
          if (ev.length >= 6) set(v, 'err_sub', ev[5]);
          break;
        }
        case 'rs': visitRow(ev[2], ev[4]); start(roundRow(ev[2], ev[3], ev[4], ev[5]), ev[1], ev[6], ev[7]); break;
        case 're': visitRow(ev[2], ev[4]);
          end(roundRow(ev[2], ev[3], ev[4], ev[6]), ev[1], ev[5], ev[7], ev[8], ev[9], ev[10], ev[11], ev[12], ev[13], order); break;
        case 'gp': {
          const v = visitRow(ev[2], ev[3]);
          v.engaged_ms = Math.max(v.engaged_ms, ev[4]);
          if (ev.length >= 7) { v.il = mergeHist(v.il, ev[5]); v.f = mergeHist(v.f, ev[6]); }
          break;
        }
        case 'gx': close(visitRow(ev[2], ev[3]), ev[1], ev[4], ev[5], ev[6]); break;
        case 'tu': visitRow(ev[2], ev[3]); mark('tu', ev[1], ev[2], ev[4]); break;
        case 'fv': visitRow(ev[2], ev[3]); mark('fv', ev[1], ev[2], String(ev[4])); break;
        case 'ct': mark('ct', ev[1], 0, ev[2] + ':' + ev[3]); break;
        case 'pw': {
          pw ||= { lcp_ms: null, inp_ms: null, cls_x1000: null, fcp_ms: null, gfx_light: null };
          const opt = x => x === -1 ? null : x;
          const optMs = x => (x === -1 || x > CWV_OUTLIER_MS) ? null : x;
          const hi = (cur, next) => next === null ? cur : cur === null ? next : Math.max(cur, next);
          pw.lcp_ms = hi(pw.lcp_ms, optMs(ev[2]));
          pw.inp_ms = hi(pw.inp_ms, optMs(ev[3]));
          pw.cls_x1000 = hi(pw.cls_x1000, opt(ev[4]));
          if (pw.fcp_ms === null) pw.fcp_ms = optMs(ev[5]);
          pw.gfx_light = hi(pw.gfx_light, ev[6]);
          break;
        }
        case 'se': se ||= { se_t: ev[1], se_ms: ev[2], why: ev[3] }; break;
      }
      return;
    }
    switch (ev[0]) {
      case 'ss': ss ||= {}; break;
      case 'go': {
        Object.assign(st, { open_n: ++st.vn, open_slug: ev[2], open_k: null, last_k: 0, open_id: null });
        Object.assign(visitRow(st.open_n, ev[2]), { t_open: ev[1], src: ev[3], plays_b: ev[4] });
        break;
      }
      case 'ld': set(visitRow(open(ev[2]), ev[2]), 'load_ms', ev[3]); break;
      case 'er': set(visitRow(open(ev[2]), ev[2]), 'err', ev[3]); break;
      case 'rs': {
        const n = open(ev[2]);
        visitRow(n, ev[2]);
        Object.assign(st, { open_k: ++st.last_k, open_id: ev[3] });
        start(roundRow(n, st.open_k, ev[2], ev[3]), ev[1], ev[4], ev[5]);
        break;
      }
      case 're': {
        const n = open(ev[2]);
        visitRow(n, ev[2]);
        const k = st.open_k !== null && st.open_id === ev[4] ? st.open_k : ++st.last_k;
        Object.assign(st, { open_k: null, open_id: null });
        end(roundRow(n, k, ev[2], ev[4]), ev[1], ev[3], ev[5], ev[6], ev[7], ev[8], ev[9], ev[10], null, order);
        break;
      }
      case 'gx': {
        close(visitRow(open(ev[2]), ev[2]), ev[1], ev[3], ev[4], ev[5]);
        Object.assign(st, { open_n: null, open_slug: null, open_k: null, open_id: null });
        break;
      }
      case 'se': se ||= { se_t: ev[1], se_ms: ev[2], why: null }; break;
    }
  });
  return { visits: [...visits.values()], rounds: [...rounds.values()], marks: [...marks.values()], ss, se, pw, maxT, state: st };
}

// The session's start in seconds and how it is known (§C.2): from the PC's elapsed
// seconds w ('w'), or estimated from the receipt time R ('r').
function sessionStart(R, w, maxT) {
  if (w !== null) {
    const start = R - Math.max(w, maxT);
    if (start <= R && start >= R - 8 * DAY_S) return [start, 'w'];
  }
  return [R - maxT - 10, 'r'];
}

// Which game a session has open after this batch: decided by its last go or se, or,
// when it has neither, the game open before unless one of its gx closed that game.
function openGame(events, wire) {
  const at = wire === 3 ? 3 : 2;
  let known = false, slug = '';
  const closed = new Set();
  for (const event of events) {
    if (event[0] === 'go') {
      known = true;
      slug = event[at];
    } else if (event[0] === 'se') {
      known = true;
      slug = '';
    } else if (event[0] === 'gx') {
      if (!known) closed.add(event[at]);
      else if (slug === event[at]) slug = '';
    }
  }
  return { known, slug, closed: ' ' + [...closed].join(' ') + ' ' };
}

/* -------------------------------------------------- rolls and the purge */
// A roll of one day, per rollup (rollups.mjs; DAY_SCOPE's parameters: the day, its UTC
// bounds and its offsets).
const ROLL = Object.fromEntries(ROLLUP_TABLES.map(table => [table, rollStatements(table)]));
// What the 5-minute cron reads first: the settings and today's usage (as PROBE), the day
// after rolled_through when it already has a row (another instance rolled it), the oldest
// day waiting for a diff re-roll (dirty 1, rolled before ?3, local days from ?2 on), the
// day waiting for a full re-roll (dirty 2, newest first) or else for a recount (dirty 3,
// newest first), looked for only while the rebuild flag is not ''; each before the
// school's today ?5 (a day still running is never re-rolled) and with its rows; the oldest
// rolled day with its rows, the start of the oldest fact, and the zone most PCs seen since
// ?4 report, with their number. While the upgrade's clearing is not done (scrub), also the
// days it clears next (scrubDays).
const PLAN = "SELECT (SELECT value FROM meta WHERE key = 'schema') AS schema, " +
  '(SELECT json_group_object(key, value) FROM settings) AS settings, ' +
  '(SELECT json_array(reads, writes, rebuild_reads, export_reads, size) FROM usage WHERE day = ?1) AS usage, ' +
  `(SELECT day FROM roll_days WHERE day = MAX(${SETTING('facts_since')}, IFNULL(date(${SETTING('rolled_through')}, '+1 day'), ''))) AS taken, ` +
  '(SELECT json_array(day, rows) FROM roll_days WHERE day >= ?2 AND day < ?5 AND dirty = 1 AND rolled_s < ?3 ORDER BY day LIMIT 1) AS diff, ' +
  `CASE WHEN IFNULL(${SETTING('rebuild')}, '1') <> '' THEN (SELECT json_array(day, rows, dirty) FROM roll_days WHERE day >= ` +
  "(SELECT MAX(value) FROM settings WHERE key IN ('facts_since', 'trimmed_before')) AND day < ?5 AND dirty >= 2 ORDER BY dirty, day DESC LIMIT 1) END AS full, " +
  '(SELECT json_array(day, rows) FROM roll_days ORDER BY day LIMIT 1) AS oldest, (SELECT MIN(start_s) FROM st_sessions) AS first, ' +
  `CASE WHEN ${SETTING('tz_source')} IN ('none', 'dashboard', 'pc') THEN ` +
  "(SELECT json_array(z, n) FROM (SELECT z, COUNT(*) AS n FROM st_pcs WHERE last_s >= ?4 AND z <> '' AND z <> 'UTC' GROUP BY z ORDER BY 2 DESC, z LIMIT 1)) END AS vote";
// The days the upgrade's clearing takes next: from the day after scrub_day, the rolled days
// (and, frozen, the days of milestone 2's totals) in order, as many as SCRUB_ROWS rows
// allow by their estimate, at least one: [first, last, rows], or [null, null, 0] when none
// is left.
const scrubDays = frozen => `CASE WHEN IFNULL(${SETTING('scrub')}, '') <> '' THEN (SELECT json_array(MIN(day), MAX(day), TOTAL(cost)) FROM ` +
  '(SELECT day, cost, SUM(cost) OVER (ORDER BY day) AS run, ROW_NUMBER() OVER (ORDER BY day) AS i FROM (SELECT day, TOTAL(cost) AS cost FROM (' +
  `SELECT day, MAX(rows, 1) * 2 AS cost FROM roll_days WHERE day > ${SETTING('scrub_day')}` +
  (frozen ? ` UNION ALL SELECT DISTINCT day, ${FROZEN_ROWS} FROM agg_days WHERE day > ${SETTING('scrub_day')}` : '') +
  `) GROUP BY day)) WHERE run <= ${SCRUB_ROWS} OR i = 1) END AS scrub_days`;
const PLANS = [false, true].map(frozen => PLAN + ', ' + scrubDays(frozen));
// The upgrade's clearing of the facts: the sessions after ?1 up to ?2 (scrub_id and
// scrub_end), ?3 of them, lose what schema 4 kept of a student and a profile (the code, the
// age band, the session start's profile fields, the rounds' attempt numbers and the
// level-up marks); scrub_id moves to the last of them (to ?2 once fewer than ?3 were left).
const SCRUB_CHUNK = 'SELECT id FROM st_sessions WHERE id > ?1 AND id <= ?2 ORDER BY id LIMIT ?3';
const SCRUB_FACTS = [
  `UPDATE st_sessions SET u = '', a = '', is_new = NULL, age_days = NULL, since_days = NULL, age_b = NULL, since_b = NULL, level0 = NULL, np = NULL, ` +
    `cls = NULL WHERE id IN (${SCRUB_CHUNK}) AND (u <> '' OR a <> '' OR is_new IS NOT NULL OR age_days IS NOT NULL OR since_days IS NOT NULL OR ` +
    'age_b IS NOT NULL OR since_b IS NOT NULL OR level0 IS NOT NULL OR np IS NOT NULL OR cls IS NOT NULL)',
  `UPDATE st_rounds SET attempt = NULL WHERE sid IN (${SCRUB_CHUNK}) AND attempt IS NOT NULL`,
  `DELETE FROM st_marks WHERE sid IN (${SCRUB_CHUNK}) AND kind = 'lv'`,
  `UPDATE settings SET value = (SELECT CAST(CASE WHEN COUNT(*) < ?3 THEN ?2 ELSE MAX(id) END AS TEXT) FROM (${SCRUB_CHUNK})) WHERE key = 'scrub_id'`
];
// Then the rollups (and frozen totals) of the days ?1..?2 (rollups.mjs clearStatements), and
// scrub_day moves to ?2; once neither is left, scrub is ''.
const SCRUB_ROLLUPS = [false, true].map(frozen => [...clearStatements({ frozen }), "UPDATE settings SET value = ?2 WHERE key = 'scrub_day'"]);
const SCRUBBED = "UPDATE settings SET value = '' WHERE key = 'scrub'";
const ROLL_DAY = 'INSERT INTO roll_days (day, dirty, rolled_s) VALUES (?1, 0, ?2) ON CONFLICT (day) DO UPDATE SET dirty = 0, rolled_s = excluded.rolled_s';
// What the day's rollups took (?2 rows written by its INSERTs), after its first roll or a full re-roll.
const ROLL_ROWS = 'UPDATE roll_days SET rows = ?2 WHERE day = ?1';
// After a roll: rv goes up (every kept KPI part is then out of date) and, after a first
// roll, rolled_through moves to its day.
const ROLLED = "UPDATE settings SET value = CASE key WHEN 'rv' THEN CAST(CAST(value AS INTEGER) + 1 AS TEXT) ELSE ?1 END " +
  "WHERE key = 'rv' OR key = 'rolled_through' AND ?1 <> '' AND value < ?1";
const KEPT_CLEAN = `DELETE FROM kpi_cache WHERE made <> ${SETTING('rv')}`;
// A change of the links or of the facts behind kept parts (forget, link, unlink): rv goes up.
const RV_UP = "UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rv'";
// No day waits for a full re-roll or a recount any more (checked when written, so a zone
// change that came in between keeps the flag).
const REBUILT = "INSERT INTO settings (key, value) SELECT 'rebuild', '' WHERE NOT EXISTS (SELECT 1 FROM roll_days WHERE dirty >= 2) " +
  'ON CONFLICT (key) DO UPDATE SET value = excluded.value';
// Deleting facts, a few hundred sessions at a time, so that one run never writes more
// than about 15,000 rows (the daily purge, and the 5-minute cron catching up after a
// shorter retention): the facts of the oldest ?2 sessions that started before ?1 (the UTC
// start of the cutoff day ?3): their rounds, visits and marks; then the settings:
// facts_since moves to ?3 when no older session is left, else to the day after the newest
// of them (a day whose facts may be partly gone is never re-rolled), rv goes up (daily: on
// every purge, which also deletes frozen days and PCs; else when facts go), and
// legacy_until goes once every frozen row is gone (legacy: there are frozen tables); then
// the sessions. L: the wide scope's wall clock.
const CHUNK = 'SELECT id FROM st_sessions WHERE start_s < ?1 ORDER BY start_s LIMIT ?2';
function factsChunk(L, legacy, daily) {
  const since = 'CASE WHEN NOT EXISTS (SELECT 1 FROM st_sessions WHERE start_s < ?1 ORDER BY start_s LIMIT 1 OFFSET ?2) THEN ?3 ' +
    `ELSE date(${L(`(SELECT MAX(start_s) FROM (SELECT start_s FROM st_sessions WHERE start_s < ?1 ORDER BY start_s LIMIT ?2))`)}, 'unixepoch', '+1 day') END`;
  const frozenGone = Object.keys(TABLES).map(table => `NOT EXISTS (SELECT 1 FROM ${table})`).join(' AND ');
  return [`DELETE FROM st_rounds WHERE sid IN (${CHUNK})`, `DELETE FROM st_visits WHERE sid IN (${CHUNK})`, `DELETE FROM st_marks WHERE sid IN (${CHUNK})`,
    `UPDATE settings SET value = CASE key WHEN 'facts_since' THEN ${since} WHEN 'legacy_until' THEN '' ELSE CAST(CAST(value AS INTEGER) + 1 AS TEXT) END ` +
      `WHERE CASE key WHEN 'facts_since' THEN value < ${since} WHEN 'rv' THEN ${daily ? '1' : 'EXISTS (SELECT 1 FROM st_sessions WHERE start_s < ?1)'} ` +
      `WHEN 'legacy_until' THEN ${legacy ? `value <> '' AND value < ?4 AND ${frozenGone}` : '0'} ELSE 0 END`,
    `DELETE FROM st_sessions WHERE id IN (${CHUNK})`];
}
// The frozen aggregate days before ?1, at most a week of them per table a night.
const frozenChunk = table => `DELETE FROM ${table} WHERE day < MIN(?1, (SELECT date(MIN(day), '+7 days') FROM ${table}))`;
// The PCs last seen before ?1 (UTC seconds).
const PURGE_PCS = 'DELETE FROM st_pcs WHERE last_s < ?1';
const OLDEST_START = 'SELECT MIN(start_s) AS first FROM st_sessions';
// The storage guard starts removing round details up to the day ?1 (the database is ?2 bytes).
const TRIM_START = "INSERT INTO settings (key, value) VALUES ('trim_to', ?1), ('trimmed_size', ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value";
// Then the 5-minute cron removes them a few hundred sessions at a time: the rounds of the
// oldest ?3 sessions with rounds that started in [?1, ?2) (?2: trim_to's start, ?4); and
// trimmed_before moves to ?4 when none is left, else to the day after the newest of them.
const TRIM_FROM = 'SELECT s.id FROM st_sessions s WHERE s.start_s >= ?1 AND s.start_s < ?2 AND EXISTS (SELECT 1 FROM st_rounds r WHERE r.sid = s.id) ' +
  'ORDER BY s.start_s';
const trimChunk = L => [
  `UPDATE settings SET value = CASE WHEN NOT EXISTS (${TRIM_FROM} LIMIT 1 OFFSET ?3) THEN ?4 ELSE ` +
    `date(${L(`(SELECT MAX(start_s) FROM st_sessions WHERE id IN (${TRIM_FROM} LIMIT ?3))`)}, 'unixepoch', '+1 day') END WHERE key = 'trimmed_before'`,
  `DELETE FROM st_rounds WHERE sid IN (${TRIM_FROM} LIMIT ?3)`, RV_UP, KEPT_CLEAN];

/* ------------------------------------------------------------ settings */
// GET /v1/admin/settings: the settings and today's usage (as PROBE), the latest size, the
// zones the PCs seen since ?2 report, the PCs known and seen since ?2, and the rolled days
// since facts_since waiting for a re-roll, for a full one, and clean (and while the
// upgrade's clearing is not done, the rolled days it has left).
const SETTINGS_READ = "SELECT (SELECT value FROM meta WHERE key = 'schema') AS schema, (SELECT json_group_object(key, value) FROM settings) AS settings, " +
  '(SELECT json_array(reads, writes, rebuild_reads, export_reads, size) FROM usage WHERE day = ?1) AS usage, ' +
  '(SELECT size FROM usage WHERE size > 0 ORDER BY day DESC LIMIT 1) AS size, ' +
  "(SELECT json_group_array(json_array(z, n)) FROM (SELECT z, COUNT(*) AS n FROM st_pcs WHERE last_s >= ?2 AND z <> '' GROUP BY z ORDER BY 2 DESC, z)) AS detected, " +
  '(SELECT json_array(COUNT(*), TOTAL(last_s >= ?2)) FROM st_pcs) AS pcs, ' +
  `(SELECT json_array(TOTAL(dirty > 0), TOTAL(dirty = 2), TOTAL(dirty = 0)) FROM roll_days WHERE day >= ${SETTING('facts_since')}) AS rebuild, ` +
  `CASE WHEN IFNULL(${SETTING('scrub')}, '') <> '' THEN (SELECT COUNT(*) FROM roll_days WHERE day > ${SETTING('scrub_day')}) END AS scrub_days`;
const WEEK_START = "UPDATE settings SET value = CASE key WHEN 'week_start' THEN ?1 ELSE 'owner' END WHERE key IN ('week_start', 'week_source')";
const KEEP_DAYS = "UPDATE settings SET value = ?1 WHERE key = 'keep_days'";

/* ------------------------------------------------------------ the KPIs */
// The KPI groups: their key fields and the sums they read, from the frozen aggregates (the
// days up to legacy_until; a sum milestone 2 did not have is 0 there), from the rollups
// (the rolled days) and from the rollups' SELECT over the days not rolled yet. The rows of
// every a of a day add up (a is '' since schema 5). A day row also says where it came from
// (part: 0 the frozen aggregates, 1 the facts), because the data-quality shares read the
// facts only. Rows are arrays: the key fields, then the sums, whose indexes are AT[group][column].
const KPI = {
  days: { table: 'agg_days', rollup: 'r_day', keys: ['day', 'part'], sums: [...TABLES.agg_days.sums, 'v2_sessions', 'clock_r', 'unclosed', 'why_i', ...CWV_COLS] },
  games: { table: 'agg_games', rollup: 'r_game_day', keys: ['slug'],
    sums: [...TABLES.agg_games.sums, 'hearts_on', 'hearts_off', 'tu_start', 'tu_done', 'wall_s', 'inputs', 'score_sum', 'score_n', 'unended', 'duo',
      'org_opens', 'org_engaged_ms', 'org_b25', 'org_s2m', ...LD, ...ERR_SUB_COLS] },
  levels: { table: 'agg_levels', rollup: 'r_level_day', keys: ['slug', 'id'], sums: [...TABLES.agg_levels.sums, 'score_sum', 'score_n', 'unended'] },
  sources: { table: 'agg_sources', rollup: 'r_source_day', keys: ['src'], sums: [...TABLES.agg_sources.sums, 'engaged_ms', 'bounces_25s'] },
  devices: { table: 'agg_devices', rollup: 'r_device_day', keys: ['cores', 'mem', 'screen'], sums: [...TABLES.agg_devices.sums, ...LD] }
};
const GROUPS = Object.keys(KPI);
const AT = Object.fromEntries(GROUPS.map(name => [name, Object.fromEntries(KPI[name].sums.map((c, i) => [c, i]))]));
const D = AT.days, G = AT.games, L = AT.levels, S = AT.sources, V = AT.devices;
const G_RT = RT.map(c => G[c]), G_IL = IL.map(c => G[c]), G_REPLAY = REPLAY.map(c => G[c]), G_PLAYS = PLAYS.map(c => G[c]);
const G_LD = LD.map(c => G[c]), V_LD = LD.map(c => V[c]);
const G_ERRORS = ERRORS.map(kind => G['error_' + kind]), G_SOURCES = SOURCES.map(src => G['src_' + src]);
// A statement's rows as one JSON text of arrays, in the order of `columns`: the Worker then
// parses one string instead of making an object of every row (CPU it is billed for). A row
// of more than 32 columns comes as an array of arrays (rollups.mjs jsonArray): flat() it.
const asRows = (text, columns) => `SELECT json_group_array(${jsonArray(columns)}) AS rows FROM (${text})`;
const NESTED = Object.fromEntries(GROUPS.map(name => [name, KPI[name].keys.length + KPI[name].sums.length > ARGS]));
// A group over the frozen days ?1..?2 (only on a database milestone 2 used) and the rolled
// days ?3..?4.
function closedGroup(name, legacy) {
  const { table, rollup, keys, sums } = KPI[name], frozen = new Set(TABLES[table].sums);
  const part = (from, days, mark) => `SELECT ${keys.map(c => c === 'part' ? `${mark} AS part` : c).join(', ')}, ` +
    sums.map(c => from === table && !frozen.has(c) ? `0 AS ${c}` : c).join(', ') + ` FROM ${from} WHERE day BETWEEN ${days}`;
  const parts = [...(legacy ? [part(table, '?1 AND ?2', 0)] : []), part(rollup, '?3 AND ?4', 1)];
  return asRows(`SELECT ${keys.join(', ')}, ${sums.map(c => `CAST(TOTAL(${c}) AS INTEGER) AS ${c}`).join(', ')} FROM (${parts.join(' UNION ALL ')}) ` +
    `GROUP BY ${keys.join(', ')}`, [...keys, ...sums]);
}
const CLOSED_GROUPS = [false, true].map(legacy => GROUPS.map(name => closedGroup(name, legacy)));
// A group of a whole answer: the closed part's rows (kept in kpi_cache under ?3) and the
// group over the days not rolled yet from the facts (the UTC seconds [?1, ?2) of the scope;
// none without one), added up per key in SQL.
const columnPath = (i, n) => n > ARGS ? `'$[${Math.floor(i / ARGS)}][${i % ARGS}]'` : `'$[${i}]'`;
function mergedGroup(name, scope) {
  const { keys, sums, rollup } = KPI[name], columns = [...keys, ...sums];
  const parts = [`SELECT ${columns.map((c, i) => `value ->> ${columnPath(i, columns.length)} AS ${c}`).join(', ')} ` +
    `FROM json_each((SELECT rows FROM kpi_cache WHERE key = ?3), '$.${name}')`];
  if (scope) parts.push(`SELECT ${keys.map(c => c === 'part' ? '1 AS part' : c).join(', ')}, ${sums.join(', ')} FROM (${rollupSelect(rollup, scope)})`);
  return asRows(`SELECT ${keys.join(', ')}, ${sums.map(c => `CAST(TOTAL(${c}) AS INTEGER) AS ${c}`).join(', ')} FROM (${parts.join(' UNION ALL ')}) ` +
    `GROUP BY ${keys.join(', ')}`, columns);
}
// First-time opens (plays_b = 0) per (slug, PC) over rolled days, kept in kpi_cache so raw
// PC pairs stay in D1 and SQL aggregates cross-session repeat opens down to one count per game.
const CLOSED_PC_GAMES = 'SELECT json_group_array(json_array(slug, p, n)) AS rows FROM (' +
  'SELECT slug, p, CAST(TOTAL(first_opens) AS INTEGER) AS n FROM r_pc_game_day WHERE day BETWEEN ?3 AND ?4 GROUP BY 1, 2)';
function mergedPcRepeats(scope) {
  const parts = ["SELECT value ->> '$[0]' AS slug, value ->> '$[1]' AS p, value ->> '$[2]' AS n " +
    "FROM json_each((SELECT rows FROM kpi_cache WHERE key = ?3), '$.pc_games')"];
  if (scope) parts.push(`SELECT slug, p, first_opens AS n FROM (${rollupSelect('r_pc_game_day', scope)})`);
  return 'SELECT json_group_array(json_array(slug, repeat_opens)) AS rows FROM (' +
    'SELECT slug, CAST(TOTAL(CASE WHEN n > 1 THEN n - 1 ELSE 0 END) AS INTEGER) AS repeat_opens FROM (' +
    `SELECT slug, p, TOTAL(n) AS n FROM (${parts.join(' UNION ALL ')}) GROUP BY 1, 2` +
    ') GROUP BY 1 HAVING repeat_opens > 0)';
}
// Direct uncached PC repeat count fallback when an oversized (>1.8 MB) closed part skips kpi_cache.
function directPcRepeats(scope) {
  const parts = ['SELECT slug, p, first_opens AS n FROM r_pc_game_day WHERE day BETWEEN ?3 AND ?4'];
  if (scope) parts.push(`SELECT slug, p, first_opens AS n FROM (${rollupSelect('r_pc_game_day', scope)})`);
  return 'SELECT json_group_array(json_array(slug, repeat_opens)) AS rows FROM (' +
    'SELECT slug, CAST(TOTAL(CASE WHEN n > 1 THEN n - 1 ELSE 0 END) AS INTEGER) AS repeat_opens FROM (' +
    `SELECT slug, p, TOTAL(n) AS n FROM (${parts.join(' UNION ALL ')}) GROUP BY 1, 2` +
    ') GROUP BY 1 HAVING repeat_opens > 0)';
}
// The rest, as JSON: the engaged ms per day by the wire version of the session's PC ('3',
// '2': the old portal), the PCs (their codes) that played, per-game recent-7d vs prior-21d
// organic + perf windows (for engagement & performance regression alerts), daily fleet perf
// aggregates (including error subcategories), dominant deploy build hash per day (for vertical
// deploy-version markers), and per-deploy build performance, portal Web Vitals & release provenance.
const extras = (kinds, pcs, windows, perfDays, builds, buildPerf) => `SELECT (SELECT json_group_array(json_array(day, k2, ms)) FROM (${kinds})) AS kinds, ` +
  `(SELECT json_group_array(p) FROM (${pcs})) AS pcs, ` +
  `(SELECT json_group_array(json_array(slug, rec, opens, ms, b25, all_opens, f0, f_all, loads, load_ms, errs)) FROM (${windows})) AS windows, ` +
  `(SELECT json_group_array(json_array(day, opens, f0, f_all, f3, loads, load_ms, il_slow, il_all, et, ex, el, ld0, ld1, ld2, ld3, ld4, ew, es, eb)) FROM (${perfDays})) AS perfDays, ` +
  `(SELECT json_group_array(json_array(day, k, n)) FROM (${builds})) AS builds, ` +
  `(SELECT json_group_array(json_array(k, min_day, max_day, sessions, lcp_n, lcp_sum, lcp_good, inp_n, inp_good, opens, f0, f_all, f3, loads, load_ms, errs, ld0, ld1, ld2, ld3, ld4, wire, first_start_s, max_start_s, fcp_n, fcp_sum, ew, es, eb, json(rel))) FROM (${buildPerf})) AS buildPerf`;
const EXTRAS = ['kinds', 'pcs', 'windows', 'perfDays', 'builds', 'buildPerf'];
// Global first-seen second per build: O(log N) covering index seek on r_build_day_k (survives
// 400d fact purge), falling back to st_sessions_k for today's unrolled deploys.
const BUILD_FIRST_S = 'COALESCE((SELECT MIN(b2.first_s) FROM r_build_day b2 WHERE b2.k = g.k AND b2.first_s > 0), ' +
  '(SELECT MIN(s2.start_s) FROM st_sessions s2 WHERE s2.k = g.k))';
const buildPerfFrom = (from, where) =>
  'SELECT g.*, ' + BUILD_FIRST_S + ' AS first_start_s, ' +
  'CASE WHEN rel.k IS NOT NULL THEN json_array(rel.commit_sha, rel.ref, rel.title, rel.deployed_at, rel.games_added, rel.pr_url) END AS rel ' +
  'FROM (SELECT b.k AS k, MIN(b.day) AS min_day, MAX(b.day) AS max_day, ' +
  'CAST(TOTAL(b.sessions) AS INTEGER) AS sessions, ' +
  'CAST(TOTAL(b.cwv_n) AS INTEGER) AS lcp_n, CAST(TOTAL(b.lcp_sum) AS INTEGER) AS lcp_sum, CAST(TOTAL(b.lcp_good) AS INTEGER) AS lcp_good, ' +
  'CAST(TOTAL(b.inp_n) AS INTEGER) AS inp_n, CAST(TOTAL(b.inp_good) AS INTEGER) AS inp_good, ' +
  'CAST(TOTAL(b.opens) AS INTEGER) AS opens, CAST(TOTAL(b.f0) AS INTEGER) AS f0, ' +
  'CAST(TOTAL(b.f0 + b.f1 + b.f2 + b.f3) AS INTEGER) AS f_all, CAST(TOTAL(b.f3) AS INTEGER) AS f3, ' +
  'CAST(TOTAL(b.loads) AS INTEGER) AS loads, CAST(TOTAL(b.load_ms) AS INTEGER) AS load_ms, ' +
  'CAST(TOTAL(b.errors) AS INTEGER) AS errs, ' +
  'CAST(TOTAL(b.ld0) AS INTEGER) AS ld0, CAST(TOTAL(b.ld1) AS INTEGER) AS ld1, CAST(TOTAL(b.ld2) AS INTEGER) AS ld2, ' +
  'CAST(TOTAL(b.ld3) AS INTEGER) AS ld3, CAST(TOTAL(b.ld4) AS INTEGER) AS ld4, ' +
  'MAX(b.wire) AS wire, MAX(b.last_s) AS max_start_s, ' +
  'CAST(TOTAL(b.fcp_n) AS INTEGER) AS fcp_n, CAST(TOTAL(b.fcp_sum) AS INTEGER) AS fcp_sum, ' +
  'CAST(TOTAL(b.err_webgl) AS INTEGER) AS ew, CAST(TOTAL(b.err_script) AS INTEGER) AS es, CAST(TOTAL(b.err_boot) AS INTEGER) AS eb ' +
  `FROM ${from} b${where ? ' WHERE ' + where : ''} GROUP BY b.k) g LEFT JOIN releases rel ON rel.k = g.k`;
// Over the rolled days ?3..?4 (and ?7..?9 split at ?8 for the 7d-vs-21d trend windows).
const CLOSED_EXTRAS = extras(
  `SELECT x.day AS day, ${statK2('x')} AS k2, TOTAL(x.ms) AS ms FROM r_stat x WHERE x.day IN (SELECT day FROM roll_days WHERE day BETWEEN ?3 AND ?4) ` +
    `AND x.a IN ${A_LIST} AND x.metric = 'sesslen' AND x.slug = '' GROUP BY 1, 2`,
  "SELECT DISTINCT p FROM r_pc_day WHERE day BETWEEN ?3 AND ?4 AND p <> ''",
  'SELECT slug, CASE WHEN day >= ?8 THEN 1 ELSE 0 END AS rec, CAST(TOTAL(org_opens) AS INTEGER) AS opens, ' +
    'CAST(TOTAL(org_engaged_ms) AS INTEGER) AS ms, CAST(TOTAL(org_b25) AS INTEGER) AS b25, ' +
    'CAST(TOTAL(opens) AS INTEGER) AS all_opens, CAST(TOTAL(f0) AS INTEGER) AS f0, ' +
    'CAST(TOTAL(f0 + f1 + f2 + f3) AS INTEGER) AS f_all, CAST(TOTAL(loads) AS INTEGER) AS loads, ' +
    'CAST(TOTAL(load_ms) AS INTEGER) AS load_ms, CAST(TOTAL(error_t + error_x + error_l) AS INTEGER) AS errs ' +
    'FROM r_game_day WHERE day BETWEEN ?7 AND ?9 GROUP BY 1, 2',
  'SELECT day, CAST(TOTAL(opens) AS INTEGER) AS opens, CAST(TOTAL(f0) AS INTEGER) AS f0, ' +
    'CAST(TOTAL(f0 + f1 + f2 + f3) AS INTEGER) AS f_all, CAST(TOTAL(f3) AS INTEGER) AS f3, ' +
    'CAST(TOTAL(loads) AS INTEGER) AS loads, CAST(TOTAL(load_ms) AS INTEGER) AS load_ms, ' +
    'CAST(TOTAL(il4 + il5) AS INTEGER) AS il_slow, CAST(TOTAL(il0 + il1 + il2 + il3 + il4 + il5) AS INTEGER) AS il_all, ' +
    'CAST(TOTAL(error_t) AS INTEGER) AS et, CAST(TOTAL(error_x) AS INTEGER) AS ex, CAST(TOTAL(error_l) AS INTEGER) AS el, ' +
    LD.map(c => `CAST(TOTAL(${c}) AS INTEGER) AS ${c}`).join(', ') +
    ', CAST(TOTAL(err_webgl) AS INTEGER) AS ew, CAST(TOTAL(err_script) AS INTEGER) AS es, CAST(TOTAL(err_boot) AS INTEGER) AS eb' +
    ' FROM r_game_day WHERE day BETWEEN ?3 AND ?4 GROUP BY 1',
  'SELECT day, k, sessions AS n FROM r_build_day WHERE day BETWEEN ?3 AND ?4',
  buildPerfFrom('r_build_day', 'b.day BETWEEN ?3 AND ?4'));
const openExtras = (scope, trendScope) => {
  const tScope = trendScope || scope;
  return extras(
    `SELECT ${scope.day} AS day, ${WIRE_KIND} AS k2, TOTAL(v.engaged_ms) AS ms FROM st_sessions s LEFT JOIN st_visits v ON v.sid = s.id ` +
    'WHERE s.start_s >= ?1 AND s.start_s < ?2 GROUP BY 1, 2',
    "SELECT DISTINCT s.p AS p FROM st_sessions s WHERE s.start_s >= ?1 AND s.start_s < ?2 AND s.p <> ''",
    `SELECT v.slug AS slug, CASE WHEN ${tScope.day} >= ?5 THEN 1 ELSE 0 END AS rec, ` +
    "CAST(TOTAL(v.t_open IS NOT NULL AND IFNULL(v.src, '') <> 'surprise') AS INTEGER) AS opens, " +
    "CAST(TOTAL(CASE WHEN v.t_open IS NOT NULL AND IFNULL(v.src, '') <> 'surprise' THEN v.engaged_ms END) AS INTEGER) AS ms, " +
    "CAST(TOTAL(v.t_open IS NOT NULL AND IFNULL(v.src, '') <> 'surprise' AND v.engaged_ms < 25000) AS INTEGER) AS b25, " +
    'CAST(TOTAL(v.t_open IS NOT NULL) AS INTEGER) AS all_opens, CAST(TOTAL(v.f0) AS INTEGER) AS f0, ' +
    'CAST(TOTAL(IFNULL(v.f0, 0) + IFNULL(v.f1, 0) + IFNULL(v.f2, 0) + IFNULL(v.f3, 0)) AS INTEGER) AS f_all, ' +
    'CAST(TOTAL(v.load_ms IS NOT NULL) AS INTEGER) AS loads, CAST(TOTAL(v.load_ms) AS INTEGER) AS load_ms, ' +
    'CAST(TOTAL(v.err IS NOT NULL) AS INTEGER) AS errs ' +
    `FROM st_sessions s JOIN st_visits v ON v.sid = s.id WHERE s.start_s >= ?7 AND s.start_s < ?8 ` +
    `AND ${tScope.day} >= ?4 AND ${tScope.day} <= ?6 GROUP BY 1, 2`,
    `SELECT ${scope.day} AS day, CAST(TOTAL(v.t_open IS NOT NULL) AS INTEGER) AS opens, CAST(TOTAL(v.f0) AS INTEGER) AS f0, ` +
    'CAST(TOTAL(IFNULL(v.f0, 0) + IFNULL(v.f1, 0) + IFNULL(v.f2, 0) + IFNULL(v.f3, 0)) AS INTEGER) AS f_all, CAST(TOTAL(v.f3) AS INTEGER) AS f3, ' +
    'CAST(TOTAL(v.load_ms IS NOT NULL) AS INTEGER) AS loads, CAST(TOTAL(v.load_ms) AS INTEGER) AS load_ms, ' +
    'CAST(TOTAL(IFNULL(v.il4, 0) + IFNULL(v.il5, 0)) AS INTEGER) AS il_slow, ' +
    'CAST(TOTAL(IFNULL(v.il0, 0) + IFNULL(v.il1, 0) + IFNULL(v.il2, 0) + IFNULL(v.il3, 0) + IFNULL(v.il4, 0) + IFNULL(v.il5, 0)) AS INTEGER) AS il_all, ' +
    "CAST(TOTAL(v.err = 't') AS INTEGER) AS et, CAST(TOTAL(v.err = 'x') AS INTEGER) AS ex, CAST(TOTAL(v.err = 'l') AS INTEGER) AS el, " +
    'CAST(TOTAL(v.load_ms < 250) AS INTEGER) AS ld0, CAST(TOTAL(v.load_ms >= 250 AND v.load_ms < 500) AS INTEGER) AS ld1, ' +
    'CAST(TOTAL(v.load_ms >= 500 AND v.load_ms < 1000) AS INTEGER) AS ld2, CAST(TOTAL(v.load_ms >= 1000 AND v.load_ms < 2500) AS INTEGER) AS ld3, ' +
    'CAST(TOTAL(v.load_ms >= 2500) AS INTEGER) AS ld4, ' +
    "CAST(TOTAL(v.err_sub = 'webgl') AS INTEGER) AS ew, CAST(TOTAL(v.err_sub IN ('script', 'reject')) AS INTEGER) AS es, CAST(TOTAL(v.err_sub = 'boot') AS INTEGER) AS eb " +
    'FROM st_sessions s JOIN st_visits v ON v.sid = s.id WHERE s.start_s >= ?1 AND s.start_s < ?2 GROUP BY 1',
    `SELECT ${scope.day} AS day, +s.k AS k, COUNT(*) AS n FROM st_sessions s WHERE s.start_s >= ?1 AND s.start_s < ?2 AND +s.k <> '' GROUP BY 1, 2`,
    buildPerfFrom(`(${rollupSelect('r_build_day', scope)})`, ''));
};
// The closed part of a KPI answer, made and kept in kpi_cache by SQL (key ?5, rv ?6) unless
// it is kept already or exceeds maxBytes (D1's 2 MB row limit), so that it never passes through
// the Worker: LIMIT 1 prevents SQLite from pushing LENGTH() down and evaluating the aggregate twice.
const keptBySql = (key, json, maxBytes = KEPT_SQL_MAX) =>
  `INSERT INTO kpi_cache (key, made, rows) SELECT ${key}, ?6, val FROM (` +
  `SELECT ${json} AS val WHERE NOT EXISTS (SELECT 1 FROM kpi_cache WHERE key = ${key}) LIMIT 1` +
  `) WHERE LENGTH(CAST(val AS BLOB)) <= ${maxBytes}`;
const closedPart = (legacy, maxBytes = KEPT_SQL_MAX) => keptBySql('?5', 'json_object(' + GROUPS.map((name, i) => `'${name}', json((${CLOSED_GROUPS[legacy ? 1 : 0][i]}))`)
  .concat(`'pc_games', json((${CLOSED_PC_GAMES}))`)
  .concat(`'extras', json((SELECT json_object(${EXTRAS.map(k => `'${k}', json(${k})`).join(', ')}) FROM (${CLOSED_EXTRAS})))`).join(', ') + ')', maxBytes);
const CLOSED_PARTS = [false, true].map(legacy => closedPart(legacy, KEPT_SQL_MAX));
// The closed part's extras (kept under ?3) and the facts' (the scope's [?1, ?2), plus ?7..?8 for trend windows).
const mergedExtras = (scope, trendScope) => "SELECT (SELECT rows -> '$.extras' FROM kpi_cache WHERE key = ?3) AS kept" +
  (scope ? `, x.* FROM (${openExtras(scope, trendScope)}) x` : '');
// The kept parts of an answer (their keys: the JSON array ?1).
const KEPT_ONLY = 'SELECT key, rows FROM kpi_cache WHERE key IN (SELECT value FROM json_each(?1))';
// Keeps parts made with rv ?1: n of them, each a key and its JSON text (?2, ?3, then ?4,
// ?5, ...), bound as they are, so that no text is escaped into a JSON parameter.
const keptPut = n => 'INSERT INTO kpi_cache (key, made, rows) VALUES ' +
  Array.from({ length: n }, (_, i) => `(?${2 * i + 2}, ?1, ?${2 * i + 3})`).join(', ') +
  ' ON CONFLICT (key) DO UPDATE SET made = excluded.made, rows = excluded.rows';
// Live sessions: how many, and on how many PCs (those with a code).
const LIVE_TOTAL = "SELECT COUNT(*) AS sessions, COUNT(DISTINCT NULLIF(l.p, '')) AS pcs FROM live l WHERE l.seen_minute > ?1";

const round = (x, digits) => { const f = 10 ** digits; return Math.round(x * f) / f; };
const ratio = (a, b) => b ? round(a / b, 4) : null;
const mean = (sum, n, digits) => n ? round(sum / n, digits) : null;
const minutes = ms => round(ms / 60000, 1);
const natural = (a, b) => a < b ? -1 : a > b ? 1 : 0;
// The same order as localeCompare(b, 'en', { numeric: true }), without a new collator per call.
const numeric = new Intl.Collator('en', { numeric: true }).compare;
const byLevel = (a, b) => natural(a.slug, b.slug) || numeric(a.id, b.id) || natural(a.id, b.id);
// Every group is shown: its key fields, its distinct sessions and its numbers.
const group = (key, sessions, build) => ({ ...key, sessions, ...build() });

// KPI rows are arrays: `keys` key fields, then the sums. sumRows adds up the rows of each
// group (the same group can come from the frozen aggregates, the rollups and the facts)
// into { key, v }, v being the sums as an array indexed through AT; the rows are never changed.
function sumRows(rows, keys) {
  const map = new Map();
  for (const row of rows) {
    const id = keys === 1 ? row[0] : keys === 2 ? row[0] + ' ' + row[1] : row.slice(0, keys).join(' '), entry = map.get(id);
    if (!entry) map.set(id, { key: row.slice(0, keys), v: row.slice(keys) });
    else for (let i = keys; i < row.length; i++) entry.v[i - keys] += row[i];
  }
  return map;
}
const sumInto = (map, id, v) => {
  const into = map.get(id);
  if (!into) map.set(id, v.slice());
  else for (let i = 0; i < v.length; i++) into[i] += v[i];
};
const vector = (v, at, columns) => columns.map(c => v[at[c]]);
const pick = (v, indexes) => indexes.map(i => v[i]);
const frames = (v, at) => {
  const counts = vector(v, at, F), all = counts.reduce((a, b) => a + b, 0);
  return { counts, smoothShare: ratio(counts[0], all), stallShare: ratio(counts[3], all) };
};
const codes = (v, at) => {
  const out = {};
  for (const c of CODES) out[c] = v[at[c]];
  return out;
};
// KPI rows as arrays, from a statement's one JSON text (asRows).
const arrays = result => JSON.parse(result.results[0].rows);

// Options: retentionDays (the facts' default retention; the owner's keep_days setting
// wins), openCacheMs (how long the answers' parts for the days not rolled yet are kept and
// shared between instances, per slot of that length; 0 computes them on every request, as
// the Node host does), guards (the thresholds of GUARDS), exportLimits (smaller export
// pages), for tests. The store's work is all in SQL on db; JavaScript folds one batch's
// events and assembles small answers.
export function openStore(db, { retentionDays = RETENTION_DAYS, openCacheMs = 0, guards = {}, exportLimits = {}, keptSqlMax = KEPT_SQL_MAX } = {}) {
  let ready = null, sweptMinute = -1, conf = null;
  const sql = text => db.prepare(text);
  // A statement with exactly as many values as it has parameters.
  const bound = (text, values) => sql(text).bind(...values.slice(0, slots(text)));
  const limits = { ...GUARDS, ...guards };
  const sqlMax = Math.max(0, Math.floor(Number(keptSqlMax) || 0));
  const closedParts = sqlMax === KEPT_SQL_MAX ? CLOSED_PARTS : [false, true].map(legacy => closedPart(legacy, sqlMax));

  /* ---------------------------------------------- usage and settings */
  // D1 usage of this instance, per UTC day, until it is flushed (at most once a minute).
  // Reads of re-rolls also count as rebuild reads, and reads of export pages as export reads.
  const pending = new Map();
  let flushedMinute = -1;
  function meter(results, now, rebuild = false, exported = false) {
    const day = utcDay(now);
    let c = pending.get(day);
    if (!c) pending.set(day, c = { reads: 0, writes: 0, rebuild: 0, export: 0, size: 0 });
    for (const { meta = {} } of results) {
      c.reads += meta.rows_read || 0;
      c.writes += meta.rows_written || 0;
      if (rebuild) c.rebuild += meta.rows_read || 0;
      if (exported) c.export += meta.rows_read || 0;
      if (meta.size_after > 0) c.size = meta.size_after;
    }
  }
  // The settings, today's usage and when they were read, from a PROBE row.
  function remember(row, now) {
    const s = JSON.parse(row.settings || '{}'), u = row.usage ? JSON.parse(row.usage) : [0, 0, 0, 0, 0];
    conf = {
      at: now, tz: s.tz || 'UTC', tzSource: s.tz_source || 'none', tzEpoch: s.tz_epoch || '0', factsSince: s.facts_since || '',
      legacyUntil: s.legacy_until || '', v3Since: s.v3_since || '', rolledThrough: s.rolled_through || '', rv: s.rv || '1',
      weekStart: s.week_start || 'mon', weekSource: s.week_source || 'auto', keepDays: Number(s.keep_days) || 0,
      trimmedBefore: s.trimmed_before || '', trimmedSize: Number(s.trimmed_size) || 0, trimTo: s.trim_to || '', rebuild: s.rebuild ?? '1',
      scrub: s.scrub || '', scrubId: Number(s.scrub_id) || 0, scrubEnd: Number(s.scrub_end) || 0,
      usage: { day: utcDay(now), reads: u[0], writes: u[1], rebuild: u[2], export: u[3], size: u[4] }
    };
  }
  // One db.batch: this instance's usage is flushed first when a minute has passed, then the
  // settings and today's usage are read again when the copy is old (unless the statements
  // read them themselves: fresh, and then remember() them), so that what is read already
  // holds the flush; and every result's meta is metered. Answers the results of `statements`.
  async function run(statements, now, { rebuild = false, exported = false, fresh = false } = {}) {
    const refresh = !fresh && (!conf || now - conf.at >= SETTINGS_MS), minute = Math.floor(now / MINUTE_MS);
    const flush = minute !== flushedMinute ? takePending() : [];
    const list = [...flush.map(([day, c]) => usageStatement(day, c)), ...(refresh ? [sql(PROBE).bind(utcDay(now))] : []), ...statements];
    let results;
    try {
      results = await db.batch(list);
    } catch (error) {
      // Nothing was written: the counts wait for the next flush.
      restorePending(flush);
      throw error;
    }
    if (flush.length) flushedMinute = minute;
    if (refresh) remember(results[flush.length].results[0], now);
    // Read before this batch (or by the caller from its own statements, which came after the flush).
    else if (!fresh) addFlushed(flush);
    meter(results, now, rebuild, exported);
    return results.slice(flush.length + (refresh ? 1 : 0));
  }
  // This instance's counts of every day, taken out to be written (W15).
  function takePending() {
    const list = [...pending].filter(([, c]) => c.reads || c.writes || c.rebuild || c.export);
    pending.clear();
    return list;
  }
  const usageStatement = (day, c) => sql(USAGE).bind(day, c.reads, c.writes, c.rebuild, c.export, c.size);
  function restorePending(list) {
    for (const [day, c] of list) for (const [k, n] of Object.entries(c)) addPending(day, k, n);
  }
  function addFlushed(list) {
    for (const [day, c] of list) if (conf && conf.usage.day === day) for (const key of ['reads', 'writes', 'rebuild', 'export']) conf.usage[key] += c[key];
  }
  // Writes this instance's counts now, with `extra` statements: the crons end with this, so
  // that a cron's own rows reach `usage` even when its instance runs nothing else (a Worker
  // may run each cron in a new one). Answers the results of `extra`, or null when the
  // batch failed (the counts then wait for the next flush).
  async function flushNow(now, extra = []) {
    const flush = takePending(), day = utcDay(now);
    if (!flush.length && !extra.length) return [];
    let mine = flush.find(([d]) => d === day);
    if (!mine) flush.push(mine = [day, { reads: 0, writes: 0, rebuild: 0, export: 0, size: 0 }]);
    // Each statement of this batch writes one row (a usage row, a roll_days row): counted in
    // advance, since nothing runs after it to count them.
    mine[1].writes += extra.length + flush.length;
    try {
      const results = await db.batch([...extra, ...flush.map(([d, c]) => usageStatement(d, c))]);
      flushedMinute = Math.floor(now / MINUTE_MS);
      addFlushed(flush);
      return results.slice(0, extra.length);
    } catch {
      mine[1].writes -= extra.length + flush.length;
      restorePending(flush);
      return null;
    }
  }
  function addPending(day, key, n) {
    const c = pending.get(day) || pending.set(day, { reads: 0, writes: 0, rebuild: 0, export: 0, size: 0 }).get(day);
    c[key] = key === 'size' ? c.size || n : c[key] + n;
  }
  // Today's (UTC) usage of every instance, as far as this one knows: rows read, written and
  // read by re-rolls, and the latest database size.
  function usageToday(now) {
    const day = utcDay(now), known = conf && conf.usage.day === day ? conf.usage : null, mine = pending.get(day);
    const sum = key => (known ? known[key] : 0) + (mine ? mine[key] : 0);
    return { day, reads: sum('reads'), writes: sum('writes'), rebuild: sum('rebuild'), export: sum('export'),
      size: mine?.size || known?.size || 0 };
  }
  const writesToday = now => usageToday(now).writes;

  /* ----------------------------------------------------------- schema */
  // Creates or upgrades the tables, one version step per call: 'migrated' when this call
  // changed the schema (a Worker then answers 503 and does nothing else in that request),
  // 'ready' when it is current. A newer schema is refused. Schema 4 becomes schema 5 in one
  // step (MIGRATE_5), and schema 3 (milestone 2) too: the facts and rollups next to its
  // frozen aggregates, whose age bands the 5-minute cron then clears.
  async function init(now) {
    // Before the settings are known, so these batches are metered here.
    const batch = async statements => { const results = await db.batch(statements); meter(results, now); return results; };
    let probed = null;
    try {
      const [probe] = await batch([sql(PROBE).bind(utcDay(now))]);
      const row = probe.results[0];
      if (row.schema === SCHEMA_VERSION) {
        if (row.idx_n < 3) await batch([sql(PCS_INDEX), sql(SESSIONS_K_INDEX), sql(BUILD_DAY_K_INDEX)]);
        remember(row, now);
        return 'ready';
      }
      if (row.schema != null) probed = row.schema;
    } catch { /* before schema 4: the full check follows */ }
    let version = probed;
    if (version === null) {
      const [, meta] = await batch([sql(META), sql("SELECT value FROM meta WHERE key = 'schema'")]);
      version = meta.results[0]?.value ?? 0;
    }
    if (version > SCHEMA_VERSION) throw new Error(`database schema ${version} is newer than this server (${SCHEMA_VERSION})`);
    if (version === SCHEMA_VERSION) {
      const [probe] = await batch([sql(PROBE).bind(utcDay(now))]);
      const row = probe.results[0];
      if (row.idx_n < 3) await batch([sql(PCS_INDEX), sql(SESSIONS_K_INDEX), sql(BUILD_DAY_K_INDEX)]);
      remember(row, now);
      return 'ready';
    }
    async function missingColumns(spec) {
      const checks = Object.keys(spec).map(table => sql(`PRAGMA table_info(${table})`));
      const results = await batch(checks);
      const add = [];
      Object.entries(spec).forEach(([table, cols], i) => {
        const have = new Set(results[i].results.map(r => r.name));
        for (const item of cols) {
          const [col, def] = Array.isArray(item) ? item : [item, INT0];
          if (!have.has(col)) add.push(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
        }
      });
      return add;
    }
    let steps;
    if (version === 7) {
      // Safe additive upgrade from schema 7 -> 8 (<= 20 statements, zero row rewrites):
      // r_day.fcp_n, r_build_day (+ r_build_day_k), r_build_game_day, releases, and incremental recount.
      const [dayCols, buildTbls] = await batch([
        sql('PRAGMA table_info(r_day)'),
        sql("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('r_build_day', 'r_build_game_day')")
      ]);
      const add = dayCols.results.some(r => r.name === 'fcp_n') ? [] : [`ALTER TABLE r_day ADD COLUMN fcp_n ${INT0}`];
      const needRecount = add.length > 0 || (buildTbls.results[0]?.n || 0) < 2;
      steps = [...add, ROLLUP_DDL.r_build_day, BUILD_DAY_K_INDEX, ROLLUP_DDL.r_build_game_day, RELEASES_DDL,
        PCS_INDEX, SESSIONS_K_INDEX, 'DELETE FROM kpi_cache',
        ...(needRecount ? [MIGRATE_RECOUNT] : []), MIGRATE_8_SETTINGS(needRecount), setVersion(SCHEMA_VERSION)];
    } else if (version === 6) {
      // Safe additive upgrade from schema 6 -> 7 (next call upgrades 7 -> 8 inside D1 statement limits):
      // metadata-only ALTER TABLE ADD COLUMN, unlock legacy UTC 'pcs' lock (never touching 'owner').
      const add = await missingColumns(SCHEMA_7_COLUMNS);
      steps = [...add, 'DELETE FROM kpi_cache', MIGRATE_7_SETTINGS(add.length > 0),
        ...(add.length ? [MIGRATE_RECOUNT] : []), setVersion(7)];
    } else if (version === 5) {
      // Safe additive upgrade from schema 5 -> 6 (next call upgrades 6 -> 7 inside D1 statement limits).
      const add = await missingColumns(SCHEMA_6_COLUMNS);
      steps = [...add, ROLLUP_DDL.r_pc_game_day, 'DELETE FROM kpi_cache',
        "UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rv'",
        ...(add.length ? MIGRATE_6_MARK : []), setVersion(6)];
    } else if (version === 4) {
      const add = await missingColumns(SCHEMA_6_COLUMNS);
      steps = [...MIGRATE_5, ...add, ROLLUP_DDL.r_pc_game_day, ...(add.length ? MIGRATE_6_MARK : []), setVersion(6)];
    } else if (version === 3) {
      // Milestone 2: the facts and rollups next to the frozen aggregates; seen goes, live is
      // made again; the frozen aggregates' age bands wait to be cleared.
      steps = [...SCHEMA_5, 'DROP TABLE IF EXISTS seen', 'DROP TABLE IF EXISTS live', LIVE_5, [SETTINGS_INIT, utcDay(now), utcDay(now), '1'], setVersion(SCHEMA_VERSION)];
    } else if (version > 0 || (await batch([sql("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ev_go'")]))[0].results.length) {
      // Schema 1 or 2, or the first server's tables: schema 3 first, current schema on the next call.
      steps = [...SCHEMA_3, ...(version ? [] : legacyUpgrade()), setVersion(3)];
    } else {
      // A new database: current schema directly, without the aggregates.
      steps = [SCHEMA_3[0], SCHEMA_3[3], ...SCHEMA_5, LIVE_5, [SETTINGS_INIT, utcDay(now), '', ''], setVersion(SCHEMA_VERSION)];
    }
    await batch(steps.map(step => Array.isArray(step) ? sql(step[0]).bind(...step.slice(1)) : sql(step)));
    return 'migrated';
  }
  // Runs init once per instance while the schema is current; after a migrating call the
  // next call checks again. A failure is retried on the next call.
  function setup(now = Date.now()) {
    ready ||= init(now).then(state => { if (state === 'migrated') ready = null; return state; },
      error => { ready = null; throw error; });
    return ready;
  }
  // For callers that are not a Worker request (the Node host, tools, tests): every step.
  async function ensure(now) {
    for (let i = 0; i < 5; i++) if (await setup(now) === 'ready') return;
    throw new Error('the database did not reach schema ' + SCHEMA_VERSION);
  }

  /* ----------------------------------------------------------- ingest */
  // Stores one validated batch (schema.mjs validateBatch). False when it is a v2 batch
  // whose id was already received; a repeated v3 batch changes nothing and is true.
  async function ingest({ wire, envelope, events }, now) {
    await ensure(now);
    const R = Math.floor(now / 1000), minute = Math.floor(now / MINUTE_MS), { b, s, p, z, d } = envelope;
    if (!events.length) {
      if (wire === 3) return true;
      const [added] = await run([sql(ADD_EMPTY_BATCH).bind(b, utcDay(now))], now);
      return added.results.length > 0;
    }
    // Pre-read: the session's state for v2 (always) and for v3 when its start is not known from w.
    let state = null;
    if (wire === 2 || envelope.w === null) {
      const [result] = await run([sql(STATE).bind(s)], now), row = result.results[0];
      if (row) state = { vn: row.vn, open_n: row.open_n, open_slug: row.open_slug, open_k: row.open_k, last_k: row.last_k, open_id: row.open_id ?? null, start: row.start_s };
    }
    const f = fold(wire, events, wire === 2 ? state : null);
    const [estimate, clock] = sessionStart(R, wire === 3 ? envelope.w : null, f.maxT);
    // A session first stored now starts no earlier than the facts: a v2 tab left open across
    // the deploy would otherwise date its play after the deploy to a day never rolled.
    const start = state?.start ?? (conf.factsSince ? Math.max(estimate, dayBounds(conf.tz, conf.factsSince).lo) : estimate);

    const se = f.se || {}, pw = f.pw || {}, st = f.state;
    const v2 = wire === 2, sessionRow = [s, p, wire, envelope.k, envelope.m, d[0], d[1], d[2], start, clock, z,
      se.se_t ?? null, se.se_ms ?? null, se.why ?? null,
      v2 ? st.vn : 0, v2 ? st.open_n : null, v2 ? st.open_slug : null, v2 ? st.open_k : null, v2 ? st.last_k : 0,
      pw.lcp_ms ?? null, pw.inp_ms ?? null, pw.cls_x1000 ?? null, pw.fcp_ms ?? null, pw.gfx_light ?? null];
    const statements = [], factIdx = [];
    if (v2) statements.push(sql(ADD_BATCH).bind(b, utcDay(now)));
    factIdx.push(statements.length);
    statements.push(sql(v2 ? SESSION_V2 : SESSION_V3).bind(...sessionRow, v2 || f.se || f.pw ? 1 : 0));
    if (p) statements.push(sql(PC).bind(s));
    if (f.visits.length) {
      factIdx.push(statements.length);
      statements.push(sql(VISITS).bind(s, JSON.stringify(f.visits.map(v => [v.n, v.slug, v.t_open, v.t_close, v.src, v.plays, v.plays_b,
        v.fav, v.load_ms, v.err, v.engaged_ms, v.closed, ...(v.il || IL.map(() => null)), ...(v.f || F.map(() => null)), v.err_sub]))));
    }
    if (f.rounds.length) {
      factIdx.push(statements.length);
      statements.push(sql(ROUNDS).bind(s, JSON.stringify(f.rounds.map(r => [r.n, r.k, r.slug, r.id, r.t0, r.tier0, r.replay, r.t, r.code,
        r.ms, r.score, r.tier, r.hits, r.misses, ...(r.rt || RT.map(() => null)), ...(r.x || EXTRA.map(() => null)),
        DUO.test(r.id) ? 1 : 0]))));
    }
    if (f.marks.length) {
      factIdx.push(statements.length);
      statements.push(sql(MARKS).bind(s, JSON.stringify(f.marks)));
    }
    const v3Since = wire === 3 && !conf.v3Since ? utcDay(now) : '';
    const zone = wire === 3 && z && (conf.tzSource === 'none' || conf.tzSource === 'dashboard' ||
      (conf.tzSource === 'pc' && conf.tz === 'UTC' && isAutoZone(z))) ? z : '';
    const zoneChange = [zone, 'pc', zone ? weekStartOf(zone) : 'mon', BY_PC, v3Since];
    if (zone && zone !== conf.tz) statements.push(bound(ZONE_DIRTY, zoneChange));
    if (zone || v3Since) statements.push(bound(ZONE, zoneChange));
    // Late data for a day that may be rolled already: any day before today, whatever this
    // instance last read of rolled_through (another one may have rolled it since); the
    // statement only changes a rolled day. A v3 start estimate can be a second off, so both
    // days around it count. For v3, LATE only runs when at least one fact statement wrote
    // rows (meta.changes > 0), so duplicate pagehide retries never trigger spurious re-rolls.
    const local = localDay(conf.tz, now);
    const days = [...new Set([start - 5, start + 5].map(x => localDay(conf.tz, x * 1000)))].filter(day => day < local);
    if (v2 && days.length) statements.push(sql(LATE).bind(JSON.stringify(days)));
    const open = openGame(events, wire), sweep = minute !== sweptMinute;
    const staleLive = !v2 && R - (start + f.maxT) > LIVE_WINDOW_MIN * 60;
    if (!staleLive) {
      statements.push(sql(LIVE).bind(s, open.known ? open.slug : '', minute, open.known ? 1 : 0, open.closed, minute - LIVE_WINDOW_MIN, p, wire));
    }
    if (sweep) statements.push(sql(LIVE_SWEEP).bind(minute - LIVE_WINDOW_MIN));
    let results;
    try {
      results = await run(statements, now);
    } catch (error) {
      if (v2 && DUPLICATE.test(error && error.message)) return false;
      throw error;
    }
    if (!v2 && days.length && factIdx.some(i => (results[i]?.meta?.changes || 0) > 0)) {
      await run([sql(LATE).bind(JSON.stringify(days))], now);
    }
    if (sweep) sweptMinute = minute;
    // Another instance or the owner may have set the zone first: the next request reads the settings again.
    if (zone || v3Since) conf.at = -Infinity;
    return true;
  }

  // The seconds the PCs should wait between batches (X-Batch-Every), by today's rows written.
  const batchEvery = now => BATCH_EVERY.find(([limit]) => writesToday(now) <= limit)[1];
  // Null, or { error: 'writes', until } when today's rows written are already past the
  // ingest pause. Uses this instance's meter only (no query): a script on this instance
  // stops at once, and the flushed total is seen within a few minutes. The handler
  // answers 429 before it stores the batch; the PCs keep it and try again.
  const ingestPaused = now => {
    if (writesToday(now) <= limits.ingestWrites) return null;
    const tz = conf?.tz || 'UTC';
    return { error: 'writes', until: hhmm(localParts(tz, (Math.floor(now / DAY_MS) + 1) * DAY_MS)) };
  };
  // The school's local day now.
  const today = now => localDay(conf?.tz || 'UTC', now);
  // What every admin answer says about the school's clock.
  const clock = now => ({ tz: conf.tz, source: conf.tzSource, offsetMin: offsetMin(conf.tz, now), today: localDay(conf.tz, now) });
  const hhmm = ({ hour, minute }) => String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
  // The facts' retention in days: the owner's choice, or the host's.
  const keepDays = () => conf.keepDays || retentionDays;

  // The read and write guards (§D.8): null, or { error: 'reads' | 'writes', until } for a
  // 429, until being when the free allowance starts again (the next 00:00 UTC, on the
  // school's clock). kind: 'read' (an admin read other than live and settings), 'export'
  // (an export page) or 'write' (an admin action that writes). Batches are refused by
  // ingestPaused, not here. The day's usage is read again first when this instance's copy is old.
  async function guard(kind, now = Date.now()) {
    await ensure(now);
    if (now - conf.at >= SETTINGS_MS) await run([], now);
    const used = usageToday(now);
    const over = kind === 'write' ? used.writes > limits.adminWrites : used.reads > (kind === 'export' ? limits.exportReads : limits.adminReads);
    return over ? { error: kind === 'write' ? 'writes' : 'reads', until: hhmm(localParts(conf.tz, (Math.floor(now / DAY_MS) + 1) * DAY_MS)) } : null;
  }

  // The 5-minute cron (on Node, a timer): the live rows that left the window, and at most one
  // day of rollups (§D.7), the first of: the first roll of the oldest local day not rolled
  // yet (before today; yesterday from 01:00 at the school); a full re-roll of the newest day
  // that waits for one (after a change of zone); a diff re-roll of the oldest day that late
  // data reached, at most once an hour per day; a recount (a diff re-roll) of the newest day
  // waiting for one. Re-rolls never touch today, and they wait while the reads or writes of
  // today leave no room for them (fits); a first roll always runs, and only one instance can
  // make it. After the first roll of yesterday the PCs vote for the school's zone. With no
  // roll to make, and room for it, it catches up, a bounded step at a time: first the
  // upgrade's clearing of what schema 4 wrote (the facts of SCRUB_SESSIONS sessions, then
  // the rollups of a few days, oldest first), then deletions: the rollups of the oldest
  // day past their retention, facts past theirs (after a shorter retention), or the round
  // details the storage guard is removing. It ends by writing its own usage. Answers what
  // it did: { rolled: day, kind: 'first' | 'full' | 'diff' | 'recount' | 'raced', voted: {
  // tz, pcs }, purged: day (rollups deleted), deleted: 'facts' | 'rounds', cleared:
  // 'facts' | [from, to] (days) | 'done' }.
  async function rollupStep(now = Date.now()) {
    await ensure(now);
    const R = Math.floor(now / 1000), minute = Math.floor(now / MINUTE_MS), before = today(now);
    const [plan] = await run([bound(PLANS[conf.legacyUntil ? 1 : 0], [utcDay(now), addDays(before, -LATE_DAYS), R - 3600, R - VOTE_DAYS * DAY_S, before])], now, { fresh: true });
    const row = plan.results[0];
    remember(row, now);
    const { tz, rolledThrough, factsSince } = conf, local = today(now), yesterday = addDays(local, -1), used = usageToday(now);
    const [fullDay, fullRows, fullKind] = row.full ? JSON.parse(row.full) : [], [diffDay, diffRows] = row.diff ? JSON.parse(row.diff) : [];
    const [oldDay, oldRows] = row.oldest ? JSON.parse(row.oldest) : [];
    const fits = cost => used.rebuild <= limits.rebuildReads && used.reads <= limits.rollReads &&
      used.writes + cost + limits.reserveWrites <= limits.rollWrites;
    const next = rolledThrough && addDays(rolledThrough, 1) > factsSince ? addDays(rolledThrough, 1) : factsSince;
    const done = { rolled: null, kind: null, voted: null, purged: null, deleted: null, cleared: null }, statements = [], inserts = [];
    const vote = row.vote ? JSON.parse(row.vote) : null;
    // Self-heal provisional/unlocked UTC immediately when >= LOCK_PCS PCs report a real school zone.
    const utcRecover = tz === 'UTC' && conf.tzSource === 'pc' && vote && isAutoZone(vote[0]) && vote[1] >= LOCK_PCS;
    if (utcRecover) {
      const change = [vote[0], 'pcs', weekStartOf(vote[0]), BY_VOTE, ''];
      statements.push(bound(ZONE_DIRTY, change), bound(ZONE, change), sql(KEPT_CLEAN));
      done.voted = { tz: vote[0], pcs: vote[1] };
    } else if (row.taken) {
      // Another instance rolled that day and moved rolled_through on; this instance's copy was old.
      statements.push(sql(ROLLED).bind(next), sql(KEPT_CLEAN));
    } else if (next && next < local && (next < yesterday || localParts(tz, now).hour >= 1)) {
      Object.assign(done, { rolled: next, kind: 'first' });
    } else if (fullKind === 2 && fullDay < local && fits(2 * (fullRows || ROLL_GUESS))) {
      Object.assign(done, { rolled: fullDay, kind: 'full' });
    } else if (diffDay && diffDay < local && fits(diffRows || ROLL_GUESS)) {
      Object.assign(done, { rolled: diffDay, kind: 'diff' });
    } else if (fullKind === 3 && fullDay < local && fits(fullRows || ROLL_GUESS)) {
      Object.assign(done, { rolled: fullDay, kind: 'recount' });
    }
    const rebuild = done.kind === 'full' || done.kind === 'diff' || done.kind === 'recount';
    if (done.rolled) {
      const { lo, hi, o1, ch, o2 } = dayBounds(tz, done.rolled), values = [done.rolled, lo, hi, ch, o1 * 60, o2 * 60];
      for (const table of ROLLUP_TABLES) {
        const roll = ROLL[table];
        if (done.kind === 'full') statements.push(sql(roll.clear).bind(done.rolled));
        if (rebuild && done.kind !== 'full') {
          statements.push(bound(roll.diff, values));
          if (roll.prune) statements.push(sql(roll.prune).bind(done.rolled));
        } else {
          inserts.push(statements.length);
          statements.push(bound(roll.insert, values));
        }
      }
      statements.push(sql(ROLL_DAY).bind(done.rolled, R), sql(ROLLED).bind(done.kind === 'first' ? done.rolled : ''));
      // The vote, once a day: the zone most PCs report, locked once LOCK_PCS of them report it
      // (UTC never locks tz_source = 'pcs' so real school timezones always win).
      if (done.kind === 'first' && done.rolled === yesterday && vote && isAutoZone(vote[0]) && BY_VOTE.includes(',' + conf.tzSource + ',')) {
        const change = [vote[0], vote[1] >= LOCK_PCS ? 'pcs' : 'pc', weekStartOf(vote[0]), BY_VOTE, ''];
        statements.push(bound(ZONE_DIRTY, change), bound(ZONE, change));
        done.voted = { tz: vote[0], pcs: vote[1] };
      }
      statements.push(sql(KEPT_CLEAN));
    } else if (!row.taken && !utcRecover) {
      const keep = keepDays(), rollupCutoff = localDay(tz, now - Math.max(ROLLUP_DAYS, keep) * DAY_MS);
      const cutoff = localDay(tz, now - keep * DAY_MS), lo = dayBounds(tz, cutoff).lo;
      const scrub = conf.scrub !== '', [scrubFrom, scrubTo, scrubRows] = row.scrub_days ? JSON.parse(row.scrub_days) : [];
      if (scrub && conf.scrubId < conf.scrubEnd) {
        // The upgrade's clearing: the next sessions' facts.
        if (fits(SCRUB_SESSIONS * SCRUB_SESSION_ROWS)) {
          statements.push(...SCRUB_FACTS.map(text => sql(text).bind(conf.scrubId, conf.scrubEnd, SCRUB_SESSIONS)));
          done.cleared = 'facts';
        }
      } else if (scrub && scrubFrom) {
        // Then the next days' rollups (and frozen totals).
        if (fits(scrubRows)) {
          statements.push(...SCRUB_ROLLUPS[conf.legacyUntil ? 1 : 0].map(text => bound(text, [scrubFrom, scrubTo])));
          done.cleared = [scrubFrom, scrubTo];
        }
      } else if (scrub) {
        statements.push(sql(SCRUBBED));
        done.cleared = 'done';
      } else if (oldDay && oldDay < rollupCutoff && fits(oldRows || ROLL_GUESS)) {
        // The rollups of the oldest day past their retention.
        statements.push(...ROLLUP_TABLES.map(table => sql(`DELETE FROM ${table} WHERE day <= ?1`).bind(oldDay)),
          sql('DELETE FROM roll_days WHERE day <= ?1').bind(oldDay), sql(ROLLED).bind(''), sql(KEPT_CLEAN));
        done.purged = oldDay;
      } else if (row.first !== null && row.first < lo && fits(PURGE_SESSIONS * SESSION_ROWS)) {
        statements.push(...factsChunk(wide(now).local, conf.legacyUntil !== '', false).map(text => bound(text, [lo, PURGE_SESSIONS, cutoff, ''])), sql(KEPT_CLEAN));
        done.deleted = 'facts';
      } else if (conf.trimTo && conf.trimmedBefore < conf.trimTo && fits(TRIM_SESSIONS * ROUND_ROWS)) {
        const from = conf.trimmedBefore ? dayBounds(tz, addDays(conf.trimmedBefore, -1)).lo : 0;
        statements.push(...trimChunk(wide(now).local).map(text => bound(text, [from, dayBounds(tz, conf.trimTo).lo, TRIM_SESSIONS, conf.trimTo])));
        done.deleted = 'rounds';
      } else if (!fullDay && conf.rebuild !== '') {
        statements.push(sql(REBUILT));
      }
    }
    if (minute !== sweptMinute) statements.push(sql(LIVE_SWEEP).bind(minute - LIVE_WINDOW_MIN));
    let results = [];
    try {
      if (statements.length) results = await run(statements, now, { rebuild });
    } catch (error) {
      // The same first roll by another instance at the same moment: that one counts.
      if (done.kind === 'first' && /UNIQUE constraint failed/.test(error && error.message)) return { ...done, rolled: null, kind: 'raced' };
      throw error;
    }
    sweptMinute = minute;
    if (statements.length > 1) conf.at = -Infinity;
    // What the day's rollups took, for the estimate of its next re-roll; and this run's usage.
    const rows = inserts.reduce((sum, i) => sum + (results[i].meta.rows_written || 0), 0);
    await flushNow(now, inserts.length ? [sql(ROLL_ROWS).bind(done.rolled, rows)] : []);
    return done;
  }

  // The daily purge (§D.11): the facts of the oldest sessions that started before the
  // school's local day `keep` days ago (keep_days, or RETENTION_DAYS), PURGE_SESSIONS of
  // them (more than a busy school's day; the 5-minute cron catches up on the rest); the
  // PCs last seen before the rollups' own cutoff (the rollups name them until then); a week at most
  // of the frozen aggregate days older than `keep` (UTC receipt days); batch ids after 30
  // days, usage counts after 60, kept KPI parts of an older rollup version, and live rows
  // out of the window. facts_since moves on with the facts. Then the storage guard: above
  // GUARDS.bytes, the round details of the oldest 30 days of facts are to go (their
  // rollups stay), at most once until the database grows again; the 5-minute cron removes
  // them a few hundred sessions at a time. The rollups past their own retention are deleted
  // by the 5-minute cron too, a day at a time, which keeps this within its statement limit.
  async function purge(now) {
    await ensure(now);
    const { tz } = conf, keep = keepDays(), legacy = conf.legacyUntil !== '';
    const cutoff = localDay(tz, now - keep * DAY_MS), lo = dayBounds(tz, cutoff).lo, legacyCutoff = utcDay(now - keep * DAY_MS);
    const pcsLo = dayBounds(tz, localDay(tz, now - Math.max(ROLLUP_DAYS, keep) * DAY_MS)).lo;
    const facts = factsChunk(wide(now).local, legacy, true).map(text => bound(text, [lo, PURGE_SESSIONS, cutoff, legacyCutoff]));
    // The frozen days go before the settings statement, which clears legacy_until once they are all gone.
    const frozen = legacy ? AGGREGATES.map(table => sql(frozenChunk(table)).bind(legacyCutoff)) : [];
    const results = await run([...facts.slice(0, 3), ...frozen, ...facts.slice(3), sql(PURGE_PCS).bind(pcsLo),
      sql('DELETE FROM batches WHERE day < ?1').bind(utcDay(now - DEDUP_DAYS * DAY_MS)),
      sql('DELETE FROM usage WHERE day < ?1').bind(utcDay(now - USAGE_DAYS * DAY_MS)),
      sql(LIVE_SWEEP).bind(Math.floor(now / MINUTE_MS) - LIVE_WINDOW_MIN), sql(KEPT_CLEAN), sql(OLDEST_START)
    ], now);
    kept.clear();
    const changes = results.map(result => result.meta.changes), at = 3 + frozen.length + 2;
    const out = { cutoff, legacyCutoff, sessions: changes[at - 1], rounds: changes[0], pcs: changes[at],
      rows: changes.slice(3, 3 + frozen.length).reduce((x, y) => x + y, 0), batches: changes[at + 1], trimmed: null };
    const size = Math.max(0, ...results.map(result => result.meta.size_after || 0)) || usageToday(now).size;
    const first = results[results.length - 1].results[0]?.first;
    if (size > limits.bytes && size > conf.trimmedSize && first != null) {
      const start = Math.max(first, conf.trimmedBefore ? dayBounds(tz, conf.trimmedBefore).lo : 0);
      const to = localDay(tz, (start + TRIM_DAYS * DAY_S) * 1000);
      await run([sql(TRIM_START).bind(to, String(size))], now);
      out.trimmed = { to };
    }
    conf.at = -Infinity;
    await flushNow(now);
    return out;
  }

  /* ---------------------------------------------- periods and kept parts */
  // A period's days from..to (YYYY-MM-DD, the school's): the rolled days (read from the
  // rollups), and the days after them (from the facts), with the UTC seconds [lo, hi) they
  // span and the SQL scope of their clock. Today is never a rolled day: after the school's
  // clock moves west, the day rolled last can be today again, and its roll is then out of
  // date (it is rolled again once it is over).
  function spans(from, to, now) {
    const { tz, factsSince } = conf, yesterday = addDays(today(now), -1);
    const rolledThrough = conf.rolledThrough && conf.rolledThrough > yesterday ? yesterday : conf.rolledThrough;
    const rolled = rolledThrough && from <= rolledThrough ? [from, rolledThrough < to ? rolledThrough : to] : null;
    const start = [from, factsSince, rolledThrough ? addDays(rolledThrough, 1) : ''].reduce((x, y) => x > y ? x : y);
    if (start > to) return { rolled, open: null, bounds: null, scope: null };
    const bounds = [dayBounds(tz, start).lo, dayBounds(tz, to).hi];
    const w = wide(now);
    return { rolled, open: [start, to], bounds, scope: w.fixed ? w : spanScope(offsetsBetween(tz, ...bounds)) };
  }
  // The school's clock over every second the database can hold (the rollups' retention back
  // and a week ahead), for SQL that dates stored times: read once a week, kept for the day.
  let wideScope = null;
  function wide(now) {
    const key = [conf.tz, keepDays(), utcDay(now)].join(' ');
    if (wideScope?.key !== key) {
      const hi = Math.floor(now / 1000) + 8 * DAY_S, lo = hi - (Math.max(ROLLUP_DAYS, keepDays()) + 60) * DAY_S;
      const offs = offsetsBetween(conf.tz, lo, hi, 7);
      wideScope = { key, scope: { ...spanScope(offs), fixed: offs.length === 1 } };
    }
    return wideScope.scope;
  }

  // Parts of answers kept in this instance, besides kpi_cache (which every instance
  // shares): closed parts for an hour, open parts until their slot ends.
  const kept = new Map();
  const keptPart = (key, now) => { const entry = key && kept.get(key); return entry && entry.until > now ? entry.part : null; };
  function keepPart(key, part, until, now) {
    for (const [old, entry] of kept) if (old === key || entry.until <= now) kept.delete(old);
    kept.set(key, { part, until });
    while (kept.size > KEPT_CAP) kept.delete(kept.keys().next().value);
  }
  // The keys of an answer's kept parts (§F.4, "Caching"): the closed part (when there is
  // one: its days) under [endpoint, params..., its days, rv], the open part under
  // [endpoint, params..., rv] and its slot of openCacheMs (never kept when that is 0). raw:
  // the parts are JSON text, kept as it is.
  function partKeys(params, closed, open, now, { raw = false } = {}) {
    const { rv } = conf, slot = openCacheMs > 0 ? Math.floor(now / openCacheMs) : -1;
    return {
      closed: closed ? { key: JSON.stringify([...params, closed, rv]), until: now + CLOSED_KEEP_MS, rv, raw } : null,
      open: open && slot >= 0 ? { key: JSON.stringify([...params, rv, slot]), until: (slot + 1) * openCacheMs, rv, raw } : null
    };
  }
  // The parts kept under those keys (this instance's first, then kpi_cache's), in one statement.
  async function lookup(keys, now) {
    const found = new Map(), wanted = new Map();
    for (const k of keys) {
      if (!k) continue;
      const part = keptPart(k.key, now);
      if (part) found.set(k.key, part); else wanted.set(k.key, k);
    }
    if (!wanted.size) return { found };
    const [result] = await run([sql(KEPT_ONLY).bind(JSON.stringify([...wanted.keys()]))], now);
    for (const { key, rows } of result.results) {
      const k = wanted.get(key), part = k.raw ? rows : JSON.parse(rows);
      keepPart(key, part, k.until, now);
      found.set(key, part);
    }
    return { found };
  }
  // Keeps newly made parts ([key, part] pairs, or [key, part, its JSON text] when SQL gave
  // the text already) here and in kpi_cache, as far as they fit (at most KEPT_MAX bytes per
  // write): a part that cannot be kept only costs a read later.
  async function keepParts(entries, now, { here = false } = {}) {
    const rows = [];
    let size = 0, rv = null;
    for (const [k, part, given] of entries) {
      if (!k) continue;
      keepPart(k.key, part, k.until, now);
      const text = k.raw ? part : given ?? JSON.stringify(part);
      rv = k.rv;
      if ((size += text.length) <= KEPT_MAX) rows.push([k.key, text]);
    }
    if (rows.length && !here) await run([sql(keptPut(rows.length)).bind(rv, ...rows.flat())], now).catch(() => {});
  }

  /* ------------------------------------------------------------ the KPIs */
  const extrasOf = row => Object.fromEntries(EXTRAS.map(key => [key, JSON.parse(row[key])]));
  // A KPI answer's JSON text without its clock (kept per slot of openCacheMs), with the clock.
  const withClock = (text, now) => text.slice(0, -1) + ',"clock":' + JSON.stringify(clock(now)) + '}';
  // Engagement KPIs for days from..to (YYYY-MM-DD, inclusive): the frozen UTC receipt days
  // before the update and the school's local days after it, every group with its numbers.
  // The shape is documented in README.md; the fields of milestone 2 that remain keep their
  // meaning. Its parts: the closed part (the frozen days up to legacy_until and the rolled
  // days up to rolled_through, made and kept by SQL per rollup version rv) and the open part
  // (the days after them, from the facts with the rollups' own SELECT), added up in SQL. On
  // Workers the whole answer is kept per slot of openCacheMs, here and in kpi_cache, so
  // that a refresh, on any instance, sends kept text.
  async function kpis({ from, to }, now = Date.now()) {
    await ensure(now);
    const { legacyUntil, factsSince, rv } = conf;
    const legacy = legacyUntil && from <= legacyUntil ? [from, legacyUntil < to ? legacyUntil : to] : null;
    const { rolled, bounds, scope } = spans(from, to, now);
    const answerKey = partKeys(['kpis-answer', from, to], null, true, now, { raw: true }).open;
    if (answerKey) {
      const { found } = await lookup([answerKey], now);
      if (found.has(answerKey.key)) return new JsonText(withClock(found.get(answerKey.key), now));
    }
    // Anchor the 7d-vs-21d trend window at `to` regardless of `from` (so Today/7d keep regressions
    // visible right after a deploy), clamping the prior window honestly to available history.
    const recFrom = addDays(to, -6), priTo = addDays(to, -7), rawPriFrom = addDays(to, -27);
    const histFloor = legacyUntil ? addDays(legacyUntil, 1) : (factsSince && to >= factsSince ? factsSince : '');
    const effPriFrom = histFloor && histFloor > rawPriFrom ? histFloor : rawPriFrom;
    const priorDays = effPriFrom <= priTo ? Math.round((Date.parse(priTo + 'T00:00:00Z') - Date.parse(effPriFrom + 'T00:00:00Z')) / DAY_MS) + 1 : 0;
    const hasTrend = priorDays >= 7;
    const trendMeta = hasTrend ? { recentFrom: recFrom, recentTo: to, recentDays: 7, priorFrom: effPriFrom, priorTo: priTo, priorDays } : null;
    const trendPeriod = hasTrend ? spans(effPriFrom, to, now) : null;
    const trendRolled = trendPeriod?.rolled || null;
    const closedWinFrom = trendRolled ? trendRolled[0] : '1';
    const closedWinTo = trendRolled ? trendRolled[1] : '0';
    const none = ['1', '0'];
    const closedKey = legacy || rolled || trendRolled ? JSON.stringify(['kpis', from, to, legacy, rolled, trendRolled, rv]) : '';
    const closedArgs = [...(legacy || none), ...(rolled || none), closedKey, rv, closedWinFrom, hasTrend ? recFrom : '1', closedWinTo];
    const work = [];
    if (closedKey) work.push(bound(closedParts[legacyUntil ? 1 : 0], closedArgs));
    const trendScope = trendPeriod?.scope || null;
    const merged = mergedStatements(scope, trendScope), at = work.length;
    const values = [...(bounds || [0, 0]), closedKey, hasTrend ? effPriFrom : '1', hasTrend ? recFrom : '1', hasTrend ? to : '0', ...(trendPeriod?.bounds || [0, 0])];
    work.push(...merged.groups.map(text => bound(text, values)), bound(merged.pcRepeats, values), bound(merged.extras, values));
    const results = await run(work, now);
    const groups = Object.fromEntries(GROUPS.map((name, i) => [name, arrays(results[at + i])]));
    let pcRepeats = new Map(arrays(results[at + GROUPS.length]));
    const row = results[at + GROUPS.length + 1].results[0], extras = [];
    if (row.kept) {
      extras.push(JSON.parse(row.kept));
    } else if (closedKey) {
      // Oversized closed part (> keptSqlMax): skipped kpi_cache to stay under D1's 2 MB row limit.
      // Run a direct uncached fallback batch (7 statements, total <= 15) so answers remain exact.
      const fb = await run([
        ...CLOSED_GROUPS[legacyUntil ? 1 : 0].map(text => bound(text, closedArgs)),
        bound(directPcRepeats(scope), [...(bounds || [0, 0]), ...(rolled || none)]),
        bound(CLOSED_EXTRAS, closedArgs)
      ], now);
      for (let i = 0; i < GROUPS.length; i++) {
        const name = GROUPS[i], closedRows = arrays(fb[i]);
        if (!groups[name].length) { groups[name] = closedRows; continue; }
        if (!closedRows.length) continue;
        const kLen = KPI[name].keys.length;
        const flat = NESTED[name] ? flattenRows : rows => rows;
        const mergedMap = sumRows([...flat(closedRows), ...flat(groups[name])], kLen);
        groups[name] = [...mergedMap.values()].map(e => [...e.key, ...e.v]);
      }
      pcRepeats = new Map(arrays(fb[GROUPS.length]));
      extras.push(extrasOf(fb[GROUPS.length + 1].results[0]));
    }
    if (scope) extras.push(extrasOf(row));
    const answer = assemble(from, to, groups, extras, pcRepeats, trendMeta);
    if (answerKey) {
      const text = JSON.stringify(answer);
      await keepParts([[answerKey, text]], now);
      // The answer, and the text the handler sends for it (so it is not written again).
      answer.clock = clock(now);
      Object.defineProperty(answer, SENT, { value: withClock(text, now) });
    } else {
      answer.clock = clock(now);
      Object.defineProperty(answer, SENT, { value: JSON.stringify(answer) });
    }
    return answer;
  }
  // The SQL of the merged groups/extras per open scope (and optional distinct trendScope).
  const mergedTexts = new Map();
  function mergedStatements(scope, trendScope) {
    const key = (scope ? scope.day : '') + '|' + (trendScope && trendScope !== scope ? trendScope.day : '');
    let texts = mergedTexts.get(key);
    if (!texts) {
      if (mergedTexts.size >= 8) mergedTexts.clear();
      mergedTexts.set(key, texts = {
        groups: GROUPS.map(name => mergedGroup(name, scope)),
        pcRepeats: mergedPcRepeats(scope),
        extras: mergedExtras(scope, trendScope)
      });
    }
    return texts;
  }

  // Flattens chunked SQL json_array rows (NESTED groups > 32 columns) without [].concat(...row) spread churn.
  function flattenRows(rows) {
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i], flat = [];
      for (let j = 0; j < row.length; j++) {
        const item = row[j];
        if (Array.isArray(item)) for (let k = 0; k < item.length; k++) flat.push(item[k]);
        else flat.push(item);
      }
      out[i] = flat;
    }
    return out;
  }

  // The answer from its groups (one row per key from SQL GROUP BY), its extras (the closed
  // part's and the open part's), and cross-session PC repeat opens per game.
  function assemble(from, to, groups, parts, pcRepeats, trendMeta) {
    const hasTrend = !!trendMeta;
    const dayRows = NESTED.days ? flattenRows(groups.days) : groups.days;
    const gameRows = NESTED.games ? flattenRows(groups.games) : groups.games;
    const levelRows = groups.levels, sourceRows = groups.sources, deviceRows = groups.devices;

    // The day totals, per day; and the facts' own, for the data-quality shares.
    const dLen = KPI.days.sums.length, total = new Array(dLen).fill(0), facts = new Array(dLen).fill(0), byDay = new Map();
    for (let r = 0; r < dayRows.length; r++) {
      const row = dayRows[r], day = row[0], isFacts = row[1] === 1;
      let into = byDay.get(day);
      if (!into) {
        into = new Array(dLen);
        for (let i = 0; i < dLen; i++) into[i] = row[i + 2];
        byDay.set(day, into);
      } else {
        for (let i = 0; i < dLen; i++) into[i] += row[i + 2];
      }
      for (let i = 0; i < dLen; i++) total[i] += row[i + 2];
      if (isFacts) for (let i = 0; i < dLen; i++) facts[i] += row[i + 2];
    }
    // The engaged ms of sessions on the current portal and on the old one, the PCs,
    // the recent-7d vs prior-21d organic + perf windows per game, daily perf aggregates, daily builds, and per-deploy buildPerf.
    const kinds = { 3: 0, 2: 0 }, pcs = new Set(), winBySlug = new Map(), perfByDay = new Map(), buildsByDay = new Map(), buildPerfByK = new Map();
    const blankWin = () => ({ opens: 0, ms: 0, b25: 0, allOpens: 0, f0: 0, fAll: 0, loads: 0, loadMs: 0, errs: 0 });
    for (let pi = 0; pi < parts.length; pi++) {
      const extras = parts[pi];
      for (const [, kind, ms] of extras.kinds) kinds[kind === '2' ? 2 : 3] += ms;
      for (const p of extras.pcs) pcs.add(p);
      for (const [slug, rec, opens, ms, b25, allOpens = 0, f0 = 0, fAll = 0, loads = 0, loadMs = 0, errs = 0] of extras.windows || []) {
        let w = winBySlug.get(slug);
        if (!w) winBySlug.set(slug, w = { r: blankWin(), p: blankWin() });
        const b = rec ? w.r : w.p;
        b.opens += opens; b.ms += ms; b.b25 += b25;
        b.allOpens += allOpens; b.f0 += f0; b.fAll += fAll; b.loads += loads; b.loadMs += loadMs; b.errs += errs;
      }
      for (const [day, opens, f0, fAll, f3, loads, loadMs, ilSlow, ilAll, et, ex, el, ld0 = 0, ld1 = 0, ld2 = 0, ld3 = 0, ld4 = 0, ew = 0, es = 0, eb = 0] of extras.perfDays || []) {
        let d = perfByDay.get(day);
        if (!d) perfByDay.set(day, d = { opens: 0, f0: 0, fAll: 0, f3: 0, loads: 0, loadMs: 0, ilSlow: 0, ilAll: 0,
          et: 0, ex: 0, el: 0, ew: 0, es: 0, eb: 0, ld: [0, 0, 0, 0, 0] });
        d.opens += opens; d.f0 += f0; d.fAll += fAll; d.f3 += f3; d.loads += loads; d.loadMs += loadMs;
        d.ilSlow += ilSlow; d.ilAll += ilAll; d.et += et; d.ex += ex; d.el += el;
        d.ew += ew; d.es += es; d.eb += eb;
        d.ld[0] += ld0; d.ld[1] += ld1; d.ld[2] += ld2; d.ld[3] += ld3; d.ld[4] += ld4;
      }
      for (const [day, k, n] of extras.builds || []) {
        if (!k) continue;
        let m = buildsByDay.get(day);
        if (!m) buildsByDay.set(day, m = new Map());
        m.set(k, (m.get(k) || 0) + n);
      }
      for (const [k, minDay, maxDay, bSess = 0, lcpN = 0, lcpSum = 0, lcpGood = 0, inpN = 0, inpGood = 0,
        bOpens = 0, f0 = 0, fAll = 0, f3 = 0, bLoads = 0, bLoadMs = 0, bErrs = 0,
        ld0 = 0, ld1 = 0, ld2 = 0, ld3 = 0, ld4 = 0, wire = 0, firstStartS = 0, maxStartS = 0,
        fcpN = 0, fcpSum = 0, ew = 0, es = 0, eb = 0, rel = null] of extras.buildPerf || []) {
        if (!k) continue;
        let b = buildPerfByK.get(k);
        if (!b) buildPerfByK.set(k, b = {
          k, wire: wire || 0, firstDay: minDay || '', lastDay: maxDay || '', sessions: 0,
          lcpN: 0, lcpSum: 0, lcpGood: 0, inpN: 0, inpGood: 0, fcpN: 0, fcpSum: 0,
          opens: 0, f0: 0, fAll: 0, f3: 0, loads: 0, loadMs: 0, errs: 0, ew: 0, es: 0, eb: 0,
          ld: [0, 0, 0, 0, 0], firstStartS: firstStartS || Infinity, maxStartS: maxStartS || 0, rel: null
        });
        if (wire > b.wire) b.wire = wire;
        if (minDay && (!b.firstDay || minDay < b.firstDay)) b.firstDay = minDay;
        if (maxDay && (!b.lastDay || maxDay > b.lastDay)) b.lastDay = maxDay;
        if (firstStartS && firstStartS < b.firstStartS) b.firstStartS = firstStartS;
        if (maxStartS > b.maxStartS) b.maxStartS = maxStartS;
        if (rel && !b.rel) b.rel = rel;
        b.sessions += bSess; b.lcpN += lcpN; b.lcpSum += lcpSum; b.lcpGood += lcpGood;
        b.inpN += inpN; b.inpGood += inpGood; b.fcpN += fcpN; b.fcpSum += fcpSum;
        b.opens += bOpens; b.f0 += f0; b.fAll += fAll; b.f3 += f3;
        b.loads += bLoads; b.loadMs += bLoadMs; b.errs += bErrs;
        b.ew += ew; b.es += es; b.eb += eb;
        b.ld[0] += ld0; b.ld[1] += ld1; b.ld[2] += ld2; b.ld[3] += ld3; b.ld[4] += ld4;
      }
    }
    const formatRelease = r => r ? {
      commitSha: r[0], ref: r[1], title: r[2], deployedAt: r[3],
      gamesAdded: r[4] ? r[4].split(',') : [], prUrl: r[5]
    } : null;
    const builds = [...buildPerfByK.values()]
      .sort((a, b) => b.wire - a.wire || (b.firstStartS === Infinity ? 0 : b.firstStartS) - (a.firstStartS === Infinity ? 0 : a.firstStartS) || b.maxStartS - a.maxStartS || natural(a.k, b.k))
      .slice(0, 16)
      .map(b => {
        const p95 = p95Load(b.ld);
        return {
          build: b.k, wire: b.wire, release: formatRelease(b.rel), firstDay: b.firstDay, lastDay: b.lastDay, sessions: b.sessions, opens: b.opens,
          smoothShare: ratio(b.f0, b.fAll), stallShare: ratio(b.f3, b.fAll), frames: b.fAll,
          avgLoadMs: b.loads ? Math.round(b.loadMs / b.loads) : null, loads: b.loads,
          loadBuckets: b.ld, p95LoadMs: p95.ms, p95LoadOpen: p95.open,
          errors: b.errs, errorSubs: { webgl: b.ew, script: b.es, boot: b.eb }, failRate: ratio(b.errs, b.opens),
          lcpSamples: b.lcpN, avgLcpMs: b.lcpN ? Math.round(b.lcpSum / b.lcpN) : null, lcpGoodShare: ratio(b.lcpGood, b.lcpN),
          inpSamples: b.inpN, inpGoodShare: ratio(b.inpGood, b.inpN),
          fcpSamples: b.fcpN, avgFcpMs: b.fcpN ? Math.round(b.fcpSum / b.fcpN) : null
        };
      });
    const topBuild = map => {
      if (!map || !map.size) return '';
      let bestK = '', bestN = -1;
      for (const [k, n] of map) if (n > bestN || (n === bestN && natural(k, bestK) < 0)) { bestK = k; bestN = n; }
      return bestK;
    };

    const sessions = total[D.sessions];
    const totals = {
      sessions, engagedMinutes: minutes(total[D.engaged_ms]), avgEngagedMinutesPerSession: mean(total[D.engaged_ms] / 60000, sessions, 2),
      gameOpens: total[D.opens], roundsStarted: total[D.starts], roundsEnded: total[D.ends], errors: total[D.errors]
    };
    const cwvN = facts[D.cwv_n], inpN = facts[D.inp_n], clsN = facts[D.cls_n], fcpN = facts[D.fcp_n], lightSessions = facts[D.light_sessions];
    const factSessions = facts[D.sessions], hasPw = cwvN > 0 || inpN > 0 || clsN > 0 || fcpN > 0 || lightSessions > 0;
    const portalVitals = {
      samples: cwvN,
      avgLcpMs: cwvN > 0 ? Math.round(facts[D.lcp_sum] / cwvN) : null,
      lcpGoodShare: ratio(facts[D.lcp_good], cwvN),
      lcpPoorShare: ratio(facts[D.lcp_poor], cwvN),
      inpSamples: inpN,
      avgInpMs: inpN > 0 ? Math.round(facts[D.inp_sum] / inpN) : null,
      inpGoodShare: ratio(facts[D.inp_good], inpN),
      inpPoorShare: ratio(facts[D.inp_poor], inpN),
      clsSamples: clsN,
      avgCls: clsN > 0 ? round(facts[D.cls_sum] / (clsN * 1000), 3) : null,
      clsGoodShare: ratio(facts[D.cls_good], clsN),
      clsPoorShare: ratio(facts[D.cls_poor], clsN),
      fcpSamples: fcpN,
      avgFcpMs: fcpN > 0 ? Math.round(facts[D.fcp_sum] / fcpN) : null,
      lightModeShare: hasPw ? ratio(lightSessions, factSessions) : null,
      lightSessions
    };
    const daily = [], perfDaily = [];
    for (let t = Date.parse(from + 'T00:00:00Z'), end = Date.parse(to + 'T00:00:00Z'); t <= end; t += DAY_MS) {
      const day = utcDay(t), v = byDay.get(day), p = perfByDay.get(day);
      daily.push({ day, sessions: v ? v[D.sessions] : 0, engagedMinutes: minutes(v ? v[D.engaged_ms] : 0), opens: v ? v[D.opens] : 0 });
      const dayP95 = p ? p95Load(p.ld) : { ms: null, open: false };
      let dayCwv = null;
      if (v) {
        const dl = v[D.cwv_n], di = v[D.inp_n], dc = v[D.cls_n], df = v[D.fcp_n], dlt = v[D.light_sessions];
        if (dl > 0 || di > 0 || dc > 0 || df > 0 || dlt > 0) {
          dayCwv = {
            lcpSamples: dl, avgLcpMs: dl > 0 ? Math.round(v[D.lcp_sum] / dl) : null, lcpGoodShare: ratio(v[D.lcp_good], dl),
            inpSamples: di, avgInpMs: di > 0 ? Math.round(v[D.inp_sum] / di) : null, inpGoodShare: ratio(v[D.inp_good], di),
            clsSamples: dc, avgCls: dc > 0 ? round(v[D.cls_sum] / (dc * 1000), 3) : null, clsGoodShare: ratio(v[D.cls_good], dc),
            fcpSamples: df, avgFcpMs: df > 0 ? Math.round(v[D.fcp_sum] / df) : null, lightSessions: dlt
          };
        }
      }
      perfDaily.push(p ? {
        day, opens: p.opens, smoothShare: ratio(p.f0, p.fAll), stallShare: ratio(p.f3, p.fAll), frames: p.fAll,
        avgLoadMs: p.loads ? Math.round(p.loadMs / p.loads) : null, loads: p.loads,
        loadBuckets: p.ld, p95LoadMs: dayP95.ms, p95LoadOpen: dayP95.open,
        slowInputShare: ratio(p.ilSlow, p.ilAll),
        errors: { t: p.et, x: p.ex, l: p.el }, errorSubs: { webgl: p.ew, script: p.es, boot: p.eb },
        cwv: dayCwv, build: topBuild(buildsByDay.get(day))
      } : {
        day, opens: 0, smoothShare: null, stallShare: null, frames: 0, avgLoadMs: null, loads: 0,
        loadBuckets: [0, 0, 0, 0, 0], p95LoadMs: null, p95LoadOpen: false, slowInputShare: null,
        errors: { t: 0, x: 0, l: 0 }, errorSubs: { webgl: 0, script: 0, boot: 0 },
        cwv: dayCwv, build: topBuild(buildsByDay.get(day))
      });
    }
    const modes = [];
    if (total[D.web] > 0) modes.push({ mode: 'web', sessions: total[D.web] });
    if (total[D.app] > 0) modes.push({ mode: 'app', sessions: total[D.app] });

    // Per game (SQL mergedGroup already grouped uniquely by slug).
    const ZERO_WIN = blankWin();
    const winStat = b => ({
      opens: b.opens, avgSec: mean(b.ms / 1000, b.opens, 1), bounce25Rate: ratio(b.b25, b.opens),
      allOpens: b.allOpens, frames: b.fAll, smoothShare: ratio(b.f0, b.fAll),
      loads: b.loads, avgLoadMs: b.loads ? Math.round(b.loadMs / b.loads) : null,
      errors: b.errs, failRate: ratio(b.errs, b.allOpens)
    });
    let trendWindow = null;
    if (trendMeta) {
      const allR = blankWin(), allP = blankWin();
      const addWin = (dst, src) => {
        dst.opens += src.opens; dst.ms += src.ms; dst.b25 += src.b25;
        dst.allOpens += src.allOpens; dst.f0 += src.f0; dst.fAll += src.fAll;
        dst.loads += src.loads; dst.loadMs += src.loadMs; dst.errs += src.errs;
      };
      for (const w of winBySlug.values()) { addWin(allR, w.r); addWin(allP, w.p); }
      trendWindow = { ...trendMeta, fleet: { recent: winStat(allR), prior: winStat(allP) } };
    }
    const sortedGameRows = gameRows.length > 1 ? gameRows.slice().sort((a, b) => natural(a[0], b[0])) : gameRows;
    const fleetLoadBuckets = [0, 0, 0, 0, 0], games = new Array(sortedGameRows.length);
    for (let gi = 0; gi < sortedGameRows.length; gi++) {
      const r = sortedGameRows[gi], slug = r[0];
      const cw = r[1 + G.w], cl = r[1 + G.l], cd = r[1 + G.d], ce = r[1 + G.e], cq = r[1 + G.q];
      const starts = r[1 + G.starts], closes = r[1 + G.closes], opens = r[1 + G.opens];
      const hits = r[1 + G.hits], misses = r[1 + G.misses], loads = r[1 + G.loads];
      const f0 = r[1 + G.f0], f1 = r[1 + G.f1], f2 = r[1 + G.f2], f3 = r[1 + G.f3], fAll = f0 + f1 + f2 + f3;
      const loadBuckets = [r[1 + G_LD[0]], r[1 + G_LD[1]], r[1 + G_LD[2]], r[1 + G_LD[3]], r[1 + G_LD[4]]];
      const gameP95 = p95Load(loadBuckets);
      for (let i = 0; i < 5; i++) fleetLoadBuckets[i] += loadBuckets[i];
      const errors = { t: r[1 + G_ERRORS[0]], x: r[1 + G_ERRORS[1]], l: r[1 + G_ERRORS[2]] }, sources = {};
      for (let i = 0; i < SOURCES.length; i++) { const v = r[1 + G_SOURCES[i]]; if (v) sources[SOURCES[i]] = v; }
      const orgOpens = r[1 + G.org_opens], w = hasTrend ? winBySlug.get(slug) : null;
      const wallS = r[1 + G.wall_s];
      games[gi] = {
        slug, sessions: r[1 + G.sessions], opens, closes,
        engagedMinutes: minutes(r[1 + G.engaged_ms]), avgEngagedSecPerOpen: mean(r[1 + G.engaged_ms] / 1000, opens, 1),
        rounds: { starts, ends: r[1 + G.ends], codes: { w: cw, l: cl, d: cd, e: ce, q: cq } },
        completionRate: ratio(cw, starts), winRate: ratio(cw, cw + cl), dropOffRate: ratio(cq, starts),
        avgTier: mean(r[1 + G.tier_sum], r[1 + G.tier_n], 2),
        hits, misses, accuracy: ratio(hits, hits + misses),
        rt: [r[1 + G_RT[0]], r[1 + G_RT[1]], r[1 + G_RT[2]], r[1 + G_RT[3]], r[1 + G_RT[4]], r[1 + G_RT[5]]],
        il: [r[1 + G_IL[0]], r[1 + G_IL[1]], r[1 + G_IL[2]], r[1 + G_IL[3]], r[1 + G_IL[4]], r[1 + G_IL[5]]],
        frames: { counts: [f0, f1, f2, f3], smoothShare: ratio(f0, fAll), stallShare: ratio(f3, fAll) },
        loads, avgLoadMs: loads ? Math.round(r[1 + G.load_ms] / loads) : null, loadBuckets, p95LoadMs: gameP95.ms, p95LoadOpen: gameP95.open,
        errors, errorSubs: { webgl: r[1 + G.err_webgl], script: r[1 + G.err_script], boot: r[1 + G.err_boot] }, sources,
        replay: {
          replayIndex: [r[1 + G_REPLAY[0]], r[1 + G_REPLAY[1]], r[1 + G_REPLAY[2]], r[1 + G_REPLAY[3]], r[1 + G_REPLAY[4]], r[1 + G_REPLAY[5]]],
          playsBefore: [r[1 + G_PLAYS[0]], r[1 + G_PLAYS[1]], r[1 + G_PLAYS[2]], r[1 + G_PLAYS[3]], r[1 + G_PLAYS[4]]],
          pcRepeatOpens: pcRepeats.get(slug) || 0
        },
        hearts: { on: r[1 + G.hearts_on], off: r[1 + G.hearts_off] },
        tutorials: { start: r[1 + G.tu_start], done: r[1 + G.tu_done] }, wallMinutes: minutes(wallS * 1000),
        actionsPerMinute: mean(r[1 + G.inputs], wallS / 60, 1), avgScore: mean(r[1 + G.score_sum], r[1 + G.score_n], 1),
        unended: r[1 + G.unended], duoRounds: r[1 + G.duo],
        organic: {
          opens: orgOpens, engagedMinutes: minutes(r[1 + G.org_engaged_ms]),
          avgSec: mean(r[1 + G.org_engaged_ms] / 1000, orgOpens, 1),
          bounce25Rate: ratio(r[1 + G.org_b25], orgOpens), stay2mRate: ratio(r[1 + G.org_s2m], orgOpens)
        },
        trend: hasTrend ? { recent: winStat(w ? w.r : ZERO_WIN), prior: winStat(w ? w.p : ZERO_WIN) } : null
      };
    }

    // Per level (slug, round id): SQL mergedGroup already grouped uniquely by (slug, id).
    // Group by slug so numeric collator sorts only within each game's small level list.
    const bySlugLevels = new Map();
    for (let i = 0; i < levelRows.length; i++) {
      const r = levelRows[i], slug = r[0];
      let bucket = bySlugLevels.get(slug);
      if (!bucket) bySlugLevels.set(slug, bucket = []);
      bucket.push(r);
    }
    const levelSlugs = [...bySlugLevels.keys()].sort(natural), levels = [];
    const byId = (a, b) => numeric(a[1], b[1]) || natural(a[1], b[1]);
    for (let si = 0; si < levelSlugs.length; si++) {
      const bucket = bySlugLevels.get(levelSlugs[si]);
      if (bucket.length > 1) bucket.sort(byId);
      for (let li = 0; li < bucket.length; li++) {
        const r = bucket[li], cw = r[2 + L.w], cl = r[2 + L.l], cd = r[2 + L.d], ce = r[2 + L.e], cq = r[2 + L.q];
        const starts = r[2 + L.starts], ends = r[2 + L.ends];
        levels.push({
          slug: r[0], id: r[1], sessions: r[2 + L.sessions], starts, ends, codes: { w: cw, l: cl, d: cd, e: ce, q: cq },
          completionRate: ratio(cw, starts), winRate: ratio(cw, cw + cl), dropOffRate: ratio(cq, starts),
          avgMs: ends ? Math.round(r[2 + L.ms] / ends) : null, avgTier: mean(r[2 + L.tier_sum], r[2 + L.tier_n], 2),
          avgScore: mean(r[2 + L.score_sum], r[2 + L.score_n], 1), unended: r[2 + L.unended]
        });
      }
    }

    // Launch sources over all games, in the contract's order (SQL mergedGroup already grouped by src).
    const bySource = new Map();
    for (let i = 0; i < sourceRows.length; i++) bySource.set(sourceRows[i][0], sourceRows[i]);
    const sources = [];
    for (let i = 0; i < SOURCES.length; i++) {
      const src = SOURCES[i], r = bySource.get(src);
      if (!r) continue;
      const opens = r[1 + S.opens];
      sources.push({
        src, sessions: r[1 + S.sessions], opens,
        avgSec: mean(r[1 + S.engaged_ms] / 1000, opens, 1),
        bounce25Rate: ratio(r[1 + S.bounces_25s], opens)
      });
    }

    // Coarse device buckets against smoothness, input latency and load time.
    const devices = {};
    for (let i = 0; i < DEVICES.length; i++) {
      const name = DEVICES[i][1], byValue = new Map();
      for (let r = 0; r < deviceRows.length; r++) {
        const row = deviceRows[r], key = row[i];
        let into = byValue.get(key);
        if (!into) {
          into = row.slice(3);
          byValue.set(key, into);
        } else {
          for (let j = 3; j < row.length; j++) into[j - 3] += row[j];
        }
      }
      const vals = [...byValue.keys()].sort((x, y) => x - y);
      devices[name] = vals.map(value => {
        const v = byValue.get(value), loads = v[V.loads];
        const f0 = v[V.f0], f1 = v[V.f1], f2 = v[V.f2], f3 = v[V.f3], fAll = f0 + f1 + f2 + f3;
        const loadBuckets = [v[V_LD[0]], v[V_LD[1]], v[V_LD[2]], v[V_LD[3]], v[V_LD[4]]], devP95 = p95Load(loadBuckets);
        return {
          value, sessions: v[V.sessions],
          frames: { counts: [f0, f1, f2, f3], smoothShare: ratio(f0, fAll), stallShare: ratio(f3, fAll) },
          il: [v[V.il0], v[V.il1], v[V.il2], v[V.il3], v[V.il4], v[V.il5]],
          avgLoadMs: loads ? Math.round(v[V.load_ms] / loads) : null,
          loadBuckets, p95LoadMs: devP95.ms, p95LoadOpen: devP95.open
        };
      });
    }

    // How far the numbers can be trusted (the days of the facts only).
    const quality = {
      v2Share: ratio(kinds[2], kinds[2] + kinds[3]), clockEstimatedShare: ratio(facts[D.clock_r], facts[D.sessions]),
      unclosedVisits: facts[D.unclosed], idleHandovers: facts[D.why_i], pcsNew: pcs.size,
      oldVersionSessionShare: ratio(facts[D.v2_sessions], facts[D.sessions])
    };

    const fleetP95 = p95Load(fleetLoadBuckets);
    // The clock goes last, when the answer is sent (withClock).
    return {
      v: 1, range: { from, to, days: daily.length, legacyUntil: conf.legacyUntil, factsSince: conf.factsSince },
      minSessions: MIN_SESSIONS, totals, portalVitals, trendWindow, loadBuckets: fleetLoadBuckets, p95LoadMs: fleetP95.ms, p95LoadOpen: fleetP95.open,
      daily, perfDaily, builds, games, levels, sources, devices, modes, quality
    };
  }

  // Deletes the live rows that have left the window, and flushes this instance's usage.
  // Batches and live queries delete them as they come; the Node host also calls this every
  // minute, so a live row is gone within 10 minutes when no request comes at all (on
  // Cloudflare the 5-minute cron's rollupStep sweeps).
  async function sweep(now) {
    await ensure(now);
    const [result] = await run([sql(LIVE_SWEEP).bind(Math.floor(now / MINUTE_MS) - LIVE_WINDOW_MIN)], now);
    return result.meta.changes;
  }

  // Sessions whose last batch arrived in this minute or the four before: how many, on how
  // many PCs (those with a code), and the games they have open.
  async function live(now) {
    await ensure(now);
    const minute = Math.floor(now / MINUTE_MS), since = minute - LIVE_WINDOW_MIN;
    const statements = [sql(LIVE_COUNT).bind(since), sql(LIVE_TOTAL).bind(since)];
    if (minute !== sweptMinute) { sweptMinute = minute; statements.push(sql(LIVE_SWEEP).bind(since)); }
    const [{ results }, { results: [sum] }] = await run(statements, now);
    const open = results.filter(row => row.slug).sort((x, y) => natural(x.slug, y.slug));
    return {
      v: 1, windowSec: LIVE_WINDOW_MIN * 60, minSessions: MIN_SESSIONS, total: { sessions: sum.sessions },
      pcs: sum.pcs,
      games: open.map(row => ({ slug: row.slug, sessions: row.n })), clock: clock(now)
    };
  }

  // GET /v1/admin/settings: the school's clock (and the zones the PCs report), retention,
  // storage, today's usage, the re-rolls waiting, the PCs on wire version 3, and what the
  // upgrade to schema 5 has left to clear (null once it is done).
  async function settings(now = Date.now()) {
    await ensure(now);
    const [read] = await run([sql(SETTINGS_READ).bind(utcDay(now), Math.floor(now / 1000) - VOTE_DAYS * DAY_S)], now, { fresh: true });
    const row = read.results[0];
    remember(row, now);
    const used = usageToday(now), keep = keepDays(), [known, seen] = JSON.parse(row.pcs), [pending, full, clean] = JSON.parse(row.rebuild);
    return {
      v: 1,
      clock: { ...clock(now), now: hhmm(localParts(conf.tz, now)), weekStart: conf.weekStart, weekSource: conf.weekSource,
        detected: JSON.parse(row.detected).map(([tz, pcs]) => ({ tz, pcs })), factsSince: conf.factsSince, legacyUntil: conf.legacyUntil,
        v3Since: conf.v3Since },
      keep: { days: keep, source: conf.keepDays ? 'owner' : 'env', rollupDays: Math.max(ROLLUP_DAYS, keep) },
      storage: { bytes: used.size || row.size || 0, limit: LIMITS.bytes, guardAt: limits.bytes, trimmedBefore: conf.trimmedBefore },
      usage: { day: used.day, reads: used.reads, writes: used.writes, readsLimit: LIMITS.reads, writesLimit: LIMITS.writes, batchEvery: batchEvery(now) },
      rebuild: { pending, full, done: clean }, accepts: WIRES, pcs: { new: known, seen14d: seen },
      clearing: conf.scrub ? { sessions: Math.max(0, conf.scrubEnd - conf.scrubId), days: row.scrub_days ?? 0 } : null
    };
  }

  // POST /v1/admin/settings, validated by the handler: tz (with source 'dashboard', the
  // signed-in browser's zone, which counts only while no PC or owner has set one; without
  // it, the owner's choice, which nothing changes automatically), weekStart ('sun' | 'mon')
  // and keepDays (400 or 760). Answers the settings, or { error: 'storage' } when keeping
  // more days would grow the database past the storage guard.
  async function updateSettings({ tz, source, weekStart, keepDays: days }, now = Date.now()) {
    const current = await settings(now), statements = [];
    if (tz !== undefined) {
      const change = source === 'dashboard' ? [tz, 'dashboard', weekStartOf(tz), BY_PC, ''] : [tz, 'owner', weekStartOf(tz), BY_OWNER, ''];
      statements.push(bound(ZONE_DIRTY, change), bound(ZONE, change));
    }
    // A new week start changes the weeks of every kept answer (the heatmaps' rows): rv goes up.
    if (weekStart !== undefined && weekStart !== current.clock.weekStart) statements.push(sql(WEEK_START).bind(weekStart), sql(RV_UP), sql(KEPT_CLEAN));
    else if (weekStart !== undefined) statements.push(sql(WEEK_START).bind(weekStart));
    if (days !== undefined) {
      // The facts grow about in proportion to the days kept.
      if (days > current.keep.days && current.storage.bytes * days / current.keep.days > limits.bytes) return { error: 'storage' };
      statements.push(sql(KEEP_DAYS).bind(String(days)));
    }
    if (!statements.length) return current;
    await run(statements, now);
    kept.clear();
    return settings(now);
  }

  // What the admin views and the export pages (admin.mjs, export.mjs) use of the store.
  const ctx = {
    sql, bound, run, ensure, spans, wide, partKeys, lookup, keepParts, clock, keptHere: keptPart,
    keptSqlMax: sqlMax, conf: () => conf, bounds: day => dayBounds(conf.tz, day),
    // What follows statements that raise rv and forget every kept part, once they ran.
    renewed: () => { kept.clear(); conf.at = -Infinity; }
  };
  const views = adminViews(ctx);
  // One page of a research file (export.mjs); exportLimits ({ lines, sessions }) are for tests.
  const page = (query, now = Date.now()) => exportPage(ctx, query, now, exportLimits);

  return { db, setup, ingest, batchEvery, ingestPaused, today, guard, rollupStep, purge, sweep, kpis, live, settings, updateSettings, ...views,
    exportPage: page, close: () => db.close?.() };
}
