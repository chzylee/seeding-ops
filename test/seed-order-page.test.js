'use strict';
// The seeding list's guarantees, RUN (Amendment A7; it took over the table's seed controls, whose
// tests these replace): app/public/seeding.js boots with the real lib/view/model.js and render.js on a
// fake page (testlib/fake-dom.js) built from the real app/public/seeding.html, and every request it
// makes goes to the real server (app/server.js createApp through testlib/inject.js) over a pulled
// tournament on the fake start.gg (testlib/seed-world.js). Alt+Home on a row stands in for a drag (both
// end in the same move(); the pointer path needs layout a fake page lacks). What is checked is what
// reached the server, state.json and start.gg.
//
// Noah, 2026-12-03: the table is the data view; seeds are arranged in a list of their own. A move is
// only a draft until Save; Discard asks first; closing with unsaved changes asks; Upload to start.gg
// saves, shows what will change, and posts on a confirm; Export to CSV writes the list as shown.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../lib/pool');
const M = require('../lib/view/model');
const seeding = require('../lib/seeding');
const data = require('../lib/view/data');
const { parseCsv } = require('../lib/output');
const { loadPage } = require('../testlib/fake-dom');
const { inject } = require('../testlib/inject');
const { seedWorld, T_SLUG, E_SLUG } = require('../testlib/seed-world');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const SRC = ['lib/view/model.js', 'lib/view/render.js', 'app/public/seeding.js'].map(read).join('\n;\n');
const HTML = read('app/public/seeding.html');

// The page, booted against the world's server. hold(url, init): return a promise to delay that request
// (the test releases it), or null to answer at once.
async function bootPage(w, { hold = () => null, docked = false, handoff = null } = {}) {
  const parts = [];
  const told = [];        // what the page said on the channel
  const toParent = [];    // what the docked page told the table's page
  const winEvents = {};   // window listeners (beforeunload, message, storage)
  const chans = [];
  const stored = new Map(handoff ? [[`seeding:handoff:${T_SLUG}:${E_SLUG}`, JSON.stringify(handoff)]] : []);
  const g = {
    location: { pathname: `/t/${T_SLUG}/seed`, search: `?game=${w.gid}&event=${E_SLUG}${docked ? '&docked=1' : ''}`, origin: 'http://127.0.0.1:8765', href: '' },
    localStorage: { getItem: (k) => (stored.has(k) ? stored.get(k) : null), setItem: (k, v) => { stored.set(k, String(v)); }, removeItem: (k) => { stored.delete(k); } },
    BroadcastChannel: class { constructor(name) { this.name = name; chans.push(this); } postMessage(m) { told.push(m); } },
    parent: { postMessage: (m) => { toParent.push(m); } },
    addEventListener: (type, fn) => { (winEvents[type] = winEvents[type] || []).push(fn); },
    open: () => null,
    Blob: class { constructor(p) { parts.push(...p); } }, URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    CSS: { escape: (s) => String(s) }, Buffer,
  };
  const answer = async (url, init) => {
    const r = await inject(w.app.handler, { url, method: init.method || 'GET', headers: init.headers || {}, body: init.body || '' });
    return /\.csv$/.test(url) && r.status === 200 ? { status: 200, body: r.text, raw: true } : { status: r.status, body: r.text ? r.json() : {} };
  };
  const page = loadPage(SRC, {
    html: HTML, globals: g,
    fetch: (url, init = {}) => { const h = hold(url, init); return h ? h.then(() => answer(url, init)) : answer(url, init); },
  });
  const el = (id) => page.document.getElementById(id);
  const until = async (cond, n = 200) => { for (let i = 0; i < n && !cond(); i++) await page.flush(2); assert.ok(cond(), 'timed out waiting'); };
  await until(() => /data-pid/.test(el('swList').innerHTML));
  const sent = (re) => page.requests.filter((r) => re.test(r.url)).map((r) => ({ url: r.url, body: r.body ? JSON.parse(r.body) : null }));
  const order = () => [...el('swList').innerHTML.matchAll(/data-pid="([^"]+)"/g)].map((m) => m[1]);
  // A key on a focused row. Alt+Home: the player goes to the top (the page's keyboard move).
  const key = (pid, k, extra = {}) => el('swList').dispatch('keydown', { key: k, altKey: false, ctrlKey: false, metaKey: false, ...extra, target: { closest: (sel) => (sel === 'li.sw-row' ? { dataset: { pid } } : null) } });
  const toTop = (pid) => key(pid, 'Home', { altKey: true });
  const click = async (id) => { const e = el(id).dispatch('click'); await page.flush(4); return e; };
  // Answer the open question (Discard? Save before closing?) by its button.
  const say = async (id) => {
    assert.ok(el('swAsk').open, 'a question is open');
    const b = ['swAskA', 'swAskB', 'swAskC'].map(el).find((x) => !x.hidden && x.dataset.answer === id);
    assert.ok(b, `the question has a "${id}" button`);
    b.dispatch('click');
    await page.flush(6);
  };
  const state = () => el('swState').textContent;
  const fire = (type, ev) => (winEvents[type] || []).map((fn) => fn(ev));
  return { page, el, until, sent, order, key, toTop, click, say, state, told, toParent, chans, parts, fire, stored };
}
const top = (order, id) => M.moveSeed(order, id, order[0], 'before');
const deferred = () => { let release; const p = new Promise((r) => { release = r; }); return { p, release }; };
const savedOrder = (w) => { const s = seeding.savedFor(pool.readState(w.tDir), E_SLUG); return s ? s.order : null; };

test('the list: starts in tier order, each row seed · T<tier> · tag with the untiered marked; nothing to save yet', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  assert.deepStrictEqual(p.order(), w.initial, 'the saved order, else tier order');
  const html = p.el('swList').innerHTML;
  assert.match(html, /<span class="sw-n">1<\/span><span class="sw-tier" title="Tier 9">T9<\/span><span class="sw-tag">/);
  const untiered = w.initial.filter((id) => !(w.vm.notes[id] && Number.isFinite(w.vm.notes[id].tier))).length;
  assert.ok(untiered > 0);
  assert.strictEqual((html.match(/class="sw-row untiered"/g) || []).length, untiered);
  assert.match(html, /<span class="sw-tier" title="No tier yet\. Set one in the table\.">T\?<\/span>/);
  assert.match(p.el('swUntiered').textContent, new RegExp(`^${untiered} players? ha(s|ve) no tier`));
  assert.strictEqual(p.state(), 'Saved');
  assert.strictEqual(p.el('swSave').disabled, true);
  assert.strictEqual(p.el('swDiscard').disabled, true);
  assert.deepStrictEqual({ ...p.told[0] }, { type: 'seeding-open', game: w.gid, event: E_SLUG, docked: false }, 'the table learns which event the list shows');
});

test('a move is a draft: nothing is sent until Save; Save stores the order on screen and tells the table', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  const mover = w.initial[w.initial.length - 1];
  p.toTop(mover);
  const moved = top(w.initial, mover);
  assert.deepStrictEqual(p.order(), moved);
  assert.strictEqual(p.state(), 'Unsaved changes');
  assert.strictEqual(p.el('swSave').disabled, false);
  assert.strictEqual(p.el('swDiscard').disabled, false);
  await p.page.flush(10);
  assert.strictEqual(p.sent(/\/seeds$/).length, 0, 'a move alone saves nothing');
  assert.strictEqual(savedOrder(w), null);
  // Moving back to the saved order is not a change.
  p.key(mover, 'End', { altKey: true });
  assert.strictEqual(p.state(), 'Saved');
  p.toTop(mover);
  await p.click('swSave');
  await p.until(() => p.state() === 'Saved');
  const body = p.sent(/\/seeds$/)[0].body;
  assert.strictEqual(body.event, E_SLUG);
  assert.strictEqual(body.mode, 'arranged');
  assert.deepStrictEqual(body.order, moved);
  assert.strictEqual(body.base, 0, 'it builds on the rev the page read');
  assert.deepStrictEqual(savedOrder(w), moved, 'a reload shows it');
  const msg = p.told.find((m) => m.type === 'seeds-saved');
  assert.deepStrictEqual(msg.saved.order, moved);
  assert.strictEqual(msg.rev, 1);
  assert.strictEqual(p.el('swSave').disabled, true);
});

test('arrow keys alone walk the list; only Alt+arrow moves a player', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  p.key(w.initial[3], 'ArrowUp');
  p.key(w.initial[3], 'Home');
  assert.deepStrictEqual(p.order(), w.initial);
  assert.strictEqual(p.state(), 'Saved');
  p.key(w.initial[3], 'ArrowUp', { altKey: true });
  assert.deepStrictEqual(p.order(), M.moveSeed(w.initial, w.initial[3], w.initial[2], 'before'));
  assert.match(p.el('swLive').textContent, /: seed 3 of \d+$/, 'the move is announced');
});

test('Discard asks first: Cancel keeps the draft, Discard goes back to the saved order; nothing is sent', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  const moved = top(w.initial, w.initial[5]);
  p.toTop(w.initial[5]);
  await p.click('swDiscard');
  assert.strictEqual(p.el('swAsk').open, true);
  assert.strictEqual(p.el('swAskTitle').textContent, 'Discard your changes?');
  await p.say('cancel');
  assert.deepStrictEqual(p.order(), moved, 'Cancel: the draft is still there');
  assert.strictEqual(p.state(), 'Unsaved changes');
  await p.click('swDiscard');
  await p.say('discard');
  assert.deepStrictEqual(p.order(), w.initial);
  assert.strictEqual(p.state(), 'Saved');
  assert.strictEqual(p.sent(/\/seeds$/).length, 0);
});

test('Reset to tier order shows only for an arranged list, asks, and is stored by Save as tier order', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  assert.strictEqual(p.el('swReset').hidden, true, 'tier order already: nothing to reset');
  p.toTop(w.initial[4]);
  await p.click('swSave');
  await p.until(() => p.state() === 'Saved');
  assert.strictEqual(p.el('swReset').hidden, false);
  await p.click('swReset');
  await p.say('reset');
  assert.deepStrictEqual(p.order(), w.initial);
  assert.strictEqual(p.state(), 'Unsaved changes', 'the reset is a draft too');
  assert.deepStrictEqual(savedOrder(w), top(w.initial, w.initial[4]));
  await p.click('swSave');
  await p.until(() => p.state() === 'Saved');
  assert.strictEqual(p.sent(/\/seeds$/)[1].body.mode, 'tiers');
  assert.strictEqual(savedOrder(w), null, 'tier order again: seeds follow tiers');
});

test('another window saved this event since the page read it: Save is refused, the draft stays, and a second Save replaces that order', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  const theirs = top(w.initial, w.initial[2]);
  seeding.setOrder(data.tabSource(w.outRoot, T_SLUG, w.gid), E_SLUG, { mode: 'arranged', order: theirs, base: 0, client: 'pB', seq: 1 });
  const mine = top(w.initial, w.initial[6]);
  p.toTop(w.initial[6]);
  await p.click('swSave');
  await p.until(() => p.sent(/\/seeds$/).length === 1 && !p.el('swNote').hidden);
  assert.deepStrictEqual(savedOrder(w), theirs, 'the other window\'s order is not erased');
  assert.match(p.el('swNote').textContent, /^Not saved: this event's order was saved from another window/);
  assert.deepStrictEqual(p.order(), mine, 'this page\'s changes are still on screen');
  assert.strictEqual(p.state(), 'Unsaved changes');
  await p.click('swSave');
  await p.until(() => p.state() === 'Saved');
  assert.strictEqual(p.sent(/\/seeds$/)[1].body.base, 1, 'the second Save builds on the other window\'s rev');
  assert.deepStrictEqual(savedOrder(w), mine);
});

test('a move made while Save is on its way stays an unsaved change', async () => {
  const w = await seedWorld();
  const wire = deferred();
  const p = await bootPage(w, { hold: (url) => (/\/seeds$/.test(url) ? wire.p : null) });
  p.toTop(w.initial[5]);
  const first = top(w.initial, w.initial[5]);
  p.el('swSave').dispatch('click');
  await p.until(() => p.sent(/\/seeds$/).length === 1);
  p.toTop(w.initial[7]);
  wire.release();
  await p.until(() => savedOrder(w) !== null);
  await p.page.flush(10);
  assert.deepStrictEqual(savedOrder(w), first, 'what was on screen at the click is what was stored');
  assert.deepStrictEqual(p.order(), top(first, w.initial[7]));
  assert.strictEqual(p.state(), 'Unsaved changes');
});

test('Upload to start.gg: saves first, shows what will change, and posts only on the dialog\'s Upload; start.gg gets the list', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  const dry0 = (await w.req(`push/${E_SLUG}/dry-run`)).json();
  const mover = w.seeded(w.initial, dry0).slice(-1)[0];
  p.toTop(mover);
  const moved = top(w.initial, mover);
  await p.click('swUpload');
  await p.until(() => /push-diff/.test(p.el('swUploadBody').innerHTML));
  assert.deepStrictEqual(savedOrder(w), moved, 'the unsaved move was saved before anything else');
  assert.strictEqual(p.state(), 'Saved');
  assert.ok(p.page.requests.findIndex((r) => /\/seeds$/.test(r.url)) < p.page.requests.findIndex((r) => /dry-run$/.test(r.url)));
  assert.strictEqual(p.el('swUploadDlg').open, true);
  assert.match(p.el('swUploadBody').innerHTML, /your arranged seed order/);
  assert.match(p.el('swUploadStatus').textContent, /Nothing has been sent yet\.$/);
  assert.strictEqual(w.pushes().length, 0, 'opening the dialog sends nothing to start.gg');
  assert.strictEqual(p.el('swUploadGo').disabled, false);
  await p.click('swUploadGo');
  await p.until(() => w.pushes().length === 1);
  await p.until(() => !p.el('swUploadDlg').open);
  assert.deepStrictEqual(w.playersOf(dry0, w.pushed()), w.seeded(moved, dry0), 'start.gg got the moved list, seed 1 first');
  const body = p.sent(/\/post$/)[0].body;
  assert.strictEqual(body.confirm, true);
  assert.deepStrictEqual(body.seeding.order, moved);
  assert.deepStrictEqual(body.proposed, M.proposedPairs(M.pushPlan(dry0.entries, { order: moved, mode: 'arranged' }).rows), 'and the plan the dialog showed');
  assert.match(p.el('swNote').textContent, /^Uploaded \d+ seeds for .* to start\.gg at /);
});

test('Upload with nothing arranged posts the tier-order list as shown and keeps it tier order; Cancel sends nothing', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  await p.click('swUpload');
  await p.until(() => /push-diff/.test(p.el('swUploadBody').innerHTML));
  assert.match(p.el('swUploadBody').innerHTML, /the seeding list in tier order/);
  assert.strictEqual(p.sent(/\/seeds$/).length, 0, 'nothing unsaved: no save');
  await p.click('swUploadCancel');
  assert.strictEqual(p.el('swUploadDlg').open, false);
  assert.strictEqual(w.pushes().length, 0);
  await p.click('swUpload');
  await p.until(() => p.sent(/dry-run$/).length === 2 && /push-diff/.test(p.el('swUploadBody').innerHTML));
  await p.click('swUploadGo');
  await p.until(() => w.pushes().length === 1);
  const dry = (await w.req(`push/${E_SLUG}/dry-run`)).json();
  const body = p.sent(/\/post$/)[0].body;
  assert.deepStrictEqual(body.seeding.order, w.initial);
  assert.strictEqual(body.seeding.mode, 'tiers');
  assert.deepStrictEqual(w.playersOf(dry, w.pushed()), w.seeded(w.initial, dry));
  assert.strictEqual(savedOrder(w), null);
});

test('Upload does not open when the save before it is refused', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  seeding.setOrder(data.tabSource(w.outRoot, T_SLUG, w.gid), E_SLUG, { mode: 'arranged', order: top(w.initial, w.initial[2]), base: 0, client: 'pB', seq: 1 });
  p.toTop(w.initial[6]);
  await p.click('swUpload');
  await p.until(() => !p.el('swNote').hidden);
  assert.strictEqual(p.el('swUploadDlg').open, false);
  assert.strictEqual(p.sent(/dry-run$/).length, 0);
  assert.strictEqual(w.pushes().length, 0);
});

test('Export to CSV writes the list as shown, unsaved moves included: seed, tier, tag, player id of this event only', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  p.toTop(w.initial[w.initial.length - 1]);
  const column = top(w.initial, w.initial[w.initial.length - 1]);
  const e = p.el('swExport').dispatch('click');
  await Promise.all(e.results);
  await p.page.flush(10);
  const req = p.sent(/seeds\.csv$/)[0];
  assert.strictEqual(req.body.event, E_SLUG);
  assert.strictEqual(req.body.list, true);
  assert.deepStrictEqual(req.body.seeding, { mode: 'arranged', order: column });
  const text = p.parts.map((x) => String(x)).join('');
  const rows = parseCsv(text);
  assert.deepStrictEqual(Object.keys(rows[0]).map((k) => k.replace(/^﻿/, '')), ['seed', 'tier', 'tag', 'player_id']);
  assert.deepStrictEqual(rows.map((r) => r.player_id), column);
  assert.deepStrictEqual(rows.map((r) => r.seed || r['﻿seed']), column.map((_, i) => String(i + 1)));
  assert.strictEqual(savedOrder(w), null, 'an export saves nothing');
  assert.match(p.el('swNote').textContent, /The list has unsaved changes; the file has them too\.$/);
});

test('docked: Close with unsaved changes asks Save / Don\'t save / Cancel, and the table\'s page is told only when it is fine to close', async () => {
  const w = await seedWorld();
  const p = await bootPage(w, { docked: true });
  assert.strictEqual(p.el('swClose').hidden, false);
  assert.strictEqual(p.el('swPop').hidden, false);
  const closes = () => p.toParent.filter((m) => m.action === 'close').length;
  p.toTop(w.initial[5]);
  assert.deepStrictEqual(p.toParent.filter((m) => m.action === 'dirty').map((m) => m.dirty), [false, true], 'the table\'s page knows the list has unsaved changes');
  await p.click('swClose');
  assert.strictEqual(p.el('swAskTitle').textContent, 'Save changes before closing?');
  await p.say('cancel');
  assert.strictEqual(closes(), 0, 'Cancel: still open');
  await p.click('swClose');
  await p.say('drop');
  assert.strictEqual(closes(), 1, 'Don\'t save: closed');
  assert.strictEqual(savedOrder(w), null, 'and nothing was stored');

  const q = await bootPage(w, { docked: true });
  q.toTop(w.initial[5]);
  await q.click('swClose');
  await q.say('save');
  await q.until(() => q.toParent.some((m) => m.action === 'close'));
  assert.deepStrictEqual(savedOrder(w), top(w.initial, w.initial[5]), 'Save: stored, then closed');

  const clean = await bootPage(w, { docked: true });
  await clean.click('swClose');
  assert.strictEqual(clean.el('swAsk').open, false, 'nothing unsaved: no question');
  assert.ok(clean.toParent.some((m) => m.action === 'close'));
});

test('closing the window with unsaved changes gets the browser\'s own prompt; with none, it closes quietly', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  const leave = () => { const e = { prevented: false, preventDefault() { this.prevented = true; } }; p.fire('beforeunload', e); return e; };
  assert.strictEqual(leave().prevented, false);
  p.toTop(w.initial[5]);
  const e = leave();
  assert.strictEqual(e.prevented, true);
  assert.strictEqual(e.returnValue, '');
  await p.click('swSave');
  await p.until(() => p.state() === 'Saved');
  assert.strictEqual(leave().prevented, false);
});

test('the table says a tier changed: a clean list follows the new tier order; an unsaved one keeps its order and shows the new tier', async () => {
  const w = await seedWorld();
  const p = await bootPage(w);
  const last = w.initial[w.initial.length - 1];
  const edit = async (pid, tier) => {
    const r = await inject(w.app.handler, { url: `/api/t/${T_SLUG}/g/${w.gid}/player/${pid}`, method: 'POST', headers: { 'X-Seeding-App': '1' }, body: JSON.stringify({ tier: String(tier) }) });
    assert.strictEqual(r.status, 200);
    p.chans[0].onmessage({ data: { type: 'tiers-changed', game: w.gid } });
    await p.until(() => new RegExp(`data-pid="${pid}"[^>]*aria-label="Seed \\d+, tier ${tier},`).test(p.el('swList').innerHTML));
  };
  await edit(last, 10);
  assert.strictEqual(p.order()[0], last, 'tier order: the new top tier is seed 1');
  assert.strictEqual(p.state(), 'Saved');
  const mover = p.order()[4];
  p.toTop(mover);
  const mine = p.order();
  await edit(last, 2);
  assert.deepStrictEqual(p.order(), mine, 'an unsaved order is not rearranged under the organizer');
  assert.strictEqual(p.state(), 'Unsaved changes');
});

test('a popped-out window picks up the docked list\'s unsaved draft once', async () => {
  const w = await seedWorld();
  const moved = top(w.initial, w.initial[5]);
  const p = await bootPage(w, { handoff: { mode: 'arranged', order: moved, at: Date.now() } });
  assert.deepStrictEqual(p.order(), moved);
  assert.strictEqual(p.state(), 'Unsaved changes');
  assert.strictEqual(p.stored.size, 0, 'the handed-over draft is used once');
});

test('the server: /t/<t>/seed serves the seeding list for a tournament that was added, and only then; its script is served', async () => {
  const w = await seedWorld();
  const page = await inject(w.app.handler, { url: `/t/${T_SLUG}/seed?game=${w.gid}&event=${E_SLUG}` });
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /<script src="\/static\/seeding\.js"><\/script>/);
  for (const id of ['swSave', 'swDiscard', 'swExport', 'swUpload', 'swList', 'swCard', 'swAsk']) assert.match(page.text, new RegExp(`id="${id}"`));
  assert.strictEqual((await inject(w.app.handler, { url: '/t/not-added/seed' })).status, 404);
  assert.strictEqual((await inject(w.app.handler, { url: '/static/seeding.js' })).status, 200);
});

test('the table\'s page: the seed controls and the push panel are gone; a Seeding button and the dock are there', () => {
  const html = read('app/public/tournament.html');
  for (const id of ['seedMode', 'seedSort', 'seedReset', 'seedEvent', 'pushToggle', 'pushBody']) assert.doesNotMatch(html, new RegExp(`id="${id}"`));
  for (const id of ['seedingToggle', 'seedDock', 'seedFrame']) assert.match(html, new RegExp(`id="${id}"`));
  const app = read('app/public/app.js');
  assert.doesNotMatch(app, /\/seeds'|push\/|button\.drag/, 'the table writes no seed order and pushes nothing');
  assert.match(app, /tell\(\{ type: 'tiers-changed', game: G \}\)/);
});
