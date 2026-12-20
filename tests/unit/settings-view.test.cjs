'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { toolkitCommandLine, mcpClientConfig, editorItems, editorGone, editorName, editorValue, ASK_FOR_EDITOR, githubAccountLine, newSiteLocationNote, languageItems, languageValue, languageChanged, phpVersionChoice, quitItems, themeItems, colorFieldDraft, pickerValue, resumeFor, SYSTEM_LANGUAGE } = require('../../src/renderer/settings-view.cjs');

test('the GitHub line says the account is still being read, and offers no sign-out, until it is', () => {
	assert.deepEqual(githubAccountLine(null), { text: 'Reading…', canSignOut: false });
	assert.deepEqual(githubAccountLine(undefined), { text: 'Reading…', canSignOut: false });
});

test('the GitHub line names the account that is signed in, and only then offers to sign out', () => {
	assert.deepEqual(githubAccountLine({ login: 'janedoe', configured: true }), { text: 'Signed in as janedoe.', canSignOut: true });
	assert.deepEqual(githubAccountLine({ login: null, configured: true }), {
		text: 'Not signed in. The app asks you to sign in when you open a pull request.',
		canSignOut: false
	});
});

test('the GitHub line says when sign-in is not set up in this build, whatever else the account says', () => {
	assert.deepEqual(githubAccountLine({ login: 'janedoe', configured: false }), { text: 'Sign-in is not set up in this build.', canSignOut: false });
});

test('the folder note says the settings are still being read until they are, and then that none is set', () => {
	assert.equal(newSiteLocationNote(null), 'Reading…');
	assert.equal(newSiteLocationNote(undefined), 'Reading…');
	assert.equal(newSiteLocationNote({ newSiteLocation: null }), 'Not set: the create-site dialog asks each time.');
});

test('the language entries are the system\'s first, then what the app has, and the one set if it is none of them', () => {
	const languages = [{ tag: 'de', label: 'Deutsch' }, { tag: 'en', label: 'English' }];
	assert.deepEqual(languageItems(languages, null), [
		{ value: SYSTEM_LANGUAGE, label: 'Your system’s language' },
		{ value: 'de', label: 'Deutsch' },
		{ value: 'en', label: 'English' }
	]);
	assert.deepEqual(languageItems(languages, 'de').map((item) => item.value), [SYSTEM_LANGUAGE, 'de', 'en']);
	assert.deepEqual(languageItems(languages, 'fr').at(-1), { value: 'fr', label: 'fr' });
	assert.deepEqual(languageItems(null, 'en-XA').map((item) => item.value), [SYSTEM_LANGUAGE, 'en-XA']);
});

test('the language has changed when what is set is no longer what the window started in', () => {
	assert.equal(languageChanged(null, null), false);
	assert.equal(languageChanged({ locale: 'de' }, null), false);
	assert.equal(languageChanged({ locale: null }, { locale: null }), false);
	assert.equal(languageChanged({ locale: 'de' }, { locale: 'de' }), false);
	assert.equal(languageChanged({ locale: 'de' }, { locale: null }), true);
	assert.equal(languageChanged({ locale: null }, { locale: 'de' }), true);
});

test('the system\'s entry is kept as no choice, and a language as itself', () => {
	assert.equal(languageValue(SYSTEM_LANGUAGE), null);
	assert.equal(languageValue('de'), 'de');
	assert.equal(languageValue('en'), 'en');
});

test('the PHP version shown as chosen is the one set, the fallback when none is, and nothing until the build has answered', () => {
	const versions = ['8.5', '8.4', '8.3'];
	assert.deepEqual(phpVersionChoice({ versions: null, fallback: null, stored: '8.4' }), { value: null, note: '' });
	assert.deepEqual(phpVersionChoice({ versions, fallback: '8.3', stored: null }), { value: '8.3', note: '' });
	assert.deepEqual(phpVersionChoice({ versions, fallback: '8.3', stored: '8.4' }), { value: '8.4', note: '' });
});

test('a version set that the build no longer has shows the fallback as chosen, and says why', () => {
	assert.deepEqual(phpVersionChoice({ versions: ['8.5', '8.4', '8.3'], fallback: '8.3', stored: '7.4' }), {
		value: '8.3',
		note: 'PHP 7.4 was chosen, but this version of the app does not have it; servers start on PHP 8.3.'
	});
});

test('the quit control offers stop and restart, and not the prototype\'s leaving them running', () => {
	assert.deepEqual(quitItems().map((item) => item.value), ['stop', 'restart']);
	assert.ok(quitItems().every((item) => item.label));
});

test('the theme control offers light, dark, system and custom, in that order (#560)', () => {
	assert.deepEqual(themeItems(), [
		{ value: 'light', label: 'Light' },
		{ value: 'dark', label: 'Dark' },
		{ value: 'system', label: 'System' },
		{ value: 'custom', label: 'Custom' }
	]);
});

test('a colour field shows the colour as kept after a keep, what was kept after a refusal, and newer typing over an older answer (#560)', () => {
	assert.equal(colorFieldDraft({ current: 'F80', sent: 'F80', ok: true, kept: '#3858e9' }), '#ff8800');
	assert.equal(colorFieldDraft({ current: '#ff8800', sent: '#ff8800', ok: true, kept: '#ff8800' }), '#ff8800');
	assert.equal(colorFieldDraft({ current: 'navy', sent: 'navy', ok: false, kept: '#102030' }), '#102030');
	// Main answered a draft the field no longer holds.
	assert.equal(colorFieldDraft({ current: '#1020', sent: 'navy', ok: false, kept: '#102030' }), '#1020');
	assert.equal(colorFieldDraft({ current: '#10203', sent: '#102030', ok: true, kept: '#102030' }), '#10203');
});

test('the picker holds the colour being typed, and the colour kept while what is typed is no colour (#560)', () => {
	assert.equal(pickerValue('#204060', '#102030'), '#204060');
	assert.equal(pickerValue('ABC', '#102030'), '#aabbcc');
	assert.equal(pickerValue('nav', '#102030'), '#102030');
	assert.equal(pickerValue('', '#102030'), '#102030');
});

test('what the next launch starts for a site comes from the list the quit left', () => {
	const resume = { servers: ['/a', '/both'], watches: ['/w', '/both'] };
	assert.deepEqual(resumeFor(resume, '/a'), { server: true, watch: false });
	assert.deepEqual(resumeFor(resume, '/w'), { server: false, watch: true });
	assert.deepEqual(resumeFor(resume, '/both'), { server: true, watch: true });
	assert.equal(resumeFor(resume, '/other'), null);
	assert.equal(resumeFor(null, '/a'), null);
	assert.equal(resumeFor({}, '/a'), null);
});

test('the editor entries are asking each time, then what detection found, and the one set if it is none of them (#738)', () => {
	const first = { value: ASK_FOR_EDITOR, label: 'Ask each time' };
	const found = [{ id: 'vscode', name: 'Visual Studio Code' }, { id: 'cursor', name: 'Cursor' }];
	assert.deepEqual(editorItems(null, null), [first]);
	assert.deepEqual(editorItems(found, 'cursor'), [first, { value: 'vscode', label: 'Visual Studio Code' }, { value: 'cursor', label: 'Cursor' }]);
	// Uninstalled since: by the table's name, and by its id only where the
	// table has none for it.
	assert.deepEqual(editorItems([found[0]], 'cursor', { vscode: 'Visual Studio Code', cursor: 'Cursor' }), [first, { value: 'vscode', label: 'Visual Studio Code' }, { value: 'cursor', label: 'Cursor' }]);
	assert.deepEqual(editorItems([found[0]], 'cursor'), [first, { value: 'vscode', label: 'Visual Studio Code' }, { value: 'cursor', label: 'cursor' }]);
});

test('an editor no longer found is called by the table\'s name, or by its id where the table has none (#738)', () => {
	assert.equal(editorName('cursor', { cursor: 'Cursor' }), 'Cursor');
	assert.equal(editorName('cursor', { vscode: 'Visual Studio Code' }), 'cursor');
	assert.equal(editorName('cursor'), 'cursor');
});

test('the editor set is gone only when a detection that answered does not find it (#738)', () => {
	const found = [{ id: 'vscode' }];
	assert.equal(editorGone(found, 'cursor'), true);
	assert.equal(editorGone(found, 'vscode'), false);
	assert.equal(editorGone(found, null), false);
	// Not answered yet, or failed: nothing is known to be gone.
	assert.equal(editorGone(null, 'cursor'), false);
});

test('asking each time is kept as no choice, and an editor as its id (#738)', () => {
	assert.equal(editorValue(ASK_FOR_EDITOR), null);
	assert.equal(editorValue('cursor'), 'cursor');
});

test('the Tools tab shows the toolkit command quoted, as a shell needs a path with a space in it, and copies the same', () => {
	assert.deepEqual(toolkitCommandLine(null), { text: 'Reading…', copy: null });

	const mac = '/Users/jane/Library/Application Support/WordPress Contributor Toolkit/bin/toolkit';
	assert.deepEqual(toolkitCommandLine({ ok: true, path: mac }), { text: `"${mac}"`, copy: `"${mac}"` });

	// The app could not start answering tools: nothing to copy, and why.
	for (const none of [{ ok: false }, { ok: true }, { ok: true, path: '' }]) {
		const line = toolkitCommandLine(none);
		assert.equal(line.copy, null);
		assert.match(line.text, /not available/);
	}
});

test('the Tools tab copies an MCP entry that starts the toolkit command with mcp, through cmd.exe on Windows', () => {
	const mac = '/Users/jane/Library/Application Support/WordPress Contributor Toolkit/bin/toolkit';
	assert.deepEqual(JSON.parse(mcpClientConfig({ ok: true, path: mac }, 'darwin')), {
		mcpServers: { 'wordpress-contributor-toolkit': { command: mac, args: ['mcp'] } }
	});
	const win = 'C:\\Users\\Jane Doe\\AppData\\Roaming\\WordPress Contributor Toolkit\\bin\\toolkit.cmd';
	assert.deepEqual(JSON.parse(mcpClientConfig({ ok: true, path: win }, 'win32')), {
		mcpServers: { 'wordpress-contributor-toolkit': { command: 'cmd', args: ['/d', '/c', win, 'mcp'] } }
	});
	for (const none of [null, { ok: false }, { ok: true }, { ok: true, path: '' }]) assert.equal(mcpClientConfig(none, 'darwin'), null);
});
