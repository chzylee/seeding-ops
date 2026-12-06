'use strict';
// Amendment A9 (docs/design-tool.md; Noah, 2026-12-05): the example tiers. One game's tiers ship with
// the app (config/example-tiers.csv) and the Tiers view offers to load them while that game has no row
// here. A new user still starts with an empty table: nothing is loaded without the click.
// The page script runs on a fake page built from the HTML the real server renders, against a
// temporary tiers.csv (as test/tiers-view.test.js does).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const out = require('../lib/output');
const data = require('../lib/view/data');
const S = require('../lib/tiers-share');
const { createApp } = require('../app/server');
const { inject } = require('../testlib/inject');
const { loadPage } = require('../testlib/fake-dom');

const ROOT = path.join(__dirname, '..');
const SRC = ['lib/view/model.js', 'lib/view/render.js', 'app/public/tiers.js'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n;\n');
const EX = S.exampleTiers(ROOT);
const OTHER = '36865';
const NOW = new Date('2026-12-05T12:00:00Z');
const H = { 'X-Seeding-App': '1', 'Content-Type': 'application/json' };
const read = (f) => out.parseCsv(fs.readFileSync(f, 'utf8'));
const row = (gameId, o) => ({ ...Object.fromEntries(data.TIER_COLS.map((c) => [c, ''])), game_id: gameId, game_name: `Game ${gameId}`, source: 'app', ...o });

function world(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeding-example-'));
  const tiersFile = path.join(dir, 'tiers.csv');
  if (rows) fs.writeFileSync(tiersFile, out.toCsv(data.TIER_COLS, rows));
  const app = createApp({ outRoot: path.join(dir, 'out'), tiersFile, getToken: () => 'T', fetchImpl: async () => { throw new Error('no start.gg request expected'); }, now: () => NOW.getTime() });
  return { tiersFile, app };
}
async function tiersPage(w, game, { confirm = () => true } = {}) {
  const html = (await inject(w.app.handler, { url: `/tiers${game ? `?game=${game}` : ''}` })).text;
  const answer = async (url, init = {}) => {
    const r = await inject(w.app.handler, { url, method: init.method || 'GET', headers: init.headers || {}, body: init.body || '' });
    return { status: r.status, body: r.text ? r.json() : {} };
  };
  const page = loadPage(SRC, { html, fetch: answer, confirm, globals: { TextEncoder } });
  await page.flush(10);
  const $ = (id) => page.document.getElementById(id);
  const click = async (id) => { await Promise.all($(id).dispatch('click').results); await page.flush(10); };
  const shown = () => [...$('tierTable').innerHTML.matchAll(/<tr data-key="/g)].length;
  return { html, page, $, click, shown };
}

test('A9 the example file: one game, the shareable columns plus the last review, every row one the import takes or counts as a repeat', () => {
  assert.ok(EX, 'config/example-tiers.csv ships and reads');
  const text = fs.readFileSync(path.join(ROOT, S.EXAMPLE_FILE), 'utf8');
  const header = text.replace(/^﻿/, '').split(/\r?\n/)[0];
  assert.deepStrictEqual(S.EXAMPLE_COLS, [...S.SHARE_COLS, 'last_reviewed_on', 'last_reviewed_tournament']);
  assert.strictEqual(header, S.EXAMPLE_COLS.map((c) => `"${c}"`).join(','), 'who the player is, the tier and the last review; no notes, alias or sheet columns');
  for (const c of S.PRIVATE_COLS.filter((x) => !S.EXAMPLE_COLS.includes(x))) assert.ok(!header.includes(`"${c}"`), `${c} is not in the example`);
  assert.ok(EX.reviewed.count > 0 && /^\d{4}-\d{2}-\d{2}$/.test(EX.reviewed.latest), 'some players carry a review day');
  const p = S.parseShared(text, EX.game.id);
  assert.ok(p.rows.length > 100, 'enough players to look like a real table');
  assert.deepStrictEqual([p.malformed, p.no_tier, p.other_games], [[], 0, []], 'nothing an import would refuse or skip');
  assert.ok(p.rows.every((r) => Number(r.tier) >= data.MIN_TIER && Number(r.tier) <= data.MAX_TIER));
  assert.strictEqual(S.exampleTiers(os.tmpdir()), null, 'a copy without the file has no example');
});

test('A9 a new user starts empty: the button is offered on the example\'s game while it has no row, and nowhere else', async () => {
  const fresh = world(null);
  const first = (await inject(fresh.app.handler, { url: '/tiers' })).text;
  assert.match(first, new RegExp(`<button type="button" id="tierExample" data-count="${EX.count}" data-as-of="[A-Z][a-z]+ [0-9]{4}"[^>]*>Load example tiers</button>`), 'the first tab a new user sees is the example\'s game');
  assert.ok(!fs.existsSync(fresh.tiersFile), 'showing the page loads nothing');
  assert.doesNotMatch((await inject(fresh.app.handler, { url: `/tiers?game=${OTHER}` })).text, /id="tierExample"/, 'another game\'s tab has no example');
  const mine = world([row(EX.game.id, { player_id: '1', startgg_tag: 'mine', tier: '4' })]);
  assert.doesNotMatch((await inject(mine.app.handler, { url: `/tiers?game=${EX.game.id}` })).text, /id="tierExample"/, 'a game with rows here is never offered the example');
  const elsewhere = world([row(OTHER, { player_id: '1', startgg_tag: 'mine', tier: '4' })]);
  assert.match((await inject(elsewhere.app.handler, { url: `/tiers?game=${EX.game.id}` })).text, /id="tierExample"/, 'tiers for another game do not hide it');
});

test('A9 the click: asks first; yes loads every example player with a tier and nothing private; the button goes away', async () => {
  const w = world([row(OTHER, { player_id: '9', startgg_tag: 'keep', tier: '7', notes: 'my note' })]);
  let asked = '';
  const no = await tiersPage(w, EX.game.id, { confirm: (t) => { asked = t; return false; } });
  assert.match(no.$('tierEmpty').textContent, new RegExp(`Load example tiers: it adds ${EX.count} players`));
  await no.click('tierExample');
  assert.match(asked, new RegExp(`^Add ${EX.count} example players to `));
  assert.match(asked, /as they stood in [A-Z][a-z]+ \d{4}\./, 'the question says how old the example is');
  assert.strictEqual(read(w.tiersFile).length, 1, 'No: nothing is written');

  const p = await tiersPage(w, EX.game.id);
  await p.click('tierExample');
  const rows = read(w.tiersFile);
  const added = rows.filter((r) => r.game_id === EX.game.id);
  assert.strictEqual(added.length, EX.count);
  assert.ok(added.every((r) => r.tier !== '' && r.notes === '' && r.alias === '' && r.sheet_region === '' && r.decided_on === '2026-12-05' && /^import 2026-12-05 from the example tiers$/.test(r.source)));
  // The example's reviews come with it (the day and the tournament), so Last reviewed says how old a tier is.
  const reviewed = added.filter((r) => r.last_reviewed_on);
  assert.strictEqual(reviewed.length, EX.reviewed.count);
  assert.ok(reviewed.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.last_reviewed_on) && r.last_reviewed_on <= EX.reviewed.latest && r.last_reviewed_tournament));
  assert.match(p.$('tierTable').innerHTML, new RegExp(`<td class="reviewed"><span title="at [a-z0-9-]+">${EX.reviewed.latest}</span></td>`), 'and the sheet shows them');
  assert.deepStrictEqual(rows.filter((r) => r.game_id === OTHER).map((r) => [r.startgg_tag, r.tier, r.notes]), [['keep', '7', 'my note']], 'the other game\'s rows are untouched');
  assert.strictEqual(p.shown(), EX.count, 'the sheet shows them');
  assert.strictEqual(p.$('tierExample').hidden, true);
  assert.strictEqual(p.$('tierEmpty').hidden, true);
  assert.match(p.$('tierMsg').textContent, new RegExp(`^${EX.count} example players added to `));
  assert.doesNotMatch((await inject(w.app.handler, { url: `/tiers?game=${EX.game.id}` })).text, /id="tierExample"/, 'and it is not offered again');
});

test('A9 an ordinary Import of the same file takes the tiers and never the reviews', () => {
  const w = world(null);
  const args = { csv: EX.csv, gameId: EX.game.id, tiersFile: w.tiersFile };
  const p = S.previewImport(args);
  S.applyImport({ ...args, fingerprint: p.fingerprint, take: p.new.map((x) => x.key), now: NOW });
  const rows = read(w.tiersFile);
  assert.strictEqual(rows.length, EX.count);
  assert.ok(rows.every((r) => r.last_reviewed_on === '' && r.last_reviewed_tournament === ''), 'a file from another organizer cannot mark your players reviewed');
});

test('A9 the route: POST only, the app\'s header, the example\'s game only, and never onto a game that has rows', async () => {
  const w = world(null);
  const post = (body, headers = H) => inject(w.app.handler, { url: '/api/tiers/example', method: 'POST', headers, body: JSON.stringify(body) });
  assert.strictEqual((await inject(w.app.handler, { url: '/api/tiers/example' })).status, 405);
  assert.strictEqual((await post({ game_id: EX.game.id }, { 'Content-Type': 'application/json' })).status, 403, 'another site cannot load it');
  assert.strictEqual((await post({ game_id: OTHER })).status, 400);
  assert.ok(!fs.existsSync(w.tiersFile));
  const ok = await post({ game_id: EX.game.id });
  assert.deepStrictEqual([ok.status, ok.json().added], [200, EX.count]);
  const before = fs.readFileSync(w.tiersFile, 'utf8');
  const again = await post({ game_id: EX.game.id });
  assert.strictEqual(again.status, 409);
  assert.match(again.json().error, /already has players here/);
  assert.strictEqual(fs.readFileSync(w.tiersFile, 'utf8'), before, 'a second load changes nothing');
});

test('A9 shipping: the example rides in config/, which the installer and the portable ZIP already carry; a new table is still the empty template', () => {
  const res = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')).bundle.resources;
  assert.strictEqual(res['../config'], 'config', 'the installer bundles config/');
  assert.strictEqual(path.dirname(S.EXAMPLE_FILE), 'config');
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(yml, /cp -r lib config views "\$P\/"/, 'the portable ZIP copies config/');
  assert.match(yml, /cp registry\/tiers\.template\.csv "\$P\/registry\/tiers\.csv"/, 'and its tiers table is the empty template');
});
