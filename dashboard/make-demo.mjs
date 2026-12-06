#!/usr/bin/env node
/*
 * Writes dashboard/demo/, the sample data behind /?demo:
 *
 *   node dashboard/make-demo.mjs        (npm run demo)
 *
 * simulate.mjs's school (wire version 3, anonymous play, Asia/Riyadh) plays 90 days into
 * a database in memory, the store rolls each night up as the cron would, and the real
 * Node server (app.mjs) answers every request the dashboard makes in demo mode: the KPIs
 * and the research metrics for each period, "playing now", the settings, the PCs, three
 * seeded release provenance records and their per-build drilldowns, six games' pages and
 * one morning of each research file. The files are those answers, unchanged, so they always
 * have the server's exact shapes; the clock is pinned (NOW), so the same code always writes
 * the same files. Nothing here is real.
 * (A development script: .assetsignore keeps it out of the deployed files.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
export const OUT = path.join(HERE, 'demo');

// "Now" in the sample: Tuesday 27 October 2026, 10:40 at the school (a lab period).
export const NOW = Date.parse('2026-10-27T07:40:00Z');
export const OPTIONS = { days: 90, sessions: 50, seed: 7 };
const ZONE = 'Asia/Riyadh';
const PERIODS = [1, 7, 30, 90];
// The research metrics the dashboard's tabs ask for (app.js, habits.js, games.js).
export const METRICS = ['hour', 'sesslen', 'games', 'flow', 'fatigue', 'persist'];
// The adaptive games always have a page; three more are the most opened of the last 30 days.
const DDA_GAMES = ['bubble-bop', 'dino-3d', 'road-hopper'];
const TOKEN = 'demo-admin-token-0123456789';
const DAY_MS = 86400000;
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);

// Synthetic release provenance for the three v3 builds simulated by simulate.mjs
// (baseline -> regressed deploy 16d before today -> recovery deploy 5d before today).
const DEMO_RELEASES = [
  {
    k: '2a94e7c10b3f8d62', daysAgo: 89, hourUtc: '04:15:00Z',
    commitSha: '9fcbd3069ed795894b21a0e8c3d7f512a6b48e01', ref: 'main',
    title: 'Two-tier portal thumbs and offline cache baseline',
    gamesAdded: [], prUrl: 'https://github.com/FarmerCarry/school-games/pull/108'
  },
  {
    k: '3f71b40a9e2d6c15', daysAgo: 16, hourUtc: '04:10:00Z',
    commitSha: '77a774f82c19e6b3d4a509f1c8e2b73a5d104f29', ref: 'main',
    title: 'Add Free Kick and Penalty Cup with dynamic 3D lighting',
    gamesAdded: ['free-kick', 'penalty-cup'], prUrl: 'https://github.com/FarmerCarry/school-games/pull/111'
  },
  {
    k: '5c18c6d2d1c052ad', daysAgo: 5, hourUtc: '04:10:00Z',
    commitSha: 'c895249e17b3a4f602d8e5c914a7b0f3e628d105', ref: 'main',
    title: 'Perf: tree-shake Three.js and stream offline SW cache',
    gamesAdded: [], prUrl: 'https://github.com/FarmerCarry/school-games/pull/113'
  }
];

// The sample: { 'kpis-30.json': text, ..., 'export-rounds.csv': text }. The JSON
// files are the answers as the server wrote them; each export file is the lines of its
// pages for today until NOW, without a header (the dashboard writes it).
export async function makeDemo({ now = NOW, days = OPTIONS.days, sessions = OPTIONS.sessions, seed = OPTIONS.seed } = {}) {
  const { hideSqliteWarning } = await import(pathToFileURL(path.join(SERVER, 'warnings.mjs')).href);
  hideSqliteWarning();
  const [{ openDatabase }, { openStore }, { createApp }, { schoolDays }, { validateBatch }, { localDay, dayBounds }, { FILES }] = await Promise.all(
    ['sqlite-d1.mjs', 'store.mjs', 'app.mjs', 'simulate.mjs', 'schema.mjs', 'clock.mjs', 'export.mjs'].map(f => import(pathToFileURL(path.join(SERVER, f)).href)));
  const store = openStore(openDatabase(':memory:'));
  const today = localDay(ZONE, now);
  // As `node simulate.mjs --db` does, at a pinned clock: each day's batches as they
  // arrive, then the next night's 5-minute cron from 01:05 at the school until no day waits.
  for (const day of schoolDays({ days, sessions, seed, now })) {
    for (const { batch, now: at } of day.batches) await store.ingest(validateBatch(batch), at);
    if (day.day >= today) continue;
    for (let at = dayBounds(ZONE, day.day).hi * 1000 + 65 * 60000, i = 0; i < 40; i++, at += 5 * 60000) {
      if (!(await store.rollupStep(at)).rolled) break;
    }
  }
  const app = createApp({ store, adminToken: TOKEN, now: () => now });
  const out = {};
  try {
    const base = 'http://127.0.0.1:' + (await app.listen(0, '127.0.0.1')).port;
    const fetchOk = async (route, init = {}) => {
      const headers = { Authorization: 'Bearer ' + TOKEN, ...(init.headers || {}) };
      const res = await fetch(base + route, { ...init, headers });
      if (res.status !== 200) throw new Error(route + ': ' + res.status + ' ' + await res.text());
      return res;
    };
    const postJson = async (route, body) => (await fetchOk(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    })).json();
    const get = async (file, route) => {
      const text = await (await fetchOk(route)).text();
      out[file] = text.endsWith('\n') ? text : text + '\n';
      return JSON.parse(text);
    };
    for (const rel of DEMO_RELEASES) {
      const offset = Math.min(Math.max(0, days - 1), rel.daysAgo);
      const deployedAt = Math.floor(Date.parse(addDays(today, -offset) + 'T' + rel.hourUtc) / 1000);
      await postJson('/v1/admin/releases', {
        k: rel.k, commitSha: rel.commitSha, ref: rel.ref, title: rel.title,
        deployedAt, gamesAdded: rel.gamesAdded, prUrl: rel.prUrl
      });
    }
    const span = period => ({ from: addDays(today, 1 - period), to: today });
    const q = (period, extra = '') => `from=${span(period).from}&to=${span(period).to}${extra}`;
    // The settings first: the page reads them before anything else.
    await get('settings.json', '/v1/admin/settings');
    await get('live.json', '/v1/admin/live');
    let kpis30 = null;
    for (const period of PERIODS) {
      const k = await get(`kpis-${period}.json`, '/v1/admin/kpis?' + q(period));
      if (period === 30) kpis30 = k;
      await get(`stats-${period}.json`, '/v1/admin/stats?' + q(period, '&metrics=' + METRICS.join(',')));
    }
    await get('pcs-30.json', '/v1/admin/pcs?' + q(30));
    for (const rel of DEMO_RELEASES) {
      await get(`build-${rel.k.slice(0, 7)}.json`, `/v1/admin/build?k=${encodeURIComponent(rel.k)}&` + q(30));
    }
    const others = kpis30.games.filter(g => !DDA_GAMES.includes(g.slug)).sort((a, b) => b.opens - a.opens || (a.slug < b.slug ? -1 : 1));
    for (const slug of [...DDA_GAMES, ...others.slice(0, 3).map(g => g.slug)]) {
      await get(`game-${slug}.json`, `/v1/admin/game?slug=${slug}&` + q(30));
      await get(`game-device-${slug}.json`, `/v1/admin/game?slug=${slug}&by=device&` + q(30));
    }
    // Today's play so far in each research file, every page of it.
    for (const file of FILES) {
      let text = '', after = null;
      do {
        const res = await fetchOk(`/v1/admin/export?file=${file}&` + q(1) + (after ? '&after=' + encodeURIComponent(after) : ''));
        text += await res.text();
        after = res.headers.get('x-next');
      } while (after);
      out[`export-${file}.csv`] = text;
    }
  } finally {
    await app.close();
    store.close();
  }
  return Object.fromEntries(Object.keys(out).sort().map(file => [file, out[file]]));
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) {
  const files = await makeDemo();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT);
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(OUT, file), text);
  const size = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  console.log(`make-demo: wrote ${Object.keys(files).length} files to ${path.relative(process.cwd(), OUT)} (${Math.round(size / 1024)} KB)`);
}
