const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { getProjectType } = require('../../src/project-type.cjs');
const { planPlaygroundLaunch } = require('../../src/playground-plan.cjs');
const { baseBranchFor } = require('../../src/github-pr.cjs');
const { planDevServerStart, serveWithoutWatch } = require('../../src/renderer/dev-server-command.cjs');
const { run } = require('../../src/composer-runner.cjs');
const { tempDir } = require('./helpers/git.cjs');

for (const [id, branch] of [['ai', 'develop'], ['mcp-adapter', 'trunk']]) {
	test(`${id} mounts the plugin and sends issues and pull requests to its own upstream`, () => {
		const project = getProjectType(id);
		assert.equal(project.clone.ref, branch);
		assert.equal(project.clone.url, `https://github.com/WordPress/${id}.git`);
		assert.equal(project.upstream.repo, id);
		assert.equal(baseBranchFor(project.upstream), branch);
		assert.equal(project.workItem.provider, 'github-issue');
		assert.equal(project.pr.bodyLine(12), 'Fixes #12');
		const plan = planPlaygroundLaunch({ ...project.serve, pluginDir: '/checkout' });
		assert.deepEqual(plan['additional-blueprint-steps'], [
			{ step: 'activatePlugin', pluginPath: `/wordpress/wp-content/plugins/${id}` }
		]);
	});
}

test('MCP starts without an npm watcher and requires the Jetpack loader', async (t) => {
	const { build } = getProjectType('mcp-adapter');
	assert.equal(planDevServerStart({ hasBuilt: true }, build).watch, null);
	assert.equal(serveWithoutWatch({ hasBuilt: true }, build), true);
	const dir = tempDir(t, 'composer check-');
	fs.mkdirSync(path.join(dir, 'vendor'));
	fs.writeFileSync(path.join(dir, 'vendor', 'autoload.php'), '');
	await assert.rejects(run(dir, 'mcp-adapter', 'verify'), /autoload_packages/);
	fs.writeFileSync(path.join(dir, 'vendor', 'autoload_packages.php'), '<?php');
	await run(dir, 'mcp-adapter', 'verify');
});

test('AI watches with npm start and checks the final route build', () => {
	const { build } = getProjectType('ai');
	assert.equal(planDevServerStart({}, build).watch.script, 'start');
	assert.deepEqual(build.builtCheckRelPath, ['build', 'modules', 'boot', 'index.min.asset.php']);
});
