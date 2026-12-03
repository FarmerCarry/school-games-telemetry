// The games the school site can report. Each line is the `slug` of one entry in the
// site's catalog (js/catalog.js in https://github.com/FarmerCarry/school-games).
// An event for any other slug is dropped, so a made-up game never reaches the database
// or the dashboard.
//
// When a game is added to the site, add its slug here too, in alphabetical order,
// and run `node dashboard/make-names.mjs` so `dashboard/names.js` stays in sync.
// Until you do, that game's events are ignored and the rest of the batch is kept.
// The list is all 65 games in js/catalog.js.
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const GAME_SLUGS = [
  'air-hockey',
  'ball-storm',
  'balloon-blast',
  'beat-dash',
  'blob-battle',
  'block-burst',
  'block-world',
  'bonk-garden',
  'bubble-bop',
  'cake-guards',
  'candy-rope',
  'cannon-buckets',
  'chaos-island',
  'cloud-hop',
  'connect-four',
  'crab-volley',
  'critter-mart',
  'desk-karts',
  'dino-3d',
  'drift-king',
  'egg-rush',
  'fire-and-ice',
  'free-kick',
  'frog-pinball',
  'hoop-heads',
  'juicy-drop',
  'key-runner',
  'keyboard-obby',
  'lucky-lake',
  'magic-crayon',
  'magnet-mayhem',
  'math-gates',
  'maze-dash',
  'merge-2048',
  'moto-madness',
  'neon-slope',
  'paint-grab',
  'pancake-flip',
  'paper-glider',
  'penalty-cup',
  'pizza-clicker',
  'pool-party',
  'rail-rush',
  'recess-kitchen',
  'road-hopper',
  'robo-swarm',
  'sandwich-tower',
  'seek-zoom',
  'shortcut-factory',
  'skybound-golf',
  'snake-arena',
  'splat-catapult',
  'splat-strike',
  'steady-hand',
  'sumo-bonk',
  'swing-hook',
  'tank-splat',
  'tic-tac-toe',
  'toy-castle',
  'troll-level',
  'tunnel-blitz',
  'typing-test',
  'wacky-soccer',
  'word-garden',
  'zoom-plus-one'
];

const seen = new Set();
for (const slug of GAME_SLUGS) {
  if (seen.has(slug)) throw new Error('games.mjs lists ' + slug + ' twice');
  if (!SLUG.test(slug) || slug.length > 40) throw new Error('games.mjs slug is not a game slug: ' + slug);
  seen.add(slug);
}
const sorted = [...GAME_SLUGS].sort();
if (GAME_SLUGS.some((slug, i) => slug !== sorted[i])) throw new Error('games.mjs must stay in alphabetical order');
