'use strict';
// lib/update.js — the update check, the signature check, the download, and how the installer is run.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const U = require('../lib/update');
const { makeSigner } = require('../testlib/minisign');

const REPO = 'someone/seeding-ops';
const config = (pubkey = '') => ({ repo: REPO, endpoint: `https://github.com/${REPO}/releases/latest/download/latest.json`, pubkey, releasesPage: `https://github.com/${REPO}/releases/latest` });
const installerUrl = (v) => `https://github.com/${REPO}/releases/download/v${v}/Seeding-Ops-${v}-windows-setup.exe`;
const manifest = (v, signature = 'sig', key = 'windows-x86_64') => ({ version: v, notes: 'Notes', pub_date: '2026-11-06T00:00:00Z', platforms: { [key]: { url: installerUrl(v), signature } } });
const reply = (status, body, headers = {}) => new Response(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers });

test('update: versions compare as semver (v prefix, pre-releases before their release); junk is not a version', () => {
  assert.strictEqual(U.compareVersions('0.2.0', '0.1.0'), 1);
  assert.strictEqual(U.compareVersions('v0.1.0', '0.1.0'), 0);
  assert.strictEqual(U.compareVersions('0.10.0', '0.9.9'), 1, 'numeric, not string, order');
  assert.strictEqual(U.compareVersions('1.0.0-beta.1', '1.0.0'), -1);
  assert.strictEqual(U.compareVersions('1.0.0', '1.0.0-rc.1'), 1);
  assert.strictEqual(U.compareVersions('latest', '0.1.0'), null);
});

test('update: a minisign signature from the matching key verifies (prehashed ED and legacy Ed); anything else is refused', () => {
  const s = makeSigner();
  const file = Buffer.from('installer bytes '.repeat(1000));
  assert.match(U.verifySignature(file, s.sign(file), s.pubkey).trustedComment, /file:Seeding-Ops-0\.3\.0-windows-setup\.exe/);
  U.verifySignature(file, s.sign(file, { prehashed: false }), s.pubkey);
  const tampered = Buffer.from(file); tampered[10] ^= 1;
  assert.throws(() => U.verifySignature(tampered, s.sign(file), s.pubkey), /does not match the file/);
  const other = makeSigner();
  assert.throws(() => U.verifySignature(file, other.sign(file), s.pubkey), /different key/);
  const forged = makeSigner({ keyId: s.keyId });   // same key id, different key
  assert.throws(() => U.verifySignature(file, forged.sign(file), s.pubkey), /does not match/);
  // The trusted comment is covered by the global signature.
  const text = Buffer.from(s.sign(file), 'base64').toString().replace('file:Seeding', 'file:Evil');
  assert.throws(() => U.verifySignature(file, Buffer.from(text).toString('base64'), s.pubkey), /trusted comment/);
  assert.throws(() => U.verifySignature(file, 'not a signature', s.pubkey), /not a minisign signature/);
  assert.throws(() => U.verifySignature(file, s.sign(file), 'bm90IGEga2V5'), /not a minisign Ed25519 key/);
});

test('update: check reads latest.json and says whether it is newer; errors say what kind', async () => {
  const seen = [];
  const f = (body, status = 200) => async (url) => { seen.push(url); return reply(status, body); };
  const newer = await U.check({ fetchImpl: f(manifest('0.3.0')), config: config(), current: '0.2.0' });
  assert.deepStrictEqual([newer.available, newer.latest, newer.current, newer.url], [true, '0.3.0', '0.2.0', installerUrl('0.3.0')]);
  assert.strictEqual(seen[0], `https://github.com/${REPO}/releases/latest/download/latest.json`);
  assert.strictEqual((await U.check({ fetchImpl: f(manifest('0.2.0')), config: config(), current: '0.2.0' })).available, false);
  assert.strictEqual((await U.check({ fetchImpl: f(manifest('v0.1.0')), config: config(), current: '0.2.0' })).available, false, 'never a downgrade');
  assert.strictEqual((await U.check({ fetchImpl: f(manifest('0.3.0', 's', 'windows-x86_64-nsis')), config: config(), current: '0.2.0' })).available, true);
  // Audit #10: no latest.json on the newest release is not "nothing published": say the app can't install it.
  await assert.rejects(U.check({ fetchImpl: f('Not Found', 404), config: config(), current: '0.2.0' }), (e) => e.kind === 'no-release' && /cannot install it from here[\s\S]*release page/.test(e.message));
  await assert.rejects(U.check({ fetchImpl: async () => { throw new Error('ENOTFOUND github.com'); }, config: config(), current: '0.2.0' }), (e) => e.kind === 'unreachable');
  await assert.rejects(U.check({ fetchImpl: f('<html>', 200), config: config(), current: '0.2.0' }), (e) => e.kind === 'bad-manifest');
  await assert.rejects(U.check({ fetchImpl: f({ version: '0.3.0', platforms: { 'darwin-aarch64': {} } }), config: config(), current: '0.2.0' }), (e) => e.kind === 'bad-manifest');
});

test('update: download takes only this repo\'s release links, needs a key and a signature, and writes nothing that fails the check', async () => {
  const s = makeSigner();
  const file = Buffer.from('MZ fake installer');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeding-update-'));
  const info = { latest: '0.3.0', url: installerUrl('0.3.0'), signature: s.sign(file) };
  const fetchImpl = async () => reply(200, file);
  await assert.rejects(U.download({ fetchImpl, info: { ...info, url: 'https://evil.example/setup.exe' }, config: config(s.pubkey), tmpDir }), (e) => e.kind === 'bad-manifest');
  await assert.rejects(U.download({ fetchImpl, info, config: config(''), tmpDir }), (e) => e.kind === 'no-key');
  await assert.rejects(U.download({ fetchImpl, info: { ...info, signature: '' }, config: config(s.pubkey), tmpDir }), (e) => e.kind === 'unsigned');
  await assert.rejects(U.download({ fetchImpl: async () => reply(200, Buffer.from('MZ something else')), info, config: config(s.pubkey), tmpDir }), (e) => e.kind === 'bad-signature');
  assert.deepStrictEqual(fs.readdirSync(tmpDir), [], 'nothing written for a refused download');
  const out = await U.download({ fetchImpl, info, config: config(s.pubkey), tmpDir });
  assert.strictEqual(out, path.join(tmpDir, 'Seeding-Ops-0.3.0-setup.exe'));
  assert.strictEqual(out, U.installerPath(tmpDir, '0.3.0'));
  assert.ok(fs.readFileSync(out).equals(file));
});

// Amendment A10: the page shows a progress bar, so the download says how far it is.
test('update: download reports progress as the bytes arrive, against the size GitHub gives (0 when it gives none)', async () => {
  const s = makeSigner();
  const parts = [Buffer.from('MZ part one, '), Buffer.from('part two, '), Buffer.from('part three')];
  const file = Buffer.concat(parts);
  const info = { latest: '0.3.0', url: installerUrl('0.3.0'), signature: s.sign(file) };
  const streamed = (headers) => async () => new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(new Uint8Array(p)); c.close(); } }), { status: 200, headers });
  const run = async (headers) => {
    const seen = [];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeding-update-'));
    const out = await U.download({ fetchImpl: streamed(headers), info, config: config(s.pubkey), tmpDir, onProgress: (received, total) => seen.push([received, total]) });
    assert.ok(fs.readFileSync(out).equals(file));
    return seen;
  };
  const n = file.length;
  assert.deepStrictEqual(await run({ 'content-length': String(n) }), [[0, n], [parts[0].length, n], [parts[0].length + parts[1].length, n], [n, n]]);
  assert.deepStrictEqual((await run({})).map((x) => x[1]), [0, 0, 0, 0], 'no size: the total stays 0');
  // A download that breaks part way is "unreachable" (try again), and nothing is written.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeding-update-'));
  const broken = async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(parts[0])); c.error(new Error('socket hang up')); } }), { status: 200 });
  await assert.rejects(U.download({ fetchImpl: broken, info, config: config(s.pubkey), tmpDir }), (e) => e.kind === 'unreachable' && /stopped part way/.test(e.message));
  assert.deepStrictEqual(fs.readdirSync(tmpDir), []);
});

test('update: an installer already in the temp folder is used when it is still this release\'s file, and downloaded again when it is not', async () => {
  const s = makeSigner();
  const file = Buffer.from('MZ fake installer');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeding-update-'));
  const info = { latest: '0.3.0', url: installerUrl('0.3.0'), signature: s.sign(file) };
  let fetched = 0;
  const fetchImpl = async () => { fetched++; return reply(200, file); };
  fs.writeFileSync(U.installerPath(tmpDir, '0.3.0'), file);
  const seen = [];
  await U.download({ fetchImpl, info, config: config(s.pubkey), tmpDir, onProgress: (r, t) => seen.push([r, t]) });
  assert.deepStrictEqual([fetched, seen], [0, [[file.length, file.length]]], 'no request: the copy on disk verifies');
  fs.writeFileSync(U.installerPath(tmpDir, '0.3.0'), Buffer.from('MZ left over from something else'));
  const out = await U.download({ fetchImpl, info, config: config(s.pubkey), tmpDir });
  assert.strictEqual(fetched, 1);
  assert.ok(fs.readFileSync(out).equals(file), 'replaced with the genuine file');
});

test('update: the downloaded file is checked again before it runs: gone, or changed since the download, is refused', () => {
  const s = makeSigner();
  const file = Buffer.from('MZ fake installer');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeding-update-'));
  const p = U.installerPath(tmpDir, '0.3.0');
  assert.throws(() => U.verifyFile(p, s.sign(file), s.pubkey), (e) => e.kind === 'gone' && /antivirus/.test(e.message));
  fs.writeFileSync(p, file);
  U.verifyFile(p, s.sign(file), s.pubkey);
  fs.writeFileSync(p, Buffer.from('MZ swapped'));
  assert.throws(() => U.verifyFile(p, s.sign(file), s.pubkey), (e) => e.kind === 'bad-signature');
});

// Audit #5: the link check compared the raw string's prefix, so ".." walked out of the repository.
test('update: only this repository\'s release downloads pass the link check, however the path is spelled', () => {
  const base = `https://github.com/${REPO}/releases/download`;
  assert.strictEqual(U.allowedUrl(`${base}/v0.3.0/Seeding-Ops-0.3.0-windows-setup.exe`, REPO), true);
  for (const bad of [
    `${base}/../../../other/repo/releases/download/v1/x.exe`,
    `${base}/%2e%2e/%2e%2e/%2e%2e/other/repo/releases/download/v1/x.exe`,
    `${base}\\..\\..\\..\\other\\x.exe`,
    `http://github.com/${REPO}/releases/download/v1/x.exe`,
    `https://github.com.evil.example/${REPO}/releases/download/v1/x.exe`,
    `https://user@github.com/${REPO}/releases/download/v1/x.exe`,
    `https://github.com:8443/${REPO}/releases/download/v1/x.exe`,
    `https://github.com/${REPO}/releases/latest`,
    'not a url',
  ]) assert.strictEqual(U.allowedUrl(bad, REPO), false, bad);
});

const { EventEmitter } = require('node:events');
// A fake child process that emits what Node and Bun emit (both checked: 'spawn' for a real exe,
// 'error' ENOENT for a missing one, and the process lives on).
const fakeSpawn = (calls, outcome = 'spawn') => (cmd, args, opts) => {
  calls.push({ cmd, args, opts });
  const c = new EventEmitter();
  c.unref = () => calls.push('unref');
  process.nextTick(() => (outcome === 'spawn' ? c.emit('spawn') : c.emit('error', Object.assign(new Error('spawn failed'), { code: outcome }))));
  return c;
};

// Amendment A10 (Noah, 2026-12-06: "app closes and nothing happens ... minimal happening out of sight"):
// the installer is started itself, in view, the way Tauri's updater starts it. No helper process, no
// wait, nothing hidden. (The hidden PowerShell this replaced exited at once on Noah's PC.)
test('update: the installer is started directly, in view and detached, with the NSIS update flags; no helper process', async () => {
  const calls = [];
  const file = "C:\\Users\\Ann [Team]\\AppData\\Local\\Temp\\O'Neil's\\Seeding-Ops-0.3.0-setup.exe";
  const r = await U.runInstaller(file, { spawnImpl: fakeSpawn(calls), exists: () => true });
  assert.deepStrictEqual(r, { file, args: ['/P', '/UPDATE', '/R'] });
  assert.strictEqual(calls[0].cmd, file, 'the installer itself, its path as it is (spaces, brackets, an apostrophe)');
  assert.deepStrictEqual(calls[0].args, ['/P', '/UPDATE', '/R']);
  assert.deepStrictEqual(calls[0].opts, { detached: true, stdio: 'ignore' }, 'not tied to the server, and not hidden');
  assert.strictEqual(calls[1], 'unref');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'update.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(src, /powershell|cmd\.exe|Start-Sleep|windowsHide/i, 'nothing starts a shell or hides a window');
});

// The gap the old tests left: every one of them injected the process start, so none saw that the real
// start ran nothing. This one uses the real spawn. The "installer" is this Node binary; a --require
// hook (inherited through NODE_OPTIONS) writes a marker with the arguments it was given, so the test
// sees that the program really ran, with the update flags, as a process of its own.
test('update: a real detached start really runs the program, with the update flags', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeding-update-run-'));
  const marker = path.join(dir, 'ran.json');
  const hook = path.join(dir, 'mark.js');
  fs.writeFileSync(hook, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(1)));\n`);
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${before || ''} --require "${hook.replace(/\\/g, '/')}"`.trim();
  try {
    const r = await U.runInstaller(process.execPath);
    assert.deepStrictEqual(r.args, ['/P', '/UPDATE', '/R']);
  } finally {
    if (before == null) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before;
  }
  let ran = null;
  for (let i = 0; i < 100 && !ran; i++) {
    try { ran = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { await new Promise((res) => setTimeout(res, 100)); }
  }
  assert.ok(ran, 'the started program ran');
  assert.deepStrictEqual(ran.map((a) => path.basename(a)), ['P', 'UPDATE', 'R'], 'and was given the flags');
});

// Audit #3: a launch that fails (blocked, or the downloaded exe removed by antivirus) used to be an
// unhandled 'error' event: the server crashed with no message. Now it is a rejection the server answers.
test('update: an installer that cannot start, or is gone, rejects (kind launch-failed) instead of crashing', async () => {
  const calls = [];
  await assert.rejects(U.runInstaller('C:\\tmp\\setup.exe', { spawnImpl: fakeSpawn(calls, 'ENOENT'), exists: () => true }),
    (e) => e.kind === 'launch-failed' && /could not be started: ENOENT/.test(e.message));
  await assert.rejects(U.runInstaller('C:\\tmp\\gone.exe', { spawnImpl: fakeSpawn(calls), exists: () => false }),
    (e) => e.kind === 'launch-failed' && /antivirus/.test(e.message));
  await assert.rejects(U.runInstaller('C:\\tmp\\setup.exe', { spawnImpl: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); }, exists: () => true }), (e) => e.kind === 'launch-failed');
});

test('update: config/updater.json names a repo; the app\'s version is package.json\'s, and package.json, tauri.conf.json and Cargo.toml agree', () => {
  const root = path.join(__dirname, '..');
  const c = U.readConfig(root);
  assert.match(c.repo, /^[\w.-]+\/[\w.-]+$/);
  assert.strictEqual(c.endpoint, `https://github.com/${c.repo}/releases/latest/download/latest.json`);
  const v = U.currentVersion(root);
  assert.notStrictEqual(U.parseVersion(v), null);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')).version, v, 'tauri.conf.json is the installer\'s version');
  assert.strictEqual(/^version\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(root, 'src-tauri', 'Cargo.toml'), 'utf8'))[1], v);
  if (c.pubkey) U.parsePublicKey(c.pubkey);   // a configured key must at least parse
});
