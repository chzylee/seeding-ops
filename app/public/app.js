// app/public/app.js — one game's tab on the tournament page (docs/design-tool.md, Pages): the seeding
// table, increment 2's page sliced by game. Fetches the view model from /api/t/<t>/g/<game>/data and
// renders it with SeedRender (lib/view/render.js, the same cells as views/major-table.js).
// app/public/tournament.js loads this script when a game tab is open, with window.SEED_TAB set.
//   - Summary first; per-player detail renders as it scrolls near the viewport.
//   - 📌 pins rows into a block frozen under the sticky header (localStorage, per event).
//   - ⇅ Compare opens the lower half: two players' summary rows, events both entered, series side by side.
//   - Refresh re-pulls the tournament on the server; this tab polls /status and shows the new pull when
//     it lands (the pull is swapped in through out/<t>/current, so it is never half new).
//   - The Seed column is read-only: seeds are arranged in the seeding list (seeding.js), docked on the
//     right by the Seeding button or in its own window. Export to CSV writes this table.
(function () {
  'use strict';
  const M = window.SeedModel, R = window.SeedRender;
  const TAB = window.SEED_TAB; // { t, game: { id, name }, events: [slug] } from tournament.js
  const T = TAB.t, G = String(TAB.game.id), SLUG = `${T}/${G}`;
  // The tab's own routes (data, exports, the T1 writes), and the tournament's (refresh, status, push).
  const api = (what) => `/api/t/${encodeURIComponent(T)}/g/${encodeURIComponent(G)}/${what}`;
  const tapi = (what) => `/api/t/${encodeURIComponent(T)}/${what}`;
  const $ = (id) => document.getElementById(id);
  const pane = $('pane'), table = $('summary'), thead = table.tHead, pinnedBody = table.tBodies[0], mainBody = table.tBodies[1];
  const details = $('details'), compare = $('compare'), cmpBody = $('cmpBody');
  const perf = (window.__seedPerf = { marks: {} });
  const mark = (k) => { perf.marks[k] = Math.round(performance.now()); };
  // Main-thread tasks over 50 ms (Chrome's Long Tasks API), kept for the performance check.
  perf.longTasks = [];
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) perf.longTasks.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true }); } catch { /* not supported */ }

  // localStorage is a convenience: any failure (private mode, quota, bad JSON) falls back to defaults.
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  };
  const PIN_KEY = `seeding:pins:${SLUG}`, CMP_KEY = `seeding:compare:${SLUG}`, FREEZE_KEY = `seeding:freeze2:${SLUG}`;
  let pins = store.get(PIN_KEY, []);
  if (!Array.isArray(pins)) pins = [];
  // Compare: up to CMP_MAX selected rows (Noah, 2026-10-15: "up to 3 selectable"; no automatic
  // overwrite — at the cap the other boxes grey out until one is deselected).
  const CMP_MAX = 3;
  let cmp = store.get(CMP_KEY, { on: false, ids: [] });
  if (!cmp || typeof cmp !== 'object') cmp = { on: false, ids: [] };
  if (!Array.isArray(cmp.ids)) cmp.ids = [cmp.a, cmp.b].filter(Boolean).map(String);
  delete cmp.a; delete cmp.b;
  cmp.ids = cmp.ids.slice(0, CMP_MAX);

  // Frozen columns by key (lib/view/render.js summaryColumns); Player is always frozen.
  // Default: the Seed column (when notes.json gives seeds) and Tier (registry/tiers.csv) stay with Player.
  // Default: everything through Tier (Team | Player | Region | Tier), plus Seed when notes.json gives seeds.
  let frozen = store.get(FREEZE_KEY, ['seed', 'team', 'region', 'tier']);
  frozen = new Set(Array.isArray(frozen) ? frozen : []);
  let vm = null, ctx = null, byId = new Map(), ordered = [], observer = null;

  // ---- Data ------------------------------------------------------------------------------------
  // The context is built by lib/view/render.js contextFromViewModel, the same function the CLI view
  // (views/major-table.js) uses, so the two render the same cells. app: the Tier column shows (and
  // is editable) even before any tier exists.
  function hydrate(model) {
    const players = model.players;
    const c = R.contextFromViewModel(model, { app: true });
    return { ctx: c, byId: new Map(players.map((p) => [String(p.player_id), p])), ordered: M.orderPlayers(players, c.notes) };
  }

  async function load({ keep = false } = {}) {
    mark('fetchStart');
    let res;
    try { res = await fetch(api('data'), { cache: 'no-store' }); } catch (err) { return showMsg(`Could not reach the app server (${err.message}). Is it still running?`); }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      showMsg(body.error || `Error ${res.status}`);
      if (body.status) showStatus(body.status);
      return;
    }
    const model = await res.json();
    mark('dataReceived');
    const scroll = keep ? { top: pane.scrollTop, left: pane.scrollLeft } : null;
    const rendered = keep ? [...details.querySelectorAll('section.player.rendered')].map((s) => s.dataset.pid) : [];
    const samePlayers = vm && model.players.length === vm.players.length && model.players.every((p, i) => p.player_id === vm.players[i].player_id);
    vm = model;
    ({ ctx, byId, ordered } = hydrate(model));
    // A2.3: the Seed column's numbers, and the table's first order is the seed order (which, with
    // nothing arranged, is the tier order the table always had).
    pickSeedEvent();
    computeSeeds();
    ordered = seedOrdered();
    sortedBy = null;
    showMsg('');
    renderHeader();
    renderSummary();
    mark('summaryInDom');
    requestAnimationFrame(() => setTimeout(() => {
      mark('summaryPainted');
      perf.summaryMs = perf.marks.summaryPainted - perf.marks.fetchStart;
    }, 0));
    renderDetails(samePlayers ? rendered : []);
    fillPickers();
    $('seedingToggle').disabled = !seedEvent;
    if (cmp.on) renderCompare();
    if (scroll) { pane.scrollTop = scroll.top; pane.scrollLeft = scroll.left; }
    showStatus(model.status);
    $('update').hidden = true;
  }

  function showMsg(s) { $('msg').textContent = s; }

  function renderHeader() {
    const ev = vm.meta.event || {};
    document.title = `${vm.meta.game.name} — ${ev.tournament_name || T} — seeding`;
    const w = vm.meta.window || {};
    const runAt = new Date(vm.run.run_at);
    const facts = document.createElement('span');
    facts.textContent = `${ev.name || vm.meta.game.name} · ${vm.meta.registrant_count} registrants · results ${String(w.start).slice(0, 10)} to ${String(w.end).slice(0, 10)}`
      + ` · pulled ${runAt.toLocaleString()}`;
    $('sub').replaceChildren(facts);
  }

  // ---- Summary + pins --------------------------------------------------------------------------
  let rowHtml = new Map();
  function renderSummary() {
    ctx.colOrder = frontColumns();
    thead.innerHTML = R.summaryHeadRow(ctx, { app: true });
    rowHtml = new Map(ordered.map((p) => [String(p.player_id), R.summaryRow(p, ctx, { app: true })]));
    pins = pins.filter((id) => byId.has(String(id))).map(String);
    const pinned = new Set(pins);
    pinnedBody.innerHTML = pins.map((id) => rowHtml.get(id)).join('');
    mainBody.innerHTML = ordered.map((p, i) => (pinned.has(String(p.player_id)) ? '' : rowHtml.get(String(p.player_id)).replace('<tr ', `<tr data-i="${i}" `))).join('');
    for (const tr of pinnedBody.rows) tr.dataset.i = String(ordered.findIndex((p) => String(p.player_id) === tr.dataset.pid));
    fillFreeze();
    applyFreeze();
    layoutPins();
    syncSel();
  }

  // ---- ✓ review mark (T1): POST …/player/<id>/review writes last_reviewed_on and
  // last_reviewed_tournament to registry/tiers.csv. The row's green state is rendered from the
  // server's data (lib/view/render.js summaryRow), so every browser shows the same marks. The old
  // per-browser seeded marks (localStorage, increment 2) are not read; their key is removed once.
  try { localStorage.removeItem(`seeding:seeded:${SLUG}`); } catch { /* per-viewer storage only */ }
  const reviewing = new Set();
  // The review each ✓ in this page replaced, so its un-✓ can put it back (B2-1, ruled option (a)):
  // the server restores the pair only over a review made here today. After a reload the page no
  // longer knows it, and an un-✓ clears today's review instead.
  const replaced = new Map();
  async function toggleReviewed(pid) {
    if (!pid || reviewing.has(pid)) return;
    const n = ctx.notes[pid] || {};
    const on = !M.reviewedHere(n, ctx.tournament);
    reviewing.add(pid);
    showNote('');
    for (const td of table.querySelectorAll(`tbody tr[data-pid="${CSS.escape(pid)}"] > td.seeded`)) td.classList.add('saving');
    const shown = { last_reviewed_on: n.last_reviewed_on || '', last_reviewed_tournament: n.last_reviewed_tournament || '' };
    const payload = on ? { reviewed: true } : { reviewed: false, ...(replaced.get(pid) || {}) };
    let res, body;
    try {
      res = await fetch(api(`player/${encodeURIComponent(pid)}/review`), { method: 'POST', headers: { 'X-Seeding-App': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      body = await res.json().catch(() => ({}));
    } catch (err) { body = { error: err.message }; res = { ok: false }; }
    reviewing.delete(pid);
    for (const td of table.querySelectorAll(`tbody tr[data-pid="${CSS.escape(pid)}"] > td.seeded`)) td.classList.remove('saving');
    if (!res.ok) { notSaved(body, table.querySelectorAll(`tbody tr[data-pid="${CSS.escape(pid)}"] > td.seeded`)); return; }
    if (on && body.changed) replaced.set(pid, shown);
    if (!on && body.changed) replaced.delete(pid);
    // An un-✓ only undoes a review made today at this tournament (T1 rules); the status line says
    // so when it kept a review, and when it put an earlier one back. The note stays until the next action.
    const tag = byId.get(pid) ? byId.get(pid).gamer_tag : pid;
    showMsg('');
    showNote(M.reviewNote(tag, on, body, ctx.tournament));
    ctx.notes[pid] = { ...n, tier: body.tier == null ? undefined : body.tier, notes: body.notes,
      last_reviewed_on: body.last_reviewed_on, last_reviewed_tournament: body.last_reviewed_tournament,
      // A1.2: a write that linked the row (both ids written) ends the tag-only color.
      tag_only: body.linked ? undefined : n.tag_only };
    rerenderRow(pid, null);
    const btn = table.querySelector(`tbody tr[data-pid="${CSS.escape(pid)}"] button.seed-btn`);
    if (btn) btn.focus({ preventScroll: true });
  }

  // ---- Seeds (docs/design-tool.md, Amendments A2.3 and A7) ------------------------------------------
  // The Seed column shows one event's SAVED seed order, read-only: the saved arrangement, else tier
  // order (lib/view/model.js seedOrder 'tiers', the table's own tie-break), recomputed after every tier
  // edit. Seeds are arranged in the seeding list (app/public/seeding.js): docked beside this table by
  // the Seeding button, or in a window of its own. That list tells this page when an order was saved,
  // which event it shows (the column follows it) and which player to show.
  let seedEvent = null;           // the event slug the Seed column shows
  let seedState = null;           // { mode, order, at } for that event (M.seedOrder)
  let sortedBy = null;            // null: the table is in its first order (the seed order); else { key, dir }
  const SEED_EVENT_KEY = `seeding:seedEvent:${SLUG}`;
  const enc = encodeURIComponent;
  const seedEvents = () => (vm && vm.seeding && vm.seeding.events) || [];
  const seedInfo = (slug = seedEvent) => seedEvents().find((e) => e.slug === slug) || null;
  const tierOfId = (id) => (ctx && ctx.notes[id] && Number.isFinite(ctx.notes[id].tier) ? ctx.notes[id].tier : null);
  const entrantsOf = (ev) => ev.entrants.filter((id) => byId.has(id)).map((id) => ({ id, tier: tierOfId(id), tag: byId.get(id).gamer_tag }));
  function pickSeedEvent() {
    const evs = seedEvents();
    const want = store.get(SEED_EVENT_KEY, null);
    seedEvent = evs.some((e) => e.slug === want) ? want : (evs[0] ? evs[0].slug : null);
  }
  function computeSeeds() {
    const ev = seedInfo();
    if (!ev || !ctx) { if (ctx) ctx.seeds = null; seedState = null; return; }
    seedState = M.seedOrder(entrantsOf(ev), ev.saved);
    ctx.seeds = new Map(seedState.order.map((id, i) => [id, i + 1]));
    ctx.seedMode = seedState.mode;
    ctx.seedEventName = ev.name;
  }
  // The table in seed order: the event's entrants by seed, then the tab's other players in tier order.
  function seedOrdered() {
    const base = M.orderPlayers([...byId.values()], ctx.notes);
    if (!seedState) return base;
    const inIt = new Set(seedState.order);
    return [...seedState.order.map((id) => byId.get(id)), ...base.filter((p) => !inIt.has(String(p.player_id)))];
  }
  // The Seed cells, every row (and the compare panel), after the numbers change; in seed order the
  // rows move too.
  function refreshSeeds() {
    for (const td of table.querySelectorAll('tbody tr[data-pid] > td.seed')) {
      const p = byId.get(td.parentElement.dataset.pid);
      if (p) td.outerHTML = R.seedCell(p, ctx);
    }
    if (!sortedBy) {
      ordered = seedOrdered();
      const at = new Map(ordered.map((p, i) => [String(p.player_id), i]));
      const rows = [...mainBody.rows].sort((a, b) => at.get(a.dataset.pid) - at.get(b.dataset.pid));
      // A Tier field open in another row (the user clicked on to it while this save was in flight)
      // rides along: moving its row drops focus, which must not read as "clicked away", so it is put back.
      const ed = editing;
      if (ed) ed.moving = true;
      mainBody.append(...rows);
      if (ed) { ed.moving = false; if (editing === ed && document.activeElement !== ed.input) ed.input.focus(); }
      for (const tr of table.querySelectorAll('tbody tr[data-pid]')) tr.dataset.i = String(at.get(tr.dataset.pid));
    }
    applyFreeze();
    layoutPins();
    if (cmp.on) renderCompare();
  }
  function showSeedEvent(slug) {
    if (slug === seedEvent || !seedInfo(slug)) return;
    seedEvent = slug;
    store.set(SEED_EVENT_KEY, seedEvent);
    computeSeeds();
    refreshSeeds();
  }

  // The other windows of this tournament, over a BroadcastChannel (a seeding list, docked or not).
  let chan = null;
  try { if (typeof BroadcastChannel === 'function') chan = new BroadcastChannel(`seeding:${T}`); } catch { chan = null; }
  const tell = (msg) => { if (chan) { try { chan.postMessage(msg); } catch { /* the other windows just miss it */ } } };
  const answered = new Set();   // "show this player" requests another table window already took
  if (chan) {
    chan.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'shown') { answered.add(m.nonce); return; }
      if (m.type === 'show-player') {
        if (String(m.game) === G) { tell({ type: 'shown', nonce: m.nonce }); showRow(String(m.id)); return; }
        // Another game's player: a table on that tab answers first; if none does, this one goes there.
        setTimeout(() => {
          if (answered.has(m.nonce)) return;
          tell({ type: 'shown', nonce: m.nonce });
          location.href = `/t/${enc(T)}?tab=${enc(m.game)}&player=${enc(m.id)}`;
        }, 150);
        return;
      }
      if (String(m.game) !== G) return;
      if (m.type === 'seeding-open') { showSeedEvent(m.event); if (!m.docked) { popOpen = true; syncDockBtn(); } }
      // A list in its own window closed: ask who is left (another one answers with seeding-open).
      else if (m.type === 'seeding-closed' && !m.docked) { popOpen = false; syncDockBtn(); tell({ type: 'seeding-ping', game: G }); }
      else if (m.type === 'seeds-saved') {
        const ev = seedInfo(m.event);
        if (!ev) return;
        ev.saved = m.saved || null;
        ev.rev = m.rev;
        if (m.event === seedEvent) { computeSeeds(); refreshSeeds(); }
      }
    };
  }

  // The seeding list docked on the right: app/public/seeding.html?docked=1 in an iframe. The list has
  // its own Close and Pop out; it asks about unsaved changes itself, then tells this page to let go.
  const dock = $('seedDock'), frame = $('seedFrame'), dockBtn = $('seedingToggle');
  const DOCK_KEY = `seeding:dock:${SLUG}`;
  let dockDirty = false;
  let popOpen = false;   // a seeding list of this game is open in a window of its own
  // The Seeding button is filled while a list is open, docked here or in its own window.
  function syncDockBtn() { dockBtn.classList.toggle('on', !dock.hidden || popOpen); }
  function setDock(on) {
    if (on && !seedEvent) return;
    dock.hidden = !on;
    document.body.classList.toggle('has-dock', on);
    dockBtn.setAttribute('aria-pressed', String(on));
    syncDockBtn();
    frame.src = on ? `/t/${enc(T)}/seed?game=${enc(G)}&event=${enc(seedEvent)}&docked=1` : 'about:blank';
    if (!on) dockDirty = false;
    store.set(DOCK_KEY, on);
    window.dispatchEvent(new Event('resize'));   // re-measure frozen columns, pinned rows and the compare panel
  }
  dockBtn.addEventListener('click', () => {
    if (dock.hidden) { setDock(true); return; }
    try { frame.contentWindow.postMessage({ type: 'seeding-dock', action: 'request-close' }, location.origin); } catch { setDock(false); }
  });
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !frame.contentWindow || e.source !== frame.contentWindow) return;
    const m = e.data || {};
    if (m.type !== 'seeding-dock') return;
    if (m.action === 'close') setDock(false);
    else if (m.action === 'dirty') dockDirty = !!m.dirty;
  });
  // Leaving this page (another tab, a reload) would drop the docked list's unsaved changes: the browser asks.
  window.addEventListener('beforeunload', (e) => {
    if (!dockDirty || dock.hidden) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // ---- Freeze columns --------------------------------------------------------------------------
  // A frozen column is sticky at the left edge plus the widths of the frozen columns before it, so
  // it stays put while the others scroll under it. The same offsets go on the pinned block (same
  // table) and on the compare panel's summary rows (same columns, same widths).
  // Amendment A6 (Noah, 2026-11-30): the Freeze menu covers the player's own columns only (Seeded,
  // Seed, Team, Player, Region, Tier), never an event or series. ❄ on any column moves it into the
  // frozen block (after the frozen columns before it, in the order they were frozen) and freezes it
  // there; ❄ again unfreezes it and it goes back to its own place. The exports keep the home order.
  const BASE = ['seeded', 'seed', 'team', 'player', 'region', 'tier'];
  const colKeys = () => [...thead.rows[0].cells].map((th) => th.dataset.col);
  const homeKeys = () => R.summaryColumns(ctx).map((c) => c.key);
  const isFrozen = (k) => k === 'player' || k === 'seeded' || frozen.has(k);
  // The frozen block, left to right: the player's own frozen columns in their home order, then any
  // other frozen column in the order it was frozen (frozen is a Set: insertion order).
  function frontColumns() {
    const home = homeKeys();
    return [...home.filter((k) => BASE.includes(k) && isFrozen(k)), ...[...frozen].filter((k) => !BASE.includes(k) && home.includes(k))];
  }
  function freezeOffsets() {
    const ths = [...thead.rows[0].cells];
    let x = 0;
    return ths.map((th) => {
      if (!isFrozen(th.dataset.col)) return null;
      const at = x;
      x += th.getBoundingClientRect().width;
      return at;
    });
  }
  function applyFreezeTo(t, lefts) {
    const last = lefts.reduce((m, v, i) => (v != null ? i : m), -1);
    for (const tr of t.rows) {
      for (let i = 0; i < tr.cells.length; i++) {
        const c = tr.cells[i];
        if (lefts[i] != null) {
          c.classList.add('frozen');
          c.style.left = `${lefts[i]}px`;
          c.classList.toggle('frozen-edge', i === last);
        } else if (c.classList.contains('frozen')) {
          c.classList.remove('frozen', 'frozen-edge');
          c.style.left = '';
        }
      }
    }
  }
  function applyFreeze() {
    if (!thead.rows[0]) return;
    const lefts = freezeOffsets();
    applyFreezeTo(table, lefts);
    const cmpTable = cmp.on && cmpBody.querySelector('.cmp-sum-wrap table');
    if (cmpTable) applyFreezeTo(cmpTable, lefts);
    for (const b of thead.querySelectorAll('button.freeze')) {
      const on = frozen.has(b.closest('th').dataset.col);
      b.setAttribute('aria-pressed', String(on));
      b.title = on ? 'Unfreeze this column (it goes back to its place)' : 'Freeze this column: it moves next to the frozen columns and stays put when scrolling sideways';
    }
    // The menu reads the player's own columns only: "first N" when they are frozen as a run from the left.
    const base = homeKeys().filter((k) => BASE.includes(k));
    const lead = base.findIndex((k) => !isFrozen(k));
    const n = lead < 0 ? base.length : lead;
    const exact = base.every((k, i) => (i < n) === isFrozen(k) || k === 'player');
    $('freezeN').value = exact ? String(n) : 'custom';
  }
  // "Freeze: first N columns" of the player's own columns, through Player at the least.
  function fillFreeze() {
    const cols = R.summaryColumns(ctx).filter((c) => BASE.includes(c.key));
    const keys = cols.map((c) => c.key), names = cols.map((c) => c.text);
    const p = keys.indexOf('player');
    const opts = [];
    for (let n = p + 1; n <= keys.length; n++) {
      opts.push(`<option value="${n}">${n === p + 1 ? (p === 0 ? 'Player only' : names.slice(0, n).join(' + ')) : `Through ${R.esc(names[n - 1])}`}</option>`);
    }
    opts.push('<option value="custom" disabled>Custom (❄ in headers)</option>');
    $('freezeN').innerHTML = opts.join('');
  }
  // A change of the frozen block's columns re-lays the table out (header, rows, pins, compare) and
  // keeps the current sort.
  function relayout() {
    const sorted = sortedBy;
    renderSummary();
    if (sorted) {
      const th = thead.querySelector(`th[data-col="${CSS.escape(sorted.key)}"]`);
      if (th) { th.dataset.dir = String(-sorted.dir); sortSummary(th); }
    }
    if (cmp.on) renderCompare();
  }
  function setFrozen(next) {
    const before = frontColumns().join('|');
    frozen = next;
    store.set(FREEZE_KEY, [...frozen]);
    if (frontColumns().join('|') !== before) relayout(); else applyFreeze();
  }
  $('freezeN').addEventListener('change', (ev) => {
    const n = Number(ev.target.value);
    if (!Number.isFinite(n)) return;
    // The menu sets the player's own columns; columns frozen with ❄ stay frozen.
    const base = homeKeys().filter((k) => BASE.includes(k));
    setFrozen(new Set([...base.slice(0, n).filter((k) => k !== 'player'), ...[...frozen].filter((k) => !BASE.includes(k))]));
  });
  function toggleFreeze(th) {
    const k = th.dataset.col;
    if (!k || k === 'player') return;
    const next = new Set(frozen);
    if (next.has(k)) next.delete(k); else next.add(k);
    setFrozen(next);
    // Keep the keyboard on the column's ❄ after the re-layout.
    const b = thead.querySelector(`th[data-col="${CSS.escape(k)}"] button.freeze`);
    if (b && document.activeElement !== b) b.focus({ preventScroll: true });
  }

  // Each pinned row's cells stick at the header's height plus the rows pinned above it.
  function layoutPins() {
    // Measured from the cells (a row's own box can differ by a pixel), floored so consecutive
    // pinned rows overlap by a sub-pixel rather than leave a gap the scrolled rows show through.
    let top = thead.rows[0] ? thead.rows[0].cells[0].getBoundingClientRect().height : 0;
    const rows = [...pinnedBody.rows];
    rows.forEach((tr, k) => {
      const at = Math.floor(top);
      for (const td of tr.cells) td.style.top = `${at}px`;
      top = at + tr.cells[0].getBoundingClientRect().height;
      tr.classList.toggle('last-pin', k === rows.length - 1);
      const b = tr.querySelector('button.pin');
      if (b) { b.title = 'Unpin this row'; b.setAttribute('aria-pressed', 'true'); }
    });
    for (const tr of mainBody.rows) {
      if (tr.classList.contains('last-pin')) tr.classList.remove('last-pin');
      for (const td of tr.cells) if (td.style.top) td.style.top = '';
      const b = tr.querySelector('button.pin');
      if (b && b.getAttribute('aria-pressed') === 'true') { b.title = 'Pin this row under the header'; b.setAttribute('aria-pressed', 'false'); }
    }
  }

  function togglePin(tr) {
    const id = tr.dataset.pid;
    if (tr.parentElement === pinnedBody) {
      pins = pins.filter((x) => x !== id);
      const i = Number(tr.dataset.i);
      const next = [...mainBody.rows].find((r) => Number(r.dataset.i) > i) || null;
      mainBody.insertBefore(tr, next);
    } else {
      pins.push(id);
      pinnedBody.appendChild(tr);
    }
    store.set(PIN_KEY, pins);
    layoutPins();
  }

  // ---- Per-player detail, rendered on demand ---------------------------------------------------
  function estimate(p) {
    const n = Object.keys(ctx.groupsBy[p.player_id] || {}).length;
    return 90 + 36 * n;
  }
  function renderSection(sec) {
    if (sec.classList.contains('rendered')) return;
    const t0 = performance.now();
    const p = byId.get(sec.dataset.pid);
    const body = sec.querySelector('.body');
    body.innerHTML = R.playerBody(p, ctx, { lazy: true });
    body.style.minHeight = '';
    sec.classList.add('rendered');
    if (observer) observer.unobserve(sec);
    (perf.sectionMs ||= []).push(Math.round(performance.now() - t0));
  }
  // Sections near the viewport queue up and render a few per frame (about 12 ms of work), so a
  // fast scroll past many players never builds them all in one long task.
  const queue = new Set();
  let queued = false;
  function enqueue(sec) {
    queue.add(sec);
    if (queued) return;
    queued = true;
    requestAnimationFrame(function drain() {
      const t0 = performance.now();
      for (const s of queue) {
        queue.delete(s);
        if (s.isConnected) renderSection(s);
        if (performance.now() - t0 > 12) break;
      }
      if (queue.size) requestAnimationFrame(drain); else queued = false;
    });
  }
  function renderDetails(eager) {
    if (observer) observer.disconnect();
    queue.clear();
    details.innerHTML = ordered.map((p) => `<section class="player" data-pid="${R.esc(p.player_id)}">${R.playerTitle(p)}`
      + `<div class="body" style="min-height:${estimate(p)}px"></div></section>`).join('');
    const want = new Set(eager);
    observer = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) enqueue(en.target); else queue.delete(en.target);
      }
    }, { root: pane, rootMargin: '800px 0px' }) : null;
    for (const sec of details.children) {
      if (want.has(sec.dataset.pid) || !observer) renderSection(sec);
      else observer.observe(sec);
    }
  }
  // The collapsed "every result" / "other games" tables render when first opened.
  document.addEventListener('toggle', (ev) => {
    const d = ev.target;
    if (!(d instanceof HTMLDetailsElement) || !d.open) return;
    const slot = d.querySelector(':scope > [data-lazy]');
    if (!slot || slot.childElementCount) return;
    slot.innerHTML = R.renderLazy(slot.dataset.lazy, byId.get(slot.dataset.pid), ctx);
  }, true);

  function goToPlayer(id) {
    const sec = details.querySelector(`section.player[data-pid="${CSS.escape(id)}"]`);
    if (!sec) return;
    // Render it and the sections just above it first, so the jump lands where it should.
    const all = [...details.children];
    const i = all.indexOf(sec);
    for (const s of all.slice(Math.max(0, i - 3), i + 2)) renderSection(s);
    const still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    sec.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' });
  }

  // ---- Sorting (any table.sortable, including ones rendered later) ------------------------------
  // One sorted header per table (Amendment A4, UX-02): it carries the arrow (data-dir) and aria-sort;
  // every other header in the row carries neither. th null: no header is sorted (the seed order).
  function markSorted(row, th, dir) {
    for (const h of (row && row.cells) || []) { delete h.dataset.dir; h.removeAttribute('aria-sort'); }
    if (!th) return;
    th.dataset.dir = String(dir);
    th.setAttribute('aria-sort', dir > 0 ? 'ascending' : 'descending');
  }
  document.addEventListener('click', (ev) => {
    const seedBtn = ev.target.closest('button.seed-btn');
    if (seedBtn) { toggleReviewed(seedBtn.closest('tr').dataset.pid); return; }
    const pinBtn = ev.target.closest('button.pin');
    if (pinBtn) { togglePin(pinBtn.closest('tr')); return; }
    const fzBtn = ev.target.closest('button.freeze');
    if (fzBtn) { toggleFreeze(fzBtn.closest('th')); return; }
    const link = ev.target.closest('a[href^="#p"]');
    if (link) { ev.preventDefault(); goToPlayer(link.getAttribute('href').slice(2)); return; }
    const sth = ev.target.closest('#summary thead th');
    if (sth) { sortSummary(sth); return; }
    const th = ev.target.closest('table.sortable th');
    if (!th) return;
    const t = th.closest('table'), tb = t.tBodies[0], i = th.cellIndex;
    const dir = th.dataset.dir === '1' ? -1 : 1;
    markSorted(th.parentElement, th, dir);
    const rows = [...tb.rows];
    rows.sort((a, b) => {
      const x = a.cells[i], y = b.cells[i];
      const xv = x.dataset.v != null ? x.dataset.v : x.innerText, yv = y.dataset.v != null ? y.dataset.v : y.innerText;
      const nx = parseFloat(xv), ny = parseFloat(yv);
      const c = (!isNaN(nx) && !isNaN(ny) && !/-\d\d-/.test(xv)) ? nx - ny : String(xv).localeCompare(String(yv));
      return c * dir;
    });
    tb.append(...rows);
  });

  // ---- Compare ---------------------------------------------------------------------------------
  let labelToId = new Map(), idToLabel = new Map();
  function fillPickers() {
    const count = {};
    for (const p of ordered) count[p.gamer_tag.toLowerCase()] = (count[p.gamer_tag.toLowerCase()] || 0) + 1;
    labelToId = new Map(); idToLabel = new Map();
    for (const p of ordered) {
      const label = count[p.gamer_tag.toLowerCase()] > 1 ? `${p.gamer_tag} (#${p.player_id})` : p.gamer_tag;
      labelToId.set(label.toLowerCase(), String(p.player_id));
      idToLabel.set(String(p.player_id), label);
    }
    $('playerList').innerHTML = [...idToLabel.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
      .map((l) => `<option value="${R.esc(l)}"></option>`).join('');
    renderChips();
  }
  // The compare bar: one chip per selected player (✕ deselects), and Clear.
  function renderChips() {
    const letters = ['A', 'B', 'C'];
    $('cmpChips').innerHTML = cmp.ids.length
      ? cmp.ids.map((id, i) => `<span class="chip"><span class="chip-k">${letters[i]}</span>${R.esc(idToLabel.get(id) || id)}`
        + `<button type="button" class="chip-x" data-rm="${R.esc(id)}" title="Deselect" aria-label="Deselect ${R.esc(idToLabel.get(id) || id)}">✕</button></span>`).join('')
      : '<span class="dim">Tick up to 3 players in the table.</span>';
    $('cmpClear').disabled = !cmp.ids.length;
  }
  function setSelection(ids) {
    cmp.ids = ids.slice(0, CMP_MAX);
    store.set(CMP_KEY, cmp);
    syncSel();
    if (cmp.ids.length >= 2 && !cmp.on) setCompare(true); else renderCompare();
  }
  $('cmpChips').addEventListener('click', (ev) => {
    const x = ev.target.closest('button[data-rm]');
    if (x) setSelection(cmp.ids.filter((id) => id !== x.dataset.rm));
  });
  $('cmpClear').addEventListener('click', () => setSelection([]));
  // An exact tag picks at once. On Enter / leaving the box, a partial tag picks the one player it
  // matches (start of tag first, then anywhere in it); with several matches, the list stays open.
  function resolve(value, final) {
    const v = String(value).trim().toLowerCase();
    if (!v) return { id: null };
    if (labelToId.has(v)) return { id: labelToId.get(v) };
    if (!final) return null;
    const labels = [...labelToId.keys()];
    const starts = labels.filter((l) => l.startsWith(v));
    const hits = starts.length ? starts : labels.filter((l) => l.includes(v));
    return hits.length === 1 ? { id: labelToId.get(hits[0]) } : null;
  }

  function setCompare(on) {
    const t0 = performance.now();
    cmp.on = on;
    store.set(CMP_KEY, cmp);
    compare.hidden = !on;
    $('compareToggle').setAttribute('aria-pressed', String(on));
    if (on) {
      renderCompare();
      requestAnimationFrame(() => setTimeout(() => { perf.compareOpenMs = Math.round(performance.now() - t0); }, 0));
    }
    layoutPins();
  }
  $('compareToggle').addEventListener('click', () => setCompare(!cmp.on));
  $('compareClose').addEventListener('click', () => setCompare(false));

  function renderCompare() {
    if (!vm || !cmp.on) return;
    const t0 = performance.now();
    const ps = cmp.ids.map((id) => byId.get(id)).filter(Boolean);
    if (ps.length < 2) {
      cmpBody.innerHTML = `<p class="hint">Tick the box next to 2 or 3 players in the table above to compare them. ${ps.length ? 'One more to go.' : ''}</p>`;
      return;
    }
    const two = ps.length === 2;
    cmpBody.innerHTML = `<h3>Summary</h3><div class="cmp-sum-wrap"><table class="summary"><colgroup></colgroup><thead>${R.summaryHeadRow(ctx)}</thead>`
      + `<tbody>${ps.map((p) => R.summaryRow(p, ctx)).join('')}</tbody></table></div>`
      + `<h3>${two ? 'Events both entered' : 'Events 2 or more of them entered'}</h3><p class="dim">Placement and W-L of each at the same event. This is not head-to-head sets.</p>${R.sharedEventsTable(ps, ctx)}`
      + `<h3>Series</h3><p class="dim">${R.esc(vm.meta.game.name)} only. A series ${two ? 'both have' : '2 or more of them have'} played is shaded; series more of them played come first.</p>${R.compareSeriesTableN(ps, ctx)}`;
    const keys = R.columnsInOrder(ctx).map((c) => c.key);
    const cmpHead = cmpBody.querySelector('.cmp-sum-wrap thead tr');
    if (cmpHead) [...cmpHead.cells].forEach((th, i) => { th.dataset.col = keys[i]; });
    alignCompare();
    applyFreeze();
    stickCompareHeads();
    perf.compareRenderMs = Math.round(performance.now() - t0);
  }

  // The compare panel's summary rows use the main table's column widths, and follow its sideways scroll.
  function alignCompare() {
    const wrap = cmpBody.querySelector('.cmp-sum-wrap');
    if (!wrap) return;
    const widths = [...thead.rows[0].cells].filter((th) => getComputedStyle(th).display !== 'none').map((th) => th.getBoundingClientRect().width);
    const t = wrap.querySelector('table');
    t.querySelector('colgroup').innerHTML = widths.map((w) => `<col style="width:${w}px">`).join('');
    t.style.width = `${widths.reduce((a, b) => a + b, 0)}px`;
    wrap.scrollLeft = pane.scrollLeft;
  }
  // The panel's table heads stick under its picker bar (whose height changes when it wraps), and
  // the series table's second head row under its first.
  function stickCompareHeads() {
    const bar = compare.querySelector('.cmp-bar');
    if (!bar || compare.hidden) return;
    const top = Math.floor(bar.getBoundingClientRect().height);
    compare.style.setProperty('--cmp-top', `${top}px`);
    const cs = cmpBody.querySelector('table.cmp-series');
    const side = cs && cs.tHead && cs.tHead.rows[0] && cs.tHead.rows[0].cells[1];
    if (side) compare.style.setProperty('--cmp-top2', `${top + Math.floor(side.getBoundingClientRect().height)}px`);
  }
  let syncing = false;
  pane.addEventListener('scroll', () => {
    const wrap = cmp.on && cmpBody.querySelector('.cmp-sum-wrap');
    if (!wrap || syncing) return;
    syncing = true; wrap.scrollLeft = pane.scrollLeft; requestAnimationFrame(() => { syncing = false; });
  }, { passive: true });
  cmpBody.addEventListener('scroll', (ev) => {
    if (!ev.target.classList || !ev.target.classList.contains('cmp-sum-wrap') || syncing) return;
    syncing = true; pane.scrollLeft = ev.target.scrollLeft; requestAnimationFrame(() => { syncing = false; });
  }, { passive: true, capture: true });

  window.addEventListener('resize', () => { layoutPins(); if (cmp.on) { alignCompare(); stickCompareHeads(); } applyFreeze(); });

  // ---- Refresh + status --------------------------------------------------------------------------
  let polling = null;
  function statusText(st) {
    if (!st) return '';
    if (st.running && st.resolving) return `Looking up players on start.gg… ${st.message || ''}`;
    if (st.running && st.pulling) return `Pulling… ${st.message || ''}`;
    if (st.running && st.kind === 'archive') return `Archiving standings… ${st.message || ''}`;
    if (st.running && st.wl) return `W-L ${st.wl.done.toLocaleString()} / ${st.wl.total.toLocaleString()} (summary ${st.wl.summaryDone.toLocaleString()} / ${st.wl.summaryTotal.toLocaleString()})`;
    if (st.busy) return `Another tournament is refreshing (${st.busy}).`;
    if (st.phase === 'error') return `Refresh failed: ${st.error}`;
    if (st.phase === 'done') return `Refreshed. ${st.message || ''}`;
    return '';
  }
  // The status line also carries a short note from the last click (the ✓'s explanation). A note
  // stays until the next action replaces it (another ✓, an edit, a refresh); a refresh's own
  // progress text takes the line over while it runs.
  let note = '', noteErr = false, lastSt = null;
  function showNote(s, { err = false } = {}) {
    note = s || '';
    noteErr = !!note && err;
    const el = $('status');
    el.textContent = note || statusText(lastSt);
    el.classList.toggle('err', noteErr || (!note && !!(lastSt && lastSt.phase === 'error')));
  }
  // B4-2 (build A pass 4): a failed ✓ or edit says "Not saved" in the status line, which stays in view
  // when the table is scrolled (#msg sits above the table), and the cells that did not save flash red.
  function notSaved(body, cells) {
    showNote(`Not saved: ${(body && body.error) || 'error'}`, { err: true });
    for (const c of cells) { c.classList.add('save-failed'); setTimeout(() => c.classList.remove('save-failed'), 2500); }
  }
  function showStatus(st) {
    lastSt = st;
    const el = $('status');
    const t = statusText(st);
    if (t) note = '';
    el.textContent = t || note;
    el.classList.toggle('err', t ? !!(st && st.phase === 'error') : noteErr);
    $('refresh').disabled = !!(st && (st.running || st.busy));
    // The shared loading indicator (busy.js) follows the job: label, and W-L progress when known.
    if (window.Busy) Busy.job(st && (st.running || st.busy) ? (t || 'Working…') : null, st && st.running && st.wl && st.wl.total ? st.wl : null);
    if (window.showStopJob) window.showStopJob(st);   // the header's Stop button (tournament.js) follows this poll too
    if (st && (st.running || st.busy)) startPolling();
  }
  function startPolling() {
    if (polling) return;
    let lastDone = -1;
    polling = setInterval(async () => {
      let st;
      try { st = await (await fetch(tapi('status'), { cache: 'no-store' })).json(); } catch { return; }
      showStatus(st);
      const finished = !st.running && !st.busy;
      if (finished) { clearInterval(polling); polling = null; }
      // A new pull (swapped in as current) shows at once; the finished W-L shows when the job ends.
      const newRun = vm && st.run && st.run !== vm.run.folder;
      if (newRun || (finished && st.phase === 'done')) { load({ keep: true }); return; }
      if (st.running && st.wl && st.wl.done !== lastDone && st.wl.done > 0) {
        lastDone = st.wl.done;
        const b = $('update');
        b.hidden = false;
        b.textContent = `Show W-L so far (${st.wl.done.toLocaleString()} new)`;
      }
    }, 2000);
  }
  $('refresh').addEventListener('click', async () => {
    $('refresh').disabled = true;
    let res;
    try { res = await fetch(tapi('refresh'), { method: 'POST', headers: { 'X-Seeding-App': '1' } }); } catch (err) { showMsg(err.message); $('refresh').disabled = false; return; }
    const st = await res.json().catch(() => null);
    if (res.status === 409) $('status').textContent = `A refresh is already running${st && st.busy ? ` (${st.busy})` : ''}.`;
    if (st) showStatus(st);
    startPolling();
  });
  $('update').addEventListener('click', () => load({ keep: true }));

  // ---- Export to CSV (Noah, 2026-10-30): one export. The summary table in seed order with a Seed
  // column first (numbered by tier with the push's sequence; this table's current order within a
  // tier). A save dialog first (the File System Access API, which the app's webview and Chromium
  // browsers have; a plain download elsewhere), then a small progress card that goes away by itself.
  function tableOrder() {
    return [...table.querySelectorAll('tbody tr[data-pid]')].sort((a, b) => Number(a.dataset.i) - Number(b.dataset.i)).map((tr) => tr.dataset.pid);
  }
  const exportUi = {
    show(title, detail) { $('exportTitle').textContent = title; $('exportDetail').textContent = detail || ''; $('exportBar').style.width = '0%'; $('exportModal').classList.remove('done', 'err'); $('exportModal').hidden = false; },
    progress(frac) { $('exportBar').style.width = `${Math.round(100 * Math.max(0, Math.min(1, frac)))}%`; },
    finish(title, detail, err) {
      $('exportTitle').textContent = title; $('exportDetail').textContent = detail || ''; $('exportBar').style.width = '100%';
      $('exportModal').classList.toggle('done', !err); $('exportModal').classList.toggle('err', !!err);
      clearTimeout(exportUi.t); exportUi.t = setTimeout(() => { $('exportModal').hidden = true; }, err ? 6000 : 3000);
    },
  };
  function suggestedName() {
    const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    return `${slug(T)}-${slug(vm && vm.tab && vm.tab.game && vm.tab.game.name)}-seeding.csv`;
  }
  async function fetchCsvWithProgress(url, onProgress, order) {
    // The table order goes in the body: every registrant's id does not fit in a URL (431 past ~2000).
    // A2.3: so does the event the Seed column shows, so the export's Seed numbers are the column's (the
    // event's saved order; multi-event tabs included).
    const body = seedEvent ? { order, event: seedEvent } : { order };
    const res = await fetch(url, { method: 'POST', cache: 'no-store', headers: { 'X-Seeding-App': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    const total = Number(res.headers.get('Content-Length')) || 0;
    const fromHeader = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
    const chunks = []; let got = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onProgress(total ? got / total : 0.5);
    }
    return { blob: new Blob(chunks, { type: 'text/csv;charset=utf-8' }), filename: fromHeader ? fromHeader[1] : suggestedName(), bytes: got };
  }
  $('exportCsv').addEventListener('click', async () => {
    const url = api('export.csv');
    const order = tableOrder();
    let handle = null;
    if (window.showSaveFilePicker) {
      try {
        handle = await window.showSaveFilePicker({ suggestedName: suggestedName(), types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }] });
      } catch (err) { if (err && err.name === 'AbortError') return; handle = null; }   // cancelled: nothing happens; unavailable: plain download
    }
    exportUi.show('Exporting…', 'Building the table');
    $('exportCsv').disabled = true;
    try {
      const { blob, filename, bytes } = await fetchCsvWithProgress(url, exportUi.progress, order);
      if (handle) {
        exportUi.progress(0.95); $('exportDetail').textContent = 'Saving';
        const w = await handle.createWritable(); await w.write(blob); await w.close();
        exportUi.finish('Exported', `${handle.name || filename} · ${(bytes / 1024).toFixed(0)} KB`);
      } else {
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        exportUi.finish('Exported', `${filename} · ${(bytes / 1024).toFixed(0)} KB (to your downloads)`);
      }
    } catch (err) {
      exportUi.finish('Export failed', err.message, true);
    } finally { $('exportCsv').disabled = false; }
  });

  // ---- Sorting the summary: click a header (again to reverse). Pinned rows stay put. ------------
  // Cells carry data-v (lib/view/render.js): tier number, tag/region text, or best placement /
  // field size for majors/series (lower = better). Tier sorts high-first on the first click.
  function sortSummary(th) {
    const key = th.dataset.col;
    if (!key || key === 'notes') return;
    const i = th.cellIndex;
    const first = key === 'tier' ? -1 : 1;
    const dir = th.dataset.dir ? -Number(th.dataset.dir) : first;
    markSorted(thead.rows[0], th, dir);
    // A2.3: Seed ascending is the seed order itself (the table's first order).
    if (key === 'seed' && dir === 1) { sortedBy = null; refreshSeeds(); return; }
    sortedBy = { key, dir };
    const val = (tr) => { const c = tr.cells[i]; return c && c.dataset.v != null ? c.dataset.v : (c ? c.innerText : ''); };
    const rows = [...mainBody.rows];
    rows.sort((a, b) => {
      const x = val(a), y = val(b), nx = parseFloat(x), ny = parseFloat(y);
      const c = (!isNaN(nx) && !isNaN(ny)) ? nx - ny : String(x).localeCompare(String(y));
      return c * dir || Number(a.dataset.i) - Number(b.dataset.i);
    });
    mainBody.append(...rows);
    rows.forEach((tr, k) => { tr.dataset.i = String(k); });
  }

  // ---- Editing Tier and Notes: in place, as a sheet cell does ---------------------------------------
  // Click the cell (or focus it and type, or press Enter / F2) and the cell's own text becomes the
  // field: no box, no label. Enter saves and moves down a row, Tab and clicking away save, Esc cancels.
  // In Notes, Shift+Enter (or Alt+Enter) is a new line and the field grows with the text.
  // Saves go to registry/tiers.csv via POST .../player/<id>; only that row re-renders.
  let editing = null;
  const editCellOf = (pid, kind) => table.querySelector(`tbody tr[data-pid="${CSS.escape(String(pid))}"] td[data-edit="${kind}"]`);
  function openEditor(td, typed) {
    if (editing || !td || !td.dataset.edit) return;
    const tr = td.closest('tr'), pid = tr.dataset.pid, n = ctx.notes[pid] || {};
    const kind = td.dataset.edit;
    const p = byId.get(String(pid));
    const was = td.innerHTML;
    let input;
    if (kind === 'tier') {
      // A plain field: no spinner, no bounds. The range is the server's rule (lib/view/model.js
      // MIN_TIER / MAX_TIER: one source, A4-6); a refused value is said in the status line.
      td.innerHTML = '<input class="ed-tier" type="text" inputmode="numeric" size="2" maxlength="3" autocomplete="off">';
      input = td.querySelector('.ed-tier');
      // A typed digit replaces the value, as in a sheet.
      input.value = typed != null ? typed : (Number.isFinite(n.tier) ? String(n.tier) : '');
    } else {
      td.innerHTML = '<textarea class="ed-notes" rows="1"></textarea>';
      input = td.querySelector('.ed-notes');
      // A typed character is added to the note, never put in its place: a stray key must not wipe one.
      input.value = (n.notes || '') + (typed || '');
    }
    input.setAttribute('aria-label', `${kind === 'tier' ? 'Tier' : 'Notes'} for ${p ? p.gamer_tag : 'this player'}`);
    td.classList.add('editing');
    const ed = editing = { td, tr, pid, kind, input, was, moving: false };
    // Notes: the field is as tall as its text.
    const grow = () => { if (kind === 'notes' && input.style) { input.style.height = 'auto'; input.style.height = `${input.scrollHeight}px`; } };
    grow();
    input.focus();
    if (kind === 'tier' && typed == null) { if (input.select) input.select(); }
    else if (input.setSelectionRange) input.setSelectionRange(input.value.length, input.value.length);
    input.addEventListener('input', grow);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); closeEditor(false); return; }
      if (ev.key !== 'Enter') return;
      if (kind === 'notes' && ev.shiftKey) return;   // a new line
      ev.preventDefault();
      if (kind === 'notes' && ev.altKey) { input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end'); grow(); return; }
      closeEditor(true, { down: true });
    });
    // Focus leaving the field saves. A row being moved by a re-sort (refreshSeeds) is not that.
    input.addEventListener('focusout', () => {
      if (ed.moving || document.activeElement === input) return;
      if (editing === ed) closeEditor(true, { away: true });
    });
  }
  // away: focus already went somewhere else (a click, Tab), so it is left there. down: Enter, which
  // lands on the same column of the row that was under this one (a tier edit can move this row).
  async function closeEditor(save, { away = false, down = false } = {}) {
    if (!editing) return;
    const { td, pid, kind, input, was } = editing;
    editing = null;
    const fields = kind === 'tier' ? { tier: String(input.value).trim() } : { notes: input.value };
    let belowPid = null;
    if (down) {
      const cells = [...table.querySelectorAll(`tbody td[data-edit="${kind}"]`)];
      const below = cells[cells.indexOf(td) + 1];
      belowPid = below ? below.closest('tr').dataset.pid : null;
    }
    td.innerHTML = was;
    td.classList.remove('editing');
    const land = (cell) => { if (!away && cell) { cell.focus({ preventScroll: true }); cell.scrollIntoView({ block: 'nearest' }); } };
    if (!save) { land(td); return; }
    showNote('');
    const n = ctx.notes[pid] || {};
    const same = kind === 'tier'
      ? String(Number.isFinite(n.tier) ? n.tier : '') === fields.tier
      : (n.notes || '') === fields.notes;
    if (same) { land((belowPid && editCellOf(belowPid, kind)) || td); return; }
    td.classList.add('saving');
    let res, body;
    try {
      res = await fetch(api(`player/${encodeURIComponent(pid)}`), { method: 'POST', headers: { 'X-Seeding-App': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(fields) });
      body = await res.json().catch(() => ({}));
    } catch (err) { body = { error: err.message }; res = { ok: false }; }
    td.classList.remove('saving');
    if (!res.ok) { notSaved(body, [td]); land(td); return; }   // not saved: stay on the cell, to try again
    showMsg('');
    ctx.notes[pid] = { ...n, tier: body.tier == null ? undefined : body.tier, notes: body.notes,
      last_reviewed_on: body.last_reviewed_on, last_reviewed_tournament: body.last_reviewed_tournament,
      // A1.2: a write that linked the row (both ids written) ends the tag-only color.
      tag_only: body.linked ? undefined : n.tag_only };
    ctx.hasTiers = true;
    // A2.3: in tier order a tier edit moves the player's seed (a saved arrangement keeps its place).
    computeSeeds();
    rerenderRow(pid, kind);
    if (kind === 'tier') {
      refreshSeeds();
      tell({ type: 'tiers-changed', game: G });   // an open seeding list reads the tiers again
    }
    land((belowPid && editCellOf(belowPid, kind)) || editCellOf(pid, kind));
  }
  // flashKind: the cell ('tier' / 'notes') that shows the "saved" flash; focus is the caller's to place.
  function rerenderRow(pid, flashKind) {
    const p = byId.get(String(pid));
    const html = R.summaryRow(p, ctx, { app: true });
    rowHtml.set(String(pid), html);
    for (const tr of table.querySelectorAll(`tbody tr[data-pid="${CSS.escape(String(pid))}"]`)) {
      const tmp = document.createElement('tbody');
      tmp.innerHTML = html;
      const fresh = tmp.firstElementChild;
      fresh.dataset.i = tr.dataset.i;
      tr.replaceWith(fresh);
      const cell = fresh.querySelector(`td[data-edit="${flashKind}"]`);
      if (cell) { cell.classList.add('saved'); setTimeout(() => cell.classList.remove('saved'), 1200); }
    }
    applyFreeze();
    layoutPins();
    syncSel();
    if (cmp.on && cmp.ids.includes(String(pid))) renderCompare();
  }
  table.addEventListener('click', (ev) => {
    const td = ev.target.closest('td[data-edit]');
    if (td) openEditor(td);
  });
  table.addEventListener('keydown', (ev) => {
    const td = ev.target.closest && ev.target.closest('td[data-edit]');
    if (!td || ev.target !== td) return;
    if (ev.key === 'Enter' || ev.key === 'F2') { ev.preventDefault(); openEditor(td); return; }
    // Typing on a focused cell starts the edit, as a sheet does: a digit in Tier, any character in Notes.
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.key.length !== 1) return;
    if (td.dataset.edit === 'tier' ? /[0-9]/.test(ev.key) : true) { ev.preventDefault(); openEditor(td, ev.key); }
  });

  // ---- Compare by selecting rows: tick two rows' boxes. A third tick replaces the older pick. ----
  function syncSel() {
    for (const tr of table.querySelectorAll('tbody tr[data-pid]')) {
      const at = cmp.ids.indexOf(tr.dataset.pid), on = at >= 0;
      const full = !on && cmp.ids.length >= CMP_MAX;
      tr.classList.toggle('selected', on);
      const box = tr.querySelector('input.sel');
      if (box) {
        box.checked = on;
        box.disabled = full;
        box.title = on ? `Selected as ${'ABC'[at]} (untick to deselect)`
          : full ? `${CMP_MAX} players selected — deselect one to pick another` : `Select to compare (up to ${CMP_MAX})`;
      }
    }
    fillPickers();
  }
  table.addEventListener('change', (ev) => {
    const box = ev.target.closest('input.sel');
    if (!box) return;
    const pid = box.closest('tr').dataset.pid;
    if (box.checked) {
      if (cmp.ids.length >= CMP_MAX) { box.checked = false; return; } // the cap: no automatic overwrite
      setSelection([...cmp.ids, pid]);
    } else setSelection(cmp.ids.filter((id) => id !== pid));
  });

  // ---- Jump to a player: type a tag, Enter (or pick from the list) scrolls to the row. ----------
  // Scroll to a player's row and flash it (Jump to, and the seeding list's "Show in table").
  function showRow(id, { focus = false } = {}) {
    const tr = table.querySelector(`tbody tr[data-pid="${CSS.escape(String(id))}"]`);
    if (!tr) return false;
    tr.scrollIntoView({ block: 'center' });
    tr.classList.add('flash');
    setTimeout(() => tr.classList.remove('flash'), 1600);
    if (focus) { const cell = tr.querySelector('td[data-edit="tier"]'); if (cell) cell.focus({ preventScroll: true }); }
    return true;
  }
  function jumpTo(value) {
    const r = resolve(value, true);
    return !!(r && r.id) && showRow(r.id, { focus: true });
  }
  const jump = $('jump');
  if (jump) {
    jump.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); if (jumpTo(jump.value)) jump.select(); } });
    jump.addEventListener('change', () => { if (jumpTo(jump.value)) jump.select(); });
  }

  // ---- Start --------------------------------------------------------------------------------------
  if (cmp.on) { compare.hidden = false; $('compareToggle').setAttribute('aria-pressed', 'true'); }
  load().then(() => {
    if (cmp.on) renderCompare();
    if (!vm) return;
    if (store.get(DOCK_KEY, false) === true) setDock(true);   // the docked list stays open across tabs and reloads
    tell({ type: 'seeding-ping', game: G });                  // a list already open in its own window answers
    if (TAB.jump) showRow(TAB.jump);                          // opened by "Show in table" (?player=<id>)
  });
}());

// "Show team": hide or show the Team column (main table + compare panel). Per viewer, remembered.
(function () {
  const box = document.getElementById('showTeam');
  if (!box) return;
  const KEY = 'seeding:showTeam';
  try { box.checked = localStorage.getItem(KEY) !== '0'; } catch { /* per-viewer convenience only */ }
  const apply = () => {
    document.body.classList.toggle('hide-team', !box.checked);
    try { localStorage.setItem(KEY, box.checked ? '1' : '0'); } catch { /* ignore */ }
    window.dispatchEvent(new Event('resize')); // re-measure frozen columns, pinned rows and the compare panel
  };
  box.addEventListener('change', apply);
  apply();
})();
