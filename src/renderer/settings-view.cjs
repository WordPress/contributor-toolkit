'use strict';

/**
 * What the settings dialog says where it has a decision to make (#559).
 *
 * Kept as a pure module so it can be unit tested without a DOM, as the other
 * `src/renderer/*.cjs` modules are; the dialog's component renders what this
 * returns.
 */

const { __, _x, sprintf } = require('@wordpress/i18n');
const { normalizeHexColor } = require('../theme.cjs');

/**
 * The line under "GitHub": whose account the app holds, or why none.
 *
 * `account` is what `github:account` answers, or null while it has not: the
 * dialog asks when it opens, and says so until the answer is there rather
 * than saying "not signed in" of an account it has not read yet.
 *
 * @param {?{login: ?string, configured: boolean}} account
 * @return {{text: string, canSignOut: boolean}} The sentence, and whether there is an account to sign out of.
 */
function githubAccountLine(account) {
	if (!account) return { text: __('Reading…'), canSignOut: false };
	if (!account.configured) return { text: __('Sign-in is not set up in this build.'), canSignOut: false };
	if (account.login) {
		// translators: %s: a GitHub username.
		return { text: sprintf(__('Signed in as %s.'), account.login), canSignOut: true };
	}
	return { text: __('Not signed in. The app asks you to sign in when you open a pull request.'), canSignOut: false };
}

/**
 * What stands in place of the folder new sites go in, when there is none to
 * show: that the settings have not been read yet, or that none is set.
 *
 * @param {?Object} settings What main answered, or null while it has not.
 * @return {string}
 */
function newSiteLocationNote(settings) {
	if (!settings) return __('Reading…');
	return __('Not set: the create-site dialog asks each time.');
}

// What the language control's entry for no choice is called.
const SYSTEM_LANGUAGE = 'system';

/**
 * The entries of the language control: the system's language first, then
 * the languages the app has, and the one the window started in where it is
 * none of them (a catalog that is gone since, or a locale typed into the
 * store), so that the control shows what is set rather than nothing.
 *
 * @param {?Array<{tag: string, label: string}>} languages What main offers, or null while it has not answered.
 * @param {?string}                              locale    The language the window started in, or null for the system's.
 * @return {Array<{value: string, label: string}>}
 */
function languageItems(languages, locale) {
	const items = [{ value: SYSTEM_LANGUAGE, label: __('Your system’s language') }];
	for (const language of languages || []) items.push({ value: language.tag, label: language.label });
	if (locale && !items.some((item) => item.value === locale)) items.push({ value: locale, label: locale });
	return items;
}

/**
 * What a choice in the language control is kept as: the system's entry is
 * kept as no choice.
 *
 * @param {string} choice The value of the entry chosen.
 * @return {?string}
 */
function languageValue(choice) {
	return choice === SYSTEM_LANGUAGE ? null : choice;
}

/**
 * Whether the language the window is in is no longer the one set, so that
 * the dialog offers the relaunch that applies it.
 *
 * @param {?Object} settings What main holds now.
 * @param {?Object} loaded   What main held when the window read the settings.
 * @return {boolean}
 */
function languageChanged(settings, loaded) {
	if (!settings || !loaded) return false;
	return (settings.locale || null) !== (loaded.locale || null);
}

/**
 * Which PHP version the control shows as chosen, and what it says of one
 * that is set but not among the versions the build has: a release can bump
 * the bundled Playground past a version a contributor chose. The server
 * then starts on the fallback, and the control shows that and says why,
 * rather than showing a choice that is not what runs.
 *
 * @param {Object}  root0
 * @param {?Array}  root0.versions What the build has, or null while it has not answered.
 * @param {?string} root0.fallback What a server starts on when nothing is chosen, or null likewise.
 * @param {?string} root0.stored   What is set, or null for the fallback.
 * @return {{value: ?string, note: string}} The version to show as chosen, and a note or ''.
 */
function phpVersionChoice({ versions, fallback, stored }) {
	if (!versions || !fallback) return { value: null, note: '' };
	if (!stored || versions.includes(stored)) return { value: stored || fallback, note: '' };
	return {
		value: fallback,
		// translators: %1$s: a PHP version that was chosen; %2$s: the PHP version used instead.
		note: sprintf(__('PHP %1$s was chosen, but this version of the app does not have it; servers start on PHP %2$s.'), stored, fallback)
	};
}

/**
 * The entries of the control for what happens on quit (#559). Two and not
 * the prototype's three: its "keep sites running" would leave children past
 * the quit, which the quit sweep exists to end.
 *
 * @return {Array<{value: string, label: string}>}
 */
function quitItems() {
	return [
		{ value: 'stop', label: __('Stop them') },
		{ value: 'restart', label: __('Stop them, and start them again next time') }
	];
}

/**
 * The entries of the theme control (#560): light, dark, the operating
 * system's, or custom, a background and a primary colour of the
 * contributor's own.
 *
 * @return {Array<{value: string, label: string}>}
 */
function themeItems() {
	return [
		{ value: 'light', label: _x('Light', 'the window’s theme') },
		{ value: 'dark', label: _x('Dark', 'the window’s theme') },
		{ value: 'system', label: _x('System', 'the window’s theme: the operating system’s') },
		{ value: 'custom', label: _x('Custom', 'the window’s theme: two colours of one’s own') }
	];
}

/**
 * What a colour field shows after main has answered a keep (#560): the
 * colour as kept where it was kept, so `F80` reads `#ff8800`; what was kept
 * before where it was refused; and whatever is in the field now where that
 * is no longer what was sent, since the contributor has typed on while main
 * answered and the answer is to an older draft.
 *
 * @param {Object}  root0
 * @param {string}  root0.current What the field holds now.
 * @param {string}  root0.sent    What was sent to be kept.
 * @param {boolean} root0.ok      Whether main kept it.
 * @param {string}  root0.kept    The colour kept, as main holds it after the answer.
 * @return {string} What the field shows.
 */
function colorFieldDraft({ current, sent, ok, kept }) {
	if (current !== sent) return current;
	return ok ? (normalizeHexColor(sent) ?? kept) : kept;
}

/**
 * What the colour picker beside a field holds: the colour being typed, or
 * the colour kept while what is typed is no colour, since a picker cannot
 * hold anything else.
 *
 * @param {string} draft What the field holds.
 * @param {string} kept  The colour kept.
 * @return {string} `#rrggbb`.
 */
function pickerValue(draft, kept) {
	return normalizeHexColor(draft) ?? kept;
}

/**
 * What the next launch starts for a site, from the list the last quit left:
 * its server, its watch, both, or nothing.
 *
 * @param {?{servers: string[], watches: string[]}} resume   The list, or null while it has not been read.
 * @param {string}                                  sitePath
 * @return {?{server: boolean, watch: boolean}} What to start, or null for nothing.
 */
function resumeFor(resume, sitePath) {
	if (!resume) return null;
	const server = (resume.servers || []).includes(sitePath);
	const watch = (resume.watches || []).includes(sitePath);
	return server || watch ? { server, watch } : null;
}

// What the editor control's entry for no choice is called.
const ASK_FOR_EDITOR = 'ask';

/**
 * The entries of the editor control (#738): asking each time, then the
 * editors detection found on this machine, and the one set where it is
 * none of them (uninstalled since), by the table's name for it, or its id
 * where the table has none, so that the control shows what is set rather
 * than nothing.
 *
 * @param {?Array<{id: string, name: string}>} editors What detection found, or null while it has not answered.
 * @param {?string}                            editor  The id set, or null to ask.
 * @param {?Object<string, string>}            [names] Every editor the table knows, name by id.
 * @return {Array<{value: string, label: string}>}
 */
function editorItems(editors, editor, names = null) {
	const items = [{ value: ASK_FOR_EDITOR, label: __('Ask each time') }];
	for (const found of editors || []) items.push({ value: found.id, label: found.name });
	if (editor && !items.some((item) => item.value === editor)) items.push({ value: editor, label: editorName(editor, names) });
	return items;
}

/**
 * What an editor set in Settings is called where detection no longer finds
 * it (#738): the table's name for it, or its id where the table has none.
 *
 * @param {string}                  editor  The id set.
 * @param {?Object<string, string>} [names] Every editor the table knows, name by id.
 * @return {string}
 */
function editorName(editor, names = null) {
	return names?.[editor] || editor;
}

/**
 * Whether the editor set is one detection no longer finds (#738), so that the
 * setting can go back to asking rather than keep naming an editor that is not
 * there. Only a detection that answered can say so: a lookup that failed, or
 * has not answered, found nothing either way.
 *
 * @param {?Array<{id: string}>} editors What detection found, or null when it did not answer.
 * @param {?string}              editor  The id set, or null to ask.
 * @return {boolean}
 */
function editorGone(editors, editor) {
	return Boolean(editor) && Array.isArray(editors) && !editors.some((found) => found.id === editor);
}

/**
 * What a choice in the editor control is kept as: asking each time is kept
 * as no choice.
 *
 * @param {string} choice The value of the entry chosen.
 * @return {?string}
 */
function editorValue(choice) {
	return choice === ASK_FOR_EDITOR ? null : choice;
}

/**
 * What the Tools tab says of the `toolkit` command (#764): its path, quoted
 * as a shell wants it, since on macOS the path has a space in it; or why
 * there is none to show.
 *
 * `command` is what `control:command` answers, or null while it has not.
 *
 * @param {?{ok: boolean, path?: string}} command
 * @return {{text: string, copy: ?string}} What to show, and what Copy puts on the clipboard, or null for nothing to copy.
 */
function toolkitCommandLine(command) {
	if (!command) return { text: __('Reading…'), copy: null };
	if (!command.ok || !command.path) {
		return { text: __('The command is not available. Quit the app and open it again; if it is still missing, the app log says why.'), copy: null };
	}
	const quoted = `"${command.path}"`;
	return { text: quoted, copy: quoted };
}

/**
 * The MCP server entry the Tools tab copies (#769), in the `mcpServers` shape
 * MCP clients read from their configuration: the `toolkit` command, started
 * with `mcp`. Not translated: it is read by a program.
 *
 * On Windows the command is a batch file, which a client written in Node
 * cannot start without a shell, so the entry starts it through cmd.exe.
 *
 * @param {?{ok: boolean, path?: string}} command  What `control:command` answers, or null while it has not.
 * @param {string}                        platform `process.platform`.
 * @return {?string} The JSON to copy, or null for nothing to copy.
 */
function mcpClientConfig(command, platform) {
	if (!command || !command.ok || !command.path) return null;
	const server = platform === 'win32'
		// /d: no AutoRun from the registry first, which could print on the
		// stdout that carries nothing but the protocol. Node's own shell
		// spawn on Windows passes it for the same reason.
		? { command: 'cmd', args: ['/d', '/c', command.path, 'mcp'] }
		: { command: command.path, args: ['mcp'] };
	return JSON.stringify({ mcpServers: { 'wordpress-contributor-toolkit': server } }, null, 2);
}

module.exports = { toolkitCommandLine, mcpClientConfig, editorItems, editorGone, editorName, editorValue, ASK_FOR_EDITOR, githubAccountLine, newSiteLocationNote, languageItems, languageValue, languageChanged, phpVersionChoice, quitItems, themeItems, colorFieldDraft, pickerValue, resumeFor, SYSTEM_LANGUAGE };
