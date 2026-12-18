'use strict';

/**
 * The app's settings (#559): what each one is called in the store, what it
 * falls back to, and what it accepts.
 *
 * They are app-wide, under `preferences` in the one electron-store beside the
 * contributor's WordPress.org handle and the event they are at: a setting is
 * a fact about the person or their machine, not a property of a checkout.
 * The window reads them once and holds what main last answered, so a change
 * applies to the next thing that asks the window for one.
 *
 * A value is checked here and not only in the window, because the window is
 * not the only thing that writes the store, and because a setting becomes
 * something the app does: the folder is where it makes a site. The module is
 * pure: it is handed what the disk says, so `node --test` covers it without
 * one (same convention as wporg-handle.cjs).
 */

const { __ } = require('@wordpress/i18n');
const { THEMES, normalizeHexColor, isHexColor, LIGHT_BACKGROUND, PRIMARY } = require('./theme.cjs');

// What the quit setting can be.
const QUIT_BEHAVIOURS = ['stop', 'restart'];

// A colour of the custom theme (#560): kept as `#rrggbb`, from three or six
// hex digits as typed; nothing for the fallback.
function acceptColor(value) {
	if (value === null || value === undefined || value === '') return { ok: true, value: null };
	const color = normalizeHexColor(value);
	if (!color) return { ok: false, error: __('Choose a colour as six hex digits, like #3858e9.') };
	return { ok: true, value: color };
}

// A switch: on or off, and nothing for the fallback.
function acceptSwitch(value) {
	if (value === null || value === undefined) return { ok: true, value: null };
	if (typeof value !== 'boolean') return { ok: false, error: __('Choose on or off.') };
	return { ok: true, value };
}

/**
 * Each setting by the key it is stored under: what it falls back to, and
 * `accept(value, deps)`, which gives back the value to store or a refusal
 * for the contributor, not for a log.
 */
const SETTINGS = {
	// The language the app shows: one it has a catalog for, English, or
	// nothing for the operating system's. The window shows a change after a
	// relaunch, since main applies the catalog as it starts.
	locale: {
		fallback: null,
		accept(value, { isLanguage }) {
			if (value === null || value === undefined || value === '') return { ok: true, value: null };
			if (typeof value !== 'string') return { ok: false, error: __('Choose a language.') };
			if (!isLanguage(value)) return { ok: false, error: __('The app has no translation for that language.') };
			return { ok: true, value };
		}
	},
	// The PHP a site's development server runs on, one of the versions the
	// bundled Playground has; applied at the next start of a server.
	phpVersion: {
		fallback: '8.3',
		accept(value, { isPhpVersion }) {
			if (value === null || value === undefined || value === '') return { ok: true, value: null };
			if (typeof value !== 'string' || !isPhpVersion(value)) return { ok: false, error: __('The app does not have that PHP version.') };
			return { ok: true, value };
		}
	},
	// WP_DEBUG and SCRIPT_DEBUG, on unless turned off here; the rest of the
	// constants a server is booted with are wp-debug-constants.js's and not
	// anyone's to change.
	wpDebug: { fallback: true, accept: acceptSwitch },
	scriptDebug: { fallback: true, accept: acceptSwitch },
	// Xdebug in the server's PHP, for step debugging (#723). Off unless
	// turned on: it slows every request, and most contributors never attach
	// a debugger.
	xdebug: { fallback: false, accept: acceptSwitch },
	// What starts when a site is opened: its development server, its build
	// watch, both or neither. Off unless turned on: a server is minutes of
	// CPU on a laptop at a Contributor Day.
	autoStartServer: { fallback: false, accept: acceptSwitch },
	autoStartWatch: { fallback: false, accept: acceptSwitch },
	// What happens to running servers and watches when the app quits: they
	// are stopped either way, since the quit sweep ends every child the app
	// started; 'restart' remembers which sites had one and starts them
	// again at the next launch.
	quitBehavior: {
		fallback: 'stop',
		accept(value) {
			if (value === null || value === undefined || value === '') return { ok: true, value: null };
			if (!QUIT_BEHAVIOURS.includes(value)) return { ok: false, error: __('Choose what happens when the app quits.') };
			return { ok: true, value };
		}
	},
	// The window's theme (#560): light, dark, the operating system's, which
	// is the fallback, or custom, the two colours below. Main applies it to
	// Electron's native theme, and the window follows what Chromium then
	// says of the colour scheme, and the colours.
	theme: {
		fallback: 'system',
		accept(value) {
			if (value === null || value === undefined || value === '') return { ok: true, value: null };
			if (!THEMES.includes(value)) return { ok: false, error: __('Choose light, dark, your system’s theme, or custom.') };
			return { ok: true, value };
		}
	},
	// The custom theme's colours: the background its surfaces are built
	// from, and the primary colour; the design system builds the rest. They
	// start as the light theme's.
	customBackground: { fallback: LIGHT_BACKGROUND, accept: acceptColor },
	customPrimary: { fallback: PRIMARY, accept: acceptColor },
	// The folder new sites are made in, each in a subfolder of its own. Unset,
	// the create-site dialog asks for one every time, as it did before. The
	// path is kept as the system's dialog gave it: a folder's name can end in
	// a space, and trimmed it would be another folder's.
	newSiteLocation: {
		fallback: null,
		accept(value, { isAbsolute, isDirectory }) {
			if (value === null || value === undefined) return { ok: true, value: null };
			if (typeof value !== 'string') return { ok: false, error: __('Choose a folder.') };
			if (!value.trim()) return { ok: true, value: null };
			if (!isAbsolute(value)) return { ok: false, error: __('Choose a folder by its full path.') };
			if (!isDirectory(value)) return { ok: false, error: __('That folder does not exist.') };
			return { ok: true, value };
		}
	},
	// Whether a tool outside the window may change a site through the
	// `toolkit` command (#764): create one, link a ticket, start a server.
	// Off unless turned on. It also covers reading a site's caught mail,
	// which can carry a password reset link. The list of sites and a site's
	// log need no switch: they are what the settings file beside the socket
	// and the site's own folder already say.
	toolAccess: { fallback: false, accept: acceptSwitch },
	// The editor a file of "Changed files" opens in (#738), by its id in
	// editor-launch.js's table, or nothing to ask each time. An id and not a
	// path: what is launched is still the path detection finds, so an editor
	// uninstalled since is as if none were set.
	editor: {
		fallback: null,
		accept(value, { isEditor }) {
			if (value === null || value === undefined || value === '') return { ok: true, value: null };
			if (typeof value !== 'string' || !isEditor(value)) return { ok: false, error: __('Choose one of the editors the app found.') };
			return { ok: true, value };
		}
	}
};

/**
 * Every setting, as the window shows it: what the store holds where it holds
 * one, and the fallback where it does not or where what it holds is not of
 * the setting's kind.
 *
 * Only the kind is checked here, and not what the disk says: a folder that
 * has gone since it was chosen is still the folder that was chosen, and the
 * create-site dialog says where a site would go before anything is made.
 *
 * @param {Object} [preferences] The store's `preferences`.
 * @return {Object} One value per key of SETTINGS.
 */
function readSettings(preferences = {}) {
	const stored = preferences && typeof preferences === 'object' ? preferences : {};
	const text = (key) => (typeof stored[key] === 'string' && stored[key] ? stored[key] : SETTINGS[key].fallback);
	const flag = (key) => (typeof stored[key] === 'boolean' ? stored[key] : SETTINGS[key].fallback);
	const color = (key) => (isHexColor(stored[key]) ? stored[key] : SETTINGS[key].fallback);
	return {
		locale: text('locale'),
		phpVersion: text('phpVersion'),
		wpDebug: flag('wpDebug'),
		scriptDebug: flag('scriptDebug'),
		xdebug: flag('xdebug'),
		autoStartServer: flag('autoStartServer'),
		autoStartWatch: flag('autoStartWatch'),
		quitBehavior: QUIT_BEHAVIOURS.includes(stored.quitBehavior) ? stored.quitBehavior : SETTINGS.quitBehavior.fallback,
		theme: THEMES.includes(stored.theme) ? stored.theme : SETTINGS.theme.fallback,
		customBackground: color('customBackground'),
		customPrimary: color('customPrimary'),
		newSiteLocation: text('newSiteLocation'),
		toolAccess: flag('toolAccess'),
		editor: text('editor')
	};
}

/**
 * Whether `value` may be stored as the setting `key`, and in what form.
 *
 * @param {string}   key
 * @param {*}        value
 * @param {Object}   deps
 * @param {Function} deps.isAbsolute   Whether a path is a full one on this platform.
 * @param {Function} deps.isDirectory  Whether a path is a folder on this machine.
 * @param {Function} deps.isLanguage   Whether a tag is one of the languages the app can show.
 * @param {Function} deps.isPhpVersion Whether a version is one the bundled Playground has.
 * @param {Function} deps.isEditor     Whether an id is one of the editors detection knows.
 * @return {{ok: true, value: *}|{ok: false, error: string}} The value to store, or why not.
 */
function acceptSetting(key, value, deps) {
	const setting = Object.hasOwn(SETTINGS, key) ? SETTINGS[key] : null;
	if (!setting) return { ok: false, error: __('There is no such setting.') };
	return setting.accept(value, deps);
}

module.exports = { SETTINGS, readSettings, acceptSetting };
