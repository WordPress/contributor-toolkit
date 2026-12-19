// The child's side of #759, run for real. Gutenberg's @wordpress/icons build
// calls `execFile('git', …)` from a Node child of `npm install`, so the Git it
// gets is whichever comes first on the PATH buildChildEnv builds.
// npm-runner.test.cjs checks that string; this checks that the directory it
// names holds a Git that runs when started by name, with none of the
// environment git-binary.cjs gives the app's own calls; npm-runner.test.cjs
// checks that none of that environment reaches the child.
//
// The host's PATH here is one directory with a `git` in it that fails, standing
// in for Apple's /usr/bin/git stub on a Mac without the Command Line Tools. On
// Windows a name without an extension is only looked up as `.com` and `.exe`,
// so there the same directory is a machine without Git for Windows. Either way
// the host has no Git that works, and before #759 the child failed here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { buildChildEnv } = require('../../src/npm-runner.js');
const { GIT_VERSION, initRepo, tempDir } = require('./helpers/git.cjs');

// What the icons build does, by name: the command that failed in the report,
// which removes the generated (ignored) files from the icon library and keeps
// the SVGs, after asking which Git answered.
const CHILD = `
const { execFileSync } = require('child_process');
process.stdout.write(execFileSync('git', ['--version'], { encoding: 'utf8' }));
execFileSync('git', ['clean', '-Xfq', 'library'], { stdio: 'inherit' });
`;

// The suite's own environment with only that directory as PATH, under either
// casing, and none of its GIT_* variables: run from a hook, GIT_DIR would point
// the child's `git clean` at another repository.
function hostEnv(pathDir) {
	const env = {};
	for (const [name, value] of Object.entries(process.env)) {
		const upper = name.toUpperCase();
		if (upper !== 'PATH' && !upper.startsWith('GIT_')) env[name] = value;
	}
	return { ...env, PATH: pathDir };
}

test('a Node child runs the bundled Git by name when the host has none that works', (t) => {
	const hostBin = tempDir(t, 'toolkit-host-bin-');
	fs.writeFileSync(path.join(hostBin, 'git'), '#!/bin/sh\necho "xcrun: error: invalid active developer path" >&2\nexit 1\n', { mode: 0o755 });

	const repo = initRepo(tempDir(t, 'toolkit-child-git-'));
	fs.writeFileSync(path.join(repo, '.gitignore'), 'library/*.tsx\n');
	fs.mkdirSync(path.join(repo, 'library'));
	fs.writeFileSync(path.join(repo, 'library', 'icon.svg'), '<svg/>\n');
	fs.writeFileSync(path.join(repo, 'library', 'icon.tsx'), 'export default null;\n');

	const result = spawnSync(process.execPath, ['-e', CHILD], {
		cwd: repo,
		env: buildChildEnv({ shimDir: path.join(hostBin, 'unused-shim'), baseEnv: hostEnv(hostBin) }),
		encoding: 'utf8',
		windowsHide: true
	});

	assert.equal(result.status, 0, result.stderr || (result.error && result.error.message));
	assert.match(result.stdout.trim(), GIT_VERSION, 'the child ran a Git other than the bundled one');
	assert.equal(fs.existsSync(path.join(repo, 'library', 'icon.tsx')), false, 'the ignored file is still there');
	assert.equal(fs.existsSync(path.join(repo, 'library', 'icon.svg')), true, 'a file that is not ignored was removed');
});
