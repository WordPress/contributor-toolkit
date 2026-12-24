'use strict';

// The handlers in src/main.js delegate their decisions to small modules, and
// every other test in this directory talks to those modules. These tests talk to
// the handlers, and assert only one thing: that the handler still reaches its
// module, with the arguments the module expects.
//
// That is the gap #129 describes. `tests/unit/external-url.test.cjs` proves the guard
// refuses `file:` URLs; nothing proved the `url:open` handler still asks it. Take
// the call out of main.js and the module's own suite stays green while the app
// is unguarded — the module can be perfect and the wire cut.
//
// So these are deliberately shallow. What a module does with its arguments is
// the module's own test's job; what is here is the connection, and a handler
// that stops using its module has to fail something.
//
// The last test is a coverage guard: every channel main.js registers must be
// classified below, so a new handler cannot quietly arrive with its wiring
// untested.
//
// The harness lives here rather than in a helper file. That started as a
// constraint — `node --test` collected every .cjs under a directory named
// `test/` and would have reported the helper as a file of its own — and the move
// to tests/unit/ has lifted it: discovery is by filename now, so a helper.cjs
// beside these tests would simply be ignored. What keeps the harness here is the
// second reason below, in runner-wiring.test.cjs: it is shaped around this file's
// handler recorders. The suite is still run without a path on purpose
// (scripts/run-tests-electron.cjs).

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const {
	git: bin,
	gitOk,
	initRepo,
	commitFiles,
	resolveRef: revParse,
	currentBranch,
	listBranches,
	commitMeta,
	tempDir
} = require('./helpers/git.cjs');
// The applied-layer module turns the handler's measured status into the
// attribution the renderer shows.
const { attributeConflicts } = require('../../src/renderer/applied-layer.cjs');
const { DARK_BACKGROUND, LIGHT_BACKGROUND } = require('../../src/theme.cjs');
const { nodeExecPath } = require('../../src/node-shims.cjs');
const SRC_DIR = path.join(__dirname, '..', '..', 'src');
const MAIN_PATH = path.join(SRC_DIR, 'main.js');

/**
 * A repository shaped the way a checkout the app adopted is shaped rather than
 * one it cloned itself: no `core.autocrlf` in the repository config, which is
 * what leaves the Windows CRLF view (`crlfArgs` in git-read.cjs) in play. The
 * patch-generation tests below use `patchRepo` instead, the clone's shape,
 * because what they assert byte for byte is what a site the app made holds.
 *
 * @param {import('node:test').TestContext} t
 * @param {string}                          prefix
 * @return {string} The directory.
 */
const adoptedRepo = (t, prefix) => initRepo(tempDir(t, prefix), { autocrlf: null });

/**
 * The whole worktree and index as Git sees them, for the assertions that took
 * a before-and-after snapshot to prove a handler staged nothing.
 *
 * @param {string} dir
 * @return {string}
 */
const statusScan = (dir) => gitOk(['status', '--porcelain=v2', '-z', '--untracked-files=all'], dir);

// --- the harness ---------------------------------------------------------
//
// Loading main.js outside Electron needs only one thing replaced:
// `require('electron')`. Nothing in the startup path runs — `app.whenReady()`
// returns a promise that never settles — so the require registers handlers and
// does nothing else.

// A recording stand-in for the parts of `electron` main.js destructures. Every
// method a handler can reach has to exist here, because a missing one would
// throw inside the handler and read as a wiring failure.
function createElectronStub({ ready = false } = {}) {
	const handlers = new Map();
	const oneWay = new Map();
	const appEvents = new Map();
	const nativeThemeListeners = [];
	const windows = [];
	const calls = {
		openExternal: [],
		openPath: [],
		showItemInFolder: [],
		showSaveDialog: [],
		showOpenDialog: [],
		applicationMenu: [],
		quit: [],
		relaunch: []
	};

	// What `dialog` returns is per-test: git:save-patch branches on `canceled`.
	const dialogResults = { showSaveDialog: { canceled: true }, showOpenDialog: { canceled: true } };

	class BrowserWindowStub {
		constructor(options) {
			this.options = options;
			this.loaded = [];
			this.sent = [];
			// What the window was told to do about navigation: the listeners on
			// its webContents, the handler for a new window, and the address it
			// is on. Recorded rather than ignored, so that a window left free to
			// go anywhere is something a test can see.
			this.url = '';
			this.windowOpenHandler = null;
			this.webContentsListeners = new Map();
			const self = this;
			this.webContents = {
				send: (channel, payload) => { self.sent.push({ channel, payload }); },
				isDestroyed: () => false,
				getURL: () => self.url,
				on(name, listener) {
					if (!self.webContentsListeners.has(name)) self.webContentsListeners.set(name, []);
					self.webContentsListeners.get(name).push(listener);
				},
				once() {},
				setWindowOpenHandler(handler) { self.windowOpenHandler = handler; },
				openDevTools() {}
			};
			windows.push(this);
		}
		loadFile(file) {
			this.loaded.push({ type: 'file', file });
			this.url = pathToFileURL(file).href;
		}
		loadURL(url) {
			this.loaded.push({ type: 'url', url });
			this.url = url;
		}
		// Replays a navigation the page asked for, as the event Electron emits
		// for it. Returns whether a listener cancelled it.
		emitNavigation(name, url) {
			let prevented = false;
			const event = { url, isMainFrame: true, preventDefault() { prevented = true; } };
			for (const listener of this.webContentsListeners.get(name) || []) listener(event, url);
			return prevented;
		}
		on() {}
		once() {}
		show() {}
		focus() {}
		restore() {}
		setBackgroundColor(color) { this.options = { ...this.options, backgroundColor: color }; this.backgrounds = [...(this.backgrounds || []), color]; }
		isMinimized() { return false; }
		isDestroyed() { return false; }
		close() {}
		static getAllWindows() { return windows; }
	}

	const electron = {
		app: {
			// Never settles: whatever the ready path does, it is not what these
			// tests are about, and leaving it unrun keeps the load side-effect-free.
			// `ready` is for the few that are about it. The ready path runs after
			// loadMain has removed its require hook, so a `require` added there
			// would get the real modules, `electron` included, not the stubs.
			whenReady: () => (ready ? Promise.resolve() : new Promise(() => {})),
			on(event, listener) {
				if (!appEvents.has(event)) appEvents.set(event, []);
				appEvents.get(event).push(listener);
			},
			quit() { calls.quit.push(true); },
			relaunch(options) { calls.relaunch.push(options); },
			exit() {},
			getPath: () => os.tmpdir(),
			getAppPath: () => path.join(SRC_DIR, '..'),
			getName: () => 'wordpress-contributor-toolkit',
			setName() {},
			getVersion: () => '0.0.0-test',
			getLocale: () => 'en-GB',
			getPreferredSystemLanguages: () => ['en-GB'],
			commandLine: { getSwitchValue: () => '' },
			isPackaged: false,
			// The `wpct://` registration (#464). The lock runs at module scope, so
			// a missing stub would stop main.js loading at all rather than fail a
			// handler — which is why it is here and not in a test's setup. The
			// registration itself sits inside whenReady, which never settles
			// here; what decides it is `protocolRegistration` in deep-link.cjs,
			// covered by that module's own suite.
			requestSingleInstanceLock: () => true,
			setAsDefaultProtocolClient: () => true,
			// Module scope too, for the one load below that is a hidden e2e run.
			setPath() {},
			setActivationPolicy() {},
			// True, not false: `showWindowForDeepLink` refuses to open a window
			// before the app is ready, and with this false the whole main-process
			// half of the deep-link flow returned on its first line in every test
			// here — delivery included.
			isReady: () => true
		},
		BrowserWindow: BrowserWindowStub,
		// The theme (#560): what main sets, and what Electron would then say of
		// it. Under 'system' this machine is taken to be light.
		nativeTheme: {
			themeSource: 'system',
			get shouldUseDarkColors() { return this.themeSource === 'dark'; },
			on(event, listener) { nativeThemeListeners.push({ event, listener }); },
			// What Electron would do: tell main the theme changed.
			update() { for (const { event, listener } of nativeThemeListeners) if (event === 'updated') listener(); }
		},
		Menu: {
			buildFromTemplate: (template) => ({ template }),
			setApplicationMenu: (menu) => { calls.applicationMenu.push(menu); }
		},
		ipcMain: {
			handle(channel, listener) { handlers.set(channel, listener); },
			handleOnce(channel, listener) { handlers.set(channel, listener); },
			// One-way channels are recorded separately rather than ignored: a
			// fire-and-forget renderer→main message is still a handler that can
			// stop calling its module, and a no-op here would hide it from the
			// coverage guard below — which exists to make exactly that impossible.
			on(channel, listener) { oneWay.set(channel, listener); },
			once(channel, listener) { oneWay.set(channel, listener); },
			removeHandler(channel) { handlers.delete(channel); }
		},
		dialog: {
			async showSaveDialog(options) {
				calls.showSaveDialog.push(options);
				return dialogResults.showSaveDialog;
			},
			async showOpenDialog(options) {
				calls.showOpenDialog.push(options);
				return dialogResults.showOpenDialog;
			}
		},
		shell: {
			async openExternal(url) { calls.openExternal.push(url); },
			async openPath(target) { calls.openPath.push(target); },
			showItemInFolder(target) { calls.showItemInFolder.push(target); }
		},
		// What `createWindow` sizes the main window from (#555). A screen with
		// less room than the window is designed for, in both directions, so a
		// test that reads the window's options can tell the screen's numbers
		// from the defaults.
		screen: {
			getPrimaryDisplay: () => ({ workAreaSize: { width: 1100, height: 720 } })
		}
	};

	return { electron, handlers, oneWay, appEvents, windows, calls, dialogResults };
}

function clearSrcCache() {
	for (const filename of Object.keys(require.cache)) {
		if (filename.startsWith(SRC_DIR + path.sep)) delete require.cache[filename];
	}
}

// True for the real `electron` package, under any specifier that reaches it.
// Requiring it is not inert: node_modules/electron/index.js resolves the binary
// path at module scope and spawns Electron's installer when it is missing, so a
// cold checkout would start a download — into the same dist directory that
// tests/unit/electron-node-version.test.cjs spawns the binary from, at the same time,
// since node --test runs files concurrently. Hence the stub, and hence the test
// at the end of this file that pins it.
function isElectronPackage(request, resolvedId) {
	if (request === 'electron' || request.startsWith('electron/')) return true;
	return typeof resolvedId === 'string'
		&& resolvedId.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`);
}

// `stubs` is keyed by the specifier as main.js writes it ('./trunk-update',
// 'child_process', 'smtp-server'), and the value holds only the exports to
// replace: the rest of the real module is kept, so stubbing one function does
// not silently disable its neighbours.
//
// Populating this map requires the real modules, and some of them
// (src/logging.js) require `electron` — so it has to run with the hook already
// installed, not before it. That ordering is the whole reason this is called
// from inside loadMain's try block rather than ahead of it.
function resolveStubs(stubs, resolved) {
	for (const [specifier, overrides] of Object.entries(stubs)) {
		// require.resolve rather than the specifier itself: a builtin resolves to
		// its own name, but a package resolves to the file path the load hook will
		// compare against, and keying it by name would leave the stub unapplied.
		const id = specifier.startsWith('.')
			? require.resolve(path.join(SRC_DIR, specifier))
			: require.resolve(specifier);
		const stub = { ...require(id), ...overrides };
		resolved.set(id, stub);
		// A builtin is the same module under both spellings, and main.js writing
		// `require('node:child_process')` instead must not silently leave the stub
		// unapplied — that would spawn a real process on the way to failing.
		if (Module.isBuiltin(specifier)) {
			resolved.set(id.startsWith('node:') ? id.slice(5) : `node:${id}`, stub);
		}
	}

	return resolved;
}

// Stands in for the IpcMainInvokeEvent, recording what a handler streams back.
function createIpcEvent() {
	const sent = [];
	return {
		sent,
		sender: {
			send(channel, payload) { sent.push({ channel, payload }); },
			isDestroyed: () => false
		}
	};
}

// Records every call and returns a caller-chosen value, so a test can assert
// both that the module was reached and with what.
function spy(implementation = () => undefined) {
	const calls = [];
	const fn = (...args) => {
		calls.push(args);
		return implementation(...args);
	};
	fn.calls = calls;
	return fn;
}

// TOOLKIT_HIDE_WINDOWS=1, exported for a hidden e2e run (AGENTS.md), changes
// what main.js does with its window; these tests assert the window a
// contributor gets, so they never see the variable, except through
// `loadHiddenMain`.
delete process.env.TOOLKIT_HIDE_WINDOWS;

// main.js as a hidden e2e run loads it: the variable, and the throwaway profile
// it is honoured only beside. Both are read once, at load.
function loadHiddenMain(options) {
	const profile = process.env.TOOLKIT_USER_DATA_DIR;
	process.env.TOOLKIT_HIDE_WINDOWS = '1';
	process.env.TOOLKIT_USER_DATA_DIR = os.tmpdir();
	try {
		return loadMain(options);
	} finally {
		delete process.env.TOOLKIT_HIDE_WINDOWS;
		if (profile === undefined) delete process.env.TOOLKIT_USER_DATA_DIR;
		else process.env.TOOLKIT_USER_DATA_DIR = profile;
	}
}

// Returns the recorders plus `invoke`, which calls a handler the way ipcMain
// would.
function loadMain({ stubs = {}, ready = false } = {}) {
	const recorder = createElectronStub({ ready });
	const stubbed = new Map();

	const originalLoad = Module._load;
	Module._load = function (request, parent, isMain) {
		if (isElectronPackage(request)) return recorder.electron;

		let id;
		try {
			id = Module._resolveFilename(request, parent, isMain);
		} catch {
			return originalLoad.apply(this, arguments);
		}

		if (isElectronPackage(request, id)) return recorder.electron;
		if (stubbed.has(id)) return stubbed.get(id);
		return originalLoad.apply(this, arguments);
	};

	// Before and after: a previous load must not leave a stubbed src module in
	// the cache for the next one, and main.js itself has to be re-executed each
	// time so its handlers close over this load's stubs.
	clearSrcCache();
	try {
		// Inside the hook, deliberately: building the stubs requires the real
		// modules, and src/logging.js requires `electron`.
		// The control channel (#764) starts with the app, and a `ready` load
		// would otherwise listen on a real socket in the temporary directory
		// the electron stub answers `getPath` with, and write a command beside
		// it. A start that never settles does neither; the tests about the
		// channel pass their own.
		resolveStubs({ './control-channel.cjs': { startControlServer: () => new Promise(() => {}) }, ...stubs }, stubbed);
		require(MAIN_PATH);
	} finally {
		Module._load = originalLoad;
		clearSrcCache();
	}

	return {
		...recorder,
		channels: () => [...recorder.handlers.keys()],
		invoke(channel, ...args) {
			return this.invokeWith(channel, createIpcEvent(), ...args);
		},
		invokeWith(channel, event, ...args) {
			const handler = recorder.handlers.get(channel);
			if (!handler) throw new Error(`No handler registered for '${channel}'`);
			return handler(event, ...args);
		},
		// Runs every listener registered for an app lifecycle event, so hooks
		// like the before-quit child sweep are reachable without an app.
		async emitAppEvent(event, ...args) {
			for (const listener of recorder.appEvents.get(event) || []) await listener(...args);
		}
	};
}

// --- the wiring tests ----------------------------------------------------

// logging is stubbed everywhere: electron-log resolves its file path through
// `app.getPath`, which the electron stub only pretends to have, and a test has
// no business writing to the contributor's log file either way.
// `overrides` replaces any of the functions, for a test that reads what was
// logged.
function silentLogging(overrides = {}) {
	return {
		'./logging': {
			initLogging: () => {},
			getLogFilePath: () => '',
			logChildOutput: () => {},
			flushChildOutput: () => {},
			logEvent: () => {},
			logError: () => {},
			...overrides
		}
	};
}

// --- url:open -> src/external-url.js -------------------------------------

test('url:open asks external-url whether the address may be opened', async () => {
	const openExternalUrl = spy(async () => true);
	const main = loadMain({ stubs: { ...silentLogging(), './external-url': { openExternalUrl } } });

	await main.invoke('url:open', 'https://core.trac.wordpress.org');

	assert.equal(openExternalUrl.calls.length, 1);
	const [url, options] = openExternalUrl.calls[0];
	assert.equal(url, 'https://core.trac.wordpress.org');
	// The module cannot open anything by itself: it decides, and calls back with
	// the address it approved. Passing something other than these two functions
	// would leave the guard unable to act on its own answer.
	assert.equal(typeof options.openExternal, 'function');
	assert.equal(typeof options.onRefused, 'function');
});

// The end of the wire, with the real module in place: this is the assertion the
// issue is about. It fails if the handler stops consulting external-url, however
// it stops — deleted call, renamed export, or a `shell.openExternal(url)` added
// beside it.
test('url:open refuses a file: address and opens an http one', async () => {
	const logEvent = spy();
	const main = loadMain({ stubs: { './logging': { ...silentLogging()['./logging'], logEvent } } });

	assert.equal(await main.invoke('url:open', 'file:///etc/passwd'), false);
	assert.deepEqual(main.calls.openExternal, []);
	// Refusals are logged rather than dropped, so a caller that trips the guard
	// is visible in the file contributors attach to bug reports.
	assert.equal(logEvent.calls.length, 1);
	assert.equal(logEvent.calls[0][0], 'url');
	assert.match(logEvent.calls[0][1], /refused to open file:\/\/\/etc\/passwd/);

	assert.equal(await main.invoke('url:open', 'https://wordpress.org'), true);
	// The parsed href, not the caller's string: what was checked is what is
	// opened (see external-url.js).
	assert.deepEqual(main.calls.openExternal, ['https://wordpress.org/']);
});

// --- the main window -> src/window-navigation.js ------------------------
//
// Not an IPC channel but the same gap, one step earlier: which page may use
// the channels at all. The main window is the one with the preload bridge, so
// a main window that stops being pinned to its own page leaves
// window-navigation.js's suite green and the bridge open to whatever page the
// window is sent to. The window is opened the way a `wpct://` link with no
// window open opens one, which is the one road to `createWindow` that does not
// go through `whenReady`.

async function openMainWindow(main) {
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281');
	assert.equal(main.windows.length, 1);
	return main.windows[0];
}

// The hand-off to the browser is a promise that the navigation events, being
// synchronous, cannot wait for.
const handedOff = () => new Promise((resolve) => setImmediate(resolve));

// The end of the wire, with the real modules in place. It fails if the main
// window stops asking window-navigation.js, and if what that module is given
// to open a refused address with stops going through external-url.js.
test('the main window leaves its page for nothing and opens no other, and only a web address reaches the browser', async () => {
	const logEvent = spy();
	const main = loadMain({ stubs: { './logging': { ...silentLogging()['./logging'], logEvent } } });
	const win = await openMainWindow(main);

	// A web address is refused the window and handed to the browser instead,
	// by every road: a link, a redirect, a request for a new window.
	assert.equal(win.emitNavigation('will-navigate', 'https://wordpress.org'), true);
	assert.equal(win.emitNavigation('will-redirect', 'https://core.trac.wordpress.org/ticket/62281'), true);
	assert.deepEqual(win.windowOpenHandler({ url: 'http://127.0.0.1:8881/wp-admin/' }), { action: 'deny' });
	// Anything else is refused the window and goes nowhere at all.
	assert.equal(win.emitNavigation('will-navigate', 'file:///etc/passwd'), true);
	assert.deepEqual(win.windowOpenHandler({ url: 'file:///etc/hosts' }), { action: 'deny' });
	await handedOff();

	// The parsed href, as for `url:open`: these went through the same gate.
	assert.deepEqual(main.calls.openExternal, [
		'https://wordpress.org/',
		'https://core.trac.wordpress.org/ticket/62281',
		'http://127.0.0.1:8881/wp-admin/'
	]);
	// And the two it refused are in the log, not dropped.
	const refusals = logEvent.calls.filter(([scope]) => scope === 'url').map(([, message]) => message);
	assert.equal(refusals.length, 2);
	assert.match(refusals[0], /file:\/\/\/etc\/passwd/);
	assert.match(refusals[1], /file:\/\/\/etc\/hosts/);

	// The one navigation it lets through is the page reloading itself.
	assert.match(win.url, /renderer\/index\.html$/);
	assert.equal(win.emitNavigation('will-navigate', win.url), false);
});

test('a browser that could not be opened for an address the main window refused is logged', async () => {
	// Nothing awaits a navigation event, so nothing else is in a position to
	// report this: unlogged, it is a link that did nothing and left no trace.
	const logError = spy();
	const main = loadMain({ stubs: { './logging': { ...silentLogging()['./logging'], logError } } });
	main.electron.shell.openExternal = async () => { throw new Error('no application is registered'); };
	const win = await openMainWindow(main);

	assert.equal(win.emitNavigation('will-navigate', 'https://wordpress.org'), true);
	await handedOff();

	assert.equal(logError.calls.length, 1);
	assert.equal(logError.calls[0][0], 'url');
	assert.match(logError.calls[0][1], /https:\/\/wordpress\.org.*no application is registered/);
});

// The settings store is an ESM-only dependency loaded through a dynamic import,
// which `Module._load` cannot intercept — so it lives behind src/settings-store.js
// and this stands in for it. Values are held in a plain object the test can read
// back, because "the store was not written" is half of what the delete gate
// promises (#145).
function fakeSettingsStore(initial = {}) {
	const values = { sites: [], siteMeta: {}, ...initial };
	const store = {
		// A copy, like the real one: `conf` re-reads and re-deserializes the file on
		// every `get`, so a handler that mutates what it read and never sets it back
		// loses the write in the app. Returning the live object here would let that
		// bug pass.
		get: (key) => structuredClone(values[key]),
		set: (key, value) => { values[key] = value; }
	};
	return { values, stubs: { './settings-store': { getStore: async () => store, peekStore: () => store } } };
}

// --- sites:delete -> src/site-registry.js --------------------------------

test('sites:delete asks site-registry whether the path may be removed', async () => {
	const deleteRegisteredSite = spy(async () => true);
	const settings = fakeSettingsStore({ sites: ['/sites/wp'] });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './site-registry': { deleteRegisteredSite } }
	});

	await main.invoke('sites:delete', '/sites/wp');

	assert.equal(deleteRegisteredSite.calls.length, 1);
	const [sitePath, options] = deleteRegisteredSite.calls[0];
	assert.equal(sitePath, '/sites/wp');
	// The module decides on the registry it is handed and acts through the
	// callbacks: without the store's own `sites` array it would be deciding
	// against nothing, and without the callbacks it could not act on its answer.
	assert.deepEqual(options.sites, ['/sites/wp']);
	// And the sites being created right now, which the module refuses outright.
	// Without this the handler would be asking a question with half the facts,
	// and the answer would be to delete a tree a clone is writing into.
	assert.ok(Array.isArray(options.pending), 'the in-flight setups must reach the guard');
	assert.equal(typeof options.forget, 'function');
	assert.equal(typeof options.remove, 'function');
	assert.equal(typeof options.onRefused, 'function');
});

// The end of the wire, with the real module and the real removeTree in place,
// on real directories: this is the assertion #145 is about. It fails if the
// handler stops consulting site-registry, however it stops — deleted call,
// renamed export, or a bare `removeTree(sitePath)` added beside it.
test('sites:delete removes a registered directory and refuses an unregistered one', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-wiring-delete-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const registered = path.join(root, 'registered');
	const unregistered = path.join(root, 'unregistered');
	for (const dir of [registered, unregistered]) {
		fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'src', 'index.php'), '<?php\n');
	}

	const logEvent = spy();
	const settings = fakeSettingsStore({
		sites: [registered],
		siteMeta: { [registered]: { label: 'mine' }, [unregistered]: { label: 'not mine' } }
	});
	const main = loadMain({
		stubs: { './logging': { ...silentLogging()['./logging'], logEvent }, ...settings.stubs }
	});

	// A path the app never registered: neither the directory nor the store may
	// be touched, and the refusal is logged rather than dropped so a caller that
	// trips the guard is visible in the file contributors attach to bug reports.
	assert.deepEqual(await main.invoke('sites:delete', unregistered), { ok: false, refused: true });
	assert.equal(fs.existsSync(unregistered), true);
	assert.deepEqual(settings.values.sites, [registered]);
	assert.deepEqual(Object.keys(settings.values.siteMeta).sort(), [registered, unregistered].sort());
	assert.equal(logEvent.calls.length, 1);
	assert.equal(logEvent.calls[0][0], 'sites');
	assert.match(logEvent.calls[0][1], /refused to delete .*unregistered/);

	// And the other branch, so the guard cannot be passed by refusing everything.
	assert.deepEqual(await main.invoke('sites:delete', registered), { ok: true });
	assert.equal(fs.existsSync(registered), false);
	assert.deepEqual(settings.values.sites, []);
	assert.deepEqual(Object.keys(settings.values.siteMeta), [unregistered]);
});

test('sites:delete removes Gutenberg runtime data only for a registered Gutenberg site', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-wiring-runtime-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const site = path.join(root, 'gutenberg');
	const core = path.join(root, 'core');
	const runtime = path.join(root, 'runtime');
	for (const dir of [site, core, runtime]) fs.mkdirSync(dir);
	fs.writeFileSync(path.join(runtime, 'saved-content'), 'old site');
	const settings = fakeSettingsStore({ sites: [site, core], siteMeta: { [site]: { projectType: 'gutenberg' } } });
	const main = loadMain({ stubs: {
		...silentLogging(), ...settings.stubs,
		'./playground-storage.cjs': { removePersistentPlaygroundSite: async (dir) => {
			assert.equal(dir, site);
			assert.ok(fs.existsSync(site), 'resolve the runtime before removing its checkout');
			await fs.promises.rm(runtime, { recursive: true });
		} }
	} });
	assert.deepEqual(await main.invoke('sites:delete', runtime), { ok: false, refused: true });
	assert.deepEqual(await main.invoke('sites:delete', core), { ok: true });
	assert.ok(fs.existsSync(runtime));
	assert.deepEqual(await main.invoke('sites:delete', site), { ok: true });
	assert.equal(fs.existsSync(runtime), false, 'deleted sites must not return with old posts');
	assert.equal(fs.existsSync(site), false);
});

test('sites:delete keeps a Gutenberg checkout and registry entry when runtime removal fails', async (t) => {
	const site = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-wiring-runtime-failure-'));
	t.after(() => fs.rmSync(site, { recursive: true, force: true }));
	const settings = fakeSettingsStore({ sites: [site], siteMeta: { [site]: { projectType: 'gutenberg' } } });
	const main = loadMain({ stubs: {
		...silentLogging(), ...settings.stubs,
		'./playground-storage.cjs': { removePersistentPlaygroundSite: async () => {
			throw Object.assign(new Error('locked database'), { code: 'EBUSY' });
		} }
	} });
	assert.deepEqual(await main.invoke('sites:delete', site), { ok: false, reason: 'remove-failed', path: site, code: 'EBUSY' });
	assert.ok(fs.existsSync(site));
	assert.deepEqual(settings.values.sites, [site]);
	assert.equal(settings.values.siteMeta[site].projectType, 'gutenberg');
});

// A build watch and dev server keep their working directory open. On Windows
// that makes the site's root undeletable until both process trees have fully
// closed, so sending a kill and immediately calling removeTree is still a race.
// The delete must wait for close, and the registry entry must remain retryable
// throughout that wait.
test('sites:delete stops and waits for the site processes before removing it (#414)', async () => {
	const registered = '/sites/wp';
	const settings = fakeSettingsStore({ sites: [registered], siteMeta: { [registered]: {} } });
	const cp = stubbedSpawn();
	const killChildTreeAndWait = spy((child) => new Promise((resolve) => child.once('close', () => resolve(true))));
	const removeTree = spy(async () => {});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			...noSmtpServer(),
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTreeAndWait },
			'./remove-tree': { removeTree }
		}
	});

	await main.invoke('npm:run-script', registered, 'dev');
	await main.invoke('npm:run-script', registered, 'build');
	const pendingServer = main.invoke('playground:start', registered);
	await waitForSpawnCount(cp, 3);
	const deletion = main.invoke('sites:delete', registered);
	await new Promise(setImmediate);

	const beforeClose = {
		killCalls: killChildTreeAndWait.calls.slice(),
		removeCalls: removeTree.calls.slice(),
		sites: settings.values.sites.slice()
	};
	for (const child of cp.children) child.emit('close', 0, null);
	const [result] = await Promise.all([deletion, pendingServer]);

	assert.deepEqual(beforeClose.killCalls, cp.children.map((child) => [child]), 'every site process tree must be stopped');
	assert.deepEqual(beforeClose.removeCalls, [], 'removal must wait until every child has closed');
	assert.deepEqual(beforeClose.sites, [registered], 'the site must stay visible and retryable while deletion waits');
	assert.deepEqual(removeTree.calls, [[registered]]);
	assert.deepEqual(result, { ok: true });
	assert.deepEqual(settings.values.sites, []);
});

test('sites:delete keeps the site when one of its processes does not stop (#414)', async () => {
	const registered = '/sites/wp';
	const settings = fakeSettingsStore({ sites: [registered], siteMeta: { [registered]: {} } });
	const cp = stubbedSpawn();
	const killChildTreeAndWait = spy(async () => false);
	const removeTree = spy(async () => {});
	const logError = spy();
	const main = loadMain({
		stubs: {
			'./logging': { ...silentLogging()['./logging'], logError },
			...settings.stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTreeAndWait },
			'./remove-tree': { removeTree }
		}
	});

	await main.invoke('npm:run-script', registered, 'dev');
	const result = await main.invoke('sites:delete', registered);
	cp.children[0].emit('close', 1, null);

	assert.deepEqual(killChildTreeAndWait.calls, [[cp.children[0]]]);
	assert.deepEqual(removeTree.calls, [], 'a process that may still hold the folder must prevent removal');
	assert.deepEqual(result, { ok: false, reason: 'remove-failed', path: registered, code: 'ETIMEDOUT' });
	assert.deepEqual(settings.values.sites, [registered]);
	assert.deepEqual(Object.keys(settings.values.siteMeta), [registered]);
	assert.equal(logError.calls.length, 1);
	assert.match(logError.calls[0][1], /kept .* in the registry/);
});

test('sites:delete does not let a stopped install retry while removing the site (#414)', async () => {
	const registered = '/sites/wp';
	const settings = fakeSettingsStore({ sites: [registered], siteMeta: { [registered]: {} } });
	const cp = stubbedSpawn();
	const shouldRetryWithRelaxedEngines = spy(({ cancelled }) => !cancelled);
	const killChildTreeAndWait = spy(async (child) => {
		child.emit('close', 1, null);
		return true;
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTreeAndWait },
			'./npm-runner': { shouldRetryWithRelaxedEngines },
			'./remove-tree': { removeTree: async () => {} }
		}
	});

	await main.invoke('npm:install', registered);
	assert.equal(cp.spawned.length, 1);
	assert.deepEqual(await main.invoke('sites:delete', registered), { ok: true });

	assert.equal(shouldRetryWithRelaxedEngines.calls.length, 1);
	assert.equal(shouldRetryWithRelaxedEngines.calls[0][0].cancelled, true);
	assert.equal(cp.spawned.length, 1, 'deletion must not restart the install it stopped');
});

test('sites:delete ignores a runner that failed to spawn without closing (#414)', async () => {
	const registered = '/sites/wp';
	const settings = fakeSettingsStore({ sites: [registered], siteMeta: { [registered]: {} } });
	const cp = stubbedSpawn();
	const killChildTreeAndWait = spy(async () => false);
	const removeTree = spy(async () => {});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTreeAndWait },
			'./remove-tree': { removeTree }
		}
	});

	await main.invoke('npm:install', registered);
	cp.children[0].emit('error', Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }));
	await new Promise((resolve) => setTimeout(resolve, 0));

	assert.deepEqual(await main.invoke('sites:delete', registered), { ok: true });
	assert.deepEqual(killChildTreeAndWait.calls, [], 'a runner that never started cannot hold the folder open');
	assert.deepEqual(removeTree.calls, [[registered]]);
});

// The tree a real Git leaves behind: a read-only loose object inside a
// directory without its write bit. On POSIX plain removal fails on it — the
// state that used to strand a site's folder on disk while the registry forgot
// it (#381); on Windows Node's own rm clears the read-only entry, so this
// runs the handler end to end rather than proving the old code wrong.
test('sites:delete clears the read-only attributes a real Git leaves behind (#381)', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-wiring-delete-ro-'));
	t.after(() => {
		try { fs.chmodSync(path.join(root, 'registered', '.git', 'objects', 'ab'), 0o777); } catch {}
		fs.rmSync(root, { recursive: true, force: true });
	});
	const registered = path.join(root, 'registered');
	const loose = path.join(registered, '.git', 'objects', 'ab');
	fs.mkdirSync(loose, { recursive: true });
	fs.writeFileSync(path.join(loose, 'cdef0123'), 'blob');
	fs.chmodSync(path.join(loose, 'cdef0123'), 0o444);
	fs.chmodSync(loose, 0o555);

	const settings = fakeSettingsStore({ sites: [registered], siteMeta: { [registered]: {} } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	assert.deepEqual(await main.invoke('sites:delete', registered), { ok: true });
	assert.equal(fs.existsSync(registered), false, 'the protected tree must actually be gone');
	assert.deepEqual(settings.values.sites, []);
});

// When the disk genuinely refuses, the handler must say so instead of
// pretending: the registry entry must stay intact, so the contributor can retry
// after releasing the folder. The renderer gets a machine-readable failure
// naming the surviving path, and the log gets the stack. The refusal is staged
// by stubbing remove-tree rather than by locking
// a real directory: the real ways a removal fails differ by platform (an open
// handle on Windows does not even refuse the unlink — libuv opens with
// FILE_SHARE_DELETE), and the real propagation is remove-tree.test.cjs's job.
// This test pins the wire.
test('sites:delete reports a folder it could not remove instead of pretending (#381)', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-wiring-delete-fail-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const registered = path.join(root, 'held');
	fs.mkdirSync(registered, { recursive: true });

	const logError = spy();
	const settings = fakeSettingsStore({ sites: [registered], siteMeta: { [registered]: {} } });
	const main = loadMain({
		stubs: {
			'./logging': { ...silentLogging()['./logging'], logError },
			'./remove-tree': {
				removeTree: async () => {
					throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
				}
			},
			...settings.stubs
		}
	});

	const result = await main.invoke('sites:delete', registered);
	assert.deepEqual(result, { ok: false, reason: 'remove-failed', path: registered, code: 'EPERM' });
	assert.equal(fs.existsSync(registered), true, 'the folder really did survive');
	assert.deepEqual(settings.values.sites, [registered], 'the failed delete must remain retryable');
	assert.equal(logError.calls.length, 1);
	assert.equal(logError.calls[0][0], 'sites');
	assert.match(logError.calls[0][1], /kept .* in the registry/);
});

// --- site:status -> src/trunk-update.js ----------------------------------

test('site:status reports the trunk snapshot trunk-update read, not its own guess', async () => {
	const readTrunkInfo = spy(async () => ({ trunkOid: 'abc123', trunkDate: '2026-01-01T00:00:00Z' }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { initialized: true, buildFailed: true } } });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { readTrunkInfo } }
	});

	const status = await main.invoke('site:status', '/sites/wp');

	// The last build's outcome, which outlives the session (#503).
	assert.equal(status.buildFailed, true);
	assert.deepEqual(readTrunkInfo.calls, [['/sites/wp']]);
	assert.equal(status.trunkOid, 'abc123');
	assert.equal(status.trunkDate, '2026-01-01T00:00:00Z');
	// Written through to siteMeta so the sidebar can render staleness dots from
	// siteMeta alone, without per-site git I/O (#94).
	assert.equal(settings.values.siteMeta['/sites/wp'].trunkOid, 'abc123');
});

test('site:status does not seed excludes in an unregistered repository (issue #19)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-unregistered-exclude-');
	const excludePath = path.join(dir, '.git', 'info', 'exclude');
	fs.writeFileSync(excludePath, 'existing-rule/\n');
	const settings = fakeSettingsStore({ sites: [], siteMeta: {} });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { readTrunkInfo: async () => { throw new Error('not registered'); } }
		}
	});

	await main.invoke('site:status', dir);

	assert.equal(fs.readFileSync(excludePath, 'utf8'), 'existing-rule/\n');
});

test('git:get-patch does not seed excludes in an unregistered repository (issue #19)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-unregistered-patch-exclude-');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	commitFiles(dir, ['README.md'], 'init');
	fs.appendFileSync(path.join(dir, 'README.md'), 'edit\n');
	const excludePath = path.join(dir, '.git', 'info', 'exclude');
	fs.writeFileSync(excludePath, 'existing-rule/\n');
	const main = patchMain();

	const result = await main.invoke('git:get-patch', dir);

	assert.equal(result.ok, true);
	assert.equal(fs.readFileSync(excludePath, 'utf8'), 'existing-rule/\n');
});

// --- git:* -> src/trunk-update.js ----------------------------------------

test('git:worktree-dirty reports what trunk-update found, not its own guess', async () => {
	const collectDirtyFiles = spy(async () => ['src/wp-admin/edit.php', 'untracked.txt']);
	const main = loadMain({ stubs: { ...silentLogging(), './trunk-update': { collectDirtyFiles } } });

	const result = await main.invoke('git:worktree-dirty', '/sites/wp');

	assert.deepEqual(collectDirtyFiles.calls, [['/sites/wp']]);
	assert.deepEqual(result, {
		ok: true,
		dirty: true,
		changedCount: 2,
		files: ['src/wp-admin/edit.php', 'untracked.txt']
	});
});

test('git:discard-changes resets through trunk-update and clears the applied-patch record', async () => {
	const discardChanges = spy(async () => {});
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { appliedPatch: { label: 'x' } } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { discardChanges } } });

	assert.deepEqual(await main.invoke('git:discard-changes', '/sites/wp'), { ok: true });
	assert.equal(discardChanges.calls.length, 1);
	assert.equal(discardChanges.calls[0][0], '/sites/wp');
	// The checkout child is tracked for the quit sweep, like every write (#385).
	assert.equal(typeof discardChanges.calls[0][1].onChild, 'function');
	// The record is cleared with the reset, not left for a later trunk update to
	// clear — otherwise a failed update leaves a revert banner for a gone patch.
	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch, null);
});

// --- git:unsubmitted-work — the note's own question (#239) ----------------

// A site the way the ticket-as-branch model leaves it: the contributor's work
// parked in the branch's single WIP commit, the worktree clean. `git status`
// says nothing; the patch says +1 line. The note has to side with the patch.
// `workFile` is where the parked edit lands. The default keeps this repo as the
// note's tests have always had it; the patch-preview tests below ask for the
// `src/` layout instead, because a patch's paths are read through
// `mapToSrcLayout` and a collision is a string match on the result.
async function parkedTicketRepo(t, { workFile = 'wp-login.php' } = {}) {
	const dir = adoptedRepo(t, 'ipc-wiring-parked-');
	const abs = path.join(dir, workFile);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	const baseText = '<?php // login\n';
	fs.writeFileSync(abs, baseText);
	const baseOid = commitFiles(dir, [workFile], 'trunk snapshot');
	gitOk(['checkout', '-b', 'ticket/62281', 'trunk'], dir);
	fs.writeFileSync(abs, `${baseText}// the ticket work\n`);
	commitFiles(dir, [workFile], 'Work in progress (WordPress Contributor Toolkit)');
	return { dir, baseOid, workFile, baseText };
}

function parkedTicketMain(dir, baseOid) {
	return loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({
				sites: [dir],
				siteMeta: {
					[dir]: {
						tracTicket: 62281,
						branches: { 'ticket/62281': { tracTicket: 62281, baseOid } }
					}
				}
			}).stubs
		}
	});
}

// The bug #239 describes, end to end: the same tree answers "clean" to the
// narrow question and "one file" to the note's. Both answers are correct —
// the note just has to ask the second one.
test('git:unsubmitted-work sees the parked ticket work a clean status hides (#239)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	const main = parkedTicketMain(dir, baseOid);

	// The narrow question keeps its answer: nothing is uncommitted, and the
	// callers that guard checkouts with it must keep hearing that.
	const narrow = await main.invoke('git:worktree-dirty', dir);
	assert.equal(narrow.ok, true);
	assert.equal(narrow.dirty, false);

	const wide = await main.invoke('git:unsubmitted-work', dir);
	assert.deepEqual(wide, { ok: true, dirty: true, changedCount: 1, files: ['wp-login.php'], entries: [{ path: 'wp-login.php', added: false }], editedSinceChange: [], renamedByChange: [] });
});

// Fresh edits and parked ones are one body of work as far as the ticket is
// concerned — the count is files against the branch point, not a sum of two
// separate answers.
test('git:unsubmitted-work counts parked and uncommitted work as one answer (#239)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	fs.writeFileSync(path.join(dir, 'loose.php'), '<?php // not parked yet\n');
	const main = parkedTicketMain(dir, baseOid);

	const wide = await main.invoke('git:unsubmitted-work', dir);
	assert.equal(wide.dirty, true);
	assert.equal(wide.changedCount, 2);
	assert.deepEqual([...wide.files].sort(), ['loose.php', 'wp-login.php']);
});

// On trunk there is no branch point and nothing parked, so the two questions
// coincide — a site that never linked a ticket must see no change at all.
test('git:unsubmitted-work matches git:worktree-dirty on trunk (#239)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-trunk-note-');
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // login\n');
	commitFiles(dir, ['wp-login.php'], 'init');
	const main = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } }).stubs }
	});

	assert.equal((await main.invoke('git:unsubmitted-work', dir)).dirty, false);

	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // login\n// edited\n');
	const wide = await main.invoke('git:unsubmitted-work', dir);
	assert.deepEqual(wide, { ok: true, dirty: true, changedCount: 1, files: ['wp-login.php'], entries: [{ path: 'wp-login.php', added: false }], editedSinceChange: [], renamedByChange: [] });
});

// The count is the patch's count. A binary edit is named above the diff rather
// than diffed (#85), but it is still a change the contributor has to hear
// about — where a file whose bytes differ only in line endings is not.
test('git:unsubmitted-work counts what the patch would speak about (#239, #85)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
	const main = parkedTicketMain(dir, baseOid);

	const wide = await main.invoke('git:unsubmitted-work', dir);
	assert.equal(wide.changedCount, 2);
	assert.ok(wide.files.includes('logo.png'), 'a binary change still counts — the patch names it');
});

// --- git:unsubmitted-work — "Changed files" (#669) --------------------------

const { fingerprint } = require('../../src/change-fingerprint.cjs');

// Each file says whether it is new, for the "new" mark under "Your changes".
test('git:unsubmitted-work says which changed files are new (#669)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	fs.writeFileSync(path.join(dir, 'new-helper.php'), '<?php // mine\n');
	const main = parkedTicketMain(dir, baseOid);

	const wide = await main.invoke('git:unsubmitted-work', dir);
	assert.deepEqual(
		[...wide.entries].sort((a, b) => a.path.localeCompare(b.path)),
		[{ path: 'new-helper.php', added: true }, { path: 'wp-login.php', added: false }]
	);
});

// A patch's files against what it wrote: the one changed since is edited, the
// one left alone is not, whatever both look like to the unsubmitted list.
test('git:unsubmitted-work names the applied patch\'s files changed since it was applied (#669)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	fs.writeFileSync(path.join(dir, 'a.php'), '<?php // the patch wrote this\n');
	fs.writeFileSync(path.join(dir, 'b.php'), '<?php // and this\n');
	const fingerprints = {
		'a.php': fingerprint(Buffer.from('<?php // the patch wrote this\n')),
		'b.php': fingerprint(Buffer.from('<?php // and this\n'))
	};
	fs.writeFileSync(path.join(dir, 'b.php'), '<?php // and this, then mine\n');
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, branches: { 'ticket/62281': { tracTicket: 62281, baseOid, appliedPatch: { label: 'x.patch', files: ['a.php', 'b.php'], fingerprints } } } } }
	}).stubs } });

	assert.deepEqual((await main.invoke('git:unsubmitted-work', dir)).editedSinceChange, ['b.php']);
});

// A patch applied before the app fingerprinted what it wrote, its text kept:
// nothing says which of its files were edited, so each still changed may
// have been, and the contributor keeps a way to discard or revert their own
// edits without losing the patch.
test('git:unsubmitted-work counts a kept patch\'s changed files as edited when it has no fingerprints (#669)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	fs.writeFileSync(path.join(dir, 'a.php'), '<?php // the patch wrote this\n');
	fs.writeFileSync(path.join(dir, 'b.php'), '<?php // and this, then mine\n');
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, branches: { 'ticket/62281': { tracTicket: 62281, baseOid, appliedPatch: { label: 'x.patch', files: ['a.php', 'b.php', 'gone.php'], text: 'x' } } } } }
	}).stubs } });

	assert.deepEqual((await main.invoke('git:unsubmitted-work', dir)).editedSinceChange, ['a.php', 'b.php']);
});

// A pull request is the branch's base, so its files among the changes are the
// contributor's edits.
test('git:unsubmitted-work names the checked-out pull request\'s files edited since (#669)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-pr-edited-');
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // trunk\n');
	fs.writeFileSync(path.join(dir, 'other.php'), '<?php // trunk\n');
	commitFiles(dir, ['wp-login.php', 'other.php'], 'trunk snapshot');
	gitOk(['checkout', '-b', 'pr/7', 'trunk'], dir);
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // pull request 7\n');
	fs.writeFileSync(path.join(dir, 'other.php'), '<?php // pull request 7\n');
	const headOid = commitFiles(dir, ['wp-login.php', 'other.php'], 'PR #7');
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // pull request 7, then mine\n');
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { currentBranch: 'pr/7', branches: { 'pr/7': { pullRequest: 7, headOid, baseOid: headOid, files: ['wp-login.php', 'other.php'] } } } }
	}).stubs } });

	assert.deepEqual((await main.invoke('git:unsubmitted-work', dir)).editedSinceChange, ['wp-login.php']);
});

// What a discard leaves behind rides on its reply: on a ticket branch the
// parked work survives the reset (destroying a ticket is what deleting its
// branch is for), so answering "clean" would hide the note over work that is
// still there — the same silence #239 starts from, reintroduced one click
// after it was fixed.
test('git:discard-changes reports the parked work that survives it (#239)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	fs.writeFileSync(path.join(dir, 'loose.php'), '<?php // uncommitted\n');
	const main = parkedTicketMain(dir, baseOid);

	const res = await main.invoke('git:discard-changes', dir);

	assert.equal(res.ok, true);
	assert.equal(fs.existsSync(path.join(dir, 'loose.php')), false, 'the uncommitted edit was discarded');
	assert.match(
		fs.readFileSync(path.join(dir, 'wp-login.php'), 'utf8'),
		/the ticket work/,
		'the parked work is not the discard\'s to take'
	);
	assert.equal(res.dirty, true, 'the reply has to admit what survived');
	assert.equal(res.changedCount, 1);
});

// "Discard your changes" in the submit modal is the opposite promise (#270): it
// throws away the whole diff the modal shows — measured from the branch point,
// so parked WIP included — by rewinding the branch ref to its base. The branch
// survives and the ticket stays linked; only its work is gone, so the reply is
// clean.
test('git:discard-to-base rewinds the branch to its base, parked work included (#270)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t);
	fs.writeFileSync(path.join(dir, 'loose.php'), '<?php // uncommitted\n');
	const main = parkedTicketMain(dir, baseOid);

	const res = await main.invoke('git:discard-to-base', dir);

	assert.equal(res.ok, true);
	assert.equal(fs.existsSync(path.join(dir, 'loose.php')), false, 'the uncommitted edit is gone');
	assert.doesNotMatch(
		fs.readFileSync(path.join(dir, 'wp-login.php'), 'utf8'),
		/the ticket work/,
		'the parked work is rewound too, unlike a plain discard'
	);
	assert.equal(revParse(dir, 'HEAD'), baseOid, 'HEAD is the branch base');
	assert.equal(
		currentBranch(dir),
		'ticket/62281',
		'still on the ticket branch — the ticket stays linked'
	);
	assert.equal(res.dirty, false, 'nothing survives, so the note goes clean');
	assert.equal(res.changedCount, 0);
});

// "Discard your changes" keeps the applied patch (#669): the ticket goes back
// to its base and the patch is put back from its stored text, so the
// contributor's edits go and the patch's own stay. A ticket with a patch on
// it, as the apply leaves it: the patch's change uncommitted, its record on
// the branch.
const KEPT_PATCH = [
	'diff --git a/src/a.php b/src/a.php',
	'--- a/src/a.php',
	'+++ b/src/a.php',
	'@@ -1 +1,2 @@',
	' <?php // base',
	'+// the patch',
	''
].join('\n');

function patchedTicket(t, { text = KEPT_PATCH } = {}) {
	const dir = initRepo(tempDir(t, 'ipc-wiring-discard-keep-'));
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // base\n');
	const baseOid = commitFiles(dir, ['src/a.php'], 'trunk snapshot');
	gitOk(['checkout', '-b', 'ticket/62281', 'trunk'], dir);
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // base\n// the patch\n');
	const appliedPatch = { label: 'x.diff', files: ['src/a.php'], text, fingerprints: { 'src/a.php': fingerprint(Buffer.from('<?php // base\n// the patch\n')) } };
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, branches: { 'ticket/62281': { tracTicket: 62281, baseOid, appliedPatch } } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
	const recorded = () => settings.values.siteMeta[dir].branches['ticket/62281'].appliedPatch;
	return { dir, baseOid, main, recorded };
}

// Edits on top of the patch's file and a new file of the contributor's own.
function editOnTop(dir) {
	fs.appendFileSync(path.join(dir, 'src', 'a.php'), '// mine\n');
	fs.writeFileSync(path.join(dir, 'src', 'mine.php'), '<?php // mine\n');
}

test('git:discard-to-base keeping the change puts the patch back without the contributor\'s edits (#669)', async (t) => {
	const { dir, main, recorded } = patchedTicket(t);
	editOnTop(dir);

	const res = await main.invoke('git:discard-to-base', dir, { keepChange: true });

	assert.equal(res.ok, true);
	assert.equal(res.keptPatch, 'x.diff');
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // base\n// the patch\n', 'the patch\'s file is as the patch left it');
	assert.equal(fs.existsSync(path.join(dir, 'src', 'mine.php')), false, 'the contributor\'s new file is gone');
	assert.equal(recorded().text, KEPT_PATCH, 'the record stays, so Revert this patch still works');
	assert.equal(res.changedCount, 1, 'the patch\'s file is still a change on the branch');
});

// A patch too large to keep, or one whose text a move onto trunk dropped,
// cannot be put back: it goes with the edits, as the dialog said it would.
test('git:discard-to-base keeping the change removes a patch it has no text for (#669)', async (t) => {
	const { dir, main, recorded } = patchedTicket(t, { text: null });
	editOnTop(dir);

	const res = await main.invoke('git:discard-to-base', dir, { keepChange: true });

	assert.equal(res.ok, true);
	assert.equal(res.keptPatch, undefined);
	assert.equal(res.removedPatch, 'x.diff');
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // base\n');
	assert.equal(recorded(), null);
});

// The escape hatch, "Discard this ticket to its base", asks for no such thing:
// the patch is what it exists to remove.
test('git:discard-to-base without keeping the change removes the patch too (#669)', async (t) => {
	const { dir, main, recorded } = patchedTicket(t);
	editOnTop(dir);

	const res = await main.invoke('git:discard-to-base', dir);

	assert.equal(res.ok, true);
	assert.equal(res.keptPatch, undefined);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // base\n');
	assert.equal(recorded(), null);
});

// The base has not moved since the patch went on, so this should not happen;
// if it does, the edits are already gone and the record must not claim a
// patch the checkout no longer has.
test('git:discard-to-base says so when the patch could not be put back (#669)', async (t) => {
	const { dir, main, recorded } = patchedTicket(t, { text: KEPT_PATCH.replace('<?php // base', '<?php // elsewhere') });
	editOnTop(dir);

	const res = await main.invoke('git:discard-to-base', dir, { keepChange: true });

	assert.equal(res.ok, true);
	assert.equal(res.patchLost, true);
	assert.equal(res.removedPatch, 'x.diff');
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // base\n');
	assert.equal(recorded(), null);
});

// A patch applied over edits the contributor already had is fingerprinted with
// those edits in it. Put back onto the bare base, the file no longer matches,
// so the discard has to fingerprint it again or the list would mark it "also
// edited" over a file nobody touched since.
test('git:discard-to-base fingerprints the patch again once it is put back (#669)', async (t) => {
	const BASE = '<?php // base\n// 2\n// 3\n// 4\n// 5\n// tail\n';
	const PATCHED = '<?php // base\n// the patch\n// 2\n// 3\n// 4\n// 5\n// tail\n';
	const text = [
		'diff --git a/src/a.php b/src/a.php',
		'--- a/src/a.php',
		'+++ b/src/a.php',
		'@@ -1,4 +1,5 @@',
		' <?php // base',
		'+// the patch',
		' // 2',
		' // 3',
		' // 4',
		''
	].join('\n');
	const dir = initRepo(tempDir(t, 'ipc-wiring-discard-refingerprint-'));
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), BASE);
	const baseOid = commitFiles(dir, ['src/a.php'], 'trunk snapshot');
	gitOk(['checkout', '-b', 'ticket/62281', 'trunk'], dir);
	// The edit came first, then the patch on top of it.
	const withEdit = PATCHED.replace('// tail', '// tail, mine');
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), withEdit);
	const appliedPatch = { label: 'x.diff', appliedAt: '2026-10-14T00:00:00.000Z', files: ['src/a.php'], text, fingerprints: { 'src/a.php': fingerprint(Buffer.from(withEdit)) } };
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, branches: { 'ticket/62281': { tracTicket: 62281, baseOid, appliedPatch } } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const res = await main.invoke('git:discard-to-base', dir, { keepChange: true });

	assert.equal(res.keptPatch, 'x.diff');
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), PATCHED);
	const recorded = settings.values.siteMeta[dir].branches['ticket/62281'].appliedPatch;
	assert.equal(recorded.fingerprints['src/a.php'], fingerprint(Buffer.from(PATCHED)));
	assert.equal(recorded.appliedAt, '2026-10-14T00:00:00.000Z', 'the rest of the record is kept');
	assert.deepEqual((await main.invoke('git:unsubmitted-work', dir)).editedSinceChange, []);
});

// A pull request is its branch's base, so the rewind alone keeps it.
test('git:discard-to-base keeping the change keeps a checked-out pull request (#669)', async (t) => {
	const dir = initRepo(tempDir(t, 'ipc-wiring-discard-keep-pr-'));
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // base\n');
	commitFiles(dir, ['src/a.php'], 'trunk snapshot');
	gitOk(['checkout', '-b', 'pr/7', 'trunk'], dir);
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // the pull request\n');
	const headOid = commitFiles(dir, ['src/a.php'], 'the pull request');
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { branches: { 'pr/7': { pullRequest: 7, headOid, baseOid: headOid, files: ['src/a.php'] } } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
	editOnTop(dir);

	const res = await main.invoke('git:discard-to-base', dir, { keepChange: true });

	assert.equal(res.ok, true);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // the pull request\n');
	assert.equal(fs.existsSync(path.join(dir, 'src', 'mine.php')), false);
	assert.equal(revParse(dir, 'HEAD'), headOid);
	assert.equal(res.changedCount, 0);
});

test('git:discard-to-base keeps a patch applied on trunk too (#669)', async (t) => {
	const dir = initRepo(tempDir(t, 'ipc-wiring-discard-keep-trunk-'));
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // base\n');
	commitFiles(dir, ['src/a.php'], 'trunk snapshot');
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // base\n// the patch\n');
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { appliedPatch: { label: 'x.diff', files: ['src/a.php'], text: KEPT_PATCH } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
	editOnTop(dir);

	const res = await main.invoke('git:discard-to-base', dir, { keepChange: true });

	assert.equal(res.ok, true);
	assert.equal(res.keptPatch, 'x.diff');
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // base\n// the patch\n');
	assert.equal(fs.existsSync(path.join(dir, 'src', 'mine.php')), false);
	assert.equal(settings.values.siteMeta[dir].appliedPatch.text, KEPT_PATCH);
});

// One file of the contributor's put back as "Discard your changes" would
// leave it (#669): a file of their own goes back to the base, or goes if they
// created it; the applied patch's or pull request's own file goes back to
// what that change wrote. Only files the contributor changed.
test('git:revert-file removes a file the contributor created (#669)', async (t) => {
	const { dir, main } = patchedTicket(t);
	fs.writeFileSync(path.join(dir, 'src', 'mine.php'), '<?php // mine\n');

	const res = await main.invoke('git:revert-file', dir, 'src/mine.php');

	assert.equal(res.ok, true);
	assert.equal(fs.existsSync(path.join(dir, 'src', 'mine.php')), false);
	assert.equal(res.changedCount, 1, 'the patch\'s file is left');
});

test('git:revert-file puts a file of the contributor\'s back as the base had it, parked or deleted (#669)', async (t) => {
	const dir = initRepo(tempDir(t, 'ipc-wiring-revert-file-'));
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'b.php'), '<?php // b\n');
	fs.writeFileSync(path.join(dir, 'src', 'c.php'), '<?php // c\n');
	const baseOid = commitFiles(dir, ['src/b.php', 'src/c.php'], 'trunk snapshot');
	gitOk(['checkout', '-b', 'ticket/62281', 'trunk'], dir);
	fs.writeFileSync(path.join(dir, 'src', 'b.php'), '<?php // b, parked\n');
	commitFiles(dir, ['src/b.php'], 'Work in progress (WordPress Contributor Toolkit)');
	fs.rmSync(path.join(dir, 'src', 'c.php'));
	const main = parkedTicketMain(dir, baseOid);

	assert.equal((await main.invoke('git:revert-file', dir, 'src/b.php')).ok, true);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'b.php'), 'utf8'), '<?php // b\n', 'the base\'s, not the parked commit\'s');
	const res = await main.invoke('git:revert-file', dir, 'src/c.php');
	assert.equal(res.ok, true);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'c.php'), 'utf8'), '<?php // c\n', 'a deletion undone');
	assert.equal(res.changedCount, 0);
});

test('git:revert-file puts an edited patch file back as the patch left it (#669)', async (t) => {
	const { dir, main, recorded } = patchedTicket(t);
	fs.appendFileSync(path.join(dir, 'src', 'a.php'), '// mine\n');

	const res = await main.invoke('git:revert-file', dir, 'src/a.php');

	assert.equal(res.ok, true);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // base\n// the patch\n');
	assert.equal(recorded().text, KEPT_PATCH, 'the patch stays applied');
	assert.equal(recorded().fingerprints['src/a.php'], fingerprint(Buffer.from('<?php // base\n// the patch\n')));
	assert.deepEqual((await main.invoke('git:unsubmitted-work', dir)).editedSinceChange, []);
});

test('git:revert-file refuses a patch file the contributor has not edited, or one it has no text for (#669)', async (t) => {
	const untouched = patchedTicket(t);
	const res = await untouched.main.invoke('git:revert-file', untouched.dir, 'src/a.php');
	assert.equal(res.ok, false);
	assert.equal(res.code, 'not-yours');
	assert.equal(fs.readFileSync(path.join(untouched.dir, 'src', 'a.php'), 'utf8'), '<?php // base\n// the patch\n');

	const textless = patchedTicket(t, { text: null });
	fs.appendFileSync(path.join(textless.dir, 'src', 'a.php'), '// mine\n');
	const refused = await textless.main.invoke('git:revert-file', textless.dir, 'src/a.php');
	assert.equal(refused.ok, false);
	assert.equal(refused.code, 'no-patch-text');
	assert.match(fs.readFileSync(path.join(textless.dir, 'src', 'a.php'), 'utf8'), /mine/, 'nothing was touched');
});

test('git:revert-file refuses a path that is not one of the changes (#669)', async (t) => {
	const { dir, main } = patchedTicket(t);
	for (const relPath of ['src/nothing.php', '../outside.php', '']) {
		const res = await main.invoke('git:revert-file', dir, relPath);
		assert.equal(res.ok, false, relPath);
		assert.equal(res.code, 'unchanged', relPath);
	}
});

// A ticket with a patch on it, as the apply leaves it, from the base's files,
// the worktree's (null to remove one), and the patch's record. Fingerprints
// default to what the patch wrote: each record file as it is on disk now.
function patchSite(t, { base, worktree, text, files, fingerprints = null, getStoreHook = null }) {
	const dir = initRepo(tempDir(t, 'ipc-wiring-revert-patch-'));
	for (const [rel, content] of Object.entries(base)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), content);
	}
	const baseOid = commitFiles(dir, Object.keys(base), 'trunk snapshot');
	gitOk(['checkout', '-b', 'ticket/62281', 'trunk'], dir);
	for (const [rel, content] of Object.entries(worktree)) {
		if (content === null) fs.rmSync(path.join(dir, rel), { force: true });
		else {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), content);
		}
	}
	const recorded = fingerprints || Object.fromEntries(files.map((rel) => {
		const abs = path.join(dir, rel);
		return [rel, fingerprint(fs.existsSync(abs) ? fs.readFileSync(abs) : null)];
	}));
	const appliedPatch = { label: 'x.diff', appliedAt: '2026-10-14T00:00:00.000Z', files, text, fingerprints: recorded };
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, branches: { 'ticket/62281': { tracTicket: 62281, baseOid, appliedPatch } } } }
	});
	const stubs = getStoreHook
		? { './settings-store': { ...settings.stubs['./settings-store'], getStore: async () => { getStoreHook(settings, dir); return settings.stubs['./settings-store'].getStore(); } } }
		: settings.stubs;
	const main = loadMain({ stubs: { ...silentLogging(), ...stubs } });
	const record = () => settings.values.siteMeta[dir].branches['ticket/62281'].appliedPatch;
	return { dir, main, record };
}

const ADD_NEW = [
	'diff --git a/src/new.php b/src/new.php',
	'new file mode 100644',
	'--- /dev/null',
	'+++ b/src/new.php',
	'@@ -0,0 +1 @@',
	'+<?php // new',
	''
].join('\n');

const DELETE_GONE = [
	'diff --git a/src/gone.php b/src/gone.php',
	'deleted file mode 100644',
	'--- a/src/gone.php',
	'+++ /dev/null',
	'@@ -1 +0,0 @@',
	'-<?php // gone',
	''
].join('\n');

// A part of the patch that will not go back on the base, because it was
// written against an edit the contributor had made first: the file is left
// exactly as it was, edits and all.
test('git:revert-file leaves the file as it was when its part of the patch will not go back on (#669)', async (t) => {
	const text = [
		'diff --git a/src/a.php b/src/a.php',
		'--- a/src/a.php',
		'+++ b/src/a.php',
		'@@ -1 +1,2 @@',
		' <?php // mine',
		'+// the patch',
		''
	].join('\n');
	const { dir, main } = patchSite(t, {
		base: { 'src/a.php': '<?php // base\n' },
		worktree: { 'src/a.php': '<?php // mine\n// the patch\n' },
		text,
		files: ['src/a.php']
	});
	fs.appendFileSync(path.join(dir, 'src', 'a.php'), '// more\n');

	const res = await main.invoke('git:revert-file', dir, 'src/a.php');

	assert.equal(res.ok, false);
	assert.equal(res.code, 'failed');
	assert.match(res.error, /left as it was/);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // mine\n// the patch\n// more\n');
});

// A record from before fingerprints is given one for each of its files: the
// reverted one is as the patch left it and no longer marked, and the others,
// edited or not, stay marked and revertable.
test('git:revert-file on a kept patch with no fingerprints unmarks that file and leaves the others revertable (#669)', async (t) => {
	const { dir, main, record } = patchSite(t, {
		base: { 'src/a.php': '<?php // base\n' },
		worktree: { 'src/a.php': '<?php // base\n// the patch\n// mine\n', 'src/new.php': '<?php // new\n// mine\n' },
		text: `${KEPT_PATCH}${ADD_NEW}`,
		files: ['src/a.php', 'src/new.php']
	});
	delete record().fingerprints;

	assert.equal((await main.invoke('git:revert-file', dir, 'src/a.php')).ok, true);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // base\n// the patch\n');
	assert.deepEqual(record().fingerprints, { 'src/a.php': fingerprint(Buffer.from('<?php // base\n// the patch\n')), 'src/new.php': '' });
	assert.deepEqual((await main.invoke('git:unsubmitted-work', dir)).editedSinceChange, ['src/new.php']);
	assert.equal((await main.invoke('git:revert-file', dir, 'src/new.php')).ok, true);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'new.php'), 'utf8'), '<?php // new\n');
});

test('git:revert-file puts back a file the patch created, edited or deleted since (#669)', async (t) => {
	const edited = patchSite(t, { base: { 'src/a.php': '<?php // a\n' }, worktree: { 'src/new.php': '<?php // new\n' }, text: ADD_NEW, files: ['src/new.php'] });
	fs.appendFileSync(path.join(edited.dir, 'src', 'new.php'), '// mine\n');
	assert.equal((await edited.main.invoke('git:revert-file', edited.dir, 'src/new.php')).ok, true);
	assert.equal(fs.readFileSync(path.join(edited.dir, 'src', 'new.php'), 'utf8'), '<?php // new\n');

	// Deleted since: the base has no such file and neither has the worktree,
	// so the walk does not name it; the list marks it, and so does this.
	const deleted = patchSite(t, { base: { 'src/a.php': '<?php // a\n' }, worktree: { 'src/new.php': '<?php // new\n' }, text: ADD_NEW, files: ['src/new.php'] });
	fs.rmSync(path.join(deleted.dir, 'src', 'new.php'));
	assert.deepEqual((await deleted.main.invoke('git:unsubmitted-work', deleted.dir)).editedSinceChange, ['src/new.php']);
	assert.equal((await deleted.main.invoke('git:revert-file', deleted.dir, 'src/new.php')).ok, true);
	assert.equal(fs.readFileSync(path.join(deleted.dir, 'src', 'new.php'), 'utf8'), '<?php // new\n');
});

test('git:revert-file deletes again a file the patch deleted and the contributor put back (#669)', async (t) => {
	const { dir, main, record } = patchSite(t, { base: { 'src/gone.php': '<?php // gone\n' }, worktree: { 'src/gone.php': null }, text: DELETE_GONE, files: ['src/gone.php'] });
	fs.writeFileSync(path.join(dir, 'src', 'gone.php'), '<?php // gone\n');

	const res = await main.invoke('git:revert-file', dir, 'src/gone.php');

	assert.equal(res.ok, true);
	assert.equal(fs.existsSync(path.join(dir, 'src', 'gone.php')), false);
	assert.equal(record().fingerprints['src/gone.php'], null);
});

test('git:revert-file refuses either end of a renamed file, and says which paths those are (#669)', async (t) => {
	const text = [
		'diff --git a/src/a.php b/src/b.php',
		'similarity index 100%',
		'rename from src/a.php',
		'rename to src/b.php',
		''
	].join('\n');
	const { dir, main } = patchSite(t, { base: { 'src/a.php': '<?php // a\n' }, worktree: { 'src/a.php': null, 'src/b.php': '<?php // a\n' }, text, files: ['src/b.php'] });
	fs.appendFileSync(path.join(dir, 'src', 'b.php'), '// mine\n');

	assert.deepEqual((await main.invoke('git:unsubmitted-work', dir)).renamedByChange, ['src/a.php', 'src/b.php']);
	for (const relPath of ['src/a.php', 'src/b.php']) {
		const res = await main.invoke('git:revert-file', dir, relPath);
		assert.equal(res.code, 'renamed', relPath);
	}
	assert.equal(fs.existsSync(path.join(dir, 'src', 'a.php')), false, 'nothing was touched');
	assert.match(fs.readFileSync(path.join(dir, 'src', 'b.php'), 'utf8'), /mine/);
});

// The record is replaced between the handler's read and its write: the
// fingerprint belongs to the old record and must not land on the new one.
test('git:revert-file does not write a fingerprint over a record replaced while it ran (#669, #172)', async (t) => {
	let replaced = false;
	const { dir, main, record } = patchSite(t, {
		base: { 'src/a.php': '<?php // base\n' },
		worktree: { 'src/a.php': '<?php // base\n// the patch\n' },
		text: KEPT_PATCH,
		files: ['src/a.php'],
		getStoreHook: (settings, siteDir) => {
			if (replaced) return;
			if (fs.readFileSync(path.join(siteDir, 'src', 'a.php'), 'utf8') !== '<?php // base\n// the patch\n') return;
			if (!settings.values.siteMeta[siteDir].branches['ticket/62281'].appliedPatch.fingerprints['src/a.php']) return;
			const fresh = { label: 'other.diff', appliedAt: '2026-10-15T00:00:00.000Z', files: ['src/a.php'], text: KEPT_PATCH, fingerprints: { 'src/a.php': 'other' } };
			settings.values.siteMeta[siteDir].branches['ticket/62281'].appliedPatch = fresh;
			replaced = true;
		}
	});
	fs.appendFileSync(path.join(dir, 'src', 'a.php'), '// mine\n');

	assert.equal((await main.invoke('git:revert-file', dir, 'src/a.php')).ok, true);

	assert.equal(replaced, true, 'the record was replaced mid-flight');
	assert.equal(record().label, 'other.diff');
	assert.equal(record().fingerprints['src/a.php'], 'other');
});

test('git:revert-file puts an edited pull request file back as the pull request has it (#669)', async (t) => {
	const dir = initRepo(tempDir(t, 'ipc-wiring-revert-pr-'));
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // base\n');
	commitFiles(dir, ['src/a.php'], 'trunk snapshot');
	gitOk(['checkout', '-b', 'pr/7', 'trunk'], dir);
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // the pull request\n');
	const headOid = commitFiles(dir, ['src/a.php'], 'the pull request');
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { branches: { 'pr/7': { pullRequest: 7, headOid, baseOid: headOid, files: ['src/a.php'] } } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
	fs.appendFileSync(path.join(dir, 'src', 'a.php'), '// mine\n');

	const res = await main.invoke('git:revert-file', dir, 'src/a.php');

	assert.equal(res.ok, true);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.php'), 'utf8'), '<?php // the pull request\n');
	assert.equal(res.changedCount, 0);
});

test('git:update-trunk hands the update to trunk-update and streams its log back', async () => {
	let called;
	const started = new Promise((resolve) => { called = resolve; });
	// Never resolves: the handler's work after the update is store writes, which
	// are not what this test is about and need an Electron app to succeed.
	const updateToLatestTrunk = spy((options) => { called(options); return new Promise(() => {}); });
	// The handler parks the active ticket branch before updating (#108), which
	// reads the registry — so this needs a settings store, or `getStore()` would
	// start the real `import('electron-store')`. See the guard test below.
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { branches: {} } } });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { updateToLatestTrunk } }
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	const options = await started;

	assert.equal(options.dir, '/sites/wp');
	// No URL: the update fetches from the checkout's own origin (#359). The
	// children it spawns are tracked for the quit sweep, like every write.
	assert.equal('url' in options, false);
	assert.equal(typeof options.onChild, 'function');

	// The module reports progress by calling back, and the renderer only sees it
	// if the handler forwards it under the id it just handed out.
	options.onLog('Fetching…\n');
	assert.deepEqual(event.sent, [
		{ channel: 'git:update-trunk:log', payload: { updateId, data: 'Fetching…\n' } }
	]);
});

// An update that dies after the forced checkout has already reset the tree
// (#184): the "incomplete" flag is still true, but the patch went with the
// reset, so its record cannot be allowed to outlive it — that is precisely the
// phantom the revert then cannot find.
test('git:update-trunk drops the applied-patch record when it fails after the checkout', async () => {
	const updateToLatestTrunk = spy(async () => {
		const e = new Error('worktree write failed');
		e.stage = 'checkout';
		e.worktreeReset = true;
		throw e;
	});
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'PR #8913', text: 'STORED' } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { updateToLatestTrunk } } });

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForSend(event, 'git:update-trunk:done');

	const done = await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);
	assert.equal(done.stage, 'checkout');
	assert.equal(settings.values.siteMeta['/sites/wp'].updateIncomplete, true);
	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch, null);
});

// The flag and the clear are one change, so one write (#474). Split, a quit
// between them stores the flag beside a record for a patch the reset already
// took off disk.
test('git:update-trunk stores the incomplete flag and the cleared record in one write', async () => {
	const updateToLatestTrunk = spy(async () => {
		const e = new Error('worktree write failed');
		e.stage = 'checkout';
		e.worktreeReset = true;
		throw e;
	});
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'PR #8913', text: 'STORED' } } }
	});
	const stored = [];
	const store = await settings.stubs['./settings-store'].getStore();
	const set = store.set;
	store.set = (key, value) => {
		if (key === 'siteMeta') stored.push(structuredClone(value['/sites/wp']));
		set(key, value);
	};
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { updateToLatestTrunk } } });

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	const split = stored.filter((m) => m.updateIncomplete && m.appliedPatch);
	assert.deepEqual(split, [], 'no stored state has the flag beside the old record');
	assert.equal(stored.at(-1).updateIncomplete, true);
	assert.equal(stored.at(-1).appliedPatch, null);
});

// The stage is coarser than the reset: it is set before the index walk and the
// ref write, either of which can fail with every file still in place. Reading
// it as "the tree was reset" would discard the only copy of a patch that is
// still applied, which is the failure #184 describes, inverted.
test('git:update-trunk keeps the applied-patch record when the checkout never started', async () => {
	const updateToLatestTrunk = spy(async () => {
		const e = new Error('could not read the index');
		e.stage = 'checkout';
		e.worktreeReset = false;
		throw e;
	});
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'PR #8913', text: 'STORED' } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { updateToLatestTrunk } } });

	const event = createIpcEvent();
	await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForSend(event, 'git:update-trunk:done');

	assert.equal(settings.values.siteMeta['/sites/wp'].updateIncomplete, true, 'the rebuild hint still applies');
	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch.text, 'STORED');
});

// A fetch failure moved nothing, so a patch still in the tree keeps its record.
test('git:update-trunk keeps the applied-patch record when the fetch fails', async () => {
	const updateToLatestTrunk = spy(async () => { throw new Error('offline'); });
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'PR #8913', text: 'STORED' } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { updateToLatestTrunk } } });

	const event = createIpcEvent();
	await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForSend(event, 'git:update-trunk:done');

	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch.text, 'STORED');
});

test('sites:add seeds the local excludes and registers the directory, writing no Git config', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-add-');
	const settings = fakeSettingsStore({ sites: [], siteMeta: {} });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const sites = await main.invoke('sites:add', dir);

	assert.deepEqual(sites, [dir]);
	assert.match(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), /\.claude/);
	// A checkout a host Git made is adopted as it is: the CRLF view the reads
	// and writes carry on Windows is per command, never written to the repo.
	assert.doesNotMatch(fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8'), /autocrlf/);
});

// --- git:get-patch -> src/trunk-update.js + src/git-update.cjs -----------

// Patch generation is the one delegation that needs a real repository:
// normalizeEol is called per file, on content read out of the object store.
test('git:get-patch normalizes both sides of the diff through git-update', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-');
	fs.writeFileSync(path.join(dir, 'text.txt'), 'line1\nline2\n');
	const head = commitFiles(dir, ['text.txt'], 'init');
	// Without it the handler falls back to fetching wordpress-develop, and this
	// suite does not touch the network.
	gitOk(['update-ref', 'refs/remotes/origin/trunk', head], dir);
	fs.writeFileSync(path.join(dir, 'text.txt'), 'line1\nline2\nline3\n');

	const real = require('../../src/git-update.cjs');
	const normalizeEol = spy(real.normalizeEol);
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'./git-update.cjs': { normalizeEol }
		}
	});

	const result = await main.invoke('git:get-patch', dir);

	assert.equal(result.ok, true);
	assert.match(result.patch, /\+line3/);
	// A CRLF checkout is otherwise a diff of every line in the file (#94), so
	// both sides have to go through the module — the committed blob and what is
	// on disk now.
	assert.equal(normalizeEol.calls.length, 2);
});

// The `git.add` loop that used to stage every untracked file before diffing was
// removed in #108 on the grounds that statusMatrix reports them unaided. This is
// the test that makes that claim falsifiable through the real handler: a new file
// must reach the patch, and the contributor's index must be no dirtier for it.
test('git:get-patch includes an untracked file without staging it (issues #108, #85)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-');
	fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
	fs.writeFileSync(path.join(dir, 'text.txt'), 'line1\n');
	commitFiles(dir, ['.gitignore', 'text.txt'], 'init');

	fs.writeFileSync(path.join(dir, 'brand-new.php'), '<?php // a file the contributor added\n');
	// Ignored, and must stay out of the patch however the diff is computed.
	fs.mkdirSync(path.join(dir, 'node_modules'));
	fs.writeFileSync(path.join(dir, 'node_modules', 'junk.js'), 'noise\n');

	const main = loadMain({ stubs: { ...silentLogging() } });
	const before = statusScan(dir);
	const result = await main.invoke('git:get-patch', dir);

	assert.equal(result.ok, true);
	assert.match(result.patch, /brand-new\.php/, 'a new file is the common case and must be in the patch');
	assert.match(result.patch, /\+<\?php \/\/ a file the contributor added/);
	assert.doesNotMatch(result.patch, /node_modules/, 'gitignored paths stay out');
	assert.deepEqual(
		statusScan(dir),
		before,
		'generating a patch must not stage anything into the contributor\'s index (#85)'
	);
});

test('git:get-patch excludes local coding-agent directories from a managed site (issue #19)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-agent-exclude-');
	fs.writeFileSync(path.join(dir, 'README.md'), 'managed wordpress-develop site\n');
	commitFiles(dir, ['README.md'], 'init');
	fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'build/\n');

	const agentArtifacts = [
		'.claude/settings.local.json',
		'.codex/config.toml',
		'.agents/skills/local/SKILL.md',
		'.cursor/rules/local.mdc',
		'.windsurf/rules/local.md',
		'.gemini/settings.json',
		'.cline/rules/local.md',
		'.clinerules/local.md'
	];
	for (const filepath of agentArtifacts) {
		fs.mkdirSync(path.dirname(path.join(dir, filepath)), { recursive: true });
		fs.writeFileSync(path.join(dir, filepath), 'local agent configuration\n');
	}
	fs.appendFileSync(path.join(dir, 'README.md'), 'real contributor edit\n');

	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } }).stubs
		}
	});
	await main.invoke('site:status', dir);
	const seededExclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
	for (const directory of ['.claude', '.codex', '.agents', '.cursor', '.windsurf', '.gemini', '.cline', '.clinerules']) {
		assert.match(seededExclude, new RegExp(`^/${directory.replace('.', '\\.')}/$`, 'm'));
	}

	const result = await main.invoke('git:get-patch', dir);

	assert.equal(result.ok, true);
	assert.match(result.patch, /README\.md/, 'the contributor\'s WordPress change stays visible');
	for (const filepath of agentArtifacts) {
		assert.doesNotMatch(result.patch, new RegExp(filepath.split('/')[0].replace('.', '\\.')));
	}
	const exclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
	assert.match(exclude, /^build\/$/m, 'existing per-site excludes survive');

	await main.invoke('git:get-patch', dir);
	const afterSecondPatch = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
	assert.equal(
		afterSecondPatch.split('# WordPress Contributor Toolkit local excludes').length - 1,
		1,
		'the managed block is added only once'
	);
});

// A site seeded before #737 already has the agent block, which is written only
// once, so the editor folders have to arrive in a block of their own.
test('site:status excludes editor folders from a site seeded before they were added (issue #737)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-editor-exclude-');
	fs.writeFileSync(path.join(dir, 'README.md'), 'managed wordpress-develop site\n');
	commitFiles(dir, ['README.md'], 'init');
	fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '# WordPress Contributor Toolkit local excludes\n/.claude/\n');

	const editorArtifacts = [
		'.idea/workspace.xml',
		'.vscode/settings.json',
		'.vs/slnx.sqlite',
		'.fleet/settings.json',
		'.zed/settings.json',
		'.nova/Configuration.json'
	];
	for (const filepath of editorArtifacts) {
		fs.mkdirSync(path.dirname(path.join(dir, filepath)), { recursive: true });
		fs.writeFileSync(path.join(dir, filepath), 'local editor configuration\n');
	}
	fs.appendFileSync(path.join(dir, 'README.md'), 'real contributor edit\n');

	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } }).stubs
		}
	});
	await main.invoke('site:status', dir);
	const result = await main.invoke('git:get-patch', dir);

	assert.equal(result.ok, true);
	assert.match(result.patch, /README\.md/, 'the contributor\'s WordPress change stays visible');
	for (const filepath of editorArtifacts) {
		assert.doesNotMatch(result.patch, new RegExp(filepath.split('/')[0].replace('.', '\\.') + '/'));
	}

	await main.invoke('site:status', dir);
	const exclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
	assert.equal(exclude.split('# WordPress Contributor Toolkit editor folders').length - 1, 1, 'the editor block is added only once');
	assert.equal(exclude.split('# WordPress Contributor Toolkit local excludes').length - 1, 1, 'the agent block is not written again');
});

// The Xdebug setup for Sublime Text asks for a .sublime-project in the site's
// folder (#758). A site seeded before then has the editor block, written only
// once, so the project file arrives in a block of its own.
test('site:status excludes a Sublime Text project from a site seeded before it was added (issue #758)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-sublime-exclude-');
	fs.writeFileSync(path.join(dir, 'README.md'), 'managed wordpress-develop site\n');
	commitFiles(dir, ['README.md'], 'init');
	fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '# WordPress Contributor Toolkit local excludes\n/.claude/\n# WordPress Contributor Toolkit editor folders\n/.vscode/\n');
	fs.writeFileSync(path.join(dir, 'wordpress.sublime-project'), '{}\n');
	fs.writeFileSync(path.join(dir, 'wordpress.sublime-workspace'), '{}\n');
	fs.appendFileSync(path.join(dir, 'README.md'), 'real contributor edit\n');

	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } }).stubs
		}
	});
	await main.invoke('site:status', dir);
	const result = await main.invoke('git:get-patch', dir);

	assert.equal(result.ok, true);
	assert.match(result.patch, /README\.md/, 'the contributor\'s WordPress change stays visible');
	assert.doesNotMatch(result.patch, /sublime-project/);
	assert.doesNotMatch(result.patch, /sublime-workspace/);

	await main.invoke('site:status', dir);
	const exclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
	assert.equal(exclude.split('# WordPress Contributor Toolkit Sublime Text').length - 1, 1, 'the Sublime Text block is added only once');
});

// --- what the patch says about deletions, additions and binaries (#85) ---

// A repository with a committed base, for the generation tests below. Returns
// the directory; callers mutate the worktree and then invoke the handler.
// Shaped like a site the app cloned (git-clone.cjs): `core.autocrlf=false`
// keeps the tree LF on Windows too. Without it these repositories look like
// checkouts a host Git made, and on Windows the reads and `git apply` carry
// the CRLF view for those (crlfArgs), so a byte-for-byte assertion on what a
// generated patch wrote would see CRLF where the patch said LF.
async function patchRepo(t, files) {
	const dir = initRepo(tempDir(t, 'ipc-wiring-patch-'));
	for (const [name, content] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, name), content);
	}
	commitFiles(dir, Object.keys(files), 'init');
	return dir;
}

// With an empty store of its own: `git:unsubmitted-work` reads the branch's
// record since #669, to compare with the applied change, and the real store
// would load the real electron package. Nothing here is registered, which is
// what these tests have always run with.
function patchMain() {
	return loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore().stubs } });
}

// The patch is what a contributor hands over, so a change it does not mention
// did not happen as far as anyone reviewing it can tell. A removed file used to
// fall out of the diff entirely: the status matrix reports it, but with no
// working copy to read the new side was defaulted to the old one and the file
// compared equal to itself.
test('git:get-patch reports a deleted file as a deletion (#85)', async (t) => {
	const dir = await patchRepo(t, { 'gone.php': '<?php // removed\n', 'kept.php': '<?php // stays\n' });
	fs.rmSync(path.join(dir, 'gone.php'));

	const result = await patchMain().invoke('git:get-patch', dir);

	assert.equal(result.ok, true);
	assert.match(result.patch, /--- a\/gone\.php/);
	assert.match(result.patch, /\+\+\+ \/dev\/null/, 'the absent side has to be named /dev/null');
	assert.match(result.patch, /^-<\?php \/\/ removed/m);
	assert.doesNotMatch(result.patch, /kept\.php/, 'an untouched file stays out');
});

// `/dev/null` is not decoration: patch-plan.cjs reads add and delete from the
// filename alone, never from "the hunk removes every line". Named `b/gone.php`
// the app's own reader calls this a modification, and the applier writes an
// empty file where the patch said remove.
test('a generated deletion parses back as a deletion, not an empty file (#85)', async (t) => {
	const dir = await patchRepo(t, { 'gone.php': '<?php // removed\n' });
	fs.rmSync(path.join(dir, 'gone.php'));

	const { patch } = await patchMain().invoke('git:get-patch', dir);
	const parsed = require('../../src/patch-plan.cjs').parsePatchFiles(patch);

	assert.equal(parsed.ok, true, parsed.error);
	assert.deepEqual(parsed.files.map((f) => [f.kind, f.path]), [['delete', 'gone.php']]);
});

// The same rule on the other side. An addition named `a/<path>` parses as a
// modification, and the applier refuses it — "is not in this checkout".
test('a generated addition parses back as an addition (#85)', async (t) => {
	const dir = await patchRepo(t, { 'kept.php': '<?php // stays\n' });
	fs.writeFileSync(path.join(dir, 'added.php'), '<?php // new\n');

	const { patch } = await patchMain().invoke('git:get-patch', dir);
	const parsed = require('../../src/patch-plan.cjs').parsePatchFiles(patch);

	assert.equal(parsed.ok, true, parsed.error);
	assert.deepEqual(parsed.files.map((f) => [f.kind, f.path]), [['add', 'added.php']]);
});

// The bytes, not the round trip: jsdiff decides the `\ No newline at end of
// file` marker from the new side, and a deletion's new side is the empty
// string — so it stamps every deletion as if the removed file had lacked a
// trailing newline. The marker attaches to the preceding `-` line, so on a
// file that did end in one it asserts something false about the old side and
// `git apply` refuses the patch. All of it, unrelated files included, since it
// is all-or-nothing. The app's own applier tolerates the lie, which is exactly
// why this is checked here and not through applyPatchToDir.
test('a deletion does not claim the removed file lacked a trailing newline (#85)', async (t) => {
	const dir = await patchRepo(t, { 'gone.php': '<?php // removed\n' });
	fs.rmSync(path.join(dir, 'gone.php'));

	const { patch } = await patchMain().invoke('git:get-patch', dir);

	assert.match(patch, /^-<\?php \/\/ removed$/m);
	assert.doesNotMatch(patch, /No newline at end of file/);
});

// The other side of it: when the file really had no trailing newline the
// marker is true and load-bearing — `git apply` refuses the patch without it.
test('a deletion keeps the marker when the removed file really lacked a newline (#85)', async (t) => {
	const dir = await patchRepo(t, { 'gone.php': 'one\ntwo' });
	fs.rmSync(path.join(dir, 'gone.php'));

	const { patch } = await patchMain().invoke('git:get-patch', dir);

	assert.match(patch, /^-two\n\\ No newline at end of file$/m);
});

// The round trip is the point: this app reads its own patches back when a
// mentor applies one (#166), so what it emits has to survive its own applier.
async function roundTrip(t, base, mutate) {
	const source = await patchRepo(t, base);
	mutate(source);
	const { patch } = await patchMain().invoke('git:get-patch', source);

	const target = await patchRepo(t, base);
	const applied = await require('../../src/patch-apply').applyPatchToDir({ dir: target, patchText: patch });
	return { patch, applied, target };
}

test('a generated patch applies into another checkout, deletions and all (#85)', async (t) => {
	const { applied, target } = await roundTrip(t, {
		'gone.php': '<?php // removed\n',
		'edited.php': 'line1\nline2\n'
	}, (dir) => {
		fs.rmSync(path.join(dir, 'gone.php'));
		fs.writeFileSync(path.join(dir, 'edited.php'), 'line1\nline2\nline3\n');
		fs.writeFileSync(path.join(dir, 'added.php'), '<?php // new\n');
	});

	assert.equal(applied.ok, true, applied.error);
	assert.equal(fs.existsSync(path.join(target, 'gone.php')), false, 'the deletion has to actually delete');
	assert.equal(fs.readFileSync(path.join(target, 'edited.php'), 'utf8'), 'line1\nline2\nline3\n');
	assert.equal(fs.readFileSync(path.join(target, 'added.php'), 'utf8'), '<?php // new\n');
});

// Files without a trailing newline are the case that catches the blank line
// this generator used to put between sections: jsdiff keeps reading past the
// `\ No newline at end of file` marker, so the separator became a phantom
// context line and the section stopped applying to the very file it described.
test('a generated patch applies when the files have no trailing newline (#85)', async (t) => {
	const { applied, target } = await roundTrip(t, {
		'gone.php': 'one\ntwo',
		'edited.php': 'line1\nline2'
	}, (dir) => {
		fs.rmSync(path.join(dir, 'gone.php'));
		fs.writeFileSync(path.join(dir, 'edited.php'), 'line1\nline2\nline3');
	});

	assert.equal(applied.ok, true, applied.error);
	assert.equal(fs.existsSync(path.join(target, 'gone.php')), false);
	assert.equal(fs.readFileSync(path.join(target, 'edited.php'), 'utf8'), 'line1\nline2\nline3');
});

// The patch a contributor hands over is applied by whoever receives it with
// `git apply`, so the app's own output has to pass the same tool it now uses
// to apply patches (#385): every shape the generator emits, checked by the
// bundled Git against a second checkout of the same base.
test('a generated patch is accepted by git apply --check, every shape the generator emits (#85, #385)', async (t) => {
	const base = {
		'gone.php': '<?php // removed\n',
		'edited.php': 'line1\nline2\n',
		'noeol.php': 'one\ntwo',
		'empty-gone.php': '',
		'image.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])
	};
	const source = await patchRepo(t, base);
	fs.rmSync(path.join(source, 'gone.php'));
	fs.rmSync(path.join(source, 'empty-gone.php'));
	fs.writeFileSync(path.join(source, 'edited.php'), 'line1\nline2\nline3\n');
	fs.writeFileSync(path.join(source, 'noeol.php'), 'one\ntwo\nthree');
	fs.writeFileSync(path.join(source, 'added.php'), '<?php // new\n');
	fs.writeFileSync(path.join(source, 'empty-added.php'), '');
	fs.writeFileSync(path.join(source, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
	const { patch } = await patchMain().invoke('git:get-patch', source);

	const target = await patchRepo(t, base);
	const file = path.join(target, '..', `${path.basename(target)}.diff`);
	t.after(() => fs.rmSync(file, { force: true }));
	fs.writeFileSync(file, patch);
	const check = bin(['apply', '--check', '-p1', file], target);
	assert.equal(check.status, 0, check.stderr);
	assert.match(patch, /image\.png/, 'the binary file is named above the patch');
	assert.equal(bin(['apply', '-p1', file], target).status, 0);
	assert.equal(fs.readFileSync(path.join(target, 'noeol.php'), 'utf8'), 'one\ntwo\nthree');
	assert.equal(fs.existsSync(path.join(target, 'gone.php')), false);
	assert.equal(fs.existsSync(path.join(target, 'empty-gone.php')), false);
	assert.equal(fs.readFileSync(path.join(target, 'empty-added.php'), 'utf8'), '');
});

// --- empty files added and deleted (#311) ---------------------------------

// The generator used to compare the two sides' text before consulting the
// status codes that say which side the file is on. An added empty file renders
// '' on both sides, so it came out "unchanged" and was skipped — a contributor
// adding a placeholder was told their ticket had no changes at all.
test('an added empty file reaches the patch (#311)', async (t) => {
	const dir = await patchRepo(t, { 'kept.php': '<?php // stays\n' });
	fs.writeFileSync(path.join(dir, 'placeholder.php'), '');

	const { patch } = await patchMain().invoke('git:get-patch', dir);

	assert.match(patch, /^new file mode 100644$/m, 'an empty file has no line to diff, so the header is what carries it');
	assert.match(patch, /^--- \/dev\/null$/m);
	assert.match(patch, /^\+\+\+ b\/placeholder\.php$/m);
	assert.doesNotMatch(patch, /No changes\./, 'the tree is not unchanged');
});

// The same on the other side: deleting a file that was already empty.
test('a deleted empty file reaches the patch (#311)', async (t) => {
	const dir = await patchRepo(t, { 'placeholder.php': '', 'kept.php': '<?php // stays\n' });
	fs.rmSync(path.join(dir, 'placeholder.php'));

	const { patch } = await patchMain().invoke('git:get-patch', dir);

	assert.match(patch, /^deleted file mode 100644$/m);
	assert.match(patch, /^--- a\/placeholder\.php$/m);
	assert.match(patch, /^\+\+\+ \/dev\/null$/m);
	assert.doesNotMatch(patch, /No changes\./);
});

// `/dev/null` has to survive the round trip for an empty file too: it is the
// only thing this app's reader classifies an add or a delete from (#85), and a
// section with no hunk is the shape jsdiff hands back for a rename and for
// prose that is not a patch at all.
test('a generated empty addition parses back as an addition (#311)', async (t) => {
	const dir = await patchRepo(t, { 'kept.php': '<?php // stays\n' });
	fs.writeFileSync(path.join(dir, 'placeholder.php'), '');

	const { patch } = await patchMain().invoke('git:get-patch', dir);
	const parsed = require('../../src/patch-plan.cjs').parsePatchFiles(patch);

	assert.equal(parsed.ok, true, parsed.error);
	assert.deepEqual(parsed.files.map((f) => [f.kind, f.path]), [['add', 'placeholder.php']]);
});

test('a generated empty deletion parses back as a deletion (#311)', async (t) => {
	const dir = await patchRepo(t, { 'placeholder.php': '', 'kept.php': '<?php // stays\n' });
	fs.rmSync(path.join(dir, 'placeholder.php'));

	const { patch } = await patchMain().invoke('git:get-patch', dir);
	const parsed = require('../../src/patch-plan.cjs').parsePatchFiles(patch);

	assert.equal(parsed.ok, true, parsed.error);
	assert.deepEqual(parsed.files.map((f) => [f.kind, f.path]), [['delete', 'placeholder.php']]);
});

// And it has to apply, alongside an ordinary edit in the same patch — the
// mixed case is the one that would break everything else if the empty section
// were malformed, since applying is all-or-nothing.
test('a generated patch carries empty additions and deletions into another checkout (#311)', async (t) => {
	const { applied, target } = await roundTrip(t, {
		'was-empty.php': '',
		'edited.php': 'line1\nline2\n'
	}, (dir) => {
		fs.rmSync(path.join(dir, 'was-empty.php'));
		fs.writeFileSync(path.join(dir, 'placeholder.php'), '');
		fs.writeFileSync(path.join(dir, 'edited.php'), 'line1\nline2\nline3\n');
	});

	assert.equal(applied.ok, true, applied.error);
	assert.equal(fs.existsSync(path.join(target, 'was-empty.php')), false, 'the empty deletion has to actually delete');
	assert.equal(fs.readFileSync(path.join(target, 'placeholder.php'), 'utf8'), '', 'the empty addition has to actually create');
	assert.equal(fs.readFileSync(path.join(target, 'edited.php'), 'utf8'), 'line1\nline2\nline3\n');
});

// The card's note reads the same classification, so the omission was silent on
// both surfaces: nothing on screen suggested a file had been dropped.
test('git:unsubmitted-work counts empty files added and deleted (#311, #239)', async (t) => {
	const dir = await patchRepo(t, { 'was-empty.php': '', 'kept.php': '<?php // stays\n' });
	fs.rmSync(path.join(dir, 'was-empty.php'));
	fs.writeFileSync(path.join(dir, 'placeholder.php'), '');

	const wide = await patchMain().invoke('git:unsubmitted-work', dir);

	assert.equal(wide.ok, true, wide.error);
	assert.deepEqual(wide.files.sort(), ['placeholder.php', 'was-empty.php']);
	assert.equal(wide.changedCount, 2);
});

// The other side of the condition #311 narrowed. A file that exists on both
// sides and differs only in line endings — the churn a CRLF checkout produces
// on Windows — is still nothing, and must reach neither the patch nor the note.
// Without this, widening the existence test to cover empty adds and deletes
// would be indistinguishable from dropping the text comparison altogether.
test('a file that differs only in line endings is still no change (#311, #85)', async (t) => {
	const dir = await patchRepo(t, { 'text.php': '<?php // one\n// two\n' });
	fs.writeFileSync(path.join(dir, 'text.php'), '<?php // one\r\n// two\r\n');

	const main = patchMain();
	const { patch } = await main.invoke('git:get-patch', dir);
	const wide = await main.invoke('git:unsubmitted-work', dir);

	// Empty, not a sentence: the pane says "No changes." in the contributor's
	// language (#624).
	assert.equal(patch, '');
	assert.deepEqual(wide.files, []);
	assert.equal(wide.changedCount, 0);
});

// A unified diff cannot carry a binary, but dropping it without a word means a
// contributor hands over a patch that is missing a file they changed and has no
// way to know. Named above the diff, following the handoff header's placement,
// so the patch itself still parses.
test('a binary file is named above the patch instead of vanishing (#85)', async (t) => {
	const dir = await patchRepo(t, {
		'logo.png': Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]),
		'text.php': '<?php // stays\n'
	});
	// A different length on purpose: statusMatrix takes a stat shortcut, and a
	// same-size rewrite in the same millisecond reads as unchanged.
	fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x09, 0x09, 0x0a]));
	fs.writeFileSync(path.join(dir, 'text.php'), '<?php // edited\n');

	const { patch } = await patchMain().invoke('git:get-patch', dir);

	assert.match(patch, /^# 1 file is not in this patch — a text diff cannot carry binary content:$/m);
	assert.match(patch, /^#\s+logo\.png$/m);
	assert.match(patch, /^\+<\?php \/\/ edited/m, 'the text change is still there');
	const parsed = require('../../src/patch-plan.cjs').parsePatchFiles(patch);
	assert.equal(parsed.ok, true, parsed.error);
	assert.deepEqual(parsed.files.map((f) => f.path), ['text.php'], 'the notice is not mistaken for a file');
});

test('a tree whose only change is binary still reports no changes (#85)', async (t) => {
	const dir = await patchRepo(t, { 'logo.png': Buffer.from([0x89, 0x00, 0x01]) });
	fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x00, 0x02, 0x03]));

	const { patch } = await patchMain().invoke('git:get-patch', dir);

	assert.match(patch, /^# 1 file is not in this patch/m);
	// What the panel actually asks before offering Trac and the other
	// destinations — the sentinel is how it is spelled, not what is meant.
	assert.equal(require('../../src/renderer/diff-highlight.cjs').hasDiffLines(patch), false);
	assert.ok(!patch.includes('No changes.'), JSON.stringify(patch));
});

// The other entry point into the same patch path. It differs only in what it
// does with the result, a save dialog, so what is checked here is that it
// goes through it at all rather than assembling a diff of its own. A real
// repository rather than a path that is not one: reading the ticket's base
// is the handler's first step (#308), and a directory that is not a
// repository now stops there with "the base could not be read" instead of
// reaching the patch path this test is about.
test('git:save-patch goes through the patch path, from the base the walk compares against', async (t) => {
	const dir = await fixtureRepo(t);
	// A base that cannot be read ends the handler in the shared walk, before
	// any diff: reaching `resolveRef(dir, 'HEAD')` puts it on that path.
	const resolveRef = spy(async () => { throw new Error('not a repository'); });
	const main = loadMain({ stubs: { ...silentLogging(), './git-read.cjs': { resolveRef } } });

	await main.invoke('git:save-patch', dir);

	assert.deepEqual(resolveRef.calls[0], [dir, 'HEAD']);
});

// --- git:save-patch -> src/patch-provenance.cjs (#166) -------------------

// A repository the patch path can actually run against, so the handler reaches
// the provenance step instead of stopping at the first git call.
async function fixtureRepo(t) {
	const dir = adoptedRepo(t, 'ipc-wiring-handoff-');
	fs.writeFileSync(path.join(dir, 'text.txt'), 'line1\n');
	const head = commitFiles(dir, ['text.txt'], 'init');
	// Without it the handler falls back to fetching wordpress-develop.
	gitOk(['update-ref', 'refs/remotes/origin/trunk', head], dir);
	fs.writeFileSync(path.join(dir, 'text.txt'), 'line1\nline2\n');
	return dir;
}

// The header is what makes a handed-off patch worth handing off: without it the
// file says nothing about who wrote it, and the props go to whoever pushes it.
// The values come from the store rather than from the caller, so the renderer
// cannot put someone else's handle or another site's base on a patch.
test('git:save-patch with handoff asks patch-provenance for the header and the name', async (t) => {
	const dir = await fixtureRepo(t);
	const buildProvenanceHeader = spy(() => '# header\n\n');
	const handoffFilename = spy(() => '62281.janedoe.diff');
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({
				siteMeta: { [dir]: { tracTicket: 62281, trunkOid: 'abcdef1234567890', trunkDate: '2026-08-05T09:14:00.000Z' } },
				preferences: { wporgHandle: 'janedoe', contributionEvent: 'WordCamp Europe 2026' }
			}).stubs,
			'./patch-provenance.cjs': { buildProvenanceHeader, handoffFilename }
		}
	});

	// The dialog is canceled by default, which is far enough: both calls happen
	// before it, and nothing is written to the contributor's disk.
	await main.invoke('git:save-patch', dir, { handoff: true });

	assert.equal(buildProvenanceHeader.calls.length, 1);
	const details = buildProvenanceHeader.calls[0][0];
	assert.equal(details.handle, 'janedoe');
	assert.equal(details.event, 'WordCamp Europe 2026');
	assert.equal(details.ticketId, 62281);
	assert.equal(details.trunkOid, 'abcdef1234567890');
	assert.equal(details.trunkDate, '2026-08-05T09:14:00.000Z');
	assert.ok(details.generatedAt, 'the header has to be able to say when this was made');

	assert.deepEqual(handoffFilename.calls, [[{ handle: 'janedoe', ticketId: 62281 }]]);
	assert.equal(main.calls.showSaveDialog.length, 1);
	assert.equal(path.basename(main.calls.showSaveDialog[0].defaultPath), '62281.janedoe.diff');
});

// A handoff header names the base the patch was diffed against, and on a ticket
// branch that is the trunk the branch was born at — not the site's current
// trunk, which "Update to latest trunk" moves forward while existing branches
// stay where they were (#108). A header pointing at a commit the patch was never
// diffed against sends the mentor applying it to the wrong tree. The date is
// read off that same commit rather than the site record, so the two halves of
// the line cannot describe different commits.
test('git:save-patch with handoff dates the header from the branch base, not the site trunk', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-branch-base-');

	fs.writeFileSync(path.join(dir, 'text.txt'), 'line1\n');
	const bornAt = commitFiles(dir, ['text.txt'], 'trunk as it was');

	// Trunk moves on after the branch exists — the case the site record gets
	// right for trunk and wrong for every branch already open.
	gitOk(['branch', 'ticket/62281', bornAt], dir);
	fs.writeFileSync(path.join(dir, 'upstream.txt'), 'landed later\n');
	const trunkNow = commitFiles(dir, ['upstream.txt'], 'trunk today');
	gitOk(['checkout', '--force', 'ticket/62281'], dir);
	fs.writeFileSync(path.join(dir, 'text.txt'), 'line1\nthe contributor\n');

	const buildProvenanceHeader = spy(() => '# header\n\n');
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({
				siteMeta: {
					[dir]: {
						tracTicket: 62281,
						trunkOid: trunkNow,
						trunkDate: '2026-08-08T09:00:00.000Z',
						branches: { 'ticket/62281': { tracTicket: 62281, baseOid: bornAt } }
					}
				},
				preferences: { wporgHandle: 'janedoe' }
			}).stubs,
			'./patch-provenance.cjs': { buildProvenanceHeader, handoffFilename: () => '62281.janedoe.diff' }
		}
	});

	await main.invoke('git:save-patch', dir, { handoff: true });

	const details = buildProvenanceHeader.calls[0][0];
	assert.equal(details.trunkOid, bornAt, 'the header names the base the patch was diffed against');
	assert.notEqual(details.trunkOid, trunkNow);

	const { committerTimestamp } = commitMeta(dir, bornAt);
	assert.equal(details.trunkDate, new Date(committerTimestamp * 1000).toISOString());
	assert.notEqual(details.trunkDate, '2026-08-08T09:00:00.000Z', 'the site record dates a different commit');
});

// The other callers — the Trac destination and the save-before-update prompt —
// produce the file that gets attached to a ticket, which carries no header by
// convention. A handler that headed every patch would change what those two do.
test('git:save-patch without options is the bare diff under the name it always had', async (t) => {
	const dir = await fixtureRepo(t);
	const buildProvenanceHeader = spy(() => '# header\n\n');
	const handoffFilename = spy(() => 'should-not-be-used.diff');
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ preferences: { wporgHandle: 'janedoe' } }).stubs,
			'./patch-provenance.cjs': { buildProvenanceHeader, handoffFilename }
		}
	});

	await main.invoke('git:save-patch', dir);

	assert.deepEqual(buildProvenanceHeader.calls, []);
	assert.deepEqual(handoffFilename.calls, []);
	assert.equal(path.basename(main.calls.showSaveDialog[0].defaultPath), 'wordpress.patch');
});

// The two tests above stop at the dialog, so neither sees what is written. This
// one runs the real patch-provenance module all the way to the file, because
// the header being *above* the diff is the whole of its usefulness: the same
// lines appended after it would land inside the last hunk's context and stop
// the patch applying anywhere.
for (const projectType of ['core', 'gutenberg']) test(`git:save-patch handoff names the ${projectType} work item and remains a valid patch`, async (t) => {
	const dir = await fixtureRepo(t);
	const target = path.join(dir, '..', `handoff-${process.pid}.diff`);
	t.after(() => fs.rmSync(target, { force: true }));

	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({
				siteMeta: { [dir]: { tracTicket: 62281, projectType } },
				preferences: { wporgHandle: 'janedoe', contributionEvent: 'WordCamp Europe 2026' }
			}).stubs
		}
	});
	main.dialogResults.showSaveDialog = { canceled: false, filePath: target };

	const result = await main.invoke('git:save-patch', dir, { handoff: true });
	assert.equal(result.ok, true, result.error);

	const written = fs.readFileSync(target, 'utf8');
	assert.ok(written.startsWith('# WordPress Contributor Toolkit patch\n'), written.slice(0, 200));
	assert.ok(written.includes('# Contributor: janedoe (wordpress.org)'));
	assert.ok(written.includes('# Event: WordCamp Europe 2026'));
	if (projectType === 'gutenberg') {
		assert.ok(written.includes('# Issue: https://github.com/WordPress/gutenberg/issues/62281'));
		assert.doesNotMatch(written, /core\.trac\.wordpress\.org|# Ticket:/);
	} else {
		assert.ok(written.includes('# Ticket: https://core.trac.wordpress.org/ticket/62281'));
	}
	assert.ok(written.indexOf('# Generated:') < written.indexOf('---'), 'the header has to precede the diff');

	// The app reads its own patches back when someone applies one, so a mentor's
	// copy of this file has to survive the round trip.
	const parsed = require('../../src/patch-plan.cjs').parsePatchFiles(written);
	assert.equal(parsed.ok, true, parsed.error);
	assert.deepEqual(parsed.files.map((f) => f.path), ['text.txt']);
});

// An applied pull request is a named layer, not the current contributor's
// work. The app cannot split later edits out of that layer reliably, so it may
// save the combined checkout as an unattributed backup but must not prepare it
// for submission under a new owner (#328).
test('git:save-patch refuses submission destinations while a patch is applied, but still saves a copy (#328)', async (t) => {
	const dir = await fixtureRepo(t);
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, appliedPatch: { label: 'PR #6717', text: 'STORED' } } },
		preferences: { wporgHandle: 'janedoe' }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const handoff = await main.invoke('git:save-patch', dir, { handoff: true });
	const trac = await main.invoke('git:save-patch', dir, { destination: 'trac' });

	assert.deepEqual(handoff, {
		ok: false,
		reason: 'applied-patch',
		error: 'PR #6717 is applied. Revert it before submitting this checkout as your own work.'
	});
	assert.deepEqual(trac, handoff);
	assert.deepEqual(main.calls.showSaveDialog, [], 'a refused submission must not create a file');

	const copy = await main.invoke('git:save-patch', dir);
	assert.equal(copy.canceled, true);
	assert.equal(main.calls.showSaveDialog.length, 1, 'an unattributed backup remains available');
});

// The refusal is shown in the patch pane as it is, so it is said whole in the
// locale main applied, with the patch's name put into it, or a sentence of its
// own for a patch with no name on record (#630).
test('git:save-patch words its refusal in the locale main applied, with and without the patch\'s name (#630)', async (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => removeFilter('i18n.gettext', 'test/pseudo-locale'));
	const said = [];
	for (const appliedPatch of [{ label: 'PR #6717', text: 'STORED' }, { text: 'STORED' }]) {
		const dir = await fixtureRepo(t);
		const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { tracTicket: 62281, appliedPatch } } });
		const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
		said.push((await main.invoke('git:save-patch', dir, { handoff: true })).error);
	}

	assert.deepEqual(said, [
		pseudoLocalize('%s is applied. Revert it before submitting this checkout as your own work.').replace('%s', 'PR #6717'),
		pseudoLocalize('The patch you applied is applied. Revert it before submitting this checkout as your own work.')
	]);
});

// --- provenance:* -> src/wporg-handle.cjs + src/patch-provenance.cjs (#166) ---

// The handle becomes a filename and a line in a file other people read, so it
// is validated in the main process and not only in the window.
test('provenance:set-handle validates through wporg-handle before storing anything', async () => {
	const parseHandle = spy(() => ({ ok: false, error: 'nope' }));
	const settings = fakeSettingsStore();
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './wporg-handle.cjs': { parseHandle } }
	});

	const result = await main.invoke('provenance:set-handle', 'jane doe');

	assert.deepEqual(result, { ok: false, error: 'nope' });
	assert.deepEqual(parseHandle.calls, [['jane doe']]);
	assert.equal(settings.values.preferences, undefined, 'a refused handle must not be written');
});

test('provenance:set-handle stores the canonical handle the module returned, not what was typed', async () => {
	const parseHandle = spy(() => ({ ok: true, handle: 'janedoe' }));
	const settings = fakeSettingsStore();
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './wporg-handle.cjs': { parseHandle } }
	});

	assert.deepEqual(await main.invoke('provenance:set-handle', 'https://profiles.wordpress.org/JaneDoe/'), { ok: true, handle: 'janedoe' });
	assert.equal(settings.values.preferences.wporgHandle, 'janedoe');
});

// The event goes into the same header, so it is validated in the same place —
// and by the module that owns the header's line rules.
test('provenance:set-event validates through patch-provenance before storing anything', async () => {
	const parseEventName = spy(() => ({ ok: false, error: 'one line please' }));
	const settings = fakeSettingsStore();
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './patch-provenance.cjs': { parseEventName } }
	});

	const result = await main.invoke('provenance:set-event', 'WordCamp\n# Contributor: someoneelse');

	assert.deepEqual(result, { ok: false, error: 'one line please' });
	assert.deepEqual(parseEventName.calls, [['WordCamp\n# Contributor: someoneelse']]);
	assert.equal(settings.values.preferences, undefined, 'a refused event must not be written');
});

// Same shape as `sites:set-ticket`: clearing needs no second channel, and it
// must not be routed through the parser, which refuses an empty string. The
// event is the field this matters most for — a WordCamp ends.
test('provenance:set-handle and set-event forget the field on an empty ref', async () => {
	const parseHandle = spy(() => ({ ok: false, error: 'nope' }));
	const parseEventName = spy(() => ({ ok: false, error: 'nope' }));
	const settings = fakeSettingsStore({ preferences: { wporgHandle: 'janedoe', contributionEvent: 'WordCamp Europe 2026' } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./wporg-handle.cjs': { parseHandle },
			'./patch-provenance.cjs': { parseEventName }
		}
	});

	assert.deepEqual(await main.invoke('provenance:set-handle', '   '), { ok: true, handle: null });
	assert.deepEqual(await main.invoke('provenance:set-event', ''), { ok: true, event: null });
	assert.equal(settings.values.preferences.wporgHandle, null);
	assert.equal(settings.values.preferences.contributionEvent, null);
	assert.deepEqual(parseHandle.calls, []);
	assert.deepEqual(parseEventName.calls, []);
});

// One read for both, because the window asks once on load.
test('provenance:get reads the remembered handle and event', async () => {
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ preferences: { wporgHandle: 'janedoe', contributionEvent: 'WordCamp Europe 2026' } }).stubs
		}
	});

	assert.deepEqual(await main.invoke('provenance:get'), {
		ok: true,
		handle: 'janedoe',
		event: 'WordCamp Europe 2026'
	});
});

// --- settings:* -> src/settings.cjs (#559) --------------------------------

// What a setting is and what it accepts is the module's; the handler is the
// store and the disk. A read goes through the module too, so a value of the
// wrong kind in the store is answered with the fallback and not sent as is.
test('settings:get reads the store through settings.cjs', async () => {
	const readSettings = spy(() => ({ newSiteLocation: '/sites' }));
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ preferences: { newSiteLocation: '/sites', wporgHandle: 'janedoe' } }).stubs,
			'./settings.cjs': { readSettings, acceptSetting: () => { throw new Error('not asked'); } }
		}
	});

	assert.deepEqual(await main.invoke('settings:get'), { ok: true, settings: { newSiteLocation: '/sites' } });
	assert.deepEqual(readSettings.calls, [[{ newSiteLocation: '/sites', wporgHandle: 'janedoe' }]]);
});

test('settings:set asks settings.cjs before writing, writes what it returned, and answers with every setting', async () => {
	const acceptSetting = spy(() => ({ ok: true, value: '/sites' }));
	const readSettings = spy((preferences) => ({ newSiteLocation: preferences.newSiteLocation }));
	const settings = fakeSettingsStore({ preferences: { wporgHandle: 'janedoe' } });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './settings.cjs': { readSettings, acceptSetting } }
	});

	const result = await main.invoke('settings:set', 'newSiteLocation', '/sites/');

	assert.deepEqual(result, { ok: true, settings: { newSiteLocation: '/sites' } });
	assert.equal(acceptSetting.calls.length, 1);
	const [key, value, deps] = acceptSetting.calls[0];
	assert.equal(key, 'newSiteLocation');
	assert.equal(value, '/sites/');
	assert.equal(typeof deps.isAbsolute, 'function');
	assert.equal(typeof deps.isDirectory, 'function');
	// What the module returned, not what was sent; and the field beside it kept.
	assert.deepEqual(settings.values.preferences, { wporgHandle: 'janedoe', newSiteLocation: '/sites' });
});

test('settings:set writes nothing on a refusal, and passes the refusal on', async () => {
	const acceptSetting = spy(() => ({ ok: false, error: 'nope' }));
	const settings = fakeSettingsStore();
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './settings.cjs': { readSettings: () => ({}), acceptSetting } }
	});

	assert.deepEqual(await main.invoke('settings:set', 'newSiteLocation', '/gone'), { ok: false, error: 'nope' });
	assert.equal(settings.values.preferences, undefined, 'a refused setting must not be written');
});

// The disk, as the handler asks it on the module's behalf: a folder that is
// there is kept, one that is not is refused. The real module, on a real
// folder.
test('settings:set asks the disk whether the folder is there', async (t) => {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wpct-settings-'));
	t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
	const settings = fakeSettingsStore();
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	assert.deepEqual(await main.invoke('settings:set', 'newSiteLocation', folder), { ok: true, settings: { locale: null, phpVersion: '8.3', wpDebug: true, scriptDebug: true, xdebug: false, autoStartServer: false, autoStartWatch: false, quitBehavior: 'stop', theme: 'system', customBackground: '#fcfcfc', customPrimary: '#3858e9', newSiteLocation: folder, toolAccess: false, editor: null } });
	const gone = await main.invoke('settings:set', 'newSiteLocation', path.join(folder, 'gone'));
	assert.equal(gone.ok, false);
	assert.equal(settings.values.preferences.newSiteLocation, folder);
	const file = path.join(folder, 'a-file');
	fs.writeFileSync(file, '');
	assert.equal((await main.invoke('settings:set', 'newSiteLocation', file)).ok, false, 'a file is not a folder');
});

test('settings:set refuses a key that is not a setting without writing, whatever the value', async (t) => {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wpct-settings-'));
	t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
	const settings = fakeSettingsStore({ preferences: { wporgHandle: 'janedoe' } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	assert.equal((await main.invoke('settings:set', 'terminal', folder)).ok, false);
	assert.equal((await main.invoke('settings:set', '__proto__', folder)).ok, false);
	assert.equal((await main.invoke('settings:set', 'newSiteLocation', 'sites')).ok, false, 'a path that is not a full one');
	assert.deepEqual(settings.values.preferences, { wporgHandle: 'janedoe' });
});

// The editor a changed file opens in (#738) is one of the editors the
// detection table has for this platform, kept by its id.
test('settings:set keeps an editor the table has, and refuses one it does not (#738)', async () => {
	const settings = fakeSettingsStore();
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	assert.equal((await main.invoke('settings:set', 'editor', 'cursor')).settings.editor, 'cursor');
	assert.equal((await main.invoke('settings:set', 'editor', 'notepad')).ok, false);
	assert.equal(settings.values.preferences.editor, 'cursor');
	assert.equal((await main.invoke('settings:set', 'editor', null)).settings.editor, null);
});

// The theme (#560) is Electron's to apply: main gives it `nativeTheme`, and
// Chromium answers the page's `prefers-color-scheme` from that.
test('settings:set gives the theme to Electron as it is kept, and the fallback when it is forgotten (#560)', async () => {
	const settings = fakeSettingsStore();
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	assert.equal((await main.invoke('settings:set', 'theme', 'dark')).settings.theme, 'dark');
	assert.equal(main.electron.nativeTheme.themeSource, 'dark');
	assert.equal(settings.values.preferences.theme, 'dark');

	// A refusal leaves it.
	assert.equal((await main.invoke('settings:set', 'theme', 'blue')).ok, false);
	assert.equal(main.electron.nativeTheme.themeSource, 'dark');

	assert.equal((await main.invoke('settings:set', 'theme', null)).settings.theme, 'system');
	assert.equal(main.electron.nativeTheme.themeSource, 'system');

	// Another setting does not touch it.
	await main.invoke('settings:set', 'theme', 'light');
	await main.invoke('settings:set', 'wpDebug', false);
	assert.equal(main.electron.nativeTheme.themeSource, 'light');
});

// A custom theme (#560) is given to Electron as the scheme its background
// comes to, so the native controls match the page, and the window is made
// and painted in that background, not the standard theme's.
test('settings:set gives Electron a custom theme\'s scheme, and paints the window its background (#560)', async () => {
	const settings = fakeSettingsStore();
	const main = loadMain({ ready: true, stubs: { ...silentLogging(), ...settings.stubs, './i18n.cjs': { resolveCatalog: async () => null } } });
	await menuBuilt(main);
	const [window] = main.windows;

	await main.invoke('settings:set', 'customBackground', '#102030');
	assert.deepEqual(window.backgrounds, [LIGHT_BACKGROUND], 'a colour of a theme that is not the one in use changes nothing');
	await main.invoke('settings:set', 'theme', 'custom');
	assert.equal(main.electron.nativeTheme.themeSource, 'dark');
	assert.deepEqual(window.backgrounds, [LIGHT_BACKGROUND, '#102030']);

	await main.invoke('settings:set', 'customBackground', '#FFF8E1');
	assert.equal(main.electron.nativeTheme.themeSource, 'light');
	assert.deepEqual(window.backgrounds, [LIGHT_BACKGROUND, '#102030', '#fff8e1']);
	assert.equal(settings.values.preferences.customBackground, '#fff8e1', 'kept as the settings keep a colour');

	// The primary colour is the page's; the window's colour is unchanged.
	await main.invoke('settings:set', 'customPrimary', '#ff8800');
	assert.deepEqual(window.backgrounds, [LIGHT_BACKGROUND, '#102030', '#fff8e1', '#fff8e1']);
	assert.equal((await main.invoke('settings:set', 'customPrimary', 'orange')).ok, false);
	assert.equal(settings.values.preferences.customPrimary, '#ff8800');

	// Started with a custom theme kept, the main window is made in its
	// background, and the Trac window is opened in it too. The handler reads
	// the site's record and never its folder, so a path is enough.
	const openAndScrape = spy(async () => ({ status: 'ok', items: [], ticket: {} }));
	const custom = loadMain({ ready: true, stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { tracTicket: 49661 } }, preferences: { theme: 'custom', customBackground: '#102030' } }).stubs, './i18n.cjs': { resolveCatalog: async () => null }, './trac-view': { openAndScrape, fetchAttachment: async () => ({}) } } });
	await menuBuilt(custom);
	assert.equal(custom.windows[0].options.backgroundColor, '#102030', 'the main window is made in the custom background');
	await custom.invoke('trac:list-attachments', '/sites/wp');
	assert.deepEqual(openAndScrape.calls, [[49661, { backgroundColor: '#102030', hidden: false }]], 'the Trac window is opened in it');
});

test('the ready path gives Electron the stored theme before the window is made, and makes the window in it (#560)', async () => {
	const main = loadMain({ ready: true, stubs: { ...silentLogging(), ...fakeSettingsStore({ preferences: { theme: 'dark' } }).stubs, './i18n.cjs': { resolveCatalog: async () => null } } });
	await menuBuilt(main);

	assert.equal(main.electron.nativeTheme.themeSource, 'dark');
	assert.equal(main.windows.length, 1);
	assert.equal(main.windows[0].options.backgroundColor, DARK_BACKGROUND, 'a dark window is made dark, not white until its page paints');
});

// The colour the window was made with shows wherever its page has not
// painted yet, so it follows the theme: the setting gives it as it is
// changed, without waiting for Electron's `updated`, which is not promised
// for a change to 'system'; and `updated` gives it when the system's theme
// changes under 'system'.
test('the window is given the colour of the theme as the setting changes, and as the system\'s theme does (#560)', async () => {
	const main = loadMain({ ready: true, stubs: { ...silentLogging(), ...fakeSettingsStore({ preferences: { theme: 'dark' } }).stubs, './i18n.cjs': { resolveCatalog: async () => null } } });
	await menuBuilt(main);
	const [window] = main.windows;
	// Made in the stored theme, and not painted again for it: the ready path
	// reads the store before it makes the window.
	assert.equal(window.options.backgroundColor, DARK_BACKGROUND);
	assert.equal(window.backgrounds, undefined);

	// The setting, with no event from Electron.
	await main.invoke('settings:set', 'theme', 'light');
	assert.deepEqual(window.backgrounds, [LIGHT_BACKGROUND]);
	await main.invoke('settings:set', 'theme', 'system');
	assert.deepEqual(window.backgrounds, [LIGHT_BACKGROUND, LIGHT_BACKGROUND], 'under system this machine is light');

	// The system's theme changing under 'system': Electron says so, and the
	// window follows what it now says of the colours.
	Object.defineProperty(main.electron.nativeTheme, 'shouldUseDarkColors', { value: true, configurable: true });
	main.electron.nativeTheme.update();
	assert.deepEqual(window.backgrounds, [LIGHT_BACKGROUND, LIGHT_BACKGROUND, DARK_BACKGROUND]);

	// A window that is gone is left alone.
	window.isDestroyed = () => true;
	main.electron.nativeTheme.update();
	await main.invoke('settings:set', 'theme', 'light');
	assert.equal(window.backgrounds.length, 3);
});

test('the ready path makes a light window light, and a store that cannot be read leaves the system\'s theme (#560)', async () => {
	const light = loadMain({ ready: true, stubs: { ...silentLogging(), ...fakeSettingsStore({ preferences: { theme: 'light' } }).stubs, './i18n.cjs': { resolveCatalog: async () => null } } });
	await menuBuilt(light);
	assert.equal(light.electron.nativeTheme.themeSource, 'light');
	assert.equal(light.windows[0].options.backgroundColor, LIGHT_BACKGROUND);

	const logged = [];
	const broken = loadMain({
		ready: true,
		stubs: {
			...silentLogging({ logError: (scope, message) => logged.push([scope, message]) }),
			'./settings-store': { getStore: async () => { throw new Error('settings.json is not JSON'); }, peekStore: () => null },
			'./i18n.cjs': { resolveCatalog: async () => null }
		}
	});
	await menuBuilt(broken);
	assert.equal(broken.electron.nativeTheme.themeSource, 'system');
	assert.equal(broken.windows.length, 1, 'the window still opens');
	assert.ok(logged.some(([scope, message]) => scope === 'theme' && message.includes('settings.json is not JSON')), `logged: ${JSON.stringify(logged)}`);
});

// The menu's Settings… reaches the main window and brings it forward, and
// not whichever window Electron lists first: the Trac window is one too.
async function menuBuilt(main) {
	for (let turn = 0; turn < 50 && main.calls.applicationMenu.length === 0; turn++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.equal(main.calls.applicationMenu.length, 1, 'the ready path built the menu');
	const item = main.calls.applicationMenu[0].template
		.flatMap((menu) => menu.submenu || [])
		.find((entry) => entry.id === 'settings');
	assert.ok(item, 'the menu has a Settings… item');
	return item;
}

test('the menu\'s Settings… opens the dialog in the main window, listed first or not (#559)', async () => {
	const main = loadMain({ ready: true, stubs: { ...silentLogging(), ...fakeSettingsStore().stubs, './i18n.cjs': { resolveCatalog: async () => null } } });
	const settings = await menuBuilt(main);
	assert.equal(main.windows.length, 1, 'the ready path opened the main window');
	const [mainWindow] = main.windows;
	const brought = [];
	mainWindow.isMinimized = () => true;
	mainWindow.restore = () => brought.push('restore');
	mainWindow.show = () => brought.push('show');
	mainWindow.focus = () => brought.push('focus');
	// The Trac window, and Electron lists it first.
	const trac = new main.electron.BrowserWindow({});
	main.windows.reverse();

	settings.click();

	assert.deepEqual(mainWindow.sent, [{ channel: 'settings:open', payload: undefined }]);
	assert.deepEqual(trac.sent, []);
	assert.deepEqual(brought, ['restore', 'show', 'focus']);
});

// A hidden e2e run (TOOLKIT_HIDE_WINDOWS, TESTING.md) must not take the screen or
// the focus from whoever is at the machine. Each path below would: the window
// made visible, Settings… and a second instance bringing it forward, and Trac's
// check showing its own window. What they do for the page still happens.
test('a hidden e2e run makes the window hidden and brings nothing forward: not Settings…, not a second instance, not the Trac window', async (t) => {
	const dir = await fixtureRepo(t);
	const openAndScrape = spy(async () => ({ status: 'ok', items: [] }));
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { tracTicket: 49661 } } });
	const main = loadHiddenMain({ ready: true, stubs: { ...silentLogging(), ...settings.stubs, './i18n.cjs': { resolveCatalog: async () => null }, './trac-view': { openAndScrape, fetchAttachment: async () => ({}) } } });
	const settingsItem = await menuBuilt(main);
	const [mainWindow] = main.windows;
	assert.equal(mainWindow.options.show, false);
	assert.equal(mainWindow.options.webPreferences.backgroundThrottling, false, 'a page nobody can see is not slowed down');
	const brought = [];
	mainWindow.show = () => brought.push('show');
	mainWindow.focus = () => brought.push('focus');

	settingsItem.click();
	await main.emitAppEvent('second-instance', {}, ['C:\\app.exe']);

	assert.deepEqual(brought, []);
	assert.deepEqual(mainWindow.sent, [{ channel: 'settings:open', payload: undefined }], 'Settings… still opens the dialog');
	await main.invoke('trac:list-attachments', dir);
	assert.equal(openAndScrape.calls[0][1].hidden, true);
});

test('the menu\'s Settings… with the main window closed opens one and sends nothing into it (#559)', async () => {
	const main = loadMain({ ready: true, stubs: { ...silentLogging(), ...fakeSettingsStore().stubs, './i18n.cjs': { resolveCatalog: async () => null } } });
	const settings = await menuBuilt(main);
	const [closed] = main.windows;
	closed.isDestroyed = () => true;

	settings.click();

	assert.equal(main.windows.length, 2, 'a window was opened');
	assert.deepEqual(closed.sent, []);
	assert.deepEqual(main.windows[1].sent, [], 'a page that has not subscribed is sent nothing');
});

// --- main must not take the windowsHide patch (#181) ---------------------
//
// The inverse of tests/unit/runner-wiring.test.cjs, which pins that the four runners
// DO call hideChildWindows(). Main must not: that patch forces `windowsHide` on
// every child_process entry point of the process, overriding even an explicit
// `false`, and main.js is what spawns the contributor's editor — a GUI
// application, which the flag starts with no window while the spawn still
// reports success.
//
// Until now that was a convention nobody had written down. "Hide the console
// flashes everywhere, do it once at startup" is the plausible-looking change
// that reinstates the bug, and nothing else here would fail:
// tests/unit/editor-launch.test.cjs injects its own spawn, so it never sees the real
// module at all.
//
// Asserted as a call that does not happen rather than by reading the flag off
// the real child_process, because patchChildProcess is a no-op off Windows —
// that version would be green on macOS whatever main.js did.
//
// Scoped to module evaluation, which is where "once at startup" lands. A call
// made lazily inside a handler would slip past this; it is also a much less
// likely shape, and the module header says what the rule is.
test('main.js does not apply the windowsHide patch when it loads', () => {
	const calls = [];
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'./hide-child-windows': {
				hideChildWindows: () => { calls.push('hideChildWindows'); },
				patchChildProcess: (cp) => { calls.push('patchChildProcess'); return cp; }
			}
		}
	});

	assert.ok(main.channels().length > 0, 'main.js registered no handlers, so it did not really load');
	assert.deepEqual(
		calls,
		[],
		'main.js patched its own child_process with windowsHide — every spawn in the process now carries the flag, including the editor launch (#181)'
	);
	// Since #497 the win-spawn-patch preload reaches hideChildWindows on its
	// own, by absolute path, which the stub map above cannot see. main.js only
	// copies that file; requiring it would be the second way in.
	const preloadRequired = Object.keys(require.cache).filter((file) => file.endsWith(`${path.sep}win-spawn-patch.js`));
	assert.deepEqual(preloadRequired, [], 'main.js required the spawn-patch preload, which applies windowsHide by itself on Windows');
});

// --- npm:* -> src/npm-runner.js + src/kill-tree.js -----------------------

// The npm handlers run the real runNpmWithEngineRetry, which calls
// ensureNodeShimDir() before it gets as far as the stubbed spawn — and that
// writes the PATH shims to a temp directory keyed by pid. It is module-local, so
// it cannot be stubbed; sweeping it afterwards is what keeps this suite from
// leaving a directory of executable scripts behind on every run, on both
// runtimes and on Windows.
after(() => {
	fs.rmSync(path.join(os.tmpdir(), `electron-node-shims-${process.pid}`), { recursive: true, force: true });
});

// A child process that never was: enough of one for the handler to wire its
// output and exit up, and to be handed to killChildTree on quit.
function fakeChild() {
	const child = new EventEmitter();
	// setEncoding is a no-op here but has to exist: the Playground handlers call
	// it on both streams before they attach a listener.
	child.stdout = Object.assign(new EventEmitter(), { setEncoding() {}, destroy: spy() });
	child.stderr = Object.assign(new EventEmitter(), { setEncoding() {}, destroy: spy() });
	child.stdin = { destroy: spy() };
	child.pid = 4242;
	child.exitCode = null;
	child.kill = spy();
	return child;
}

function stubbedSpawn() {
	const spawned = [];
	const children = [];
	const spawn = (command, args, options) => {
		spawned.push({ command, args, options });
		const child = fakeChild();
		children.push(child);
		return child;
	};
	return { spawn, spawned, children };
}

// What buildChildEnv is asked to build with. Reaching the module is not enough:
// it cannot invent a shim directory, so a call that arrived without one returns
// a PATH with the string "undefined" on the front and a child npm with no node
// to find — while npm-runner's own suite, which supplies its arguments, stays
// green. The Windows-only values are asserted as present rather than as strings,
// because they are null off Windows and dropping the argument is exactly how a
// Windows-only spawn failure ships from a green macOS run.
function assertChildEnvRequest(buildChildEnv, label, spawnedCommand) {
	assert.equal(buildChildEnv.calls.length, 1, `${label}: buildChildEnv was not called exactly once`);
	const request = buildChildEnv.calls[0][0];
	assert.equal(typeof request.shimDir, 'string', `${label}: no shim directory, so a child npm cannot find a node`);
	// execPath is what keeps NODE, argv[0] and npm_node_execpath naming one
	// binary once the runner is the Helper on macOS (#518); dropped, buildChildEnv
	// defaults NODE to process.execPath while the child is something else.
	for (const key of ['spawnPatchPath', 'npmCliPath', 'npxCliPath', 'execPath']) {
		assert.ok(key in request, `${label}: buildChildEnv was called without ${key}`);
	}
	// Compared with the binary the runner was actually spawned on, not with a
	// resolver run here: a test that stubs fs makes the derived Helper "exist",
	// and the property that matters is only that the two agree.
	assert.equal(request.execPath, spawnedCommand, `${label}: buildChildEnv was given a binary other than the one the runner runs on`);
}

// The shims on disk, not the module that formats them. node-shims.cjs is unit
// tested, but it is main.js that decides whether to hand it the preload path at
// all — and blanking that argument reintroduces #275 (a build that spawns
// processes without bound) while every other test in the repo stays green.
// ensureNodeShimDir cannot be stubbed, so the shims it really wrote are the
// evidence; the `after` hook above sweeps them.
function assertShimsPreloadCompat(label) {
	const shimDir = path.join(os.tmpdir(), `electron-node-shims-${process.pid}`);
	const compat = path.join(shimDir, 'electron-node-compat.js');
	assert.ok(fs.existsSync(compat), `${label}: the compat preload was not copied next to the shims`);

	const shimName = process.platform === 'win32' ? 'node.cmd' : 'node';
	const shim = fs.readFileSync(path.join(shimDir, shimName), 'utf8');
	assert.ok(
		shim.includes(`--require "${compat}"`),
		`${label}: the node shim starts a child without the preload, so any yargs-based tool it runs misreads its arguments`
	);
	// And it execs the binary nodeExecPath() resolves, which on macOS is the
	// Helper (#518); a shim written from process.execPath would put the Dock
	// tiles back with every other test green.
	assert.ok(
		shim.includes(`"${nodeExecPath()}"`),
		`${label}: the node shim execs a binary other than nodeExecPath()`
	);
	// On Windows the spawn patch is preloaded into every descendant Node and
	// requires the hide-child-windows copy beside it (#497); both have to be
	// there, since a path inside app.asar is not reliable under
	// ELECTRON_RUN_AS_NODE.
	if (process.platform === 'win32') {
		for (const name of ['win-spawn-patch.js', 'hide-child-windows.js']) {
			assert.ok(fs.existsSync(path.join(shimDir, name)), `${label}: ${name} was not copied next to the shims`);
		}
	}
}

// The three cross-platform decisions every spawn in main.js makes. No module
// owns them — they are options handed to child_process, not behaviour someone
// else can test — so this is the only thing that fails when one is deleted
// (#146).
function assertCrossPlatformSpawnOptions(options, label) {
	assert.equal(options.shell, false, `${label}: must not run through a shell`);
	assert.equal(options.windowsHide, true, `${label}: must not flash a console window on Windows`);
	// Group leader on POSIX, so killChildTree can signal the whole tree; on
	// Windows detaching buys nothing and taskkill /T does the job instead.
	assert.equal(
		options.detached,
		process.platform !== 'win32',
		`${label}: a POSIX child must lead its own process group or kill-tree cannot reach its descendants`
	);
}

test('npm:install spawns the runner with the environment npm-runner built', async () => {
	const env = { PATH: '/shims', npm_config_engine_strict: 'false' };
	const buildChildEnv = spy(() => env);
	const createEngineMismatchDetector = spy(() => ({ push: () => {}, found: false }));
	const cp = stubbedSpawn();

	const main = loadMain({
		stubs: {
			...silentLogging(),
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { buildChildEnv, createEngineMismatchDetector }
		}
	});

	const { installId } = await main.invoke('npm:install', '/sites/wp');
	assert.ok(installId);

	assert.equal(cp.spawned.length, 1);
	assert.equal(path.basename(cp.spawned[0].args[0]), 'install-runner.js');
	// The runner is npm and npm sets a process title, so it has to run on the
	// same binary the shims resolve to, or the Dock tile of #518 comes half back.
	// Under node this is process.execPath (no Helper to find); under the Electron
	// pass both sides resolve to the Helper. Real fs here, so the resolver run in
	// this process is the right oracle.
	assert.equal(cp.spawned[0].command, nodeExecPath(), 'npm:install: the runner was spawned on a binary other than nodeExecPath()');
	// The environment is the whole point of npm-runner: it is what makes a child
	// npm find Electron's Node. A handler that assembled its own would break
	// "zero prerequisites" without failing any of npm-runner's own tests.
	assert.equal(cp.spawned[0].options.env, env);
	assert.equal(createEngineMismatchDetector.calls.length, 1);
	assertChildEnvRequest(buildChildEnv, 'npm:install', cp.spawned[0].command);
	assertCrossPlatformSpawnOptions(cp.spawned[0].options, 'npm:install');
});

test('npm:install asks npm-runner whether an engine failure is worth retrying', async () => {
	const cp = stubbedSpawn();
	const shouldRetryWithRelaxedEngines = spy(() => true);
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { shouldRetryWithRelaxedEngines }
		}
	});

	await main.invoke('npm:install', '/sites/wp');
	cp.children[0].emit('close', 1, null);

	assert.equal(shouldRetryWithRelaxedEngines.calls.length, 1);
	assert.equal(shouldRetryWithRelaxedEngines.calls[0][0].code, 1);
	// Saying yes has to actually start a second attempt — the retry is the
	// module's decision, but only the handler can act on it (#54).
	assert.equal(cp.spawned.length, 2);
});

// The notice the terminal gets before an install is retried with engine
// checks relaxed is said in the locale main applied, not the one it loaded in.
test('npm:install says it is retrying with engine checks relaxed in the locale main applied (#627)', async (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { shouldRetryWithRelaxedEngines: () => true }
		}
	});
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => removeFilter('i18n.gettext', 'test/pseudo-locale'));

	const event = createIpcEvent();
	await main.invokeWith('npm:install', event, '/sites/wp');
	cp.children[0].emit('close', 1, null);

	const logs = event.sent.filter((m) => m.channel === 'npm:install:log').map((m) => m.payload.data).join('');
	assert.ok(logs.includes(pseudoLocalize('This site requires a newer Node.js than this app bundles.')), logs);
	assert.ok(logs.includes(pseudoLocalize('Retrying with engine checks relaxed…')), logs);
});

test('npm:run-script spawns the script runner through npm-runner too', async () => {
	const env = { PATH: '/shims' };
	const buildChildEnv = spy(() => env);
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { buildChildEnv }
		}
	});

	await main.invoke('npm:run-script', '/sites/wp', 'build', ['--quiet']);

	assert.equal(cp.spawned.length, 1);
	assert.equal(path.basename(cp.spawned[0].args[0]), 'script-runner.js');
	assert.deepEqual(cp.spawned[0].args.slice(1), ['/sites/wp', 'build', '--quiet']);
	assert.equal(cp.spawned[0].options.env, env);
	assertChildEnvRequest(buildChildEnv, 'npm:run-script', cp.spawned[0].command);
	// The build path: the one a runaway would actually be launched from (#275).
	assertShimsPreloadCompat('npm:run-script');
	assertCrossPlatformSpawnOptions(cp.spawned[0].options, 'npm:run-script');
});

// The other half of the same wire: a preload that cannot be installed must not
// degrade into shims without it. That state is #275 exactly, and it is reached
// silently, the build hangs the machine instead of failing. The way it happens
// in practice is the source file missing from the packaged bundle (a packaging
// allow-list that forgot it), so it is the copy that fails here, not the temp
// directory, which is why the shim writes would otherwise have gone ahead.
test('npm:run-script refuses to start when the compat preload cannot be installed (#275, #43)', async () => {
	const shimDir = path.join(os.tmpdir(), `electron-node-shims-${process.pid}`);
	// A previous test in this file may have written a good set; the assertion
	// below is about what this load writes.
	fs.rmSync(shimDir, { recursive: true, force: true });
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'child_process': { spawn: cp.spawn },
			'fs': {
				copyFileSync(src, dest, ...rest) {
					if (path.basename(src) === 'electron-node-compat.js') {
						throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
					}
					return fs.copyFileSync(src, dest, ...rest);
				}
			}
		}
	});
	const event = createIpcEvent();

	// Rejected, not streamed. The renderer subscribes to the log and done
	// channels only after this invoke resolves (#43), so a failure reported
	// through them before the run id exists reaches nobody, and the terminal
	// waits for a completion event that was sent to no listener.
	await assert.rejects(
		main.invokeWith('npm:run-script', event, '/sites/wp', 'build'),
		/preload/,
		'the refusal did not reach the caller, or did not name the preload'
	);

	assert.equal(cp.spawned.length, 0, 'the runner was started into shims that carry no preload');
	const shimName = process.platform === 'win32' ? 'node.cmd' : 'node';
	assert.ok(!fs.existsSync(path.join(shimDir, shimName)), 'a node shim without the preload was written anyway');
	assert.deepEqual(event.sent, [], 'a start that has no run id yet must not send correlated events');
});

// The install path reaches the same start, and a rejection there has its own
// consequence: nothing sets `installing` back, so the wizard's button spins on
// a run that does not exist. Asserted here because the renderer's catch cannot
// be unit tested.
test('npm:install refuses to start when the compat preload cannot be installed (#275, #43)', async () => {
	fs.rmSync(path.join(os.tmpdir(), `electron-node-shims-${process.pid}`), { recursive: true, force: true });
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'fs': {
				copyFileSync(src, dest, ...rest) {
					if (path.basename(src) === 'electron-node-compat.js') {
						throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
					}
					return fs.copyFileSync(src, dest, ...rest);
				}
			}
		}
	});
	const event = createIpcEvent();

	await assert.rejects(main.invokeWith('npm:install', event, '/sites/wp'), /preload/);

	assert.equal(cp.spawned.length, 0);
	assert.deepEqual(event.sent, [], 'a start that has no install id yet must not send correlated events');
});

test('npm:kill ends the script tree rather than signalling the runner alone', async (t) => {
	const cp = stubbedSpawn();
	// Answers true like the real one: the escalation is armed only when the
	// polite signal was actually attempted.
	const killChildTree = spy(() => true);
	const killTreeByPid = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree, killTreeByPid }
		}
	});

	const { runId } = await main.invoke('npm:run-script', '/sites/wp', 'build');
	// The handler arms a SIGKILL escalation three seconds out; faking the clock
	// keeps the suite from waiting for a timer whose only job is a last resort.
	t.mock.timers.enable({ apis: ['setTimeout'] });

	assert.deepEqual(await main.invoke('npm:kill', { runId }), { ok: true });

	// Same reason as the quit sweep: a script is a tree (runner -> npm -> shell ->
	// grunt), and child.kill() leaves everything past the first link running (#83).
	assert.deepEqual(killChildTree.calls, [[cp.children[0]]]);
	assert.deepEqual(cp.children[0].kill.calls, []);

	// The last resort, three seconds on, is the same tree signal forced, by
	// pid rather than through the ChildProcess: a descendant that sat through
	// SIGTERM (Gutenberg's native tsc, #251) is past the first link too, and
	// the runner has usually died of the first signal by then, which a check
	// on the ChildProcess would read as nothing left to do. Not on Windows,
	// where the first step is already a forced `taskkill /T` of the tree and
	// a second one three seconds on could land on a reissued pid.
	t.mock.timers.tick(3000);
	assert.deepEqual(
		killTreeByPid.calls,
		process.platform === 'win32' ? [] : [[cp.children[0].pid, 'SIGKILL']],
		'POSIX escalates the whole tree by pid; Windows already forced it and must not escalate'
	);
	assert.deepEqual(cp.children[0].kill.calls, [], 'the escalation must not stop at the runner');
});

// #498: `close` waits for the stdio pipes, and a descendant that outlived npm
// (wp-build after its cmd.exe was closed by hand, #497) keeps them open. npm
// has exited, the step stays IN PROGRESS. Mirror of the Stop escalation on the
// natural-exit path: three seconds after `exit` with no `close`, force the
// group by pid (POSIX; the detached group outlives its leader) and destroy the
// pipes, which is what makes Node emit the `close` the run settles on.
test('a runner that exited but never closed is let go after a grace, with npm\'s code', async (t) => {
	const cp = stubbedSpawn();
	const killTreeByPid = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			// A build's done writes buildFailed to the store first (#503).
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killTreeByPid }
		}
	});
	const event = createIpcEvent();
	const { runId } = await main.invokeWith('npm:run-script', event, '/sites/wp', 'build');
	const child = cp.children[0];
	t.mock.timers.enable({ apis: ['setTimeout'] });

	child.emit('exit', 1, null);
	t.mock.timers.tick(2999);
	assert.deepEqual(killTreeByPid.calls, [], 'the grace is what tells an orphan from a pipe still draining');
	assert.deepEqual(child.stdout.destroy.calls, []);
	t.mock.timers.tick(1);

	// The forced group signal is POSIX; on Windows the pid is dead and a
	// taskkill on it could land on a reissued one (the npm:kill rule).
	assert.deepEqual(
		killTreeByPid.calls,
		process.platform === 'win32' ? [] : [[child.pid, 'SIGKILL', { groupOnly: true }]],
		'POSIX forces the group the runner led by pid, and only the group; Windows must not'
	);
	for (const stream of [child.stdout, child.stderr, child.stdin]) {
		assert.equal(stream.destroy.calls.length, 1, 'the pipe the orphan holds has to be destroyed, or close never comes');
	}
	// The contributor is told in the terminal, not only in the log file.
	assert.ok(
		event.sent.some((m) => m.channel === 'npm:run-script:log' && m.payload.type === 'stderr' && /still running and holding its output/.test(m.payload.data)),
		'the let-go said nothing in the terminal'
	);
	assert.ok(!event.sent.some((m) => m.channel === 'npm:run-script:done'), 'done is the close handler\'s to send');
	// Node emits close with the stored exit code once the destroyed pipes shut.
	child.emit('close', 1, null);
	// The build's done follows a store write.
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(event.sent.filter((m) => m.channel === 'npm:run-script:done').map((m) => m.payload), [{ runId, code: 1 }]);
});

test('a runner whose close follows its exit inside the grace is left alone', async (t) => {
	const cp = stubbedSpawn();
	const killTreeByPid = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			// A build's done writes buildFailed to the store first (#503).
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killTreeByPid }
		}
	});
	const event = createIpcEvent();
	const { runId } = await main.invokeWith('npm:run-script', event, '/sites/wp', 'build');
	const child = cp.children[0];
	t.mock.timers.enable({ apis: ['setTimeout'] });

	child.emit('exit', 0, null);
	child.emit('close', 0, null);
	t.mock.timers.tick(3000);

	assert.deepEqual(killTreeByPid.calls, [], 'a tree that closed has nothing left to force, and its pid may be reissued');
	assert.deepEqual(child.stdout.destroy.calls, []);
	// The build's done follows a store write.
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(event.sent.filter((m) => m.channel === 'npm:run-script:done').map((m) => m.payload), [{ runId, code: 0 }]);
});

test('an install that exited but never closed is let go the same way', async (t) => {
	const cp = stubbedSpawn();
	const killTreeByPid = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			// The install's done writes installFailed to the store first.
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killTreeByPid }
		}
	});
	const event = createIpcEvent();
	const { installId } = await main.invokeWith('npm:install', event, '/sites/wp');
	const child = cp.children[0];
	t.mock.timers.enable({ apis: ['setTimeout'] });

	child.emit('exit', 1, null);
	t.mock.timers.tick(3000);
	assert.deepEqual(killTreeByPid.calls, process.platform === 'win32' ? [] : [[child.pid, 'SIGKILL', { groupOnly: true }]]);
	assert.equal(child.stderr.destroy.calls.length, 1);
	child.emit('close', 1, null);
	// The install's done follows a store write.
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(event.sent.filter((m) => m.channel === 'npm:install:done').map((m) => m.payload), [{ installId, code: 1 }]);
});

// The build's counterpart to installFailed (#503). build/'s marker file is
// written part-way through a build, so after a restart a build that failed
// late read as complete: its outcome has to outlive the session.
test('a build\'s outcome is recorded before its done event', async () => {
	const cp = stubbedSpawn();
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { initialized: true } } });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, 'child_process': { spawn: cp.spawn } }
	});
	const ends = async (name, code) => {
		const event = createIpcEvent();
		const { runId } = await main.invokeWith('npm:run-script', event, '/sites/wp', name);
		const child = cp.children[cp.children.length - 1];
		let recorded;
		event.sender.send = ((send) => (channel, payload) => {
			if (channel === 'npm:run-script:done') recorded = settings.values.siteMeta['/sites/wp'].buildFailed;
			send(channel, payload);
		})(event.sender.send);
		child.emit('exit', code, null);
		child.emit('close', code, null);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(event.sent.filter((m) => m.channel === 'npm:run-script:done').map((m) => m.payload), [{ runId, code }]);
		return recorded;
	};

	assert.equal(await ends('build', 1), true, 'recorded before the renderer is told, so its status reload sees it');
	// Any other script says nothing about build/.
	await ends('lint', 0);
	assert.equal(settings.values.siteMeta['/sites/wp'].buildFailed, true);
	assert.equal(await ends('build', 0), false);
});

test('a build whose outcome cannot be recorded says so in the log, and still reports its end', async () => {
	const cp = stubbedSpawn();
	const logError = spy();
	const store = { get: () => ({}), set: () => { throw new Error('disk full'); } };
	const main = loadMain({
		stubs: {
			'./logging': { ...silentLogging()['./logging'], logError },
			'./settings-store': { getStore: async () => store, peekStore: () => store },
			'child_process': { spawn: cp.spawn }
		}
	});
	const event = createIpcEvent();
	const { runId } = await main.invokeWith('npm:run-script', event, '/sites/wp', 'build');
	cp.children[0].emit('exit', 0, null);
	cp.children[0].emit('close', 0, null);
	await new Promise((resolve) => setImmediate(resolve));

	assert.deepEqual(event.sent.filter((m) => m.channel === 'npm:run-script:done').map((m) => m.payload), [{ runId, code: 0 }]);
	assert.equal(logError.calls.length, 1);
	assert.equal(logError.calls[0][0], 'npm');
	assert.match(logError.calls[0][1], /disk full/);
});

test('npm:kill arms no escalation for a child that had already closed', async (t) => {
	const cp = stubbedSpawn();
	const killTreeByPid = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'child_process': { spawn: cp.spawn },
			// The real killChildTree: it answers false for a closed child, which
			// is the whole decision here.
			'./kill-tree': { killTreeByPid }
		}
	});
	const { runId } = await main.invoke('npm:run-script', '/sites/wp', 'build');
	// The run finished, but Stop lands before the registry forgot it.
	cp.children[0].exitCode = 0;
	t.mock.timers.enable({ apis: ['setTimeout'] });
	await main.invoke('npm:kill', { runId });
	t.mock.timers.tick(3000);
	// Its pid may belong to someone else by now; forcing it would be the bug.
	assert.deepEqual(killTreeByPid.calls, []);
});

test('npm:kill stands the escalation down once the tree has closed', async (t) => {
	const cp = stubbedSpawn();
	const killTreeByPid = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			// The close below ends a build, whose done records buildFailed
			// (#503); without this it would load the real electron-store.
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree: spy(() => true), killTreeByPid }
		}
	});
	const { runId } = await main.invoke('npm:run-script', '/sites/wp', 'build');
	t.mock.timers.enable({ apis: ['setTimeout'] });
	await main.invoke('npm:kill', { runId });
	// `close` means the pipes are shut, so nothing in the tree is left to force;
	// forcing a pid the OS may have handed to someone else would be the bug.
	cp.children[0].emit('close', null, 'SIGTERM');
	t.mock.timers.tick(3000);
	assert.deepEqual(killTreeByPid.calls, []);
});

// The install is the other thing a directory can be busy with, and it was the
// one Stop could not reach: `npm:kill` resolved children out of the script
// registry alone, so a running install answered "No running script" and carried
// on to completion. Nothing exercised that path, because nothing in the app
// stopped an install until the setup chain (#246) needed to.
//
// A directory is all the caller can offer here — `npm:install` keeps its
// installId inside the preload, so unlike a script there is no id to pass back.
test('npm:kill ends a running install, which only its directory can name', async (t) => {
	const cp = stubbedSpawn();
	const killChildTree = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			// Same reason as the quit sweep below: npm:install's onDone reaches
			// getStore() to record installFailed, and the close emitted at the end
			// of this test would otherwise pull in the real electron-store, and
			// through it the real electron package the harness must never load.
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree }
		}
	});

	await main.invoke('npm:install', '/sites/wp');
	t.mock.timers.enable({ apis: ['setTimeout'] });

	assert.deepEqual(await main.invoke('npm:kill', { directoryPath: '/sites/wp' }), { ok: true });

	assert.deepEqual(killChildTree.calls, [[cp.children[0]]]);
	assert.deepEqual(cp.children[0].kill.calls, []);

	// A stopped install exits non-zero, which is indistinguishable from an engine
	// mismatch on Windows (the kill surfaces as a plain code, not a signal). The
	// handler marks the child cancelled so `runNpmWithEngineRetry` does not read
	// the stop as a failure worth retrying and respawn the install the
	// contributor just stopped.
	cp.children[0].emit('close', 1, null);
	assert.equal(cp.spawned.length, 1);
});

// Spins until the stubbed spawn has been called `count` times, so a test can wait
// for a handler that spawns after an await without knowing how many microtasks
// that takes. Unlike reachSpawn it counts cumulatively, so several handlers can be
// driven to their spawns in one test.
async function waitForSpawnCount(cp, count) {
	for (let turn = 0; turn < 100 && cp.spawned.length < count; turn++) {
		await new Promise(setImmediate);
	}
	assert.equal(cp.spawned.length, count, `expected ${count} spawns, saw ${cp.spawned.length}`);
}

// The sweep walks four registries — installs, scripts, per-site Playground servers
// and the shared web server (#83). Only starting an install left the other three
// empty, so their spread lines swept nothing and deleting any of them kept this
// green (#160). Drive one child into each registry and assert every one goes
// through kill-tree, and none through child.kill().
test('quitting sweeps every kind of running child through kill-tree', async (t) => {
	const cp = stubbedSpawn();
	const killChildTree = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			// npm:install's onDone reaches getStore(); stand it in so closing that
			// child on the way out does not pull in the real electron-store (and, in
			// turn, the real electron package the harness must never load).
			...fakeSettingsStore().stubs,
			...noSmtpServer(),
			...noWebProbe(),
			...webDirOnDisk(),
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree }
		}
	});

	// The two npm handlers register their child and resolve as soon as they spawn.
	// The two Playground handlers hold a promise until the server reports a URL, so
	// drive each only as far as its spawn; the child sits in its registry meanwhile.
	await main.invoke('npm:install', '/sites/wp');
	await main.invoke('npm:run-script', '/sites/wp', 'build');
	const pendingServer = main.invoke('playground:start', '/sites/wp');
	await waitForSpawnCount(cp, 3);
	const pendingWeb = main.invoke('playground-web:start');
	await waitForSpawnCount(cp, 4);

	// Settle the two held promises on the way out — closing each child fires the
	// close handler that resolves its start request — so a failed assertion below
	// does not leave the suite waiting their multi-second URL timers.
	t.after(async () => {
		for (const child of [cp.children[2], cp.children[3]]) child.emit('close', 0, null);
		await Promise.all([pendingServer, pendingWeb]);
	});

	await main.emitAppEvent('before-quit');

	// Every child — one from each registry — goes through kill-tree exactly once,
	// and none through child.kill(), which would leave each tree's descendants (a
	// Playground server's PHP-WASM worker among them) holding its port until the
	// machine restarts (#83, #160). Asserted order-independently: which registry the
	// sweep walks first is not observable behaviour, only that it misses none.
	const swept = killChildTree.calls.map(([child]) => child);
	assert.equal(swept.length, cp.children.length, 'the sweep skipped a registry');
	for (const child of cp.children) {
		assert.equal(swept.filter((c) => c === child).length, 1, 'each running child is swept exactly once');
		assert.deepEqual(child.kill.calls, []);
	}
});

// --- the quit remembers what to start again -> src/resume-sites.cjs (#559) ---

// With the quit setting on 'restart', what is running is written down before
// the sweep: the sites with a server, and those running their project's
// watch. The decision of which script is a watch is the module's; what is
// here is that the handler hands it what main tracks, and writes the answer.
test('before-quit writes the sites to start again when the quit setting says restart, and nothing otherwise', async (t) => {
	for (const quitBehavior of ['restart', 'stop']) {
		const cp = stubbedSpawn();
		const settings = fakeSettingsStore({
			sites: ['/sites/wp', '/sites/gb'],
			siteMeta: { '/sites/wp': {}, '/sites/gb': { projectType: 'gutenberg' } },
			preferences: { quitBehavior, wporgHandle: 'janedoe' }
		});
		const main = loadMain({
			stubs: {
				...silentLogging(),
				...noSmtpServer(),
				...settings.stubs,
				'child_process': { spawn: cp.spawn },
				'./npm-runner': { buildChildEnv: () => ({}) },
				'./kill-tree': { killChildTree: () => {} }
			}
		});
		// A Gutenberg site running its watch, a Core site running a build, and
		// a Core site's server.
		await main.invoke('npm:run-script', '/sites/gb', 'dev');
		await main.invoke('npm:run-script', '/sites/wp', 'build');
		const pendingServer = main.invoke('playground:start', '/sites/wp');
		await waitForSpawnCount(cp, 3);
		t.after(async () => {
			cp.children[2].emit('close', 0, null);
			await pendingServer;
		});

		await main.emitAppEvent('before-quit');

		if (quitBehavior === 'restart') {
			assert.deepEqual(settings.values.preferences.resume, { servers: ['/sites/wp'], watches: ['/sites/gb'] });
			assert.equal(settings.values.preferences.wporgHandle, 'janedoe', 'the rest of the preferences are kept');
		} else {
			assert.equal('resume' in settings.values.preferences, false);
		}
	}
});

test('before-quit sweeps every child even when what is running cannot be written down, and says so in the log', async (t) => {
	const cp = stubbedSpawn();
	const killChildTree = spy(() => {});
	const logError = spy();
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} }, preferences: { quitBehavior: 'restart' } });
	const store = settings.stubs['./settings-store'];
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'./logging': { ...silentLogging()['./logging'], logError },
			...noSmtpServer(),
			'./settings-store': {
				getStore: store.getStore,
				peekStore: () => ({ get: (key) => structuredClone(settings.values[key]), set: () => { throw new Error('EPERM: settings.json is locked'); } })
			},
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { buildChildEnv: () => ({}) },
			'./kill-tree': { killChildTree }
		}
	});
	await main.invoke('npm:run-script', '/sites/wp', 'build');
	const pendingServer = main.invoke('playground:start', '/sites/wp');
	await waitForSpawnCount(cp, 2);
	t.after(async () => {
		cp.children[1].emit('close', 0, null);
		await pendingServer;
	});

	await main.emitAppEvent('before-quit');

	assert.equal(killChildTree.calls.length, cp.children.length, 'the sweep reached every child');
	assert.equal(logError.calls.length, 1);
	assert.equal(logError.calls[0][0], 'quit');
	assert.match(logError.calls[0][1], /settings\.json is locked/);
});

test('sites:resume hands the window the list once, and forgets it, only while the setting still says restart', async () => {
	const settings = fakeSettingsStore({ preferences: { quitBehavior: 'restart', resume: { servers: ['/sites/wp'], watches: ['/sites/gb'] }, locale: 'de' } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	assert.deepEqual(await main.invoke('sites:resume'), { ok: true, servers: ['/sites/wp'], watches: ['/sites/gb'] });
	assert.equal('resume' in settings.values.preferences, false, 'read once');
	assert.equal(settings.values.preferences.locale, 'de');
	assert.deepEqual(await main.invoke('sites:resume'), { ok: true, servers: [], watches: [] });

	const stopped = fakeSettingsStore({ preferences: { quitBehavior: 'stop', resume: { servers: ['/sites/wp'], watches: [] } } });
	const other = loadMain({ stubs: { ...silentLogging(), ...stopped.stubs } });
	assert.deepEqual(await other.invoke('sites:resume'), { ok: true, servers: [], watches: [] });
	assert.equal('resume' in stopped.values.preferences, false, 'a list left under restart is forgotten under stop');
});

// --- playground:* / playground-web:* -> the same two modules --------------

// Starting the per-site SMTP server ends by writing its port to electron-store,
// the dynamic ESM import this harness cannot replace (see the guard test below).
// Throwing from the SMTPServer constructor stops that path at its first line,
// and playground:start's own `.catch` turns it into "no SMTP" — the same shape
// as a machine where the port could not be bound, and the branch that falls back
// to port 25.
function noSmtpServer() {
	return {
		'smtp-server': {
			SMTPServer: function SMTPServerStub() { throw new Error('no SMTP server in tests'); }
		}
	};
}

// playground-web:start probes the port before spawning anything, and treats a
// reachable server as already started. A stubbed request that only ever errors
// keeps that decision off the machine's real network.
function noWebProbe() {
	return {
		'http': {
			get() {
				const request = new EventEmitter();
				request.destroy = () => {};
				request.setTimeout = () => {};
				setImmediate(() => request.emit('error', new Error('ECONNREFUSED')));
				return request;
			}
		}
	};
}

// The web server is served out of a `local-playground-web` directory that only
// exists in a built app, and the handler returns early without it.
function webDirOnDisk() {
	return { 'fs': { existsSync: () => true } };
}

// Both start handlers spawn after an await and then wait for the server to
// report a URL, holding a timer measured in tens of seconds until it does. So a
// test drives them to the spawn and no further, and closing the child on the way
// out settles the request — registered as a hook rather than a last line so a
// failed assertion does not leave the suite waiting that timer out.
async function reachSpawn(t, cp, pending) {
	for (let turn = 0; turn < 100 && cp.spawned.length === 0; turn++) {
		await new Promise(setImmediate);
	}
	t.after(async () => {
		for (const child of cp.children) child.emit('close', 0, null);
		await pending;
	});
	assert.equal(cp.spawned.length, 1, 'the handler never reached its spawn');
}

test('playground:start spawns the server runner with the environment npm-runner built', async (t) => {
	const env = { PATH: '/shims' };
	const buildChildEnv = spy(() => env);
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...noSmtpServer(),
			// The handler reads the site's type off the store now (#251).
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { buildChildEnv }
		}
	});

	await reachSpawn(t, cp, main.invoke('playground:start', '/sites/wp'));

	assert.equal(path.basename(cp.spawned[0].args[0]), 'server-runner.js');
	assert.equal(cp.spawned[0].options.env, env);
	assertChildEnvRequest(buildChildEnv, 'playground:start', cp.spawned[0].command);
	// The SMTP settings server-runner.js reads ride along as extras instead of
	// replacing the environment. Hand-building it here is what kept the Playground
	// path outside npm-runner's tests, and what made "zero prerequisites" hold on
	// the npm path but not this one (#146).
	assert.equal(buildChildEnv.calls[0][0].extraEnv.WP_MAIL_SMTP_HOST, '127.0.0.1');
	assert.equal(buildChildEnv.calls[0][0].extraEnv.WP_MAIL_SMTP_PORT, '25');
	assertCrossPlatformSpawnOptions(cp.spawned[0].options, 'playground:start');
	// The runner is told what to serve as one JSON argument: a Core site's
	// build/ as the docroot, run from that directory as before (#251), and
	// what the settings hold for a server, at their fallbacks here (#559).
	const serve = JSON.parse(cp.spawned[0].args[1]);
	assert.deepEqual(serve, { strategy: 'docroot', docroot: path.join('/sites/wp', 'build'), phpVersion: '8.3', debug: { wpDebug: true, scriptDebug: true }, xdebug: false });
	assert.equal(cp.spawned[0].options.cwd, path.join('/sites/wp', 'build'));
});

test('playground:start serves a Gutenberg site as a plugin mounted from the checkout itself', async (t) => {
	const settings = fakeSettingsStore({ sites: ['/sites/gb'], siteMeta: { '/sites/gb': { projectType: 'gutenberg' } } });
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...noSmtpServer(),
			...settings.stubs,
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { buildChildEnv: () => ({}) }
		}
	});

	await reachSpawn(t, cp, main.invoke('playground:start', '/sites/gb'));

	assert.equal(path.basename(cp.spawned[0].args[0]), 'server-runner.js');
	const serve = JSON.parse(cp.spawned[0].args[1]);
	assert.deepEqual(serve, { strategy: 'plugin-mount', pluginDir: '/sites/gb', pluginSlug: 'gutenberg', phpVersion: '8.3', debug: { wpDebug: true, scriptDebug: true }, xdebug: false });
	// There is no build/ docroot to run from: the checkout is the plugin.
	assert.equal(cp.spawned[0].options.cwd, '/sites/gb');
});

// The settings reach the server through the config the runner is handed
// (#559), read at each start; a version the bundled Playground does not have,
// left in the store by a bump, is passed over for the fallback.
test('playground:start hands the runner the PHP version and the debug flags from the settings', async (t) => {
	const settings = fakeSettingsStore({ preferences: { phpVersion: '8.4', wpDebug: false } });
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: { ...silentLogging(), ...noSmtpServer(), ...settings.stubs, 'child_process': { spawn: cp.spawn }, './npm-runner': { buildChildEnv: () => ({}) } }
	});

	await reachSpawn(t, cp, main.invoke('playground:start', '/sites/wp'));

	const serve = JSON.parse(cp.spawned[0].args[1]);
	assert.equal(serve.phpVersion, '8.4');
	assert.deepEqual(serve.debug, { wpDebug: false, scriptDebug: true });
});

// Xdebug is a setting like the others (#723), read at each start; the URL the
// window is told of says whether the server has it, since a server keeps what
// it started with and the window shows that, not the setting.
test('playground:start hands the runner the Xdebug setting, and the URL it reports says the server has it', async (t) => {
	const settings = fakeSettingsStore({ preferences: { xdebug: true } });
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: { ...silentLogging(), ...noSmtpServer(), ...settings.stubs, 'child_process': { spawn: cp.spawn }, './npm-runner': { buildChildEnv: () => ({}) } }
	});
	const event = createIpcEvent();

	const pending = main.invokeWith('playground:start', event, '/sites/wp');
	await reachSpawn(t, cp, pending);

	assert.equal(JSON.parse(cp.spawned[0].args[1]).xdebug, true);
	cp.children[0].stdout.emit('data', 'SERVER_URL:http://127.0.0.1:9400/\n');
	assert.deepEqual(await pending, { ok: true, url: 'http://127.0.0.1:9400/', xdebug: true });
	assert.deepEqual(event.sent.find((m) => m.channel === 'playground:url').payload, { sitePath: '/sites/wp', url: 'http://127.0.0.1:9400/', xdebug: true });
});

// Every server sends Xdebug to the same port, and an editor cannot tell two
// apart, so only one running server has it (#723): a site started while
// another's server has it starts without it, and is told whose it is. The
// server that had it stopping frees it for the next start.
test('playground:start gives Xdebug to one running server at a time, and says whose it is to the others', async (t) => {
	const settings = fakeSettingsStore({ preferences: { xdebug: true } });
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: { ...silentLogging(), ...noSmtpServer(), ...settings.stubs, 'child_process': { spawn: cp.spawn }, './npm-runner': { buildChildEnv: () => ({}) } }
	});
	const spawnedCount = async (count) => {
		for (let turn = 0; turn < 100 && cp.spawned.length < count; turn++) await new Promise(setImmediate);
		assert.equal(cp.spawned.length, count, 'the handler never reached its spawn');
	};
	const pendings = [];
	t.after(async () => {
		for (const child of cp.children) child.emit('close', 0, null);
		await Promise.all(pendings);
	});
	const start = (sitePath) => {
		const event = createIpcEvent();
		const pending = main.invokeWith('playground:start', event, sitePath);
		pendings.push(pending);
		return { event, pending };
	};

	const first = start('/sites/wp');
	await spawnedCount(1);
	assert.equal(JSON.parse(cp.spawned[0].args[1]).xdebug, true);

	// Started while the first is still starting: it will connect as soon as it
	// is up, so it holds Xdebug already.
	const second = start('/sites/gb');
	await spawnedCount(2);
	assert.equal(JSON.parse(cp.spawned[1].args[1]).xdebug, false);
	cp.children[1].stdout.emit('data', 'SERVER_URL:http://127.0.0.1:9401/\n');
	assert.deepEqual(await second.pending, { ok: true, url: 'http://127.0.0.1:9401/', xdebug: false, xdebugHeldBy: '/sites/wp' });
	assert.deepEqual(second.event.sent.find((m) => m.channel === 'playground:url').payload, { sitePath: '/sites/gb', url: 'http://127.0.0.1:9401/', xdebug: false, xdebugHeldBy: '/sites/wp' });

	cp.children[0].stdout.emit('data', 'SERVER_URL:http://127.0.0.1:9400/\n');
	assert.deepEqual(await first.pending, { ok: true, url: 'http://127.0.0.1:9400/', xdebug: true });

	// The first stops: the next site to start has it.
	cp.children[0].emit('close', 0, null);
	start('/sites/other');
	await spawnedCount(3);
	assert.equal(JSON.parse(cp.spawned[2].args[1]).xdebug, true);
});

// A server that has not reported its address in time is killed and its
// start reported failed (#73). With Xdebug, Playground's own requests while
// it starts connect to the editor too, and a contributor paused on a
// breakpoint there has a server that is waiting, not hung (#723), so it has
// longer. The window can cancel a start; the limit is for one nobody does.
for (const [xdebug, limitMs] of [[false, 120_000], [true, 15 * 60_000]]) {
	test(`playground:start gives a server ${xdebug ? 'with' : 'without'} Xdebug ${limitMs / 60_000} minutes to report its address before it is killed`, async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const settings = fakeSettingsStore({ preferences: { xdebug } });
		const cp = stubbedSpawn();
		const killChildTree = spy();
		const main = loadMain({
			stubs: { ...silentLogging(), ...noSmtpServer(), ...settings.stubs, 'child_process': { spawn: cp.spawn }, './npm-runner': { buildChildEnv: () => ({}) }, './kill-tree': { killChildTree } }
		});

		const pending = main.invokeWith('playground:start', createIpcEvent(), '/sites/wp');
		await reachSpawn(t, cp, pending);

		t.mock.timers.tick(limitMs - 1);
		assert.equal(killChildTree.calls.length, 0, 'killed before its time was up');
		t.mock.timers.tick(1);
		assert.equal(killChildTree.calls.length, 1);
		const result = await pending;
		assert.equal(result.ok, false);
		assert.match(result.error, new RegExp(`within ${limitMs / 1000} seconds`));
	});
}

// A start can be stopped while it starts (#723): with Xdebug a contributor
// can be paused on a breakpoint before the server has an address. A stop
// that comes before the server is spawned, while the start is still reading
// the store, cancels it: nothing is spawned, and the start says it was
// cancelled rather than failed.
test('playground:stop before the server is spawned cancels the start, and nothing is spawned', async () => {
	const settings = fakeSettingsStore();
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: { ...silentLogging(), ...noSmtpServer(), ...settings.stubs, 'child_process': { spawn: cp.spawn }, './npm-runner': { buildChildEnv: () => ({}) } }
	});

	const pending = main.invokeWith('playground:start', createIpcEvent(), '/sites/wp');
	assert.deepEqual(await main.invoke('playground:stop', '/sites/wp'), { ok: true });

	assert.deepEqual(await pending, { ok: false, cancelled: true });
	assert.equal(cp.spawned.length, 0);
});

// Once spawned, a start is stopped as a running server is: its process tree
// is killed, and the start's reply says it did not start.
test('playground:stop while the spawned server has no address yet kills it', async (t) => {
	const settings = fakeSettingsStore();
	const cp = stubbedSpawn();
	const killChildTree = spy((child) => child.emit('close', null, 'SIGTERM'));
	const main = loadMain({
		stubs: { ...silentLogging(), ...noSmtpServer(), ...settings.stubs, 'child_process': { spawn: cp.spawn }, './npm-runner': { buildChildEnv: () => ({}) }, './kill-tree': { killChildTree } }
	});

	const pending = main.invokeWith('playground:start', createIpcEvent(), '/sites/wp');
	await reachSpawn(t, cp, pending);
	assert.deepEqual(await main.invoke('playground:stop', '/sites/wp'), { ok: true });

	assert.equal(killChildTree.calls.length, 1);
	assert.equal((await pending).ok, false);
});

test('playground:start passes over a stored PHP version the bundled Playground no longer has', async (t) => {
	const settings = fakeSettingsStore({ preferences: { phpVersion: '5.6' } });
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: { ...silentLogging(), ...noSmtpServer(), ...settings.stubs, 'child_process': { spawn: cp.spawn }, './npm-runner': { buildChildEnv: () => ({}) } }
	});

	await reachSpawn(t, cp, main.invoke('playground:start', '/sites/wp'));

	assert.equal(JSON.parse(cp.spawned[0].args[1]).phpVersion, '8.3');
});

test('playground:php-versions lists what the bundled Playground has, and settings:set keeps only one of those (#559)', async () => {
	const settings = fakeSettingsStore();
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const { versions } = await main.invoke('playground:php-versions');
	assert.ok(versions.includes('8.3'), 'the fallback is one the bundle has');
	assert.deepEqual(await main.invoke('settings:set', 'phpVersion', versions[0]), { ok: true, settings: { ...(await main.invoke('settings:get')).settings, phpVersion: versions[0] } });
	assert.equal((await main.invoke('settings:set', 'phpVersion', '5.6')).ok, false);
	assert.equal(settings.values.preferences.phpVersion, versions[0]);
	assert.deepEqual(await main.invoke('settings:set', 'wpDebug', false), { ok: true, settings: { ...(await main.invoke('settings:get')).settings, wpDebug: false } });
	assert.equal((await main.invoke('settings:set', 'wpDebug', 'off')).ok, false);
});

test('playground-web:start spawns its runner through npm-runner too', async (t) => {
	const env = { PATH: '/shims' };
	const buildChildEnv = spy(() => env);
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...noWebProbe(),
			...webDirOnDisk(),
			'child_process': { spawn: cp.spawn },
			'./npm-runner': { buildChildEnv }
		}
	});

	await reachSpawn(t, cp, main.invoke('playground-web:start'));

	assert.equal(path.basename(cp.spawned[0].args[0]), 'playground-web-runner.js');
	assert.equal(cp.spawned[0].options.env, env);
	assertChildEnvRequest(buildChildEnv, 'playground-web:start', cp.spawned[0].command);
	assertCrossPlatformSpawnOptions(cp.spawned[0].options, 'playground-web:start');
});

test('playground:stop ends the server tree rather than signalling the child', async (t) => {
	const cp = stubbedSpawn();
	const killChildTree = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...noSmtpServer(),
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree }
		}
	});

	await reachSpawn(t, cp, main.invoke('playground:start', '/sites/wp'));

	assert.deepEqual(await main.invoke('playground:stop', '/sites/wp'), { ok: true });
	// The Playground server is a tree too — the runner spawns the PHP-WASM worker
	// — so stopping a site with child.kill() left it running (#146, same class as
	// #83).
	assert.deepEqual(killChildTree.calls, [[cp.children[0]]]);
	assert.deepEqual(cp.children[0].kill.calls, []);
});

// A server that dies before it reports a URL fails the start with main's own
// sentence, which the window shows after "Dev server failed to start:". It is
// said in the locale main applied at startup, with the code put into it.
test('playground:start words a server that died before its URL in the locale main applied (#627)', async (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => removeFilter('i18n.gettext', 'test/pseudo-locale'));
	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...noSmtpServer(),
			...fakeSettingsStore().stubs,
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree: () => {} }
		}
	});

	const pending = main.invoke('playground:start', '/sites/wp');
	await waitForSpawnCount(cp, 1);
	cp.children[0].emit('close', 1, 'SIGTERM');

	const res = await pending;
	assert.equal(res.ok, false);
	assert.equal(res.error, pseudoLocalize('Server exited with code %1$s (signal %2$s) before reporting a URL').replace('%1$s', '1').replace('%2$s', 'SIGTERM'));
});

// Where the web server cannot start, the window shows main's sentence as it
// is, so it is said in the locale main applied: with no folder to serve, and
// with a server that exits before it is ready (#630).
test('playground-web:start words its failures in the locale main applied (#630)', async (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => removeFilter('i18n.gettext', 'test/pseudo-locale'));

	const noFolder = loadMain({ stubs: { ...silentLogging(), ...noWebProbe(), 'fs': { existsSync: () => false } } });
	const missing = await noFolder.invoke('playground-web:start');
	assert.deepEqual(missing, { ok: false, error: pseudoLocalize('%s directory not found.').replace('%s', 'local-playground-web') });

	const cp = stubbedSpawn();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...noWebProbe(),
			...webDirOnDisk(),
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree: () => {} }
		}
	});
	const pending = main.invoke('playground-web:start');
	await waitForSpawnCount(cp, 1);
	cp.children[0].emit('close', 1, null);
	assert.deepEqual(await pending, { ok: false, error: pseudoLocalize('Server exited before becoming ready') });
});

test('playground-web:stop ends the web server tree rather than signalling the child', async (t) => {
	const cp = stubbedSpawn();
	const killChildTree = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...noWebProbe(),
			...webDirOnDisk(),
			'child_process': { spawn: cp.spawn },
			'./kill-tree': { killChildTree }
		}
	});

	await reachSpawn(t, cp, main.invoke('playground-web:start'));

	assert.deepEqual(await main.invoke('playground-web:stop'), { ok: true });
	assert.deepEqual(killChildTree.calls, [[cp.children[0]]]);
	assert.deepEqual(cp.children[0].kill.calls, []);
});

// --- ticket handler (#109) -----------------------------------------------

test('sites:set-ticket validates the reference through trac-ticket', async () => {
	const settings = fakeSettingsStore({ sites: ['/sites/wp'] });
	const parseTicketRef = spy(() => ({ ok: false, error: 'not a ticket' }));
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './renderer/trac-ticket.cjs': { parseTicketRef } }
	});

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '62281');

	assert.deepEqual(parseTicketRef.calls, [['62281']]);
	assert.deepEqual(result, { ok: false, error: 'not a ticket' });
});

test('sites:set-ticket refuses unregistered site paths before writing metadata', async () => {
	const settings = fakeSettingsStore({ sites: ['/sites/wp'] });
	const parseTicketRef = spy(() => ({ ok: true, id: 62281 }));
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './renderer/trac-ticket.cjs': { parseTicketRef } }
	});

	const result = await main.invoke('sites:set-ticket', '/sites/unknown', '62281');

	assert.deepEqual(result, { ok: false, error: 'Site is not registered' });
	assert.deepEqual(parseTicketRef.calls, []);
	assert.deepEqual(settings.values.siteMeta, {});
});

// --- apply handlers (#11) ------------------------------------------------

test('git:preview-patch reads the patch through patch-plan, in the site\'s layout', async () => {
	const parsePatchFiles = spy(() => ({ ok: false, error: 'unreadable' }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp', '/sites/gb'], siteMeta: { '/sites/gb': { projectType: 'gutenberg' } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-plan.cjs': { parsePatchFiles, planApply: () => ({}) } } });

	const result = await main.invoke('git:preview-patch', '/sites/wp', 'PATCH TEXT');
	await main.invoke('git:preview-patch', '/sites/gb', 'PATCH TEXT');

	// The layout is the registry's for the site (#251): a record with no type
	// reads as Core, so the preview steers paths under src/ as it always did.
	assert.deepEqual(parsePatchFiles.calls, [['PATCH TEXT', { layout: 'src-layout' }], ['PATCH TEXT', { layout: 'repo-relative' }]]);
	assert.deepEqual(result, { ok: false, error: 'unreadable' });
});

// --- what the collision warning is measured against (#301) ----------------

// A patch against `src/wp-login.php`, the file the parked repo's ticket work is
// in. Written the way the app's own reader expects to read it back.
const LOGIN_DIFF = `diff --git a/src/wp-login.php b/src/wp-login.php
index 384bf9e..dbfa038 100644
--- a/src/wp-login.php
+++ b/src/wp-login.php
@@ -1,2 +1,2 @@
 <?php // login
-// the ticket work
+// somebody else's change
`;

// The silence #301 is about, end to end. A resumed ticket has its work in the
// WIP commit and a worktree that matches it exactly, so the narrow question
// answers "clean" — correctly, and it must keep doing so for the checkout
// guards. The warning cannot be built on that answer: measured from HEAD it
// says nothing at all, and the patch lands on top of the contributor's work
// with no warning.
test('git:preview-patch warns about work parked in the WIP commit (#301)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t, { workFile: 'src/wp-login.php' });
	const main = parkedTicketMain(dir, baseOid);

	const narrow = await main.invoke('git:worktree-dirty', dir);
	assert.equal(narrow.dirty, false, 'nothing is uncommitted — the guards keep their answer');

	const preview = await main.invoke('git:preview-patch', dir, LOGIN_DIFF);
	assert.equal(preview.ok, true);
	assert.deepEqual(preview.conflicts, ['src/wp-login.php']);
});

// The other direction: a file edited back to what the base holds carries none
// of the contributor's work, whatever HEAD says about it. Announcing it sends
// someone looking for changes they never made.
test('git:preview-patch does not warn about a file that matches the base (#301)', async (t) => {
	const { dir, baseOid, workFile, baseText } = await parkedTicketRepo(t, { workFile: 'src/wp-login.php' });
	// Differs from HEAD (the parked commit), identical to the branch point.
	fs.writeFileSync(path.join(dir, workFile), baseText);
	const main = parkedTicketMain(dir, baseOid);

	const narrow = await main.invoke('git:worktree-dirty', dir);
	assert.equal(narrow.dirty, true, 'HEAD-relative this file reads as edited');

	const preview = await main.invoke('git:preview-patch', dir, LOGIN_DIFF);
	assert.equal(preview.ok, true);
	assert.deepEqual(preview.conflicts, []);
});

// And a patch that touches nothing the ticket has worked on still warns about
// nothing — the wider baseline widens what counts as the contributor's work,
// it does not warn about every file in the patch.
test('git:preview-patch stays quiet about files the ticket never touched (#301)', async (t) => {
	const { dir, baseOid } = await parkedTicketRepo(t, { workFile: 'src/wp-login.php' });
	const main = parkedTicketMain(dir, baseOid);

	const preview = await main.invoke('git:preview-patch', dir, LOGIN_DIFF.replace(/wp-login\.php/g, 'wp-signup.php'));
	assert.equal(preview.ok, true);
	assert.deepEqual(preview.paths, ['src/wp-signup.php']);
	assert.deepEqual(preview.conflicts, []);
});

// --- what the app says when it does not know the base (#308) --------------

// The same repo the tests above use, with trunk moved on after the branch was
// born — the shape "Update to latest trunk" leaves, and the reason substituting
// today's trunk for an unrecorded base is a guess rather than a reading. The
// branch does not carry `src/wp-signup.php`, so measured against today's trunk
// it looks like the contributor deleted a file they have never opened.
async function movedOnTrunkRepo(t) {
	const repo = await parkedTicketRepo(t, { workFile: 'src/wp-login.php' });
	const { dir } = repo;
	gitOk(['checkout', 'trunk'], dir);
	fs.writeFileSync(path.join(dir, 'src', 'wp-signup.php'), '<?php // signup\n');
	commitFiles(dir, ['src/wp-signup.php'], 'trunk moves on');
	gitOk(['checkout', 'ticket/62281'], dir);
	return repo;
}

// A ticket branch with no recorded base belongs to a site or branch created
// outside the app. For 1.0 that is a limitation, not a recovery workflow: do
// not guess from today's trunk and present the result as the contributor's work.
test('git:preview-patch refuses a ticket with no recorded base (#308)', async (t) => {
	const { dir } = await movedOnTrunkRepo(t);
	const main = parkedTicketMain(dir, null);

	const preview = await main.invoke('git:preview-patch', dir, LOGIN_DIFF);
	assert.equal(preview.ok, false);
	assert.match(preview.error, /could not check your work/i);
	assert.equal(preview.conflicts, undefined);
});

// A repo whose `trunk` ref is gone: the base cannot be recorded and cannot be
// worked out either. Before #308 this came back as null, which every caller
// reads as "this site is on trunk" — so the walk fell back to HEAD, a resumed
// ticket matches HEAD exactly, and the preview reported a clean tree over a
// morning's work. It has to fail instead.
async function unreadableBaseRepo(t) {
	const repo = await parkedTicketRepo(t, { workFile: 'src/wp-login.php' });
	gitOk(['branch', '-D', 'trunk'], repo.dir);
	return repo;
}

test('git:preview-patch also fails honestly when the repository cannot provide a base (#308)', async (t) => {
	const { dir } = await unreadableBaseRepo(t);
	const main = parkedTicketMain(dir, null);

	const preview = await main.invoke('git:preview-patch', dir, LOGIN_DIFF);

	assert.equal(preview.ok, false, 'an unreadable base must not read as a clean tree');
	assert.match(preview.error, /could not/i);
	assert.equal(preview.conflicts, undefined);
});

// The same failure on the question the card asks. Answering "nothing here"
// would be the #301 silence again, reached through the failure path.
test('git:unsubmitted-work fails rather than reporting a clean unrecorded ticket (#308)', async (t) => {
	const { dir } = await movedOnTrunkRepo(t);
	const main = parkedTicketMain(dir, null);

	const res = await main.invoke('git:unsubmitted-work', dir);

	assert.equal(res.ok, false);
	assert.match(res.error, /no recorded starting point/);
});

// And on the destructive one. The uncommitted-only reset is not a safe stand-in
// for a discard to base: it looks like it worked, leaves the parked WIP commit
// where it was, and the modal comes back listing the work it just promised to
// throw away.
test('git:discard-to-base refuses rather than half-discarding without a recorded base (#308)', async (t) => {
	const { dir, workFile } = await movedOnTrunkRepo(t);
	fs.writeFileSync(path.join(dir, 'loose.php'), '<?php // uncommitted\n');
	const main = parkedTicketMain(dir, null);

	const res = await main.invoke('git:discard-to-base', dir);

	assert.equal(res.ok, false);
	assert.match(res.error, /no recorded starting point/);
	assert.equal(fs.existsSync(path.join(dir, 'loose.php')), true, 'nothing was discarded, so nothing was discarded');
	assert.match(fs.readFileSync(path.join(dir, workFile), 'utf8'), /the ticket work/);
});

// A patch cannot be taken against a base the app could not read: the fallback
// is HEAD, and HEAD on a resumed ticket is the contributor's own parked work,
// so the "patch" would come back empty and read as nothing to submit.
test('git:get-patch refuses an unrecorded base rather than diffing against HEAD (#308)', async (t) => {
	const { dir } = await movedOnTrunkRepo(t);
	const main = parkedTicketMain(dir, null);

	const res = await main.invoke('git:get-patch', dir);

	assert.equal(res.ok, false);
	assert.match(res.error, /no recorded starting point/);
	assert.equal(res.patch, undefined);
});

// git:apply-patch reads the store for its guard before delegating, which is the
// seam fakeSettingsStore stands in for — so it is a wired handler, not a hole.
// It streams, so its result comes back on the :done channel, not the return.
//
// Waited on the clock rather than on a count of event-loop turns, and the only
// way anything in this file should wait for a streamed message — a new inline
// tick loop is the bug below waiting to happen again. These
// handlers read the worktree to decide where per-branch state lives (#108), so
// how many turns a result takes is a property of the filesystem underneath —
// a fixed tick budget passed on macOS and ran out on Windows, where the same
// failing path lookup is slower. This returns as soon as the message lands, so
// the budget costs nothing in the normal case; do not tighten it back into a
// tick count.
async function waitForSend(event, channel, match = () => true, budgetMs = 4000) {
	const started = Date.now();
	while (Date.now() - started < budgetMs) {
		const hit = event.sent.find((m) => m.channel === channel && match(m));
		if (hit) return hit.payload;
		await new Promise((r) => setTimeout(r, 5));
	}
	throw new Error(`${channel} never arrived`);
}

async function waitForDone(event, channel, key, id) {
	return waitForSend(event, channel, (m) => m.payload[key] === id);
}

async function applyDone(event, applyId) {
	return waitForDone(event, 'git:apply-patch:done', 'applyId', applyId);
}

test('git:apply-patch refuses an unregistered site path before touching patch-apply', async () => {
	const applyPatchToDir = spy(async () => ({ ok: true, applied: [], skipped: [] }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'] });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/unknown', { patchText: 'P' });

	assert.deepEqual(await applyDone(event, applyId), { applyId, ok: false, error: 'Site is not registered' });
	assert.deepEqual(applyPatchToDir.calls, []);
});

// The site's patch layout rides with every apply and undo (#251): a Gutenberg
// site's diffs are applied where they name the file, a Core site's are steered
// under src/ as they always were.
test('git:apply-patch hands patch-apply the site\'s layout, on the apply and on the undo', async () => {
	const applyPatchToDir = spy(async () => ({ ok: true, applied: ['packages/a.js'], skipped: [] }));
	const settings = fakeSettingsStore({ sites: ['/sites/gb', '/sites/wp'], siteMeta: { '/sites/gb': { projectType: 'gutenberg' }, '/sites/wp': {} } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const gb = createIpcEvent();
	const { applyId: gbId } = await main.invokeWith('git:apply-patch', gb, '/sites/gb', { patchText: 'PATCH', label: 'PR 1' });
	await applyDone(gb, gbId);
	const wp = createIpcEvent();
	const { applyId: wpId } = await main.invokeWith('git:apply-patch', wp, '/sites/wp', { patchText: 'PATCH', label: 'PR 2' });
	await applyDone(wp, wpId);

	assert.equal(applyPatchToDir.calls[0][0].layout, 'repo-relative');
	assert.equal(applyPatchToDir.calls[1][0].layout, 'src-layout');

	// The undo takes the same layout: a revert steered under a different
	// layout than the apply would look for files where they never went.
	const undo = createIpcEvent();
	const { applyId: undoId } = await main.invokeWith('git:apply-patch', undo, '/sites/gb', { reverse: true });
	await applyDone(undo, undoId);
	assert.equal(applyPatchToDir.calls[2][0].reverse, true);
	assert.equal(applyPatchToDir.calls[2][0].layout, 'repo-relative');
});

test('git:apply-patch delegates a forward apply to patch-apply and records it', async () => {
	const applyPatchToDir = spy(async () => ({ ok: true, applied: ['src/a.php'], skipped: [] }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'] });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { patchText: 'PATCH', label: 'PR 11705' });
	const done = await applyDone(event, applyId);

	assert.equal(done.ok, true);
	assert.equal(applyPatchToDir.calls.length, 1);
	const [args] = applyPatchToDir.calls[0];
	assert.equal(args.dir, '/sites/wp');
	assert.equal(args.patchText, 'PATCH');
	assert.equal(args.reverse, false);
	// The revert record is what makes Revert possible; without it the patch is
	// applied but silently unrevertable.
	const stored = settings.values.siteMeta['/sites/wp'].appliedPatch;
	assert.equal(stored.label, 'PR 11705');
	assert.equal(stored.text, 'PATCH');
	assert.deepEqual(stored.files, ['src/a.php']);
});

// What the patch wrote, fingerprinted with the record (#669), so a later edit
// to one of its files can be told from the patch itself. A file the patch
// removed has no content, and no fingerprint.
test('git:apply-patch records a fingerprint of each file the patch wrote (#669)', async (t) => {
	const dir = tempDir(t, 'ipc-wiring-fingerprint-');
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'a.php'), '<?php // patched\n');
	const applyPatchToDir = spy(async () => ({ ok: true, applied: ['src/a.php', 'src/gone.php'], skipped: [] }));
	const settings = fakeSettingsStore({ sites: [dir] });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, dir, { patchText: 'PATCH', label: 'x.patch' });
	assert.equal((await applyDone(event, applyId)).ok, true);

	assert.deepEqual(settings.values.siteMeta[dir].appliedPatch.fingerprints, {
		'src/a.php': fingerprint(Buffer.from('<?php // patched\n')),
		'src/gone.php': null
	});
});

test('git:apply-patch refuses a second patch while one is already applied', async () => {
	const applyPatchToDir = spy(async () => ({ ok: true, applied: [], skipped: [] }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'first', text: 'X' } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { patchText: 'SECOND' });
	const done = await applyDone(event, applyId);

	assert.equal(done.ok, false);
	assert.match(done.error, /already applied/);
	assert.deepEqual(applyPatchToDir.calls, []);
});

test('git:apply-patch says its refusals and its progress in the locale main applied (#628)', async (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { sprintf } = require('@wordpress/i18n');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => removeFilter('i18n.gettext', 'test/pseudo-locale'));
	const pseudo = (format, ...args) => sprintf(pseudoLocalize(format), ...args);
	const applyPatchToDir = spy(async () => ({ ok: true, applied: ['src/a.php'], skipped: [] }));

	// A second patch while one is applied, with the first one's name in it.
	const busy = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { appliedPatch: { label: 'first.diff', text: 'X' } } } });
	const refusing = loadMain({ stubs: { ...silentLogging(), ...busy.stubs, './patch-apply': { applyPatchToDir } } });
	const second = createIpcEvent();
	const { applyId: secondId } = await refusing.invokeWith('git:apply-patch', second, '/sites/wp', { patchText: 'SECOND' });
	assert.equal((await applyDone(second, secondId)).error, pseudo('%s is already applied. Revert it before applying another patch.', 'first.diff'));

	// A revert with nothing stored, then an apply and the line that opens it.
	const empty = fakeSettingsStore({ sites: ['/sites/wp'] });
	const main = loadMain({ stubs: { ...silentLogging(), ...empty.stubs, './patch-apply': { applyPatchToDir } } });
	const revert = createIpcEvent();
	const { applyId: revertId } = await main.invokeWith('git:apply-patch', revert, '/sites/wp', { reverse: true });
	assert.equal((await applyDone(revert, revertId)).error, pseudoLocalize('There is no stored patch to revert.'));
	const apply = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', apply, '/sites/wp', { patchText: 'P', label: 'mine.diff' });
	assert.equal((await applyDone(apply, applyId)).ok, true);
	const logged = apply.sent.filter((s) => s.channel === 'git:apply-patch:log').map((s) => s.payload.data).join('');
	assert.ok(logged.includes(pseudo('Applying %s…', 'mine.diff')), logged);
});

test('git:apply-patch reverts using the stored patch text and clears the record', async () => {
	const applyPatchToDir = spy(async () => ({ ok: true, applied: ['src/a.php'], skipped: [] }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'L', text: 'STORED' } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { reverse: true });
	const done = await applyDone(event, applyId);

	assert.equal(done.ok, true);
	const [args] = applyPatchToDir.calls[0];
	assert.equal(args.reverse, true);
	assert.equal(args.patchText, 'STORED', 'a revert applies the patch the app stored, not the renderer');
	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch, null);
});

// The patch is gone from the tree but its record survived (#183/#184). Keeping
// the record would be a dead end: the revert can never succeed, and the
// one-patch-at-a-time guard would refuse every other patch on its behalf.
test('git:apply-patch clears the record when the revert finds no patch to undo', async () => {
	const applyPatchToDir = spy(async () => ({ ok: false, notApplied: true, error: 'That patch is not in this checkout any more.', applied: [], skipped: [] }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'L', text: 'STORED' } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { reverse: true });
	const done = await applyDone(event, applyId);

	assert.equal(done.ok, false);
	assert.equal(done.notApplied, true, 'the renderer needs this to tell a resolution from a failure');
	assert.equal(done.recordCleared, true, 'claimed only when the store write actually landed');
	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch, null);
});

test('git:apply-patch clears a stale revert record from the active ticket branch (#306)', async () => {
	const applyPatchToDir = spy(async () => ({ ok: false, notApplied: true, error: 'That patch is not in this checkout any more.', applied: [], skipped: [] }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 62281,
				currentBranch: 'ticket/62281',
				branches: { 'ticket/62281': { baseOid: 'base', appliedPatch: { label: 'L', text: 'STORED' } } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./patch-apply': { applyPatchToDir },
			'./ticket-branches': { currentBranchName: async () => 'ticket/62281' }
		}
	});

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { reverse: true });
	const done = await applyDone(event, applyId);

	assert.equal(done.recordCleared, true);
	assert.equal(settings.values.siteMeta['/sites/wp'].branches['ticket/62281'].appliedPatch, null);
});

// The mirror of the above: a real failure must leave the record alone, or the
// patch stays in the tree with nothing offering to undo it.
test('git:apply-patch keeps the record when a revert fails for any other reason', async () => {
	const applyPatchToDir = spy(async () => ({ ok: false, error: 'src/a.php has moved on since the patch was written', applied: [], skipped: [] }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'L', text: 'STORED' } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './patch-apply': { applyPatchToDir } } });

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { reverse: true });
	await applyDone(event, applyId);

	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch.text, 'STORED');
});

// A store whose siteMeta write throws: the patch lands on disk but its revert
// record cannot be saved. Persistence is part of the transaction.
function storeThatFailsToPersist() {
	return {
		get: (key) => (key === 'sites' ? ['/sites/wp'] : {}),
		set: (key) => { if (key === 'siteMeta') throw new Error('disk full'); }
	};
}

test('git:apply-patch undoes the apply when its revert record cannot be saved', async () => {
	const applyPatchToDir = spy(async ({ reverse }) => ({ ok: true, applied: reverse ? [] : ['src/a.php'], skipped: [] }));
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'./settings-store': { getStore: async () => storeThatFailsToPersist() },
			'./patch-apply': { applyPatchToDir }
		}
	});

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { patchText: 'PATCH', label: 'L' });
	const done = await applyDone(event, applyId);

	assert.equal(done.ok, false);
	assert.match(done.error, /could not be saved/);
	// The forward apply, then the undo — the tree is put back to match what the
	// renderer is told rather than left with an unrevertable patch.
	assert.deepEqual(applyPatchToDir.calls.map((c) => c[0].reverse), [false, true]);
});

test('git:apply-patch reports applied-but-untracked when the undo also fails', async () => {
	const applyPatchToDir = spy(async ({ reverse }) =>
		reverse ? { ok: false, error: 'cannot undo' } : { ok: true, applied: ['src/a.php'], skipped: [] });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'./settings-store': { getStore: async () => storeThatFailsToPersist() },
			'./patch-apply': { applyPatchToDir }
		}
	});

	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', { patchText: 'PATCH', label: 'L' });
	const done = await applyDone(event, applyId);

	assert.equal(done.ok, false);
	assert.equal(done.appliedButUntracked, true);
	assert.deepEqual(done.files, ['src/a.php']);
	assert.match(done.error, /could not be undone/);
});

// --- linked-PR discovery (#109 / #11) ------------------------------------


// The Trac window opens for a Trac ticket only (#251). A Gutenberg site stores
// its issue in the same field, and its number is also a Core ticket's number:
// scraping it would show that ticket's facts and attachments under the issue.
test('trac:list-attachments opens the Trac window for a Trac site, and refuses a Gutenberg one by name', async (t) => {
	const dir = await fixtureRepo(t);
	const openAndScrape = spy(async () => ({ status: 'ok', items: [], ticket: { summary: 'A Core ticket' } }));
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { projectType: 'gutenberg', tracTicket: 49661 } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trac-view': { openAndScrape, fetchAttachment: async () => ({}) } } });

	const refused = await main.invoke('trac:list-attachments', dir);
	assert.equal(refused.ok, true);
	assert.equal(refused.status, 'not-trac');
	assert.deepEqual(refused.items, []);
	assert.deepEqual(openAndScrape.calls, []);

	const core = await fixtureRepo(t);
	const coreSettings = fakeSettingsStore({ sites: [core], siteMeta: { [core]: { tracTicket: 49661 } } });
	const coreMain = loadMain({ stubs: { ...silentLogging(), ...coreSettings.stubs, './trac-view': { openAndScrape, fetchAttachment: async () => ({}) } } });
	const read = await coreMain.invoke('trac:list-attachments', core);
	assert.equal(read.status, 'ok');
	assert.deepEqual(openAndScrape.calls, [[49661, { backgroundColor: LIGHT_BACKGROUND, hidden: false }]], 'opened in the colour of the app\'s theme');
});

// The last read that answered is kept per ticket (#695), so a relaunch can
// show the ticket's facts and attachments without opening Trac again.
test('trac:list-attachments keeps a read that answered, and a failed read keeps it in view', async (t) => {
	const dir = await fixtureRepo(t);
	let call = 0;
	const openAndScrape = spy(async () => (++call === 1
		? { status: 'ok', items: [{ name: 'a.diff' }], ticket: { summary: 'A Core ticket' } }
		: { status: 'challenge-timeout', items: [] }));
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { tracTicket: 49661 } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trac-view': { openAndScrape, fetchAttachment: async () => ({}) } } });

	const read = await main.invoke('trac:list-attachments', dir);
	assert.ok(read.checkedAt, 'stamped with when it was read');
	assert.deepEqual(settings.values['tracRead:49661'], { checkedAt: read.checkedAt, status: 'ok', items: [{ name: 'a.diff' }], ticket: { summary: 'A Core ticket' } });

	const failed = await main.invoke('trac:list-attachments', dir);
	assert.equal(failed.status, 'challenge-timeout');
	assert.deepEqual(failed.items, [{ name: 'a.diff' }], 'the last read is shown, not emptied');
	assert.deepEqual(failed.ticket, { summary: 'A Core ticket' });
	assert.equal(failed.checkedAt, read.checkedAt);
	assert.equal(settings.values['tracRead:49661'].checkedAt, read.checkedAt, 'a failed read does not replace the saved one');
});

test('trac:list-attachments keeps a read with no attachments, and a failed read with nothing kept is only its failure', async (t) => {
	const dir = await fixtureRepo(t);
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { tracTicket: 49661 } } });
	const failing = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trac-view': { openAndScrape: async () => ({ status: 'closed', items: [] }), fetchAttachment: async () => ({}) } } });

	assert.deepEqual(await failing.invoke('trac:list-attachments', dir), { ok: true, status: 'closed', items: [] });
	assert.equal(settings.values['tracRead:49661'], undefined, 'a read that did not answer is not kept');

	const empty = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trac-view': { openAndScrape: async () => ({ status: 'no-attachments', items: [], ticket: { summary: 'A Core ticket' } }), fetchAttachment: async () => ({}) } } });
	await empty.invoke('trac:list-attachments', dir);
	assert.equal(settings.values['tracRead:49661'].status, 'no-attachments', 'a ticket with nothing attached was still read');
	assert.deepEqual(settings.values['tracRead:49661'].ticket, { summary: 'A Core ticket' });
});

test('trac:cached-attachments hands back the saved read without opening Trac, on a Trac site only', async () => {
	const openAndScrape = spy(async () => ({ status: 'ok', items: [] }));
	const saved = { checkedAt: '2026-10-18T12:00:00.000Z', status: 'no-attachments', items: [], ticket: { summary: 'A Core ticket' } };
	const settings = fakeSettingsStore({
		sites: ['/sites/wp', '/sites/gb', '/sites/none'],
		siteMeta: { '/sites/wp': { tracTicket: 49661 }, '/sites/gb': { projectType: 'gutenberg', tracTicket: 49661 }, '/sites/none': {} },
		'tracRead:49661': saved
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './trac-view': { openAndScrape, fetchAttachment: async () => ({}) } } });

	assert.deepEqual(await main.invoke('trac:cached-attachments', '/sites/wp'), { ok: true, ...saved });
	assert.equal(await main.invoke('trac:cached-attachments', '/sites/gb'), null, 'a Gutenberg issue is not the Core ticket with its number');
	assert.equal(await main.invoke('trac:cached-attachments', '/sites/none'), null);
	assert.deepEqual(openAndScrape.calls, []);
});

// git:list-ticket-patches reads the stored ticket, then delegates to github-prs
// and caches the result — reachable through the same fakeSettingsStore seam.
test('git:list-ticket-patches fetches the linked PRs for the stored ticket', async () => {
	const fetchLinkedPrs = spy(async () => ({ status: 'ok', items: [{ number: 7, title: 'x' }] }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { tracTicket: 62281 } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './github-prs': { fetchLinkedPrs } } });

	const result = await main.invoke('git:list-ticket-patches', '/sites/wp');

	assert.deepEqual(fetchLinkedPrs.calls, [[62281, { known: null, repo: 'WordPress/wordpress-develop', provider: 'trac' }]], 'nothing cached yet, so no dates to reuse');
	assert.equal(result.ok, true);
	assert.equal(result.ticket, 62281);
	assert.equal(result.prs.status, 'ok');
	assert.deepEqual(result.prs.items, [{ number: 7, title: 'x' }]);
});

// The commit dates behind the "Latest" pill cost a request each against a
// shared quota, so a Refresh hands the last-seen list back to the fetcher to
// reuse rather than re-spending the walk — and, on a spent quota, so that a
// failed lookup cannot replace a ranking the contributor could already read
// (issue #281).
test('git:list-ticket-patches hands the cached list back so commit dates are not re-fetched', async () => {
	const cachedItems = [{ number: 7, updatedAt: '2026-07-06T03:10:28Z', commitDate: '2026-04-12T11:30:00Z' }];
	const fetchLinkedPrs = spy(async () => ({ status: 'ok', items: cachedItems, rankComplete: true }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { tracTicket: 62281 } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './github-prs': { fetchLinkedPrs } } });

	await main.invoke('git:list-ticket-patches', '/sites/wp'); // populates the cache
	const result = await main.invoke('git:list-ticket-patches', '/sites/wp');

	assert.deepEqual(fetchLinkedPrs.calls[1], [62281, { known: cachedItems, repo: 'WordPress/wordpress-develop', provider: 'trac' }]);
	assert.equal(result.prs.rankComplete, true, 'the completeness of the ranking survives the cache');
});

test('git:list-ticket-patches falls back to the cached list when GitHub cannot be read', async () => {
	let call = 0;
	const fetchLinkedPrs = spy(async () => (++call === 1
		? { status: 'ok', items: [{ number: 7 }] }
		: { status: 'rate-limited', items: [], error: 'limit' }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { tracTicket: 62281 } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './github-prs': { fetchLinkedPrs } } });

	await main.invoke('git:list-ticket-patches', '/sites/wp'); // populates the cache
	const result = await main.invoke('git:list-ticket-patches', '/sites/wp');

	assert.equal(result.prs.status, 'rate-limited');
	assert.deepEqual(result.prs.items, [{ number: 7 }], 'the last-known-good list is shown, not empty');
	assert.ok(result.prs.cachedAt, 'stamped with when it was last seen');
});

// A Gutenberg site's pull requests live in its own repository and cite an
// issue, not a Trac ticket (#251); both facts ride to github-prs with the call.
// The cache is keyed with the repository too: issue 62281 and ticket 62281
// are different work items, and a Core site's bare key is left as it was so
// nothing already cached is thrown away.
test('git:list-ticket-patches on a Gutenberg site names its repository and provider, and caches apart from Core', async () => {
	const fetchLinkedPrs = spy(async () => ({ status: 'ok', items: [{ number: 9 }], rankComplete: true }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp', '/sites/gb'],
		siteMeta: { '/sites/wp': { tracTicket: 62281 }, '/sites/gb': { projectType: 'gutenberg', tracTicket: 62281 } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './github-prs': { fetchLinkedPrs } } });

	await main.invoke('git:list-ticket-patches', '/sites/wp');
	const result = await main.invoke('git:list-ticket-patches', '/sites/gb');

	assert.deepEqual(fetchLinkedPrs.calls[0], [62281, { known: null, repo: 'WordPress/wordpress-develop', provider: 'trac' }]);
	assert.deepEqual(fetchLinkedPrs.calls[1], [62281, { known: null, repo: 'WordPress/gutenberg', provider: 'github-issue' }], 'the Core list for the same number is not handed back as known');
	assert.equal(result.ok, true);
	assert.ok(settings.values['ticketPatches:62281'], 'the Core key is the one it always was');
	assert.ok(settings.values['ticketPatches:WordPress/gutenberg:62281'], 'the Gutenberg key carries the repository');
});

// Whether a number typed into the issue field is a pull request (#736): asked
// of the site's own repository on a Gutenberg site, and not asked at all on a
// Core site, whose Trac tickets share no numbers with GitHub.
test('github:is-pull-request asks github-prs about the site\'s own repository, and only on a GitHub-issue site', async () => {
	const isPullRequest = spy(async () => ({ known: true, pullRequest: true, fixes: [70001] }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp', '/sites/gb'],
		siteMeta: { '/sites/wp': {}, '/sites/gb': { projectType: 'gutenberg' } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './github-prs': { isPullRequest } } });

	assert.deepEqual(await main.invoke('github:is-pull-request', '/sites/gb', 71234), { ok: true, pullRequest: true, fixes: [70001] });
	assert.deepEqual(await main.invoke('github:is-pull-request', '/sites/wp', 71234), { ok: true, pullRequest: false });
	assert.deepEqual(isPullRequest.calls, [[71234, { repo: 'WordPress/gutenberg' }]]);
	assert.equal((await main.invoke('github:is-pull-request', '/sites/other', 1)).ok, false, 'an unregistered site is refused');
});

// The id crosses IPC untrusted, so it is read by the parser the link uses:
// what `Number()` would accept (`0x1f`, `1e3`) or past the bound is refused
// before anything is asked of GitHub.
test('github:is-pull-request reads the id with the site\'s own parser, and asks nothing about one it refuses', async () => {
	const isPullRequest = spy(async () => ({ known: true, pullRequest: false }));
	const settings = fakeSettingsStore({ sites: ['/sites/gb'], siteMeta: { '/sites/gb': { projectType: 'gutenberg' } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './github-prs': { isPullRequest } } });

	for (const id of ['0x1f', '1e3', '99999999', 0, null]) {
		assert.equal((await main.invoke('github:is-pull-request', '/sites/gb', id)).ok, false, `refuses ${id}`);
	}
	assert.deepEqual(isPullRequest.calls, []);
	await main.invoke('github:is-pull-request', '/sites/gb', '#4496');
	assert.deepEqual(isPullRequest.calls, [[4496, { repo: 'WordPress/gutenberg' }]]);
});

// No clear answer links anyway, and says why in the log: a check that stopped
// working on a spent quota must leave a trace, not quietly let pull requests
// through (#736).
test('github:is-pull-request links when GitHub gives no clear answer, and logs the reason', async () => {
	const logEvent = spy(() => {});
	const settings = fakeSettingsStore({ sites: ['/sites/gb'], siteMeta: { '/sites/gb': { projectType: 'gutenberg' } } });
	const main = loadMain({ stubs: {
		...silentLogging({ logEvent }),
		...settings.stubs,
		'./github-prs': { isPullRequest: async () => ({ known: false, reason: 'rate-limited (GitHub returned 403)' }) }
	} });

	assert.deepEqual(await main.invoke('github:is-pull-request', '/sites/gb', 71234), { ok: true, pullRequest: false });
	const logged = logEvent.calls.filter(([area]) => area === 'github').map(([, line]) => line);
	assert.ok(logged.some((line) => line.includes('#71234') && line.includes('rate-limited')), `logged: ${JSON.stringify(logged)}`);
});

test('git:list-ticket-patches returns no-ticket without calling github-prs when none is linked', async () => {
	const fetchLinkedPrs = spy(async () => ({ status: 'ok', items: [] }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './github-prs': { fetchLinkedPrs } } });

	const result = await main.invoke('git:list-ticket-patches', '/sites/wp');

	assert.equal(result.prs.status, 'no-ticket');
	assert.deepEqual(fetchLinkedPrs.calls, []);
});

// The update has to run from trunk, so it parks the ticket first — and then has
// to put the contributor back. Stranding them on trunk while the panel still
// names the ticket means every patch comes out empty and the only way back to
// the work is to unlink and re-link.
test('git:update-trunk parks the ticket, updates, and returns to it (issue #108)', async () => {
	// The branch name follows the checkouts. A constant would hide the park from
	// every read the handler makes between it and the return — which is how the
	// site-level write of #419 went unseen here for as long as it did.
	let head = 'ticket/59234';
	const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => head);
	const updateToLatestTrunk = spy(async () => ({
		upToDate: false, oldOid: 'old', newOid: 'new', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z'
	}));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 59234,
				currentBranch: 'ticket/59234',
				branches: { 'ticket/59234': { tracTicket: 59234, baseOid: 'abc' } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(switchToBranch.calls.length, 2, 'parked onto trunk, then returned');
	assert.equal(switchToBranch.calls[0][1], 'trunk');
	assert.equal(switchToBranch.calls[0][2].baseOid, 'abc', 'parked onto its own branch point');
	assert.equal(switchToBranch.calls[1][1], 'ticket/59234', 'the contributor ends up back on their ticket');

	const meta = settings.values.siteMeta['/sites/wp'];
	assert.equal(meta.currentBranch, 'ticket/59234');
	assert.equal(meta.tracTicket, 59234, 'the panel and the worktree must agree on the ticket');
	assert.equal(meta.trunkOid, 'new');
	// The incomplete flag describes the build every branch shares (#475).
	assert.equal(meta.updateIncomplete, true);
	assert.equal(meta.branches['ticket/59234'].updateIncomplete, undefined, 'and is not kept per branch');
});

// The same lost write, one scope up. `sites:set-ticket` used to read the
// branch's recorded base on the existing-branch path and write it straight
// back, with the store awaited in between — so a `branches:rebase` that landed
// in that window had its new base overwritten by the one it had just replaced.
// The ticket then measures every patch against a trunk its work is no longer
// on, which is exactly the silent wrong patch #172 is about.
//
// Staged the same way as the test above: the link is held at each of its store
// accesses while a rebase runs to completion inside it.
test('linking a ticket does not roll back a rebase that lands while it switches (issue #172)', async (t) => {
	const flows = new AsyncLocalStorage();

	async function run(holdAt) {
		// Following the checkout is what makes the switch visible to the rebase
		// running inside it: with a constant here the link would find itself
		// already on the branch and return before it ever reads the base.
		let head = 'trunk';
		const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true }; });
		const currentBranchName = spy(async () => head);
		const rebaseOntoTrunk = spy(async () => ({ to: 'rebased', from: 'old', rebased: true }));
		const settings = fakeSettingsStore({
			sites: ['/sites/wp'],
			siteMeta: {
				'/sites/wp': {
					currentBranch: 'trunk',
					branches: { 'ticket/61002': { tracTicket: 61002, baseOid: 'old' } }
				}
			}
		});
		const { getStore: storeOf } = settings.stubs['./settings-store'];
		let accesses = 0;
		let rebase = null;
		const getStore = async () => {
			if (flows.getStore() === 'link') {
				accesses += 1;
				if (accesses === holdAt) {
					rebase = flows.run('rebase', () => main.invoke('branches:rebase', '/sites/wp')).catch((e) => e);
					await Promise.race([
						rebase,
						new Promise((_r, reject) => setTimeout(
							() => reject(new Error(`the rebase never finished inside store access ${holdAt}`)),
							4000
						).unref())
					]);
				}
			}
			return storeOf();
		};
		const main = loadMain({
			stubs: {
				...silentLogging(),
				'./settings-store': { getStore },
				'./ticket-branches': {
					switchToBranch,
					rebaseOntoTrunk,
					currentBranchName,
					listTicketBranches: async () => ['ticket/61002'],
					countChangesAgainst: async () => 0
				}
			}
		});

		const link = await flows.run('link', () => main.invoke('sites:set-ticket', '/sites/wp', '61002'));
		return { accesses, link, rebase: await rebase, meta: settings.values.siteMeta['/sites/wp'] };
	}

	const { accesses } = await run(Infinity);
	assert.ok(accesses >= 1, 'the link reaches the store at all, or there is no window to stage');

	let moved = 0;
	for (let holdAt = 1; holdAt <= accesses; holdAt += 1) {
		await t.test(`the rebase lands in store access ${holdAt} of ${accesses}`, async () => {
			const { link, rebase, meta } = await run(holdAt);
			assert.equal(link.ok, true, 'the link itself succeeded');
			// Held before the switch there is no ticket to rebase yet, so the
			// rebase refuses and the base is simply the one already on record.
			// Only the accesses after the switch can lose anything, and the
			// count below is what insists some hold reached them.
			if (rebase && rebase.ok) {
				moved += 1;
				assert.equal(meta.branches['ticket/61002'].baseOid, 'rebased',
					'the base the rebase moved the branch to is the one every patch is measured against');
			} else {
				assert.equal(meta.branches['ticket/61002'].baseOid, 'old', 'nothing moved it, so nothing changed it');
			}
		});
	}
	assert.ok(moved >= 1, 'at least one hold has to be late enough for the rebase to run, or this proves nothing');
});


// The last writer of this shape, and the one that costs a contributor a patch
// rather than a base. A rebase keeps the applied-patch record and drops only
// its text, and it used to read that record, resolve the write scope (a Git
// spawn), and then write back what it had read. A discard or an apply landing
// in that window was replaced by the record from before it: "PR #8913 applied ·
// Revert" over a tree the discard had just emptied, and a Revert that cannot
// find its hunks.
test('a rebase does not restore an applied-patch record a discard cleared while it ran (issue #172)', async (t) => {
	const flows = new AsyncLocalStorage();

	async function run(holdAt) {
		const rebaseOntoTrunk = spy(async () => ({ to: 'new', from: 'old', rebased: true }));
		const discardChanges = spy(async () => ({ discarded: true }));
		const settings = fakeSettingsStore({
			sites: ['/sites/wp'],
			siteMeta: {
				'/sites/wp': {
					tracTicket: 61002,
					currentBranch: 'ticket/61002',
					branches: {
						'ticket/61002': {
							tracTicket: 61002,
							baseOid: 'old',
							appliedPatch: { label: 'PR #8913', appliedAt: '2026-01-01T00:00:00.000Z', files: ['a.php'], text: 'STORED' }
						}
					}
				}
			}
		});
		const { getStore: storeOf } = settings.stubs['./settings-store'];
		let accesses = 0;
		let discard = null;
		const getStore = async () => {
			if (flows.getStore() === 'rebase') {
				accesses += 1;
				if (accesses === holdAt) {
					discard = flows.run('discard', () => main.invoke('git:discard-changes', '/sites/wp')).catch((e) => e);
					await Promise.race([
						discard,
						new Promise((_r, reject) => setTimeout(
							() => reject(new Error(`the discard never finished inside store access ${holdAt}`)),
							4000
						).unref())
					]);
				}
			}
			return storeOf();
		};
		const main = loadMain({
			stubs: {
				...silentLogging(),
				'./settings-store': { getStore },
				'./trunk-update': { discardChanges },
				'./ticket-branches': { rebaseOntoTrunk, currentBranchName: async () => 'ticket/61002' }
			}
		});

		const rebase = await flows.run('rebase', () => main.invoke('branches:rebase', '/sites/wp'));
		return { accesses, rebase, discard: await discard, meta: settings.values.siteMeta['/sites/wp'] };
	}

	const { accesses } = await run(Infinity);
	assert.ok(accesses >= 1, 'the rebase reaches the store at all, or there is no window to stage');

	let cleared = 0;
	for (let holdAt = 1; holdAt <= accesses; holdAt += 1) {
		await t.test(`the discard lands in store access ${holdAt} of ${accesses}`, async () => {
			const { rebase, discard, meta } = await run(holdAt);
			assert.equal(rebase.ok, true, 'the rebase itself succeeded');
			const entry = meta.branches['ticket/61002'];
			assert.equal(entry.baseOid, 'new', 'the rebase still wrote its own record, so this run staged a real overlap');
			if (discard && discard.ok) {
				cleared += 1;
				assert.equal(entry.appliedPatch, null,
					'the discard emptied the tree, so nothing may put its record back');
			} else {
				// Refused before it wrote, so the record is the rebase's own:
				// kept for the #328 ownership guard, with its text dropped.
				assert.equal(entry.appliedPatch.label, 'PR #8913');
				assert.equal(entry.appliedPatch.text, null);
			}
		});
	}
	assert.ok(cleared >= 1, 'some hold has to let the discard through, or this proves nothing');
});

// The migration to the #108 branch shape is the one write that cannot be a
// single read-change-write: its git work (list the branches, create one) sits
// between the read and the write, and the map it has built by then is a whole
// map. Two flows entering it at once therefore race, and the loser's map is
// built from a record that predates the winner's.
//
// `branches:rebase` is the flow here only because it migrates on its way in and
// then reads what the migration returned, which is what makes both halves of
// the correction observable from outside.
function migratingMain(settings, ticketBranches) {
	return loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { currentBranchName: async () => 'ticket/59234', ...ticketBranches }
		}
	});
}

test('a migration that finished first is not overwritten by one still doing its git work (issue #172)', async () => {
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		// A pre-#108 site: a ticket, and no `branches` map at all.
		siteMeta: { '/sites/wp': { tracTicket: 59234 } }
	});
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	let calls = 0;
	const main = migratingMain(settings, {
		// The loser is held on its first call, after it has read the record and
		// before it can write, and comes back to a branch the winner created
		// while it waited. Holding on a flag the loser sets itself would make
		// the loser the winner and there would be no race to test.
		listTicketBranches: async () => {
			calls += 1;
			if (calls === 1) { await gate; return ['ticket/59234']; }
			return [];
		},
		startTicketBranch: async () => ({ ref: 'ticket/59234', baseOid: 'winner', ticketId: 59234 }),
		// Up to date, so it writes back the base it was handed: what stays in
		// the store is what the migration recorded, which is the question here.
		rebaseOntoTrunk: async (_dir, _ref, options) => ({ to: options.baseOid, from: options.baseOid, rebased: false })
	});

	// The loser starts first, so its read of the record sees no `branches`.
	const loser = main.invoke('branches:rebase', '/sites/wp');
	const winner = await main.invoke('branches:rebase', '/sites/wp');
	release();
	await loser;

	assert.equal(winner.ok, true);
	const entry = settings.values.siteMeta['/sites/wp'].branches['ticket/59234'];
	// The loser saw the branch already on disk and would have recorded `null`
	// for its base, which is the right answer for a branch this app did not
	// create (#308) and the wrong one for a branch it created seconds earlier.
	assert.equal(entry.baseOid, 'winner', 'the branch point of the checkout that actually happened');
});

test('a migration that lost the race still reports the record the winner wrote (issue #172)', async () => {
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { tracTicket: 59234 } }
	});
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	let calls = 0;
	const rebaseOntoTrunk = spy(async (_dir, _ref, options) => ({ to: options.baseOid, from: options.baseOid, rebased: false }));
	const main = migratingMain(settings, {
		listTicketBranches: async () => [],
		// The loser reached the real `startTicketBranch` first but the winner
		// created the ref while it was working, so it comes back refused —
		// which is what the real one does (`code: 'branch-exists'`), not a
		// fall-through to the guard that compares records.
		startTicketBranch: async () => {
			calls += 1;
			if (calls === 1) {
				await gate;
				const error = new Error('Already working on ticket #59234 in this site');
				error.code = 'branch-exists';
				throw error;
			}
			return { ref: 'ticket/59234', baseOid: 'winner', ticketId: 59234 };
		},
		rebaseOntoTrunk
	});

	const loser = main.invoke('branches:rebase', '/sites/wp');
	const winner = await main.invoke('branches:rebase', '/sites/wp');
	release();
	const result = await loser;

	assert.equal(winner.ok, true);
	// The bug this pins: the catch handed back the read from the top of the
	// migration, which has no `branches` key by definition, so the site looked
	// unmigrated and its ticket looked baseless — "This ticket has no recorded
	// starting point" for a branch whose base is on record.
	assert.notEqual(result.code, 'no-base', 'the winner recorded a base, and the loser has to see it');
	assert.equal(result.ok, true);
	assert.equal(rebaseOntoTrunk.calls.length, 2);
	assert.equal(rebaseOntoTrunk.calls[1][2].baseOid, 'winner');
});

// #419: the flag that says the tree is newer than the built assets was written
// wherever HEAD happened to be, and the park has already moved HEAD to trunk by
// then — so it landed at site level, while the build that follows cleared it on
// the ticket branch. Nothing ever cleared the site-level copy, and it surfaced
// as a red "Update incomplete" banner the moment the contributor came back to
// trunk, minutes after the build that succeeded.
//
// The stub that matters here is `currentBranchName`: it follows the checkouts
// instead of answering a constant, which is the only way this test can see the
// park at all.
test('git:update-trunk leaves no incomplete flag on trunk after the build finishes (issue #419)', async () => {
	let head = 'ticket/60002';
	const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => head);
	const updateToLatestTrunk = spy(async () => ({
		upToDate: false, oldOid: 'old', newOid: 'new', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z'
	}));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 60002,
				currentBranch: 'ticket/60002',
				branches: { 'ticket/60002': { tracTicket: 60002, baseOid: 'abc' } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk, readTrunkInfo: async () => ({ trunkOid: 'new', trunkDate: 'd' }) },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	const done = await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);
	assert.equal(done.ok, true);
	assert.equal(head, 'ticket/60002', 'the update ends back on the ticket');

	// What the renderer does when the build that follows the update succeeds.
	await main.invoke('sites:mark-update-complete', '/sites/wp');
	// And then the contributor goes back to trunk — Unlink finishes there too.
	await main.invoke('branches:switch', '/sites/wp', 'trunk');

	const status = await main.invoke('site:status', '/sites/wp');
	assert.equal(status.updateIncomplete, false, 'the build ran and succeeded; nothing is incomplete');
});

// The plain case: an update started from trunk records its flag at site
// level, where `site:status` reads it.
test('git:update-trunk still records the incomplete flag at site level with no ticket linked (issue #419)', async () => {
	const currentBranchName = spy(async () => 'trunk');
	const switchToBranch = spy(async () => ({ switched: true }));
	const updateToLatestTrunk = spy(async () => ({
		upToDate: false, oldOid: 'old', newOid: 'new', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z'
	}));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: {}, currentBranch: 'trunk' } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk, readTrunkInfo: async () => ({ trunkOid: 'new', trunkDate: 'd' }) },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	assert.deepEqual(switchToBranch.calls, [], 'nothing to park');
	assert.equal(settings.values.siteMeta['/sites/wp'].updateIncomplete, true);
	assert.equal((await main.invoke('site:status', '/sites/wp')).updateIncomplete, true);
});

// An update that finds nothing to fetch rebuilds nothing, so it writes no flag
// — and must not erase one. The flag can be a real one: the failure path
// records it and leaves the contributor on trunk, and this is the run they make
// next.
test('git:update-trunk that is already up to date does not erase a real incomplete flag (issue #419)', async () => {
	let head = 'ticket/60002';
	const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => head);
	const updateToLatestTrunk = spy(async () => ({
		upToDate: true, oldOid: 'same', newOid: 'same', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z'
	}));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 60002,
				currentBranch: 'ticket/60002',
				updateIncomplete: true,
				branches: { 'ticket/60002': { tracTicket: 60002, baseOid: 'abc' } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk, readTrunkInfo: async () => ({ trunkOid: 'same', trunkDate: 'd' }) },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	assert.equal(settings.values.siteMeta['/sites/wp'].updateIncomplete, true, 'nothing was rebuilt, so nothing is resolved');
});

// The failure path's flag goes to the site too (#475). A park whose checkout
// dies leaves HEAD on the ticket, so the old write followed HEAD onto the
// branch, and trunk said nothing about a tree that was half rewritten.
test('git:update-trunk records the incomplete flag at site level when the park fails part-way (issue #475)', async () => {
	let head = 'ticket/60002';
	const switchToBranch = spy(async () => {
		const e = new Error('EPERM');
		e.stage = 'checkout';
		throw e;
	});
	const currentBranchName = spy(async () => head);
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 60002,
				currentBranch: 'ticket/60002',
				branches: { 'ticket/60002': { tracTicket: 60002, baseOid: 'abc' } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk: async () => { throw new Error('the update must not run after a failed park'); }, readTrunkInfo: async () => ({ trunkOid: 'old', trunkDate: 'd' }) },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	const done = await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);
	assert.equal(done.stage, 'checkout');

	const meta = settings.values.siteMeta['/sites/wp'];
	assert.equal(meta.updateIncomplete, true);
	assert.equal(meta.branches['ticket/60002'].updateIncomplete, undefined, 'and is not kept per branch');
	assert.equal((await main.invoke('site:status', '/sites/wp')).updateIncomplete, true, 'on the ticket');
	head = 'trunk';
	assert.equal((await main.invoke('site:status', '/sites/wp')).updateIncomplete, true, 'and on trunk, which shares the build');
});

// The flag and the applied-patch record move in opposite directions, and this
// is the one that must not follow the flag onto the branch. The park commits
// the worktree — applied hunks included — onto the ticket's WIP commit, and the
// return checkout puts them back, so the patch is still in the work when the
// update ends. Deleting its record would take away the Revert for hunks that
// are on disk, and with it the refusal that stops them being submitted as the
// contributor's own (#328). `branches:rebase` keeps the record for the same
// reason. Only trunk's tree was reset, so only trunk's record goes.
test('git:update-trunk keeps a ticket\'s applied-patch record, which the park carried through (issue #419)', async () => {
	let head = 'ticket/60002';
	const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => head);
	const updateToLatestTrunk = spy(async () => ({
		upToDate: false, oldOid: 'old', newOid: 'new', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z'
	}));
	const appliedPatch = { label: 'PR #8913', text: 'STORED', files: ['f'] };
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 60002,
				currentBranch: 'ticket/60002',
				appliedPatch,
				branches: { 'ticket/60002': { tracTicket: 60002, baseOid: 'abc', appliedPatch } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk, readTrunkInfo: async () => ({ trunkOid: 'new', trunkDate: 'd' }) },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	const meta = settings.values.siteMeta['/sites/wp'];
	assert.equal(meta.branches['ticket/60002'].appliedPatch.text, 'STORED', 'the patch is back on disk, so the Revert stays offered');
	assert.equal(meta.appliedPatch, null, 'trunk\'s own record goes with the tree the update reset');
	// And the status the card reads, on the ticket, still reports it.
	assert.equal((await main.invoke('site:status', '/sites/wp')).appliedPatch.label, 'PR #8913');
});

// The same branch-with-no-entry case as above, for the other field. When the
// branch has no entry, site level *is* its work meta — `readWorkMeta` reads it
// there — so clearing the patch record there deletes the record of a patch the
// park has just carried into the WIP commit and the return checkout is about to
// put back on disk. The hunks would be applied with nothing saying so: no
// Revert, and no refusal to stop them being submitted as the contributor's own
// (#328). Only trunk's own record is trunk's to clear.
test('git:update-trunk keeps the applied-patch record of a branch with no meta of its own (issue #419)', async () => {
	let head = 'ticket/60002';
	const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => head);
	const updateToLatestTrunk = spy(async () => ({
		upToDate: false, oldOid: 'old', newOid: 'new', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z'
	}));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 60002,
				currentBranch: 'ticket/60002',
				appliedPatch: { label: 'PR #8913', text: 'STORED', files: ['f'] },
				branches: {}
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk, readTrunkInfo: async () => ({ trunkOid: 'new', trunkDate: 'd' }) },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	const status = await main.invoke('site:status', '/sites/wp');
	assert.equal(status.appliedPatch.label, 'PR #8913', 'the patch is back on disk, so the Revert stays offered');
	assert.equal(status.appliedPatch.revertable, true, 'and the text that reverses it was not dropped');
});

// #172: every write to a site's metadata is a read of the whole record, one
// change, and a write of the whole record back. Two writes that overlap lose
// one of the two changes, and since #108 one of the values stored this way is
// a branch's recorded trunk base — written once when the branch starts, and
// the base every patch for that ticket is measured against. Lose it and the
// patch is generated against the wrong trunk: not empty, not refused, wrong.
//
// The overlap the issue names is a ticket started while a trunk update is
// finishing. The update's last writes record the incomplete flag and move
// the site back to the branch it returns to; the link records the new branch's
// base. Whichever of the
// update's store accesses the link lands in, the base must be there afterwards.
//
// So the link is staged inside each store access the finishing update makes,
// one run per access: the update is held at that access until the link has
// run to completion, and then carries on. A test that picked one access by
// number would test the count, and the count is an implementation detail.
// Access one is counted from the moment the update's git work is done, which
// is where "finishing" starts. `AsyncLocalStorage` tells the two flows apart
// at the store, since both reach it through the same stubbed `getStore`.
test('a ticket started while a trunk update is finishing keeps its recorded base (issue #172)', async (t) => {
	const flows = new AsyncLocalStorage();

	// Runs the update and lands the link inside the update's `holdAt`-th store
	// access; `Infinity` runs the update alone and reports how many there are.
	async function run(holdAt) {
		let head = 'ticket/59234';
		const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true, parked: true }; });
		const currentBranchName = spy(async () => head);
		const startTicketBranch = spy(async () => ({ ref: 'ticket/60002', baseOid: 'fresh', ticketId: 60002 }));
		let finishing = false;
		const updateToLatestTrunk = spy(async () => {
			finishing = true;
			return { upToDate: false, oldOid: 'old', newOid: 'new', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z' };
		});
		const settings = fakeSettingsStore({
			sites: ['/sites/wp'],
			siteMeta: {
				'/sites/wp': {
					tracTicket: 59234,
					currentBranch: 'ticket/59234',
					branches: { 'ticket/59234': { tracTicket: 59234, baseOid: 'abc' } }
				}
			}
		});
		const { getStore: storeOf } = settings.stubs['./settings-store'];
		let accesses = 0;
		let link = null;
		const getStore = async () => {
			if (flows.getStore() === 'update' && finishing) {
				accesses += 1;
				if (accesses === holdAt) {
					link = flows.run('link', () => main.invoke('sites:set-ticket', '/sites/wp', '60002')).catch((e) => e);
					// Bounded, because the obvious second fix for #172 is a
					// mutex around the read-modify-write, and a mutex held
					// across this access would have the update waiting for the
					// link while the link waits for the lock. `node --test`
					// sets no timeout, so an unbounded await there is a CI hang
					// with no message rather than a test anyone can read.
					await Promise.race([
						link,
						new Promise((_r, reject) => setTimeout(
							() => reject(new Error(`the link never finished inside store access ${holdAt} — a fix that serialises with a lock held across the store would deadlock here`)),
							4000
						).unref())
					]);
				}
			}
			return storeOf();
		};
		const main = loadMain({
			stubs: {
				...silentLogging(),
				'./settings-store': { getStore },
				'./trunk-update': { updateToLatestTrunk },
				'./ticket-branches': { switchToBranch, currentBranchName, startTicketBranch, listTicketBranches: async () => [], countChangesAgainst: async () => 0 }
			}
		});

		const event = createIpcEvent();
		const { updateId } = await flows.run('update', () => main.invokeWith('git:update-trunk', event, '/sites/wp'));
		const done = await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);
		assert.equal(done.ok, true);
		return { accesses, link: await link, meta: settings.values.siteMeta['/sites/wp'] };
	}

	const { accesses } = await run(Infinity);
	assert.ok(accesses >= 1, 'the finishing update reaches the store at all, or there is no window to stage');

	for (let holdAt = 1; holdAt <= accesses; holdAt += 1) {
		await t.test(`the link lands in store access ${holdAt} of ${accesses}`, async () => {
			const { link, meta } = await run(holdAt);
			assert.equal(link && link.ok, true, 'the link itself succeeded');
			assert.equal(meta.updateIncomplete, true,
				'the update still wrote its own record after the hold, so this run staged a real overlap');
			assert.equal(meta.branches['ticket/60002'] && meta.branches['ticket/60002'].baseOid, 'fresh',
				'the new branch\'s base is what every patch for it is measured against');
			assert.equal(meta.branches['ticket/59234'].baseOid, 'abc', 'and the other branch kept its own');
		});
	}
});

test('git:update-trunk says where the work went when the update fails (issue #108)', async () => {
	// On a ticket to begin with; on trunk once the handler has parked it. That
	// ordering is the whole point — the failure happens after the move.
	let onTrunk = false;
	const switchToBranch = spy(async () => { onTrunk = true; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => (onTrunk ? 'trunk' : 'ticket/59234'));
	const updateToLatestTrunk = spy(async () => { throw new Error('network is down'); });
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 59234,
				currentBranch: 'ticket/59234',
				branches: { 'ticket/59234': { tracTicket: 59234, baseOid: 'abc' } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await new Promise((resolve) => setImmediate(resolve));

	// Left on trunk: the registry must stop naming a ticket the worktree is not
	// on, or the panel says #59234 while every patch it produces is empty.
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, null);
	assert.ok(
		event.sent.some((m) => m.channel === 'git:update-trunk:log' && /is safe/.test(m.payload.data)),
		'the contributor is told their work is parked on the branch, not lost'
	);
});

// The lines the update's failure prints in the terminal are main's, and said
// in the locale it applied: one sentence for the stage it failed in, which is
// a code, and one for where the parked work is, with the error, the ticket and
// the branch put into them.
test('git:update-trunk says its failure, and where the work went, in the locale main applied (#627)', async (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => removeFilter('i18n.gettext', 'test/pseudo-locale'));
	let onTrunk = false;
	const switchToBranch = spy(async () => { onTrunk = true; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => (onTrunk ? 'trunk' : 'ticket/59234'));
	const updateToLatestTrunk = spy(async () => { throw Object.assign(new Error('network is down'), { stage: 'fetch' }); });
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 59234,
				currentBranch: 'ticket/59234',
				branches: { 'ticket/59234': { tracTicket: 59234, baseOid: 'abc' } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await new Promise((resolve) => setImmediate(resolve));

	const logs = event.sent.filter((m) => m.channel === 'git:update-trunk:log').map((m) => m.payload.data).join('');
	assert.ok(logs.includes(pseudoLocalize('Parking your work on %s before updating…').replace('%s', 'ticket/59234')), logs);
	assert.ok(logs.includes(pseudoLocalize('Update failed during fetch: %s').replace('%s', 'network is down')), logs);
	assert.ok(logs.includes(pseudoLocalize('Your work on #%1$s is safe — it is committed on %2$s. Link that ticket again to return to it.').replace('%1$s', '59234').replace('%2$s', 'ticket/59234')), logs);
});

// --- Ticket branches (#108) ----------------------------------------------
// The handlers own the registry half; every git operation belongs to
// src/ticket-branches.js, so these assert the delegation and the store writes
// that have to accompany it.

test('branches:list reports the branches on disk with their stored context', async () => {
	const listTicketBranches = spy(async () => ['ticket/59234', 'ticket/61002']);
	const currentBranchName = spy(async () => 'ticket/59234');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				branches: { 'ticket/59234': { baseOid: 'abc', lastUsedAt: 'yesterday' } },
				currentBranch: 'ticket/59234'
			}
		}
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { listTicketBranches, currentBranchName } }
	});

	const result = await main.invoke('branches:list', '/sites/wp');

	assert.equal(result.ok, true);
	assert.equal(result.current, 'ticket/59234');
	assert.deepEqual(result.branches.map((b) => b.ticketId), [59234, 61002]);
	assert.equal(result.branches[0].baseOid, 'abc');
	assert.equal(result.branches[1].baseOid, null, 'a branch the registry has never seen still lists');
});

// #510: the renderer has to know before a switch starts whether it restores a
// parked pull request, because that is the one switch that pauses the build
// watch. The same record `ticketCheckoutRef` reads for the checkout is read
// here, so the plan made before the switch matches what the switch does.
test('branches:list reports the pull request a switch to each work item would restore (#510)', async () => {
	const listTicketBranches = spy(async () => ['ticket/59234', 'ticket/61002', 'ticket/61003', 'ticket/61004', 'pr/7']);
	const currentBranchName = spy(async () => 'trunk');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				branches: {
					'ticket/59234': { activePr: 'pr/7' },
					// A PR parked on a branch that is no longer on disk, and one
					// with no recorded head: neither is somewhere to go back to.
					'ticket/61002': { activePr: 'pr/9' },
					'ticket/61003': { activePr: 'pr/11' },
					// The ordinary row every plain switch relies on: nothing
					// parked, so nothing to restore and nothing to pause for.
					'ticket/61004': { lastUsedAt: 'yesterday' },
					'pr/7': { headOid: 'a'.repeat(40) },
					'pr/9': { headOid: 'b'.repeat(40) },
					'pr/11': {}
				},
				currentBranch: 'trunk'
			}
		}
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { listTicketBranches, currentBranchName } }
	});

	const result = await main.invoke('branches:list', '/sites/wp');

	const savedPr = Object.fromEntries(result.branches.map((b) => [b.ref, b.savedPr]));
	assert.deepEqual(savedPr, { 'ticket/59234': 7, 'ticket/61002': null, 'ticket/61003': null, 'ticket/61004': null });
});

// The same wait, for the trunk update's own :done channel — and on the clock
// for the same reason, since a park reads the worktree before anything else.
async function updateDone(event, updateId) {
	return waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);
}

// --- switch progress -> src/switch-progress.cjs (#173) ---------------------

// The channel name, in one place. It is a send-only channel, so the
// classification guard below cannot see it and a rename would silently
// unsubscribe the panel instead of failing anything.
const SWITCH_PROGRESS_CHANNEL = 'switch:progress';

// A switch is a worktree scan and a full checkout — seconds during which the
// window said nothing and looked hung. The handler still returns its result the
// way it always did; the progress rides alongside, so nothing about the call
// shape changed.
test('sites:set-ticket streams switch progress for the site it is switching (issue #173)', async () => {
	const switchToBranch = spy(async (dir, ref, options) => {
		options.onProgress({ stage: 'scan', from: 'ticket/59234', to: ref });
		options.onProgress({ stage: 'done', from: 'ticket/59234', to: ref });
		return { switched: true, parked: true };
	});
	const currentBranchName = spy(async () => 'ticket/59234');
	const listTicketBranches = spy(async () => ['ticket/61002']);
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/59234': { baseOid: 'abc' } }, currentBranch: 'ticket/59234' } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, currentBranchName, listTicketBranches } }
	});

	const event = createIpcEvent();
	const result = await main.invokeWith('sites:set-ticket', event, '/sites/wp', '61002');

	assert.equal(result.ok, true, 'progress is additive — the answer is unchanged');
	const progress = event.sent.filter((m) => m.channel === SWITCH_PROGRESS_CHANNEL);
	assert.deepEqual(progress.map((m) => m.payload.stage), ['scan', 'done']);
	assert.equal(
		progress.every((m) => m.payload.sitePath === '/sites/wp'),
		true,
		'the renderer keeps one subscription for every site, so each frame has to say which one it is'
	);
});

// A multi-second checkout easily outlives the window that asked for it. The
// switch itself completed; reporting that it failed because nobody was left to
// tell would be a lie with a mid-switch marker attached.
test('a window closed mid-switch does not turn a finished switch into a failure (issue #173)', async () => {
	const switchToBranch = spy(async (dir, ref, options) => {
		options.onProgress({ stage: 'scan', to: ref });
		return { switched: true, parked: false };
	});
	const currentBranchName = spy(async () => 'ticket/59234');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/59234': { baseOid: 'abc' } }, currentBranch: 'ticket/59234' } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, currentBranchName } }
	});

	const event = createIpcEvent();
	event.sender.send = () => { throw new Error('Object has been destroyed'); };

	const result = await main.invokeWith('sites:set-ticket', event, '/sites/wp', '');

	assert.equal(result.ok, true);
	assert.equal(result.ticket, null);
});

// A switch that dies mid-checkout is exactly when the last frame it reached is
// worth having — and it is the case where nothing calls flush unless the flush
// is in a finally.
test('a switch that fails still delivers the last frame it reached (issue #173)', async () => {
	const switchToBranch = spy(async (dir, ref, options) => {
		options.onProgress({ stage: 'apply', loaded: 1, total: 900, to: ref });
		// Suppressed by the throttle: same stage, well inside the interval.
		options.onProgress({ stage: 'apply', loaded: 400, total: 900, to: ref });
		const e = new Error('EPERM');
		e.stage = 'checkout';
		throw e;
	});
	const currentBranchName = spy(async () => 'ticket/59234');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/59234': { baseOid: 'abc' } }, currentBranch: 'ticket/59234' } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, currentBranchName } }
	});

	const event = createIpcEvent();
	const result = await main.invokeWith('branches:switch', event, '/sites/wp', 'ticket/61002');

	assert.equal(result.ok, false, 'the failure is still a failure');
	const progress = event.sent.filter((m) => m.channel === SWITCH_PROGRESS_CHANNEL);
	assert.deepEqual(
		progress.map((m) => m.payload.loaded),
		[1, 400],
		'the frame held back by the throttle has to arrive, or the line freezes part-way'
	);
});

// No renderer calls this door yet. It streams anyway: the day the switcher is
// wired to it, silence would arrive with nothing failing — the guard below
// cannot see a send-only channel.
test('branches:switch streams the same progress as sites:set-ticket (issue #173)', async () => {
	const switchToBranch = spy(async (dir, ref, options) => {
		options.onProgress({ stage: 'apply', loaded: 1, total: 2, to: ref });
		return { switched: true, parked: false };
	});
	const currentBranchName = spy(async () => 'ticket/59234');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/59234': { baseOid: 'abc' } }, currentBranch: 'ticket/59234' } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, currentBranchName } }
	});

	const event = createIpcEvent();
	await main.invokeWith('branches:switch', event, '/sites/wp', 'ticket/61002');

	const progress = event.sent.filter((m) => m.channel === SWITCH_PROGRESS_CHANNEL);
	assert.deepEqual(progress.map((m) => m.payload.stage), ['apply']);
	assert.equal(progress[0].payload.sitePath, '/sites/wp');
});

// The trunk update parks and returns, and it already owns a log stream the
// renderer is watching. Sending its switch stages to the panel's channel as
// well would give one operation two progress surfaces, which is how the two end
// up disagreeing.
test('the trunk update reports its switches in its own log, not on the switch channel (issue #173)', async () => {
	const switchToBranch = spy(async (dir, ref, options) => {
		if (options && options.onProgress) options.onProgress({ stage: 'scan', from: 'ticket/59234', to: ref });
		return { switched: true, parked: true };
	});
	const currentBranchName = spy(async () => 'ticket/59234');
	const updateToLatestTrunk = spy(async () => { throw new Error('stop after the park'); });
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/59234': { baseOid: 'abc' } }, currentBranch: 'ticket/59234' } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { switchToBranch, currentBranchName },
			'./trunk-update': { updateToLatestTrunk, readTrunkInfo: async () => ({}) }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await updateDone(event, updateId);

	const logs = event.sent.filter((m) => m.channel === 'git:update-trunk:log').map((m) => m.payload.data).join('');
	assert.match(logs, /Saving your work on #59234/, 'the stage reaches the terminal it belongs to');
	assert.deepEqual(
		event.sent.filter((m) => m.channel === SWITCH_PROGRESS_CHANNEL),
		[],
		'and not the panel channel, which would be a second surface for one operation'
	);
});

test('branches:switch delegates to ticket-branches and records the new active branch', async () => {
	const switchToBranch = spy(async () => ({ switched: true, from: 'ticket/59234', to: 'ticket/61002', parked: true }));
	const currentBranchName = spy(async () => 'ticket/59234');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/59234': { baseOid: 'abc' } }, currentBranch: 'ticket/59234' } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, currentBranchName } }
	});

	const result = await main.invoke('branches:switch', '/sites/wp', 'ticket/61002');

	assert.equal(switchToBranch.calls[0][1], 'ticket/61002');
	assert.equal(switchToBranch.calls[0][2].baseOid, 'abc', 'the branch being left is parked onto its own branch point');
	// The checkout runs as a child of its own, and quitting mid-switch has to
	// end it: the handler hands the module a way to register it for the sweep.
	assert.equal(typeof switchToBranch.calls[0][2].onChild, 'function');
	assert.equal(result.parked, true);
	// The ticket the rest of the app reads has to follow the branch, or the PR
	// list and the attachment panel would still be showing the old ticket's.
	assert.equal(settings.values.siteMeta['/sites/wp'].currentBranch, 'ticket/61002');
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, 61002);
});

// The switch never fails for its cleanup, so the log is the only trace of what
// it deleted, what it excluded, and why either could not be done (#523).
test('a switch logs what its cleanup removed and excluded, and why a step failed (issue #523)', async () => {
	const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
	const switchToBranch = spy(async () => ({
		switched: true, from: 'ticket/59234', to: 'ticket/61002', parked: true,
		removed: ['routes/dashboard'],
		excluded: ['packages/react-native-editor/i18n-cache/'],
		cleanupErrors: [{ step: 'exclude', error: denied }, { step: 'remove', path: 'routes/guidelines', error: denied }]
	}));
	const currentBranchName = spy(async () => 'ticket/59234');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/59234': { baseOid: 'abc' } }, currentBranch: 'ticket/59234' } }
	});
	const logEvent = spy();
	const logError = spy();
	const main = loadMain({
		stubs: {
			...settings.stubs,
			'./logging': { ...silentLogging()['./logging'], logEvent, logError },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const result = await main.invoke('branches:switch', '/sites/wp', 'ticket/61002');

	assert.equal(result.ok, true, 'the cleanup never fails the switch');
	const events = logEvent.calls.filter(([scope]) => scope === 'branches').map(([, message]) => message);
	assert.ok(events.some((m) => m.includes('routes/dashboard')), 'a deleted directory leaves a trace');
	assert.ok(events.some((m) => m.includes('packages/react-native-editor/i18n-cache/')));
	const errors = logError.calls.filter(([scope]) => scope === 'branches').map(([, message]) => message);
	assert.equal(errors.length, 2);
	assert.match(errors[0], /exclude.*EACCES/);
	assert.match(errors[1], /remove routes\/guidelines.*EACCES/);
});

test('branches:delete goes through ticket-branches and forgets the branch context', async () => {
	const deleteTicketBranch = spy(async () => ({ deleted: true, ref: 'ticket/61002' }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				branches: { 'ticket/59234': { baseOid: 'abc' }, 'ticket/61002': { baseOid: 'def' } },
				currentBranch: 'ticket/61002'
			}
		}
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { deleteTicketBranch } }
	});

	const result = await main.invoke('branches:delete', '/sites/wp', 'ticket/61002');

	assert.deepEqual(deleteTicketBranch.calls.map(([dir, ref]) => [dir, ref]), [['/sites/wp', 'ticket/61002']]);
	// The delete may check trunk out, a child the quit sweep has to reach.
	assert.equal(typeof deleteTicketBranch.calls[0][2].onChild, 'function');
	assert.equal(result.ok, true);
	const meta = settings.values.siteMeta['/sites/wp'];
	assert.equal(meta.branches['ticket/61002'], undefined, 'a deleted branch must not linger in the switcher');
	assert.ok(meta.branches['ticket/59234'], 'the other ticket is untouched');
	assert.equal(meta.currentBranch, 'trunk');
});

test('branches:delete leaves the active ticket alone when deleting another one (issue #108)', async () => {
	const deleteTicketBranch = spy(async () => ({ deleted: true, ref: 'ticket/61002' }));
	const currentBranchName = spy(async () => 'ticket/59234');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 59234,
				currentBranch: 'ticket/59234',
				branches: { 'ticket/59234': { baseOid: 'abc' }, 'ticket/61002': { baseOid: 'def' } }
			}
		}
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { deleteTicketBranch, currentBranchName } }
	});

	// deleteTicketBranch only checks out trunk when the target IS current, so
	// resetting these unconditionally would unlink the ticket being worked on.
	await main.invoke('branches:delete', '/sites/wp', 'ticket/61002');

	const meta = settings.values.siteMeta['/sites/wp'];
	assert.equal(meta.currentBranch, 'ticket/59234', 'still on the ticket that was being worked on');
	assert.equal(meta.tracTicket, 59234);
	assert.equal(meta.branches['ticket/61002'], undefined);
});

// The note re-walks the checkout on this answer (#239), so it has to say
// whether the checkout moved — which `current` alone cannot: a delete made
// from trunk reports trunk whether or not anything was checked out.
test('branches:delete says whether the checkout moved, not just where it is (#239)', async () => {
	const deleteBranchWith = (currentRef) => {
		const settings = fakeSettingsStore({
			sites: ['/sites/wp'],
			siteMeta: {
				'/sites/wp': {
					currentBranch: currentRef,
					branches: { 'ticket/61002': { baseOid: 'def' } }
				}
			}
		});
		return loadMain({
			stubs: {
				...silentLogging(),
				...settings.stubs,
				'./ticket-branches': {
					deleteTicketBranch: async () => ({ deleted: true, ref: 'ticket/61002' }),
					currentBranchName: async () => currentRef
				}
			}
		});
	};

	// Deleting the ticket that is checked out: the tree is trunk's now, and the
	// note is measuring against a branch that no longer exists.
	const active = await deleteBranchWith('ticket/61002').invoke('branches:delete', '/sites/wp', 'ticket/61002');
	assert.equal(active.movedToTrunk, true);

	// Deleting a stale ticket from trunk. `current` is trunk on both, which is
	// exactly why it cannot be the renderer's signal — nothing was checked out
	// here, and the note is still describing the same tree.
	const fromTrunk = await deleteBranchWith('trunk').invoke('branches:delete', '/sites/wp', 'ticket/61002');
	assert.equal(fromTrunk.current, 'trunk');
	assert.equal(fromTrunk.movedToTrunk, false);

	// And from another ticket, where neither says trunk.
	const fromOther = await deleteBranchWith('ticket/59234').invoke('branches:delete', '/sites/wp', 'ticket/61002');
	assert.equal(fromOther.movedToTrunk, false);
});

test('the applied patch belongs to the ticket, not the site (issue #108)', async () => {
	const currentBranchName = spy(async () => 'ticket/61002');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				currentBranch: 'ticket/61002',
				tracTicket: 61002,
				// The site-level value: what a pre-#108 install left behind, and
				// what the migration copies onto the ticket it belonged to. It
				// must never be what the panel reads once a ticket is active.
				appliedPatch: { label: 'A.diff', text: 'x', files: ['f'] },
				branches: {
					'ticket/59234': { baseOid: 'abc', appliedPatch: { label: 'A.diff', text: 'x', files: ['f'] } },
					'ticket/61002': { baseOid: 'def', appliedPatch: null }
				}
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'o', trunkDate: 'd' }) },
			'./ticket-branches': { currentBranchName }
		}
	});

	const status = await main.invoke('site:status', '/sites/wp');

	// Reading it from the site would show ticket A's patch while on ticket B —
	// and offer a Revert that reverses A's hunks against B's tree.
	assert.equal(status.appliedPatch, null, 'the other ticket\'s applied patch must not leak here');
	assert.equal(status.ticketBehindTrunk, true, 'the active ticket started before the current trunk');
});

test('site:status does not guess that a ticket is behind without a recorded base (#305)', async () => {
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { tracTicket: 61002, currentBranch: 'ticket/61002', branches: { 'ticket/61002': { baseOid: null } } } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'new', trunkDate: 'd' }) },
			'./ticket-branches': { currentBranchName: async () => 'ticket/61002' }
		}
	});

	const status = await main.invoke('site:status', '/sites/wp');

	assert.equal(status.ticketBehindTrunk, false);
});

test('site:status reports a ticket born from current trunk as current (#305)', async () => {
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { tracTicket: 61002, currentBranch: 'ticket/61002', branches: { 'ticket/61002': { baseOid: 'same' } } } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'same', trunkDate: 'd' }) },
			'./ticket-branches': { currentBranchName: async () => 'ticket/61002' }
		}
	});

	const status = await main.invoke('site:status', '/sites/wp');

	assert.equal(status.ticketBehindTrunk, false);
});

test('a checkout that died mid-switch blocks further switching (issue #108)', async () => {
	const switchToBranch = spy(async () => ({ switched: true }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: {}, switchInProgress: { from: 'ticket/59234', to: 'ticket/61002' } } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch } }
	});

	const result = await main.invoke('branches:switch', '/sites/wp', 'ticket/1');

	// Parking over a half-swapped worktree would commit the mixture on top of
	// the good WIP commit — and parking rewrites, so the real work would go.
	assert.equal(result.ok, false);
	assert.equal(result.code, 'switch-incomplete');
	assert.deepEqual(switchToBranch.calls, [], 'nothing is parked until the site is reconciled');
});

// The sentence the marker shows asks for a retry, so the retry has to be
// the one switch the marker lets through. It goes through resumeSwitch, the
// forced checkout with no park: the branch being left parked before the
// first attempt moved a file, and parking again would write the mixed tree
// over that commit. Success clears the marker like any finished switch.
test('the failed switch can be retried to its own destination, without parking (issue #385)', async () => {
	const switchToBranch = spy(async () => ({ switched: true }));
	const resumeSwitch = spy(async () => ({ switched: true, from: 'trunk', to: 'ticket/61002', parked: false }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/61002': { tracTicket: 61002, baseOid: 'abc' } }, switchInProgress: { from: 'trunk', to: 'ticket/61002' } } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, resumeSwitch, currentBranchName: async () => 'trunk' } }
	});

	const result = await main.invoke('branches:switch', '/sites/wp', 'ticket/61002');

	assert.equal(result.ok, true);
	assert.deepEqual(switchToBranch.calls, [], 'nothing is parked');
	assert.equal(resumeSwitch.calls.length, 1);
	assert.equal(resumeSwitch.calls[0][1], 'ticket/61002');
	assert.equal(settings.values.siteMeta['/sites/wp'].switchInProgress, null, 'the marker is cleared');
	assert.equal(settings.values.siteMeta['/sites/wp'].currentBranch, 'ticket/61002');
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, 61002);
});

test('linking the ticket the failed switch was heading for is the same retry (issue #385)', async () => {
	const switchToBranch = spy(async () => ({ switched: true }));
	const startTicketBranch = spy(async () => ({ ref: 'ticket/61002', baseOid: 'abc' }));
	const resumeSwitch = spy(async () => ({ switched: true, from: 'trunk', to: 'ticket/61002', parked: false }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/61002': { tracTicket: 61002, baseOid: 'abc' } }, switchInProgress: { from: 'trunk', to: 'ticket/61002' } } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, startTicketBranch, resumeSwitch, currentBranchName: async () => 'trunk', listTicketBranches: async () => ['ticket/61002'] } }
	});

	const other = await main.invoke('sites:set-ticket', '/sites/wp', '59234');
	assert.equal(other.code, 'switch-incomplete', 'any other destination is still refused');

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '61002');
	assert.equal(result.ok, true);
	assert.deepEqual(switchToBranch.calls, []);
	assert.deepEqual(startTicketBranch.calls, []);
	assert.equal(resumeSwitch.calls.length, 1);
	assert.equal(settings.values.siteMeta['/sites/wp'].switchInProgress, null);
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, 61002);
});

// Unlink is the other exit, and under the marker it is a forced checkout of
// trunk with no park, for the same reason. It also works when HEAD is on trunk
// already, which is what a switch that failed leaving trunk leaves behind and
// where the old code cleared nothing.
test('unlinking under a mid-switch marker returns to trunk without parking, from trunk too (issue #385)', async () => {
	const switchToBranch = spy(async () => ({ switched: true }));
	const resumeSwitch = spy(async () => ({ switched: false, from: 'trunk', to: 'trunk', parked: false }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: {}, currentBranch: 'trunk', switchInProgress: { from: 'trunk', to: 'ticket/61002' } } }
	});
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, resumeSwitch, currentBranchName: async () => 'trunk' } }
	});

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '');

	assert.equal(result.ok, true);
	assert.deepEqual(switchToBranch.calls, []);
	assert.equal(resumeSwitch.calls.length, 1);
	assert.equal(resumeSwitch.calls[0][1], 'trunk');
	assert.equal(settings.values.siteMeta['/sites/wp'].switchInProgress, null);
	assert.equal(settings.values.siteMeta['/sites/wp'].currentBranch, 'trunk');
});

// --- legacy sites -> src/git-read.cjs isLegacySite (#385) ------------------
//
// A site the old engine made is read but never written. Every handler that
// would write the checkout refuses with the same shape midSwitchBlock uses,
// before it reaches the module that would do the writing.

function legacyStubs(settings, extra = {}) {
	return {
		...silentLogging(),
		...settings.stubs,
		'./git-read.cjs': { isLegacySite: async () => true },
		...extra
	};
}

test('the branch handlers refuse a legacy site before touching ticket-branches (#385)', async () => {
	const switchToBranch = spy(async () => ({ switched: true }));
	const deleteTicketBranch = spy(async () => ({ deleted: true }));
	const startTicketBranch = spy(async () => ({ started: true }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/61002': { baseOid: 'abc' } }, currentBranch: 'ticket/61002', tracTicket: 61002 } }
	});
	const main = loadMain({
		stubs: legacyStubs(settings, { './ticket-branches': { switchToBranch, deleteTicketBranch, startTicketBranch } })
	});

	for (const [channel, ...args] of [
		['branches:switch', '/sites/wp', 'trunk'],
		['branches:delete', '/sites/wp', 'ticket/61002'],
		['sites:set-ticket', '/sites/wp', '59234'],
		['sites:set-ticket', '/sites/wp', '']
	]) {
		const result = await main.invoke(channel, ...args);
		assert.equal(result.ok, false, channel);
		assert.equal(result.code, 'legacy-site', channel);
		assert.match(result.error, /earlier version of the app/, channel);
	}
	assert.deepEqual(switchToBranch.calls, []);
	assert.deepEqual(deleteTicketBranch.calls, []);
	assert.deepEqual(startTicketBranch.calls, []);
	// The unlink path must not have moved the metadata either.
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, 61002);
});

test('discarding refuses a legacy site before touching trunk-update (#385)', async () => {
	const discardChanges = spy(async () => {});
	const discardToBase = spy(async () => {});
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/61002': { baseOid: 'abc', appliedPatch: { label: 'p', text: 'X' } } }, currentBranch: 'ticket/61002', tracTicket: 61002 } }
	});
	const main = loadMain({
		stubs: legacyStubs(settings, { './trunk-update': { discardChanges, discardToBase } })
	});

	for (const channel of ['git:discard-changes', 'git:discard-to-base', 'git:revert-file']) {
		const result = await main.invoke(channel, '/sites/wp');
		assert.equal(result.code, 'legacy-site', channel);
	}
	assert.deepEqual(discardChanges.calls, []);
	assert.deepEqual(discardToBase.calls, []);
	// The applied-patch record stays: nothing was discarded.
	assert.equal(settings.values.siteMeta['/sites/wp'].branches['ticket/61002'].appliedPatch.text, 'X');
});

test('the trunk update refuses a site with no origin before parking anything (#359)', async () => {
	const updateToLatestTrunk = spy(async () => ({}));
	const switchToBranch = spy(async () => ({ switched: true }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { tracTicket: 59234, currentBranch: 'ticket/59234', branches: { 'ticket/59234': { tracTicket: 59234, baseOid: 'abc' } } } } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./git-read.cjs': { isLegacySite: async () => false, remoteUrl: async () => null },
			'./trunk-update': { updateToLatestTrunk },
			'./ticket-branches': { switchToBranch, currentBranchName: async () => 'ticket/59234' }
		}
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	const done = await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	assert.equal(done.ok, false);
	assert.equal(done.code, 'no-origin');
	assert.deepEqual(updateToLatestTrunk.calls, []);
	assert.deepEqual(switchToBranch.calls, [], 'the ticket was not parked for an update that cannot run');
	assert.ok(event.sent.some((m) => m.channel === 'git:update-trunk:log' && /no origin remote/.test(m.payload.data)));
});

test('the trunk update refuses a legacy site on its done channel (#385)', async () => {
	const updateToLatestTrunk = spy(async () => ({}));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { branches: {} } } });
	const main = loadMain({ stubs: legacyStubs(settings, { './trunk-update': { updateToLatestTrunk } }) });

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	const done = await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	assert.equal(done.ok, false);
	assert.equal(done.code, 'legacy-site');
	assert.deepEqual(updateToLatestTrunk.calls, []);
	// The sentence also reaches the terminal the flow streams to.
	assert.ok(event.sent.some((m) => m.channel === 'git:update-trunk:log' && /earlier version of the app/.test(m.payload.data)));
});

test('applying and reverting a patch refuse a legacy site before patch-apply (#385)', async () => {
	const applyPatchToDir = spy(async () => ({ ok: true, applied: [], skipped: [] }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { appliedPatch: { label: 'first', text: 'X' } } }
	});
	const main = loadMain({ stubs: legacyStubs(settings, { './patch-apply': { applyPatchToDir } }) });

	for (const options of [{ patchText: 'P' }, { reverse: true }]) {
		const event = createIpcEvent();
		const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', options);
		const done = await applyDone(event, applyId);
		assert.equal(done.code, 'legacy-site', JSON.stringify(options));
	}
	assert.deepEqual(applyPatchToDir.calls, []);
});

test('deleting a legacy site still goes through, and status says the site is legacy (#385)', async () => {
	const deleteRegisteredSite = spy(async () => true);
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} } });
	const main = loadMain({
		stubs: legacyStubs(settings, {
			'./site-registry': { deleteRegisteredSite },
			'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'x', trunkDate: 'd' }) },
			'./ticket-branches': { currentBranchName: async () => 'trunk' }
		})
	});

	const status = await main.invoke('site:status', '/sites/wp');
	assert.equal(status.legacy, true);

	await main.invoke('sites:delete', '/sites/wp');
	assert.equal(deleteRegisteredSite.calls.length, 1);
});

test('a detector that fails leaves the site usable rather than flagged (#385)', async () => {
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./git-read.cjs': { isLegacySite: async () => { throw new Error('git died'); } },
			'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'x', trunkDate: 'd' }) },
			'./ticket-branches': { currentBranchName: async () => 'trunk' }
		}
	});

	const status = await main.invoke('site:status', '/sites/wp');
	assert.equal(status.legacy, false);
	assert.equal(status.trunkOid, 'x', 'the rest of the status is still answered');
});

// --- branches:rebase — the notice's own button (#385) -----------------------

function rebaseFixture({ baseOid = 'old', extraMeta = {} } = {}) {
	return fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 61002,
				currentBranch: 'ticket/61002',
				branches: { 'ticket/61002': { tracTicket: 61002, baseOid, appliedPatch: { label: 'A.diff', text: 'x', files: ['f'] } } },
				...extraMeta
			}
		}
	});
}

test('branches:rebase moves the active ticket onto trunk, records the new base and drops the applied-patch record (#385)', async () => {
	const rebaseOntoTrunk = spy(async () => ({ rebased: true, from: 'old', to: 'new', parked: true, oid: 'wip2' }));
	const settings = rebaseFixture();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'new', trunkDate: 'd' }) },
			'./ticket-branches': { rebaseOntoTrunk, currentBranchName: async () => 'ticket/61002' }
		}
	});
	const event = createIpcEvent();

	const result = await main.invokeWith('branches:rebase', event, '/sites/wp');

	assert.deepEqual(result, { ok: true, ticket: 61002, from: 'old', to: 'new', rebased: true, parked: true });
	assert.equal(rebaseOntoTrunk.calls[0][1], 'ticket/61002');
	assert.equal(rebaseOntoTrunk.calls[0][2].baseOid, 'old');
	assert.equal(typeof rebaseOntoTrunk.calls[0][2].onChild, 'function', 'the checkout child is tracked for the quit sweep');
	const branch = settings.values.siteMeta['/sites/wp'].branches['ticket/61002'];
	assert.equal(branch.baseOid, 'new');
	// The patch is still in the work, so the record and the #328 guard stay;
	// only the revert text, written against the old trunk, is dropped.
	assert.deepEqual(branch.appliedPatch, { label: 'A.diff', text: null, files: ['f'] });
	assert.equal(settings.values.siteMeta['/sites/wp'].switchInProgress, null);
	// And the notice's own question answers "current" now.
	const status = await main.invoke('site:status', '/sites/wp');
	assert.equal(status.ticketBehindTrunk, false);
});

// The fingerprints go with the text (#669): the merge brings trunk's changes
// into files the patch wrote, and a file trunk changed is not one the
// contributor edited. Without them the record is one from before they were
// kept, which marks nothing. A record whose text an earlier move already
// dropped still has its fingerprints dropped.
test('branches:rebase drops the applied patch\'s fingerprints with its text (#669)', async () => {
	for (const text of ['x', null]) {
		const settings = rebaseFixture();
		settings.values.siteMeta['/sites/wp'].branches['ticket/61002'].appliedPatch = { label: 'A.diff', text, files: ['f'], fingerprints: { f: 'aaa' } };
		const main = loadMain({
			stubs: {
				...silentLogging(),
				...settings.stubs,
				'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'new', trunkDate: 'd' }) },
				'./ticket-branches': { rebaseOntoTrunk: async () => ({ rebased: true, from: 'old', to: 'new', parked: true, oid: 'wip2' }), currentBranchName: async () => 'ticket/61002' }
			}
		});

		assert.equal((await main.invokeWith('branches:rebase', createIpcEvent(), '/sites/wp')).ok, true);
		assert.deepEqual(settings.values.siteMeta['/sites/wp'].branches['ticket/61002'].appliedPatch, { label: 'A.diff', text: null, files: ['f'] }, `text ${text}`);
	}
});

// The ref moves before the checkout. When only the checkout fails, the base
// has to follow the ref at once: every patch reads `baseOid`, and none of
// those readers is behind the marker.
test('branches:rebase records the new base even when the checkout after the ref move fails (#385)', async () => {
	const rebaseOntoTrunk = spy(async () => {
		const error = new Error('index.lock');
		error.stage = 'checkout';
		error.from = 'ticket/61002';
		error.to = 'ticket/61002';
		error.movedTo = 'new';
		throw error;
	});
	const settings = rebaseFixture();
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { rebaseOntoTrunk, currentBranchName: async () => 'ticket/61002' } }
	});

	const result = await main.invoke('branches:rebase', '/sites/wp');

	assert.equal(result.ok, false);
	const site = settings.values.siteMeta['/sites/wp'];
	assert.equal(site.branches['ticket/61002'].baseOid, 'new', 'the base follows the ref');
	assert.deepEqual(site.switchInProgress, { from: 'ticket/61002', to: 'ticket/61002' }, 'and the marker says the swap is unfinished');
	assert.equal(site.branches['ticket/61002'].appliedPatch.text, 'x', 'the record is untouched until the move completes');
	// The marker's sentence names the exit the card has for this shape.
	const again = await main.invoke('branches:rebase', '/sites/wp');
	assert.equal(again.code, 'switch-incomplete');
	assert.match(again.error, /Unlink the ticket and continue it/);
	assert.doesNotMatch(again.error, /from ticket\/61002 to ticket\/61002/);
});

test('branches:rebase refuses on trunk, without a recorded base, on a legacy site and under a mid-switch marker (#385)', async () => {
	const rebaseOntoTrunk = spy(async () => ({ rebased: true, from: 'old', to: 'new', parked: false }));
	const cases = [
		[fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { branches: {} } } }), 'trunk', {}, 'on-trunk'],
		[rebaseFixture({ baseOid: null }), 'ticket/61002', {}, 'no-base'],
		[rebaseFixture(), 'ticket/61002', { './git-read.cjs': { isLegacySite: async () => true } }, 'legacy-site'],
		[rebaseFixture({ extraMeta: { switchInProgress: { from: 'trunk', to: 'ticket/61002' } } }), 'ticket/61002', {}, 'switch-incomplete']
	];
	for (const [settings, branch, extra, code] of cases) {
		const main = loadMain({
			stubs: { ...silentLogging(), ...settings.stubs, ...extra, './ticket-branches': { rebaseOntoTrunk, currentBranchName: async () => branch } }
		});
		const result = await main.invoke('branches:rebase', '/sites/wp');
		assert.equal(result.ok, false, code);
		assert.equal(result.code, code);
	}
	assert.deepEqual(rebaseOntoTrunk.calls, [], 'nothing was attempted');
});

test('branches:rebase hands a conflict back with the paths, and the base stays where it was (#385)', async () => {
	const rebaseOntoTrunk = spy(async () => {
		const error = new Error('Trunk and this ticket\'s work disagree');
		error.code = 'rebase-conflict';
		error.conflicts = ['src/wp-login.php'];
		error.kinds = { 'src/wp-login.php': 'modify/delete' };
		throw error;
	});
	const settings = rebaseFixture();
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { rebaseOntoTrunk, currentBranchName: async () => 'ticket/61002' } }
	});

	const result = await main.invoke('branches:rebase', '/sites/wp');

	assert.equal(result.ok, false);
	assert.equal(result.code, 'rebase-conflict');
	assert.deepEqual(result.conflicts, ['src/wp-login.php']);
	assert.deepEqual(result.kinds, { 'src/wp-login.php': 'modify/delete' }, 'the kind reaches the renderer (#351)');
	const branch = settings.values.siteMeta['/sites/wp'].branches['ticket/61002'];
	assert.equal(branch.baseOid, 'old');
	assert.equal(branch.appliedPatch.label, 'A.diff', 'nothing moved, so nothing is forgotten');
	assert.equal(settings.values.siteMeta['/sites/wp'].switchInProgress, undefined, 'a refusal before any checkout leaves no marker');
});

test('a site that cannot be migrated is retried, not stranded on the old shape (issue #108)', async () => {
	const startTicketBranch = spy(async () => { throw new Error('not a repository'); });
	const listTicketBranches = spy(async () => { throw new Error('not a repository'); });
	const currentBranchName = spy(async () => { throw new Error('not a repository'); });
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { tracTicket: 59234 } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { startTicketBranch, listTicketBranches, currentBranchName }
		}
	});

	await main.invoke('branches:switch', '/sites/wp', 'ticket/59234').catch(() => {});

	// Persisting `branches: {}` here would trip the "already migrated" guard and
	// the site would never get its branch, even once the volume is back.
	assert.equal(settings.values.siteMeta['/sites/wp'].branches, undefined);
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, 59234, 'the old shape is left intact');
});

test('branches:list never migrates — it must not create branches behind a read (issue #108)', async () => {
	const startTicketBranch = spy(async () => ({ ref: 'ticket/59234', baseOid: 'abc' }));
	const listTicketBranches = spy(async () => []);
	const currentBranchName = spy(async () => 'trunk');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { tracTicket: 59234 } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { startTicketBranch, listTicketBranches, currentBranchName }
		}
	});

	await main.invoke('branches:list', '/sites/wp');

	// A read can land while an install, a build or the Playground server is
	// running against that directory; creating a ref and moving HEAD there is
	// not something a list call gets to do.
	assert.deepEqual(startTicketBranch.calls, []);
});

test('the branch handlers refuse a path the app has no record of', async () => {
	const switchToBranch = spy(async () => ({}));
	const deleteTicketBranch = spy(async () => ({}));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'] });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { switchToBranch, deleteTicketBranch } }
	});

	const switched = await main.invoke('branches:switch', '/somewhere/else', 'ticket/1');
	const deleted = await main.invoke('branches:delete', '/somewhere/else', 'ticket/1');

	assert.equal(switched.ok, false);
	assert.equal(deleted.ok, false);
	assert.deepEqual(switchToBranch.calls, [], 'no checkout on an unregistered path');
	assert.deepEqual(deleteTicketBranch.calls, [], 'no branch deletion on an unregistered path');
});

test('sites:set-ticket starts a branch for a ticket the site has not seen', async () => {
	const startTicketBranch = spy(async () => ({ ref: 'ticket/62281', baseOid: 'abc', ticketId: 62281 }));
	const listTicketBranches = spy(async () => []);
	const currentBranchName = spy(async () => 'trunk');
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { startTicketBranch, listTicketBranches, currentBranchName, countChangesAgainst: async () => 0 }
		}
	});

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '62281');

	assert.deepEqual(startTicketBranch.calls, [['/sites/wp', 62281, { prefix: 'ticket/' }]]);
	assert.equal(result.branch, 'ticket/62281');
	const meta = settings.values.siteMeta['/sites/wp'];
	assert.equal(meta.tracTicket, 62281);
	assert.equal(meta.branches['ticket/62281'].baseOid, 'abc', 'the branch point is recorded — it is the diff base');
});

// On a Gutenberg site the same handler reads a GitHub issue (#251): the site's
// provider parses what was typed, and the branch is made under `issue/`, the
// namespace the registry names for the type. Core sites are untouched by this,
// which the test above is the proof of.
test('sites:set-ticket on a Gutenberg site parses an issue and starts an issue/ branch', async () => {
	const startTicketBranch = spy(async () => ({ ref: 'issue/71234', baseOid: 'abc', ticketId: 71234 }));
	const listTicketBranches = spy(async () => []);
	const currentBranchName = spy(async () => 'trunk');
	const settings = fakeSettingsStore({ sites: ['/sites/gb'], siteMeta: { '/sites/gb': { projectType: 'gutenberg' } } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { startTicketBranch, listTicketBranches, currentBranchName, countChangesAgainst: async () => 0 }
		}
	});

	const result = await main.invoke('sites:set-ticket', '/sites/gb', 'https://github.com/WordPress/gutenberg/issues/71234#issuecomment-1');

	assert.equal(result.ok, true);
	assert.deepEqual(startTicketBranch.calls, [['/sites/gb', 71234, { prefix: 'issue/' }]]);
	assert.equal(result.branch, 'issue/71234');
	const meta = settings.values.siteMeta['/sites/gb'];
	assert.equal(meta.tracTicket, 71234, 'the stored key stays tracTicket; every read of the card is keyed on it');
	assert.equal(meta.branches['issue/71234'].baseOid, 'abc');
});

test('sites:set-ticket on a Gutenberg site refuses what is not one of its issues, before any git work', async () => {
	const startTicketBranch = spy(async () => ({}));
	const settings = fakeSettingsStore({ sites: ['/sites/gb'], siteMeta: { '/sites/gb': { projectType: 'gutenberg' } } });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { startTicketBranch, listTicketBranches: async () => [], currentBranchName: async () => 'trunk' } }
	});

	const pr = await main.invoke('sites:set-ticket', '/sites/gb', 'https://github.com/WordPress/gutenberg/pull/4496');
	const trac = await main.invoke('sites:set-ticket', '/sites/gb', 'https://core.trac.wordpress.org/ticket/62281');
	const elsewhere = await main.invoke('sites:set-ticket', '/sites/gb', 'https://github.com/WordPress/wordpress-develop/issues/1');

	assert.equal(pr.ok, false);
	assert.match(pr.error, /pull request/i, 'the obvious mistake is named');
	assert.equal(trac.ok, false);
	assert.equal(elsewhere.ok, false);
	assert.match(elsewhere.error, /WordPress\/gutenberg/);
	assert.deepEqual(startTicketBranch.calls, []);
	assert.equal(settings.values.siteMeta['/sites/gb'].tracTicket, undefined);
});

// Linking a ticket this site has never seen used to carry whatever was loose
// in the worktree into the new branch without asking, while the same gesture
// on a ticket that already had a branch was refused — split by an
// implementation fact the contributor cannot see. Since #234 both paths
// refuse with `dirty-trunk` and the renderer asks; carrying happens only when
// the answer is `carryTrunkWork`, and saying how much came along is what
// confirms the choice on screen.
const CARRIED_WORK_CHANNEL = 'ticket:carried-work';

async function carriedWork(event, budgetMs = 4000) {
	const started = Date.now();
	while (Date.now() - started < budgetMs) {
		const hit = event.sent.find((m) => m.channel === CARRIED_WORK_CHANNEL);
		if (hit) return hit.payload;
		await new Promise((r) => setTimeout(r, 5));
	}
	return null;
}

// One repo shape both #234 tests need: a committed trunk with an edited file
// and an untracked one on top of it.
function dirtyTrunkFixture(t, prefix) {
	const dir = adoptedRepo(t, prefix);
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // trunk\n');
	fs.writeFileSync(path.join(dir, 'wp-comments-post.php'), '<?php // trunk\n');
	commitFiles(dir, ['wp-login.php', 'wp-comments-post.php'], 'trunk');
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // work started before the ticket was known\n');
	fs.writeFileSync(path.join(dir, 'brand-new.php'), '<?php // and a new file\n');
	return dir;
}

// The ask itself (#234): the same gesture that used to move the work asks
// first, moves nothing, and records nothing — Cancel has to cost zero.
test('sites:set-ticket asks before carrying loose trunk work into a new ticket (issue #234)', async (t) => {
	const dir = dirtyTrunkFixture(t, 'ipc-wiring-ask-');
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	const result = await main.invokeWith('sites:set-ticket', event, dir, '62281');

	assert.equal(result.ok, false);
	assert.equal(result.code, 'dirty-trunk', 'the same code the refused switch to an existing branch returns');
	assert.equal(result.canCarry, true, 'only this path can offer the carry, so it has to say so');
	assert.equal(result.files, 2, 'the dialog says how much is at stake');
	assert.equal(result.ticket, 62281);

	// Asked, not half-done: still on trunk, no branch, nothing recorded.
	assert.equal(await require('../../src/ticket-branches.js').currentBranchName(dir), 'trunk');
	assert.equal(listBranches(dir).includes('ticket/62281'), false);
	assert.equal(settings.values.siteMeta[dir].tracTicket, undefined);
	assert.equal(await carriedWork(event, 300), null, 'nothing was carried, so nothing is claimed');
});

test('sites:set-ticket says how much loose work the chosen carry took into a new ticket (issue #108/#234)', async (t) => {
	const dir = dirtyTrunkFixture(t, 'ipc-wiring-carry-');
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	const result = await main.invokeWith('sites:set-ticket', event, dir, '62281', { carryTrunkWork: true });

	// The answer does not wait for the count: linking is a HEAD move, and the
	// scan that feeds the sentence is a walk of the whole worktree.
	assert.equal(result.ok, true, result.error);
	assert.equal(result.carried, undefined, 'the count arrives on its own channel, after the fact');

	const carried = await carriedWork(event);
	assert.ok(carried, 'the notice has to arrive');
	assert.equal(carried.files, 2, 'an edited file and an untracked one both came along');
	assert.equal(carried.ticket, 62281);
	assert.equal(carried.sitePath, dir, 'every window holds one subscription for all sites');

	// And they really did come along: the branch exists, and the work is on it.
	assert.equal(await require('../../src/ticket-branches.js').currentBranchName(dir), 'ticket/62281');
	assert.match(fs.readFileSync(path.join(dir, 'wp-login.php'), 'utf8'), /before the ticket was known/);
});

// The record belongs with the work (#236). A carry moves the files onto the
// branch; leaving the applied-patch record behind on trunk is what made the
// panel greet a returning contributor with a patch it named, counted and
// offered to revert, over a tree that no longer held any of it — and the
// revert then blamed a trunk update that never happened.
test('the carry takes the applied-patch record onto the ticket with the files (issue #236)', async (t) => {
	const dir = dirtyTrunkFixture(t, 'ipc-wiring-carry-patch-');
	const applied = {
		label: '62281.diff',
		appliedAt: '2026-09-15T08:22:44.741Z',
		files: ['wp-login.php'],
		text: 'diff --git a/wp-login.php b/wp-login.php\n'
	};
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { appliedPatch: applied } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	assert.equal((await main.invokeWith('sites:set-ticket', event, dir, '62281', { carryTrunkWork: true })).ok, true);
	// The count runs after the handler answers, on a Git child of its own.
	// Waiting for its notice is what says that child is done — on Windows an
	// unfinished one holds the fixture directory open and the teardown cannot
	// delete it.
	assert.ok(await carriedWork(event), 'the carry finished and said so');

	const meta = settings.values.siteMeta[dir];
	assert.deepEqual(
		meta.branches['ticket/62281'].appliedPatch,
		applied,
		'the whole record travels, the patch text included — it is what Revert reverses with'
	);
	assert.ok(!meta.appliedPatch, 'and trunk stops claiming a patch whose files it no longer holds');
});

// Every `set` is a write of the whole settings file, so every one is a state a
// quit or a crash can leave behind. Moving the record in a write of its own,
// after the one that creates the branch's entry, persisted #236's state for
// exactly that long: HEAD is already on the ticket, so the entry is what the
// reader keys on, and the claim about its files was still on trunk.
test('no state the carry stores has the ticket\'s entry and the record on trunk (issue #474)', async (t) => {
	const dir = dirtyTrunkFixture(t, 'ipc-wiring-carry-patch-one-write-');
	const applied = { label: '62281.diff', appliedAt: '2026-09-15T08:22:44.741Z', files: ['wp-login.php'], text: 'diff\n' };
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { appliedPatch: applied } } });
	const stored = [];
	const store = await settings.stubs['./settings-store'].getStore();
	const set = store.set;
	store.set = (key, value) => {
		if (key === 'siteMeta') stored.push(structuredClone(value[dir]));
		set(key, value);
	};
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	assert.equal((await main.invokeWith('sites:set-ticket', event, dir, '62281', { carryTrunkWork: true })).ok, true);
	assert.ok(await carriedWork(event), 'the carry finished and said so — see the note in the test above');

	const split = stored.filter((m) => m.branches?.['ticket/62281'] && m.appliedPatch);
	assert.deepEqual(split, [], 'the entry is created in the same write that takes the record off trunk');
	assert.deepEqual(stored.at(-1).branches['ticket/62281'].appliedPatch, applied, 'and the record did arrive');
});

// An entry that already holds a record, left by a branch of the same name that
// Git no longer has, is not trunk's to replace. Overwriting it would drop the
// text Revert reverses with, leaving a patch on disk the app cannot undo — the
// loss the carry exists to prevent, arriving from the other side.
test('the carry does not overwrite a patch recorded against the branch while it ran (issue #236)', async (t) => {
	const dir = dirtyTrunkFixture(t, 'ipc-wiring-carry-patch-race-');
	const fromTrunk = { label: 'older.diff', appliedAt: '2026-09-15T08:00:00.000Z', files: ['wp-login.php'], text: 'older\n' };
	const onBranch = { label: 'newer.diff', appliedAt: '2026-09-15T08:30:00.000Z', files: ['wp-login.php'], text: 'newer\n' };
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { appliedPatch: fromTrunk, branches: { 'ticket/62281': { appliedPatch: onBranch } } } }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	assert.equal((await main.invokeWith('sites:set-ticket', event, dir, '62281', { carryTrunkWork: true })).ok, true);
	assert.ok(await carriedWork(event), 'the carry finished and said so — see the note in the test above');

	const meta = settings.values.siteMeta[dir];
	assert.deepEqual(meta.branches['ticket/62281'].appliedPatch, onBranch, 'the newer record survives');
	assert.deepEqual(meta.appliedPatch, fromTrunk, 'and the older one is left where it is rather than taken down with it');
});

// The other half of the same rule: a carry the contributor declined moves
// nothing, so a patch applied on trunk stays trunk's. Without this the fix
// above could satisfy its test by clearing the record unconditionally.
test('declining the carry leaves the applied-patch record on trunk (issue #236)', async (t) => {
	const dir = dirtyTrunkFixture(t, 'ipc-wiring-carry-patch-declined-');
	const applied = { label: '62281.diff', appliedAt: '2026-09-15T08:22:44.741Z', files: ['wp-login.php'], text: 'diff\n' };
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { appliedPatch: applied } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	const result = await main.invokeWith('sites:set-ticket', event, dir, '62281');

	assert.equal(result.code, 'dirty-trunk', 'the gesture asks rather than moving anything');
	assert.deepEqual(settings.values.siteMeta[dir].appliedPatch, applied, 'nothing moved, so the record did not either');
});

// The incomplete-update flag is the field that does not follow the work, and
// that is the point (#475). It describes the one node_modules and build/ every
// branch shares, so a carry neither takes it to the ticket nor leaves it
// behind on trunk: the ticket still shows the banner its stale build earns,
// and the build that finishes there clears it for trunk too.
test('the carry leaves the incomplete-update flag on the site the build belongs to (issue #475)', async (t) => {
	const dir = dirtyTrunkFixture(t, 'ipc-wiring-carry-incomplete-');
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { updateIncomplete: true } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	assert.equal((await main.invokeWith('sites:set-ticket', event, dir, '62281', { carryTrunkWork: true })).ok, true);
	assert.ok(await carriedWork(event), 'the carry finished and said so — see the note in the #236 test above');
	assert.equal((await main.invoke('site:status', dir)).updateIncomplete, true, 'the build is still stale on the ticket');

	// What the renderer does when the retried build succeeds, on the ticket.
	await main.invoke('sites:mark-update-complete', dir);
	assert.equal((await main.invoke('branches:switch', dir, 'trunk')).ok, true);

	assert.equal((await main.invoke('site:status', dir)).updateIncomplete, false, 'the build trunk uses is the one that just finished');
});

test('nothing loose means nothing is claimed (issue #108)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-carry-clean-');
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // trunk\n');
	commitFiles(dir, ['wp-login.php'], 'trunk');

	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

	const event = createIpcEvent();
	assert.equal((await main.invokeWith('sites:set-ticket', event, dir, '62281')).ok, true);

	assert.equal(await carriedWork(event, 300), null, 'a notice about nothing is noise');
});

// The scan is the expensive part of everything in this file, so where it does
// NOT run is as much of the design as where it does. Without this, a later
// refactor can put a worktree walk on every switch and the suite stays green.
test('resuming a ticket and unlinking never pay for the count (issue #108)', async () => {
	const countChangesAgainst = spy(async () => 0);
	const switchToBranch = spy(async () => ({ switched: true, parked: true }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/62281': { baseOid: 'abc' } }, currentBranch: 'trunk' } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': {
				countChangesAgainst,
				switchToBranch,
				listTicketBranches: async () => ['ticket/62281'],
				currentBranchName: async () => 'trunk'
			}
		}
	});

	await main.invoke('sites:set-ticket', '/sites/wp', '62281');
	await main.invoke('sites:set-ticket', '/sites/wp', '');

	assert.deepEqual(countChangesAgainst.calls, [], 'only the path that could move trunk work has to look before answering');
});

// Once the carry is chosen, the link already happened and is not in doubt;
// what a failed walk costs is the sentence about it. It is logged rather than
// swallowed, because a worktree this cannot walk is a state someone will need
// diagnosed later.
test('a count that fails costs the notice, not the ticket (issue #108)', async () => {
	const logError = spy(() => {});
	const startTicketBranch = spy(async () => ({ ref: 'ticket/62281', baseOid: 'abc', ticketId: 62281 }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'./logging': { ...silentLogging()['./logging'], logError },
			...settings.stubs,
			'./ticket-branches': {
				startTicketBranch,
				countChangesAgainst: async () => { throw new Error('EACCES'); },
				listTicketBranches: async () => [],
				currentBranchName: async () => 'trunk'
			}
		}
	});

	const event = createIpcEvent();
	const result = await main.invokeWith('sites:set-ticket', event, '/sites/wp', '62281', { carryTrunkWork: true });

	assert.equal(result.ok, true);
	assert.equal(result.branch, 'ticket/62281');
	assert.equal(await carriedWork(event, 300), null, 'nothing countable, so nothing claimed');
	assert.equal(logError.calls.length, 1, 'and it is in the log file a bug report carries');
});

// Before the choice is made the same failed walk means the opposite thing:
// the handler cannot know whether there is anything to ask about, and
// guessing "nothing" is how work gets moved in silence again (#234).
test('a scan that fails before the ask refuses the link instead of guessing (issue #234)', async () => {
	const startTicketBranch = spy(async () => ({ ref: 'ticket/62281', baseOid: 'abc', ticketId: 62281 }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': {
				startTicketBranch,
				countChangesAgainst: async () => { throw new Error('EACCES'); },
				listTicketBranches: async () => [],
				currentBranchName: async () => 'trunk'
			}
		}
	});

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '62281');

	assert.equal(result.ok, false);
	assert.deepEqual(startTicketBranch.calls, [], 'no branch on a tree whose state is unknown');
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, undefined);
});

test('sites:set-ticket switches back to a ticket the site already has, without re-branching', async () => {
	const startTicketBranch = spy(async () => ({}));
	const switchToBranch = spy(async () => ({ switched: true, parked: true }));
	const listTicketBranches = spy(async () => ['ticket/62281']);
	const currentBranchName = spy(async () => 'trunk');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/62281': { baseOid: 'abc' } }, currentBranch: 'trunk' } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { startTicketBranch, switchToBranch, listTicketBranches, currentBranchName }
		}
	});

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '#62281');

	assert.deepEqual(startTicketBranch.calls, [], 'an existing ticket is resumed, never recreated');
	assert.equal(switchToBranch.calls[0][1], 'ticket/62281');
	assert.equal(result.ticket, 62281);
});

// The refusal reaches the renderer as a *code*, not only as a sentence. The
// panel keys its two ways out — save the edits as a patch, or discard them —
// off `dirty-trunk`; a handler that returned the message alone would leave a
// contributor staring at a dead end with their work still on trunk.
test('sites:set-ticket surfaces the dirty-trunk refusal by code, not just as text', async () => {
	const switchToBranch = spy(async () => {
		const e = new Error('Uncommitted work on trunk would be lost by switching');
		e.code = 'dirty-trunk';
		throw e;
	});
	const listTicketBranches = spy(async () => ['ticket/62281']);
	const currentBranchName = spy(async () => 'trunk');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/62281': { baseOid: 'abc' } }, currentBranch: 'trunk' } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { switchToBranch, listTicketBranches, currentBranchName }
		}
	});

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '62281');

	assert.equal(result.ok, false);
	assert.equal(result.code, 'dirty-trunk');
	assert.match(result.error, /would be lost/);
	// Refused, not half-done: the ticket is not recorded as linked.
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, undefined);
});

test('unlinking a ticket returns to trunk but keeps the branch and its work', async () => {
	const switchToBranch = spy(async () => ({ switched: true, parked: true }));
	const deleteTicketBranch = spy(async () => ({}));
	const currentBranchName = spy(async () => 'ticket/62281');
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/62281': { baseOid: 'abc' } }, currentBranch: 'ticket/62281' } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./ticket-branches': { switchToBranch, deleteTicketBranch, currentBranchName }
		}
	});

	const result = await main.invoke('sites:set-ticket', '/sites/wp', '');

	assert.equal(result.ticket, null);
	assert.equal(switchToBranch.calls[0][1], 'trunk');
	assert.deepEqual(deleteTicketBranch.calls, [], 'unlinking is not deleting — the work stays on its branch');
	assert.ok(settings.values.siteMeta['/sites/wp'].branches['ticket/62281'], 'the branch context survives');
});

// --- Trac attachments (#109 / #11) ---------------------------------------

test('trac:fetch-attachment goes through trac-view', async () => {
	const fetchAttachment = spy(async () => ({ ok: true, text: 'DIFF' }));
	const main = loadMain({ stubs: { ...silentLogging(), './trac-view': { fetchAttachment, openAndScrape: async () => ({}) } } });
	const url = 'https://core.trac.wordpress.org/raw-attachment/ticket/1/a.diff';

	const result = await main.invoke('trac:fetch-attachment', url);

	assert.deepEqual(fetchAttachment.calls, [[url]]);
	assert.deepEqual(result, { ok: true, text: 'DIFF' });
});

// --- editor:open / dir:show -> src/editor-launch.js, src/site-registry.js -

const SITE = '/Users/dev/sites/wp';
const EDITOR = '/Applications/Cursor.app';

// `editor:open` now asks editor-launch which detected application a path is; a
// stub that answers with one stands in for a machine that has it installed.
const matching = (candidate) => spy((wanted) => (wanted === candidate.path ? candidate : null));

test('editor:open asks editor-launch to open the site, with the registry as its boundary', async () => {
	const openSiteInEditor = spy(async () => ({ ok: true }));
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ sites: [SITE] }).stubs,
			'./editor-launch': { openSiteInEditor, matchDetectedEditor: matching({ id: 'cursor', name: 'Cursor', path: EDITOR }) }
		}
	});

	assert.deepEqual(await main.invoke('editor:open', SITE, EDITOR), { ok: true });

	assert.equal(openSiteInEditor.calls.length, 1);
	const [sitePath, editorPath, options] = openSiteInEditor.calls[0];
	assert.equal(sitePath, SITE);
	assert.equal(editorPath, EDITOR);
	// Without these the module cannot decide anything: the registry is the
	// boundary, `statPath` is how it checks the application is still there, and
	// `spawn` is the effect it is being asked to guard.
	assert.deepEqual(options.sites, [SITE]);
	// The registry is not the whole boundary: a site still being cloned is not
	// in it yet, and opening that folder is the point of #180.
	assert.ok(Array.isArray(options.pending), 'the in-flight setups must reach the guard');
	assert.equal(typeof options.statPath, 'function');
	assert.equal(typeof options.spawn, 'function');
	assert.equal(options.platform, process.platform);
});

// The renderer names the application now, where it used to come out of the store
// — so "which applications may this app be asked to launch?" is answered here,
// and this is the test that says so. A path detection did not return is refused
// before the module that would spawn it is even reached.
test('editor:open refuses an application detection did not find', async () => {
	const openSiteInEditor = spy(async () => ({ ok: true }));
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ sites: [SITE] }).stubs,
			'./editor-launch': { openSiteInEditor, matchDetectedEditor: matching({ id: 'cursor', name: 'Cursor', path: EDITOR }), REFUSAL_REASONS: { UNKNOWN_EDITOR: 'unknown-editor' } }
		}
	});

	const result = await main.invoke('editor:open', SITE, '/Applications/Something Else.app');

	assert.equal(result.ok, false);
	assert.equal(result.reason, 'unknown-editor');
	assert.deepEqual(openSiteInEditor.calls, []);
});

// The end of the wire, with the real module in place. This is the assertion that
// fails if the handler ever spawns an editor itself. Detection is the one thing
// stubbed, because the alternative is a test whose answer depends on which
// editors the machine running it happens to have installed.
test('editor:open does not spawn for a path the registry does not hold', async () => {
	const cp = { spawn: spy(() => { throw new Error('a refused open must not reach spawn'); }) };
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ sites: [SITE] }).stubs,
			'./editor-launch': {
				...require(path.join(SRC_DIR, 'editor-launch.js')),
				matchDetectedEditor: matching({ id: 'cursor', name: 'Cursor', path: EDITOR })
			},
			child_process: cp
		}
	});

	const result = await main.invoke('editor:open', '/Users/dev/somewhere-else', EDITOR);

	assert.equal(result.ok, false);
	assert.equal(result.reason, 'unregistered-site');
	assert.deepEqual(cp.spawn.calls, []);
});

// No path is not a failure: it is "the one you are looking for is not in that
// list", which is the file dialog. Nothing is opened when it is dismissed.
test('editor:open with no application named goes to the file dialog', async () => {
	const openSiteInEditor = spy(async () => ({ ok: true }));
	const matchDetectedEditor = matching({ id: 'cursor', name: 'Cursor', path: EDITOR });
	const main = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [SITE] }).stubs, './editor-launch': { openSiteInEditor, matchDetectedEditor } }
	});

	assert.deepEqual(await main.invoke('editor:open', SITE, null), { ok: false, reason: 'cancelled' });
	assert.equal(main.calls.showOpenDialog.length, 1);
	assert.deepEqual(openSiteInEditor.calls, []);
	// The dialog's answer is the contributor's own; checking it against the
	// detection table would refuse exactly the editors that table misses.
	assert.deepEqual(matchDetectedEditor.calls, []);

	main.dialogResults.showOpenDialog = { canceled: false, filePaths: ['/Applications/Something Else.app'] };
	assert.deepEqual(await main.invoke('editor:open', SITE, null), { ok: true });
	assert.equal(openSiteInEditor.calls.length, 1);
	assert.equal(openSiteInEditor.calls[0][1], '/Applications/Something Else.app');
});

test('editor:list asks editor-launch what is installed, without a shell', async () => {
	const detectEditors = spy(() => [{ id: 'vscode', name: 'Visual Studio Code', path: '/Applications/Visual Studio Code.app' }]);
	const main = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore().stubs, './editor-launch': { ...require('../../src/editor-launch'), detectEditors } }
	});

	const result = await main.invoke('editor:list');

	assert.deepEqual(result.detected, [{ id: 'vscode', name: 'Visual Studio Code', path: '/Applications/Visual Studio Code.app' }]);
	assert.equal(detectEditors.calls.length, 1);
	// `exists` is the whole of detection — a handler that passed something else,
	// or ran `which` beside this call, is what #24 was.
	assert.equal(typeof detectEditors.calls[0][0].exists, 'function');
	assert.equal(detectEditors.calls[0][0].platform, process.platform);
	// Every editor the table knows, by name, so the settings can name one
	// chosen and uninstalled since (#738).
	assert.equal(result.names.vscode, 'Visual Studio Code');
	assert.equal(result.names.cursor, 'Cursor');
});

test('dir:show asks site-registry whether the path may be revealed', async () => {
	const revealRegisteredSite = spy(async () => ({ ok: true }));
	const main = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [SITE] }).stubs, './site-registry': { revealRegisteredSite } }
	});

	await main.invoke('dir:show', SITE);

	assert.equal(revealRegisteredSite.calls.length, 1);
	const [sitePath, options] = revealRegisteredSite.calls[0];
	assert.equal(sitePath, SITE);
	assert.deepEqual(options.sites, [SITE]);
	assert.ok(Array.isArray(options.pending), 'the in-flight setups must reach the guard');
	assert.equal(typeof options.reveal, 'function');
	assert.equal(typeof options.onRefused, 'function');
});

test('dir:show refuses a path the registry does not hold, and logs it', async () => {
	const logEvent = spy();
	const main = loadMain({
		stubs: { './logging': { ...silentLogging()['./logging'], logEvent }, ...fakeSettingsStore({ sites: [SITE] }).stubs }
	});

	const result = await main.invoke('dir:show', '/Users/dev/somewhere-else');

	assert.equal(result.ok, false);
	assert.deepEqual(main.calls.openPath, []);
	assert.equal(logEvent.calls.length, 1);
	assert.match(logEvent.calls[0][1], /refused to reveal \/Users\/dev\/somewhere-else/);

	assert.deepEqual(await main.invoke('dir:show', SITE), { ok: true });
	assert.deepEqual(main.calls.openPath, [SITE]);
});

// A file of the site, named by the window (#669), reaches the guard with the
// site rather than in its place: the registry still decides first.
test('editor:open hands a named file to editor-launch alongside the site', async () => {
	const openSiteInEditor = spy(async () => ({ ok: true }));
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...fakeSettingsStore({ sites: [SITE] }).stubs,
			'./editor-launch': { openSiteInEditor, matchDetectedEditor: matching({ id: 'cursor', name: 'Cursor', path: EDITOR }) }
		}
	});

	await main.invoke('editor:open', SITE, EDITOR, 'src/wp-login.php');

	const [sitePath, editorPath, options] = openSiteInEditor.calls[0];
	assert.equal(sitePath, SITE);
	assert.equal(editorPath, EDITOR);
	assert.equal(options.file, 'src/wp-login.php');
	// How the guard follows a link to where it leads, so a link in the site
	// that names a file outside it is refused.
	assert.equal(typeof options.realPath, 'function');
});

// Showing a file selects it in its folder, rather than opening it: the file
// manager's "open" of a .php file is whatever the OS has registered for it.
test('dir:show with a file of the site selects that file in the file manager (#669)', async (t) => {
	const site = tempDir(t, 'wpct-show-file-');
	fs.mkdirSync(path.join(site, 'src'));
	fs.writeFileSync(path.join(site, 'src', 'wp-login.php'), '<?php\n');
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [site] }).stubs } });

	assert.deepEqual(await main.invoke('dir:show', site, 'src/wp-login.php'), { ok: true });

	assert.deepEqual(main.calls.showItemInFolder, [path.join(site, 'src', 'wp-login.php')]);
	assert.deepEqual(main.calls.openPath, []);
});

// Logged like the same refusal from `editor:open`, and answered with a reason
// site-registry lists, which is the list open-failure.cjs owes sentences to.
test('dir:show refuses a file that is not there, or not in the site, and logs it (#669)', async (t) => {
	const site = tempDir(t, 'wpct-show-file-');
	const logEvent = spy();
	const main = loadMain({ stubs: { './logging': { ...silentLogging()['./logging'], logEvent }, ...fakeSettingsStore({ sites: [site] }).stubs } });
	const { REVEAL_REASONS } = require(path.join(SRC_DIR, 'site-registry.js'));

	for (const relPath of ['src/deleted.php', '../outside.php']) {
		assert.deepEqual(await main.invoke('dir:show', site, relPath), { ok: false, reason: REVEAL_REASONS.MISSING_FILE }, relPath);
	}
	assert.equal(REVEAL_REASONS.MISSING_FILE, 'missing-file');
	assert.deepEqual(main.calls.showItemInFolder, []);
	assert.deepEqual(main.calls.openPath, []);
	assert.equal(logEvent.calls.length, 2);
	assert.match(logEvent.calls[0][1], /refused to reveal src\/deleted\.php/);
});

// A file that is there but cannot be read is said as itself, with the
// system's code, and logged: not reported as one the change may have deleted.
test('dir:show refuses a file it cannot read as unreadable, and logs why (#669)', async (t) => {
	const site = tempDir(t, 'wpct-show-file-');
	const logEvent = spy();
	const existingSiteFile = spy(async () => ({ file: null, error: 'EACCES' }));
	const main = loadMain({
		stubs: {
			'./logging': { ...silentLogging()['./logging'], logEvent },
			...fakeSettingsStore({ sites: [site] }).stubs,
			'./editor-launch': { ...require(path.join(SRC_DIR, 'editor-launch.js')), existingSiteFile }
		}
	});
	const { REVEAL_REASONS } = require(path.join(SRC_DIR, 'site-registry.js'));

	assert.deepEqual(await main.invoke('dir:show', site, 'src/wp-login.php'), { ok: false, reason: REVEAL_REASONS.UNREADABLE_FILE, error: 'EACCES' });
	assert.equal(REVEAL_REASONS.UNREADABLE_FILE, 'unreadable-file');
	assert.deepEqual(main.calls.showItemInFolder, []);
	assert.match(logEvent.calls[0][1], /EACCES/);
});

// A link in the site that names a file outside it is judged by where it
// leads, as in editor-launch. Windows makes links only with a privilege the
// test may not have, and the decision itself is covered from every platform
// in editor-launch.test.cjs.
test('dir:show refuses a link in the site that leads out of it (#669)', async (t) => {
	const site = tempDir(t, 'wpct-show-file-');
	const outside = tempDir(t, 'wpct-show-outside-');
	fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
	try {
		fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(site, 'link.txt'), 'file');
	} catch (e) {
		if (e.code === 'EPERM') return t.skip('no privilege to make a symbolic link here');
		throw e;
	}
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [site] }).stubs } });

	assert.deepEqual(await main.invoke('dir:show', site, 'link.txt'), { ok: false, reason: 'missing-file' });
	assert.deepEqual(main.calls.showItemInFolder, []);
});

// --- creating a site, and opening it while it is still being created -----
//
// This handler was listed as NOT_REACHABLE, on the grounds that it clones
// wordpress-develop over the network. It does not have to: the clone lives in
// its own module (git-clone.cjs, #385), so `cloneSite` is stubbable like any
// other and the whole handler runs offline. That
// matters here beyond coverage — #180 is a bug about *when* things are true
// during the clone, and only a test that can be inside the clone can see it.

// Runs `wordpress:setup` with a stubbed clone, and calls `duringClone` at the
// moment the real clone would be running: the directory exists, nothing is in
// the store yet. `clone` can be made to fail instead.
async function runSetup({ duringClone, cloneFails = false, existing = [], extraStubs = {}, senderDestroyed = false, options = { siteName: 'demo', siteLabel: 'Demo' } } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-wiring-setup-'));
	for (const name of existing) fs.mkdirSync(path.join(root, name));

	const settings = fakeSettingsStore();
	const seen = [];
	let inside;

	const cloneCalls = [];
	const clone = async ({ dir, url, branch, onProgress }) => {
		cloneCalls.push({ dir, url, branch });
		// The real clone reports progress from a stderr listener, and writes
		// into the directory before it can fail: both are what the handler
		// around it has to survive.
		if (onProgress) onProgress({ phase: 'Receiving objects', percent: 42, loaded: 42, total: 100 });
		if (duringClone) inside = await duringClone({ dir, root, main, settings });
		if (cloneFails) {
			fs.writeFileSync(path.join(dir, 'half-written'), 'partial\n');
			throw new Error('clone failed');
		}
	};

	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./git-clone.cjs': { cloneSite: clone },
			'./trunk-update': { readTrunkInfo: async () => ({ trunkOid: 'abc', trunkDate: '2026-01-01' }) },
			...extraStubs
		}
	});

	const event = createIpcEvent();
	if (senderDestroyed) {
		event.sender.isDestroyed = () => true;
		event.sender.send = () => { throw new Error('Object has been destroyed'); };
	}
	const settled = await main.invokeWith('wordpress:setup', event, root, options)
		.then((siteDir) => ({ siteDir }), (error) => ({ error }));

	for (const { channel, payload } of event.sent) if (channel === 'download:status') seen.push(payload);
	return { root, main, settings, inside, statuses: seen, cloneCalls, ...settled };
}

// --- the project type -> src/project-type.cjs (#251) ----------------------
//
// The registry's own suite proves what each type says; these prove the two
// handlers ask it. A site's type is chosen once, at creation, and read on
// every status: a handler that stopped consulting the registry would clone
// wordpress-develop for a Gutenberg site, or read a Gutenberg build as
// unbuilt forever, while the registry's tests stayed green.

test('wordpress:setup clones the chosen type\'s repository, names the folder after it, and records the type', async () => {
	const { settings, siteDir, cloneCalls } = await runSetup({ options: { projectType: 'gutenberg', siteName: '', siteLabel: '' } });

	assert.equal(cloneCalls.length, 1);
	assert.equal(cloneCalls[0].url, 'https://github.com/WordPress/gutenberg.git');
	assert.equal(cloneCalls[0].branch, 'trunk');
	assert.equal(path.basename(siteDir), 'gutenberg-trunk', 'the default folder name is the type\'s, not Core\'s');
	assert.equal(settings.values.siteMeta[siteDir].projectType, 'gutenberg');
});

test('wordpress:setup stores an unknown type as core and clones wordpress-develop', async () => {
	const { settings, siteDir, cloneCalls } = await runSetup({ options: { projectType: 'plugin', siteName: '', siteLabel: '' } });

	assert.equal(cloneCalls[0].url, 'https://github.com/WordPress/wordpress-develop.git');
	assert.equal(path.basename(siteDir), 'wordpress-develop-trunk');
	// The normalised id, not the renderer's string: a read of this record
	// through the registry would answer Core either way, but what is stored
	// should not be a value the registry never defined.
	assert.equal(settings.values.siteMeta[siteDir].projectType, 'core');
});

test('wordpress:setup without a type behaves exactly as before: wordpress-develop, recorded as core', async () => {
	const { settings, siteDir, cloneCalls } = await runSetup();

	assert.equal(cloneCalls[0].url, 'https://github.com/WordPress/wordpress-develop.git');
	assert.equal(settings.values.siteMeta[siteDir].projectType, 'core');
});

test('site:status reads the built marker of the site\'s type, and reports the type', async (t) => {
	const dir = tempDir(t, 'ipc-wiring-project-type-status-');
	// A completed Gutenberg build: the block-library script under build/scripts.
	fs.mkdirSync(path.join(dir, 'build', 'scripts', 'block-library'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'build', 'scripts', 'block-library', 'index.min.js'), '');
	const settings = fakeSettingsStore({ sites: [], siteMeta: { [dir]: { projectType: 'gutenberg' } } });
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './trunk-update': { readTrunkInfo: async () => { throw new Error('no trunk'); } } }
	});

	const status = await main.invoke('site:status', dir);
	assert.equal(status.projectType, 'gutenberg');
	assert.equal(status.hasBuilt, true, 'a Gutenberg build is read through its own marker');

	// The same tree read as a Core site is not built: Core's marker is
	// build/wp-includes/js/dist, which a Gutenberg build never writes.
	settings.values.siteMeta[dir] = {};
	const asCore = await main.invoke('site:status', dir);
	assert.equal(asCore.projectType, 'core', 'a record without the field is Core');
	assert.equal(asCore.hasBuilt, false);
});

// Registering a finished clone is the widest instance of the #172 shape: it
// held the whole site map, not one record, across a Git spawn on the new
// checkout — so a write to any *other* site that landed while the trunk info
// was being read was written back out of existence. The clone runs under
// `setupTracker` with the rest of the app live, so that window is reachable by
// anything the contributor does next.
test('registering a finished clone does not undo another site\'s write while it reads the trunk info (issue #172)', async () => {
	let inner;
	const { settings, siteDir } = await runSetup({
		duringClone: async ({ main, settings: st }) => {
			// A second site, of the kind a contributor already has.
			st.values.sites.push('/sites/other');
			st.values.siteMeta['/sites/other'] = { label: 'Other', initialized: true };
			inner = main;
			return null;
		},
		extraStubs: {
			'./trunk-update': {
				readTrunkInfo: async () => {
					await inner.invoke('sites:set-label', '/sites/other', 'Renamed mid-clone');
					return { trunkOid: 'abc', trunkDate: '2026-01-01' };
				}
			}
		}
	});

	assert.equal(settings.values.siteMeta[siteDir].trunkOid, 'abc', 'the new site still records its trunk');
	assert.equal(
		settings.values.siteMeta['/sites/other'].label,
		'Renamed mid-clone',
		'and the rename that happened while it read is still there'
	);
	assert.equal(settings.values.siteMeta['/sites/other'].initialized, true, 'with the rest of that record intact');
});

test('the folder can be revealed while it is still being cloned, without being registered', async () => {
	const { root, settings, inside, siteDir } = await runSetup({
		duringClone: async ({ dir, main: m, settings: st }) => ({
			revealed: await m.invoke('dir:show', dir),
			openPathCalls: [...m.calls.openPath],
			registeredMidClone: structuredClone(st.values.sites)
		})
	});

	// The bug, stated: this was `{ ok: false, reason: 'unregistered-site' }`.
	assert.deepEqual(inside.revealed, { ok: true });
	assert.deepEqual(inside.openPathCalls, [path.join(root, 'demo')]);
	// And the reason it could not simply be registered early: nothing
	// half-finished may reach the store, where it would outlive the process.
	assert.deepEqual(inside.registeredMidClone, [], 'no phantom site while the clone runs');

	assert.equal(siteDir, path.join(root, 'demo'));
	assert.deepEqual(settings.values.sites, [siteDir], 'and it is registered once the clone finishes');
});

test('deleting a site is refused while its clone is running, and the directory survives', async () => {
	const { root, inside } = await runSetup({
		duringClone: async ({ dir, main: m }) => ({
			deleted: await m.invoke('sites:delete', dir),
			stillThere: fs.existsSync(dir)
		})
	});

	assert.deepEqual(inside.deleted, { ok: false, refused: true });
	assert.equal(inside.stillThere, true);
	assert.equal(fs.existsSync(path.join(root, 'demo')), true, 'the finished clone is still on disk');
});

test('a clone that fails leaves nothing registered and nothing in flight', async () => {
	const { root, main, settings, error } = await runSetup({ cloneFails: true });

	assert.match(String(error), /clone failed/);
	assert.deepEqual(settings.values.sites, []);
	assert.deepEqual(settings.values.siteMeta, {});
	// And nothing is left on disk either: the handler creates the directory
	// before the clone starts and the clone writes into it, so without the
	// removal the next "Add a site" would adopt a half-written repository
	// (#180's other half). Drop the catch and this is the assertion that fails.
	assert.equal(fs.existsSync(path.join(root, 'demo')), false, 'the half-written clone is removed');
	// The entry is released however the setup ends, so the path is refused again
	// rather than staying openable — and, more importantly, staying undeletable.
	assert.equal((await main.invoke('dir:show', path.join(root, 'demo'))).ok, false);
});

// Closing the window does not quit the app on macOS, and the clone runs on
// past it. Progress arrives on a stderr listener now, outside any promise
// chain, so a send into the dead webContents is an uncaught exception in the
// main process rather than a rejected invoke.
test('a window closed while the clone runs does not take the setup down with it', async () => {
	const { root, settings, siteDir } = await runSetup({ senderDestroyed: true });

	assert.equal(siteDir, path.join(root, 'demo'));
	assert.deepEqual(settings.values.sites, [siteDir], 'the site is registered even with nobody listening');
});

test('a name already taken on disk is the one that opens, from the first moment', async () => {
	const { root, inside, siteDir } = await runSetup({
		existing: ['demo'],
		duringClone: async ({ dir, root: destDir, main: m }) => ({
			dir,
			collided: await m.invoke('dir:show', path.join(destDir, 'demo')),
			real: await m.invoke('dir:show', dir)
		})
	});

	assert.equal(siteDir, path.join(root, 'demo-2'));
	assert.equal(inside.dir, path.join(root, 'demo-2'));
	assert.deepEqual(inside.real, { ok: true });
	// The directory that merely shares the name is not the site being created,
	// and is not opened on its behalf.
	assert.equal(inside.collided.ok, false);
});

// The other half of #180, and the half the unit tests cannot see: they hand
// `pending` to the guard themselves, so they stay green if main stops sending
// it. This asserts the list main actually builds, at the one moment it matters.
test('the folder can be opened in an editor while it is still being cloned', async () => {
	const openSiteInEditor = spy(async () => ({ ok: true }));
	const { inside, siteDir } = await runSetup({
		extraStubs: {
			'./editor-launch': {
				openSiteInEditor,
				matchDetectedEditor: async () => ({ id: 'cursor', name: 'Cursor', path: EDITOR })
			}
		},
		duringClone: async ({ dir, main: m }) => ({
			opened: await m.invoke('editor:open', dir, EDITOR),
			handed: openSiteInEditor.calls.at(-1)[2]
		})
	});

	assert.deepEqual(inside.opened, { ok: true });
	assert.deepEqual(inside.handed.sites, [], 'the registry cannot know about it yet');
	assert.deepEqual(inside.handed.pending, [siteDir], 'so this is what lets the guard say yes');
});

test('the cloning status names the directory the guards are keyed on', async () => {
	const { statuses, siteDir } = await runSetup({ existing: ['demo'] });

	const cloning = statuses.find((p) => p.phase === 'cloning');
	// PR 3 has the window adopt this; it is only safe if it is the same string
	// the tracker holds, verbatim.
	assert.equal(cloning.target, siteDir);
});

// --- wp-debug:clear -> src/site-registry.js -------------------------------
//
// The Clear button under the debug.log panel. It empties
// build/wp-content/debug.log inside the named site, so it is behind the same
// registry boundary as sites:delete and dir:show — without it the renderer
// could name any path and have the app truncate a file under it.

test('wp-debug:clear asks site-registry whether the log may be emptied', async () => {
	const clearRegisteredSiteLog = spy(async () => ({ ok: true }));
	const main = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [SITE] }).stubs, './site-registry': { clearRegisteredSiteLog } }
	});

	await main.invoke('wp-debug:clear', SITE);

	assert.equal(clearRegisteredSiteLog.calls.length, 1);
	const [sitePath, options] = clearRegisteredSiteLog.calls[0];
	assert.equal(sitePath, SITE);
	assert.deepEqual(options.sites, [SITE]);
	assert.equal(typeof options.truncate, 'function');
	assert.equal(typeof options.onRefused, 'function');
});

test('wp-debug:clear refuses a path the registry does not hold, and logs it', async () => {
	const logEvent = spy();
	const main = loadMain({
		stubs: { './logging': { ...silentLogging()['./logging'], logEvent }, ...fakeSettingsStore({ sites: [SITE] }).stubs }
	});

	const result = await main.invoke('wp-debug:clear', '/Users/dev/somewhere-else');

	assert.equal(result.ok, false);
	assert.equal(result.reason, 'unregistered-site');
	assert.equal(logEvent.calls.length, 1);
	assert.match(logEvent.calls[0][1], /refused to clear the debug log for \/Users\/dev\/somewhere-else/);
});

test('wp-debug:reveal asks site-registry whether the log may be shown', async () => {
	const revealRegisteredSite = spy(async () => ({ ok: true }));
	const main = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [SITE] }).stubs, './site-registry': { revealRegisteredSite } }
	});

	await main.invoke('wp-debug:reveal', SITE);

	assert.equal(revealRegisteredSite.calls.length, 1);
	const [sitePath, options] = revealRegisteredSite.calls[0];
	assert.equal(sitePath, SITE);
	assert.deepEqual(options.sites, [SITE]);
	assert.equal(typeof options.reveal, 'function');
	assert.equal(typeof options.onRefused, 'function');
});

test('wp-debug:reveal refuses a path the registry does not hold, and logs it', async () => {
	const logEvent = spy();
	const main = loadMain({
		stubs: { './logging': { ...silentLogging()['./logging'], logEvent }, ...fakeSettingsStore({ sites: [SITE] }).stubs }
	});

	const result = await main.invoke('wp-debug:reveal', '/Users/dev/somewhere-else');

	assert.equal(result.ok, false);
	assert.deepEqual(main.calls.showItemInFolder, []);
	assert.equal(logEvent.calls.length, 1);
	assert.match(logEvent.calls[0][1], /refused to reveal the debug log for \/Users\/dev\/somewhere-else/);
});

// The path is what the panel displays, so a handler that started the tail but
// answered with a bare `true` would leave the line blank and Show in folder
// disabled, with nothing failing.
test('wp-debug:start answers with the log path', async () => {
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [SITE] }).stubs } });

	const started = await main.invoke('wp-debug:start', SITE);

	assert.equal(started.ok, true);
	assert.equal(started.filePath, path.join(SITE, 'build', 'wp-content', 'debug.log'));
});

// The file the tail reads, with the watchers it attaches and the streams it
// opens stood in for, so a watcher's event can be delivered with the file in
// whatever state the test says. A real fs.watch would make the order of the
// events the platform's business; here it is the test's.
function fakeTailedFile(logPath, size) {
	const file = { size, exists: true, watchers: [], ranges: [] };
	const stubs = {
		'fs': {
			existsSync: (p) => (p === logPath ? file.exists : fs.existsSync(p)),
			statSync: (p, ...rest) => {
				if (p !== logPath) return fs.statSync(p, ...rest);
				if (!file.exists) throw Object.assign(new Error(`ENOENT: ${logPath}`), { code: 'ENOENT' });
				return { size: file.size };
			},
			createReadStream: (p, range) => {
				if (p !== logPath) return fs.createReadStream(p, range);
				file.ranges.push(range);
				const stream = new EventEmitter();
				setImmediate(() => {
					stream.emit('data', Buffer.alloc(range.end - range.start + 1, 'x'));
					stream.emit('end');
				});
				return stream;
			},
			watch: (p, listener) => {
				const watcher = { path: p, listener, closed: false, close() { this.closed = true; } };
				file.watchers.push(watcher);
				return watcher;
			}
		}
	};
	// The one watcher still open on a path, which is where the next event goes.
	const watcherOn = (p) => file.watchers.filter((w) => w.path === p && !w.closed);
	return { file, stubs, watcherOn };
}

const toldOf = (event) => event.sent.filter((s) => s.channel === 'wp:debug-log:data').map((s) => s.payload);
const bytesTold = (event) => toldOf(event).filter((p) => !p.backlog || !p.data.startsWith('——')).reduce((n, p) => n + p.data.length, 0);
const turn = () => new Promise((resolve) => setImmediate(resolve));

// An editor saving debug.log writes a new file at the old path, and the watcher
// on the old one reports 'rename' with the file still there. The lines it
// already had were shown once; only what the save added is news. Replaying the
// file from the start showed every line twice and counted them all as unseen.
test('wp-debug:start carries a debug.log replaced under the tail on from where it stopped, not from its start', async () => {
	const logPath = path.join(SITE, 'build', 'wp-content', 'debug.log');
	const { file, stubs, watcherOn } = fakeTailedFile(logPath, 20);
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [SITE] }).stubs, ...stubs } });
	const event = createIpcEvent();

	await main.invokeWith('wp-debug:start', event, SITE);
	await turn();
	assert.deepEqual(file.ranges, [{ start: 0, end: 19 }], 'the file as found is replayed whole, to the size it had');
	assert.equal(watcherOn(logPath).length, 1);

	// Saved over with one more line, which is what the watcher on the old file
	// sees as a rename.
	file.size = 27;
	const [before] = watcherOn(logPath);
	before.listener('rename');
	await turn();

	assert.deepEqual(file.ranges.at(-1), { start: 20, end: 26 }, 'the replaced file was read from its start again');
	assert.equal(bytesTold(event), 27, 'a byte of the file was told twice');
	assert.equal(before.closed, true, 'the watcher on the old file was left open');
	assert.equal(watcherOn(logPath).length, 1, 'the new file is not watched, or is watched twice');
	// And what the new file's lines are: news, without the line that says an
	// earlier run ends, which was said once under the replay.
	const told = toldOf(event);
	assert.equal(told.at(-1).backlog, false);
	assert.equal(told.filter((p) => p.backlog && p.data.startsWith('——')).length, 1);

	// Saved again without a change: nothing to show.
	watcherOn(logPath)[0].listener('rename');
	await turn();
	assert.equal(file.ranges.length, 2, 'an unchanged file was read again');
	assert.equal(bytesTold(event), 27);
});

// `grunt clean` removes the file; what appears at the path later is a new file,
// read whole — the earlier offset would skip its first lines. The new file is
// longer than the old one on purpose: a shorter one is read from its start by
// either rule, and the test would be green without the offset being forgotten.
test('wp-debug:start reads a debug.log removed under the tail whole when a file comes back', async () => {
	const logPath = path.join(SITE, 'build', 'wp-content', 'debug.log');
	const { file, stubs, watcherOn } = fakeTailedFile(logPath, 20);
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({ sites: [SITE] }).stubs, ...stubs } });
	const event = createIpcEvent();

	await main.invokeWith('wp-debug:start', event, SITE);
	await turn();

	file.exists = false;
	watcherOn(logPath)[0].listener('rename');
	await turn();
	assert.equal(watcherOn(logPath).length, 0, 'a file that is gone is still watched');
	assert.equal(watcherOn(path.dirname(logPath)).length, 1, 'the folder is not watched for the file to come back');
	assert.equal(file.ranges.length, 1, 'a file that is gone was read');

	file.exists = true;
	file.size = 25;
	watcherOn(path.dirname(logPath))[0].listener('rename', 'debug.log');
	await turn();

	assert.deepEqual(file.ranges.at(-1), { start: 0, end: 24 }, 'the new file was read from the old offset');
	assert.equal(toldOf(event).at(-1).backlog, false, 'the new file\'s lines were told as an earlier run\'s');
	assert.equal(watcherOn(logPath).length, 1);
	assert.equal(watcherOn(path.dirname(logPath)).length, 0, 'the folder is still watched with the file back');
});

// --- opening a pull request (#167) ---------------------------------------

// Sign-in is two-legged: the handler returns as soon as there is a code to
// show, and the outcome of the wait arrives on an event. `settle` gives the
// background poll the turns it needs, since nothing the handler returns is tied
// to it.
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeGithubAuth({ login = 'contributor', token = 'gho_test' } = {}) {
	return {
		getClientId: () => 'Ov23liTEST',
		requestDeviceCode: spy(async () => ({
			ok: true,
			userCode: 'WDJB-MJHT',
			verificationUri: 'https://github.com/login/device',
			deviceCode: 'dev-code',
			interval: 5,
			expiresAt: 1
		})),
		pollForToken: spy(async () => ({ ok: true, token })),
		fetchViewer: spy(async () => ({ ok: true, login }))
	};
}

test('github:sign-in asks github-auth for a code, then for the token and the account', async () => {
	const auth = fakeGithubAuth();
	const main = loadMain({ stubs: { ...silentLogging(), './github-auth.cjs': auth } });
	const event = createIpcEvent();

	const started = await main.invokeWith('github:sign-in', event);
	assert.equal(started.ok, true);
	assert.equal(started.userCode, 'WDJB-MJHT');
	assert.equal(started.verificationUri, 'https://github.com/login/device');
	// The token is what the whole design is about: it must not be on the way
	// back to the renderer, only the code the contributor types.
	assert.equal(JSON.stringify(started).includes('gho_test'), false);

	await settle();
	await settle();

	assert.equal(auth.requestDeviceCode.calls.length, 1);
	assert.equal(auth.pollForToken.calls.length, 1);
	assert.equal(auth.pollForToken.calls[0][0].deviceCode, 'dev-code');
	assert.deepEqual(auth.fetchViewer.calls, [['gho_test']]);
	assert.deepEqual(event.sent, [{ channel: 'github:sign-in:done', payload: { ok: true, login: 'contributor' } }]);
});

test('github:account reports the login the sign-in produced, and forgets it on sign-out', async () => {
	const auth = fakeGithubAuth({ login: 'janedoe' });
	const main = loadMain({ stubs: { ...silentLogging(), './github-auth.cjs': auth } });

	// testMode null is the load-bearing half: it is what keeps the test-mode
	// badge off a real contributor's screen in a shipped build.
	assert.deepEqual(await main.invoke('github:account'), { ok: true, login: null, configured: true, testMode: null });

	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	assert.equal((await main.invoke('github:account')).login, 'janedoe');
	await main.invoke('github:sign-out');
	assert.equal((await main.invoke('github:account')).login, null);
});

// The race the earlier shape had: the in-flight session became unreachable
// during fetchViewer, so Cancel in that window was a no-op and the contributor
// ended up signed in anyway. The fetchViewer here does not resolve until the
// cancel has landed.
test('github:sign-in-cancel during the account lookup wins: nothing is signed in', async () => {
	let releaseViewer;
	const auth = {
		...fakeGithubAuth(),
		fetchViewer: () => new Promise((resolve) => { releaseViewer = () => resolve({ ok: true, login: 'janedoe' }); })
	};
	const main = loadMain({ stubs: { ...silentLogging(), './github-auth.cjs': auth } });
	const event = createIpcEvent();

	await main.invokeWith('github:sign-in', event);
	// Let the poll resolve and the viewer lookup start.
	await settle();
	await settle();

	await main.invoke('github:sign-in-cancel');
	releaseViewer();
	await settle();

	assert.equal((await main.invoke('github:account')).login, null);
	// And the renderer heard nothing: a canceled sign-in has no outcome.
	assert.deepEqual(event.sent, []);
});

// The pull request and the .diff are two renderings of one walk, so they share
// a base — and on a ticket branch that base is the branch point, not HEAD.
// HEAD there is the parked WIP commit, against which the worktree matches: the
// pull request would have carried no files at all, and the commit it asked
// GitHub to build on would have been a commit GitHub has never seen.
test('github:open-pr builds on the branch point, not on the parked WIP commit (issues #108, #167)', async (t) => {
	const dir = adoptedRepo(t, 'ipc-wiring-pr-base-');
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // trunk\n');
	const bornAt = commitFiles(dir, ['wp-login.php'], 'trunk');

	// The ticket branch, with its work already parked as a WIP commit — the
	// state a contributor is in every time they come back to a ticket.
	gitOk(['checkout', '-b', 'ticket/62281', bornAt], dir);
	fs.writeFileSync(path.join(dir, 'wp-login.php'), '<?php // the contribution\n');
	commitFiles(dir, ['wp-login.php'], 'wip');

	const auth = fakeGithubAuth({ login: 'janedoe' });
	const openPullRequest = spy(async () => ({ ok: true, url: 'u', number: 9, branch: 'trac-62281', exactBase: true }));
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: {
			[dir]: {
				tracTicket: 62281,
				currentBranch: 'ticket/62281',
				branches: { 'ticket/62281': { tracTicket: 62281, baseOid: bornAt } }
			}
		},
		preferences: { wporgHandle: 'janedoe' }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./github-pr.cjs': { openPullRequest, buildPullRequestBody: () => 'BODY' }
		}
	});

	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	const result = await main.invoke('github:open-pr', dir, {});

	assert.equal(result.ok, true, result.error);
	const [args] = openPullRequest.calls[0];
	assert.equal(args.baseSha, bornAt, 'the parent has to be a commit upstream actually has');
	assert.deepEqual(args.files.map((f) => f.path), ['wp-login.php'], 'and the work has to be in it');
});

test('github:open-pr asks github-pr to open one, for the ticket this site is linked to', async (t) => {
	const dir = await fixtureRepo(t);
	const auth = fakeGithubAuth({ login: 'janedoe' });
	const openPullRequest = spy(async () => ({ ok: true, url: 'https://github.com/WordPress/wordpress-develop/pull/9', number: 9, branch: 'trac-62281', exactBase: true }));
	const buildPullRequestBody = spy(() => 'BODY');
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281 } },
		preferences: { wporgHandle: 'janedoe', contributionEvent: 'WordCamp Europe 2026' }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./github-pr.cjs': { openPullRequest, buildPullRequestBody }
		}
	});

	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	const result = await main.invoke('github:open-pr', dir, { title: 'Fix the thing', notes: 'What it does, and how to see it.' });

	assert.equal(result.ok, true);
	assert.equal(result.number, 9);
	assert.equal(openPullRequest.calls.length, 1);
	const [args] = openPullRequest.calls[0];
	assert.equal(args.token, 'gho_test');
	assert.equal(args.login, 'janedoe');
	assert.equal(args.title, 'Fix the thing');
	assert.equal(args.body, 'BODY');
	// The ticket comes from the site's stored metadata, not from the caller: the
	// renderer must not be able to file against a different one.
	assert.equal(args.ticketId, 62281);
	// The notes are the caller's to supply — unlike the ticket, the handle and
	// the event, which are read from stored state so the renderer cannot claim
	// a different contributor or a different ticket than this site's.
	assert.equal(buildPullRequestBody.calls.length, 1);
	const [bodyArgs] = buildPullRequestBody.calls[0];
	assert.deepEqual({ ...bodyArgs, project: undefined }, { ticketId: 62281, handle: 'janedoe', event: 'WordCamp Europe 2026', notes: 'What it does, and how to see it.', project: undefined });
	// The body line and the work item's URL come from the site's type (#251):
	// Core's is the Trac convention, unchanged.
	assert.equal(bodyArgs.project.bodyLine(62281, 'https://core.trac.wordpress.org/ticket/62281'), 'Trac ticket: https://core.trac.wordpress.org/ticket/62281');
	assert.equal(bodyArgs.project.workItemUrl, 'https://core.trac.wordpress.org/ticket/62281');
	// So does the repository the flow targets and the branch it pushes.
	assert.equal(args.project.id, 'core');
	assert.deepEqual(args.project.upstream, { owner: 'WordPress', repo: 'wordpress-develop', base: 'trunk' });
	assert.equal(args.project.pr.branchPrefix, 'trac-');
	// The changed file the fixture leaves in the working tree, in the shape the
	// tree API takes rather than as a diff.
	assert.deepEqual(args.files.map((f) => [f.path, f.kind]), [['text.txt', 'modify']]);
});

// A Gutenberg site (#251) reaches the same flow with its own repository, branch
// prefix, body line and fallback title. The refusal that stood here until the
// flow read the site's type is gone with it.
test('github:open-pr opens a Gutenberg site\'s pull request against WordPress/gutenberg, citing the issue (#251)', async (t) => {
	const dir = await fixtureRepo(t);
	const auth = fakeGithubAuth({ login: 'janedoe' });
	const openPullRequest = spy(async () => ({ ok: true, url: 'https://github.com/WordPress/gutenberg/pull/9', number: 9, branch: 'fix/issue-71234', exactBase: true }));
	const buildPullRequestBody = spy(() => 'BODY');
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { projectType: 'gutenberg', tracTicket: 71234 } } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./github-pr.cjs': { openPullRequest, buildPullRequestBody }
		}
	});
	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	const result = await main.invoke('github:open-pr', dir, {});

	assert.equal(result.ok, true);
	const [args] = openPullRequest.calls[0];
	assert.equal(args.ticketId, 71234);
	// An empty title falls back to the work item's own noun, the same string
	// the card's hint promises.
	assert.equal(args.title, 'Issue #71234');
	assert.deepEqual(args.project.upstream, { owner: 'WordPress', repo: 'gutenberg', base: 'trunk' });
	assert.equal(args.project.pr.branchPrefix, 'fix/issue-');
	const [bodyArgs] = buildPullRequestBody.calls[0];
	assert.equal(bodyArgs.project.bodyLine(71234, bodyArgs.project.workItemUrl), 'Fixes #71234');
	assert.equal(bodyArgs.project.workItemUrl, 'https://github.com/WordPress/gutenberg/issues/71234');
});

test('github:open-pr refuses before it reaches GitHub when nothing is signed in, or no ticket is linked', async (t) => {
	const dir = await fixtureRepo(t);
	const openPullRequest = spy(async () => ({ ok: true }));
	const auth = fakeGithubAuth();
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./github-pr.cjs': { openPullRequest, buildPullRequestBody: () => '' }
		}
	});

	assert.equal((await main.invoke('github:open-pr', dir, {})).reason, 'unauthorized');

	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	const refused = await main.invoke('github:open-pr', dir, {});
	assert.equal(refused.reason, 'no-ticket');
	assert.match(refused.error, /Trac ticket/);
	assert.deepEqual(openPullRequest.calls, []);
});

// The refusal names the work item the site actually takes (#251).
test('github:open-pr names a GitHub issue when a Gutenberg site has none linked', async (t) => {
	const dir = await fixtureRepo(t);
	const openPullRequest = spy(async () => ({ ok: true }));
	const auth = fakeGithubAuth();
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { projectType: 'gutenberg' } } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./github-pr.cjs': { openPullRequest, buildPullRequestBody: () => '' }
		}
	});
	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	const result = await main.invoke('github:open-pr', dir, {});
	assert.equal(result.reason, 'no-ticket');
	assert.match(result.error, /GitHub issue/);
	assert.deepEqual(openPullRequest.calls, []);
});

test('github:open-pr refuses another author\'s applied patch before it reaches GitHub (#328)', async (t) => {
	const dir = await fixtureRepo(t);
	const auth = fakeGithubAuth({ login: 'janedoe' });
	const openPullRequest = spy(async () => ({ ok: true }));
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, appliedPatch: { label: 'PR #6717', text: 'STORED' } } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./github-pr.cjs': { openPullRequest, buildPullRequestBody: () => '' }
		}
	});

	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	const result = await main.invoke('github:open-pr', dir, {});

	assert.deepEqual(result, {
		ok: false,
		reason: 'applied-patch',
		error: 'PR #6717 is applied. Revert it before submitting this checkout as your own work.',
		stage: 'ownership'
	});
	assert.deepEqual(openPullRequest.calls, []);
});

test('github:open-pr forgets a revoked authorization rather than keep offering it', async (t) => {
	const dir = await fixtureRepo(t);
	const auth = fakeGithubAuth();
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { tracTicket: 1 } } });
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./github-pr.cjs': {
				openPullRequest: async () => ({ ok: false, reason: 'unauthorized', error: 'gone', stage: 'forking' }),
				buildPullRequestBody: () => ''
			}
		}
	});

	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();
	assert.notEqual((await main.invoke('github:account')).login, null);

	await main.invoke('github:open-pr', dir, {});

	assert.equal((await main.invoke('github:account')).login, null);
});

// --- the harness's own guard ---------------------------------------------

// Requiring the real `electron` package is not a harmless fallback: its
// index.js resolves the binary path at module scope and spawns the installer
// when it is missing. On a cold checkout that means a download starting from
// this file while tests/unit/electron-node-version.test.cjs is spawning the binary out
// of the same dist directory — node --test runs files concurrently — which
// leaves a half-written framework and fails that test, not this one. It is also
// invisible locally, where the binary is already there.
//
// Two holes this closes, both of which reached the package on a cold checkout:
// stubs are built by merging over the real module, so stubbing src/logging.js
// means requiring it and it requires `electron` — that require has to happen
// with the hook already installed. And a handler that reaches the real
// `getStore()` starts `import('electron-store')`, which imports `electron`
// through the ESM loader, where `Module._load` does not apply and no hook can
// help. That is what src/settings-store.js is a seam for: a test whose handler
// touches the store stubs it (fakeSettingsStore above), and the rest stop short.
test('the harness never loads the real electron package', () => {
	loadMain({ stubs: silentLogging() });

	const loaded = Object.keys(require.cache)
		.filter((file) => file.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`));

	assert.deepEqual(loaded, [], 'the real electron package was required; the stub did not cover this path');
});

// --- wpct:// links -> src/deep-link.cjs ----------------------------------
//
// Not an IPC channel but the same gap: the address arrives on an app lifecycle
// event, and an event handler that stops asking deep-link.cjs would leave the
// module's own suite green while the app answers whatever a web page sends it.

test('open-url asks deep-link whether the address is a ticket (#464)', async () => {
	const handleDeepLink = spy(() => false);
	const main = loadMain({ stubs: { ...silentLogging(), './deep-link.cjs': { handleDeepLink } } });
	const event = { preventDefault: spy() };

	await main.emitAppEvent('open-url', event, 'wpct://ticket/62281');

	assert.equal(handleDeepLink.calls.length, 1, 'the macOS intake no longer reaches the parser');
	assert.equal(handleDeepLink.calls[0][0], 'wpct://ticket/62281');
	// Without this the OS keeps its default handling of the address as well.
	assert.equal(event.preventDefault.calls.length, 1);
});

test('second-instance reads the address out of argv and asks the same module (#464)', async () => {
	const handleDeepLink = spy(() => false);
	const main = loadMain({ stubs: { ...silentLogging(), './deep-link.cjs': { handleDeepLink } } });

	// Windows and Linux: the address is one argument among the second process's
	// own. pickDeepLinkArg is the real one — only the parser is stubbed.
	await main.emitAppEvent('second-instance', {}, ['C:\\app.exe', '--no-sandbox', 'wpct://ticket/62281']);

	assert.equal(handleDeepLink.calls.length, 1);
	assert.equal(handleDeepLink.calls[0][0], 'wpct://ticket/62281');
});

test('a second instance with no address still only focuses the window (#464)', async () => {
	const handleDeepLink = spy(() => false);
	const main = loadMain({ stubs: { ...silentLogging(), './deep-link.cjs': { handleDeepLink } } });

	await main.emitAppEvent('second-instance', {}, ['C:\\app.exe', '--no-sandbox']);

	assert.equal(handleDeepLink.calls.length, 0, 'nothing to parse is not something to parse');
});

test('a ticket with no window open opens one, and reaches its page only once that page subscribes (#464)', async () => {
	// The cold-start path end to end, through the real parser and the real
	// queue. Nothing is stubbed but the logging: what this asserts is that a
	// link with no window creates one (only child windows exist is the same
	// case), that nothing is sent into a page that has not subscribed, and that
	// `deep-link:ready` is what releases it.
	const main = loadMain({ stubs: silentLogging() });

	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281');

	assert.equal(main.windows.length, 1, 'a link with no window open must open one');
	assert.deepEqual(main.windows[0].sent, [], 'and must not send into a page that has not subscribed');

	assert.equal(await main.invoke('deep-link:ready'), true);
	assert.deepEqual(main.windows[0].sent, [{ channel: 'deep-link:ticket', payload: { ticket: 62281 } }]);
});

test('a frame loading inside the page does not stop a ticket reaching it, and a new page holds one until it subscribes', async () => {
	// The page forgets who is listening only when the window gets a new page.
	// An HTML mail is shown in a frame, and its load used to count: every
	// link after it was held for a subscription that never came again.
	const main = loadMain({ stubs: silentLogging() });
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281');
	const [win] = main.windows;
	await main.invoke('deep-link:ready');
	const tickets = () => win.sent.filter(({ channel }) => channel === 'deep-link:ticket').map(({ payload }) => payload.ticket);
	assert.deepEqual(tickets(), [62281]);

	for (const listener of win.webContentsListeners.get('did-start-loading') || []) listener({});
	for (const listener of win.webContentsListeners.get('did-start-navigation') || []) listener({ url: 'about:srcdoc', isMainFrame: false, isSameDocument: false });
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62282');
	assert.deepEqual(tickets(), [62281, 62282], 'the page is still there, and is sent the ticket at once');

	// The window's own frame going to another document is a new page.
	win.emitNavigation('did-start-navigation', win.url);
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62283');
	assert.deepEqual(tickets(), [62281, 62282], 'held for the page that follows');
	await main.invoke('deep-link:ready');
	assert.deepEqual(tickets(), [62281, 62282, 62283]);
});

test('the main window is sized from the primary screen\'s work area, with a minimum (#555)', async () => {
	// The arithmetic is window-size.cjs's, with its own suite. This is that
	// `createWindow` asks the screen and gives the window what comes back: the
	// stub's screen is smaller than the 1280×800 the shell is designed for, so
	// a window opened at the defaults, or at the old fixed size, fails here.
	const main = loadMain({ stubs: silentLogging() });

	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281');

	assert.equal(main.windows.length, 1);
	const { width, height, minWidth, minHeight } = main.windows[0].options;
	assert.deepEqual({ width, height, minWidth, minHeight }, { width: 1100, height: 720, minWidth: 800, minHeight: 600 });
});

test('a refused address opens no window and sends nothing (#464)', async () => {
	// The other half of "nothing happens until the address parses": any page can
	// navigate to this scheme, so an address that is not a ticket must not even
	// bring the app forward.
	const main = loadMain({ stubs: silentLogging() });

	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://evil/1');
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281/../9');

	assert.equal(main.windows.length, 0);
	assert.equal(await main.invoke('deep-link:ready'), true);
	assert.equal(main.windows.length, 0, 'and nothing was queued to open one later');
});

test('a send that does not land keeps the ticket for the next page (#464)', async () => {
	// The queue forgets a ticket only once the send returns. Asserted here and
	// not only in the queue's own suite, because what makes it matter is this
	// wiring: main catches the throw, and the ticket has to survive it.
	const main = loadMain({ stubs: silentLogging() });
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281');

	const win = main.windows[0];
	win.webContents.send = () => { throw new Error('window is gone'); };
	assert.equal(await main.invoke('deep-link:ready'), true, 'a failed send must not throw out of the handler');

	const sent = [];
	win.webContents.send = (channel, payload) => { sent.push({ channel, payload }); };
	await main.invoke('deep-link:ready');
	assert.deepEqual(sent, [{ channel: 'deep-link:ticket', payload: { ticket: 62281 } }], 'the ticket must survive a send that did not land');
});

test('a destroyed window is not sent a ticket, and does not consume one (#464)', async () => {
	const main = loadMain({ stubs: silentLogging() });
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281');

	const first = main.windows[0];
	first.isDestroyed = () => true;
	await main.invoke('deep-link:ready');
	assert.deepEqual(first.sent, []);

	// macOS: the app lives on without a window, and the next link reopens one.
	await main.emitAppEvent('open-url', { preventDefault: spy() }, 'wpct://ticket/62281');
	assert.equal(main.windows.length, 2, 'a destroyed window must not count as a window');
	await main.invoke('deep-link:ready');
	assert.deepEqual(main.windows[1].sent, [{ channel: 'deep-link:ticket', payload: { ticket: 62281 } }]);
});

test('a second instance with an address delivers it, without one it only shows the window (#464)', async () => {
	// Windows and Linux: the address is one argument among the second process's
	// own, and a launch with no address is a request for the window that exists.
	const main = loadMain({ stubs: silentLogging() });

	await main.emitAppEvent('second-instance', {}, ['C:\\app.exe', '--no-sandbox', 'wpct://ticket/49215']);
	assert.equal(main.windows.length, 1);
	await main.invoke('deep-link:ready');
	assert.deepEqual(main.windows[0].sent, [{ channel: 'deep-link:ticket', payload: { ticket: 49215 } }]);

	await main.emitAppEvent('second-instance', {}, ['C:\\app.exe']);
	assert.equal(main.windows.length, 1, 'no address is not a reason for another window');
	assert.deepEqual(main.windows[0].sent.length, 1, 'and nothing more to deliver');
});

test('i18n:locale asks i18n.cjs for the catalog of the OS languages, then of the one Electron reports', async () => {
	const resolveCatalog = spy(async () => ({ locale: 'es-MX', messages: { 'No sites yet.': ['Aún no hay sitios.'] } }));
	// With no language set in the settings (#559), the OS's are asked.
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore().stubs, './i18n.cjs': { resolveCatalog } } });
	// Chromium folds Spanish (Mexico) into es-419; the OS list does not (#584).
	main.electron.app.getPreferredSystemLanguages = () => ['es-MX', 'en-US'];
	main.electron.app.getLocale = () => 'es-419';

	const reply = await main.invoke('i18n:locale');

	assert.equal(resolveCatalog.calls.length, 1);
	const [locales, dir, log] = resolveCatalog.calls[0];
	assert.deepEqual(locales, ['es-MX', 'en-US', 'es-419']);
	assert.equal(dir, path.join(SRC_DIR, 'languages'));
	// A catalog it skips is reported to the app log, not dropped.
	assert.equal(typeof log, 'function');
	assert.deepEqual(reply, { locale: 'es-MX', data: { 'No sites yet.': ['Aún no hay sitios.'] } });
});

test('i18n:locale takes --lang in place of the OS languages, unfolded', async () => {
	const resolveCatalog = spy(async () => null);
	const main = loadMain({ stubs: { ...silentLogging(), './i18n.cjs': { resolveCatalog } } });
	main.electron.app.commandLine.getSwitchValue = (name) => (name === 'lang' ? 'es-MX' : '');
	main.electron.app.getPreferredSystemLanguages = () => ['de-DE'];

	assert.deepEqual(await main.invoke('i18n:locale'), { locale: 'en', data: null });
	assert.deepEqual(resolveCatalog.calls[0][0], ['es-MX']);
});

test('i18n:locale puts the language set in the settings before the OS languages, and --lang in place of both (#559)', async () => {
	const resolveCatalog = spy(async () => null);
	const main = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore({ preferences: { locale: 'de' } }).stubs, './i18n.cjs': { resolveCatalog, languageChoices: () => [] } }
	});
	main.electron.app.getPreferredSystemLanguages = () => ['fr-FR'];

	assert.deepEqual(await main.invoke('i18n:locale'), { locale: 'en', data: null });
	// Before and not instead: a chosen language whose catalog a release has
	// dropped falls back to the OS's language, not to English.
	assert.deepEqual(resolveCatalog.calls[0][0], ['de', 'fr-FR', 'en-GB']);

	const flagged = loadMain({
		stubs: { ...silentLogging(), ...fakeSettingsStore({ preferences: { locale: 'de' } }).stubs, './i18n.cjs': { resolveCatalog, languageChoices: () => [] } }
	});
	flagged.electron.app.commandLine.getSwitchValue = (name) => (name === 'lang' ? 'es-MX' : '');
	await flagged.invoke('i18n:locale');
	assert.deepEqual(resolveCatalog.calls[1][0], ['es-MX']);
});

test('i18n:locale counts a store it cannot read as no language chosen, and the app still opens (#559)', async () => {
	const resolveCatalog = spy(async () => null);
	const logError = spy();
	const main = loadMain({
		stubs: {
			...silentLogging(),
			'./logging': { ...silentLogging()['./logging'], logError },
			'./settings-store': { getStore: async () => { throw new Error('settings.json is not JSON'); } },
			'./i18n.cjs': { resolveCatalog, languageChoices: () => [] }
		}
	});
	main.electron.app.getPreferredSystemLanguages = () => ['fr-FR'];

	assert.deepEqual(await main.invoke('i18n:locale'), { locale: 'en', data: null });
	assert.deepEqual(resolveCatalog.calls[0][0], ['fr-FR', 'en-GB']);
	assert.equal(logError.calls.length, 1);
	assert.match(logError.calls[0][1], /settings\.json is not JSON/);
});

test('i18n:locale takes the pseudo-locale from the settings as from --lang (#559)', async () => {
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore({ preferences: { locale: 'en-XA' } }).stubs } });
	assert.deepEqual(await main.invoke('i18n:locale'), { locale: 'en-XA', data: null });
});

test('i18n:languages lists what the catalog directory holds through i18n.cjs, once (#559)', async () => {
	const languageChoices = spy(() => [{ tag: 'en', label: 'English' }]);
	const main = loadMain({ stubs: { ...silentLogging(), './i18n.cjs': { resolveCatalog: async () => null, languageChoices } } });

	assert.deepEqual(await main.invoke('i18n:languages'), { ok: true, languages: [{ tag: 'en', label: 'English' }] });
	await main.invoke('i18n:languages');
	assert.equal(languageChoices.calls.length, 1);
	// The names of the directory the app ships its catalogs in.
	assert.ok(languageChoices.calls[0][0].includes('README.md'));
});

test('settings:set keeps a language the build has, and refuses one it has not (#559)', async () => {
	const settings = fakeSettingsStore();
	const main = loadMain({
		stubs: { ...silentLogging(), ...settings.stubs, './i18n.cjs': { resolveCatalog: async () => null, languageChoices: () => [{ tag: 'de', label: 'Deutsch' }, { tag: 'en', label: 'English' }] } }
	});

	assert.deepEqual(await main.invoke('settings:set', 'locale', 'de'), { ok: true, settings: { locale: 'de', phpVersion: '8.3', wpDebug: true, scriptDebug: true, xdebug: false, autoStartServer: false, autoStartWatch: false, quitBehavior: 'stop', theme: 'system', customBackground: '#fcfcfc', customPrimary: '#3858e9', newSiteLocation: null, toolAccess: false, editor: null } });
	assert.equal((await main.invoke('settings:set', 'locale', 'fr')).ok, false);
	assert.equal(settings.values.preferences.locale, 'de');
	assert.deepEqual(await main.invoke('settings:set', 'locale', null), { ok: true, settings: { locale: null, phpVersion: '8.3', wpDebug: true, scriptDebug: true, xdebug: false, autoStartServer: false, autoStartWatch: false, quitBehavior: 'stop', theme: 'system', customBackground: '#fcfcfc', customPrimary: '#3858e9', newSiteLocation: null, toolAccess: false, editor: null } });
});

test('app:relaunch relaunches through a quit, so the child sweep runs, without the launch\'s link or --lang (#559)', async (t) => {
	const main = loadMain({ stubs: silentLogging() });
	const argv = process.argv;
	process.argv = ['/app/electron', '--no-sandbox', 'wpct://ticket/62281', '--lang=en-XA', '--inspect'];
	t.after(() => { process.argv = argv; });

	assert.deepEqual(await main.invoke('app:relaunch'), { ok: true });
	// A cold start's address is not a second request for its ticket, and the
	// switch would outrank the language just chosen.
	assert.deepEqual(main.calls.relaunch, [{ args: ['--no-sandbox', '--inspect'] }]);
	assert.deepEqual(main.calls.quit, [true]);
});

test('app:relaunch starts the new instance from the AppImage on Linux, where the mounted one is gone once this quits (#559)', async (t) => {
	const main = loadMain({ stubs: silentLogging() });
	const had = process.env.APPIMAGE;
	process.env.APPIMAGE = '/home/jane/Downloads/WordPress-Contributor-Toolkit.AppImage';
	t.after(() => { if (had === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = had; });

	await main.invoke('app:relaunch');
	assert.equal(main.calls.relaunch[0].execPath, '/home/jane/Downloads/WordPress-Contributor-Toolkit.AppImage');
});

test('i18n:locale takes the pseudo-locale from --lang, which Chromium does not report', async () => {
	const resolveCatalog = spy(async () => null);
	const main = loadMain({ stubs: { ...silentLogging(), './i18n.cjs': { resolveCatalog } } });
	main.electron.app.commandLine.getSwitchValue = (name) => (name === 'lang' ? 'en-XA' : '');

	assert.deepEqual(await main.invoke('i18n:locale'), { locale: 'en-XA', data: null });
});

test('main applies the locale reply the window gets, once resolved, before it builds the menu and the window', async () => {
	const resolveCatalog = spy(async () => ({ locale: 'de', messages: { 'Open App Log': ['App-Protokoll öffnen'] } }));
	// What had been built when main applied the locale. The ready path runs on
	// a later turn than loadMain, so `main` is assigned by then.
	const applied = [];
	const applyLocale = spy((reply) => {
		applied.push({ menus: main.calls.applicationMenu.length, windows: main.windows.length });
		return reply.locale;
	});
	const main = loadMain({
		ready: true,
		stubs: { ...silentLogging(), ...fakeSettingsStore().stubs, './i18n.cjs': { resolveCatalog }, './renderer/locale-setup.cjs': { applyLocale } }
	});
	for (let i = 0; i < 50 && main.windows.length === 0; i++) await new Promise(setImmediate);

	assert.deepEqual(applied, [{ menus: 0, windows: 0 }]);
	assert.equal(main.calls.applicationMenu.length, 1);
	assert.equal(main.windows.length, 1);
	const [reply, deps] = applyLocale.calls[0];
	assert.equal(typeof deps.setLocaleData, 'function');
	assert.equal(typeof deps.addFilter, 'function');
	// The window's reply is the one main applied, and the catalog was read
	// once for both.
	assert.equal(await main.invoke('i18n:locale'), reply);
	assert.deepEqual(reply, { locale: 'de', data: { 'Open App Log': ['App-Protokoll öffnen'] } });
	assert.equal(resolveCatalog.calls.length, 1);
});

// --- coverage guard ------------------------------------------------------

// Channels whose wiring is asserted above.
const WIRED = new Set([
	'i18n:locale',
	'git:preview-pr',
	'git:checkout-pr',
	'git:leave-pr',
	'url:open',
	'git:worktree-dirty',
	'git:unsubmitted-work',
	'git:discard-changes',
	'git:discard-to-base',
	'git:revert-file',
	'git:update-trunk',
	'git:get-patch',
	'git:save-patch',
	'sites:add',
	'sites:delete',
	'site:status',
	'npm:install',
	'npm:run-script',
	'npm:kill',
	'playground:start',
	'playground:stop',
	'playground-web:start',
	'playground-web:stop',
	'sites:set-ticket',
	'branches:list',
	'branches:switch',
	'branches:rebase',
	'branches:delete',
	'git:preview-patch',
	'git:apply-patch',
	'git:list-ticket-patches',
	'github:is-pull-request',
	'trac:fetch-attachment',
	'trac:list-attachments',
	'editor:list',
	'editor:open',
	'dir:show',
	'wordpress:setup',
	'wp-debug:clear',
	'wp-debug:reveal',
	'provenance:set-handle',
	'provenance:set-event',
	'settings:get',
	'settings:set',
	'control:command',
	'control:ready',
	'control:reply',
	'sites:resume',
	'i18n:languages',
	'github:account',
	'github:sign-in',
	'github:open-pr'
]);

// Channels with no module to reach: they read or write electron-store, drive a
// dialog, or look at a path. Logging calls do not count as delegation — nothing
// branches on them. A channel here is a claim that there is no module call to
// delete.
const NO_DELEGATION = new Map([
	['deep-link:ready', 'flushes a ticket main queued for the renderer; the parse it depends on is wired above, on open-url and second-instance'],
	['sites:mark-update-complete', 'electron-store write'],
	['trac:cached-attachments', 'electron-store read'],
	['sites:get', 'electron-store read'],
	['sites:getAll', 'electron-store read'],
	['sites:set-skip-init', 'electron-store write'],
	['sites:mark-initialized', 'electron-store write'],
	['sites:set-label', 'electron-store write'],
	['dialog:choose-dir', 'opens the directory dialog'],
	['dialog:choose-patch-file', 'opens the file-open dialog and reads the chosen file'],
	['playground-web:available', 'checks a path on disk'],
	['playground:php-versions', 'reads the list the bundled Playground publishes; asserted with settings:set above'],
	['provenance:get', 'electron-store read'],
	['smtp:get', 'electron-store read'],
	['smtp:clear', 'electron-store write'],
	['smtp:start', 'starts the in-process SMTP server'],
	['smtp:stop', 'stops the in-process SMTP server'],
	['wp-debug:start', 'tails a file'],
	['wp-debug:stop', 'stops a tail'],
	['github:sign-out', 'clears the in-memory token; asserted through github:account above'],
	['github:sign-in-cancel', 'sets a flag the in-flight poll reads'],
	['app:relaunch', 'relaunches the app; asserted directly above']
]);

// There used to be a third list here, UNWIRED_INVARIANTS: the Playground and
// kill handlers, which held the spawn and kill invariants inline instead of
// reaching a module, so deleting `detached:` from playground:start left this
// suite green. #146 routed them through buildChildEnv and killChildTree, and the
// options no module owns are asserted directly by
// assertCrossPlatformSpawnOptions — so they are ordinary WIRED entries now. If
// another handler ever earns that list back, it belongs here, named, rather than
// folded into NO_DELEGATION.

// Channels that do delegate, but whose call sits behind something this harness
// cannot stand in for yet. Each one is a known hole, not an oversight.
const NOT_REACHABLE = new Map([]);

const CLASSIFIED = [...WIRED, ...NO_DELEGATION.keys(), ...NOT_REACHABLE.keys()];

test('every IPC channel is classified: wired, or explicitly not', () => {
	const main = loadMain({ stubs: silentLogging() });
	const registered = main.channels();

	const unclassified = registered.filter((channel) => !CLASSIFIED.includes(channel));
	assert.deepEqual(
		unclassified,
		[],
		`New IPC handler(s) with no wiring test. Add a test above and list the channel in WIRED, ` +
		`or record why there is nothing to wire in NO_DELEGATION / NOT_REACHABLE.`
	);

	// A one-way channel is a handler too, and would otherwise arrive invisible to
	// this guard. There are none today; the day there is one, it gets classified
	// like everything else.
	assert.deepEqual([...main.oneWay.keys()], [], 'ipcMain.on channels are not covered by this guard yet');

	// The other direction: a channel that was renamed or removed must not leave a
	// stale entry behind, claiming coverage nothing provides any more.
	const stale = CLASSIFIED.filter((channel) => !registered.includes(channel));
	assert.deepEqual(stale, [], 'Classified channels that main.js no longer registers');
});
// --- the applied patch as a layer, measured not remembered (#306) ---------
//
// `revertable` used to mean "we kept the text". It now means what the banner
// asks: can this layer still be lifted out of *this* checkout, right now. That
// is a fact about the tree, so these run against a real repo — a stub would
// mock the very thing under test.

// The parked ticket with LOGIN_DIFF applied on top of it, plus the record the
// app writes when it applies one. `content` is what ends up in the file, so a
// test can hand-edit over the patch's own line and ask again.
async function ticketWithAppliedPatch(t, content) {
	const { dir, baseOid, workFile } = await parkedTicketRepo(t, { workFile: 'src/wp-login.php' });
	fs.writeFileSync(path.join(dir, workFile), content);
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: {
			[dir]: {
				tracTicket: 62281,
				branches: {
					'ticket/62281': {
						tracTicket: 62281,
						baseOid,
						appliedPatch: {
							label: 'PR #123',
							appliedAt: '2026-08-12T10:00:00.000Z',
							files: ['src/wp-login.php'],
							text: LOGIN_DIFF
						}
					}
				}
			}
		}
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
	return { dir, main, settings, workFile };
}

const PATCH_APPLIED = '<?php // login\n// somebody else\'s change\n';
const EDITED_OVER = '<?php // login\n// my own version of it\n';

test('site:status: a freshly applied patch is reported as still removable (#306)', async (t) => {
	const { dir, main } = await ticketWithAppliedPatch(t, PATCH_APPLIED);

	const status = await main.invoke('site:status', dir);

	assert.equal(status.appliedPatch.label, 'PR #123');
	assert.equal(status.appliedPatch.kept, true);
	assert.equal(status.appliedPatch.revertable, true);
	assert.equal(status.appliedPatch.absorbed, undefined);
});

test('site:status does not diagnose patch contents during a routine status read (#306)', async (t) => {
	const { dir, main } = await ticketWithAppliedPatch(t, EDITED_OVER);

	const status = await main.invoke('site:status', dir);

	// Revert itself performs the expensive check and reports any overlap. A
	// routine status probe only says whether the text needed for that attempt was
	// kept; it must not synchronously read and diff the patch's files.
	assert.equal(status.appliedPatch.revertable, true);
	assert.equal(status.appliedPatch.kept, true);
	assert.equal(status.appliedPatch.absorbed, undefined);
});

// The slot frees on revert or on discarding to base, never because the stored
// patch stops fitting. The record survives as provenance.
test('site:status: an edited applied patch still holds the one-patch slot (#306)', async (t) => {
	const { dir, main } = await ticketWithAppliedPatch(t, EDITED_OVER);

	const status = await main.invoke('site:status', dir);
	assert.notEqual(status.appliedPatch, null, 'the record is provenance, not just an undo blob');

	// And the guard still refuses a second patch on its behalf.
	const event = createIpcEvent();
	const { applyId } = await main.invokeWith('git:apply-patch', event, dir, { patchText: LOGIN_DIFF, label: 'PR #456' });
	const done = await applyDone(event, applyId);
	assert.equal(done.ok, false);
	assert.match(done.error, /PR #123 is already applied/);
});

// A patch a trunk update reset away is no longer in the tree: its record is stale, and
// Revert has to stay on screen because pressing it is what clears it.
test('site:status: a patch the tree no longer holds keeps its Revert (#306)', async (t) => {
	const { dir, main } = await ticketWithAppliedPatch(t, '<?php // login\n// the ticket work\n');

	const status = await main.invoke('site:status', dir);

	assert.equal(status.appliedPatch.revertable, true);
	assert.equal(status.appliedPatch.absorbed, undefined);
});

// A status read must not write while it reports the stored layer.
test('site:status does not touch the checkout (#306)', async (t) => {
	const { dir, main, workFile } = await ticketWithAppliedPatch(t, EDITED_OVER);
	const before = fs.readFileSync(path.join(dir, workFile), 'utf8');

	await main.invoke('site:status', dir);

	assert.equal(fs.readFileSync(path.join(dir, workFile), 'utf8'), before);
});

// The other half of #306: the pre-apply warning names the files, and the
// renderer's attribution module decides which of them are the contributor's.
// The two have to agree on the same paths, which is what this pins.
test('git:preview-patch and the applied record agree on who owns a file (#306)', async (t) => {
	const { dir, main } = await ticketWithAppliedPatch(t, PATCH_APPLIED);

	const preview = await main.invoke('git:preview-patch', dir, LOGIN_DIFF);
	const status = await main.invoke('site:status', dir);

	assert.deepEqual(preview.conflicts, ['src/wp-login.php']);
	const attributed = attributeConflicts({ conflicts: preview.conflicts, appliedPatch: status.appliedPatch });
	assert.deepEqual(attributed.fromLayer, ['src/wp-login.php']);
	assert.deepEqual(attributed.yours, []);
});

// A status read deliberately does not inspect every line in the file. The copy
// therefore keeps the layer's provenance without excluding contributor edits.
test('git:preview-patch: a layer file may also contain contributor edits (#306)', async (t) => {
	const { dir, main } = await ticketWithAppliedPatch(t, EDITED_OVER);

	const preview = await main.invoke('git:preview-patch', dir, LOGIN_DIFF);
	const status = await main.invoke('site:status', dir);

	const attributed = attributeConflicts({ conflicts: preview.conflicts, appliedPatch: status.appliedPatch });
	assert.deepEqual(attributed.yours, []);
	assert.deepEqual(attributed.fromLayer, ['src/wp-login.php']);
	assert.ok(attributed.sentences.some((sentence) => /may also contain your own edits/.test(sentence)));
});

// --- a merge in progress -> src/git-read.cjs mergeInProgress (#352) ---------
//
// A merge, rebase, cherry-pick or three-way apply started outside the app
// leaves the index unmerged, and every forced checkout the app's writes run
// would erase it without a word. Every handler that would write the checkout
// refuses with the same shape legacySiteBlock uses, before it reaches the
// module that would do the writing. Reads, the patch export, opening a pull
// request and deleting a site or another ticket's branch are not behind it.

const MERGE_STATE = { kind: 'merge', paths: ['src/wp-login.php', 'src/doomed.php'] };

function mergeStubs(settings, extra = {}) {
	return {
		...silentLogging(),
		...settings.stubs,
		'./git-read.cjs': { mergeInProgress: async () => MERGE_STATE },
		...extra
	};
}

const refusesMerge = (result, label) => {
	assert.equal(result.ok, false, label);
	assert.equal(result.code, 'merge-in-progress', label);
	assert.deepEqual(result.paths, MERGE_STATE.paths, label);
	assert.match(result.error, /merge started outside the app is in progress/, label);
	assert.match(result.error, /src\/wp-login\.php and src\/doomed\.php/, `${label}: the files are named`);
	assert.match(result.error, /git merge --abort/, `${label}: the way out is named`);
};

test('the branch handlers refuse a checkout mid-merge before touching ticket-branches (#352)', async () => {
	const switchToBranch = spy(async () => ({ switched: true }));
	const resumeSwitch = spy(async () => ({ switched: true }));
	const deleteTicketBranch = spy(async () => ({ deleted: true }));
	const startTicketBranch = spy(async () => ({ started: true }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/61002': { baseOid: 'abc' }, 'ticket/59234': { baseOid: 'def' } }, currentBranch: 'ticket/61002', tracTicket: 61002 } }
	});
	const main = loadMain({
		stubs: mergeStubs(settings, { './ticket-branches': { switchToBranch, resumeSwitch, deleteTicketBranch, startTicketBranch, currentBranchName: async () => 'ticket/61002' } })
	});

	for (const [channel, ...args] of [
		['branches:switch', '/sites/wp', 'trunk'],
		['branches:delete', '/sites/wp', 'ticket/61002'],
		['sites:set-ticket', '/sites/wp', '59234'],
		['sites:set-ticket', '/sites/wp', '']
	]) {
		refusesMerge(await main.invoke(channel, ...args), channel);
	}
	assert.deepEqual(switchToBranch.calls, []);
	assert.deepEqual(resumeSwitch.calls, []);
	assert.deepEqual(deleteTicketBranch.calls, []);
	assert.deepEqual(startTicketBranch.calls, []);
	assert.equal(settings.values.siteMeta['/sites/wp'].tracTicket, 61002, 'the unlink path did not move the metadata');

	// Deleting a ticket that is not checked out touches no file, so it goes through.
	const other = await main.invoke('branches:delete', '/sites/wp', 'ticket/59234');
	assert.equal(other.ok, true);
	assert.deepEqual(deleteTicketBranch.calls.map(([, ref]) => ref), ['ticket/59234']);
});

test('the mid-merge refusal comes before the mid-switch retry, which is a forced checkout (#352)', async () => {
	const resumeSwitch = spy(async () => ({ switched: true }));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/61002': { baseOid: 'abc' } }, currentBranch: 'trunk', switchInProgress: { from: 'trunk', to: 'ticket/61002' } } }
	});
	const main = loadMain({ stubs: mergeStubs(settings, { './ticket-branches': { resumeSwitch, currentBranchName: async () => 'trunk' } }) });

	refusesMerge(await main.invoke('sites:set-ticket', '/sites/wp', '61002'), 'the retry');
	refusesMerge(await main.invoke('branches:switch', '/sites/wp', 'ticket/61002'), 'the retry through switch');
	assert.deepEqual(resumeSwitch.calls, []);
});

test('discarding refuses a checkout mid-merge before touching trunk-update (#352)', async () => {
	const discardChanges = spy(async () => {});
	const discardToBase = spy(async () => {});
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: { '/sites/wp': { branches: { 'ticket/61002': { baseOid: 'abc', appliedPatch: { label: 'p', text: 'X' } } }, currentBranch: 'ticket/61002', tracTicket: 61002 } }
	});
	const main = loadMain({ stubs: mergeStubs(settings, { './trunk-update': { discardChanges, discardToBase } }) });

	for (const channel of ['git:discard-changes', 'git:discard-to-base', 'git:revert-file']) {
		refusesMerge(await main.invoke(channel, '/sites/wp'), channel);
	}
	assert.deepEqual(discardChanges.calls, []);
	assert.deepEqual(discardToBase.calls, []);
	assert.equal(settings.values.siteMeta['/sites/wp'].branches['ticket/61002'].appliedPatch.text, 'X', 'nothing was discarded');
});

test('the trunk update refuses a checkout mid-merge on its done channel, before parking (#352)', async () => {
	const updateToLatestTrunk = spy(async () => ({}));
	const switchToBranch = spy(async () => ({ switched: true }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { tracTicket: 61002, currentBranch: 'ticket/61002', branches: { 'ticket/61002': { baseOid: 'abc' } } } } });
	const main = loadMain({
		stubs: mergeStubs(settings, { './trunk-update': { updateToLatestTrunk }, './ticket-branches': { switchToBranch, currentBranchName: async () => 'ticket/61002' } })
	});

	const event = createIpcEvent();
	const { updateId } = await main.invokeWith('git:update-trunk', event, '/sites/wp');
	const done = await waitForDone(event, 'git:update-trunk:done', 'updateId', updateId);

	refusesMerge(done, 'update');
	assert.deepEqual(updateToLatestTrunk.calls, []);
	assert.deepEqual(switchToBranch.calls, [], 'the ticket was not parked: parking commits the half-merged tree');
	assert.ok(event.sent.some((m) => m.channel === 'git:update-trunk:log' && /merge started outside the app/.test(m.payload.data)), 'the sentence reaches the terminal');
});

test('applying and reverting a patch refuse a checkout mid-merge before patch-apply (#352)', async () => {
	const applyPatchToDir = spy(async () => ({ ok: true, applied: [], skipped: [] }));
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': { appliedPatch: { label: 'first', text: 'X' } } } });
	const main = loadMain({ stubs: mergeStubs(settings, { './patch-apply': { applyPatchToDir } }) });

	for (const options of [{ patchText: 'P' }, { reverse: true }]) {
		const event = createIpcEvent();
		const { applyId } = await main.invokeWith('git:apply-patch', event, '/sites/wp', options);
		refusesMerge(await applyDone(event, applyId), JSON.stringify(options));
	}
	assert.deepEqual(applyPatchToDir.calls, []);
	assert.equal(settings.values.siteMeta['/sites/wp'].appliedPatch.text, 'X', 'the record was not touched');
});

test('branches:rebase refuses a checkout mid-merge (#352)', async () => {
	const rebaseOntoTrunk = spy(async () => ({ rebased: true, from: 'old', to: 'new', parked: false }));
	const settings = rebaseFixture();
	const main = loadMain({ stubs: mergeStubs(settings, { './ticket-branches': { rebaseOntoTrunk, currentBranchName: async () => 'ticket/61002' } }) });
	refusesMerge(await main.invoke('branches:rebase', '/sites/wp'), 'rebase');
	assert.deepEqual(rebaseOntoTrunk.calls, []);
});

test('site:status reports the merge in progress; a detector that fails reports none there but refuses the writes (#352)', async () => {
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {} } });
	const readTrunkInfo = async () => ({ trunkOid: 'x', trunkDate: 'd' });
	const reporting = loadMain({
		stubs: mergeStubs(settings, { './trunk-update': { readTrunkInfo }, './ticket-branches': { currentBranchName: async () => 'trunk' } })
	});
	assert.deepEqual((await reporting.invoke('site:status', '/sites/wp')).mergeInProgress, MERGE_STATE);

	const discardChanges = spy(async () => {});
	const failing = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./git-read.cjs': { mergeInProgress: async () => { throw new Error('git died'); } },
			'./trunk-update': { readTrunkInfo, discardChanges },
			'./ticket-branches': { currentBranchName: async () => 'trunk' }
		}
	});
	const status = await failing.invoke('site:status', '/sites/wp');
	assert.equal(status.mergeInProgress, null);
	assert.equal(status.trunkOid, 'x', 'the rest of the status is still answered');
	// Unlike a missing origin, a merge the read could not see would be erased
	// by the checkout that follows, so the write refuses rather than guesses.
	const refused = await failing.invoke('git:discard-changes', '/sites/wp');
	assert.equal(refused.ok, false);
	assert.equal(refused.code, 'merge-check-failed');
	assert.match(refused.error, /could not check whether a merge is in progress/);
	assert.match(refused.error, /nothing was changed/);
	assert.match(refused.error, /git died/, 'the reason rides along');
	assert.deepEqual(discardChanges.calls, []);
});

test('a discard on a real checkout mid-merge leaves MERGE_HEAD, the unmerged entries and the markers in place (#352)', async (t) => {
	const { dir, baseOid, workFile } = await parkedTicketRepo(t);
	// What a mentor's terminal leaves: a branch that disagrees on the ticket's
	// file, merged into it and stopped on the conflict.
	gitOk(['checkout', '-q', '-b', 'mentor/fix', baseOid], dir);
	fs.writeFileSync(path.join(dir, workFile), '<?php // login\n// the mentor\'s fix\n');
	commitFiles(dir, [workFile], 'mentor');
	gitOk(['checkout', '-q', 'ticket/62281'], dir);
	// The identity `git merge` insists on before it starts, conflict or not.
	const mentor = ['-c', 'user.name=mentor', '-c', 'user.email=mentor@example.com'];
	assert.equal(bin([...mentor, 'merge', 'mentor/fix'], dir).status, 1, 'the merge stops on the conflict');
	const before = statusScan(dir);
	assert.match(before, /^u UU /m);
	const main = parkedTicketMain(dir, baseOid);

	const res = await main.invoke('git:discard-changes', dir);

	assert.equal(res.ok, false);
	assert.equal(res.code, 'merge-in-progress');
	assert.deepEqual(res.paths, [workFile], 'the real path, from the real index');
	assert.match(res.error, /merge started outside the app is in progress/);
	assert.match(res.error, /conflicts in wp-login\.php/);
	assert.equal(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD')), true, 'the merge is still open');
	assert.equal(statusScan(dir), before, 'index and worktree untouched');
	assert.match(fs.readFileSync(path.join(dir, workFile), 'utf8'), /^<<<<<<< /m, 'the markers, the interface for resolving it, are still there');
});

test('git:update-trunk returns to a checked-out PR and keeps its linked ticket (#458)', async () => {
	// The branch name follows the checkouts. A constant would hide the park from
	// every read the handler makes between it and the return — which is how the
	// site-level write of #419 went unseen here for as long as it did.
	let head = 'pr/7';
	const switchToBranch = spy(async (_dir, to) => { head = to; return { switched: true, parked: true }; });
	const currentBranchName = spy(async () => head);
	const updateToLatestTrunk = spy(async () => ({
		upToDate: false, oldOid: 'old', newOid: 'new', lockfileChanged: false, trunkDate: '2026-01-01T00:00:00.000Z'
	}));
	const settings = fakeSettingsStore({
		sites: ['/sites/wp'],
		siteMeta: {
			'/sites/wp': {
				tracTicket: 59234,
				currentBranch: 'pr/7',
				branches: { 'pr/7': { tracTicket: 59234, baseOid: 'abc' } }
			}
		}
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./trunk-update': { updateToLatestTrunk },
			'./ticket-branches': { switchToBranch, currentBranchName }
		}
	});

	const event = createIpcEvent();
	await main.invokeWith('git:update-trunk', event, '/sites/wp');
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(switchToBranch.calls.length, 2, 'parked onto trunk, then returned');
	assert.equal(switchToBranch.calls[0][1], 'trunk');
	assert.equal(switchToBranch.calls[0][2].baseOid, 'abc', 'parked onto its own branch point');
	assert.equal(switchToBranch.calls[1][1], 'pr/7', 'the contributor ends up back on their ticket');

	const meta = settings.values.siteMeta['/sites/wp'];
	assert.equal(meta.currentBranch, 'pr/7');
	assert.equal(meta.tracTicket, 59234, 'the panel and the worktree must agree on the ticket');
	assert.equal(meta.trunkOid, 'new');
	// The incomplete flag describes the build every branch shares (#475).
	assert.equal(meta.updateIncomplete, true);
	assert.equal(meta.branches['pr/7'].updateIncomplete, undefined, 'and is not kept per branch');
});

// PR checkout is layer 2's job; here the observable contract is the stream,
// the guards and the store. A live head follows each successful fake switch.
function prWiring({ head = 'ticket/59234', meta = {}, reads = {}, pr = {}, tickets = {} } = {}) {
	const oid = 'a'.repeat(40);
	const settings = fakeSettingsStore({ sites: ['/sites/wp'], siteMeta: { '/sites/wp': {
		currentBranch: head, tracTicket: 59234,
		branches: { 'ticket/59234': { baseOid: 'b'.repeat(40) }, 'pr/7': { headOid: oid, baseOid: oid, returnTo: 'ticket/59234' } }, ...meta
	} } });
	const fetchPullRequestHead = spy(async () => ({ oid }));
	const fetchOriginTrunk = spy(async () => ({ oid: 't'.repeat(40) }));
	const checkoutPullRequest = spy(async (_dir, number) => { const from = head; head = `pr/${number}`; return { from, to: head, parked: true }; });
	const leavePullRequest = spy(async (_dir, { returnTo }) => { const from = head; head = returnTo; return { from, to: head, parked: true }; });
	const resumeSwitch = spy(async (_dir, to) => { head = to; return { to, parked: false }; });
	const state = { exists: true, moved: false, hasEdits: false };
	const main = loadMain({ stubs: {
		...silentLogging(), ...settings.stubs,
		'./git-read.cjs': { isLegacySite: async () => false, mergeInProgress: async () => null, remoteUrl: async () => 'file:///origin', blobOid: async () => oid, resolveRef: async () => oid, listBranches: async () => ['trunk', 'ticket/59234', 'pr/7'], changesAgainst: async () => [], ...reads },
		'./ticket-branches': { currentBranchName: async () => head, listTicketBranches: async () => ['ticket/59234', 'pr/7'], countChangesAgainst: async () => 3, resumeSwitch, ...tickets },
		'./pr-checkout': { fetchPullRequestHead, fetchOriginTrunk, checkoutPullRequest, leavePullRequest, describePullRequestHead: async () => ({ files: [{ path: 'src/wp-login.php', kind: 'modified' }], needsInstall: false, base: oid }), pullRequestBranchState: async () => state, ...pr }
	} });
	return { main, settings, oid, state, fetchPullRequestHead, fetchOriginTrunk, checkoutPullRequest, leavePullRequest, resumeSwitch };
}

async function runPr(main, action, ...args) {
	const event = createIpcEvent();
	const idKey = action === 'checkout' ? 'checkoutId' : 'leaveId';
	const reply = await main.invokeWith(`git:${action}-pr`, event, '/sites/wp', ...args);
	const done = await waitForDone(event, `git:${action}-pr:done`, idKey, reply[idKey]);
	return { done, event };
}

test('git:preview-pr fetches by number and describes the fetched head without recording a checkout', async () => {
	const f = prWiring();
	const before = structuredClone(f.settings.values);
	const result = await f.main.invoke('git:preview-pr', '/sites/wp', '7');
	assert.equal(result.ok, true);
	assert.equal(result.number, 7);
	assert.equal(result.headOid, f.oid);
	assert.equal(result.files[0].path, 'src/wp-login.php');
	assert.equal(result.returnTo, 'ticket/59234');
	assert.deepEqual(result.setAside, { ref: 'ticket/59234', files: 0 });
	assert.equal(f.fetchPullRequestHead.calls[0][1], 7);
	assert.equal(typeof f.fetchPullRequestHead.calls[0][2].onChild, 'function');
	assert.deepEqual(f.settings.values, before);
	assert.equal(f.checkoutPullRequest.calls.length, 0);
});

// The checkout takes a ticket's edits out of the files (#672), so the preview
// counts them the way the ticket's card does: against its branch point,
// parked WIP included. On trunk there is no ticket to set work aside on.
test('git:preview-pr counts the ticket edits the checkout will set aside, measured from the branch point (#672)', async () => {
	const asked = [];
	const f = prWiring({ reads: { changesAgainst: async (_dir, base) => { asked.push(base); return [['src/wp-login.php', 1, 2], ['src/new.php', 0, 2]]; } } });
	const result = await f.main.invoke('git:preview-pr', '/sites/wp', 7);
	assert.equal(result.ok, true);
	assert.deepEqual(result.setAside, { ref: 'ticket/59234', files: 2 });
	assert.deepEqual(asked, ['b'.repeat(40)]);
	assert.equal(f.checkoutPullRequest.calls.length, 0);

	const fromTrunk = await prWiring({ head: 'trunk' }).main.invoke('git:preview-pr', '/sites/wp', 7);
	assert.equal(fromTrunk.ok, true);
	assert.equal(fromTrunk.setAside, null);
});

// A ticket branch can have no recorded branch point: migration records none
// for a branch that already existed, and linking one the registry has never
// seen writes none. The checkout works there, so the preview must too; it
// only goes without the count.
test('git:preview-pr still previews from a ticket branch with no recorded branch point (#672)', async () => {
	const f = prWiring({ meta: { branches: { 'ticket/59234': {} } } });
	const result = await f.main.invoke('git:preview-pr', '/sites/wp', 7);
	assert.equal(result.ok, true);
	assert.equal(result.setAside, null);
});

// The site's trunk can be months behind the one the pull request was written
// on; its files are measured from origin's, fetched first (#701).
test('git:preview-pr measures the files from origin\'s trunk as just fetched (#701)', async () => {
	const describePullRequestHead = spy(async () => ({ files: [], needsInstall: false, base: null }));
	const f = prWiring({ pr: { describePullRequestHead } });
	assert.equal((await f.main.invoke('git:preview-pr', '/sites/wp', 7)).ok, true);
	assert.equal(typeof f.fetchOriginTrunk.calls[0][1].onChild, 'function');
	assert.equal(describePullRequestHead.calls[0][2].trunkRef, 't'.repeat(40));
	assert.equal((await f.main.invoke('git:preview-pr', '/sites/wp', 7)).measuredFromSite, false);
});

// Origin's trunk is only a better yardstick: when it cannot be fetched, the
// preview still answers, measured from the site's own trunk.
test('git:preview-pr falls back to the site\'s trunk when origin\'s cannot be fetched (#701)', async () => {
	const describePullRequestHead = spy(async () => ({ files: [], needsInstall: false, base: null }));
	const f = prWiring({ pr: { describePullRequestHead, fetchOriginTrunk: async () => { throw new Error('offline'); } } });
	const result = await f.main.invoke('git:preview-pr', '/sites/wp', 7);
	assert.equal(result.ok, true);
	assert.equal(result.measuredFromSite, true);
	assert.equal(describePullRequestHead.calls[0][2].trunkRef, 'trunk');
});

for (const head of ['ticket/59234', 'trunk']) {
	test(`git:checkout-pr from ${head} records the PR base and preserves ticket context`, async () => {
		const f = prWiring({ head, meta: { branches: { 'ticket/59234': { baseOid: 'b'.repeat(40) } } } });
		const { done } = await runPr(f.main, 'checkout', 7);
		assert.equal(done.ok, true);
		assert.equal(done.returnTo, head);
		const m = f.settings.values.siteMeta['/sites/wp'];
		assert.equal(m.currentBranch, 'pr/7');
		assert.equal(m.tracTicket, 59234);
		assert.equal(m.branches['pr/7'].headOid, f.oid);
		assert.equal(m.branches['pr/7'].baseOid, f.oid);
		assert.equal(m.branches['pr/7'].returnTo, head);
		assert.equal(f.checkoutPullRequest.calls[0][2].fromBaseOid, head === 'trunk' ? undefined : 'b'.repeat(40));
		assert.equal(typeof f.checkoutPullRequest.calls[0][2].onChild, 'function');
	});
}

for (const [code, reads] of [
	['legacy-site', { isLegacySite: async () => true }],
	['no-origin', { remoteUrl: async () => null }],
	['merge-in-progress', { mergeInProgress: async () => ({ kind: 'merge', paths: ['src/a.php'] }) }],
	['merge-check-failed', { mergeInProgress: async () => { throw new Error('read failed'); } }]
]) {
	for (const action of ['preview', 'checkout', 'leave']) {
		if (action === 'preview' && code.startsWith('merge-') || action === 'leave' && code === 'no-origin') continue;
		test(`git:${action}-pr refuses ${code} before a fetch or switch`, async () => {
			const f = prWiring({ head: 'pr/7', reads });
			const before = structuredClone(f.settings.values);
			const result = action === 'preview' ? await f.main.invoke('git:preview-pr', '/sites/wp', 7) : (await runPr(f.main, action, 7)).done;
			assert.equal(result.code, code);
			assert.equal(result.ok, false);
			assert.equal(f.fetchPullRequestHead.calls.length, 0);
			assert.equal(f.checkoutPullRequest.calls.length, 0);
			assert.equal(f.leavePullRequest.calls.length, 0);
			assert.deepEqual(f.settings.values, before);
		});
	}
}

for (const value of [0, -1, 1.5, '7; echo', true, {}, Number.MAX_SAFE_INTEGER + 1]) {
	test(`git:checkout-pr validates IPC number ${JSON.stringify(value)}`, async () => {
		const f = prWiring();
		const { done } = await runPr(f.main, 'checkout', value);
		assert.equal(done.code, 'bad-pr-number');
		assert.equal(f.fetchPullRequestHead.calls.length, 0);
	});
}

for (const code of ['dirty-trunk', 'pr-has-edits', 'pr-branch-exists', 'already-checked-out', 'no-such-branch']) {
	test(`git:checkout-pr streams ${code} and leaves the registry alone`, async () => {
		const f = prWiring({ pr: { checkoutPullRequest: async () => { throw Object.assign(new Error('refused'), { code, files: 3 }); } } });
		const before = structuredClone(f.settings.values);
		const { done, event } = await runPr(f.main, 'checkout', 7);
		assert.equal(done.ok, false);
		assert.equal(done.code, code);
		assert.equal(done.number, 7);
		if (code === 'dirty-trunk') assert.equal(done.files, 3);
		assert.ok(event.sent.some((m) => m.channel === 'git:checkout-pr:log' && m.payload.data.includes(done.error)));
		assert.deepEqual(f.settings.values, before);
	});
}

test('PR fetch failure reaches the stream without writing checkout metadata', async () => {
	const f = prWiring({ pr: { fetchPullRequestHead: async () => { throw new Error('offline'); } } });
	const before = structuredClone(f.settings.values);
	const { done } = await runPr(f.main, 'checkout', 7);
	assert.equal(done.code, 'fetch-failed');
	assert.match(done.error, /offline/);
	assert.deepEqual(f.settings.values, before);
});

test('a partial PR checkout records the head and retries the original destination without another fetch or park', async () => {
	const oid = 'c'.repeat(40);
	const f = prWiring({ meta: { branches: { 'ticket/59234': { baseOid: 'b'.repeat(40) } } }, pr: {
		checkoutPullRequest: async () => { throw Object.assign(new Error('locked'), { stage: 'checkout', from: 'ticket/59234', to: 'pr/7', created: true, headOid: oid }); }
	} });
	const first = (await runPr(f.main, 'checkout', 7)).done;
	assert.equal(first.ok, false);
	const m = f.settings.values.siteMeta['/sites/wp'];
	assert.deepEqual(m.switchInProgress, { from: 'ticket/59234', to: 'pr/7' });
	assert.equal(m.branches['pr/7'].headOid, oid);
	const second = (await runPr(f.main, 'checkout', 7)).done;
	assert.equal(second.ok, true);
	assert.equal(f.fetchPullRequestHead.calls.length, 1);
	assert.equal(f.resumeSwitch.calls.length, 1);
	assert.equal(f.settings.values.siteMeta['/sites/wp'].switchInProgress, null);
	assert.equal(f.settings.values.siteMeta['/sites/wp'].branches['pr/7'].headOid, oid);
});

test('a moved PR updates its recorded base but preserves the original return ticket', async () => {
	const oid = 'c'.repeat(40);
	const f = prWiring({ head: 'trunk', pr: { fetchPullRequestHead: async () => ({ oid }), checkoutPullRequest: async () => ({ moved: true, parked: false }) } });
	const { done } = await runPr(f.main, 'checkout', 7);
	assert.equal(done.moved, true);
	const m = f.settings.values.siteMeta['/sites/wp'].branches['pr/7'];
	assert.equal(m.baseOid, oid);
	assert.equal(m.returnTo, 'ticket/59234');
});

test('a moved PR with local edits returns to its saved copy instead of replacing it (#458)', async () => {
	const movedHead = 'c'.repeat(40);
	const localTip = 'd'.repeat(40);
	const originalHead = 'a'.repeat(40);
	const switchToBranch = spy(async (_dir, ref) => ({ from: 'ticket/59234', to: ref, parked: true }));
	const f = prWiring({
		reads: { resolveRef: async (_dir, ref) => ref === 'pr/7' ? localTip : originalHead },
		pr: {
			fetchPullRequestHead: async () => ({ oid: movedHead }),
			pullRequestBranchState: async () => ({ exists: true, moved: true, hasEdits: true, tip: localTip })
		},
		tickets: { switchToBranch }
	});

	const { done } = await runPr(f.main, 'checkout', 7);
	assert.equal(done.ok, true);
	assert.equal(done.localCopy, true);
	assert.equal(switchToBranch.calls[0][1], 'pr/7');
	assert.equal(f.checkoutPullRequest.calls.length, 0);
	assert.equal(f.settings.values.siteMeta['/sites/wp'].branches['pr/7'].headOid, f.oid, 'the recorded author head stays at v1');
});

for (const present of [true, false]) {
	test(`git:leave-pr restores ${present ? 'the ticket' : 'trunk when the ticket was deleted'}`, async () => {
		const f = prWiring({ head: 'pr/7', reads: { listBranches: async () => present ? ['trunk', 'ticket/59234', 'pr/7'] : ['trunk', 'pr/7'], blobOid: async (_dir, ref) => ref === 'HEAD' ? 'a'.repeat(40) : 'b'.repeat(40) } });
		const { done } = await runPr(f.main, 'leave');
		assert.equal(done.ok, true);
		assert.equal(done.needsInstall, true);
		assert.equal(done.returnTo, present ? 'ticket/59234' : 'trunk');
		assert.equal(f.leavePullRequest.calls[0][1].headOid, f.oid);
		const m = f.settings.values.siteMeta['/sites/wp'];
		assert.equal(m.currentBranch, done.returnTo);
		assert.equal(m.tracTicket, present ? 59234 : null);
	});
}

test('git:leave-pr refuses when no PR is checked out', async () => {
	const f = prWiring();
	assert.equal((await runPr(f.main, 'leave')).done.code, 'not-on-pr');
	assert.equal(f.leavePullRequest.calls.length, 0);
});

test('git:leave-pr retries an interrupted return without parking partial files', async () => {
	const f = prWiring({ head: 'pr/7', meta: { switchInProgress: { from: 'pr/7', to: 'ticket/59234' } } });
	assert.equal((await runPr(f.main, 'leave')).done.ok, true);
	assert.equal(f.resumeSwitch.calls.length, 1);
	assert.equal(f.leavePullRequest.calls.length, 0);
	assert.equal(f.settings.values.siteMeta['/sites/wp'].switchInProgress, null);
});

test('an unrelated interrupted switch blocks PR checkout and leave', async () => {
	const f = prWiring({ head: 'pr/7', meta: { switchInProgress: { from: 'pr/7', to: 'ticket/9' } } });
	assert.equal((await runPr(f.main, 'checkout', 7)).done.code, 'switch-incomplete');
	assert.equal((await runPr(f.main, 'leave')).done.code, 'switch-incomplete');
	assert.equal(f.resumeSwitch.calls.length, 0);
});

test('PR handlers refuse unregistered paths, including on the done stream', async () => {
	const f = prWiring();
	f.settings.values.sites = [];
	assert.equal((await f.main.invoke('git:preview-pr', '/sites/wp', 7)).ok, false);
	for (const action of ['checkout', 'leave']) assert.match((await runPr(f.main, action, 7)).done.error, /not registered/);
	assert.equal(f.fetchPullRequestHead.calls.length, 0);
});

test('branches:list excludes PR refs and branches:rebase refuses them', async () => {
	const rebaseOntoTrunk = spy();
	const f = prWiring({ head: 'pr/7', tickets: { rebaseOntoTrunk } });
	const list = await f.main.invoke('branches:list', '/sites/wp');
	assert.deepEqual(list.branches.map((b) => b.ref), ['ticket/59234']);
	assert.equal((await f.main.invoke('branches:rebase', '/sites/wp')).code, 'not-a-ticket-branch');
	assert.equal(rebaseOntoTrunk.calls.length, 0);
});

test('deleting a return ticket redirects PRs to trunk without changing their head', async () => {
	const f = prWiring({ head: 'pr/7', tickets: { deleteTicketBranch: async () => {} } });
	assert.equal((await f.main.invoke('branches:delete', '/sites/wp', 'ticket/59234')).ok, true);
	const m = f.settings.values.siteMeta['/sites/wp'];
	assert.equal(m.branches['pr/7'].returnTo, 'trunk');
	assert.equal(m.branches['pr/7'].headOid, f.oid);
	assert.equal(m.currentBranch, 'pr/7');
});

// The files the pull request changed, recorded with the head they describe
// (#669): the same list its preview showed, measured locally from the head
// the branch was put at, and what "Changed files" lists while it is out.
test('git:checkout-pr records the files the pull request changed, and site:status hands them on (#669)', async () => {
	const describePullRequestHead = spy(async () => ({ files: [{ path: 'src/wp-login.php', kind: 'modified' }, { path: 'src/old.php', kind: 'deleted' }], needsInstall: false, base: 'c'.repeat(40) }));
	const f = prWiring({ pr: { describePullRequestHead } });
	const { done } = await runPr(f.main, 'checkout', 7);
	assert.equal(done.ok, true);

	const m = f.settings.values.siteMeta['/sites/wp'];
	assert.deepEqual(m.branches['pr/7'].files, ['src/wp-login.php', 'src/old.php']);
	assert.equal(describePullRequestHead.calls.at(-1)[1], f.oid, 'measured from the head the branch was put at');

	f.settings.values.sites = [];
	const status = await f.main.invoke('site:status', '/sites/wp');
	assert.deepEqual(status.pullRequest.files, ['src/wp-login.php', 'src/old.php']);
});

// A list that could not be measured is no list, never the one an earlier head
// left behind: that would name files this head may not change.
test('git:checkout-pr records no files when the head cannot be described, and still checks it out (#669)', async () => {
	const f = prWiring({ pr: { describePullRequestHead: async () => { throw new Error('merge-base failed'); } } });
	f.settings.values.siteMeta['/sites/wp'].branches['pr/7'].files = ['src/earlier-head.php'];
	const { done } = await runPr(f.main, 'checkout', 7);
	assert.equal(done.ok, true);
	assert.equal(f.settings.values.siteMeta['/sites/wp'].branches['pr/7'].files, null);
});

test('site:status identifies a checked-out PR and suppresses the ticket rebase notice', async () => {
	const f = prWiring({ head: 'pr/7', meta: { trunkOid: 'b'.repeat(40) } });
	// An unregistered read skips .git/info/exclude on this fake path.
	f.settings.values.sites = [];
	const result = await f.main.invoke('site:status', '/sites/wp');
	assert.equal(result.pullRequest.number, 7);
	assert.equal(result.pullRequest.returnTo, 'ticket/59234');
	assert.equal(result.ticketBehindTrunk, false);
});

test('git:save-patch refuses submission destinations on a PR checkout, but still saves a copy (#458)', async (t) => {
	const dir = await fixtureRepo(t);
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, branches: { 'pr/7': { headOid: revParse(dir, 'HEAD'), baseOid: revParse(dir, 'HEAD') } } } },
		preferences: { wporgHandle: 'janedoe' }
	});
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs, './ticket-branches': { currentBranchName: async () => 'pr/7' } } });

	const handoff = await main.invoke('git:save-patch', dir, { handoff: true });
	const trac = await main.invoke('git:save-patch', dir, { destination: 'trac' });

	assert.deepEqual(handoff, {
		ok: false,
		reason: 'pr-checkout',
		error: require('../../src/renderer/pr-checkout.cjs').prSubmissionRefusal(7)
	});
	assert.deepEqual(trac, handoff);
	assert.deepEqual(main.calls.showSaveDialog, [], 'a refused submission must not create a file');

	const copy = await main.invoke('git:save-patch', dir);
	assert.equal(copy.canceled, true);
	assert.equal(main.calls.showSaveDialog.length, 1, 'an unattributed backup remains available');
});

test('github:open-pr refuses a PR checkout before it reaches GitHub (#458)', async (t) => {
	const dir = await fixtureRepo(t);
	const auth = fakeGithubAuth({ login: 'janedoe' });
	const openPullRequest = spy(async () => ({ ok: true }));
	const settings = fakeSettingsStore({
		sites: [dir],
		siteMeta: { [dir]: { tracTicket: 62281, branches: { 'pr/7': { headOid: 'a'.repeat(40) } } } }
	});
	const main = loadMain({
		stubs: {
			...silentLogging(),
			...settings.stubs,
			'./github-auth.cjs': auth,
			'./ticket-branches': { currentBranchName: async () => 'pr/7' },
			'./github-pr.cjs': { openPullRequest, buildPullRequestBody: () => '' }
		}
	});

	await main.invokeWith('github:sign-in', createIpcEvent());
	await settle();
	await settle();

	const result = await main.invoke('github:open-pr', dir, {});

	assert.deepEqual(result, {
		ok: false,
		reason: 'pr-checkout',
		error: require('../../src/renderer/pr-checkout.cjs').prSubmissionRefusal(7),
		stage: 'ownership'
	});
	assert.deepEqual(openPullRequest.calls, []);
});

test('returning to an unchanged PR with parked lockfile edits measures the copy actually checked out', async () => {
	const oid = 'a'.repeat(40);
	const wip = 'c'.repeat(40);
	const f = prWiring({ reads: {
		resolveRef: async (_dir, ref) => ref === 'pr/7' ? wip : oid,
		blobOid: async (_dir, ref) => ref === wip ? 'changed-lockfile' : 'original-lockfile'
	} });
	assert.equal((await runPr(f.main, 'checkout', 7)).done.needsInstall, true);
});

test('old PRs do not count generated Gutenberg files, including a previously parked copy', async (t) => {
	const dir = adoptedRepo(t, 'ipc-old-pr-generated-');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	commitFiles(dir, ['README.md'], 'base');
	const baseOid = revParse(dir, 'HEAD');
	gitOk(['checkout', '-b', 'pr/7'], dir);
	fs.mkdirSync(path.join(dir, 'gutenberg'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'gutenberg', 'generated.js'), 'generated\n');
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: { branches: { 'pr/7': { baseOid, headOid: baseOid, pullRequest: 7 } } } } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
	await main.invoke('site:status', dir);
	assert.equal((await main.invoke('git:unsubmitted-work', dir)).changedCount, 0);
	gitOk(['add', '-f', 'gutenberg/generated.js'], dir);
	commitFiles(dir, [], 'old parked generated files');
	fs.appendFileSync(path.join(dir, 'README.md'), 'my edit\n');
	assert.equal((await main.invoke('git:unsubmitted-work', dir)).changedCount, 1);
	const result = await main.invoke('git:get-patch', dir);
	assert.equal(result.ok, true);
	assert.match(result.patch, /my edit/);
	assert.doesNotMatch(result.patch, /gutenberg/);
});

// What step debugging leaves in a checkout (#723) is kept out of the work and
// the patch, on a site whose local excludes were written before it existed
// too: the link the Playground CLI makes to its VFS root in the folder the
// server runs from, which on a Gutenberg site is the checkout, and the
// .vscode/launch.json and .zed/debug.json the editor setups ask for, which
// the editor-folder excludes cover. Gutenberg tracks other files in .vscode/,
// and a change to one of them is still work.
for (const shape of ['core', 'gutenberg']) {
	test(`what Xdebug leaves in a ${shape} checkout is not counted as work or put in the patch`, async (t) => {
		const dir = adoptedRepo(t, `ipc-xdebug-${shape}-`);
		const tracked = ['README.md'];
		fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
		if (shape === 'gutenberg') {
			fs.mkdirSync(path.join(dir, '.vscode'));
			fs.writeFileSync(path.join(dir, '.vscode', 'launch-example.json'), '{}\n');
			tracked.push('.vscode/launch-example.json');
		}
		commitFiles(dir, tracked, 'base');
		gitOk(['update-ref', 'refs/remotes/origin/trunk', revParse(dir, 'HEAD')], dir);
		fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
		fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '# WordPress Contributor Toolkit local excludes\n/.claude/\n');
		const target = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-xdebug-vfs-'));
		t.after(() => fs.rmSync(target, { recursive: true, force: true }));
		fs.symlinkSync(target, path.join(dir, '.playground-xdebug-root'), 'junction');
		fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
		fs.writeFileSync(path.join(dir, '.vscode', 'launch.json'), '{ "version": "0.2.0" }\n');
		fs.mkdirSync(path.join(dir, '.zed'));
		fs.writeFileSync(path.join(dir, '.zed', 'debug.json'), '[]\n');
		const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } });
		const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });

		await main.invoke('site:status', dir);
		assert.equal((await main.invoke('git:unsubmitted-work', dir)).changedCount, 0);
		fs.appendFileSync(path.join(dir, 'README.md'), 'my edit\n');
		if (shape === 'gutenberg') fs.writeFileSync(path.join(dir, '.vscode', 'launch-example.json'), '{ "edited": true }\n');
		const result = await main.invoke('git:get-patch', dir);
		assert.equal(result.ok, true, result.error);
		assert.match(result.patch, /my edit/);
		assert.doesNotMatch(result.patch, /playground-xdebug-root/);
		assert.doesNotMatch(result.patch, /launch\.json/);
		assert.doesNotMatch(result.patch, /debug\.json/);
		if (shape === 'gutenberg') assert.match(result.patch, /launch-example\.json/);
	});
}

test('the patch panel can render a large added text file without overflowing the stack', async (t) => {
	const dir = adoptedRepo(t, 'ipc-large-patch-');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	commitFiles(dir, ['README.md'], 'base');
	fs.writeFileSync(path.join(dir, 'large.txt'), 'line\n'.repeat(150000));
	const settings = fakeSettingsStore({ sites: [dir], siteMeta: { [dir]: {} } });
	const main = loadMain({ stubs: { ...silentLogging(), ...settings.stubs } });
	const result = await main.invoke('git:get-patch', dir);
	assert.equal(result.ok, true, result.error);
	assert.match(result.patch, /\+line/);
});

for (const changed of [false, true]) {
	test(`resuming an applied PR reports rebuild and install=${changed} from its lockfile`, async () => {
		const oid = 'c'.repeat(40);
		const switchToBranch = spy(async () => ({ parked: true }));
		const f = prWiring({
			meta: { branches: {
				'ticket/59234': { baseOid: oid, activePr: 'pr/7' },
				'pr/7': { headOid: oid, baseOid: oid, returnTo: 'ticket/59234' }
			} },
			reads: { blobOid: async (_dir, ref) => changed && ref === 'pr/7' ? 'd'.repeat(40) : oid },
			tickets: { switchToBranch }
		});
		const result = await f.main.invoke('sites:set-ticket', '/sites/wp', '59234');
		assert.equal(result.ok, true);
		assert.equal(result.branch, 'pr/7');
		assert.equal(result.prTransition, true);
		assert.equal(result.needsInstall, changed);
		assert.equal(switchToBranch.calls[0][1], 'pr/7');
	});
}

test('linking a new ticket from a PR measures trunk before the new branch exists', async () => {
	const oid = 'c'.repeat(40);
	const f = prWiring({ head: 'pr/7',
		reads: {
			resolveRef: async (_dir, ref) => ref === 'ticket/60003' ? null : oid,
			blobOid: async (_dir, ref) => { if (ref === 'ticket/60003') throw new Error('missing branch'); return oid; }
		},
		tickets: { switchToBranch: async () => ({ parked: true }), startTicketBranch: async () => ({ baseOid: oid }) }
	});
	const result = await f.main.invoke('sites:set-ticket', '/sites/wp', '60003');
	assert.equal(result.ok, true, result.error);
	assert.equal(result.branch, 'ticket/60003');
	assert.equal(result.prTransition, true);
});

// --- the control channel (#764) -------------------------------------------
//
// Not an IPC channel, and the same question: what something other than the
// app's own page can ask the main process for. The socket and its refusals
// are control-channel.integration.test.cjs; this is main.js's half, which is
// the list of actions it hands the channel and what each one answers.

// Loads main.js through its ready path with the channel recorded in place of
// listening: the actions main.js offered, and the command it wrote.
async function controlWiring(t, settings) {
	const profile = tempDir(t, 'ipc-wiring-control-');
	const shimPath = path.join(profile, 'bin', process.platform === 'win32' ? 'toolkit.cmd' : 'toolkit');
	const close = spy(async () => {});
	const startControlServer = spy(async () => ({ close }));
	const logEvent = spy();
	const main = loadMain({
		ready: true,
		stubs: {
			'./logging': { ...silentLogging()['./logging'], logEvent },
			...settings.stubs,
			'./i18n.cjs': { resolveCatalog: async () => null },
			'./control-channel.cjs': { controlEndpoint: () => '/profile/control.sock', cliShimPath: () => shimPath, startControlServer }
		}
	});
	// The start is not awaited by the ready path; its last step is the log
	// line that names the command.
	// Waited for by the clock and not by a count of turns: the command is
	// written with real file calls, which on a loaded Windows runner outlast
	// any number of turns that would be reasonable to name.
	const started = () => logEvent.calls.some(([scope]) => scope === 'control');
	for (const deadline = Date.now() + 10000; Date.now() < deadline && !started();) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.ok(started(), 'the ready path started the control channel');
	return { main, shimPath, close, actions: startControlServer.calls[0][0].actions, endpoint: startControlServer.calls[0][0].endpoint };
}

test('the control channel offers reads only, and sites.list answers from the store and from Git', async (t) => {
	// One site Git can read, on a branch the store does not name, and one
	// whose folder is gone, where the stored branch is all there is.
	const onTicket = initRepo(tempDir(t, 'ipc-wiring-control-site-'), { branch: 'ticket/62281' });
	const gone = path.join(os.tmpdir(), 'ipc-wiring-control-gone', 'gb');
	const settings = fakeSettingsStore({
		sites: [onTicket, gone],
		siteMeta: {
			[onTicket]: { label: 'Login fix', tracTicket: 62281, currentBranch: 'trunk', initialized: true, buildFailed: true, branches: { 'ticket/62281': { appliedPatch: { label: '62281.diff', text: 'a patch' } } } },
			[gone]: { projectType: 'gutenberg', currentBranch: 'pr/7' },
			// A record with no entry in `sites` is not a site.
			'/sites/forgotten': { label: 'Forgotten' }
		}
	});
	const before = structuredClone(settings.values);
	const { actions } = await controlWiring(t, settings);

	// The whole door. A second action is a second thing a process other than
	// the app can ask for, and belongs in the review of the change that adds
	// it rather than arriving unnoticed.
	assert.deepEqual(Object.keys(actions), ['sites.list', 'site.log', 'site.mail', 'site.server.start', 'site.server.stop', 'site.script.run', 'site.ticket.link', 'site.ticket.unlink', 'site.pr.checkout', 'site.pr.leave', 'site.patch.apply-latest', 'site.trunk.update', 'sites.create']);
	// Nothing that loses work, and nothing that sends it anywhere.
	for (const name of Object.keys(actions)) assert.doesNotMatch(name, /delete|discard|revert|submit|open-pr/);

	assert.deepEqual(await actions['sites.list']({}), {
		sites: [
			{
				path: onTicket,
				label: 'Login fix',
				project: 'core',
				workItem: { provider: 'trac', id: 62281 },
				branch: 'ticket/62281',
				pullRequest: null,
				appliedPatch: '62281.diff',
				initialized: true,
				installFailed: false,
				buildFailed: true,
				updateIncomplete: false,
				server: { running: false, url: null }
			},
			{
				path: gone,
				label: 'gb',
				project: 'gutenberg',
				workItem: null,
				branch: 'pr/7',
				pullRequest: 7,
				appliedPatch: null,
				initialized: false,
				installFailed: false,
				buildFailed: false,
				updateIncomplete: false,
				server: { running: false, url: null }
			}
		]
	});
	assert.deepEqual(settings.values, before, 'a listing writes nothing');
});

test('the app writes the toolkit command for its own profile, and stops answering when it quits', async (t) => {
	const { main, shimPath, close, endpoint } = await controlWiring(t, fakeSettingsStore());

	assert.equal(endpoint, '/profile/control.sock');
	const shim = fs.readFileSync(shimPath, 'utf8');
	// Electron's own Node, the app's own CLI, and this profile's address:
	// nothing on the host is asked for.
	assert.ok(shim.includes('ELECTRON_RUN_AS_NODE=1'));
	assert.ok(shim.includes(`"${path.join(SRC_DIR, 'cli.cjs')}" "--endpoint" "/profile/control.sock" `));
	if (process.platform !== 'win32') {
		assert.doesNotThrow(() => fs.accessSync(shimPath, fs.constants.X_OK), 'the command can be run');
	}

	// The settings are told where it is, to show it and copy it.
	assert.deepEqual(await main.invoke('control:command'), { ok: true, path: shimPath });

	assert.equal(close.calls.length, 0);
	await main.emitAppEvent('before-quit');
	assert.equal(close.calls.length, 1);
});

test('the settings are told there is no toolkit command while the app is not answering tools', async () => {
	// The default load: a control channel that never finishes starting.
	const main = loadMain({ stubs: { ...silentLogging(), ...fakeSettingsStore().stubs } });
	assert.deepEqual(await main.invoke('control:command'), { ok: false });
});

test('site.log answers the end of the debug.log of the site named, and only of a site the app has', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-log-');
	const logDir = path.join(site, 'build', 'wp-content');
	const logPath = path.join(logDir, 'debug.log');
	const settings = fakeSettingsStore({ sites: [site], siteMeta: { [site]: { label: 'Login fix' } } });
	const { actions } = await controlWiring(t, settings);

	// Nothing has logged yet: the usual state, and not a failure.
	assert.deepEqual(await actions['site.log']({ site }), { site, path: logPath, exists: false, lines: [] });

	fs.mkdirSync(logDir, { recursive: true });
	fs.writeFileSync(logPath, '');
	assert.deepEqual(await actions['site.log']({ site }), { site, path: logPath, exists: true, lines: [] });

	fs.writeFileSync(logPath, ['one', 'two', 'three', 'four'].map((n) => `[13-Nov-2026 09:00:00 UTC] PHP Notice:  ${n}`).join('\n') + '\n');
	const byName = await actions['site.log']({ site: 'login fix', lines: 2 });
	assert.deepEqual(byName.lines, ['[13-Nov-2026 09:00:00 UTC] PHP Notice:  three', '[13-Nov-2026 09:00:00 UTC] PHP Notice:  four']);
	// A folder inside the site, which is what a tool working there sends.
	assert.equal((await actions['site.log']({ site: path.join(site, 'src', 'wp-includes') })).lines.length, 4);

	// A folder that is not a site's is refused before anything is read, with
	// a code a tool can branch on. The log is found from the registry's own
	// path, so there is no path of the tool's to read from.
	const outside = tempDir(t, 'ipc-wiring-control-outside-');
	fs.mkdirSync(path.join(outside, 'build', 'wp-content'), { recursive: true });
	fs.writeFileSync(path.join(outside, 'build', 'wp-content', 'debug.log'), 'not yours\n');
	for (const ref of [outside, path.dirname(site), undefined, '']) {
		await assert.rejects(actions['site.log']({ site: ref }), (e) => e.code === 'unknown-site', String(ref));
	}
});

test('site.log reads a bounded end of a long log, and drops the half line it begins with', async (t) => {
	const { MAX_INITIAL_READ } = require('../../src/log-tail');
	const site = tempDir(t, 'ipc-wiring-control-longlog-');
	const logDir = path.join(site, 'build', 'wp-content');
	fs.mkdirSync(logDir, { recursive: true });
	// Lines of a known length, long enough that fewer fit in one read than
	// a tool may ask for: the answer is then every line the read holds, its
	// first included, which is the one a read from mid-file cuts in half.
	const line = (n) => `line ${String(n).padStart(8, '0')} ${'x'.repeat(1500)}`;
	const length = line(0).length + 1;
	assert.ok(MAX_INITIAL_READ % length !== 0, 'the read begins inside a line');
	const count = Math.ceil((MAX_INITIAL_READ * 3) / length);
	fs.writeFileSync(path.join(logDir, 'debug.log'), Array.from({ length: count }, (_, n) => line(n)).join('\n') + '\n');
	const { actions } = await controlWiring(t, fakeSettingsStore({ sites: [site] }));

	const { lines } = await actions['site.log']({ site, lines: 1000 });
	// Whole lines only, and only as many as one read holds: reading the
	// whole file would answer more, and keeping the half line one more.
	assert.equal(lines.length, Math.floor(MAX_INITIAL_READ / length));
	assert.equal(lines[lines.length - 1], line(count - 1));
	for (const read of lines) assert.equal(read.length, line(0).length, 'every line answered is a whole one');
});

test('site.log finds a site by the name the OS has for a folder the app knows by another', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-real-');
	const link = path.join(tempDir(t, 'ipc-wiring-control-link-'), 'site');
	// A junction on Windows, which needs no privilege; a symlink elsewhere.
	fs.symlinkSync(site, link, 'junction');
	fs.mkdirSync(path.join(site, 'src'));
	// The app has the site under the link's name; the tool is in the real folder.
	const { actions } = await controlWiring(t, fakeSettingsStore({ sites: [link] }));

	assert.equal((await actions['site.log']({ site: path.join(fs.realpathSync(site), 'src') })).site, link);
});

test('site.mail answers the mail caught for the site named, newest first, without its HTML', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-mail-');
	const settings = fakeSettingsStore({
		sites: [site],
		[`siteMail:${site}`]: [
			{ id: '1', sentAt: '2026-11-13T09:00:00.000Z', from: 'wordpress@example.test', to: 'admin@example.test', subject: 'Older', text: 'first', html: '<p>first</p>' },
			{ id: '2', sentAt: '2026-11-13T10:00:00.000Z', from: 'wordpress@example.test', to: 'admin@example.test', subject: 'Newer', text: 'second', html: '<p>second</p>' }
		],
		// Another site's mail is not this one's.
		'siteMail:/sites/other': [{ id: '3', sentAt: '2026-11-13T11:00:00.000Z', subject: 'Not yours', text: 'third' }],
		preferences: { toolAccess: true }
	});
	const before = structuredClone(settings.values);
	const { actions } = await controlWiring(t, settings);

	assert.deepEqual(await actions['site.mail']({ site }), {
		site,
		total: 2,
		emails: [
			{ sentAt: '2026-11-13T10:00:00.000Z', from: 'wordpress@example.test', to: 'admin@example.test', subject: 'Newer', text: 'second', textTruncated: false },
			{ sentAt: '2026-11-13T09:00:00.000Z', from: 'wordpress@example.test', to: 'admin@example.test', subject: 'Older', text: 'first', textTruncated: false }
		]
	});
	await assert.rejects(actions['site.mail']({ site: '/sites/other' }), (e) => e.code === 'unknown-site');
	assert.deepEqual(settings.values, before, 'reading the mail writes nothing');
});

test('site.mail answers the newest few of a site that has sent a great many, and says how many there are', async (t) => {
	const { MAX_MAILS } = require('../../src/control-sites.cjs');
	const site = tempDir(t, 'ipc-wiring-control-manymail-');
	const sent = Array.from({ length: MAX_MAILS + 25 }, (_, n) => ({ id: String(n), sentAt: new Date(Date.UTC(2026, 10, 13, 0, 0, n)).toISOString(), subject: `Mail ${n}`, text: 'x' }));
	const { actions } = await controlWiring(t, fakeSettingsStore({ sites: [site], [`siteMail:${site}`]: sent, preferences: { toolAccess: true } }));

	const answer = await actions['site.mail']({ site });
	assert.equal(answer.total, MAX_MAILS + 25);
	assert.equal(answer.emails.length, MAX_MAILS);
	assert.equal(answer.emails[0].subject, `Mail ${MAX_MAILS + 24}`, 'the newest is first');
});

test('site.mail is refused until the person turns tool access on, since a mail can carry a way into the site', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-mail-off-');
	const settings = fakeSettingsStore({ sites: [site], [`siteMail:${site}`]: [{ id: '1', sentAt: '2026-11-13T09:00:00.000Z', subject: 'Password Reset', text: 'https://example.test/wp-login.php?action=rp&key=abc' }] });
	const { actions } = await controlWiring(t, settings);

	await assert.rejects(actions['site.mail']({ site }), (e) => e.code === 'tools-not-allowed' && /Reading a site’s mail/.test(e.message) && !/Password Reset|key=abc/.test(e.message));
	// Refused before the site is looked up: an unknown site is told no more.
	await assert.rejects(actions['site.mail']({ site: '/sites/other' }), (e) => e.code === 'tools-not-allowed');
	// The other two reads need no switch.
	assert.deepEqual((await actions['sites.list']()).sites.map((entry) => entry.path), [site]);
	assert.equal((await actions['site.log']({ site })).exists, false);

	settings.values.preferences = { toolAccess: true };
	assert.equal((await actions['site.mail']({ site })).total, 1);
});

// A window's page, as far as main is concerned: it says it is listening, is
// sent requests, and answers them by id.
const controlRequests = (win) => win.sent.filter(({ channel }) => channel === 'control:request').map(({ payload }) => payload);

test('an action that changes a site is refused until the person turns it on, and nothing reaches the window', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-off-');
	const settings = fakeSettingsStore({ sites: [site] });
	const { main, actions } = await controlWiring(t, settings);
	const [win] = main.windows;
	await main.invoke('control:ready');

	// Every action but the reads; the mail has a test of its own above.
	const changes = Object.keys(actions).filter((name) => !['sites.list', 'site.log', 'site.mail'].includes(name));
	assert.equal(changes.length, 10);
	for (const action of changes) {
		await assert.rejects(actions[action]({ site, name: 'Demo' }), (e) => e.code === 'tools-not-allowed' && /Settings/.test(e.message), action);
	}
	// Only a real `true` turns it on.
	settings.values.preferences = { toolAccess: 'true' };
	await assert.rejects(actions['site.server.start']({ site }), (e) => e.code === 'tools-not-allowed');
	assert.deepEqual(controlRequests(win), []);
});

test('turned on, an action is handed to the window for a site the app has, and the window\'s answer is the action\'s', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-on-');
	const settings = fakeSettingsStore({ sites: [site], siteMeta: { [site]: { label: 'Login fix' } }, preferences: { toolAccess: true } });
	const { main, actions } = await controlWiring(t, settings);
	const [win] = main.windows;
	await main.invoke('control:ready');

	// A site the app does not have is refused before the window is asked.
	await assert.rejects(actions['site.server.start']({ site: '/sites/unknown' }), (e) => e.code === 'unknown-site');
	assert.deepEqual(controlRequests(win), []);

	// The window is told the registry's path, whatever the tool called the
	// site, and nothing of what the tool sent as the site.
	const started = actions['site.server.start']({ site: 'login fix' });
	for (let waited = 0; waited < 50 && controlRequests(win).length === 0; waited++) await new Promise((resolve) => setImmediate(resolve));
	const [request] = controlRequests(win);
	assert.deepEqual({ ...request, id: null }, { id: null, action: 'site.server.start', sitePath: site, params: {} });
	assert.equal(await main.invoke('control:reply', request.id, { ok: true, result: { url: 'http://127.0.0.1:9400', started: true } }), true);
	assert.deepEqual(await started, { site, url: 'http://127.0.0.1:9400', started: true });

	// The window's refusal is the action's, with its code.
	const stopped = actions['site.server.stop']({ site });
	for (let waited = 0; waited < 50 && controlRequests(win).length === 1; waited++) await new Promise((resolve) => setImmediate(resolve));
	await main.invoke('control:reply', controlRequests(win)[1].id, { ok: false, code: 'busy', error: 'The server is still starting.' });
	await assert.rejects(stopped, (e) => e.code === 'busy' && e.message === 'The server is still starting.');

	// A page that reloads while it is asked answers nothing: the request is
	// ended, and not left for a tool to wait on.
	const interrupted = actions['site.server.start']({ site });
	for (let waited = 0; waited < 50 && controlRequests(win).length === 2; waited++) await new Promise((resolve) => setImmediate(resolve));
	win.emitNavigation('did-start-navigation', win.url);
	await assert.rejects(interrupted, (e) => e.code === 'window-closed');
});

test('a frame loading inside the page, as an HTML mail\'s does, ends no request and leaves the page listening', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-frame-');
	const { main, actions } = await controlWiring(t, fakeSettingsStore({ sites: [site], preferences: { toolAccess: true } }));
	const [win] = main.windows;
	await main.invoke('control:ready');
	const frameLoads = () => {
		// What Electron sends when a `srcdoc` frame loads: a load starting,
		// and a navigation that is not the window's own frame.
		for (const listener of win.webContentsListeners.get('did-start-loading') || []) listener({});
		for (const listener of win.webContentsListeners.get('did-start-navigation') || []) listener({ url: 'about:srcdoc', isMainFrame: false, isSameDocument: false });
	};

	const waiting = actions['site.server.start']({ site });
	for (let waited = 0; waited < 50 && controlRequests(win).length === 0; waited++) await new Promise((resolve) => setImmediate(resolve));
	frameLoads();
	// The request that was out is still answered by the page it was sent to.
	await main.invoke('control:reply', controlRequests(win)[0].id, { ok: true, result: { url: 'http://127.0.0.1:9400', started: true } });
	assert.deepEqual(await waiting, { site, url: 'http://127.0.0.1:9400', started: true });

	// And the next one is sent at once: the page was never marked as gone.
	const next = actions['site.server.stop']({ site });
	for (let waited = 0; waited < 50 && controlRequests(win).length === 1; waited++) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(controlRequests(win).length, 2, 'not left waiting for a page to say it is listening');
	await main.invoke('control:reply', controlRequests(win)[1].id, { ok: true, result: { stopped: true } });
	assert.deepEqual(await next, { site, stopped: true });
});

test('what an action was sent beside the site reaches the window, and what a refusal carries beside its sentence reaches the tool', async (t) => {
	const site = tempDir(t, 'ipc-wiring-control-params-');
	const settings = fakeSettingsStore({ sites: [site], preferences: { toolAccess: true } });
	const { main, actions } = await controlWiring(t, settings);
	const [win] = main.windows;
	await main.invoke('control:ready');
	const next = async (count) => {
		for (let waited = 0; waited < 50 && controlRequests(win).length < count; waited++) await new Promise((resolve) => setImmediate(resolve));
		return controlRequests(win)[count - 1];
	};

	const ran = actions['site.script.run']({ site, script: 'build' });
	const request = await next(1);
	assert.deepEqual({ ...request, id: null }, { id: null, action: 'site.script.run', sitePath: site, params: { script: 'build' } });
	await main.invoke('control:reply', request.id, { ok: false, code: 'script-failed', error: 'npm run build exited with code 1.', output: 'Error: boom' });
	await assert.rejects(ran, (e) => e.code === 'script-failed' && e.detail.output === 'Error: boom');

	// A new site is about no site: the window is asked with none, and the
	// answer names the one it made.
	const made = actions['sites.create']({ name: 'Demo', project: 'gutenberg', folder: path.join(os.tmpdir(), 'sites') });
	const creation = await next(2);
	assert.deepEqual({ ...creation, id: null }, { id: null, action: 'sites.create', sitePath: null, params: { name: 'Demo', project: 'gutenberg', folder: path.join(os.tmpdir(), 'sites') } });
	await main.invoke('control:reply', creation.id, { ok: true, result: { site: '/sites/demo', name: 'Demo', project: 'gutenberg' } });
	assert.deepEqual(await made, { site: '/sites/demo', name: 'Demo', project: 'gutenberg' });

	// A folder that is not a full path is refused before the window is asked.
	for (const folder of ['sites', '', 7, null]) {
		await assert.rejects(actions['sites.create']({ name: 'Demo', folder }), (e) => e.code === 'invalid-request', String(folder));
	}
	assert.equal(controlRequests(win).length, 2);
});
