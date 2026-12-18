'use strict';

/**
 * The embedded Trac ticket view (issue #109 / #11).
 *
 * Trac answers non-browser clients with a proof-of-work interstitial, so the
 * only way to read a ticket's attachment list is a real Chromium window where
 * the user clears the challenge once. This opens such a window, waits for the
 * real ticket page, scrapes the `#attachments` block, and closes — the window
 * is a means, not the UI. The scraped list is parsed by the pure
 * trac-attachments.cjs module and shown natively in the app.
 *
 * The ticket finder's lists (#745) ride the same window differently: they are
 * a CSV download through the session, and the window opens only when Trac
 * answers that download with its challenge, to earn the session its cookie.
 *
 * Security: the window renders remote, untrusted content, so it gets no preload
 * (the page cannot reach the app), runs sandboxed with context isolation, and
 * is pinned to core.trac.wordpress.org. What crosses back is read by the main
 * process and treated as untrusted: the `#attachments` and `#ticket` HTML,
 * via executeJavaScript, each parsed by its own pure module; and the finder's
 * query CSV, downloaded through the session and parsed in trac-query.cjs,
 * where a body that is not a ticket CSV is refused. A downloaded attachment
 * is likewise untrusted and flows through the same apply engine (#11), which
 * defends against path traversal.
 */

const { BrowserWindow, session } = require('electron');
const { __, sprintf } = require('@wordpress/i18n');
const { LIGHT_BACKGROUND } = require('./theme.cjs');
const { parseAttachments, secureTracUrl } = require('./trac-attachments.cjs');
const { parseTicketInfo } = require('./trac-ticket-info.cjs');
const { queryUrl, browseUrl, parseTicketCsv } = require('./trac-query.cjs');
const { httpGet } = require('./github-prs');

const TRAC_HOST = 'core.trac.wordpress.org';
const TRAC_PARTITION = 'persist:trac';
const USER_AGENT = 'WordPress-Contributor-Toolkit (+https://github.com/WordPress/contributor-toolkit)';
// How long to wait for the real Trac page (a ticket, or a query's results)
// to appear. The hashcash runs
// automatically in a few seconds; the extra headroom covers the escalated
// "I am human" checkbox, which needs a human click.
const READY_TIMEOUT_MS = 90000;
const POLL_MS = 800;

/**
 * Whether a promise resolves before an absolute deadline. Rejections remain
 * rejections so the caller can report navigation failures separately from a
 * page that simply never finishes loading.
 *
 * @param {Promise} promise
 * @param {number}  deadline Unix time in milliseconds.
 * @return {Promise<boolean>}
 */
function resolvesBy(promise, deadline) {
	let timer;
	return Promise.race([
		Promise.resolve(promise).then(() => true),
		new Promise((resolve) => {
			timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
		})
	]).finally(() => clearTimeout(timer));
}

function ticketUrl(id) {
	return `https://${TRAC_HOST}/ticket/${id}`;
}

/**
 * Locks a window's webContents to the Trac host: no popups, no navigating away.
 *
 * @param {import('electron').WebContents} wc
 */
function pinToTrac(wc) {
	wc.setWindowOpenHandler(() => ({ action: 'deny' }));
	const stayOnTrac = (event, url) => {
		// Pinned to the exact https Trac origin, not just the host: a redirect or
		// <meta refresh> to http://core.trac.wordpress.org would otherwise keep
		// this window — and its session cookie — on a plaintext origin.
		if (!secureTracUrl(url)) event.preventDefault();
	};
	// will-navigate covers link clicks and script navigation; will-redirect
	// covers HTTP 3xx and <meta refresh>, which do not fire will-navigate and
	// would otherwise move this pinned window off the Trac origin.
	wc.on('will-navigate', stayOnTrac);
	wc.on('will-redirect', stayOnTrac);
}

/**
 * Opens a Trac page in a hidden, pinned window and waits until the real page
 * is there, showing the window only if the challenge needs the user. Shared by
 * every read that has to pass Trac's proof-of-work: the challenge sets the
 * session cookie on `persist:trac`, so a request made afterwards through that
 * session gets the real answer.
 *
 * @param {string}   url           A Trac page; the caller has built it from a known shape.
 * @param {string}   readySelector An element the real page has and the challenge page does not.
 * @param {string}   title         The window's title, if it has to be shown.
 * @param {Object}   [deps]        As openAndScrape's.
 * @param {Function} [whenReady]   Reads the ready page; given the window, its result is returned.
 * @return {Promise<Object>} `{status: 'ready'}` or whenReady's result once the page is there; otherwise `{status: 'challenge-timeout' | 'closed' | 'error', error?}`.
 */
async function passChallenge(url, readySelector, title, deps = {}, whenReady = async () => ({ status: 'ready' })) {
	const readyTimeoutMs = Number.isFinite(deps.readyTimeoutMs) ? Math.max(0, deps.readyTimeoutMs) : READY_TIMEOUT_MS;

	const tracSession = session.fromPartition(TRAC_PARTITION);
	const win = new BrowserWindow({
		width: 1000,
		height: 800,
		show: false,
		title,
		// In the app's theme (#560), so the frame is not white where Trac's
		// page does not paint; Trac's own page is Trac's.
		backgroundColor: deps.backgroundColor || LIGHT_BACKGROUND,
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			partition: TRAC_PARTITION
		}
	});
	pinToTrac(win.webContents);
	// A persistent User-Agent that identifies the app, on this session only.
	tracSession.setUserAgent(USER_AGENT);

	let shown = false;
	const showOnce = () => {
		// Once the challenge needs interaction, the window has to be visible,
		// except in a hidden e2e run, where showing it would take the focus.
		if (!shown && !deps.hidden && !win.isDestroyed()) { shown = true; win.show(); }
	};

	try {
		// The deadline covers navigation as well as the challenge poll. Electron's
		// loadURL promise resolves only after the page finishes loading, so putting
		// the deadline after this await left a stalled navigation spinning forever
		// (#327).
		const deadline = Date.now() + readyTimeoutMs;
		const loaded = await resolvesBy(win.loadURL(url), deadline);
		if (!loaded) return { status: 'challenge-timeout' };

		// Poll until the real page is present. The challenge page lacks the
		// ready element; when the hashcash (or the user) clears it, Trac
		// reloads to the real page and the element appears.
		const probe = `!!document.querySelector(${JSON.stringify(readySelector)})`;
		let ready = false;
		while (Date.now() < deadline) {
			if (win.isDestroyed()) return { status: 'closed' };
			const found = await win.webContents.executeJavaScript(probe).catch(() => false);
			if (found) { ready = true; break; }
			showOnce();
			await new Promise((r) => setTimeout(r, POLL_MS));
		}

		if (!ready) return { status: 'challenge-timeout' };
		return await whenReady(win);
	} catch (e) {
		return { status: 'error', error: String(e && e.message ? e.message : e) };
	} finally {
		if (!win.isDestroyed()) win.destroy();
	}
}

/**
 * Opens the ticket, waits for the real page (showing the window only if the
 * challenge needs the user), scrapes the attachment list, and closes.
 *
 * @param {number|string} ticketId
 * @param {Object}        [deps]
 * @param {number}        [deps.readyTimeoutMs]  Override for tests.
 * @param {string}        [deps.backgroundColor] The colour of the app's theme (#560), which main holds.
 * @param {boolean}       [deps.hidden]          A hidden e2e run (TOOLKIT_HIDE_WINDOWS): the window is never shown.
 * @return {Promise<{status: string, items: Array, error?: string}>}
 */
async function openAndScrape(ticketId, deps = {}) {
	const id = String(ticketId).replace(/[^0-9]/g, '');
	if (!id) return { status: 'error', items: [], error: 'No ticket number' };

	// The challenge page has no #ticket; the real ticket page does.
	const result = await passChallenge(ticketUrl(id), '#ticket', `Trac #${id}`, deps, async (win) => {
		const html = await win.webContents
			.executeJavaScript('(document.querySelector("#attachments") || {}).outerHTML || ""')
			.catch(() => '');
		const items = parseAttachments(html, id);
		// The ticket's own facts ride the same visit (#292): the page is already
		// loaded and the challenge already cleared, so reading them costs
		// nothing. The description is cut before the HTML crosses out of the
		// page — it is the bulk of the block and nothing in it is parsed.
		const ticketHtml = await win.webContents
			.executeJavaScript(`(() => {
				const t = document.querySelector('#ticket');
				if (!t) return '';
				const copy = t.cloneNode(true);
				for (const el of copy.querySelectorAll('.description, form, script')) el.remove();
				return copy.outerHTML;
			})()`)
			.catch(() => '');
		const ticket = parseTicketInfo(ticketHtml);
		return { status: items.length ? 'ok' : 'no-attachments', items, ticket };
	});
	return { items: [], ...result };
}

// What tells Trac's query results page from its challenge page: the query
// form, which the results page has whether or not the query found anything.
const QUERY_READY_SELECTOR = 'form#query';

/**
 * Fetches one ticket finder tab (#745): Trac's CSV export of the tab's query,
 * through the session that passed the proof-of-work. When Trac answers with
 * its challenge instead, the challenge is passed once in the hidden window,
 * on the same query's results page, and the CSV asked for once more.
 *
 * Never throws: every outcome is a status the finder can show.
 *
 * @param {string}   view                 One of TICKET_VIEWS.
 * @param {Object}   [deps]               As openAndScrape's, plus test doubles.
 * @param {Function} [deps.httpGet]       The request, for tests.
 * @param {Function} [deps.passChallenge] The challenge window, for tests.
 * @return {Promise<{status: 'ok'|'challenge-timeout'|'closed'|'error', tickets: Array, error?: string}>}
 */
async function fetchTicketList(view, deps = {}) {
	const url = queryUrl(view);
	if (!url) return { status: 'error', tickets: [], error: __('Unknown ticket list.') };
	const get = deps.httpGet || httpGet;
	const challenge = deps.passChallenge || passChallenge;

	// Null when Trac sent anything but the ticket CSV: its challenge page,
	// or a status that is not 200.
	const readCsv = async () => {
		const res = await get(url, { Accept: 'text/csv' }, { partition: TRAC_PARTITION, useSessionCookies: true });
		return res.status === 200 ? parseTicketCsv(res.body) : null;
	};

	try {
		const first = await readCsv();
		if (first) return { status: 'ok', tickets: first };

		const passed = await challenge(browseUrl(view), QUERY_READY_SELECTOR, 'Trac', deps);
		if (passed.status !== 'ready') return { tickets: [], ...passed };

		// Once only: a second refusal after a passed challenge is not one
		// another window would fix, and looping would keep opening windows.
		const second = await readCsv();
		if (second) return { status: 'ok', tickets: second };
		return { status: 'error', tickets: [], error: __('Trac did not send the ticket list. Try again in a moment.') };
	} catch (e) {
		// httpGet rejects only when the request itself failed: offline, or a
		// timeout. No window would help with that.
		return { status: 'error', tickets: [], error: String(e && e.message ? e.message : e) };
	}
}

/**
 * Downloads one attachment through the challenge-passing session, so its cookie
 * authorises the request.
 *
 * @param {string} url A raw-attachment URL on the Trac host.
 * @return {Promise<{ok: true, text: string}|{ok: false, error: string}>}
 */
async function fetchAttachment(url) {
	// Validate to the exact https Trac origin and send the normalized address,
	// not the caller's string: the request rides the session cookie, so the URL
	// fetched has to be the one that passed the check.
	const safe = secureTracUrl(url);
	if (!safe) return { ok: false, error: __('Only https core.trac.wordpress.org attachments are allowed') };

	let res;
	try {
		res = await httpGet(safe, { Accept: 'text/plain' }, { partition: TRAC_PARTITION, useSessionCookies: true });
	} catch (e) {
		return { ok: false, error: String(e && e.message ? e.message : e) };
	}
	if (res.status !== 200) {
		// translators: %s: an HTTP status code, such as 403.
		return { ok: false, error: sprintf(__('Trac returned %s — try opening the ticket again to pass the check.'), res.status) };
	}
	return { ok: true, text: res.body };
}

module.exports = { openAndScrape, fetchAttachment, fetchTicketList, ticketUrl };
