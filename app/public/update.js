/*
	app/public/update.js — the update status in the account bar, beside the profile, on every page
	(Noah, 2026-11-08: "on open, auto check for updates. at top bar by profile pic, will notify if up to
	date or if there's a new version to get. update gets new version, installs, relaunches.").

	Each page asks the app's server once (POST /api/update/check). The server asks GitHub once per
	launch and caches the answer (app/server.js), so moving between pages never asks again. While it
	checks the bar shows nothing new. Then:
	  up to date        a green "✓", titled and labelled "Up to date · v0.2.0" (quiet; a click checks again)
	  check failed      "v0.2.0", titled "Couldn't check for updates" (never an error)
	  newer, installed  "⚠️ Latest: v0.3.0" + Update (+ What's new). Two clicks, nothing out of sight
	                    (Amendment A10; Noah, 2026-12-06):
	                      Update              the server downloads and checks the installer; the bar shows
	                                          "Downloading v0.3.0…" with a progress bar; the app stays usable
	                      Install and restart "v0.3.0 is ready to install": the installer's own progress
	                                          window opens, the app closes, the installer reopens it
	                    The download belongs to the server, so every page shows the same progress.
	  newer, elsewhere  "⚠️ Latest: v0.3.0" + Download (a checkout, the portable ZIP, no key)
	  checkout          "v0.2.0 (dev)" when nothing newer exists
	Install and restart is disabled while a pull, schedule pull, archive or push runs (GET /api/update's
	busy, read every few seconds while an update is on offer); the server refuses then too. Downloading
	closes nothing, so Update is not held back.
*/
(function () {
	'use strict';
	if (window.UpdateBar) return;
	var H = { 'X-Seeding-App': '1', 'Content-Type': 'application/json' };
	var POLL_MS = 4000;
	var FAST_MS = 500;        // while downloading: the progress bar
	var BUSY_TITLE = 'Finish the current pull or push first';
	var st = null;            // the server's answer; null while checking
	var phase = 'idle';       // 'idle' | 'starting' (the download was asked for) | 'installing' | 'failed'
	var failReason = '';
	var pollSeq = 0, pollMs = 0;   // the pending read of GET /api/update: which one, and how soon
	var area, text, bar, pct, btn, retry, link;

	var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
	var v = function (x) { return 'v' + String(x || '').replace(/^v/i, ''); };

	function post(url, body) {
		return fetch(url, { method: 'POST', headers: H, body: JSON.stringify(body || {}) })
			.then(function (r) { return r.json().catch(function () { return {}; }).then(function (b) { return { ok: r.ok, status: r.status, body: b || {} }; }); })
			.catch(function (e) { return { ok: false, status: 0, body: { error: 'The app did not answer (' + e.message + ').' } }; });
	}

	function el(tag, id, cls) { var e = document.createElement(tag); e.id = id; if (cls) e.className = cls; return e; }

	// The status is a live region: it is only written when its words change, so a progress tick is not re-announced.
	function setText(s, title) { if (text.textContent !== s) text.textContent = s; text.title = title || ''; }

	function ready() { var d = st && st.download; return !!(d && d.state === 'ready' && d.version === st.latest); }
	function downloading() { var d = st && st.download; return phase === 'starting' || !!(d && d.state === 'downloading'); }
	var mb = function (n) { return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB'; };

	function render() {
		btn.hidden = true; retry.hidden = true; link.hidden = true; bar.hidden = true; pct.hidden = true;
		area.classList.toggle('available', false);
		if (!st) { area.hidden = true; return; }   // checking: nothing new
		area.hidden = false;
		var cur = v(st.current);
		var d = st.download;
		if (phase === 'installing' || st.updating) return setText('Installing… Seeding Ops closes, and reopens when it is done.');
		if (phase === 'failed' || (d && d.state === 'failed')) {
			setText('Update failed.', failReason || (d && d.error) || '');
			retry.hidden = false;
			if (st.releases_page) { link.href = st.releases_page; link.textContent = 'Release page'; link.hidden = false; }
			return;
		}
		if (st.ok === false) {   // no error shown: the version, which a click checks again (audit, final #1)
			text.title = '';
			text.innerHTML = '<button type="button" class="update-recheck">' + esc(cur + (st.dev ? ' (dev)' : '')) + '</button>';
			var again = text.querySelector('.update-recheck');
			again.title = "Couldn't check for updates. Click to try again.";
			again.addEventListener('click', recheck);
			return;
		}
		if (!st.available) {
			if (st.dev) return setText(cur + ' (dev)');
			// A green check (Noah, 2026-11-12); its label and hover say what it means and still re-check.
			text.title = '';
			var label = 'Up to date · ' + cur;
			text.innerHTML = '<button type="button" class="update-recheck update-ok" title="' + esc(label) + '" aria-label="' + esc(label + '. Check for updates again') + '">✓</button>';
			text.querySelector('.update-recheck').addEventListener('click', recheck);
			return;
		}
		area.classList.toggle('available', true);
		if (downloading()) {
			var got = (d && d.received) || 0, total = (d && d.total) || 0;
			setText('Downloading ' + v(st.latest) + '…');
			bar.hidden = false;
			if (total > 0) { bar.max = total; bar.value = Math.min(got, total); pct.textContent = Math.floor(100 * Math.min(got, total) / total) + '%'; }
			else { bar.removeAttribute('value'); pct.textContent = got ? mb(got) : ''; }   // size unknown: a moving bar and the amount so far
			pct.hidden = !pct.textContent;
			poll();
			return;
		}
		var isReady = ready();
		setText(isReady ? v(st.latest) + ' is ready to install' : '⚠️ Latest: ' + v(st.latest));
		if (st.releases_page) {
			link.href = st.releases_page;
			link.textContent = st.can_install ? "What's new" : 'Download';
			link.hidden = false;
		}
		if (st.can_install) {
			btn.hidden = false;
			btn.textContent = isReady ? 'Install and restart' : 'Update';
			// Downloading closes nothing; installing restarts the app, so it waits for a pull or push.
			btn.disabled = isReady && !!st.busy;
			btn.title = !isReady ? 'Download ' + v(st.latest)
				: st.busy ? BUSY_TITLE
				: 'Seeding Ops closes, installs ' + v(st.latest) + ' and reopens. Your tiers, tournaments and start.gg connection are kept.';
			poll();
		}
	}

	// The local part of the server's answer (GET /api/update, and what the download route returns).
	function merge(b) {
		if (!st || !b) return;
		st.busy = !!b.busy; st.updating = b.updating || null; st.download = b.download || null;
	}

	function take(res) {
		if (res.body && res.body.current) st = res.body;
		render();
	}

	function recheck() {
		var b = text.querySelector('.update-recheck');
		b.disabled = true;
		return post('/api/update/check', { force: true }).then(take);
	}

	// While an update is on offer or downloading: keep busy and the download's progress current
	// (GET /api/update is local, no GitHub). Twice a second while downloading, else every few seconds.
	// A read already due at least as soon is left alone; a slow one is replaced when a fast one is
	// needed, so the progress bar moves from the first half second.
	function poll() {
		var ms = downloading() ? FAST_MS : POLL_MS;
		if (pollMs && pollMs <= ms) return;
		var mine = ++pollSeq;
		pollMs = ms;
		setTimeout(function () {
			if (mine !== pollSeq) return;   // replaced by a sooner one
			pollMs = 0;
			if (phase === 'installing' || phase === 'failed' || !st || !st.available || !st.can_install) return;
			fetch('/api/update', { cache: 'no-store', headers: { 'X-Seeding-App': '1' } })
				.then(function (r) { return r.json(); })
				.then(function (b) { merge(b); render(); })
				.catch(function () { poll(); });
		}, ms);
	}

	// Step one: the server downloads and checks the installer. Nothing closes.
	function startDownload() {
		phase = 'starting'; failReason = '';
		if (st.download && st.download.state === 'failed') st.download = null;
		render();
		return post('/api/update/download', { version: st.latest }).then(function (res) {
			if (res.ok) { phase = 'idle'; merge(res.body); }
			else { phase = 'failed'; failReason = res.body.error || 'The update could not be downloaded.'; }
			render();
		});
	}

	// Step two: the installer opens in view, the app closes, the installer reopens it.
	function install() {
		phase = 'installing'; failReason = '';
		render();
		return post('/api/update/install', { version: st.latest }).then(function (res) {
			if (!res.ok) {
				phase = 'failed'; failReason = res.body.error || 'The update could not be installed.';
				// The download is gone or no longer genuine: Retry fetches it again.
				if (/^(gone|bad-signature|not-downloaded)$/.test(res.body.kind || '')) st.download = null;
			}
			render();
		});
	}

	function go() { if (btn.disabled) return null; return ready() ? install() : startDownload(); }

	function mount() {
		if (!(window.Account && window.Account.bar && window.Account.bar()) || area) return;
		area = el('span', 'updateArea', 'update');
		area.hidden = true;
		text = el('span', 'updateStatus', 'update-text');
		text.setAttribute('role', 'status');
		text.setAttribute('aria-live', 'polite');
		text.setAttribute('aria-atomic', 'true');
		bar = el('progress', 'updateProgress', 'update-progress');
		bar.setAttribute('aria-label', 'Update download');
		bar.hidden = true;
		pct = el('span', 'updatePct', 'update-pct');
		pct.setAttribute('aria-hidden', 'true');
		pct.hidden = true;
		btn = el('button', 'updateBtn', 'update-go');
		btn.type = 'button'; btn.textContent = 'Update'; btn.hidden = true;
		retry = el('button', 'updateRetry', 'update-retry');
		retry.type = 'button'; retry.textContent = 'Retry'; retry.hidden = true;
		link = el('a', 'updateLink', 'update-link');
		link.target = '_blank'; link.rel = 'noopener'; link.hidden = true;
		[text, bar, pct, btn, retry, link].forEach(function (e) { area.appendChild(e); });
		var home = window.Account.bar();
		home.insertBefore(area, home.querySelector('.theme-switch'));   // the theme switch stays last, at the right

		btn.addEventListener('click', go);
		// Retry repeats the step that failed: install when the download is still good, else download.
		retry.addEventListener('click', function () { phase = 'idle'; return ready() ? install() : startDownload(); });

		return post('/api/update/check').then(take);
	}

	window.UpdateBar = { state: function () { return st; } };
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
