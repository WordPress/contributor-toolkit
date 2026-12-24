const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { nodeShim, cliShim, nodeExecPath, COMPAT_FLAG } = require('../../src/node-shims.cjs');

const EXEC = {
	darwin: '/Applications/App.app/Contents/MacOS/App',
	win32: 'C:\\Program Files\\App\\App.exe'
};
const COMPAT = {
	darwin: '/tmp/electron-node-shims-42/electron-node-compat.js',
	win32: 'C:\\Users\\JuanMa\\AppData\\Local\\Temp\\electron-node-shims-42\\electron-node-compat.js'
};

// Every shim, on every platform, has to carry the preload. Missing it on one of
// them is exactly the shape of this bug: a build that runs away only through
// whichever entry point was forgotten.
test('every shim preloads the compat patch, on every platform', () => {
	for (const platform of ['darwin', 'win32']) {
		const shims = {
			node: nodeShim({ execPath: EXEC[platform], compatPath: COMPAT[platform], platform }),
			npm: cliShim({
				execPath: EXEC[platform],
				compatPath: COMPAT[platform],
				cliPath: 'npm-cli.js',
				platform
			})
		};

		for (const [name, script] of Object.entries(shims)) {
			assert.ok(
				script.includes(`--require "${COMPAT[platform]}"`),
				`${platform} ${name} shim does not preload the patch`
			);
			assert.ok(script.includes(COMPAT_FLAG), `${platform} ${name} shim does not set the flag`);
			assert.ok(script.includes('ELECTRON_RUN_AS_NODE=1'), `${platform} ${name} shim`);
		}
	}
});

// The caller's own arguments must arrive untouched and *after* ours — a shim
// invoked as `node -e …` has to end up as `node --require … -e …`, not the other
// way round, or the script never runs.
test('the preload precedes the arguments the caller passed', () => {
	const posix = nodeShim({ execPath: EXEC.darwin, compatPath: COMPAT.darwin, platform: 'darwin' });
	assert.ok(posix.endsWith('"$@"\n'));
	assert.ok(posix.indexOf('--require') < posix.indexOf('"$@"'));

	const win = nodeShim({ execPath: EXEC.win32, compatPath: COMPAT.win32, platform: 'win32' });
	assert.ok(win.trimEnd().endsWith('%*'));
	assert.ok(win.indexOf('--require') < win.indexOf('%*'));
});

// The npm/npx shims run a CLI script; it has to sit between the preload and the
// caller's arguments, or npm would read `--require` as one of its own.
test('a CLI shim keeps the preload, the CLI and the arguments in order', () => {
	const npm = cliShim({
		execPath: EXEC.darwin,
		compatPath: COMPAT.darwin,
		cliPath: '/app/node_modules/npm/bin/npm-cli.js',
		platform: 'darwin'
	});

	assert.ok(npm.indexOf('--require') < npm.indexOf('npm-cli.js'));
	assert.ok(npm.indexOf('npm-cli.js') < npm.indexOf('"$@"'));
});

// The `toolkit` shim (#764) tells its CLI where the app listens. Those
// arguments are the app's, so they sit after the CLI, which reads them, and
// before the caller's, and are quoted: a profile path has a space in it on
// macOS ("Application Support").
test('a CLI shim puts the app\'s own arguments between the CLI and the caller\'s, quoted', () => {
	const posix = cliShim({
		execPath: EXEC.darwin,
		compatPath: null,
		cliPath: '/app/src/cli.cjs',
		cliArgs: ['--endpoint', '/Users/dev/Library/Application Support/Toolkit/control.sock'],
		platform: 'darwin'
	});
	assert.ok(posix.includes('"/app/src/cli.cjs" "--endpoint" "/Users/dev/Library/Application Support/Toolkit/control.sock" "$@"'));
	assert.ok(posix.includes('ELECTRON_RUN_AS_NODE=1'));
	assert.ok(!posix.includes('--require'), 'the CLI is the app\'s own and needs no compat preload');

	const win = cliShim({
		execPath: EXEC.win32,
		compatPath: null,
		cliPath: 'C:\\app\\src\\cli.cjs',
		cliArgs: ['--endpoint', '\\\\.\\pipe\\wpct-control-0123456789abcdef'],
		platform: 'win32'
	});
	// Run from a person's own cmd.exe, the shim must not leave Electron's
	// run-as-Node switch set in that window once it has finished.
	assert.ok(win.includes('setlocal') && win.indexOf('setlocal') < win.indexOf('set ELECTRON_RUN_AS_NODE=1'));
	assert.ok(win.includes('"C:\\app\\src\\cli.cjs" "--endpoint" "\\\\.\\pipe\\wpct-control-0123456789abcdef" %*'));

	// A shim given none is byte for byte what it was.
	const npm = cliShim({ execPath: EXEC.darwin, compatPath: COMPAT.darwin, cliPath: 'npm-cli.js', platform: 'darwin' });
	assert.ok(npm.includes('"npm-cli.js" "$@"'));
});

// Paths are interpolated into quoted arguments, so a space must not split them.
// This is the failure mode that would only ever appear on someone else's machine.
test('a path with spaces stays one argument', () => {
	const spaced = '/Users/Juan Ma/Library/Application Support/electron-node-compat.js';
	const shim = nodeShim({ execPath: '/Apps/My App/App', compatPath: spaced, platform: 'darwin' });

	assert.ok(shim.includes(`--require "${spaced}"`));
	assert.ok(shim.includes('"/Apps/My App/App"'));
});

// Windows keeps its native separators here. Unlike NODE_OPTIONS — which Node
// re-tokenises, eating backslashes as escapes — a quoted command-line argument
// is taken literally, so there is nothing to work around.
test('the Windows shim keeps backslashes in the preload path', () => {
	const shim = nodeShim({ execPath: EXEC.win32, compatPath: COMPAT.win32, platform: 'win32' });

	assert.ok(shim.includes(`--require "${COMPAT.win32}"`));
	assert.ok(shim.includes('\\'));
	assert.ok(shim.startsWith('@echo off\r\n'));
});

// Copying the patch out of the bundle is best-effort. Without it the shim must
// still be a working shim — a build that cannot be patched has to keep running.
test('a shim without a patch to preload is still a valid shim', () => {
	const posix = nodeShim({ execPath: '/opt/App/app', compatPath: null, platform: 'linux' });
	assert.equal(posix, '#!/usr/bin/env bash\nELECTRON_RUN_AS_NODE=1 "/opt/App/app" "$@"\n');
	const mac = nodeShim({ execPath: EXEC.darwin, compatPath: null, platform: 'darwin' });
	assert.ok(mac.endsWith(`ELECTRON_RUN_AS_NODE=1 "${EXEC.darwin}" \${wptk_opts[@]+"\${wptk_opts[@]}"} "$@"\n`));
	assert.ok(!mac.includes(COMPAT_FLAG));

	const win = nodeShim({ execPath: EXEC.win32, compatPath: null, platform: 'win32' });
	assert.ok(!win.includes('--require'));
	assert.ok(!win.includes(COMPAT_FLAG));
	assert.ok(win.includes('%*'));
});

// --- NODE_OPTIONS on macOS (#525) ------------------------------------------

// Runs a darwin shim for real, with a stand-in binary that prints each argument
// it receives on its own line, so the assertions read the argv Electron would.
// It also prints the NODE_OPTIONS it was given, which must be unset: the
// options arrive once, as arguments, never a second time from the environment.
// Unset, not empty: a signed Electron prints a node_main.cc warning for the
// variable merely being present, on every process a build starts.
// Under /bin/bash where there is one, the 3.2 that macOS ships, not whichever
// newer bash comes first on the runner's PATH.
function runShim(t, { cliPath = null, nodeOptions, args = [] } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-shims-test-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const binary = path.join(dir, 'Fake Electron');
	fs.writeFileSync(binary, '#!/usr/bin/env bash\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\nprintf \'NODE_OPTIONS=%s\\n\' "${NODE_OPTIONS-unset}"\n', { mode: 0o755 });
	// A file a glob would match, so an unquoted expansion would show up.
	fs.writeFileSync(path.join(dir, 'star-target'), '');
	const shimPath = path.join(dir, 'node');
	const script = cliPath
		? cliShim({ execPath: binary, compatPath: '/tmp/compat.js', cliPath, platform: 'darwin' })
		: nodeShim({ execPath: binary, compatPath: '/tmp/compat.js', platform: 'darwin' });
	fs.writeFileSync(shimPath, script, { mode: 0o755 });
	const env = { ...process.env };
	delete env.NODE_OPTIONS;
	if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions;
	const [command, argv] = fs.existsSync('/bin/bash') ? ['/bin/bash', [shimPath, ...args]] : [shimPath, args];
	const { status, stdout, stderr } = spawnSync(command, argv, { cwd: dir, env, encoding: 'utf8' });
	assert.equal(status, 0, stderr);
	const lines = stdout.split('\n').slice(0, -1);
	assert.equal(lines.pop(), 'NODE_OPTIONS=unset', 'Electron must not see the variable at all');
	return lines;
}

const skipOnWindows = { skip: process.platform === 'win32' && 'the POSIX shim runs under bash' };

// Electron on macOS removes NODE_OPTIONS in a process started by anything that
// is not the app (signed builds; unsigned ones read it), and the shim is a bash script. A Gutenberg build that sets
// `NODE_OPTIONS=--import=…` for a child therefore lost it, and the child failed.
test('the macOS shim hands NODE_OPTIONS to Electron as arguments (#525)', skipOnWindows, (t) => {
	assert.deepEqual(
		runShim(t, { nodeOptions: '--max-old-space-size=4096 --import=esbuild-esm-loader/register', args: ['tz.js', 'build'] }),
		['--require', '/tmp/compat.js', '--max-old-space-size=4096', '--import=esbuild-esm-loader/register', 'tz.js', 'build']
	);
});

test('NODE_OPTIONS is split the way Node splits it, not the way bash does (#525)', skipOnWindows, (t) => {
	const cases = [
		[undefined, []],
		['', []],
		['   ', []],
		['--a  --b', ['--a', '--b']],
		['--require "/a b/c.js"', ['--require', '/a b/c.js']],
		['--title="say \\"hi\\""', ['--title=say "hi"']],
		['--x="a\\\\b"', ['--x=a\\b']],
		['"" --a', ['--a']],
		['--glob=star-*', ['--glob=star-*']],
		['--dollar=$HOME', ['--dollar=$HOME']]
	];
	for (const [nodeOptions, expected] of cases) {
		assert.deepEqual(
			runShim(t, { nodeOptions, args: ['main.js', 'an arg with spaces'] }),
			['--require', '/tmp/compat.js', ...expected, 'main.js', 'an arg with spaces'],
			`NODE_OPTIONS=${JSON.stringify(nodeOptions)}`
		);
	}
});

// npm-cli itself gets the options, as under the system Node, ahead of the CLI
// so npm never sees them as its own. What npm then starts does not inherit
// them: Electron removed the variable from npm's environment.
test('the macOS npm shim forwards NODE_OPTIONS ahead of the CLI (#525)', skipOnWindows, (t) => {
	assert.deepEqual(
		runShim(t, { cliPath: '/app/npm-cli.js', nodeOptions: '--max-old-space-size=4096', args: ['run', 'build'] }),
		['--require', '/tmp/compat.js', '--max-old-space-size=4096', '/app/npm-cli.js', 'run', 'build']
	);
});

// Only macOS has the check. Linux Electron reads NODE_OPTIONS itself, and the
// Windows children get it through win-spawn-patch, so those shims stay as they were.
test('off macOS the shims do not touch NODE_OPTIONS (#525)', () => {
	const linux = nodeShim({ execPath: '/opt/App/app', compatPath: '/tmp/compat.js', platform: 'linux' });
	assert.equal(linux, '#!/usr/bin/env bash\nWPTK_NODE_COMPAT=1 ELECTRON_RUN_AS_NODE=1 "/opt/App/app" --require "/tmp/compat.js" "$@"\n');
	const win = nodeShim({ execPath: EXEC.win32, compatPath: COMPAT.win32, platform: 'win32' });
	assert.ok(!win.includes('NODE_OPTIONS'));
});

// --- nodeExecPath: which binary the shims exec (#518) ---------------------

// The two macOS layouts the app actually runs in.
const PACKAGED = '/Applications/WordPress Contributor Toolkit.app/Contents/MacOS/WordPress Contributor Toolkit';
const PACKAGED_HELPER = '/Applications/WordPress Contributor Toolkit.app/Contents/Frameworks/WordPress Contributor Toolkit Helper.app/Contents/MacOS/WordPress Contributor Toolkit Helper';
const DEV = '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
const DEV_HELPER = '/repo/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper';

// Records what was probed as well as answering, so a test can assert that the
// non-macOS paths never look at the filesystem at all.
function probe(present = []) {
	const asked = [];
	const exists = (p) => {
		asked.push(p);
		return present.includes(p);
	};
	exists.asked = asked;
	return exists;
}

// The packaged bundle is the one the bug was reported against: the main binary
// has no LSUIElement, the Helper does, so this is the whole fix in one line.
test('on macOS the packaged bundle resolves to its Helper', () => {
	const exists = probe([PACKAGED_HELPER]);
	assert.equal(nodeExecPath({ execPath: PACKAGED, platform: 'darwin', exists }), PACKAGED_HELPER);
});

// `npm start` runs from Electron's own dist, whose Helper is named after
// Electron rather than the product. Same derivation, different name — if the
// rule were hardcoded to the product name, development would silently keep the
// old behaviour and the bug would only be fixed for people who never see it.
test('on macOS the development Electron.app resolves to its Helper', () => {
	const exists = probe([DEV_HELPER]);
	assert.equal(nodeExecPath({ execPath: DEV, platform: 'darwin', exists }), DEV_HELPER);
});

// A layout with no Helper must degrade to what the app did before the fix: Dock
// tiles come back, builds still run. Spawning a path that is not there would
// turn a cosmetic bug into a build that never starts.
test('on macOS a missing Helper falls back to the main binary', () => {
	const exists = probe([]);
	assert.equal(nodeExecPath({ execPath: PACKAGED, platform: 'darwin', exists }), PACKAGED);
	assert.deepEqual(exists.asked, [PACKAGED_HELPER]);
});

// Windows and Linux have no such bundle, and #497/#512 fixed their symptom a
// different way. They must return the binary untouched and not even look.
test('off macOS the binary is returned untouched, with no filesystem probe', () => {
	for (const [platform, execPath] of [['win32', EXEC.win32], ['linux', '/opt/app/app']]) {
		const exists = probe([]);
		assert.equal(nodeExecPath({ execPath, platform, exists }), execPath);
		assert.deepEqual(exists.asked, [], `${platform} probed the filesystem`);
	}
});

// The resolved path is what gets interpolated into a shim, and every macOS
// bundle path has spaces in it. The Helper adds two more path components that
// each contain one, so this is the case most likely to break quoting.
test('a Helper path with spaces survives into a working shim', () => {
	const exists = probe([PACKAGED_HELPER]);
	const execPath = nodeExecPath({ execPath: PACKAGED, platform: 'darwin', exists });
	const shim = nodeShim({ execPath, compatPath: COMPAT.darwin, platform: 'darwin' });

	assert.ok(shim.includes(`"${PACKAGED_HELPER}"`));
	assert.ok(shim.includes(`--require "${COMPAT.darwin}"`));
	assert.ok(shim.includes('ELECTRON_RUN_AS_NODE=1'));
});

// The `toolkit` shim's arguments name the profile's folder, which is the
// person's to choose (#764). Inside double quotes bash still expands `$` and
// a backtick, and a batch file expands `%`.
test('what a shell would expand in a CLI shim\'s arguments reaches the CLI as written', { skip: process.platform === 'win32' && 'runs a bash shim' }, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wptk-shim-'));
	try {
		const cli = path.join(dir, 'cli.js');
		fs.writeFileSync(cli, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
		const odd = '/tmp/pro file-$USER/`whoami`/a\\b"c/control.sock';
		const shim = path.join(dir, 'toolkit');
		fs.writeFileSync(shim, cliShim({ execPath: process.execPath, compatPath: null, cliPath: cli, cliArgs: ['--endpoint', odd], platform: 'linux' }), { mode: 0o755 });
		const ran = spawnSync(shim, ['sites'], { encoding: 'utf8' });
		assert.deepEqual(JSON.parse(ran.stdout), ['--endpoint', odd, 'sites']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('a percent sign in a Windows CLI shim\'s arguments is doubled, which a batch file reads as one', () => {
	const win = cliShim({ execPath: EXEC.win32, compatPath: null, cliPath: 'C:\\app\\src\\cli.cjs', cliArgs: ['--shim', 'C:\\Users\\100%\\bin\\toolkit.cmd'], platform: 'win32' });
	assert.ok(win.includes('"--shim" "C:\\Users\\100%%\\bin\\toolkit.cmd" %*'));
});

// cmd.exe reads a batch file in the console's code page, so a letter outside
// ASCII in it names another folder (#764).
const JOSE = { USERPROFILE: 'C:\\Users\\José', APPDATA: 'C:\\Users\\José\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\José\\AppData\\Local' };
test('a Windows CLI shim names a user folder outside ASCII by its variable', () => {
	const shimFor = (execPath, env = JOSE) => cliShim({
		execPath, compatPath: null, cliPath: 'c:\\users\\josé\\AppData\\Local\\Programs\\100%\\cli.cjs',
		cliArgs: ['--shim', 'C:\\Users\\José\\AppData\\Roaming\\Toolkit\\bin\\toolkit.cmd'], platform: 'win32', env
	});
	const shim = shimFor('C:\\Users\\José\\apps\\Toolkit.exe');
	assert.ok(shim.includes('"%USERPROFILE%\\apps\\Toolkit.exe" "%LOCALAPPDATA%\\Programs\\100%%\\cli.cjs" "--shim" "%APPDATA%\\Toolkit\\bin\\toolkit.cmd" %*'), shim);
	// A path any console can read is written whole, and so is one no
	// variable covers.
	assert.ok(shimFor('C:\\Program Files\\Toolkit.exe').includes('"C:\\Program Files\\Toolkit.exe"'));
	assert.ok(shimFor('D:\\José\\Toolkit.exe').includes('"D:\\José\\Toolkit.exe"'));
	assert.ok(shimFor('C:\\Users\\Joséphine\\Toolkit.exe').includes('"C:\\Users\\Joséphine\\Toolkit.exe"'));
});

test('on Windows, a CLI shim under a user folder outside ASCII runs in a console of any code page', { skip: process.platform !== 'win32' && 'runs a batch file' }, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wptk-shim-'));
	try {
		const profile = path.join(dir, 'José');
		fs.mkdirSync(profile);
		const cli = path.join(profile, 'cli.js');
		fs.writeFileSync(cli, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
		const env = { ...process.env, USERPROFILE: profile, APPDATA: path.join(profile, 'Roaming'), LOCALAPPDATA: path.join(profile, 'Local') };
		const shim = path.join(dir, 'toolkit.cmd');
		fs.writeFileSync(shim, cliShim({ execPath: process.execPath, compatPath: null, cliPath: cli, cliArgs: ['--shim', path.join(profile, 'bin', 'toolkit.cmd')], platform: 'win32', env }));
		const ran = spawnSync('cmd.exe', ['/d', '/s', '/c', `"chcp 437 >nul & "${shim}" sites"`], { env, encoding: 'utf8', windowsVerbatimArguments: true });
		assert.deepEqual(JSON.parse(ran.stdout), ['--shim', path.join(profile, 'bin', 'toolkit.cmd'), 'sites'], ran.stderr);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// An AppImage's mount, and the binary in it, are gone once the app quits
// (#764): the shim is all that is left, and it answers for a closed app.
test('a CLI shim told its binary can go says the app is closed when it has, as JSON when asked', { skip: process.platform === 'win32' && 'runs a bash shim' }, () => {
	const message = 'The WordPress Contributor Toolkit is not running. Open it and try again.';
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wptk-shim-'));
	try {
		const write = (name, execPath, cliPath) => {
			const file = path.join(dir, name);
			fs.writeFileSync(file, cliShim({ execPath, compatPath: null, cliPath, cliArgs: [], platform: 'linux', goneMessage: message }), { mode: 0o755 });
			return file;
		};
		const gone = write('gone', path.join(dir, 'mount', 'toolkit'), path.join(dir, 'mount', 'cli.cjs'));
		const plain = spawnSync(gone, ['sites'], { encoding: 'utf8' });
		assert.equal(plain.status, 1);
		assert.equal(plain.stdout, '');
		assert.equal(plain.stderr, `${message}\n`);
		const json = spawnSync(gone, ['sites', '--json'], { encoding: 'utf8' });
		assert.equal(json.status, 1);
		assert.deepEqual(JSON.parse(json.stdout), { ok: false, code: 'not-running', error: message });
		assert.equal(json.stderr, '');

		// With the binary there, the shim runs it as any other does.
		const cli = path.join(dir, 'cli.js');
		fs.writeFileSync(cli, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
		const here = spawnSync(write('here', process.execPath, cli), ['sites', '--json'], { encoding: 'utf8' });
		assert.deepEqual(JSON.parse(here.stdout), ['sites', '--json']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}

	// A shim not told so has no such check, and neither has a Windows one.
	assert.ok(!cliShim({ execPath: EXEC.darwin, compatPath: null, cliPath: '/app/src/cli.cjs', platform: 'darwin' }).includes('not-running'));
	assert.ok(!cliShim({ execPath: EXEC.win32, compatPath: null, cliPath: 'C:\\app\\src\\cli.cjs', platform: 'win32', goneMessage: message }).includes('not-running'));
});
