'use strict';

// This runs in its own Electron-as-Node process. The CLI instance cannot also
// serve HTTP. Mount only the checkout, never the contributor's Composer home.
const { pipeline } = require('node:stream/promises');
const { createHash } = require('node:crypto');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { getProjectType } = require('./project-type.cjs');

const VERSION = '2.11.3';
const SHA256 = '04f8b003da4e3a2459056591fbfebd02b4dc3e5adeb158616b90cf55a65113ec';

async function downloadComposer() {
	const response = await fetch(`https://getcomposer.org/download/${VERSION}/composer.phar`, { signal: AbortSignal.timeout(60000) });
	if (!response.ok) throw new Error(`Downloading Composer failed (HTTP ${response.status})`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (createHash('sha256').update(bytes).digest('hex') !== SHA256) throw new Error('Composer checksum mismatch');
	return bytes;
}

async function install(dir, project) {
	const { PHP } = require('@php-wasm/universal');
	const { loadNodeRuntime, createNodeFsMountHandler } = require('@php-wasm/node');
	process.stdout.write(`Installing PHP dependencies with Composer ${VERSION} in Playground…\n`);
	const phar = await downloadComposer();
	const php = new PHP(await loadNodeRuntime('8.4', { emscriptenOptions: { processId: 1 } }));
	php.mkdir('/project');
	await php.mount('/project', createNodeFsMountHandler(dir));
	php.writeFile('/composer.phar', phar);
	// No shell, system Git or unzip is needed. Jetpack's Composer plugin
	// generates MCP's autoload_packages.php, so it must run for that target.
	const result = await php.cli([
		'php', '-d', 'disable_functions=popen,proc_open,exec,shell_exec,system,passthru',
		'-d', 'memory_limit=512M', '/composer.phar', '--working-dir=/project',
		'install', '--no-dev', '--prefer-dist', '--no-interaction', '--no-progress', '--no-scripts',
		...(project.id === 'ai' ? ['--no-plugins'] : [])
	], { env: { HOME: '/tmp', COMPOSER_HOME: '/tmp/composer', COMPOSER_ROOT_VERSION: `dev-${project.clone.ref}` } });
	const [code] = await Promise.all([
		result.exitCode,
		pipeline(result.stdout, process.stdout, { end: false }),
		pipeline(result.stderr, process.stderr, { end: false })
	]);
	if (code !== 0) throw new Error(`Composer exited with code ${code}`);
}

async function run(dir, id, action) {
	const project = getProjectType(id);
	if (!project.build.composerLoader) throw new Error('This project does not use Composer.');
	if (action === 'install') await install(dir, project);
	const file = path.join(dir, ...project.build.composerLoader);
	if (!existsSync(file)) throw new Error(`Missing ${file}. Install dependencies again.`);
	process.stdout.write(`Ready: ${project.build.composerLoader.join('/')}\n`);
}

if (require.main === module) {
	run(...process.argv.slice(2)).then(() => process.exit(0), (error) => {
		process.stderr.write(`${error.message}\n`);
		process.exit(1);
	});
}
module.exports = { run, downloadComposer };
