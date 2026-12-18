// What the page says about a site's two processes, the development server and
// the build watch (#557): the words on the header's two buttons and on the two
// sections of the details, and whether each can be pressed.
//
// One place for both, because the header and the details show the same two
// processes and must never disagree about them.
'use strict';

const { __, _x, sprintf } = require('@wordpress/i18n');
const { adminUrl, adminerUrl } = require('./site-urls.cjs');
const { formatElapsed } = require('./dev-server-command.cjs');

/**
 * The development server.
 *
 * `status` is the word for the status icon: `online` when the server has an address,
 * `busy` while it is starting, `offline` otherwise. `label` says the same in
 * words, for a pointer over the header's button. `action` is what pressing
 * does, as the name of the details' button, and `short` is the word that
 * button shows; `toggle` is what pressing does in the words the header's
 * button shows (#741), and `name` the one word it shows in their place when
 * the header is short of room, which says which process the button is for.
 * The toggle contains the name, so that a person who says the word on screen
 * to voice control reaches the button (WCAG 2.5.3).
 *
 * While the server starts, the button cancels the start (#723). With Xdebug
 * a start can be paused on a breakpoint in the editor, and the time limit
 * would otherwise be the only way out (#507). It is named apart from Stop:
 * a press is never a second start (#488), and nothing that waits for a
 * running server's Stop takes a starting one for it. `pending` asks for a
 * button to be drawn as busy. An update of trunk holds everything
 * (`disabled`), and a build running on its own holds the start: the server
 * would serve the build/ it is still writing (#503).
 *
 * A server that went by itself, or could not start, is `failed` until it is
 * started again, and `detail` is the sentence the details say of it: what
 * happened, and that its last lines are in the Logs. The lines are in the
 * logs' Server tab and nowhere on the page, and the logs do not come up by
 * themselves over a terminal or a mail list that is in use (tray.cjs), so
 * this sentence is what keeps the button from being one that did nothing.
 * `detail` is '' the rest of the time.
 *
 * @param {Object}  root0
 * @param {boolean} [root0.active]     The server is running or starting.
 * @param {boolean} [root0.starting]   It is starting and has no address yet.
 * @param {boolean} [root0.isUpdating] An update of trunk is under way.
 * @param {boolean} [root0.building]   A build holds the starts (buildHoldsStarts).
 * @param {string}  [root0.failure]    'stopped' for a server that went by itself, 'start' for one that could not start, '' otherwise.
 * @return {{status: string, label: string, action: string, short: string, toggle: string, name: string, pending: boolean, disabled: boolean, detail: string}}
 */
function serverProcess({ active = false, starting = false, isUpdating = false, building = false, failure = '' } = {}) {
	if (starting) {
		return { status: 'busy', label: __('Server starting…'), action: __('Cancel the development server start'), short: __('Cancel'), toggle: __('Cancel server start'), name: __('Server'), pending: false, disabled: isUpdating, detail: '' };
	}
	if (active) {
		return { status: 'online', label: __('Server running'), action: __('Stop development server'), short: __('Stop'), toggle: __('Stop server'), name: __('Server'), pending: false, disabled: isUpdating, detail: '' };
	}
	const stopped = { label: __('Server stopped'), action: __('Start development server'), short: __('Start'), toggle: __('Start server'), name: __('Server'), pending: false, disabled: isUpdating || building };
	if (failure === 'stopped') {
		return { status: 'failed', ...stopped, detail: __('The development server stopped by itself. Its last lines are in the Logs.') };
	}
	if (failure === 'start') {
		return { status: 'failed', ...stopped, detail: __('The development server could not start. Its last lines are in the Logs.') };
	}
	return { status: 'offline', ...stopped, detail: '' };
}

/**
 * The build watch.
 *
 * It is `online` while it is watching, and `busy` while it builds before it
 * can watch, while it compiles a change, and while a chain has paused it and
 * will bring it back. A watch that ended without being asked to is `failed`,
 * whatever it ended with, and says what is known: the code, when it gave
 * one. So is a watch that was never started because the build before it
 * failed, and that is said as what it is, not as a watch that ended.
 *
 * It can be stopped whenever it is building or watching, and started the rest
 * of the time; paused, the button offers to start it, as it always has. An
 * update of trunk holds the button, except when the update is itself waiting
 * for the watch to be ready (#507): stopping the watch is then the one way
 * out of a watch that never gets there. A build running on its own holds the
 * start, since npm run dev would run over the build/ it writes (#503).
 *
 * `detail` is a sentence for the details, or '' when there is nothing to add
 * to the label.
 *
 * @param {Object}  root0
 * @param {string}  [root0.state]                'idle', 'building', 'watching', 'paused' or 'exited'.
 * @param {boolean} [root0.compiling]            Watching, and compiling a change now.
 * @param {number}  [root0.exitCode]             What an exited watch ended with.
 * @param {string}  [root0.exitOf]               'watch', or 'build' when it was the build before the watch that ended.
 * @param {boolean} [root0.isUpdating]           An update of trunk is under way.
 * @param {boolean} [root0.updateWaitingOnWatch] And it is waiting for this watch.
 * @param {boolean} [root0.building]             A build holds the starts (buildHoldsStarts).
 * @param {string}  [root0.sourceDir]            What the watch compiles, such as `src/`.
 * @return {{status: string, label: string, action: string, short: string, toggle: string, name: string, disabled: boolean, detail: string}}
 */
function watchProcess({ state = 'idle', compiling = false, exitCode = null, exitOf = 'watch', isUpdating = false, updateWaitingOnWatch = false, building = false, sourceDir = '' } = {}) {
	const running = state === 'watching' || state === 'building';
	const press = running
		? { action: __('Stop build watch'), short: __('Stop'), toggle: __('Stop build'), name: _x('Build', 'the build watch, a noun') }
		: { action: __('Start build watch'), short: __('Start'), toggle: __('Start build'), name: _x('Build', 'the build watch, a noun') };
	const disabled = (isUpdating && !updateWaitingOnWatch) || (building && !running);
	// translators: %s: a folder of the checkout, such as src/.
	const watching = sourceDir ? sprintf(__('Edits in %s are compiled as they are saved.'), sourceDir) : '';
	if (state === 'watching') {
		return compiling
			? { status: 'busy', label: __('Build compiling'), ...press, disabled, detail: watching }
			: { status: 'online', label: __('Build watching'), ...press, disabled, detail: watching };
	}
	if (state === 'building') {
		return { status: 'busy', label: __('Build building'), ...press, disabled, detail: __('Building the site before watching it.') };
	}
	if (state === 'paused') {
		return { status: 'busy', label: __('Build paused'), ...press, disabled, detail: __('Paused while another operation builds the site. It comes back by itself.') };
	}
	if (state === 'exited') {
		// The hook says 'exited' only of an end nobody asked for: a watch or
		// a build that was stopped is 'idle', and a watch that was paused is
		// 'paused'.
		const coded = Number.isFinite(exitCode);
		let detail = __('The build watch ended by itself. Its last lines are in the Logs.');
		if (exitOf === 'build' && coded) {
			// translators: %d: the exit code of a process, a number.
			detail = sprintf(__('The build that has to finish before the watch can start failed, with exit code %d, so the watch was not started. Its last lines are in the Logs.'), exitCode);
		} else if (exitOf === 'build') {
			detail = __('The build that has to finish before the watch can start failed, so the watch was not started. Its last lines are in the Logs.');
		} else if (coded && exitCode !== 0) {
			// translators: %d: the exit code of a process, a number.
			detail = sprintf(__('The build watch ended by itself, with exit code %d. Its last lines are in the Logs.'), exitCode);
		}
		return { status: 'failed', label: __('Build stopped'), ...press, disabled, detail };
	}
	return { status: 'offline', label: __('Build stopped'), ...press, disabled, detail: '' };
}

/**
 * What the header's button says to a pointer over it (#741): what the
 * process is doing, and what a press does. The words on the button are the
 * second, and give way to the process's name when the header is short of
 * room, so the tooltip says both. A failed process is labelled as a stopped
 * one is, so there its `detail` says what the cross means.
 *
 * @param {{status: string, label: string, toggle: string, detail: string}} process What serverProcess or watchProcess returned.
 * @return {string} The two, one to a line.
 */
function processTip({ status, label, toggle, detail }) {
	return `${status === 'failed' ? detail : label}\n${toggle}`;
}

/**
 * Whether a build running now holds the server's start and the watch's
 * (#503): it is writing build/, so a server would serve it half written and a
 * watch would run over it. The watch's own first build is the exception. A
 * server started then waits for the watch, which is what it is there for.
 * That build is known by the watch having started it, not by the watch's
 * state alone: Gutenberg's npm run dev is 'building' while it rebuilds on
 * start, and a terminal build can run beside it. It is exempt only while the
 * watch is still waiting for it: a watch stopped mid-build is idle at once,
 * and the build it killed can take seconds to end.
 *
 * @param {Object}  root0
 * @param {boolean} [root0.building]       npm run build is running.
 * @param {boolean} [root0.watchOwnsBuild] that build is the watch's own first one.
 * @param {string}  [root0.watchState]     'idle', 'building', 'watching', 'paused' or 'exited'.
 * @return {boolean}
 */
function buildHoldsStarts({ building = false, watchOwnsBuild = false, watchState = 'idle' } = {}) {
	return building && !(watchOwnsBuild && watchState === 'building');
}

/**
 * Where a running site can be gone to: the site, its admin, and its
 * database, the last only once the server is running and not merely has an
 * address, since the database's page is the server's own.
 *
 * @param {Object}  root0
 * @param {string}  [root0.url]     The server's address, or '' while it has none.
 * @param {boolean} [root0.running] The server is running.
 * @return {Array<{id: string, label: string, href: string}>} None while there is no address.
 */
function serverLinks({ url = '', running = false } = {}) {
	if (!url) return [];
	const links = [
		{ id: 'site', label: __('View site'), href: url },
		{ id: 'admin', label: __('wp-admin'), href: adminUrl(url) }
	];
	if (running) links.push({ id: 'database', label: __('Database'), href: adminerUrl(url) });
	return links;
}

// What the app's server is set up with. Fixed, and the same on every site.
const ADMIN_CREDENTIALS = Object.freeze({ username: 'admin', password: 'password' });

/**
 * What the server's section of the details shows under its heading: where
 * the site is and what to log in with, once it has an address; how long it
 * has been starting, so that a slow start can be told from a hang (#73); or
 * nothing, which the section draws as "offline".
 *
 * @param {Object}  root0
 * @param {string}  [root0.url]      The server's address, or '' while it has none.
 * @param {boolean} [root0.running]  The server is running.
 * @param {boolean} [root0.starting] It is starting and has no address yet.
 * @param {number}  [root0.elapsed]  Seconds since the start began.
 * @return {{state: string, links: Array, credentials: (Object|null), text: string}}
 */
function serverSection({ url = '', running = false, starting = false, elapsed = 0 } = {}) {
	if (url) {
		return { state: 'online', links: serverLinks({ url, running }), credentials: ADMIN_CREDENTIALS, text: '' };
	}
	if (starting) {
		// translators: %s: how long, such as "12s" or "1m 05s".
		return { state: 'starting', links: [], credentials: null, text: sprintf(__('Dev server is starting… (%s)'), formatElapsed(elapsed)) };
	}
	return { state: 'offline', links: [], credentials: null, text: '' };
}

module.exports = { serverProcess, watchProcess, processTip, buildHoldsStarts, serverLinks, serverSection, ADMIN_CREDENTIALS };
