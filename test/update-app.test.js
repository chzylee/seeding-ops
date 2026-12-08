'use strict';
// The update button end to end (Noah, 2026-11-06): the routes in app/server.js and the page script
// app/public/update.js, against a fake GitHub (latest.json + a signed installer) with the installer
// launch and the app's exit captured. Two steps since Amendment A10 (Noah, 2026-12-06): Update
// downloads (with progress), Install and restart runs the installer. The one leg no test runs: a real
// NSIS installer replacing a real install (test/update.test.js does start a real process).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../app/server');
const { inject } = require('../testlib/inject');
const { loadPage } = require('../testlib/fake-dom');
const { makeSigner } = require('../testlib/minisign');

const REPO = 'someone/seeding-ops';
const H = { 'X-Seeding-App': '1', 'Content-Type': 'application/json' };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const INSTALLER = Buffer.from('MZ the 0.3.0 installer');

function github({ version = '0.3.0', signer, signature, installer = INSTALLER } = {}) {
  const calls = [];
  const url = `https://github.com/${REPO}/releases/download/v${version}/Seeding-Ops-${version}-windows-setup.exe`;
  const fetchImpl = async (u) => {
    calls.push(u);
    if (u === `https://github.com/${REPO}/releases/latest/download/latest.json`) {
      return new Response(JSON.stringify({ version, notes: 'n', pub_date: '2026-11-06T00:00:00Z', platforms: { 'windows-x86_64': { url, signature: signature ?? (signer ? signer.sign(installer) : '') } } }), { status: 200 });
    }
    if (u === url) return new Response(installer, { status: 200 });
    return new Response('Not Found', { status: 404 });
  };
  return { fetchImpl, calls };
}

const { EventEmitter } = require('node:events');
function makeApp({ installed = true, signer = makeSigner(), gh, current = '0.2.0', spawnOutcome = 'spawn' } = {}) {
  const spawned = [], exits = [];
  const tmpDir = tmp('seeding-upd-dl-');
  const g = gh || github({ signer });
  // The installer's start: a fake child that emits 'spawn', or 'error' with the given code.
  const spawnImpl = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts, file: cmd });
    const c = new EventEmitter(); c.unref = () => {};
    process.nextTick(() => (spawnOutcome === 'spawn' ? c.emit('spawn') : c.emit('error', Object.assign(new Error('x'), { code: spawnOutcome }))));
    return c;
  };
  const dataRoot = tmp('seeding-upd-data-');
  const app = createApp({
    outRoot: path.join(dataRoot, 'out'), dataRoot, getToken: () => 't', fetchImpl: async () => { throw new Error('offline'); },
    update: { installed, current, platform: 'win32', config: { repo: REPO, endpoint: `https://github.com/${REPO}/releases/latest/download/latest.json`, pubkey: signer ? signer.pubkey : '', releasesPage: `https://github.com/${REPO}/releases/latest` },
      fetchImpl: g.fetchImpl, tmpDir, spawnImpl, exit: () => exits.push(1) },
  });
  return { app, spawned, exits, tmpDir, gh: g, dataRoot };
}
const post = (app, url, body, headers = H) => inject(app.handler, { url, method: 'POST', headers, body: JSON.stringify(body || {}) });
const status = async (app) => (await inject(app.handler, { url: '/api/update' })).json();
// Step one, to its end: Update is pressed and the download finishes (or fails).
async function downloaded(app, version = '0.3.0') {
  const r = await post(app, '/api/update/download', { version });
  await app.updateIdle();
  return r;
}

test('update routes: check needs the app header and reports current, latest and whether it can install here', async () => {
  const { app, gh } = makeApp();
  assert.strictEqual((await post(app, '/api/update/check', {}, { 'Content-Type': 'application/json' })).status, 403);
  assert.strictEqual(gh.calls.length, 0);
  const r = (await post(app, '/api/update/check')).json();
  assert.deepStrictEqual([r.ok, r.current, r.latest, r.available, r.installed, r.can_install], [true, '0.2.0', '0.3.0', true, true, true]);
  const up = (await post(makeApp({ current: '0.3.0' }).app, '/api/update/check')).json();
  assert.deepStrictEqual([up.ok, up.available], [true, false]);
  const offline = makeApp({ gh: { fetchImpl: async () => { throw new Error('ENOTFOUND github.com'); }, calls: [] } });
  const off = (await post(offline.app, '/api/update/check')).json();
  assert.deepStrictEqual([off.ok, off.kind], [false, 'unreachable']);
});

test('update routes: Update downloads and checks the installer and closes nothing; Install and restart starts it, in view, then closes the app', async () => {
  const { app, spawned, exits, tmpDir, gh } = makeApp();
  assert.strictEqual((await status(app)).download, null);
  const early = await post(app, '/api/update/install', { version: '0.3.0' });
  assert.deepStrictEqual([early.status, early.json().kind], [409, 'not-downloaded'], 'nothing to install before the download');
  assert.match(early.json().error, /Press Update first/);

  assert.strictEqual((await post(app, '/api/update/download', { version: '0.3.0' }, { 'Content-Type': 'application/json' })).status, 403, 'the app\'s header');
  const d = await post(app, '/api/update/download', { version: '0.3.0' });
  assert.strictEqual(d.status, 202, d.text);
  assert.deepStrictEqual([d.json().download.version, d.json().download.state], ['0.3.0', 'downloading']);
  await app.updateIdle();
  const n = INSTALLER.length;
  const ready = (await status(app)).download;
  assert.deepStrictEqual([ready.version, ready.state, ready.received], ['0.3.0', 'ready', n]);
  assert.ok(fs.readFileSync(path.join(tmpDir, 'Seeding-Ops-0.3.0-setup.exe')).equals(INSTALLER));
  assert.deepStrictEqual([spawned.length, exits.length], [0, 0], 'downloading starts nothing and closes nothing');
  // Pressing Update again (another page, a double click) does not download twice.
  await downloaded(app);
  assert.strictEqual(gh.calls.filter((u) => /setup\.exe$/.test(u)).length, 1);

  const r = await post(app, '/api/update/install', { version: '0.3.0' });
  assert.strictEqual(r.status, 202, r.text);
  assert.deepStrictEqual(r.json(), { ok: true, installing: '0.3.0', file: 'Seeding-Ops-0.3.0-setup.exe' });
  assert.strictEqual(spawned.length, 1);
  assert.strictEqual(spawned[0].cmd, path.join(tmpDir, 'Seeding-Ops-0.3.0-setup.exe'), 'the installer itself, not a helper');
  assert.deepStrictEqual(spawned[0].args, ['/P', '/UPDATE', '/R']);
  assert.deepStrictEqual(spawned[0].opts, { detached: true, stdio: 'ignore' }, 'in view');
  assert.strictEqual(exits.length, 1, 'the app closes so the installer can replace it');
  assert.strictEqual((await status(app)).updating, '0.3.0');
  const again = await post(app, '/api/update/install', { version: '0.3.0' });
  assert.strictEqual(again.status, 409);
  assert.match(again.json().error, /already being installed/);
});

test('update routes: the download\'s progress is on GET /api/update while it runs', async () => {
  const signer = makeSigner();
  const parts = [INSTALLER.subarray(0, 8), INSTALLER.subarray(8)];
  let push;
  const g = github({ signer });
  const base = g.fetchImpl;
  const gh = { calls: g.calls, fetchImpl: async (u) => {
    if (!/setup\.exe$/.test(u)) return base(u);
    return new Response(new ReadableStream({ start(c) { push = (i) => { c.enqueue(new Uint8Array(parts[i])); if (i === parts.length - 1) c.close(); }; } }), { status: 200, headers: { 'content-length': String(INSTALLER.length) } });
  } };
  const { app } = makeApp({ signer, gh });
  await post(app, '/api/update/download', { version: '0.3.0' });
  const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  await tick();
  assert.deepStrictEqual((await status(app)).download, { version: '0.3.0', state: 'downloading', received: 0, total: INSTALLER.length });
  push(0); await tick();
  assert.deepStrictEqual((await status(app)).download, { version: '0.3.0', state: 'downloading', received: 8, total: INSTALLER.length });
  assert.match((await post(app, '/api/update/install', { version: '0.3.0' })).json().error, /still downloading/);
  push(1); await app.updateIdle();
  assert.deepStrictEqual((await status(app)).download, { version: '0.3.0', state: 'ready', received: INSTALLER.length, total: INSTALLER.length });
});

test('update routes: a download that was removed or changed before Install is refused, closes nothing, and Update fetches it again', async () => {
  for (const [damage, kind] of [[(p) => fs.unlinkSync(p), 'gone'], [(p) => fs.writeFileSync(p, 'MZ swapped'), 'bad-signature']]) {
    const { app, spawned, exits, tmpDir, gh } = makeApp();
    await downloaded(app);
    damage(path.join(tmpDir, 'Seeding-Ops-0.3.0-setup.exe'));
    const r = await post(app, '/api/update/install', { version: '0.3.0' });
    assert.deepStrictEqual([r.status, r.json().kind], [409, kind]);
    assert.deepStrictEqual([spawned.length, exits.length], [0, 0]);
    assert.deepStrictEqual([(await status(app)).download, (await status(app)).updating], [null, null], 'the download is forgotten');
    await downloaded(app);
    assert.strictEqual((await status(app)).download.state, 'ready');
    assert.strictEqual(gh.calls.filter((u) => /setup\.exe$/.test(u)).length, 2, 'downloaded again');
    assert.strictEqual((await post(app, '/api/update/install', { version: '0.3.0' })).status, 202);
  }
});

// Audit round 2, #2: an installer that started and did not install was never reported.
test('update routes: the app writes a pending-update marker before closing; the next launch turns "still the old version" into a notice with the release link, and clears the marker either way', async () => {
  const U = require('../lib/update');
  const D = require('../lib/data-dir');
  const { app, dataRoot } = makeApp();
  await downloaded(app);
  assert.ok(!fs.existsSync(path.join(dataRoot, U.PENDING_FILE)), 'a download alone leaves no marker');
  assert.strictEqual((await post(app, '/api/update/install', { version: '0.3.0' })).status, 202);
  const marker = JSON.parse(fs.readFileSync(path.join(dataRoot, U.PENDING_FILE), 'utf8'));
  assert.deepStrictEqual([marker.from, marker.to, marker.releases_page], ['0.2.0', '0.3.0', `https://github.com/${REPO}/releases/latest`]);

  // Next launch, still 0.2.0: the update did not start.
  assert.strictEqual(U.settlePending({ dataRoot, current: '0.2.0', addNotice: D.addNotice }), 'not-started');
  assert.ok(!fs.existsSync(path.join(dataRoot, U.PENDING_FILE)), 'cleared');
  const n = D.readNotices(dataRoot);
  assert.deepStrictEqual(n.map((x) => x.id), ['update-not-started']);
  assert.match(n[0].text, /The update to 0\.3\.0 did not start: this is still 0\.2\.0/);
  const again = createApp({ outRoot: path.join(dataRoot, 'out'), dataRoot, getToken: () => 't', fetchImpl: async () => { throw new Error('offline'); } });
  const html = (await inject(again.handler, { url: '/' })).text;
  assert.match(html, /did not start[^<]*<a href="https:\/\/github\.com\/someone\/seeding-ops\/releases\/latest" target="_blank" rel="noopener">Release page<\/a><\/span><button type="button" class="plain" data-dismiss="update-not-started">Dismiss/);
  assert.strictEqual(U.settlePending({ dataRoot, current: '0.2.0', addNotice: D.addNotice }), 'none', 'said once');

  // The update ran: the version changed, the marker goes, nothing is said.
  const ok = tmp('seeding-upd-ok-');
  U.writePending(ok, { from: '0.2.0', to: '0.3.0', releasesPage: 'https://github.com/x/y/releases/latest' });
  assert.strictEqual(U.settlePending({ dataRoot: ok, current: '0.3.0', addNotice: D.addNotice }), 'done');
  assert.ok(!fs.existsSync(path.join(ok, U.PENDING_FILE)));
  assert.deepStrictEqual(D.readNotices(ok), []);
  // A link that is not a GitHub page is never rendered.
  U.writePending(ok, { from: '0.2.0', to: '0.3.0', releasesPage: 'https://evil.example/' });
  U.settlePending({ dataRoot: ok, current: '0.2.0', addNotice: D.addNotice });
  assert.strictEqual(D.readNotices(ok)[0].link, undefined);
});

// Final audit, #2: the "did not start" notice outlived a later successful update.
test('update routes: a "did not start" notice is dropped on the first launch that has reached its version, and kept before then', () => {
  const U = require('../lib/update');
  const D = require('../lib/data-dir');
  const root = tmp('seeding-upd-stale-');
  const N = { addNotice: D.addNotice, readNotices: D.readNotices, dismissNotice: D.dismissNotice };
  U.writePending(root, { from: '0.2.0', to: '0.3.0', releasesPage: 'https://github.com/x/y/releases/latest' });
  assert.strictEqual(U.settlePending({ dataRoot: root, current: '0.2.0', ...N }), 'not-started');
  assert.deepStrictEqual(D.readNotices(root).map((n) => [n.id, n.to]), [['update-not-started', '0.3.0']]);
  // Still behind: the notice stays.
  assert.strictEqual(U.settlePending({ dataRoot: root, current: '0.2.0', ...N }), 'none');
  assert.strictEqual(D.readNotices(root).length, 1);
  // Installed by hand from the release page: the next launch is 0.3.0 and the notice goes.
  assert.strictEqual(U.settlePending({ dataRoot: root, current: '0.3.0', ...N }), 'none');
  assert.deepStrictEqual(D.readNotices(root), []);
});

test('update routes: a failed launch writes no pending marker', async () => {
  const U = require('../lib/update');
  const { app, dataRoot } = makeApp({ spawnOutcome: 'ENOENT' });
  await downloaded(app);
  assert.strictEqual((await post(app, '/api/update/install', { version: '0.3.0' })).status, 409);
  assert.ok(!fs.existsSync(path.join(dataRoot, U.PENDING_FILE)));
});

// Audit #3: a failed launch crashed the server (an unhandled 'error' event on the child). Now the
// page is told why, the server stays up, nothing closes, and Install can be pressed again.
test('update routes: when the installer cannot be started the server stays up, says why, closes nothing, and allows a retry', async () => {
  const { app, spawned, exits } = makeApp({ spawnOutcome: 'ENOENT' });
  await downloaded(app);
  const r = await post(app, '/api/update/install', { version: '0.3.0' });
  assert.strictEqual(r.status, 409, r.text);
  assert.strictEqual(r.json().kind, 'launch-failed');
  assert.match(r.json().error, /could not be started: ENOENT/);
  assert.strictEqual(exits.length, 0, 'the app does not close');
  assert.strictEqual((await inject(app.handler, { url: '/api/update' })).status, 200, 'the server still answers');
  const again = await post(app, '/api/update/install', { version: '0.3.0' });
  assert.strictEqual(again.json().kind, 'launch-failed', 'not "already being installed": a retry is allowed');
  assert.strictEqual(spawned.length, 2);
  assert.strictEqual((await status(app)).download.state, 'ready', 'the download is kept for the retry');
});

test('update routes: a bad signature, a missing key, a checkout, a running job or a stale version installs nothing and closes nothing', async () => {
  const signer = makeSigner();
  const tampered = makeApp({ signer, gh: github({ signer, installer: Buffer.from('MZ not what was signed'), signature: signer.sign(INSTALLER) }) });
  assert.strictEqual((await downloaded(tampered.app)).status, 202);
  const bad = (await status(tampered.app)).download;
  assert.deepStrictEqual([bad.state, bad.kind], ['failed', 'bad-signature']);
  assert.match(bad.error, /signature does not match/);
  assert.strictEqual((await post(tampered.app, '/api/update/install', { version: '0.3.0' })).status, 409);
  assert.deepStrictEqual([tampered.spawned.length, tampered.exits.length, fs.readdirSync(tampered.tmpDir).length], [0, 0, 0]);
  // ...and it can be tried again (a failed download is not kept).
  await downloaded(tampered.app);
  assert.match((await status(tampered.app)).download.error, /signature/);
  assert.strictEqual(tampered.gh.calls.filter((u) => /setup\.exe$/.test(u)).length, 2);

  const noKey = makeApp({ signer: null, gh: github({ signer }) });
  const nk = (await post(noKey.app, '/api/update/check')).json();
  assert.deepStrictEqual([nk.available, nk.can_install], [true, false]);
  assert.match(nk.reason, /no update signing key/);
  assert.strictEqual((await downloaded(noKey.app)).status, 409);
  assert.strictEqual((await post(noKey.app, '/api/update/install', { version: '0.3.0' })).status, 409);

  const checkout = makeApp({ installed: false });
  assert.match((await status(checkout.app)).reason, /not the installed app/);
  assert.strictEqual((await downloaded(checkout.app)).status, 409);
  assert.strictEqual((await post(checkout.app, '/api/update/install', { version: '0.3.0' })).status, 409);

  // A running job does not hold back the download (nothing closes); it holds back the install.
  const busy = makeApp();
  busy.app.jobs.current = { t: 'x' };
  assert.strictEqual((await downloaded(busy.app)).status, 202);
  assert.strictEqual((await status(busy.app)).download.state, 'ready');
  const b = await post(busy.app, '/api/update/install', { version: '0.3.0' });
  assert.deepStrictEqual([b.status, b.json().kind], [409, 'busy']);
  assert.match(b.json().error, /running or queued/);

  const stale = makeApp();
  assert.match((await downloaded(stale.app, '0.2.5')).json().error, /latest version is now 0\.3\.0/);
  assert.strictEqual((await status(stale.app)).download, null);
  await downloaded(stale.app);
  assert.match((await post(stale.app, '/api/update/install', { version: '0.2.5' })).json().error, /downloaded update is 0\.3\.0, not 0\.2\.5/);
  for (const x of [noKey, checkout, busy, stale]) assert.deepStrictEqual([x.spawned.length, x.exits.length], [0, 0]);
});


// ---- Once per launch (Noah, 2026-11-08: "on open, auto check for updates") ----
const latestCalls = (gh) => gh.calls.filter((u) => /latest\.json$/.test(u)).length;

test('update routes: GitHub is asked once per process; every later page reads the cached answer; force asks again', async () => {
  const { app, gh } = makeApp();
  const [a, b] = await Promise.all([post(app, '/api/update/check'), post(app, '/api/update/check')]);
  const c = await post(app, '/api/update/check');
  for (const r of [a, b, c]) assert.deepStrictEqual([r.json().ok, r.json().latest, r.json().available], [true, '0.3.0', true]);
  assert.strictEqual(latestCalls(gh), 1, 'three page loads, one check');
  await post(app, '/api/update/check', { force: true });
  assert.strictEqual(latestCalls(gh), 2, 'a click on the ✓ asks again');
  // A failed check is not kept (audit, final #1): offline at launch, the next page asks again.
  let n = 0;
  const off = makeApp({ gh: { fetchImpl: async () => { n++; throw new Error('ENOTFOUND github.com'); }, calls: [] } });
  await post(off.app, '/api/update/check'); await post(off.app, '/api/update/check');
  assert.strictEqual(n, 2);
});

test('update routes: busy (a pull, schedule pull, archive or queued job) is reported fresh on the cached answer and refuses install with 409', async () => {
  const { app, spawned, exits } = makeApp();
  assert.strictEqual((await post(app, '/api/update/check')).json().busy, false);
  app.jobs.current = { t: 'x' };
  assert.strictEqual((await inject(app.handler, { url: '/api/update' })).json().busy, true);
  assert.strictEqual((await post(app, '/api/update/check')).json().busy, true, 'the cached check carries the busy state of now');
  await downloaded(app);
  assert.strictEqual((await post(app, '/api/update/check')).json().download.state, 'ready', 'and the download, so every page shows it');
  const r = await post(app, '/api/update/install', { version: '0.3.0' });
  assert.strictEqual(r.status, 409);
  assert.match(r.json().error, /running or queued/);
  app.jobs.current = null;
  assert.strictEqual((await inject(app.handler, { url: '/api/update' })).json().busy, false);
  assert.deepStrictEqual([spawned.length, exits.length], [0, 0]);
});

test('update routes: a push to start.gg in flight counts as busy; install is refused until it is done', async () => {
  const { seedWorld } = require('../testlib/seed-world');
  const { E_SLUG, T_SLUG, virtualClock } = require('../testlib/fake-api');
  const clock = virtualClock(Date.UTC(2026, 10, 2));
  const w = await seedWorld();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slowPost = async (url, init) => { if (/UpdatePhaseSeeding/.test(String(init && init.body))) await gate; return w.fake(url, init); };
  const signer = makeSigner();
  const g = github({ signer });
  const app = createApp({ outRoot: w.outRoot, dataRoot: tmp('seeding-upd-push-'), tiersFile: w.tiersFile, getToken: () => 'tok', fetchImpl: slowPost, now: clock.now, sleep: clock.sleep,
    update: { installed: true, current: '0.2.0', platform: 'win32', config: { repo: REPO, endpoint: `https://github.com/${REPO}/releases/latest/download/latest.json`, pubkey: signer.pubkey, releasesPage: `https://github.com/${REPO}/releases/latest` },
      fetchImpl: g.fetchImpl, tmpDir: tmp('seeding-upd-dl-'), spawnImpl: () => { throw new Error('no install expected'); }, exit: () => { throw new Error('no exit expected'); } } });
  const req = (u, body) => inject(app.handler, { url: `/api/t/${T_SLUG}/${u}`, method: 'POST', headers: H, body: JSON.stringify(body || {}) });
  const dry = (await req(`push/${E_SLUG}/dry-run`)).json();
  const posting = req(`push/${E_SLUG}/post`, { fingerprint: dry.fingerprint, confirm: true });
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 20 && !(await inject(app.handler, { url: '/api/update' })).json().busy; i++) await new Promise((r) => setImmediate(r));
  assert.strictEqual((await inject(app.handler, { url: '/api/update' })).json().busy, true, 'busy while the post is in flight');
  await downloaded(app);
  const r = await post(app, '/api/update/install', { version: '0.3.0' });
  assert.strictEqual(r.status, 409);
  assert.match(r.json().error, /push to start\.gg/);
  release();
  assert.strictEqual((await posting).status, 200);
  assert.strictEqual((await inject(app.handler, { url: '/api/update' })).json().busy, false, 'not busy once the push is done');
});

// ---- The page script: account.js + update.js, run against the pages the server renders ----
const ACCOUNT_SRC = fs.readFileSync(path.join(__dirname, '..', 'app', 'public', 'account.js'), 'utf8');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'app', 'public', 'update.js'), 'utf8');
const ST = (o) => ({ ok: true, current: '0.2.0', latest: '0.3.0', available: true, installed: true, dev: false, can_install: true, busy: false, updating: null, download: null, releases_page: 'https://github.com/x/y/releases/latest', ...o });
const DL = (state, o) => ({ version: '0.3.0', state, received: 0, total: 0, ...o });

// answers: url -> { status, body } or a function (init) -> that.
function barPage(answers, html = '') {
  const page = loadPage(ACCOUNT_SRC + '\n' + SRC, { html, fetch: async (url, init) => {
    if (url.startsWith('/api/token')) return { body: { ok: true, state: 'ok', as: 'TestTO', image: null } };
    const a = answers[url];
    return typeof a === 'function' ? a(init) : a || { status: 404, body: {} };
  } });
  const byId = (id) => page.created.find((e) => e.id === id);
  return { page, byId, bar: byId('accountBar'), area: byId('updateArea'), text: byId('updateStatus'), btn: byId('updateBtn'), retry: byId('updateRetry'), link: byId('updateLink'), dlg: byId('updateDialog'), prog: byId('updateProgress'), pct: byId('updatePct'),
    checks: () => page.requests.filter((r) => r.url === '/api/update/check') };
}

test('update bar: the home page, a tournament page and the not-added page load it after account.js; the status sits in the account bar, in a polite atomic live region', async () => {
  const { makePool } = require('../testlib/pool-fixture');
  const { app, dataRoot } = makeApp();
  makePool(path.join(dataRoot, 'out'), { t: 'tour', events: [{ slug: 'ev', game: { id: '1', name: 'MBTL' } }], players: [] });
  const pages = { home: await inject(app.handler, { url: '/' }), tournament: await inject(app.handler, { url: '/t/tour' }), notAdded: await inject(app.handler, { url: '/t/nope' }) };
  assert.match(pages.tournament.text, /id="tabs"/, 'the real tournament page');
  for (const [name, r] of Object.entries(pages)) {
    assert.match(r.text, /<script src="\/static\/account\.js" defer><\/script>\s*<script src="\/static\/update\.js" defer><\/script>/, name);
    const p = barPage({ '/api/update/check': { body: ST({ available: false, latest: '0.2.0' }) } }, r.text);
    await p.page.flush();
    assert.ok(p.bar.children.includes(p.area), `${name}: the update status is inside #accountBar`);
    assert.ok(p.area.children.includes(p.text) && p.area.children.includes(p.btn));
    assert.deepStrictEqual([p.text.getAttribute('role'), p.text.getAttribute('aria-live'), p.text.getAttribute('aria-atomic')], ['status', 'polite', 'true']);
    assert.strictEqual(p.text.textContent, '✓', name);
  }
  // The home page's old Check for updates footer is gone; the plain version label stays.
  assert.doesNotMatch(pages.home.text, /updateCheck|updateInstall|Check for updates/);
  assert.match(pages.home.text, /<span id="appVersion" class="dim">Seeding Ops \d+\.\d+\.\d+<\/span>/);
  assert.strictEqual((await inject(app.handler, { url: '/static/update.js' })).status, 200);
});

test('update bar: each state\'s exact words', async () => {
  const shown = async (body) => { const p = barPage({ '/api/update/check': { body } }); await p.page.flush(); return p; };
  // Checking: nothing new.
  const pending = barPage({ '/api/update/check': () => new Promise(() => {}) });
  await pending.page.flush();
  assert.strictEqual(pending.area.hidden, true);
  assert.strictEqual(pending.text.textContent, '');

  // Up to date (Noah, 2026-11-12): a green check, its hover and accessible name the words, still a re-check button.
  let p = await shown(ST({ available: false, latest: '0.2.0' }));
  assert.strictEqual(p.text.textContent, '✓');
  assert.strictEqual(p.text.innerHTML, '<button type="button" class="update-recheck update-ok" title="Up to date · v0.2.0" aria-label="Up to date · v0.2.0. Check for updates again">✓</button>');
  assert.doesNotMatch(p.text.innerHTML, /You're up to date/);
  assert.ok(!p.area.classList.contains('available'));
  assert.deepStrictEqual([p.btn.hidden, p.link.hidden], [true, true]);

  p = await shown(ST());
  assert.strictEqual(p.text.textContent, '⚠️ Latest: v0.3.0');
  assert.ok(p.area.classList.contains('available'), 'accent colour');
  assert.deepStrictEqual([p.btn.hidden, p.btn.textContent, p.btn.disabled], [false, 'Update', false]);
  assert.deepStrictEqual([p.link.hidden, p.link.textContent, p.link.href], [false, "What's new", 'https://github.com/x/y/releases/latest']);

  p = await shown(ST({ installed: false, can_install: false, reason: 'This copy is not the installed app.' }));
  assert.strictEqual(p.text.textContent, '⚠️ Latest: v0.3.0');
  assert.strictEqual(p.btn.hidden, true, 'no Update where it cannot install');
  assert.deepStrictEqual([p.link.hidden, p.link.textContent, p.link.href], [false, 'Download', 'https://github.com/x/y/releases/latest']);

  p = await shown(ST({ installed: false, dev: true, can_install: false, available: false, latest: '0.2.0' }));
  assert.strictEqual(p.text.textContent, 'v0.2.0 (dev)');

  p = await shown(ST({ updating: '0.3.0' }));
  assert.strictEqual(p.text.textContent, 'Installing… Seeding Ops closes, and reopens when it is done.');

  // Amendment A10: the download and what follows it, as any page finds them.
  p = await shown(ST({ download: DL('downloading', { received: 21, total: 50 }) }));
  assert.strictEqual(p.text.textContent, 'Downloading v0.3.0…');
  assert.deepStrictEqual([p.prog.hidden, p.prog.value, p.prog.max, p.pct.hidden, p.pct.textContent], [false, 21, 50, false, '42%']);
  assert.deepStrictEqual([p.btn.hidden, p.retry.hidden, p.link.hidden], [true, true, true]);
  assert.deepStrictEqual([p.prog.getAttribute('aria-label'), p.pct.getAttribute('aria-hidden')], ['Update download', 'true'], 'the percent is not read out on every tick');

  p = await shown(ST({ download: DL('downloading', { received: 3 * 1048576, total: 0 }) }));
  assert.deepStrictEqual([p.prog.hidden, p.prog.getAttribute('value'), p.pct.textContent], [false, null, '3.0 MB'], 'size unknown: a moving bar and the amount so far');

  p = await shown(ST({ download: DL('ready', { received: 50, total: 50 }) }));
  assert.strictEqual(p.text.textContent, 'v0.3.0 is ready to install');
  assert.deepStrictEqual([p.btn.hidden, p.btn.textContent, p.btn.disabled, p.prog.hidden, p.pct.hidden], [false, 'Install and restart', false, true, true]);
  assert.strictEqual(p.btn.title, 'Seeding Ops closes, installs v0.3.0 and reopens. Your tiers, tournaments and start.gg connection are kept.');
  assert.deepStrictEqual([p.link.hidden, p.link.textContent], [false, "What's new"]);

  p = await shown(ST({ download: DL('failed', { error: 'The download failed: GitHub answered 503.', kind: 'unreachable' }) }));
  assert.deepStrictEqual([p.text.textContent, p.text.title], ['Update failed.', 'The download failed: GitHub answered 503.']);
  assert.deepStrictEqual([p.retry.hidden, p.btn.hidden, p.link.hidden, p.link.textContent], [false, true, false, 'Release page']);
  assert.strictEqual(p.dlg, undefined, 'no confirm dialog any more');
});

test('update bar: a failed check shows only the version, titled, never an error or a pop-up', async () => {
  for (const body of [
    { ok: false, kind: 'unreachable', error: 'Could not reach GitHub to check for updates (offline).', current: '0.2.0', installed: true, can_install: true },
    { ok: false, kind: 'no-release', error: 'no latest.json', current: '0.2.0', installed: true, can_install: true },
  ]) {
    const p = barPage({ '/api/update/check': { body } });
    await p.page.flush();
    assert.strictEqual(p.text.textContent, 'v0.2.0');
    const again = p.text.querySelector('.update-recheck');
    assert.match(again.title, /^Couldn't check for updates/);
    assert.ok(!p.area.classList.contains('available') && !p.text.classList.contains('err') && !p.bar.classList.contains('off') && !p.bar.classList.contains('warn'));
    assert.deepStrictEqual([p.btn.hidden, p.retry.hidden, p.link.hidden], [true, true, true]);
    // The version is a way to try again (audit, final #1).
    await again.click().results[0];
    assert.deepStrictEqual(JSON.parse(p.checks().at(-1).body), { force: true });
  }
});

test('update bar: one check request per page load, and none from moving around; a click on the ✓ asks again with force', async () => {
  const p = barPage({ '/api/update/check': { body: ST({ available: false, latest: '0.2.0' }) } });
  await p.page.flush();
  assert.strictEqual(p.page.timers.length, 0, 'no polling while up to date');
  assert.strictEqual(p.checks().length, 1);
  assert.deepStrictEqual(JSON.parse(p.checks()[0].body), {}, 'the page asks for the cached answer');
  assert.strictEqual(p.checks()[0].headers['X-Seeding-App'], '1');
  await p.text.querySelector('.update-recheck').click().results[0];
  assert.strictEqual(p.checks().length, 2);
  assert.deepStrictEqual(JSON.parse(p.checks()[1].body), { force: true });
});

// Amendment A10 (Noah, 2026-12-06): "showing a progress bar for download then you click a button to
// install and it installs update and relaunches".
test('update bar: Update starts the download and shows its progress; when it is ready the button is Install and restart; that click installs', async () => {
  let download = DL('downloading', { received: 0, total: 200 });
  const p = barPage({
    '/api/update/check': { body: ST() },
    '/api/update/download': () => ({ status: 202, body: { busy: false, updating: null, download } }),
    '/api/update': () => ({ body: { busy: false, updating: null, download } }),
    '/api/update/install': { status: 202, body: { ok: true, installing: '0.3.0' } },
  });
  await p.page.flush();
  assert.deepStrictEqual([p.btn.textContent, p.btn.title, p.prog.hidden], ['Update', 'Download v0.3.0', true]);
  await p.btn.click().results[0];
  const req = p.page.requests.find((r) => r.url === '/api/update/download');
  assert.deepStrictEqual(JSON.parse(req.body), { version: '0.3.0' });
  assert.strictEqual(req.headers['X-Seeding-App'], '1');
  assert.ok(!p.page.requests.some((r) => r.url === '/api/update/install'), 'one click downloads; it does not install');
  assert.deepStrictEqual([p.text.textContent, p.btn.hidden, p.prog.hidden, p.prog.value, p.prog.max, p.pct.textContent], ['Downloading v0.3.0…', true, false, 0, 200, '0%']);
  // The progress is read twice a second while it downloads (local, not GitHub): the slow read that
  // was waiting is replaced, so the bar moves from the first half second.
  assert.deepStrictEqual(p.page.timers.map((t) => t.ms), [4000, 500]);
  download = DL('downloading', { received: 150, total: 200 });
  p.page.runTimers(); await p.page.flush();
  assert.strictEqual(p.page.requests.filter((r) => r.url === '/api/update').length, 1, 'the replaced read does nothing');
  assert.deepStrictEqual([p.prog.value, p.pct.textContent, p.text.textContent], [150, '75%', 'Downloading v0.3.0…']);
  download = DL('ready', { received: 200, total: 200 });
  p.page.runTimers(); await p.page.flush();
  assert.deepStrictEqual([p.text.textContent, p.btn.hidden, p.btn.textContent, p.prog.hidden, p.pct.hidden], ['v0.3.0 is ready to install', false, 'Install and restart', true, true]);
  assert.deepStrictEqual(p.page.timers.map((t) => t.ms), [4000], 'back to the slow check for a running pull or push');
  assert.strictEqual(p.checks().length, 1, 'none of it re-checks GitHub');

  await p.btn.click().results[0];
  const inst = p.page.requests.find((r) => r.url === '/api/update/install');
  assert.deepStrictEqual(JSON.parse(inst.body), { version: '0.3.0' });
  assert.strictEqual(p.text.textContent, 'Installing… Seeding Ops closes, and reopens when it is done.');
  assert.deepStrictEqual([p.btn.hidden, p.retry.hidden], [true, true]);
});

test('update bar: while the download is asked for, the bar already says Downloading', async () => {
  let finish;
  const p = barPage({ '/api/update/check': { body: ST() }, '/api/update/download': () => new Promise((r) => { finish = r; }) });
  await p.page.flush();
  const done = p.btn.click().results[0];
  await p.page.flush();
  assert.deepStrictEqual([p.text.textContent, p.btn.hidden, p.prog.hidden, p.prog.getAttribute('value'), p.pct.hidden], ['Downloading v0.3.0…', true, false, null, true]);
  finish({ status: 202, body: { busy: false, updating: null, download: DL('ready', { received: 9, total: 9 }) } });
  await done;
  assert.strictEqual(p.btn.textContent, 'Install and restart');
});

test('update bar: a failed download says so with Retry, the reason in the title and the release page; Retry downloads again', async () => {
  let n = 0;
  const p = barPage({
    '/api/update/check': { body: ST() },
    '/api/update/download': () => (++n === 1
      ? { status: 502, body: { error: 'Could not reach GitHub to check for updates (offline).' } }
      : { status: 202, body: { busy: false, updating: null, download: DL('downloading', { received: 1, total: 4 }) } }),
  });
  await p.page.flush();
  await p.btn.click().results[0];
  assert.deepStrictEqual([p.text.textContent, p.text.title], ['Update failed.', 'Could not reach GitHub to check for updates (offline).']);
  assert.deepStrictEqual([p.retry.hidden, p.retry.textContent, p.btn.hidden, p.link.textContent, p.link.href], [false, 'Retry', true, 'Release page', 'https://github.com/x/y/releases/latest']);
  p.page.runTimers(); await p.page.flush();
  assert.ok(!p.page.requests.some((r) => r.url === '/api/update'), 'nothing is polled while it waits for Retry');
  await p.retry.click().results[0];
  assert.strictEqual(n, 2);
  assert.deepStrictEqual([p.text.textContent, p.retry.hidden, p.pct.textContent], ['Downloading v0.3.0…', true, '25%']);

  // A download that fails on the server (seen on the next progress read) reads the same; Retry starts it again.
  let download = DL('downloading', { received: 1, total: 4 });
  const q = barPage({
    '/api/update/check': { body: ST() },
    '/api/update/download': () => { download = DL('downloading', { received: 1, total: 4 }); return { status: 202, body: { busy: false, updating: null, download } }; },
    '/api/update': () => ({ body: { busy: false, updating: null, download } }),
  });
  await q.page.flush();
  await q.btn.click().results[0];
  download = DL('failed', { error: "The update's signature does not match the file (it may be damaged or not ours).", kind: 'bad-signature' });
  q.page.runTimers(); await q.page.flush();
  assert.deepStrictEqual([q.text.textContent, q.text.title, q.retry.hidden], ['Update failed.', "The update's signature does not match the file (it may be damaged or not ours).", false]);
  await q.retry.click().results[0];
  assert.strictEqual(q.text.textContent, 'Downloading v0.3.0…');
});

test('update bar: a failed install says so with Retry; Retry installs again while the download is good, and downloads again when it is gone', async () => {
  let n = 0;
  const p = barPage({
    '/api/update/check': { body: ST({ download: DL('ready', { received: 9, total: 9 }) }) },
    '/api/update/install': () => (++n === 1 ? { status: 409, body: { error: 'The installer could not be started: EACCES.', kind: 'launch-failed' } } : { status: 202, body: { ok: true, installing: '0.3.0' } }),
  });
  await p.page.flush();
  await p.btn.click().results[0];
  assert.deepStrictEqual([p.text.textContent, p.text.title, p.retry.hidden], ['Update failed.', 'The installer could not be started: EACCES.', false]);
  await p.retry.click().results[0];
  assert.strictEqual(n, 2);
  assert.strictEqual(p.text.textContent, 'Installing… Seeding Ops closes, and reopens when it is done.');
  assert.strictEqual(p.retry.hidden, true);

  const gone = barPage({
    '/api/update/check': { body: ST({ download: DL('ready', { received: 9, total: 9 }) }) },
    '/api/update/install': { status: 409, body: { error: 'Seeding-Ops-0.3.0-setup.exe is no longer in the temp folder (antivirus may have removed it). Press Update to download it again.', kind: 'gone' } },
    '/api/update/download': { status: 202, body: { busy: false, updating: null, download: DL('downloading', { received: 0, total: 9 }) } },
  });
  await gone.page.flush();
  await gone.btn.click().results[0];
  assert.match(gone.text.title, /no longer in the temp folder/);
  await gone.retry.click().results[0];
  assert.ok(gone.page.requests.some((r) => r.url === '/api/update/download'), 'Retry downloads it again');
  assert.strictEqual(gone.text.textContent, 'Downloading v0.3.0…');
});

test('update bar: a pull or push does not hold back Update (the download closes nothing); it holds back Install and restart, with a reason, until it is done', async () => {
  let busy = true;
  const idle = barPage({ '/api/update/check': { body: ST({ busy: true }) } });
  await idle.page.flush();
  assert.deepStrictEqual([idle.btn.hidden, idle.btn.textContent, idle.btn.disabled], [false, 'Update', false]);

  const p = barPage({
    '/api/update/check': { body: ST({ busy: true, download: DL('ready', { received: 9, total: 9 }) }) },
    '/api/update': () => ({ body: { busy, updating: null, download: DL('ready', { received: 9, total: 9 }) } }),
  });
  await p.page.flush();
  assert.deepStrictEqual([p.btn.hidden, p.btn.textContent, p.btn.disabled, p.btn.title], [false, 'Install and restart', true, 'Finish the current pull or push first']);
  p.btn.click();
  await p.page.flush();
  assert.ok(!p.page.requests.some((r) => r.url === '/api/update/install'), 'nothing is installed while busy');
  // The busy state is read again every few seconds while an update is on offer (local, not GitHub).
  busy = false;
  p.page.runTimers();
  await p.page.flush();
  assert.deepStrictEqual([p.btn.disabled, p.btn.title], [false, 'Seeding Ops closes, installs v0.3.0 and reopens. Your tiers, tournaments and start.gg connection are kept.']);
  const polls = p.page.requests.filter((r) => r.url === '/api/update');
  assert.strictEqual(polls.length, 1);
  assert.strictEqual(p.checks().length, 1, 'the poll never re-checks GitHub');
});
