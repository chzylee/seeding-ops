#!/usr/bin/env node
'use strict';
// scripts/example-tiers.js — writes config/example-tiers.csv, the example the Tiers view offers to
// load (docs/design-tool.md, Amendment A9), from one game's rows of a tiers table.
//
//   node scripts/example-tiers.js [tiers file] [game id]
//
// Defaults: registry/tiers.csv, game 22407 (MBAACC). The file is the shareable shape an export writes
// (lib/tiers-share.js SHARE_COLS): who the player is and the tier, plus the player's last review (day
// and tournament), so the Last reviewed column says how old a tier is. Never notes, aliases or the
// sheet import's columns. A tier above the app's top tier is written as the top tier,
// because an import refuses anything higher.
const fs = require('node:fs');
const path = require('node:path');
const data = require('../lib/view/data');
const share = require('../lib/tiers-share');
const { toCsv } = require('../lib/output');

const ROOT = path.join(__dirname, '..');
const [fileArg, gameArg] = process.argv.slice(2);
const file = path.resolve(fileArg || path.join(ROOT, 'registry', 'tiers.csv'));
const game = String(gameArg || '22407');
const { all } = data.readTierTable(file);
const rows = all.filter((r) => String(r.game_id) === game && String(r.tier ?? '').trim() !== '');
if (!rows.length) { console.error(`No tiered rows for game ${game} in ${file}.`); process.exit(1); }
const tag = (r) => r.startgg_tag || r.sheet_tag || '';
let capped = 0;
const out = rows.map((r) => {
  const o = Object.fromEntries(share.EXAMPLE_COLS.map((c) => [c, r[c] ?? '']));
  if (Number(o.tier) > data.MAX_TIER) { o.tier = String(data.MAX_TIER); capped++; }
  return o;
}).sort((a, b) => Number(b.tier) - Number(a.tier) || tag(a).localeCompare(tag(b), undefined, { sensitivity: 'base' }) || String(a.player_id).localeCompare(String(b.player_id)));
const dest = path.join(ROOT, share.EXAMPLE_FILE);
fs.writeFileSync(dest, toCsv(share.EXAMPLE_COLS, out));
console.log(`${out.length} ${rows[0].game_name || `game ${game}`} players -> ${path.relative(ROOT, dest)}${capped ? ` (${capped} above tier ${data.MAX_TIER} written as ${data.MAX_TIER})` : ''}`);
