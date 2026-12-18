'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { xdebugLaunchConfigFile } = require('../../src/xdebug-launch-file.cjs');

function makeSite(t) {
	const site = fs.mkdtempSync(path.join(os.tmpdir(), 'xdebug-launch-file-'));
	t.after(() => fs.rmSync(site, { recursive: true, force: true }));
	return site;
}

function dependencies(site, overrides = {}) {
	return {
		sites: [site],
		pending: [],
		realPath: (target) => fs.promises.realpath(target),
		stat: (target) => fs.promises.stat(target),
		mkdir: (target, options) => fs.promises.mkdir(target, options),
		open: (target, flags) => fs.promises.open(target, flags),
		unlink: (target) => fs.promises.unlink(target),
		...overrides
	};
}

test('checks for launch.json, creates it when missing, and leaves an existing file untouched', async (t) => {
	const site = makeSite(t);
	const config = JSON.stringify({ version: '0.2.0', configurations: [{ name: 'Listen for Xdebug' }] }, null, 2);
	const deps = dependencies(site, { config });

	assert.deepEqual(await xdebugLaunchConfigFile(site, deps), { ok: true, exists: false, created: false });
	assert.deepEqual(await xdebugLaunchConfigFile(site, { ...deps, create: true }), { ok: true, exists: true, created: true });
	const launchFile = path.join(site, '.vscode', 'launch.json');
	assert.equal(fs.readFileSync(launchFile, 'utf8'), config);

	const contributorConfig = '{"myConfiguration":true}\n';
	fs.writeFileSync(launchFile, contributorConfig);
	assert.deepEqual(await xdebugLaunchConfigFile(site, { ...deps, create: true }), { ok: true, exists: true, created: false });
	assert.equal(fs.readFileSync(launchFile, 'utf8'), contributorConfig);
});

test('refuses to create a launch file for an unregistered site', async (t) => {
	const site = makeSite(t);
	const result = await xdebugLaunchConfigFile(site, dependencies(site, { sites: [], create: true, config: '{}' }));

	assert.deepEqual(result, { ok: false, reason: 'unregistered-site' });
	assert.equal(fs.existsSync(path.join(site, '.vscode')), false);
});

test('refuses an invalid launch configuration without creating a file', async (t) => {
	const site = makeSite(t);
	const result = await xdebugLaunchConfigFile(site, dependencies(site, { create: true, config: 'not JSON' }));

	assert.deepEqual(result, { ok: false, reason: 'invalid-config' });
	assert.equal(fs.existsSync(path.join(site, '.vscode')), false);
});

test('removes a partial launch file after a failed write so a later click can create it', async (t) => {
	const site = makeSite(t);
	const config = '{"version":"0.2.0"}';
	let failWrite = true;
	const open = async (target, flags) => {
		const handle = await fs.promises.open(target, flags);
		if (!failWrite) return handle;
		return {
			writeFile: async () => {
				await handle.writeFile('{"version":');
				throw new Error('simulated partial write');
			},
			close: () => handle.close()
		};
	};
	const deps = dependencies(site, { config, create: true, open });
	const launchFile = path.join(site, '.vscode', 'launch.json');

	assert.deepEqual(await xdebugLaunchConfigFile(site, deps), { ok: false, reason: 'file-unavailable' });
	assert.equal(fs.existsSync(launchFile), false);

	failWrite = false;
	assert.deepEqual(await xdebugLaunchConfigFile(site, deps), { ok: true, exists: true, created: true });
	assert.equal(fs.readFileSync(launchFile, 'utf8'), config);
});

test('preserves a launch file created by another writer before the exclusive open', async (t) => {
	const site = makeSite(t);
	const config = '{"version":"0.2.0"}';
	const contributorConfig = '{"myConfiguration":true}\n';
	const directory = path.join(site, '.vscode');
	const launchFile = path.join(directory, 'launch.json');
	fs.mkdirSync(directory);
	const open = async (target) => {
		fs.writeFileSync(target, contributorConfig);
		const error = new Error('created concurrently');
		error.code = 'EEXIST';
		throw error;
	};

	assert.deepEqual(await xdebugLaunchConfigFile(site, dependencies(site, { config, create: true, open })), { ok: true, exists: true, created: false });
	assert.equal(fs.readFileSync(launchFile, 'utf8'), contributorConfig);
});