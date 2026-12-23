// This script runs inside Electron's Node runtime (ELECTRON_RUN_AS_NODE=1)
// It programmatically executes npm install without using a shell.

const path = require('path');
const { nodeExecPath } = require('./node-shims.cjs');
const { getProjectType } = require('./project-type.cjs');
const { hideChildWindows } = require('./hide-child-windows');
const { provideShake256 } = require('./electron-node-compat');

// Must run before npm's CLI is required — install scripts spawn cmd.exe too.
hideChildWindows();
// npm's isolated installer hashes with SHAKE256, which Electron lacks. This
// process loads npm itself rather than through the shim, so it never gets the
// preload. See electron-node-compat.js.
provideShake256();

async function main() {
	const targetDir = process.argv[2];
	if (!targetDir) {
		console.error('No target directory provided');
		process.exit(1);
	}

	process.chdir(path.resolve(targetDir));

	try {
		const project = getProjectType(process.argv[3]);
		if (project.build.composerLoader) {
			// Composer uses a disposable PHP runtime, independent of the dev server.
			const { spawn } = require('node:child_process');
			await new Promise((resolve, reject) => {
				const child = spawn(nodeExecPath(), [
					path.join(__dirname, 'composer-runner.cjs'), process.cwd(), project.id, 'install'
				], { stdio: 'inherit', windowsHide: true });
				child.on('error', reject);
				child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Composer install failed')));
			});
			if (project.id === 'mcp-adapter') return;
		}

		// Resolve npm root via its package.json, then invoke its CLI entry directly.
		// Using absolute path avoids package "exports" subpath restrictions.
		const npmPkgJsonPath = require.resolve('npm/package.json');
		const npmRootDir = path.dirname(npmPkgJsonPath);
		const npmCliAbsPath = path.join(npmRootDir, 'bin', 'npm-cli.js');

		// Prepare argv for the CLI: [node, npm, install]
		process.argv = [process.execPath, 'npm', 'install'];
		// Ensure npm treats this as a dev install and uses the Electron Node runtime
		process.env.npm_config_production = process.env.npm_config_production || 'false';
		process.env.NODE_ENV = process.env.NODE_ENV || 'development';
		process.env.npm_node_execpath = process.execPath;
		process.env.npm_execpath = npmCliAbsPath;
		process.env.npm_config_loglevel = process.env.npm_config_loglevel || 'verbose';
		process.env.npm_config_progress = 'false';

		require(npmCliAbsPath);
	} catch (err) {
		console.error(err && err.stack ? err.stack : String(err));
		process.exit(1);
	}
}

main();


