'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function loadTracView(electron) {
	const originalLoad = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === 'electron') return electron;
		return originalLoad.call(this, request, parent, isMain);
	};
	try {
		delete require.cache[require.resolve('../../src/trac-view.js')];
		return require('../../src/trac-view.js');
	} finally {
		Module._load = originalLoad;
	}
}

test('openAndScrape: a navigation that never finishes still reaches the ready timeout (issue #327)', async () => {
	let destroyed = false;
	class BrowserWindowStub {
		constructor() {
			this.webContents = {
				setWindowOpenHandler() {},
				on() {},
				executeJavaScript() { return Promise.resolve(false); }
			};
		}
		loadURL() { return new Promise(() => {}); }
		isDestroyed() { return destroyed; }
		destroy() { destroyed = true; }
		show() {}
	}

	const electron = {
		BrowserWindow: BrowserWindowStub,
		session: { fromPartition: () => ({ setUserAgent() {} }) }
	};
	const { openAndScrape } = loadTracView(electron);
	const harnessTimeout = new Promise((resolve) => {
		setTimeout(() => resolve({ status: 'test-harness-timeout' }), 50);
	});

	const result = await Promise.race([
		openAndScrape(56320, { readyTimeoutMs: 5 }),
		harnessTimeout
	]);

	assert.equal(result.status, 'challenge-timeout');
	assert.equal(destroyed, true, 'the hidden Trac window is cleaned up after timing out');
});

// The window and poll are shared with the ticket finder (#745). What the
// attachments read gets from them has to stay its own: the ticket page's
// title and #ticket probe, and an empty list, never a missing one, on every
// outcome that is not a read — main spreads it to the renderer as it is.
test('openAndScrape: a read that does not reach the ticket still answers an empty list, and waited for #ticket', async () => {
	// The ticket never appears: the deadline passes; the user closes the window
	// after one probe; or the page fails to load.
	const cases = [
		{ expected: 'challenge-timeout', readyTimeoutMs: 50, closeAfterProbe: false, load: () => Promise.resolve() },
		{ expected: 'closed', readyTimeoutMs: 60_000, closeAfterProbe: true, load: () => Promise.resolve() },
		{ expected: 'error', readyTimeoutMs: 60_000, closeAfterProbe: false, load: () => Promise.reject(new Error('net::ERR_FAILED')) }
	];
	for (const { expected, readyTimeoutMs, closeAfterProbe, load } of cases) {
		const made = [];
		const probes = [];
		let destroyed = false;
		class BrowserWindowStub {
			constructor(options) {
				made.push(options);
				this.webContents = {
					setWindowOpenHandler() {},
					on() {},
					executeJavaScript(code) {
						probes.push(code);
						if (closeAfterProbe) destroyed = true;
						return Promise.resolve(false);
					}
				};
			}
			loadURL() { return load(); }
			isDestroyed() { return destroyed; }
			destroy() { destroyed = true; }
			show() {}
		}
		const { openAndScrape } = loadTracView({ BrowserWindow: BrowserWindowStub, session: { fromPartition: () => ({ setUserAgent() {} }) } });

		const result = await openAndScrape(56320, { readyTimeoutMs, hidden: true });

		assert.equal(result.status, expected);
		assert.deepEqual(result.items, [], `${expected}: an empty list`);
		assert.equal(made[0].title, 'Trac #56320');
		assert.equal(destroyed, true);
		for (const code of probes) assert.equal(code, '!!document.querySelector("#ticket")');
		if (expected !== 'error') assert.ok(probes.length > 0, `${expected}: the ticket was probed for`);
	}
});

test('fetchAttachment: a refused download is said in the locale main applied (#628)', async (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => removeFilter('i18n.gettext', 'test/pseudo-locale'));

	// Trac's answer stands in for the network, as the window does above.
	const originalLoad = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === './github-prs') return { httpGet: async () => ({ status: 403, body: '' }) };
		return originalLoad.call(this, request, parent, isMain);
	};
	let fetchAttachment;
	try {
		({ fetchAttachment } = loadTracView({ BrowserWindow: class {}, session: {} }));
	} finally {
		Module._load = originalLoad;
	}

	const result = await fetchAttachment('https://core.trac.wordpress.org/raw-attachment/ticket/1/a.diff');
	assert.equal(result.ok, false);
	assert.equal(result.error, pseudoLocalize('Trac returned %s — try opening the ticket again to pass the check.').replace('%s', '403'));
});

// The window is shown when Trac's check needs a click, and where Trac's page
// does not paint it is the colour it was made with: the app's theme (#560),
// which main holds and passes, not white on a dark desktop; the light theme's
// where main passes nothing. A deadline of now skips the poll.
test('openAndScrape: the Trac window is made in the colour of the app\'s theme', async () => {
	const { DARK_BACKGROUND, LIGHT_BACKGROUND } = require('../../src/theme.cjs');
	for (const [given, colour] of [[DARK_BACKGROUND, DARK_BACKGROUND], ['#102030', '#102030'], [undefined, LIGHT_BACKGROUND]]) {
		const made = [];
		class BrowserWindowStub {
			constructor(options) {
				made.push(options);
				this.webContents = {
					setWindowOpenHandler() {},
					on() {},
					executeJavaScript() { return Promise.resolve(false); }
				};
			}
			loadURL() { return Promise.resolve(); }
			isDestroyed() { return false; }
			destroy() {}
			show() {}
		}
		const electron = {
			BrowserWindow: BrowserWindowStub,
			session: { fromPartition: () => ({ setUserAgent() {} }) }
		};
		const { openAndScrape } = loadTracView(electron);

		await openAndScrape(56320, { readyTimeoutMs: 0, backgroundColor: given });

		assert.equal(made.length, 1);
		assert.equal(made[0].backgroundColor, colour, `given: ${given}`);
	}
});

// A journey that links a ticket reaches the real Trac, whose check is the page
// that shows the window. In a hidden e2e run (TOOLKIT_HIDE_WINDOWS) that window
// would take the focus from whoever is at the machine, so it stays hidden.
test('openAndScrape: Trac\'s check shows the window, except in a hidden e2e run', async () => {
	for (const hidden of [false, true]) {
		let shows = 0;
		let destroyed = false;
		// One poll that finds the check and not the ticket, then one that finds
		// the ticket, then empty scrapes: the stub ends the loop, so no deadline
		// decides whether the window was reached at all.
		const answers = [false, true];
		class BrowserWindowStub {
			constructor() {
				this.webContents = {
					setWindowOpenHandler() {},
					on() {},
					executeJavaScript() {
						return Promise.resolve(answers.length ? answers.shift() : '');
					}
				};
			}
			loadURL() { return Promise.resolve(); }
			isDestroyed() { return destroyed; }
			destroy() { destroyed = true; }
			show() { shows++; }
		}
		const electron = {
			BrowserWindow: BrowserWindowStub,
			session: { fromPartition: () => ({ setUserAgent() {} }) }
		};
		const { openAndScrape } = loadTracView(electron);

		const result = await openAndScrape(56320, { readyTimeoutMs: 60_000, hidden });

		assert.equal(result.status, 'no-attachments');
		assert.equal(answers.length, 0, 'the check was found, then the ticket');
		assert.equal(shows, hidden ? 0 : 1, `hidden: ${hidden}`);
	}
});

// --- the ticket finder's lists (#745) ----------------------------------------

const { queryUrl, queryPageUrl } = require('../../src/trac-query.cjs');

const CSV = '\uFEFFid,summary,status,owner,type,component,keywords,milestone,changetime\r\n61234,A ticket,new,,defect (bug),General,good-first-bug,,2026-11-20T14:03:12Z\r\n';
const CHALLENGE = '<!DOCTYPE html><html><body>Checking your browser…</body></html>';

// An Electron double whose window is never expected: any construction fails
// the test, so "no window opened" is asserted rather than assumed.
const NO_WINDOW = {
	BrowserWindow: class { constructor() { throw new Error('no window should open'); } },
	session: { fromPartition: () => ({ setUserAgent() {} }) }
};

/**
 * Trac's answers in order, as the injected request; records each call.
 *
 * @param {Array<{status: number, body: string}>} answers
 * @return {{httpGet: Function, calls: Array}}
 */
function tracAnswers(answers) {
	const calls = [];
	const httpGet = async (...args) => {
		calls.push(args);
		if (!answers.length) throw new Error('more requests than the test expected');
		return answers.shift();
	};
	return { httpGet, calls };
}

/**
 * An injected challenge step that records its calls and answers `status`.
 *
 * @param {string} status
 * @return {{passChallenge: Function, calls: Array}}
 */
function challengeAnswering(status) {
	const calls = [];
	return { calls, passChallenge: async (...args) => { calls.push(args); return { status }; } };
}

test('fetchTicketList: a CSV on the first request is the list, with no window opened', async () => {
	const { fetchTicketList } = loadTracView(NO_WINDOW);
	const trac = tracAnswers([{ status: 200, body: CSV }]);
	const challenge = challengeAnswering('ready');

	const result = await fetchTicketList('good-first-bug', { httpGet: trac.httpGet, passChallenge: challenge.passChallenge });

	assert.equal(result.status, 'ok');
	assert.deepEqual(result.tickets.map((t) => t.id), [61234]);
	assert.equal(challenge.calls.length, 0);
	assert.deepEqual(trac.calls, [[queryUrl('good-first-bug'), { Accept: 'text/csv' }, { partition: 'persist:trac', useSessionCookies: true }]], 'through the session that passes the challenge');
});

test('fetchTicketList: the challenge page, then a CSV, is the list after exactly one challenge on the results page', async () => {
	const { fetchTicketList } = loadTracView(NO_WINDOW);
	const trac = tracAnswers([{ status: 200, body: CHALLENGE }, { status: 200, body: CSV }]);
	const challenge = challengeAnswering('ready');

	const result = await fetchTicketList('needs-testing', { httpGet: trac.httpGet, passChallenge: challenge.passChallenge, hidden: true, backgroundColor: '#102030' });

	assert.equal(result.status, 'ok');
	assert.equal(result.tickets.length, 1);
	assert.equal(trac.calls.length, 2);
	assert.equal(challenge.calls.length, 1);
	const [pageUrl, readySelector, , deps] = challenge.calls[0];
	assert.equal(pageUrl, queryPageUrl('needs-testing'), 'the HTML query, not the CSV download');
	assert.equal(readySelector, 'form#query');
	assert.equal(deps.hidden, true);
	assert.equal(deps.backgroundColor, '#102030');
});

test('fetchTicketList: a refusal that is not a 200 also opens the challenge', async () => {
	const { fetchTicketList } = loadTracView(NO_WINDOW);
	const trac = tracAnswers([{ status: 403, body: CHALLENGE }, { status: 200, body: CSV }]);
	const challenge = challengeAnswering('ready');

	const result = await fetchTicketList('needs-patch', { httpGet: trac.httpGet, passChallenge: challenge.passChallenge });

	assert.equal(result.status, 'ok');
	assert.equal(challenge.calls.length, 1);
});

test('fetchTicketList: the challenge page twice is an error after one retry, not a loop', async () => {
	const { fetchTicketList } = loadTracView(NO_WINDOW);
	const trac = tracAnswers([{ status: 200, body: CHALLENGE }, { status: 200, body: CHALLENGE }]);
	const challenge = challengeAnswering('ready');

	const result = await fetchTicketList('good-first-bug', { httpGet: trac.httpGet, passChallenge: challenge.passChallenge });

	assert.equal(result.status, 'error');
	assert.deepEqual(result.tickets, []);
	assert.ok(result.error);
	assert.equal(challenge.calls.length, 1);
	assert.equal(trac.calls.length, 2);
});

test('fetchTicketList: a challenge that times out, or that the user closes, is said, with no second request', async () => {
	for (const status of ['challenge-timeout', 'closed']) {
		const { fetchTicketList } = loadTracView(NO_WINDOW);
		const trac = tracAnswers([{ status: 200, body: CHALLENGE }]);

		const result = await fetchTicketList('good-first-bug', { httpGet: trac.httpGet, passChallenge: challengeAnswering(status).passChallenge });

		assert.deepEqual(result, { status, tickets: [] });
		assert.equal(trac.calls.length, 1, status);
	}
});

test('fetchTicketList: an unknown tab is an error without any request or window', async () => {
	const { fetchTicketList } = loadTracView(NO_WINDOW);
	for (const view of [undefined, '', 'close', 'good-first-bug&owner=x', { toString: () => 'needs-patch' }]) {
		const trac = tracAnswers([]);
		const challenge = challengeAnswering('ready');

		const result = await fetchTicketList(view, { httpGet: trac.httpGet, passChallenge: challenge.passChallenge });

		assert.equal(result.status, 'error');
		assert.deepEqual(result.tickets, []);
		assert.ok(result.error);
		assert.equal(trac.calls.length, 0);
		assert.equal(challenge.calls.length, 0);
	}
});

test('fetchTicketList: a request that fails outright is an error, without opening the challenge', async () => {
	const { fetchTicketList } = loadTracView(NO_WINDOW);
	const challenge = challengeAnswering('ready');

	const result = await fetchTicketList('good-first-bug', {
		httpGet: async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); },
		passChallenge: challenge.passChallenge
	});

	assert.deepEqual(result, { status: 'error', tickets: [], error: 'net::ERR_INTERNET_DISCONNECTED' });
	assert.equal(challenge.calls.length, 0);
});

// The real window this time, not an injected challenge: the pinned, sandboxed
// window opens on the results page, and is destroyed whether the challenge
// passes or runs out of time.
test('fetchTicketList: the challenge window is pinned, opens the results page, and is always destroyed', async () => {
	for (const expected of ['ok', 'challenge-timeout']) {
		const probes = expected === 'ok' ? [true] : [];
		const made = [];
		const loaded = [];
		const pinned = [];
		let destroyed = false;
		class BrowserWindowStub {
			constructor(options) {
				made.push(options);
				this.webContents = {
					setWindowOpenHandler(handler) { pinned.push(handler().action); },
					on(event) { pinned.push(event); },
					executeJavaScript(code) {
						assert.equal(code, '!!document.querySelector("form#query")');
						return Promise.resolve(probes.length ? probes.shift() : false);
					}
				};
			}
			loadURL(url) { loaded.push(url); return Promise.resolve(); }
			isDestroyed() { return destroyed; }
			destroy() { destroyed = true; }
			show() {}
		}
		const { fetchTicketList } = loadTracView({ BrowserWindow: BrowserWindowStub, session: { fromPartition: () => ({ setUserAgent() {} }) } });
		const trac = tracAnswers(expected === 'ok'
			? [{ status: 200, body: CHALLENGE }, { status: 200, body: CSV }]
			: [{ status: 200, body: CHALLENGE }]);

		const result = await fetchTicketList('good-first-bug', { httpGet: trac.httpGet, readyTimeoutMs: expected === 'ok' ? 60_000 : 0, hidden: true });

		assert.equal(result.status, expected);
		assert.equal(destroyed, true, `destroyed after ${expected}`);
		assert.deepEqual(loaded, [queryPageUrl('good-first-bug')]);
		assert.equal(made.length, 1);
		assert.equal(made[0].webPreferences.sandbox, true);
		assert.equal(made[0].webPreferences.contextIsolation, true);
		assert.equal(made[0].webPreferences.nodeIntegration, false);
		assert.equal(made[0].webPreferences.partition, 'persist:trac');
		assert.equal(made[0].webPreferences.preload, undefined);
		assert.deepEqual(pinned, ['deny', 'will-navigate', 'will-redirect']);
	}
});
