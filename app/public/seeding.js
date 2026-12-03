// app/public/seeding.js — the seeding list (docs/design-tool.md, Amendment A7): one event's entrants
// in seed order, each row "seed · T<tier> · tag". The table (app.js) is the data view; seeds are
// arranged here, in a window of its own or docked beside the table (?docked=1).
//   - The list starts from the saved order, else tier order (lib/view/model.js seedOrder). Untiered
//     players are marked.
//   - Dragging a row (or Alt+Arrow on a focused row) changes this page's draft only. Save stores it
//     (POST …/g/<game>/seeds, under lib/seeding.js's write rules); Discard asks, then goes back to the
//     saved order; leaving with unsaved changes asks.
//   - Hovering a row (or Enter on it) shows the player's results at the game's big events, with
//     "Show in table": the table window scrolls to that player's row.
//   - Export to CSV writes the list as shown. Upload to start.gg saves first, shows what will change
//     (the dry run), and posts only after a confirm.
// Windows talk over a BroadcastChannel ("seeding:<tournament>"): the table says when a tier changed,
// this page says when seeds were saved and which player to show.
(function () {
  'use strict';
  const M = window.SeedModel, R = window.SeedRender;
  const parts = String(location.pathname || '').split('/').filter(Boolean);   // t / <tournament> / seed
  const q = new URLSearchParams(location.search || '');
  const T = decodeURIComponent(parts[1] || '').toLowerCase();
  const G = String(q.get('game') || '');
  const E = String(q.get('event') || '').toLowerCase();
  const DOCKED = q.get('docked') === '1';
  const enc = encodeURIComponent;
  const api = (what) => `/api/t/${enc(T)}/g/${enc(G)}/${what}`;
  const tapi = (what) => `/api/t/${enc(T)}${what ? `/${what}` : ''}`;
  const $ = (id) => document.getElementById(id);
  const esc = R.esc;
  const list = $('swList'), pane = $('swPane'), card = $('swCard');
  const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&'));
  const sameOrder = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  let vm = null, ctx = null, byId = new Map();
  let ev = null;          // this event's entry in vm.seeding.events: { slug, name, entrants, saved, rev }
  let base = null;        // { mode, order }: what is saved (or tier order when nothing is)
  let draft = null;       // { mode, order }: what the list shows
  let isUpload = false;   // an uploaded list has no start.gg event to upload to
  let activeId = null;    // the row that holds the tab stop
  let saving = false;
  let leaving = false;    // set when the page is left on purpose, so the unsaved prompt stays quiet

  // ---- Small pieces ------------------------------------------------------------------------------
  async function postJson(url, body) {
    let res, out;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'X-Seeding-App': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      out = await res.json().catch(() => ({}));
    } catch (err) { return { ok: false, body: { error: err.message } }; }
    return { ok: res.ok, body: out };
  }
  function note(text, err) {
    const el = $('swNote');
    el.textContent = text || '';
    el.hidden = !text;
    el.classList.toggle('err', !!err);
  }
  const store = {
    get(k) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* a convenience only */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  // Every write carries the rev it builds on, this page's id and its write number (lib/seeding.js).
  const CLIENT = `s${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  let writeSeq = 0;
  const stamp = () => ({ base: ev ? ev.rev || 0 : 0, client: CLIENT, seq: ++writeSeq });

  // The other windows of this tournament (the table, another seeding list).
  let chan = null;
  try { if (typeof BroadcastChannel === 'function') chan = new BroadcastChannel(`seeding:${T}`); } catch { chan = null; }
  const tell = (msg) => { if (chan) { try { chan.postMessage(msg); } catch { /* the other windows just miss it */ } } };
  const tellParent = (action, extra) => { if (DOCKED && window.parent && window.parent !== window) { try { window.parent.postMessage({ type: 'seeding-dock', action, ...extra }, location.origin); } catch { /* not docked after all */ } } };

  // ---- A question with named buttons (Discard? Save before closing?) --------------------------------
  // buttons: [{ id, label, kind }], left to right; Esc answers 'cancel'.
  const askDlg = $('swAsk');
  const askSlots = [$('swAskA'), $('swAskB'), $('swAskC')];
  let askDone = null;
  function ask({ title, text, buttons, focus }) {
    return new Promise((resolve) => {
      $('swAskTitle').textContent = title;
      $('swAskText').textContent = text || '';
      $('swAskText').hidden = !text;
      askSlots.forEach((b, i) => {
        const d = buttons[i];
        b.hidden = !d;
        if (!d) return;
        b.textContent = d.label;
        b.className = d.kind || '';
        b.dataset.answer = d.id;
      });
      askDone = resolve;
      askDlg.showModal();
      const first = askSlots[buttons.findIndex((d) => d.id === focus)];
      if (first) first.focus();
    });
  }
  function answer(id) {
    const done = askDone;
    askDone = null;
    if (askDlg.open) askDlg.close();
    if (done) done(id);
  }
  askSlots.forEach((b) => b.addEventListener('click', () => answer(b.dataset.answer)));
  askDlg.addEventListener('cancel', (e) => { e.preventDefault(); answer('cancel'); });

  // ---- Data ------------------------------------------------------------------------------------------
  const tierOf = (id) => (ctx && ctx.notes[id] && Number.isFinite(ctx.notes[id].tier) ? ctx.notes[id].tier : null);
  const entrants = () => (ev ? ev.entrants.filter((id) => byId.has(id)).map((id) => ({ id, tier: tierOf(id), tag: byId.get(id).gamer_tag })) : []);
  const dirty = () => !!(draft && base) && (draft.mode !== base.mode || !sameOrder(draft.order, base.order));
  function computeBase() {
    const so = M.seedOrder(entrants(), ev.saved);
    base = { mode: so.mode, order: so.order };
  }
  // A draft that ends up in the saved order again is not a change.
  function setDraft(mode, order) {
    draft = sameOrder(order, base.order) ? { mode: base.mode, order: base.order.slice() } : { mode, order };
  }

  const HANDOFF = `seeding:handoff:${T}:${E}`;
  async function load({ first = false } = {}) {
    let res;
    try { res = await fetch(api('data'), { cache: 'no-store' }); } catch (err) { $('swState').textContent = ''; return note(`Could not reach the app server (${err.message}). Is it still running?`, true); }
    if (!res.ok) { const b = await res.json().catch(() => ({})); $('swState').textContent = ''; return note(b.error || `Error ${res.status}`, true); }
    vm = await res.json();
    ctx = R.contextFromViewModel(vm, { app: true });
    byId = new Map(vm.players.map((p) => [String(p.player_id), p]));
    const events = (vm.seeding && vm.seeding.events) || [];
    ev = events.find((x) => x.slug === E) || null;
    if (!ev) { $('swState').textContent = ''; list.innerHTML = ''; return note('That event is not seeded on this tab. Open Seeding from the table again.', true); }
    const wasDirty = dirty();
    computeBase();
    if (draft && wasDirty) {
      // New registrants slot in by tier, withdrawn ones close the gap; the unsaved order is kept.
      setDraft(draft.mode, draft.mode === 'arranged' ? M.reconcileOrder(draft.order, entrants()) : M.tierOrder(entrants()));
    } else draft = { mode: base.mode, order: base.order.slice() };
    if (first) {
      // A draft handed over by the docked list when it was popped out into this window.
      const h = store.get(HANDOFF);
      store.del(HANDOFF);
      if (!DOCKED && h && Array.isArray(h.order) && Date.now() - Number(h.at || 0) < 30000) {
        setDraft(h.mode === 'tiers' ? 'tiers' : 'arranged', M.reconcileOrder(h.order.map(String), entrants()));
      }
      renderEvents(events);
      tell({ type: 'seeding-open', game: G, event: E, docked: DOCKED });
    }
    render();
  }
  function renderEvents(events) {
    const sel = $('swEvent');
    sel.innerHTML = events.map((x) => `<option value="${esc(x.slug)}"${x.slug === E ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    $('swEventWrap').hidden = events.length < 2;
  }

  // ---- The list --------------------------------------------------------------------------------------
  function rowHtml(id, i) {
    const p = byId.get(id);
    const n = ctx.notes[id] || {};
    const t = tierOf(id);
    const tag = M.tagWithAlias(p.gamer_tag, n.tier_alias);
    const label = `Seed ${i + 1}, ${t == null ? 'no tier' : `tier ${t}`}, ${tag}`;
    return `<li class="sw-row${t == null ? ' untiered' : ''}" data-pid="${esc(id)}" tabindex="${id === activeId ? 0 : -1}" aria-roledescription="sortable seed" aria-label="${esc(label)}">`
      + `<span class="sw-n">${i + 1}</span>`
      + `<span class="sw-tier" title="${t == null ? 'No tier yet. Set one in the table.' : `Tier ${t}`}">T${t == null ? '?' : t}</span>`
      + `<span class="sw-tag">${p.prefix ? `<span class="sw-team">${esc(p.prefix)}</span> ` : ''}${esc(tag)}</span>`
      + `${t == null ? '<span class="sw-mark" title="No tier yet" aria-hidden="true">!</span>' : ''}</li>`;
  }
  function render() {
    if (!draft || !ev) return;
    if (!draft.order.includes(activeId)) activeId = draft.order[0] || null;
    list.innerHTML = draft.order.map(rowHtml).join('');
    const none = draft.order.filter((id) => tierOf(id) == null).length;
    const warn = $('swUntiered');
    warn.hidden = !none;
    warn.textContent = !none ? ''
      : none === draft.order.length ? 'Nobody here has a tier yet (marked !). Set tiers in the table, or drag players into order.'
        : `${none} player${none === 1 ? ' has' : 's have'} no tier (marked !).${draft.mode === 'tiers' ? ' They start at the bottom: drag them where they belong.' : ''}`;
    const empty = $('swEmpty');
    empty.hidden = draft.order.length > 0;
    empty.textContent = draft.order.length ? '' : 'Nobody has entered this event yet.';
    renderState();
  }
  let toldDirty = null;
  function renderState() {
    const d = dirty();
    const st = $('swState');
    st.textContent = d ? 'Unsaved changes' : 'Saved';
    st.classList.toggle('dirty', d);
    st.title = draft.mode === 'arranged' ? 'Your own order. New registrants slot in by tier; withdrawn ones close the gap.' : 'Tier order: highest tier first, by tag within a tier. It follows tier changes until you move someone.';
    $('swSave').disabled = !d || saving;
    $('swDiscard').disabled = !d || saving;
    $('swReset').hidden = draft.mode !== 'arranged';
    $('swUpload').hidden = isUpload;
    const name = ev ? ev.name : 'Seeding';
    $('swTitle').textContent = `Seeding: ${name}`;
    document.title = `${d ? '● ' : ''}Seeding: ${name}`;
    if (toldDirty !== d) {
      toldDirty = d;
      tellParent('dirty', { dirty: d });
    }
  }
  function focusRow(id) {
    const li = list.querySelector(`li[data-pid="${cssEsc(id)}"]`);
    if (!li) return;
    li.focus({ preventScroll: true });
    li.scrollIntoView({ block: 'nearest' });
  }
  function announce(id) {
    const i = draft.order.indexOf(String(id));
    const p = byId.get(String(id));
    $('swLive').textContent = i >= 0 ? `${p ? p.gamer_tag : id}: seed ${i + 1} of ${draft.order.length}` : '';
  }
  function move(id, targetId, where) {
    const next = M.moveSeed(draft.order, id, targetId, where);
    if (sameOrder(next, draft.order)) return false;
    setDraft('arranged', next);
    activeId = String(id);
    note('');
    render();
    announce(id);
    return true;
  }

  // Keyboard: arrows walk the list; with Alt they move the focused player. Enter shows the results.
  const STEP = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10, Home: -Infinity, End: Infinity };
  list.addEventListener('keydown', (e) => {
    const row = e.target && e.target.closest ? e.target.closest('li.sw-row') : null;
    if (!row || !draft) return;
    const id = String(row.dataset.pid);
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (cardFor === id) closeCard(); else openCard(id, { byKey: true }); return; }
    if (e.key === 'Escape' && cardFor) { closeCard(); return; }
    if (!(e.key in STEP) || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const order = draft.order;
    const i = order.indexOf(id);
    if (i < 0) return;
    const step = STEP[e.key];
    const j = Math.max(0, Math.min(order.length - 1, Number.isFinite(step) ? i + step : step > 0 ? order.length - 1 : 0));
    if (j === i) return;
    closeCard();
    if (e.altKey) { move(id, order[j], j > i ? 'after' : 'before'); focusRow(id); return; }
    activeId = order[j];
    for (const li of list.querySelectorAll('li.sw-row')) li.tabIndex = li.dataset.pid === activeId ? 0 : -1;
    focusRow(activeId);
  });
  list.addEventListener('focusin', (e) => {
    const row = e.target && e.target.closest ? e.target.closest('li.sw-row') : null;
    if (row) activeId = String(row.dataset.pid);
  });

  // Dragging with the pointer (pointer events, as the table used: they behave the same in the desktop
  // app's webview and in a browser). The whole row is the handle; a press only becomes a drag once it
  // has moved a little. A line shows where the row lands; the list scrolls near its edges; Esc cancels.
  let press = null, drag = null;
  const clearDropMark = () => { for (const li of list.querySelectorAll('li.drop-before, li.drop-after')) li.classList.remove('drop-before', 'drop-after'); };
  list.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !draft) return;
    const row = e.target.closest('li.sw-row');
    if (!row) return;
    press = { id: String(row.dataset.pid), row, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
  });
  list.addEventListener('pointermove', (e) => {
    if (press && !drag) {
      if (Math.abs(e.clientX - press.x) + Math.abs(e.clientY - press.y) < 5) return;
      drag = { id: press.id, row: press.row, target: null, where: null };
      try { press.row.setPointerCapture(press.pointerId); } catch { /* the drag still works while the pointer stays over the list */ }
      press.row.classList.add('dragging');
      document.body.classList.add('seed-dragging');
      closeCard();
    }
    if (!drag) return;
    const y = e.clientY;
    const box = pane.getBoundingClientRect();
    if (y < box.top + 40) pane.scrollTop -= 14; else if (y > box.bottom - 40) pane.scrollTop += 14;
    let hit = null;
    for (const li of list.querySelectorAll('li.sw-row')) {
      if (li.dataset.pid === drag.id) continue;
      const r = li.getBoundingClientRect();
      if (y >= r.top && y < r.bottom) { hit = { li, where: y < r.top + r.height / 2 ? 'before' : 'after' }; break; }
    }
    clearDropMark();
    if (!hit) { drag.target = null; return; }
    drag.target = String(hit.li.dataset.pid); drag.where = hit.where;
    hit.li.classList.add(hit.where === 'before' ? 'drop-before' : 'drop-after');
  });
  function endDrag(commit) {
    press = null;
    if (!drag) return;
    const { id, row, target, where } = drag;
    drag = null;
    clearDropMark();
    row.classList.remove('dragging');
    document.body.classList.remove('seed-dragging');
    if (commit && target) move(id, target, where);
    activeId = id;
    focusRow(id);
  }
  list.addEventListener('pointerup', () => endDrag(true));
  list.addEventListener('pointercancel', () => endDrag(false));

  // ---- The results card ------------------------------------------------------------------------------
  // Hover a row (after a short pause) or press Enter on it: the tag and the player's results at this
  // game's big events (the table's major columns, lib/view/render.js majorCell). It stays while the
  // pointer is on the row or the card, and hides while dragging.
  let cardFor = null, openTimer = null, closeTimer = null;
  function cardHtml(id) {
    const p = byId.get(id);
    const n = ctx.notes[id] || {};
    const rows = ctx.rowsBy[p.player_id] || [];
    const seed = draft.order.indexOf(id) + 1;
    const t = tierOf(id);
    const facts = [`Seed ${seed}`, t == null ? 'no tier' : `Tier ${t}`, M.region(p)].filter(Boolean).join(' · ');
    const majors = ctx.majors.map((m) => ({ label: m.label, html: R.majorCell(rows, m, ctx.records, ctx.index) })).filter((m) => !/class="dim">—</.test(m.html));
    let body;
    if (majors.length) {
      body = `<table class="mini"><tbody>${majors.map((m) => `<tr><th class="game">${esc(m.label)}</th><td>${m.html}</td></tr>`).join('')}</tbody></table>`;
    } else {
      // No big-event result: the player's three largest brackets of this game, so the card says something.
      const game = (ctx.gameBy[p.player_id] || []).slice().sort((a, b) => Number(b.num_entrants) - Number(a.num_entrants) || String(b.event_date).localeCompare(String(a.event_date))).slice(0, 3);
      body = '<p class="dim">No results at the big events.</p>' + (game.length
        ? `<table class="mini"><tbody>${game.map((r) => `<tr><th class="game">${esc(M.eventLabel(r))}</th><td><b>${M.place(r)}</b> · ${M.wlText(M.wlOf(ctx.records, r))} <span class="dim">'${String(r.event_date).slice(2, 4)}</span></td></tr>`).join('')}</tbody></table>`
        : `<p class="dim">No ${esc(vm.meta.game.name)} results in the pull.</p>`);
    }
    return `<div class="sw-card-head"><strong>${p.prefix ? `<span class="sw-team">${esc(p.prefix)}</span> ` : ''}${esc(M.tagWithAlias(p.gamer_tag, n.tier_alias))}</strong><span class="dim">${esc(facts)}</span></div>`
      + body
      + `<div class="actions"><button type="button" class="sw-show" data-pid="${esc(id)}" title="Scroll the table to this player's row">Show in table</button></div>`;
  }
  function placeCard(row) {
    const r = row.getBoundingClientRect();
    const cw = card.offsetWidth, ch = card.offsetHeight;
    const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
    let left, top;
    if (r.right + 8 + cw <= vw - 8) { left = r.right + 8; top = Math.max(8, Math.min(r.top, vh - ch - 8)); }
    else {
      left = Math.max(8, Math.min(r.left + 28, vw - cw - 8));
      top = r.bottom + 4 + ch <= vh - 8 ? r.bottom + 4 : Math.max(8, r.top - ch - 4);
    }
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }
  function openCard(id, { byKey = false } = {}) {
    clearTimeout(openTimer); clearTimeout(closeTimer);
    if (drag || !byId.has(id)) return;
    const row = list.querySelector(`li[data-pid="${cssEsc(id)}"]`);
    if (!row) return;
    cardFor = id;
    card.innerHTML = cardHtml(id);
    card.hidden = false;
    placeCard(row);
    if (byKey) { const b = card.querySelector('button.sw-show'); if (b) b.focus(); }
  }
  function closeCard() {
    clearTimeout(openTimer); clearTimeout(closeTimer);
    if (!cardFor) return;
    const had = card.contains(document.activeElement);
    const id = cardFor;
    cardFor = null;
    card.hidden = true;
    if (had) focusRow(id);
  }
  list.addEventListener('pointerover', (e) => {
    if (drag || e.pointerType === 'touch') return;
    const row = e.target.closest('li.sw-row');
    if (!row) return;
    const id = String(row.dataset.pid);
    clearTimeout(closeTimer);
    if (cardFor === id) return;
    clearTimeout(openTimer);
    openTimer = setTimeout(() => openCard(id), cardFor ? 120 : 380);
  });
  list.addEventListener('pointerout', (e) => {
    const to = e.relatedTarget;
    if (to && to.closest && (to.closest('li.sw-row') || to.closest('#swCard'))) return;
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    closeTimer = setTimeout(closeCard, 260);
  });
  card.addEventListener('pointerenter', () => clearTimeout(closeTimer));
  card.addEventListener('pointerleave', () => { clearTimeout(closeTimer); closeTimer = setTimeout(closeCard, 260); });
  card.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeCard(); } });
  card.addEventListener('focusout', (e) => { if (cardFor && !card.contains(e.relatedTarget)) { const id = cardFor; cardFor = null; card.hidden = true; if (!e.relatedTarget) focusRow(id); } });
  card.addEventListener('click', (e) => {
    const b = e.target.closest('button.sw-show');
    if (b) { const id = String(b.dataset.pid); closeCard(); showInTable(id); }
  });
  pane.addEventListener('scroll', closeCard);

  // "Show in table": ask the table window to scroll to the row. No answer means no table is open on
  // this tournament, so one is opened at that player.
  const tableUrl = (id) => `/t/${enc(T)}?tab=${enc(G)}&player=${enc(id)}`;
  let shown = null;
  function showInTable(id) {
    const openOne = () => {
      const w = DOCKED ? null : window.open(tableUrl(id), `seeding-table-${T}`);
      if (!w) note('Could not reach the table. Open this tournament\'s table to see the player there.', true);
    };
    if (!chan) return openOne();
    const nonce = `${CLIENT}-${Date.now()}`;
    shown = { nonce, ok: false };
    tell({ type: 'show-player', game: G, id, nonce });
    setTimeout(() => { if (shown && shown.nonce === nonce && !shown.ok) openOne(); }, 500);
  }

  // ---- Save, Discard, Reset -------------------------------------------------------------------------
  // -> true when the order on screen is stored.
  async function save() {
    if (!dirty()) return true;
    if (saving) return false;
    saving = true;
    renderState();
    const sent = { mode: draft.mode, order: draft.order.slice() };
    const r = await postJson(api('seeds'), { event: E, mode: sent.mode, ...(sent.mode === 'arranged' ? { order: sent.order } : {}), ...stamp() });
    saving = false;
    if (!r.ok) {
      if (r.body && r.body.failure === 'seed-conflict' && r.body.current) {
        // Someone saved another order since this page read it. The draft stays; Save now builds on theirs.
        ev.saved = r.body.current.saved || null;
        ev.rev = r.body.current.rev;
        computeBase();
        render();
        note('Not saved: this event\'s order was saved from another window since you opened this one. Your changes are still here. Save again to replace that order, or Discard to see it.', true);
        return false;
      }
      renderState();
      note(`Not saved: ${(r.body && r.body.error) || 'error'}`, true);
      return false;
    }
    ev.saved = r.body.saved || null;
    ev.rev = r.body.rev;
    computeBase();
    // A move made while the save was on its way stays an unsaved change.
    if (sameOrder(draft.order, sent.order) && draft.mode === sent.mode) draft = { mode: base.mode, order: base.order.slice() };
    render();
    note('');
    tell({ type: 'seeds-saved', game: G, event: E, saved: ev.saved, rev: ev.rev });
    return true;
  }
  async function discard() {
    if (!dirty()) return;
    const a = await ask({ title: 'Discard your changes?', text: 'The list goes back to the last saved order.', focus: 'cancel',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'discard', label: 'Discard', kind: 'danger' }] });
    if (a !== 'discard') return;
    draft = { mode: base.mode, order: base.order.slice() };
    note('');
    render();
  }
  async function reset() {
    if (!draft || draft.mode !== 'arranged') return;
    const a = await ask({ title: 'Reset to tier order?', text: 'The list goes back to tiers: highest tier first, by tag within a tier. Nothing is stored until you Save.', focus: 'cancel',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'reset', label: 'Reset' }] });
    if (a !== 'reset') return;
    // Tier order is a mode of its own (it follows later tier edits), even when the rows end up where they were.
    draft = { mode: 'tiers', order: M.tierOrder(entrants()) };
    note('');
    render();
  }
  $('swSave').addEventListener('click', () => save());
  $('swDiscard').addEventListener('click', () => discard());
  $('swReset').addEventListener('click', () => reset());
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 's') { e.preventDefault(); save(); return; }
    if (e.key === 'Escape' && drag) endDrag(false);
  });

  // Leaving with unsaved changes. Inside the page (Close, another event) it is our own question; a
  // window or tab being closed gets the browser's own prompt, the only one a page may show there.
  // -> true when it is fine to leave.
  async function okToLeave(what) {
    if (!dirty()) return true;
    const a = await ask({ title: `Save changes before ${what}?`, text: '', focus: 'save',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'drop', label: 'Don\'t save' }, { id: 'save', label: 'Save', kind: 'primary' }] });
    if (a === 'save') return save();
    return a === 'drop';
  }
  window.addEventListener('beforeunload', (e) => {
    if (leaving || !dirty()) return;
    e.preventDefault();
    e.returnValue = '';
  });
  $('swEvent').addEventListener('change', async (e) => {
    const next = String(e.target.value);
    if (next === E) return;
    if (!(await okToLeave('switching events'))) { e.target.value = E; return; }
    leaving = true;
    const to = new URLSearchParams(location.search || '');
    to.set('event', next);
    location.href = `${location.pathname}?${to.toString()}`;
  });

  // ---- Docked beside the table ------------------------------------------------------------------------
  async function closeDock() {
    if (!(await okToLeave('closing'))) return;
    leaving = true;
    tellParent('close');
  }
  let popWait = null;
  function popOut() {
    // The draft travels with the list: the new window picks it up once (see load()).
    if (dirty()) store.set(HANDOFF, { mode: draft.mode, order: draft.order, at: Date.now() });
    const w = window.open(`/t/${enc(T)}/seed?game=${enc(G)}&event=${enc(E)}`, `seeding-${T}-${E}`, 'popup,width=440,height=900');
    const failed = () => { popWait = null; store.del(HANDOFF); note('This copy of the app can\'t open a second window yet, so the list stays docked here.', true); };
    if (!w) return failed();
    // The new window says hello on the channel; only then does the docked copy go away.
    clearTimeout(popWait);
    popWait = setTimeout(failed, 4000);
  }
  if (DOCKED) {
    $('swPop').hidden = false;
    $('swClose').hidden = false;
    $('swPop').addEventListener('click', popOut);
    $('swClose').addEventListener('click', closeDock);
    window.addEventListener('message', (e) => {
      if (e.origin !== location.origin || e.source !== window.parent) return;
      const m = e.data || {};
      if (m.type === 'seeding-dock' && m.action === 'request-close') closeDock();
    });
  }
  if (chan) {
    chan.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'tiers-changed' && String(m.game) === G) load();
      else if (m.type === 'pool-changed') load();
      else if (m.type === 'seeding-ping' && String(m.game) === G) tell({ type: 'seeding-open', game: G, event: E, docked: DOCKED });
      else if (m.type === 'shown' && shown && m.nonce === shown.nonce) shown.ok = true;
      else if (m.type === 'seeding-open' && !m.docked && String(m.game) === G && m.event === E && DOCKED && popWait) {
        clearTimeout(popWait); popWait = null;
        leaving = true;
        tellParent('close');
      } else if (m.type === 'seeds-saved' && String(m.game) === G && m.event === E && ev) {
        // Another seeding list saved this event. A clean list follows it; an unsaved one keeps its draft.
        const wasDirty = dirty();
        ev.saved = m.saved || null;
        ev.rev = m.rev;
        computeBase();
        if (!wasDirty) draft = { mode: base.mode, order: base.order.slice() };
        render();
      }
    };
  }
  // The table's Seeding button stays lit while this list is open: tell it when the list goes away.
  window.addEventListener('pagehide', () => tell({ type: 'seeding-closed', game: G, event: E, docked: DOCKED }));
  // The theme follows the main window's switch.
  window.addEventListener('storage', (e) => {
    if (e.key !== 'seeding:theme') return;
    if (e.newValue === 'dark' || e.newValue === 'light') document.documentElement.setAttribute('data-theme', e.newValue);
    else document.documentElement.removeAttribute('data-theme');
  });

  // ---- Export to CSV ------------------------------------------------------------------------------------
  const fileSlug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  async function exportCsv() {
    if (!draft) return;
    const name = `${fileSlug(T)}-${fileSlug(ev.name)}-seeds.csv`;
    let handle = null;
    if (window.showSaveFilePicker) {
      try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }] }); }
      catch (err) { if (err && err.name === 'AbortError') return; handle = null; }   // cancelled: nothing happens; unavailable: a plain download
    }
    $('swExport').disabled = true;
    try {
      const res = await fetch(api('seeds.csv'), { method: 'POST', cache: 'no-store', headers: { 'X-Seeding-App': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: [], event: E, list: true, seeding: { mode: draft.mode, order: draft.order } }) });
      if (!res.ok) throw new Error(`The server answered ${res.status}.`);
      const blob = new Blob([await res.text()], { type: 'text/csv;charset=utf-8' });
      if (handle) {
        const w = await handle.createWritable(); await w.write(blob); await w.close();
        note(`Exported ${draft.order.length} seeds to ${handle.name || name}.${dirty() ? ' The list has unsaved changes; the file has them too.' : ''}`);
      } else {
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        note(`Exported ${draft.order.length} seeds to ${name} (in your downloads).${dirty() ? ' The list has unsaved changes; the file has them too.' : ''}`);
      }
    } catch (err) { note(`Export failed: ${err.message}`, true); }
    finally { $('swExport').disabled = false; }
  }
  $('swExport').addEventListener('click', () => exportCsv());

  // ---- Upload to start.gg ---------------------------------------------------------------------------------
  // Save first, then read start.gg's seeds (the dry run) and show current -> proposed. Nothing is sent
  // until Upload is clicked in that dialog. The server posts only if start.gg's side is still what the
  // dialog showed (fingerprint) and its plan is the one shown (proposed); otherwise the dialog is redrawn.
  const upDlg = $('swUploadDlg');
  let dry = null;
  const upLine = (text, err) => { const el = $('swUploadStatus'); el.textContent = text || ''; el.classList.toggle('err', !!err); };
  const seedingNow = () => ({ mode: draft.mode, order: draft.order.slice() });
  function drawDry() {
    $('swUploadBody').innerHTML = dry ? R.pushDiffTable(dry) : '';
    const go = $('swUploadGo');
    go.disabled = !dry;
    go.textContent = dry ? `Upload ${dry.summary.seeds} seeds` : 'Upload';
  }
  async function runDry() {
    dry = null;
    drawDry();
    upLine('Reading start.gg\'s current seeds…');
    const r = await postJson(tapi(`push/${enc(E)}/dry-run`), { seeding: seedingNow() });
    if (!r.ok) { upLine((r.body && r.body.error) || 'Could not read start.gg\'s seeds.', true); return false; }
    dry = r.body;
    upLine(`${dry.event.name}, phase "${dry.phase.name || dry.phase.id}". Nothing has been sent yet.`);
    drawDry();
    return true;
  }
  async function upload() {
    if (!draft || isUpload) return;
    note('');
    if (dirty() && !(await save())) return;
    upDlg.showModal();
    await runDry();
  }
  async function postUpload() {
    if (!dry) return;
    const go = $('swUploadGo');
    go.disabled = true;
    upLine('Uploading to start.gg…');
    const r = await postJson(tapi(`push/${enc(E)}/post`), { fingerprint: dry.fingerprint, confirm: true, seeding: { ...seedingNow(), ...stamp() }, proposed: M.proposedPairs(dry.rows) });
    if (r.body && r.body.seeding && ev) ev.rev = r.body.seeding.rev;
    if (!r.ok) {
      const f = r.body && r.body.failure;
      if (f === 'seed-conflict' && r.body.current) {
        ev.saved = r.body.current.saved || null; ev.rev = r.body.current.rev;
        computeBase(); draft = { mode: base.mode, order: base.order.slice() }; render();
        upDlg.close();
        note('Nothing was uploaded: this event\'s order was saved from another window. The list now shows that order. Check it and upload again.', true);
        return;
      }
      if (f === 'not-as-shown' && r.body.dry) { dry = r.body.dry; drawDry(); upLine('A tier changed since this was drawn, so nothing was uploaded. Check the new list below and upload again.', true); return; }
      if (f === 'stale') { await runDry(); upLine('start.gg\'s seeding changed since this was drawn, so nothing was uploaded. Check the new list below and upload again.', true); return; }
      upLine((r.body && r.body.error) || 'Not uploaded.', true);
      go.disabled = false;
      return;
    }
    upDlg.close();
    note(`Uploaded ${r.body.seed_count} seeds for ${dry.event.name} to start.gg at ${new Date(r.body.at).toLocaleTimeString()}.`);
    tell({ type: 'pushed', game: G, event: E });
  }
  $('swUpload').addEventListener('click', () => upload());
  $('swUploadGo').addEventListener('click', () => postUpload());
  $('swUploadCancel').addEventListener('click', () => upDlg.close());

  // ---- Start ------------------------------------------------------------------------------------------------
  (async function start() {
    if (!T || !G || !E) { $('swState').textContent = ''; note('This page needs a tournament, a game and an event. Open Seeding from the table.', true); return; }
    try {
      const r = await fetch(tapi(''), { cache: 'no-store' });
      if (r.ok) isUpload = (await r.json()).source === 'upload';
    } catch { /* the data request below reports a server that is gone */ }
    await load({ first: true });
  }());
}());
