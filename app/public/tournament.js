// app/public/tournament.js — the tournament page's shell (docs/design-tool.md, Pages and Lifecycle):
// the header (title, computed status, the live pull's facts), the seeded-events picker (singles only),
// the tabs (one per seeded game, plus Schedule), Refresh when no game tab is open, and the lifecycle
// controls (Mark done, Archive standings, Delete tournament data). It then loads the open tab's own
// script: app.js for a game (window.SEED_TAB) or schedule.js for the Schedule tab (window.SCHEDULE_T).
// Before the first pool exists the page shows the picker and a Pull button with status; no tabs.
// Amendment A5: the picker has Select all, Pull waits for at least one tick, and the add flow can open
// the picker with an event already ticked (?pick=1&tick=<event>) for a tournament already added.
// An uploaded list (Amendment A1.3, info.source "upload") has one tab and no picker, no Push and no
// Schedule; its page shows the upload's summary (the newest one open the first time, then folded).
(function () {
  'use strict';
  const T = decodeURIComponent(location.pathname.split('/').filter(Boolean)[1] || '').toLowerCase();
  const q = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const tapi = (w) => `/api/t/${encodeURIComponent(T)}${w ? `/${w}` : ''}`;
  let info = null, active = null, polling = null;
  // Amendment A5: the add flow opens the picker (?pick=1), with an event link's event ticked in it
  // (?tick=<event>). Both are read once and dropped from the address, so a reload shows what is saved.
  const PRE = q.get('tick');
  const OPEN_PICKER = q.get('pick') === '1' || !!PRE;
  if (q.has('tick') || q.has('pick')) {
    q.delete('tick'); q.delete('pick');
    const rest = q.toString();
    try { history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : '')); } catch { /* the address keeps them; harmless */ }
  }
  let pulling = false;

  async function post(url, body) {
    let res, out;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'X-Seeding-App': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      out = await res.json().catch(() => ({}));
    } catch (err) { return { ok: false, status: 0, body: { error: err.message } }; }
    return { ok: res.ok, status: res.status, body: out };
  }
  function line(text, err) { const el = $('tline'); el.textContent = text || ''; el.classList.toggle('err', !!err); }

  const isUpload = () => !!info && info.source === 'upload';

  // The skip link (Amendment A4, UX-19): "Skip to table" moves focus into the open tab's table: the
  // seeding table's first sort button, else the block view's, else the schedule's first player link.
  const skip = document.querySelector('a.skip-link');
  if (skip) skip.addEventListener('click', (ev) => {
    const shown = (el) => !!el && el.getClientRects().length > 0;
    const to = ['#summary thead button.sort', '#sched2 thead button.sort', '#sched tbody a']
      .map((sel) => document.querySelector(sel)).find(shown);
    if (!to) return;
    ev.preventDefault();
    to.focus();
  });

  function jobText(st) {
    if (!st) return '';
    if (st.running && st.resolving) return `Looking up players on start.gg… ${st.message || ''}`;
    if (st.running && st.pulling) return `Pulling… ${st.message || ''}`;
    if (st.running && st.kind === 'archive') return `Archiving standings… ${st.message || ''}`;
    if (st.running) return `W-L ${st.wl ? `${st.wl.done} / ${st.wl.total}` : '…'}`;
    if (st.queued) return `Pulling the newly ticked event's players after the current job${st.busy ? ` (${st.busy})` : ''}.`;
    if (st.busy) return `Another tournament is busy (${st.busy}).`;
    if (st.phase === 'error') return `Failed: ${st.error}`;
    if (st.phase === 'done') return st.message || 'Done.';
    return '';
  }

  function renderHeader() {
    const t = info.tournament || {};
    document.title = `${t.name || T} — seeding`;
    $('title').textContent = t.name || T;
    const pill = $('tstatus');
    pill.textContent = info.status + (info.marked_done && !info.archived ? ' (marked)' : '');
    pill.className = `pill st-${info.status}`;
    const p = info.pull;
    const facts = [];
    if (isUpload()) {
      const u = info.upload;
      facts.push(`uploaded list${u.file_name ? ` (${u.file_name})` : ''}: ${u.rows} players, ${u.found} found on start.gg${u.not_found ? `, ${u.not_found} not found` : ''}${u.errors ? `, ${u.errors} lookups failed (Refresh asks again)` : ''}${u.pending ? `, ${u.pending} not looked up yet` : ''}`);
      if (t.start_at) facts.push(`event day ${u.date || new Date(t.start_at).toLocaleDateString()}`);
    } else if (t.start_at) facts.push(`starts ${new Date(t.start_at).toLocaleString()}`);
    if (p) facts.push(`pool: ${p.registrant_count} players, pulled ${new Date(p.run_at).toLocaleString()}${p.incremental ? ` (+${p.incremental.fetched} added ${new Date(p.incremental.at).toLocaleString()})` : ''}`);
    else facts.push('not pulled yet');
    if (info.pushes && info.pushes.length) { const last = info.pushes[info.pushes.length - 1]; facts.push(`last push: ${last.event} at ${new Date(last.at).toLocaleString()} (${last.seed_count} seeds)`); }
    if (info.standings) facts.push('standings archived');
    if (active !== 'game') $('sub').textContent = facts.join(' · ');
    else $('sub').title = facts.join(' · ');
    if (isUpload()) {
      // No start.gg event behind it: nothing to pick, push or schedule (A1.3).
      $('eventsBox').hidden = true;
      $('pushToggle').hidden = true;
      $('refresh').title = 'Pull these players\' results again (and look up any row whose lookup failed), then fetch W-L';
    }
    const c = info.controls;
    $('markDone').hidden = !c.markDone;
    $('unmarkDone').hidden = !c.unmarkDone;
    $('archive').hidden = !c.archive;
    $('delete').hidden = !c.delete;
  }

  function renderPicker() {
    const rows = info.events.map((e) => {
      const ticked = info.ticked.includes(e.slug) || PRE === e.slug;
      const when = e.start_at ? new Date(e.start_at).toLocaleString() : 'no start time';
      const facts = `${esc(e.game ? e.game.name : '?')} · ${e.num_entrants ?? '?'} entrants · ${esc(when)}`;
      if (!e.singles) return `<label class="pick off" title="Teams events have no player-to-seed mapping and cannot be seeded"><input type="checkbox" disabled> ${esc(e.name)} <span class="dim">· teams, not seedable</span></label>`;
      return `<label class="pick"><input type="checkbox" value="${esc(e.slug)}"${ticked ? ' checked' : ''}> ${esc(e.name)} <span class="dim">· ${facts}</span></label>`;
    });
    $('picker').innerHTML = rows.join('') || '<p class="dim">This tournament has no events on start.gg.</p>';
    const n = info.events.filter((e) => e.singles).length;
    $('pickAllLabel').textContent = `Select all (${n} singles event${n === 1 ? '' : 's'})`;
    syncPicker();
  }
  const pickBoxes = () => [...$('picker').querySelectorAll('input[type=checkbox]:not(:disabled)')];
  const pickedSlugs = () => [...$('picker').querySelectorAll('input[type=checkbox]:checked')].map((b) => b.value).filter(Boolean);
  // Select all follows the boxes (ticked, unticked or mixed); before the first pull, Pull waits for a tick.
  function syncPicker() {
    const boxes = pickBoxes();
    const on = boxes.filter((b) => b.checked).length;
    const all = $('pickAll');
    all.disabled = !boxes.length;
    all.checked = !!boxes.length && on === boxes.length;
    all.indeterminate = on > 0 && on < boxes.length;
    if (!isUpload() && active === 'setup' && !pulling) $('pullFirst').disabled = !on;
  }
  $('picker').addEventListener('change', syncPicker);
  $('pickAll').addEventListener('change', () => {
    const want = $('pickAll').checked;
    pickBoxes().forEach((b) => { b.checked = want; });
    syncPicker();
  });

  function renderTabs() {
    const tabs = info.pull ? info.tabs : [];
    const links = tabs.map((tab) => ({ key: String(tab.game.id), label: tab.game.name }));
    if (!isUpload() && (info.pull || active === 'schedule')) links.push({ key: 'schedule', label: 'Schedule' });
    $('tabs').innerHTML = links.map((l) => `<a href="/t/${encodeURIComponent(T)}?tab=${encodeURIComponent(l.key)}"${l.key === activeKey ? ' aria-current="page" class="on"' : ''}>${esc(l.label)}</a>`).join('');
    $('tabs').hidden = !links.length;
  }

  let activeKey = null;
  function choose() {
    const want = q.get('tab');
    const tabs = info.pull ? info.tabs : [];
    if (want === 'schedule' && !isUpload()) { active = 'schedule'; activeKey = 'schedule'; return null; }
    const tab = tabs.find((x) => String(x.game.id) === want) || (want && !isUpload() ? null : tabs[0]);
    if (tab) { active = 'game'; activeKey = String(tab.game.id); return tab; }
    active = 'setup'; activeKey = null;
    return null;
  }

  function loadScript(src) { const s = document.createElement('script'); s.src = src; document.body.appendChild(s); }

  function openTab(tab) {
    if (active === 'game') {
      $('seedBar').hidden = false;
      $('pushGroup').hidden = false;   // Push to start.gg, like the table tools, belongs to a game tab
      $('exportCsv').hidden = false;   // the export lives beside Refresh data; it needs a game tab's table
      $('pane').hidden = false;
      const eventInfo = Object.fromEntries(info.events.map((e) => [e.slug, { name: e.name }]));
      window.SEED_TAB = { t: T, game: tab.game, events: tab.events, eventInfo };
      loadScript('/static/app.js');
      return;
    }
    if (active === 'schedule') {
      $('schedulePanel').hidden = false;
      window.SCHEDULE_T = T;
      window.SCHEDULE_LINKED = info.linked || [];
      loadScript('/static/schedule.js');
      return;
    }
    // Setup: no pool yet (or nothing ticked): the picker and a Pull button, no tabs.
    $('setup').hidden = false;
    if (isUpload()) {
      const st = info.job || {};
      const busy = st.running || st.queued;
      $('setupMsg').textContent = busy
        ? 'Looking up the list\'s players on start.gg, then pulling their results. This page switches to the tab when the pull is in.'
        : 'This list has not been pulled yet (the job stopped or has not started). Look up and pull resumes where it left off.';
      $('pullFirst').textContent = 'Look up and pull';
      $('pullFirst').hidden = !!busy;
      return;
    }
    $('eventsBox').open = true;
    $('setupMsg').textContent = info.pull
      ? (q.get('tab') ? 'That game is not a seeded tab of this tournament. Pick a tab above, or tick its event.' : 'No events are ticked. Tick the singles events to seed above, then Pull.')
      : 'Choose the events to import: tick the singles events to seed above (or Select all), then Pull. It fetches every registrant\'s results once for the whole tournament.';
    $('pullFirst').hidden = !!(info.pull && q.get('tab'));
  }

  // ---- Jobs: Refresh (when no game tab owns it), the first Pull, a newly ticked event, Archive ----
  function poll({ reloadWhenDone = false } = {}) {
    if (polling) return;
    polling = setInterval(async () => {
      let st;
      try { st = await (await fetch(tapi('status'), { cache: 'no-store' })).json(); } catch { return; }
      line(jobText(st), st.phase === 'error');
      // The shared loading indicator (busy.js) follows the job: label, and W-L progress when known.
      if (window.Busy) Busy.job(st.running || st.queued ? jobText(st) : null, st.running && st.wl && st.wl.total ? st.wl : null);
      showStop(st);
      if (st.running || st.busy || st.queued) return;
      clearInterval(polling); polling = null;
      if (reloadWhenDone && st.phase !== 'error') { location.reload(); return; }
      await refreshInfo();
    }, 1500);
  }
  async function refreshInfo() {
    const r = await fetch(tapi(''), { cache: 'no-store' });
    if (!r.ok) return;
    info = await r.json();
    renderHeader();
  }

  // Stop (Noah, 2026-10-30): shown while this tournament's job runs or waits; asks the server to stop it.
  function showStop(st) {
    const b = $('stopJob');
    if (!b) return;
    b.hidden = !(st && (st.running || st.queued));
    b.disabled = !!(st && st.stopping);
    b.textContent = st && st.stopping ? 'Stopping…' : 'Stop';
  }
  window.showStopJob = showStop;
  $('stopJob').addEventListener('click', async () => {
    $('stopJob').disabled = true; $('stopJob').textContent = 'Stopping…';
    const r = await post(tapi('cancel'));
    if (!r.ok) { line(r.body.error || 'Could not stop it.', true); $('stopJob').disabled = false; $('stopJob').textContent = 'Stop'; return; }
    line(r.body.running ? 'Stopping after the current request…' : r.body.queued ? 'The queued pull was dropped.' : 'Nothing was running.');
    poll();
  });

  $('pullFirst').addEventListener('click', async () => {
    if (isUpload()) {
      $('pullFirst').disabled = true;
      const r = await post(tapi('refresh'));
      if (!r.ok && r.status !== 409) { $('setupMsg').textContent = r.body.error || 'Could not start it.'; $('pullFirst').disabled = false; return; }
      $('setupMsg').textContent = 'Looking up and pulling. This page switches to the tab when the pull is in.';
      line('Starting…');
      poll({ reloadWhenDone: true });
      return;
    }
    const ticked = pickedSlugs();
    if (!ticked.length) { $('setupMsg').textContent = 'Tick at least one singles event first.'; return; }
    $('pullFirst').disabled = true;
    pulling = true;
    const failed = (text) => { $('setupMsg').textContent = text; pulling = false; $('pullFirst').disabled = false; };
    const a = await post(tapi('events'), { ticked });
    if (!a.ok) { failed(a.body.error || 'Could not save the events.'); return; }
    if (!a.body.started) {
      const r = await post(tapi('refresh'));
      if (!r.ok && r.status !== 409) { failed(r.body.error || 'Could not start the pull.'); return; }
    }
    $('setupMsg').textContent = 'Pulling. This page switches to the tabs when the pull is in.';
    line('Pulling…');
    poll({ reloadWhenDone: true });
  });

  $('pickerSave').addEventListener('click', async () => {
    const r = await post(tapi('events'), { ticked: pickedSlugs() });
    if (!r.ok) { line(r.body.error || 'Not saved.', true); return; }
    if (r.body.started) { line('Saved. Pulling the players of the newly ticked event(s)…'); poll({ reloadWhenDone: true }); return; }
    if (r.body.queued) {
      // D2-1: another job is running; the pull is queued behind it and starts by itself.
      const names = r.body.addedNames.join(', ');
      line(`${names} ticked; pulling ${r.body.addedNames.length > 1 ? 'their' : 'its'} players after the current job.`);
      poll({ reloadWhenDone: true });
      return;
    }
    if (!info.pull) { line(`Saved ${r.body.ticked.length} event(s). Press Pull to fetch them.`); return; }
    location.reload();
  });

  // On a game tab app.js owns Refresh and its status line; elsewhere the header handles it here.
  function bindRefresh() {
    $('refresh').addEventListener('click', async () => {
      $('refresh').disabled = true;
      const r = await post(tapi('refresh'));
      $('refresh').disabled = false;
      if (!r.ok && r.status !== 409) { line(r.body.error || 'Could not start the refresh.', true); return; }
      line(r.status === 409 ? 'A refresh is already running.' : 'Pulling…');
      poll({ reloadWhenDone: active === 'setup' });
    });
  }

  async function lifecycle(action, extra) {
    const r = await post(tapi('lifecycle'), { action, ...extra });
    if (!r.ok) { line(r.body.error || 'Not done.', true); return null; }
    return r.body;
  }
  // Archive (Noah, 2026-10-30): the manual way to the done section, on every page, asks first.
  $('markDone').addEventListener('click', async () => {
    const name = ($('title') && $('title').textContent.trim()) || T;
    if (!window.confirm(`Archive "${name}"?\n\nIt moves to the done section of the tournaments list. Nothing is deleted, and "Mark live again" undoes it.`)) return;
    if (await lifecycle('mark-done')) { line('Archived: moved to the done section.'); refreshInfo(); }
  });
  $('unmarkDone').addEventListener('click', async () => { if (await lifecycle('unmark-done')) { line('Back to computed status.'); refreshInfo(); } });
  $('archive').addEventListener('click', async () => {
    if (await lifecycle('archive')) { line('Archiving standings…'); poll(); }
  });
  $('delete').addEventListener('click', async () => {
    const name = (info.tournament && info.tournament.name) || T;
    if (!window.confirm(`Delete all pulled data for ${name}?\n\nThis removes out/${T}/: the player pool, W-L, schedule, standings and pushes. Your tiers, notes and reviews (registry/tiers.csv) are kept. This cannot be undone.`)) return;
    if (await lifecycle('delete', { confirm: T })) location.href = '/';
  });

  // ---- Start ----------------------------------------------------------------------------------------
  (async function start() {
    let r;
    try { r = await fetch(tapi(''), { cache: 'no-store' }); } catch (err) { $('title').textContent = `Could not reach the app server (${err.message}).`; return; }
    if (!r.ok) { $('title').textContent = (await r.json().catch(() => ({}))).error || `Error ${r.status}`; return; }
    info = await r.json();
    const tab = choose();
    renderHeader();
    renderPicker();
    renderTabs();
    openTab(tab);
    syncPicker();
    // Amendment A5: a link for a tournament already here opens the picker; an event link's event is
    // ticked in it but not saved until Save events (or Pull, before the first pull).
    if (OPEN_PICKER && !isUpload()) {
      $('eventsBox').open = true;
      const pre = PRE && info.events.find((e) => e.slug === PRE);
      if (pre && info.pull) line(`${pre.name} is ticked below. Save events to pull its players.`);
      const first = pickBoxes().find((b) => b.value === PRE) || pickBoxes()[0];
      if (first) first.focus();
    }
    if (active !== 'game') {
      bindRefresh();
      const st = info.job;
      line(jobText(st), st && st.phase === 'error');
      if (st && (st.running || st.busy || st.queued)) poll({ reloadWhenDone: active === 'setup' });
    }
  }());
}());
