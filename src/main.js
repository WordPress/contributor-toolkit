const { app, BrowserWindow, Menu, ipcMain, dialog, shell, screen, nativeTheme } = require('electron');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const fse = require('fs-extra');
const nodeHttp = require('http');
const JsDiff = require('diff');
const { spawn } = require('child_process');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = require('mailparser');
const {
	createEngineMismatchDetector,
	shouldRetryWithRelaxedEngines,
	buildChildEnv,
	RELAXED_ENGINES_ENV
} = require('./npm-runner');
const { nodeShim, cliShim, nodeExecPath } = require('./node-shims.cjs');
const {
	initLogging,
	getLogFilePath,
	logChildOutput,
	flushChildOutput,
	logEvent,
	logError
} = require('./logging');
const { buildMenuTemplate } = require('./menu');
const { killChildTree, killTreeByPid, killChildTreeAndWait } = require('./kill-tree');
const { lockfileChangedFromBlobOids, normalizeEol } = require('./git-update.cjs');
const { readTrunkInfo, collectDirtyFiles, discardChanges, discardToBase, discardFile, updateToLatestTrunk } = require('./trunk-update');
const { applyPatchToDir, snapshotFiles, rollback } = require('./patch-apply');
const { parsePatchFiles, planApply } = require('./patch-plan.cjs');
const { fetchLinkedPrs, isPullRequest } = require('./github-prs');
const { getClientId: getGithubClientId, requestDeviceCode, pollForToken, fetchViewer } = require('./github-auth.cjs');
const { openPullRequest, buildPullRequestBody, testMode: githubTestMode } = require('./github-pr.cjs');
const { buildPullRequestEntries } = require('./pr-files.cjs');
const { resolveRef, changesAgainst, readBlobs, readCommitInfo, treeEntryMode, blobOid, listBranches, isLegacySite, mergeInProgress, remoteUrl } = require('./git-read.cjs');
const { cloneSite } = require('./git-clone.cjs');
const { openAndScrape, fetchAttachment } = require('./trac-view');
const { openExternalUrl, ALLOWED_URL_SCHEMES } = require('./external-url');
const { pinToOwnPage, startsNewPage } = require('./window-navigation');
const { deleteRegisteredSite, revealRegisteredSite, clearRegisteredSiteLog, REVEAL_REASONS } = require('./site-registry');
const { removeTree } = require('./remove-tree');
const { removePersistentPlaygroundSite } = require('./playground-storage.cjs');
const { createSetupTracker } = require('./setup-tracker');
const { planInitialRead, planTailRead } = require('./log-tail');
const {
	TRUNK,
	ticketBranchRef,
	ticketIdFromRef,
	prBranchRef,
	prNumberFromRef,
	currentBranchName,
	listTicketBranches,
	countChangesAgainst,
	startTicketBranch,
	switchToBranch,
	resumeSwitch,
	rebaseOntoTrunk,
	deleteTicketBranch
} = require('./ticket-branches');
const { fetchPullRequestHead, fetchOriginTrunk, describePullRequestHead, pullRequestBranchState, checkoutPullRequest, leavePullRequest } = require('./pr-checkout');
const { prSubmissionRefusal, prCheckoutRefusal } = require('./renderer/pr-checkout.cjs');
const { createProgressThrottle, describeSwitchProgress } = require('./switch-progress.cjs');
const { getStore, peekStore } = require('./settings-store');
const { sitesToResume, readResume } = require('./resume-sites.cjs');
const { controlEndpoint, cliShimPath, startControlServer, ControlRefusal } = require('./control-channel.cjs');
const { MAX_MAILS, describeSite, resolveSite, logLineCount, lastLines, describeEmail } = require('./control-sites.cjs');
const { createWindowRequests } = require('./control-window.cjs');

// One name for the send-only progress channel (#173), shared with preload.js
// through the tests rather than by import — the renderer bundle and the main
// process do not share a module graph, and a rename that only lands on one side
// unsubscribes the panel silently.
const SWITCH_PROGRESS_CHANNEL = 'switch:progress';

// Loose work that rode along into a newly created ticket branch (#108). Its own
// channel rather than a progress stage: it is one fact after the fact, not a
// step of an operation, and describing it as progress would have the panel say
// "Saving your work…" about trunk — which is the one thing this refuses to do.
const CARRIED_WORK_CHANNEL = 'ticket:carried-work';

// The ticket a `wpct://` link carried (#464). Send-only, like the two above,
// and named here for the same reason: preload.js subscribes by string.
const DEEP_LINK_CHANNEL = 'deep-link:ticket';
// Which work item a site is on, read through the provider its project type
// names (#251): a Trac ticket on Core, a GitHub issue on Gutenberg. The
// Trac parser is reached through it rather than directly, so no handler
// here has to know which kind it is holding.
const { workItemProvider } = require('./work-item.cjs');
const { legacySiteError } = require('./renderer/legacy-site.cjs');
const { resolveCatalog, languageChoices } = require('./i18n.cjs');
const { isPseudoLocale } = require('./renderer/pseudo-locale.cjs');
const { applyLocale } = require('./renderer/locale-setup.cjs');
const { __, _n, sprintf, setLocaleData } = require('@wordpress/i18n');
const { addFilter } = require('@wordpress/hooks');
const { mergeInProgressError, mergeCheckFailedError } = require('./renderer/merge-in-progress.cjs');
const { parseHandle } = require('./wporg-handle.cjs');
const { SETTINGS, readSettings, acceptSetting } = require('./settings.cjs');
const { resolveTheme, nativeThemeSource, THEME_KEYS } = require('./theme.cjs');
const { parseEventName, buildProvenanceHeader, handoffFilename } = require('./patch-provenance.cjs');
const { describeRefused } = require('./safe-log');
const { fingerprint, editedSinceChange } = require('./change-fingerprint.cjs');
const { editorCandidates, detectEditors, matchDetectedEditor, openSiteInEditor, existingSiteFile, REFUSAL_REASONS } = require('./editor-launch');
const { handleDeepLink, pickDeepLinkArg, createDeepLinkQueue, protocolRegistration } = require('./deep-link.cjs');
const { mainWindowSize } = require('./window-size.cjs');
const { appendExcludeBlock } = require('./exclude-file.cjs');

const LOCAL_EXCLUDES_MARKER = '# WordPress Contributor Toolkit local excludes';
const LOCAL_EXCLUDES = [
	'/.claude/',
	'/.codex/',
	'/.agents/',
	'/.cursor/',
	'/.windsurf/',
	'/.gemini/',
	'/.cline/',
	'/.clinerules/'
];

// A block of its own rather than more rules under the one above (#737): that
// block is written once, so a site seeded before these were added would
// never receive them.
const EDITOR_EXCLUDES_MARKER = '# WordPress Contributor Toolkit editor folders';
const EDITOR_EXCLUDES = [
	'/.idea/',
	'/.vscode/',
	'/.vs/',
	'/.fleet/',
	'/.zed/',
	'/.nova/'
];

// Sublime Text keeps a project in a file rather than a folder, and writes a
// .sublime-workspace beside it. The Xdebug setup asks for one in the site's
// folder (#758). A block of its own for the reason above: a site seeded
// before this has the editor block already.
const SUBLIME_EXCLUDES_MARKER = '# WordPress Contributor Toolkit Sublime Text';
const SUBLIME_EXCLUDES = [
	'/*.sublime-project',
	'/*.sublime-workspace'
];

/**
 * Seeds per-site ignores for machine-local files that must never become part
 * of a contribution. This lives in `.git/info/exclude`, not the repository's
 * `.gitignore`: the checkout stays unchanged and Git reads these rules on
 * every status the app runs (issue #19).
 *
 * The marker is the ownership boundary. Once present, the contributor may
 * edit or remove the rules below it and the app will not restore them.
 * Existing rules above or below the block are never rewritten.
 *
 * @param {string} dir Repository working directory.
 * @return {Promise<boolean>} Whether the agent, editor or Sublime Text block
 *                            was appended; the Gutenberg and Xdebug blocks
 *                            are not counted.
 */
async function ensureLocalExcludes(dir) {
	const gitDir = path.join(dir, '.git');
	try {
		if (!(await fs.promises.stat(gitDir)).isDirectory()) return false;
	} catch {
		return false;
	}

	// Older PRs predate WordPress's /gutenberg ignore. Keep this generated
	// download out of WIP commits even when their .gitignore is checked out.
	await appendExcludeBlock(dir, '# WordPress Contributor Toolkit generated Gutenberg', ['/gutenberg/'], { once: true });
	// What step debugging leaves in a checkout (#723). With Xdebug on, the
	// Playground CLI links its VFS root into the folder the server runs from,
	// which for a plugin-mount site is the checkout, and leaves the link behind
	// when the server stops. The launch.json and debug.json the editor setups
	// ask for are under the editor folders excluded below, and the Sublime Text
	// project file is in a block of its own.
	await appendExcludeBlock(dir, '# WordPress Contributor Toolkit Xdebug', ['/.playground-xdebug-root'], { once: true });
	const agents = await appendExcludeBlock(dir, LOCAL_EXCLUDES_MARKER, LOCAL_EXCLUDES, { once: true });
	const editors = await appendExcludeBlock(dir, EDITOR_EXCLUDES_MARKER, EDITOR_EXCLUDES, { once: true });
	const sublime = await appendExcludeBlock(dir, SUBLIME_EXCLUDES_MARKER, SUBLIME_EXCLUDES, { once: true });
	return agents || editors || sublime;
}

// Screenshot harness only (scripts/screenshots/): point userData at a throwaway
// directory so a seeded settings.json is read instead of the contributor's real
// site registry. Must run before `ready` — electron-store resolves its file path
// from userData on first use. Guarded to dev runs: a packaged app ignores the
// variable, so no installed build can be redirected to an attacker-chosen store
// path via environment.
//
// The call is wrapped because `setPath` throws when the directory does not exist,
// and this runs at module scope — before initLogging() and before any window, so
// an uncaught throw here kills `npm start` with a stack on stdout and nothing in
// the log file. A stale variable left in a shell profile, or a temp directory the
// OS has since reaped, is enough to hit it. Falling back to the real userData is
// wrong for the harness but right for the contributor, and the harness always
// passes a directory it just created.
if (!app.isPackaged && process.env.TOOLKIT_USER_DATA_DIR) {
	try {
		app.setPath('userData', process.env.TOOLKIT_USER_DATA_DIR);
	} catch (e) {
		process.stderr.write(`Ignoring TOOLKIT_USER_DATA_DIR: ${String(e && e.message ? e.message : e)}\n`);
	}
}

// Local e2e runs only (TESTING.md): with TOOLKIT_HIDE_WINDOWS=1 the main window
// is made hidden and the app stays out of the Dock, so a run does not take the
// screen and the focus from whoever is at the machine. Playwright drives the
// page over the DevTools protocol, which needs neither. The hidden window is
// not throttled, because Chromium slows the timers of a page nobody can see and
// the journeys wait on them. Guarded to dev runs like the variable above, and
// honoured only with a throwaway profile beside it, which the journeys always
// have: a variable left exported in a shell must not turn a plain `npm start`
// into an app with no window that holds the installed app's single-instance
// lock, so the installed app and its links would do nothing while it runs.
const hideWindowsForTests = !app.isPackaged && process.env.TOOLKIT_HIDE_WINDOWS === '1' && Boolean(process.env.TOOLKIT_USER_DATA_DIR);
if (hideWindowsForTests) {
	process.stderr.write('TOOLKIT_HIDE_WINDOWS: the window is hidden for an e2e run\n');
	if (process.platform === 'darwin') app.setActivationPolicy('accessory');
}

// Which upstream a site is a checkout of (#251). The registry is the one place
// the per-target facts live; `projectTypeForSite` answers Core for any record
// that predates the field.
const { getProjectType, normalizeProjectType, projectTypeForSite } = require('./project-type.cjs');

// Provide a PATH shim so npm's spawned scripts can find a 'node' binary that maps to Electron's Node
let nodeShimDir = null;
// Windows-only: absolute path of the child_process patch copied next to the
// shims, preloaded into descendant Node processes via NODE_OPTIONS so that a
// bare spawn('node') hitting node.cmd does not fail with EINVAL.
let spawnPatchPath = null;
// All platforms: absolute path of the runtime-identity patch copied next to the
// shims, and `--require`d by each of them so that a tool started through the
// shim sees plain Node instead of Electron (#275). See node-shims.cjs.
let nodeCompatPath = null;
let npmCliPath = null;
let npxCliPath = null;
function ensureNodeShimDir() {
    if (nodeShimDir) return nodeShimDir;
    nodeShimDir = path.join(os.tmpdir(), `electron-node-shims-${process.pid}`);
    fse.ensureDirSync(nodeShimDir);
    // Copied out of the app bundle for the same reason as win-spawn-patch below:
    // a --require path inside app.asar is not reliably resolvable under
    // ELECTRON_RUN_AS_NODE. Must happen before the shims are written, since each
    // of them names this path. A failure here is fatal, not a degraded mode:
    // shims without the preload are the state #275 describes, and a build
    // launched into them hangs the machine rather than failing. The directory
    // is forgotten so the next call tries again instead of handing out a
    // remembered path with nothing in it; the caller reports a run that never
    // started, which is the surface the person who clicked the button can see.
    try {
        const dest = path.join(nodeShimDir, 'electron-node-compat.js');
        fs.copyFileSync(path.join(__dirname, 'electron-node-compat.js'), dest);
        nodeCompatPath = dest;
    } catch (e) {
        nodeShimDir = null;
        throw new Error(`Could not install the Node compatibility preload: ${String(e && e.message ? e.message : e)}`);
    }
    // The binary every shim execs. On macOS that is the Helper bundle, whose
    // Info.plist carries LSUIElement, so a tool that sets its process title does
    // not earn a Dock tile (#518); elsewhere it is process.execPath, unchanged.
    const execPath = nodeExecPath();
    // A macOS bundle with no Helper beside its binary falls back to the main
    // binary and the tiles of #518 come back; without this line the log would
    // read exactly as if the fix had never shipped. Only a bundle can be missing
    // one: a bare node binary, as under the unit suite, has nothing to look for.
    if (process.platform === 'darwin' && execPath === process.execPath && /\.app\/Contents\/MacOS\//.test(process.execPath)) {
        logError('shims', `no Helper bundle found beside ${process.execPath}; Node children run on the main binary and Gutenberg builds will show Dock tiles (#518)`);
    }
    try {
        if (process.platform === 'win32') {
            const content = nodeShim({ execPath, compatPath: nodeCompatPath });
            fs.writeFileSync(path.join(nodeShimDir, 'node.cmd'), content);
            fs.writeFileSync(path.join(nodeShimDir, 'node.bat'), content);
            // Provide npm/npx shims that invoke npm's CLI through Electron's Node
            try {
                const npmPkgJsonPath = require.resolve('npm/package.json');
                const npmRootDir = path.dirname(npmPkgJsonPath);
                const npmCliAbsPath = path.join(npmRootDir, 'bin', 'npm-cli.js');
                const npxCliAbsPath = path.join(npmRootDir, 'bin', 'npx-cli.js');
                npmCliPath = npmCliAbsPath;
                npxCliPath = npxCliAbsPath;
                const npmCmd = cliShim({ execPath, compatPath: nodeCompatPath, cliPath: npmCliAbsPath });
                const npxCmd = cliShim({ execPath, compatPath: nodeCompatPath, cliPath: npxCliAbsPath });
                fs.writeFileSync(path.join(nodeShimDir, 'npm.cmd'), npmCmd);
                fs.writeFileSync(path.join(nodeShimDir, 'npm.bat'), npmCmd);
                fs.writeFileSync(path.join(nodeShimDir, 'npx.cmd'), npxCmd);
                fs.writeFileSync(path.join(nodeShimDir, 'npx.bat'), npxCmd);
            } catch {}
            // Copy the child_process patch out of the app bundle: it is loaded with
            // --require by child Node processes, and a path inside app.asar is not
            // reliably resolvable under ELECTRON_RUN_AS_NODE. A failure here only
            // means we are back to the pre-patch behaviour, so it stays non-fatal.
            try {
                const dest = path.join(nodeShimDir, 'win-spawn-patch.js');
                fs.copyFileSync(path.join(__dirname, 'win-spawn-patch.js'), dest);
                spawnPatchPath = dest;
            } catch {}
            // The patch also hides console windows in every descendant Node
            // (#497), through hide-child-windows.js required from beside it.
            // Separate try: a missing copy costs the hiding, not the patch.
            try {
                fs.copyFileSync(path.join(__dirname, 'hide-child-windows.js'), path.join(nodeShimDir, 'hide-child-windows.js'));
            } catch (e) {
                // The preload cannot say so itself (its stdout is the build's), so
                // this is the one line that explains black windows coming back.
                logError('shims', `could not copy hide-child-windows.js next to the shims; console windows will show below the runners: ${String(e && e.message ? e.message : e)}`);
            }
            // Intentionally do NOT create node.exe here, as Electron's exe depends on adjacent DLLs.
            // Using node.exe from a temp dir causes STATUS_DLL_NOT_FOUND (0xC0000135) when spawned by npm.
        } else {
            const content = nodeShim({ execPath, compatPath: nodeCompatPath });
            fs.writeFileSync(path.join(nodeShimDir, 'node'), content, { mode: 0o755 });
            // Provide npm/npx shims that invoke npm's CLI through Electron's Node
            try {
                const npmPkgJsonPath = require.resolve('npm/package.json');
                const npmRootDir = path.dirname(npmPkgJsonPath);
                const npmCliAbsPath = path.join(npmRootDir, 'bin', 'npm-cli.js');
                const npxCliAbsPath = path.join(npmRootDir, 'bin', 'npx-cli.js');
                const npmSh = cliShim({ execPath, compatPath: nodeCompatPath, cliPath: npmCliAbsPath });
                const npxSh = cliShim({ execPath, compatPath: nodeCompatPath, cliPath: npxCliAbsPath });
                fs.writeFileSync(path.join(nodeShimDir, 'npm'), npmSh, { mode: 0o755 });
                fs.writeFileSync(path.join(nodeShimDir, 'npx'), npxSh, { mode: 0o755 });
            } catch {}
        }
    } catch {}
    return nodeShimDir;
}

// Every child this app starts is one of the runners next to this file, run on
// Electron's own Node. They all need the same environment — buildChildEnv's, the
// mechanism behind "zero prerequisites" — and the same three cross-platform
// options, so all of it lives here rather than being restated per spawn site:
// restating it is what left the Playground path outside npm-runner's and
// kill-tree's tests (#146).
//
// `extraEnv` is for settings a single runner reads (the SMTP constants
// server-runner.js needs); it is layered on top of the shared environment, never
// in place of it.
function spawnRunner(runnerPath, args, { cwd, extraEnv = {} }) {
	// nodeExecPath(), not process.execPath: on macOS the runners are npm, and npm
	// sets its own process title, which would register the main bundle with
	// LaunchServices and put a Dock tile up (#518). `NODE` names the same binary
	// the runner is, so nothing below it disagrees about where Node lives.
	const execPath = nodeExecPath();
	return spawn(execPath, [runnerPath, ...args], {
		cwd,
		env: buildChildEnv({
			execPath,
			shimDir: ensureNodeShimDir(),
			spawnPatchPath,
			npmCliPath,
			npxCliPath,
			nodeCompatPath,
			extraEnv
		}),
		shell: false,
		windowsHide: true,
		// Group leader on POSIX so killChildTree can signal the whole tree
		// (see kill-tree.js); Windows uses taskkill /T instead.
		detached: process.platform !== 'win32'
	});
}

function findAvailableDirName(rootDir, baseName) {
	let candidate = baseName;
	let counter = 2;
	while (fs.existsSync(path.join(rootDir, candidate))) {
		candidate = `${baseName}-${counter++}`;
	}
	return candidate;
}

/** @type {Record<string, import('child_process').ChildProcess>} */
const runningInstalls = {};
// The Git child a site has running, keyed by its directory: the clone while
// a site is created, the checkout while a ticket is switched or deleted.
// Liveness only (setup-tracker.js has the boundary for the clone), so the quit
// sweep can end a Git process the same way it ends an install; a checkout of
// wordpress-develop left running after the app is gone would go on rewriting
// the site with nobody to record where it stopped.
const runningGit = new Map();

/**
 * An `onChild` for one site's Git call: registers the child for the quit
 * sweep and forgets it when it closes, so the caller has nothing to clean up.
 *
 * @param {string} sitePath
 * @return {Function}
 */
function trackGitChild(sitePath) {
	return (child) => {
		runningGit.set(sitePath, child);
		child.once('close', () => {
			if (runningGit.get(sitePath) === child) runningGit.delete(sitePath);
		});
	};
}
/** @type {Record<string, import('child_process').ChildProcess>} */
const runningScripts = {};
// Children the user explicitly stopped, so a failed run is not retried.
const cancelledChildren = new WeakSet();
/** @type {Record<string, string>} */
const runIdByDirectory = {};
// What each running script is, by run (#559): the quit reads which of them
// are a site's build watch, to start those again at the next launch.
const scriptByRunId = {};
// The same directory index for installs. The renderer knows a script's runId
// (`npm:run-script` returns it before the first log line) but never an
// installId — `runNpmInstall` keeps that correlation id to itself in the
// preload — so a directory is all a Stop control can offer for an install.
/** @type {Record<string, string>} */
const installIdByDirectory = {};
/** @type {Record<string, { child: import('child_process').ChildProcess, url?: string }>} */
const playgroundServers = {};
/** @type {Map<string, Set<import('child_process').ChildProcess>>} */
const runningChildrenByDirectory = new Map();
// The sites being created right now — liveness, not truth, which is why it is
// here beside the other per-site maps and not in the store. See
// setup-tracker.js: a directory exists minutes before its clone finishes, and
// the guards need to know that without anything half-finished being persisted.
const setupTracker = createSetupTracker();
/** @type {Record<string, { filePath: string, fileWatcher?: import('fs').FSWatcher, dirWatcher?: import('fs').FSWatcher, lastSize: number }>} */
const wpDebugWatchers = {};
/** @type {Record<string, { server: import('smtp-server').SMTPServer, port: number }>} */
const smtpServers = {};
/** @type {{ child: import('child_process').ChildProcess, url?: string } | null} */
let playgroundWebServer = null;

function runningChildrenForSite(sitePath) {
	return [...new Set([
		...(runningChildrenByDirectory.get(sitePath) || []),
		runningGit.get(sitePath),
		playgroundServers[sitePath]?.child
	].filter(Boolean))];
}

function trackDirectoryChild(directoryPath, child) {
	let children = runningChildrenByDirectory.get(directoryPath);
	if (!children) {
		children = new Set();
		runningChildrenByDirectory.set(directoryPath, children);
	}
	children.add(child);
	child.once('close', () => untrackDirectoryChild(directoryPath, child));
}

function untrackDirectoryChild(directoryPath, child) {
	const children = runningChildrenByDirectory.get(directoryPath);
	if (!children || !child) return;
	children.delete(child);
	if (children.size === 0) runningChildrenByDirectory.delete(directoryPath);
}

async function stopSiteChildren(sitePath) {
	const children = runningChildrenForSite(sitePath);
	// Deletion is an explicit stop too. In particular, a cancelled install must
	// not interpret its non-zero exit as an engine mismatch and restart itself.
	for (const child of children) cancelledChildren.add(child);
	const stopped = await Promise.all(children.map((child) => killChildTreeAndWait(child)));
	if (stopped.some((result) => !result)) {
		const error = new Error(`A running process for ${sitePath} did not stop within the timeout`);
		error.code = 'ETIMEDOUT';
		throw error;
	}
}

function smtpStoreKey(sitePath) {
    return `siteMail:${sitePath}`;
}

async function getSiteEmails(sitePath) {
    const s = await getStore();
    const list = s.get(smtpStoreKey(sitePath));
    return Array.isArray(list) ? list : [];
}

async function saveSiteEmails(sitePath, emails) {
    const s = await getStore();
    s.set(smtpStoreKey(sitePath), emails);
}

async function appendSiteEmail(sitePath, email) {
    const emails = await getSiteEmails(sitePath);
    emails.push(email);
    // Keep most-recent first by sentAt
    emails.sort((a, b) => new Date(b.sentAt || b.date || 0) - new Date(a.sentAt || a.date || 0));
    await saveSiteEmails(sitePath, emails);
}

function broadcastToAll(eventName, payload) {
    for (const win of BrowserWindow.getAllWindows()) {
        try { win.webContents.send(eventName, payload); } catch {}
    }
}

async function ensureSmtpServerForSite(sitePath) {
    if (smtpServers[sitePath]?.server) return smtpServers[sitePath];

    const server = new SMTPServer({
		secure: false,
		hideSTARTTLS: true,
		disabledCommands: ['AUTH', 'STARTTLS'],
        logger: false,
        onData(stream, session, callback) {
            const chunks = [];
			stream.on('error', (err) => {
				logError('smtp', `stream error: ${err && err.stack ? err.stack : String(err)}`);
				try { callback(err); } catch {}
			});
			stream.on('data', (d) => {
				chunks.push(Buffer.from(d));
			});
            stream.on('end', async () => {
                const raw = Buffer.concat(chunks);
                try {
                    const parsed = await simpleParser(raw);
                    const sentAtIso = (parsed.date ? new Date(parsed.date) : new Date()).toISOString();
                    const msg = {
                        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
                        subject: parsed.subject || '',
                        from: parsed.from ? parsed.from.text : '',
                        to: parsed.to ? parsed.to.text : '',
                        cc: parsed.cc ? parsed.cc.text : '',
                        bcc: parsed.bcc ? parsed.bcc.text : '',
                        date: parsed.date ? new Date(parsed.date).toISOString() : undefined,
                        sentAt: sentAtIso,
                        text: parsed.text || '',
                        html: parsed.html || '',
                        headers: (() => {
                            const obj = {};
                            try { for (const [k, v] of parsed.headers) obj[k] = String(v); } catch {}
                            return obj;
                        })(),
                        raw: raw.toString('utf8')
                    };
                    logEvent('smtp', `New email for site ${sitePath}: subject="${msg.subject}" from="${msg.from}" to="${msg.to}"`);
                    await appendSiteEmail(sitePath, msg);
                    broadcastToAll('smtp:new-email', { sitePath, message: msg });
                } catch (e) {
                    // parsing failed, store raw minimal
                    const msg = {
                        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
                        subject: '',
                        from: '',
                        to: '',
                        sentAt: new Date().toISOString(),
                        text: raw.toString('utf8'),
                        html: '',
                        headers: {},
                        raw: raw.toString('utf8')
                    };
                    logError('smtp', `Failed to parse email for site ${sitePath} (size=${raw.length} bytes): ${e && e.message ? e.message : String(e)}`);
                    await appendSiteEmail(sitePath, msg);
                    broadcastToAll('smtp:new-email', { sitePath, message: msg });
                }
                callback(null);
            });
        }
    });

    await new Promise((resolve, reject) => {
        try {
            server.listen(0, '127.0.0.1', resolve);
        } catch (e) { reject(e); }
    });

    const address = server.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    smtpServers[sitePath] = { server, port };

    const s = await getStore();
    const meta = s.get('siteMeta') || {};
    meta[sitePath] = { ...(meta[sitePath] || {}), smtpPort: port };
    s.set('siteMeta', meta);

    broadcastToAll('smtp:started', { sitePath, port });
    return smtpServers[sitePath];
}

async function stopSmtpServerForSite(sitePath) {
    const srv = smtpServers[sitePath];
    if (!srv) return;
    try { srv.server.close(); } catch {}
    delete smtpServers[sitePath];
}

// The window the app is *for*, as opposed to the short-lived patch and Trac
// windows. A deep link has to reach this one and no other, and `getAllWindows()`
// cannot tell them apart.
let mainWindow = null;

// How an address leaves the app for the contributor's browser, for the
// renderer's `url:open` and for a link the main window refused to follow. Only
// the schemes the app actually uses reach the OS — see external-url.js for why.
// A refusal is logged rather than dropped so a future caller that trips the
// guard shows up in the log file instead of just doing nothing.
function openInBrowser(url) {
	return openExternalUrl(url, {
		openExternal: (target) => shell.openExternal(target),
		onRefused: (description) => logEvent('url', `refused to open ${description} — only ${ALLOWED_URL_SCHEMES.join(', ')} are allowed`)
	});
}

function createWindow() {
	// A new page has not subscribed yet, so anything queued waits for its
	// `deep-link:ready` rather than being sent into a page that is still loading.
	deepLinkQueue.reset();
	// Sized for the shell, and no larger than the primary screen (#555).
	// `screen` is only usable once the app is ready, which is the only time
	// this runs.
    mainWindow = new BrowserWindow({
		...mainWindowSize(screen.getPrimaryDisplay().workAreaSize),
        icon: process.platform === 'linux' ? path.join(__dirname, '..', 'build', 'icon.png') : undefined,
		// The colour of the theme the window is made in (#560), so that a dark
		// window is not white for the moment before its page has painted.
		backgroundColor: currentTheme().background,
		show: !hideWindowsForTests,
		webPreferences: {
			preload: path.join(__dirname, 'preload.js'),
			contextIsolation: true,
			nodeIntegration: false,
			backgroundThrottling: !hideWindowsForTests
		}
	});

	// A reload is a new page with no subscription, exactly like a new window, so
	// a ticket waiting when one starts keeps waiting for the page that follows
	// rather than being flushed into one that is still loading.
	// The same for what a tool asked the window to do (#764): the page that
	// was asked is gone, and the one that follows has not subscribed. A
	// window that is closed is a page that is gone too.
	// Only a new page counts. `did-start-loading` is also sent when a frame
	// inside the page loads, which opening an HTML mail does: the page is
	// still there and still subscribed, and nothing would mark it ready again.
	mainWindow.webContents.on('did-start-navigation', (details) => {
		if (!startsNewPage(details)) return;
		deepLinkQueue.reset();
		windowRequests.reset();
	});
	mainWindow.on('closed', () => windowRequests.reset());

	// This is the window with the preload bridge, so it stays on the app's own
	// page and opens no other (window-navigation.js). Nothing awaits the events
	// behind that: a browser that could not be opened is logged here or nowhere.
	pinToOwnPage(mainWindow.webContents, {
		openInBrowser: (url) => {
			openInBrowser(url).catch((e) => logError('url', `could not open ${describeRefused(url)}: ${String(e && e.message ? e.message : e)}`));
		}
	});

	mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// The menu's "Settings…" (#559): the main window opens the dialog, and is
// brought forward first, as it is for a deep link: the item can be pressed
// with the window minimised or behind the Trac window. On macOS the menu is
// there with no window, and the item then only opens one: the page it loads
// has not subscribed yet, and a request sent into it would be lost. Pressed
// again once the window is there, it opens the dialog.
function openSettingsFromMenu() {
	if (!mainWindow || mainWindow.isDestroyed?.()) {
		createWindow();
		return;
	}
	try {
		if (mainWindow.isMinimized?.()) mainWindow.restore();
		// A hidden e2e run stays hidden: focus() would activate the app.
		if (!hideWindowsForTests) {
			mainWindow.show();
			mainWindow.focus();
		}
	} catch {}
	mainWindow.webContents.send('settings:open');
}

// --- wpct:// deep links (#464) -------------------------------------------
//
// The ticket an address carried waits in `deepLinkQueue` (src/deep-link.cjs)
// until the renderer says it has subscribed, over `deep-link:ready`. See that
// module for why the wait exists and what it deliberately does not survive.
const deepLinkQueue = createDeepLinkQueue();

function flushDeepLink() {
	// On macOS the window can be closed while the app lives on. The ticket keeps
	// waiting for the one `showWindowForDeepLink` opens rather than being sent
	// into a destroyed webContents and lost. Both objects are checked: a window
	// can outlive its webContents.
	if (!mainWindow || mainWindow.isDestroyed?.()) return;
	const contents = mainWindow.webContents;
	if (!contents || contents.isDestroyed?.()) return;
	try {
		// The queue forgets the ticket only once the send returns, so a window
		// that goes away between the check above and the send keeps it.
		const ticket = deepLinkQueue.deliver((id) => contents.send(DEEP_LINK_CHANNEL, { ticket: id }));
		if (ticket !== null) logEvent('deep-link', `delivering ticket ${ticket}`);
	} catch (e) {
		logError('deep-link', `delivery failed, ticket kept: ${String(e && e.message ? e.message : e)}`);
	}
}

// Brings the app forward for a ticket that has already been accepted.
//
// The window may not exist: on macOS closing it does not quit the app, and
// `activate` — which is what usually brings one back — only fires for a dock or
// Finder activation, and its own guard counts the patch and Trac windows as
// windows. So this opens one rather than leaving a link to do nothing at all,
// which would be the silent failure that reads as "the link is broken".
//
// Before `whenReady` there is nothing to open and nothing to log into: macOS
// can deliver `open-url` that early, and the ready path creates the window and
// flushes the queue a moment later.
function showWindowForDeepLink() {
	if (!app.isReady()) return;
	if (!mainWindow || mainWindow.isDestroyed?.()) {
		createWindow();
		return;
	}
	try {
		if (mainWindow.isMinimized?.()) mainWindow.restore();
		// A hidden e2e run stays hidden: focus() would activate the app.
		if (!hideWindowsForTests) {
			mainWindow.show();
			mainWindow.focus();
		}
	} catch {}
}

// The one entry point for every source of a `wpct://` address.
//
// Nothing happens until the address parses. Any page the contributor visits can
// navigate to this scheme, so focusing first would hand every page a way to
// pull the app in front of whatever they are doing, without ever passing the
// parser. A refusal is logged and nothing else: the contributor did not type
// this and has nothing to correct.
function receiveDeepLink(url) {
	return handleDeepLink(url, {
		onTicket: (ticket) => {
			deepLinkQueue.hold(ticket);
			showWindowForDeepLink();
			flushDeepLink();
		},
		onRefused: (message) => logEvent('deep-link', `refused ${message}`)
	});
}

// The renderer is listening. Its own mount calls this, so it is also the moment
// a ticket that arrived during startup can finally be delivered.
ipcMain.handle('deep-link:ready', () => {
	deepLinkQueue.markReady();
	flushDeepLink();
	return true;
});

// The language the window shows: the one chosen in the settings (#559), put
// before the OS's languages and not in their place, so that a chosen language
// whose catalog a release has since dropped falls back to the OS's and not
// to English; or else the first of the OS's languages that has a catalog.
// `app.getLocale()` is only the fallback, since it is Chromium's UI language,
// folded into the 55 Chromium ships (Spanish (Mexico) arrives as es-419,
// Galician as English) (#584). A `--lang` switch replaces the whole list,
// read off the switch itself so `--lang=es-MX` is not folded either; it is
// how the journeys pick a locale, the pseudo-locale included, and a flag
// typed at launch is a decision.
//
// Resolved once: main applies it at startup for its own strings (the menu, the
// native dialogs, the sentences it sends), and the window gets the same reply,
// so the two cannot end up in different languages. That is also why a change
// in the settings shows after a relaunch and not before. Read before there
// is a window: a store that cannot be read is logged and counts as no
// choice, since the window has to open to say so.
const LANGUAGES_DIR = path.join(__dirname, 'languages');
let localeReplyPromise = null;
function localeReply() {
	if (!localeReplyPromise) {
		localeReplyPromise = (async () => {
			const flag = app.commandLine.getSwitchValue('lang');
			let chosen = null;
			try {
				chosen = readSettings((await getStore()).get('preferences')).locale;
			} catch (e) {
				logError('i18n', `the settings could not be read, so no language is chosen: ${String(e && e.message ? e.message : e)}`);
			}
			const requested = flag || chosen || '';
			if (isPseudoLocale(requested)) return { locale: requested, data: null };
			const system = [...app.getPreferredSystemLanguages(), app.getLocale()];
			const locales = flag ? [flag] : [...(chosen ? [chosen] : []), ...system];
			const found = await resolveCatalog(locales, LANGUAGES_DIR, (message) => logEvent('i18n', message));
			return found ? { locale: found.locale, data: found.messages } : { locale: 'en', data: null };
		})();
	}
	return localeReplyPromise;
}

// The theme (#560), given to Electron. `nativeTheme` is the one place the
// scheme is decided: Chromium answers the page's `prefers-color-scheme` from
// it, and paints the window's chrome and the native form controls to match,
// so the page only has to follow what it is told, as it would the operating
// system's. A custom theme is given as the scheme its background comes to.
// Read from the store before the window is made, so the window is made in
// it; a store that cannot be read leaves the system's theme, with a line in
// the log, as it leaves the system's language.
//
// `themeSettings` is what the theme was last applied from, for the colour a
// window is made with: the system's theme until the store is read.
let themeSettings = { theme: 'system' };
function applyTheme(settings) {
	themeSettings = settings;
	nativeTheme.themeSource = nativeThemeSource(settings);
	paintWindowForTheme();
}
function currentTheme() {
	return resolveTheme({ ...themeSettings, systemDark: nativeTheme.shouldUseDarkColors });
}
async function applyStoredTheme() {
	try {
		applyTheme(readSettings((await getStore()).get('preferences')));
	} catch (e) {
		logError('theme', `the settings could not be read, so the theme is the system's: ${String(e && e.message ? e.message : e)}`);
		// A deep link can have opened the window while the store was read.
		paintWindowForTheme();
	}
}

// The colour the window was made with shows wherever the page has not
// painted yet (a live resize, a reload), so it is given again whenever the
// theme is: by the setting, through `applyTheme`, and by Electron's
// `updated`, which is how the system's theme reaches it under 'system'.
function paintWindowForTheme() {
	if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(currentTheme().background);
}

// The languages the settings offer: what the build ships, read once.
let languagesPromise = null;
function languages() {
	if (!languagesPromise) {
		languagesPromise = fs.promises.readdir(LANGUAGES_DIR)
			.catch((e) => {
				logEvent('i18n', `no catalogs listed: ${e.message}`);
				return [];
			})
			.then((names) => languageChoices(names));
	}
	return languagesPromise;
}

ipcMain.handle('i18n:languages', async () => ({ ok: true, languages: await languages() }));

// The PHP versions the bundled Playground can run a site on (#559): what
// its own module says, read once it is asked for. The module is the server
// runner's and not otherwise main's, so it is loaded then and not at start.
let phpVersionsList = null;
function phpVersions() {
	if (!phpVersionsList) {
		// Not a declared dependency: it is @wp-playground/cli's, at whatever
		// version that package pins, which is the one the runner serves with.
		const { SupportedPHPVersions } = require('@php-wasm/universal');
		phpVersionsList = [...SupportedPHPVersions];
	}
	return phpVersionsList;
}

ipcMain.handle('playground:php-versions', () => ({ ok: true, versions: phpVersions(), fallback: SETTINGS.phpVersion.fallback }));

// What the settings dialog offers after the language is changed. `quit`, not
// `exit`: the quit sweep ends every child the app started, as it does on any
// quit, and the relaunch is a quit. The new instance gets this one's
// arguments less two: a `wpct://` address a cold start was given, which is
// not a second request for its ticket, and a `--lang` switch, which would
// outrank the language just chosen.
function relaunchArgs(argv) {
	return argv.slice(1).filter((arg) => !pickDeepLinkArg([arg]) && !arg.startsWith('--lang='));
}

// An AppImage is mounted while it runs at the path the process was started
// from and gone once it quits, so the new instance is started from the image
// itself. A deb or rpm install has no APPIMAGE and relaunches in place.
ipcMain.handle('app:relaunch', () => {
	app.relaunch({
		args: relaunchArgs(process.argv),
		...(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE } : {})
	});
	app.quit();
	return { ok: true };
});

ipcMain.handle('i18n:locale', () => localeReply());

// Without the lock, a link clicked while the app is running starts a second copy
// — which on Windows and Linux is the only way the address arrives at all, and
// on every platform would mean two processes writing one electron-store.
//
// The lock is keyed on the user-data directory, so the e2e journeys, each on
// its own throwaway profile, are not each other's second instance.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
	app.quit();
} else {
	// Windows and Linux, app already running: the address is in the second
	// process's argv, next to Electron's own switches.
	app.on('second-instance', (_event, argv) => {
		const url = pickDeepLinkArg(argv);
		// No address is someone launching the app again, which is a request for
		// the window they already have rather than anything to parse.
		if (url) receiveDeepLink(url);
		else showWindowForDeepLink();
	});

	// macOS, every time: `open-url` can fire before `whenReady`, which is the
	// whole reason the delivery above is queued rather than sent.
	app.on('open-url', (event, url) => {
		event.preventDefault();
		receiveDeepLink(url);
	});
}
// What this checkout has that its copy of trunk does not: one walk, read by
// both destinations that need it.
//
// The `.diff` and the pull request (#167) must never disagree about what
// changed — they are two renderings of one answer, and a contributor choosing
// between them is choosing a destination, not a different set of edits. So the
// walk lives here, once, and each destination interprets the result.
//
// Returns the base commit alongside the files because the pull request needs it
// as the commit's parent, and it is the same oid the diff was taken against.
async function collectChangedFiles(dir, baseOid = null) {
    // The diff base is the branch point of whatever ticket is being worked on
    // (#108) — the trunk snapshot this branch was created from, passed in by the
    // caller from the site's registry entry.
    //
    // It is deliberately NOT the remote `origin/trunk`: diffing local edits
    // against a trunk that has moved would embed reversed upstream changes and
    // foreign context lines into the patch, and it would apply nowhere. The
    // route to Trac-applicable patches is the "Update to latest trunk" action
    // (#94), after which the branch point and origin/trunk coincide.
    //
    // Nor is it the live `refs/heads/trunk`, which that same update moves while
    // existing ticket branches stay where they were born — reading it would
    // reintroduce exactly the upstream drift described above for every branch
    // created before the update.
    //
    // And it cannot be HEAD any more: parked work lives in a WIP commit, so
    // HEAD-relative would report an empty patch for a ticket the contributor has
    // been working on all morning.
    let base = baseOid;
    if (!base) {
        // No branch point on record: a site still on trunk, or one adopted from
        // disk. HEAD is the trunk snapshot there, which is what this always used
        // to diff against.
        try { base = await resolveRef(dir, 'HEAD'); } catch {}
        if (!base) {
            try { base = await resolveRef(dir, 'refs/heads/trunk'); } catch {}
        }
    }
    if (!base) {
        // Nothing to compare against: `.git` is gone, unreadable, or has no
        // commit. An error, not "No changes": a patch panel that quietly shows
        // nothing for a broken site is the failure nobody reports.
        throw new Error(`${dir} is not a repository the app can read: no HEAD and no trunk to compare against.`);
    }

    // One scan, against the branch point. Untracked files need no staging to
    // appear: the scan already reports them as [path, 0, 2, 0] and the
    // head !== workdir filter below keeps them. The `git.add` loop that used to
    // stand here staged every untracked file into the contributor's real index
    // and never unstaged it (#85) — with the branch point as the base it earns
    // nothing, so it is gone. (`staleStagedPaths` in trunk-update.js stays: it
    // still has to clean up residue left in indexes by earlier versions.)
    const matrix = await changesAgainst(dir, base);
    // A pre-fix WIP may already contain generated Gutenberg files. Exclude
    // only additions absent from the contribution's base; tracked source in
    // that base still participates in the diff.
    const changed = matrix.filter(([filepath, head, workdir]) => head !== workdir && !(head === 0 && filepath.startsWith('gutenberg/')));
    // Every base blob in one spawn, rather than one process per changed file.
    // A failed batch reads as every base unreadable, which classifyChangedFile
    // names above the diff rather than diffing: wider than the per-file catch
    // this replaced, but on the safe side.
    const inBase = changed.filter(([, head]) => head !== 0).map(([filepath]) => filepath);
    const baseBlobs = await readBlobs(dir, base, inBase).catch(() => new Map());
    const files = [];
    for (const [filepath, head, workdir] of changed) {
        const abs = path.join(dir, filepath);
        const workBuf = workdir ? await fs.promises.readFile(abs).catch(() => null) : null;
        files.push({
            path: filepath,
            // The status codes, not the buffers, are what say whether a file is
            // gone: a read that failed for any other reason must not be reported
            // as a deletion, which in a pull request would actually delete it —
            // and in a `.diff` would tell the next checkout to remove a file
            // nobody removed (#85).
            inHead: head !== 0,
            inWorkdir: workdir !== 0,
            base: (head !== 0 && baseBlobs.get(filepath)) || null,
            work: workBuf
        });
    }
    return { baseOid: base, files };
}

// What the patch will say about one of the walk's rows, decided once and read
// twice: patch generation renders the answer, and the unsubmitted-work count
// (#239) totals it. Sharing the decision is what keeps the card's note and the
// patch modal from ever disagreeing about whether there is anything to say.
//
// - 'unreadable': present but it would not open — not a deletion, and not
//   something to guess about either. Or the base side is on record but will
//   not read back — a damaged object store; carrying on would name it
//   `/dev/null` and turn an edit into an addition that applies nowhere.
//   Either way it is named above the diff (#85): a change the patch does not
//   carry is one the contributor has to hear about, so it counts.
// - 'binary': checked on the bytes, before a utf8 decode turns undecodable
//   ones into U+FFFD and hides them. A unified diff cannot carry it, so it
//   too is named above the diff, and counts.
// - 'unchanged': both sides equal once line endings are normalized — the
//   churn of a CRLF checkout (native git on Windows), which must reach
//   neither a Trac patch nor the note's count. Only a file that exists on
//   both sides can be unchanged: whether one was added or deleted is a
//   question about which side it is on, and the status codes are what answer
//   it (#85), not the text. An empty file added, and an empty file deleted,
//   both render '' on both sides and used to come out 'unchanged' — dropped
//   from the patch and uncounted by the note, with nothing on screen to say
//   so (#311).
// - 'text': a real difference, normalized on both sides for the same reason.
function classifyChangedFile(file) {
    const gone = !file.inWorkdir;
    if (!gone && !file.work) return { kind: 'unreadable' };
    if (file.inHead && !file.base) return { kind: 'unreadable' };
    if ((file.base && file.base.includes(0)) || (file.work && file.work.includes(0))) {
        return { kind: 'binary' };
    }
    const a = file.base ? normalizeEol(file.base.toString('utf8')) : '';
    const b = file.work ? normalizeEol(file.work.toString('utf8')) : '';
    if (file.inHead === file.inWorkdir && a === b) return { kind: 'unchanged' };
    return { kind: 'text', a, b };
}

async function createMinimalPatchForDir(dir, baseOid = null) {
    const { files } = await collectChangedFiles(dir, baseOid);
    let patch = '';
    const binaries = [];
    const unreadable = [];
    for (const file of files) {
        const kind = classifyChangedFile(file);
        if (kind.kind === 'unchanged') continue;
        if (kind.kind === 'unreadable') {
            unreadable.push(file.path);
            continue;
        }
        if (kind.kind === 'binary') {
            binaries.push(file.path);
            continue;
        }
        const gone = !file.inWorkdir;
        const { a, b } = kind;
        // `/dev/null` names whichever side does not exist, and it is not
        // decoration: classify() in patch-plan.cjs reads an add or a delete
        // from the filename alone, never from "the hunk removes every line".
        // Named `b/<path>`, a deletion comes back through this app's own
        // reader as a modification, and the applier writes an empty file where
        // the patch said remove.
        //
        // Which side exists is the walk's answer, not the buffers'.
        const oldName = file.inHead ? `a/${file.path}` : '/dev/null';
        const newName = gone ? '/dev/null' : `b/${file.path}`;
        // An empty file added, or an empty file deleted: there is no line on
        // either side, so jsdiff emits a section with no hunk at all — which
        // `git apply` rejects as "no valid patches in input", taking the whole
        // patch and every unrelated file in it. Git's own extended header is
        // how an empty file is carried, so that is what this emits (#311).
        if (a === b) {
            patch += emptyFileSection(file.path, oldName, newName, gone);
            continue;
        }
        // No blank line between sections. jsdiff keeps consuming lines past a
        // `\ No newline at end of file` marker, so a separator becomes a
        // phantom empty context line and the section stops applying to any
        // file that does not end in a newline — the file it just described.
        // Each section already ends in one.
        patch += withoutPhantomNoNewline(
            JsDiff.createTwoFilesPatch(oldName, newName, a, b, '', '', { context: 3 }),
            gone && a.endsWith('\n')
        );
    }
    return skippedNotice(binaries, unreadable) + patch;
}

/**
 * The section for an empty file that was added or deleted (#311).
 *
 * A unified diff describes a file by its lines, and an empty file has none —
 * so what says this happened at all is the header. `git apply` reads an
 * addition or a deletion with no hunk only from the `diff --git` line plus
 * `new file mode` / `deleted file mode`; without them it refuses the input as
 * garbage. The `---`/`+++` pair is kept alongside because `/dev/null` is what
 * this app's own reader classifies from (#85), and it is what makes the
 * section look like every other one in the patch.
 *
 * The mode is the plain-file default, which is what this generator carries for
 * every file: it does not record modes, so an executable bit is not preserved
 * here any more than it is on a non-empty addition.
 *
 * @param {string}  filepath Repo-relative path.
 * @param {string}  oldName  Old side as the patch names it.
 * @param {string}  newName  New side as the patch names it.
 * @param {boolean} gone     True when the file is the one being deleted.
 * @return {string} One patch section, ending in a newline.
 */
function emptyFileSection(filepath, oldName, newName, gone) {
    const mode = gone ? 'deleted file mode 100644' : 'new file mode 100644';
    return `${'='.repeat(67)}\n`
        + `diff --git a/${filepath} b/${filepath}\n`
        + `${mode}\n`
        + `--- ${oldName}\n`
        + `+++ ${newName}\n`;
}

/**
 * Drops the `\ No newline at end of file` marker jsdiff adds to a deletion
 * whether or not it is true (#85).
 *
 * jsdiff decides the marker from the *new* side, and a deletion's new side is
 * the empty string — which it reads as "no trailing newline", so every deletion
 * comes out claiming the removed file lacked one. The marker attaches to the
 * preceding `-` line, so on a file that did end in a newline it asserts
 * something false about the old side and `git apply` refuses the patch — the
 * whole patch, since it is all-or-nothing, unrelated files included. `patch(1)`
 * tolerates it; the destination is a Trac ticket read by a committer running
 * `git apply`, so tolerance elsewhere is not enough.
 *
 * @param {string}  section One createTwoFilesPatch section.
 * @param {boolean} phantom True when the marker is jsdiff's invention.
 * @return {string} The section, marker removed only when it was not earned.
 */
function withoutPhantomNoNewline(section, phantom) {
    if (!phantom) return section;
    return section.replace(/\n\\ No newline at end of file\n$/, '\n');
}

/**
 * The `#` lines naming the changed files this patch does not carry (#85).
 *
 * Above the whole diff rather than between sections, which is the placement
 * patch-provenance.cjs already established for the handoff header: `git apply`
 * and `patch` skip leading comment lines, this app's own parser starts at the
 * first `---`, and the blocks stack readably when a patch has several.
 *
 * @param {Array<string>} binaries   Files a unified diff cannot represent.
 * @param {Array<string>} unreadable Files whose contents would not load.
 * @return {string} The notice, or an empty string when there is nothing to say.
 */
function skippedNotice(binaries, unreadable) {
    const block = (paths, reason) => {
        if (!paths.length) return '';
        const many = paths.length > 1;
        return `# ${paths.length} ${many ? 'files are' : 'file is'} not in this patch — ${reason(many)}:\n`
            + paths.map((p) => `#   ${p}\n`).join('');
    };
    const notice = block(binaries, () => 'a text diff cannot carry binary content')
        + block(unreadable, (many) => `${many ? 'their' : 'its'} contents could not be read`);
    return notice ? `${notice}\n` : '';
}

// The same change, in the shape the tree API takes (#167).
//
// One difference from the `.diff`, and it is the pull request being more
// faithful rather than different: binary files are carried, because a blob is
// base64 and a unified diff is not — the patch names them above the diff
// instead (#85). Deletions are carried by both now (#85/#174). The shaping —
// modes, deletions, and the CRLF handling that keeps a Windows checkout from
// rewriting every line — lives in pr-files.cjs, where both platform branches
// are testable.
async function collectPullRequestFiles(dir, baseOid = null) {
    const { baseOid: base, files } = await collectChangedFiles(dir, baseOid);
    // pr-files.cjs calls it `headOid`, from when the base always was HEAD. It is
    // the commit the files were compared against, which under #108 is the
    // branch point — the same oid the pull request needs as its parent, so the
    // value is right even where the name has not caught up.
    const entries = await buildPullRequestEntries(files, { treeEntryMode, fs, dir, headOid: base, platform: process.platform });
    return { baseOid: base, files: entries };
}

ipcMain.handle('git:get-patch', async (_e, sitePath) => {
    try {
        const patch = await createMinimalPatchForDir(sitePath, await patchBaseOid(sitePath));
        return { ok: true, patch };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// Saving a patch, with or without the provenance a mentor handoff needs (#166).
//
// `{ handoff: true }` is the only difference: the file gets the header from
// patch-provenance.cjs and a name that says whose work it is, so someone else
// can push it and the props still land on the person who wrote it. Every other
// Trac names its destination so the ownership guard can distinguish a file for
// submission from an ordinary backup. Both it and the save-before-update path
// still get the bare diff under the name it has always had.
ipcMain.handle('git:save-patch', async (_e, sitePath, options) => {
    try {
        const handoff = Boolean(options && options.handoff);
        const submission = handoff || (options && options.destination === 'trac');
        if (submission) {
            const refusal = await appliedPatchSubmissionRefusal(sitePath);
            if (refusal) return refusal;
        }
        const baseOid = await patchBaseOid(sitePath);
        const patch = await createMinimalPatchForDir(sitePath, baseOid);

        // The header describes what was diffed, so it is read from the same
        // recorded state the status handler reports, not asked of the caller:
        // the renderer should not be able to put a different handle or a
        // different base on someone's patch than the one this site has.
        let header = '';
        let name = 'wordpress.patch';
        if (handoff) {
            const s = await getStore();
            const meta = (s.get('siteMeta') || {})[sitePath] || {};
            const { wporgHandle: handle = null, contributionEvent: event = null } = s.get('preferences') || {};
            header = buildProvenanceHeader({
                handle,
                event,
                ticketId: meta.tracTicket,
                workItem: workItemFor(meta),
                // The base the patch was actually diffed against, which on a
                // ticket branch is the trunk it was born at — not the site's
                // current trunk, which "Update to latest trunk" may have moved
                // forward since (#108). Reading the date off that commit rather
                // than the site record keeps the two halves of the line
                // describing the same commit.
                ...(await baseProvenance(sitePath, baseOid, meta)),
                generatedAt: new Date().toISOString()
            });
            name = handoffFilename({ handle, ticketId: meta.tracTicket });
        }

        const { filePath, canceled } = await dialog.showSaveDialog({
            title: handoff ? __('Save Patch for Handoff') : __('Save Diff File'),
            defaultPath: path.join(os.homedir(), name),
            filters: [
                { name: __('Patch Files'), extensions: ['patch', 'diff'] },
                { name: __('All Files'), extensions: ['*'] }
            ]
        });

        if (canceled || !filePath) {
            return { ok: false, canceled: true };
        }

        await fs.promises.writeFile(filePath, header + patch, 'utf8');
        return { ok: true, filePath };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// --- Opening a pull request (#167) ---
//
// The access token lives here and nowhere else: one module-level variable, for
// the length of one app run. It is never written to electron-store, never
// logged, and never sent to the renderer — the renderer is told a login, which
// is a name, not a credential. Signing out is forgetting a variable, and so is
// quitting the app.
//
// That is a deliberate cost. A contributor who restarts the app signs in again.
// The machine this runs on is often a borrowed laptop in a contributor-day
// room, and a `repo` token outliving the session on one of those is a
// worse trade than a second sign-in.
let githubToken = null;
let githubLogin = null;
// Set while a device-flow poll is in flight; the object identity is what the
// poll checks, so a cancel followed immediately by a new sign-in cannot cancel
// the new one.
let githubSignIn = null;

function forgetGithubToken() {
    githubToken = null;
    githubLogin = null;
}

ipcMain.handle('github:account', async () => ({
    ok: true,
    login: githubLogin,
    // The panel says "sign-in is not set up in this build" rather than offering
    // a button that can only fail.
    configured: Boolean(getGithubClientId()),
    // Null in every shipped build. When an env switch is set, the card has to
    // say so: the switches are typed in a terminal minutes earlier, and an
    // app that looks identical either way is how a dry run that silently was
    // not one opened a real pull request during testing.
    testMode: githubTestMode()
}));

ipcMain.handle('github:sign-out', async () => {
    forgetGithubToken();
    return { ok: true };
});

ipcMain.handle('github:sign-in-cancel', async () => {
    if (githubSignIn) githubSignIn.canceled = true;
    githubSignIn = null;
    return { ok: true };
});

ipcMain.handle('github:sign-in', async (event) => {
    const started = await requestDeviceCode();
    if (!started.ok) {
        logEvent('github', `sign-in could not start: ${started.reason}`);
        return started;
    }

    // A second sign-in supersedes the first rather than racing it.
    if (githubSignIn) githubSignIn.canceled = true;
    const session = { canceled: false };
    githubSignIn = session;

    // The poll runs past this handler's return so the code can be on screen
    // while the contributor is in the browser. Its outcome comes back as an
    // event, the same shape the install and script runners use.
    //
    // `githubSignIn` stays pointing at this session until the very end,
    // including through the fetchViewer await: it is how the cancel handler
    // reaches an in-flight sign-in, and clearing it early opened a window where
    // Cancel was a no-op and the contributor ended up signed in anyway.
    (async () => {
        const finish = (payload) => {
            if (githubSignIn === session) githubSignIn = null;
            if (!session.canceled && !event.sender.isDestroyed()) event.sender.send('github:sign-in:done', payload);
        };

        const polled = await pollForToken(started, { isCanceled: () => session.canceled });
        if (session.canceled) return finish(null);
        if (!polled.ok) {
            logEvent('github', `sign-in ended: ${polled.reason}`);
            return finish(polled);
        }

        const viewer = await fetchViewer(polled.token);
        if (session.canceled) return finish(null);
        if (!viewer.ok) {
            logEvent('github', `sign-in could not identify the account: ${viewer.reason}`);
            return finish(viewer);
        }

        githubToken = polled.token;
        githubLogin = viewer.login;
        logEvent('github', `signed in as ${describeRefused(viewer.login)}`);
        finish({ ok: true, login: viewer.login });
    })();

    // The device code is not the token, and the renderer needs both halves of
    // it — the code to show and the page to open.
    return { ok: true, userCode: started.userCode, verificationUri: started.verificationUri };
});

ipcMain.handle('github:open-pr', async (event, sitePath, options = {}) => {
    if (!githubToken || !githubLogin) {
        return { ok: false, reason: 'unauthorized', error: __('Sign in to GitHub first.'), stage: 'auth' };
    }

    // The ticket is read from this site's stored metadata rather than taken
    // from the caller, for the reason the handoff header is: the renderer
    // should not be able to file a pull request against a different ticket than
    // the one this site is linked to.
    const s = await getStore();
    const meta = (s.get('siteMeta') || {})[sitePath] || {};
    // What the work item is called, and which repository the fork, the branch
    // and the pull request go to, both follow the site's project type (#251):
    // wordpress-develop and a Trac ticket for Core, WordPress/gutenberg and a
    // GitHub issue for Gutenberg. A record with no type is Core.
    const project = projectTypeForSite(meta);
    const ticketId = meta.tracTicket;
    if (!ticketId) {
        return { ok: false, reason: 'no-ticket', error: project.cards.prNeedsWorkItem, stage: 'auth' };
    }
    const ownershipRefusal = await appliedPatchSubmissionRefusal(sitePath);
    if (ownershipRefusal) return { ...ownershipRefusal, stage: 'ownership' };
    const { wporgHandle: handle = null, contributionEvent = null } = s.get('preferences') || {};

    let collected;
    try {
        collected = await collectPullRequestFiles(sitePath, await patchBaseOid(sitePath));
    } catch (e) {
        return { ok: false, reason: 'error', error: String(e), stage: 'collect' };
    }

    const workItem = workItemFor(meta);
    const title = typeof options.title === 'string' && options.title.trim()
        ? options.title.trim()
        : workItem.defaultPrTitle(ticketId);

    const result = await openPullRequest({
        token: githubToken,
        login: githubLogin,
        ticketId,
        baseSha: collected.baseOid,
        files: collected.files,
        title,
        project,
        body: buildPullRequestBody({
            ticketId,
            handle,
            event: contributionEvent,
            notes: options.notes,
            project: { bodyLine: project.pr.bodyLine, workItemUrl: workItem.urlFor(ticketId) }
        }),
        onProgress: (stage) => {
            if (!event.sender.isDestroyed()) event.sender.send('github:pr:progress', { sitePath, stage });
        }
    });

    // A revoked authorization is the one failure that changes what the app
    // knows: keeping a token that GitHub has stopped honouring would leave the
    // panel offering a button that cannot work.
    if (!result.ok && result.reason === 'unauthorized') forgetGithubToken();
    // The error detail carries GitHub's own words plus the request id, so it is
    // bounded the way every externally-influenced string in this log is.
    logEvent('github', result.ok
        ? `opened pull request #${result.number}`
        : `pull request failed at ${result.stage}: ${result.reason} — ${describeRefused(result.error)}`);
    return result;
});

// --- Trunk update path (#94) --- git mechanics live in src/trunk-update.js;
// these handlers only add IPC plumbing and electron-store writes.

/**
 * The one way a site's record is written: read, change, write, with no `await`
 * between the read and the write.
 *
 * The store's `get` and `set` are synchronous, so the event loop is what
 * serialises writers, and it only does so while nothing yields in between. A
 * writer that reads the record, awaits anything, and then writes what it read
 * saves a snapshot that another writer may have moved on from, and the other
 * writer's change is gone (#172). The value that made that matter is a
 * branch's recorded base, the one thing a branch cannot recompute. So every
 * change is expressed against the record as it is at the moment of the write,
 * and the read happens here, after the store has been awaited.
 *
 * @param {string}                     sitePath
 * @param {(record: Object) => Object} change   Given the current record, returns the record to store.
 * @return {Promise<Object>} The record as written.
 */
async function changeSiteMeta(sitePath, change) {
    const s = await getStore();
    const meta = s.get('siteMeta') || {};
    meta[sitePath] = change(meta[sitePath] || {});
    s.set('siteMeta', meta);
    return meta[sitePath];
}

async function mergeSiteMeta(sitePath, patch) {
    await changeSiteMeta(sitePath, (m) => ({ ...m, ...patch }));
}

// --- Ticket branches (#108) --- git mechanics live in src/ticket-branches.js;
// what follows is the electron-store half: which branch is active and what
// context each one carries.
//
// `tracTicket` and `appliedPatch` describe the *work*, not the site, so under
// this model they live per branch. `label`, `initialized`, `trunkOid` and
// friends stay on the site — one clone, one substrate. So does
// `updateIncomplete`: it describes `node_modules` and `build/`, which every
// branch of a site shares, and kept per branch it was wrong on whichever
// branch the rebuild did not finish on (#419, #475).

async function readSiteMeta(sitePath) {
    const s = await getStore();
    return (s.get('siteMeta') || {})[sitePath] || {};
}

/**
 * The work-item provider a site's meta selects (#251), with the repository its
 * issues live in already bound. Every handler that parses what a contributor
 * typed, or names the work item on screen, goes through this rather than
 * reaching for the Trac parser: a record that predates project types resolves
 * to Core, so the Trac path is unchanged.
 *
 * @param {Object} meta the site's stored meta
 */
function workItemFor(meta) {
    const type = projectTypeForSite(meta);
    const { owner, repo } = type.upstream;
    return workItemProvider(type.workItem.provider, `${owner}/${repo}`);
}

/**
 * The namespace this site's work-item branches are created under — `ticket/` on
 * Core, `issue/` on Gutenberg. Reads accept both (ticket-branches.js), so this
 * is only ever needed where a ref is being built.
 *
 * @param {Object} meta the site's stored meta
 */
function branchPrefixFor(meta) {
    return projectTypeForSite(meta).workItem.branchPrefix;
}

/**
 * Moves a pre-#108 site onto the branch shape without anyone losing a worktree.
 *
 * A site with a linked ticket gets that ticket's branch created at the current
 * trunk tip, its uncommitted work carried onto it (branch+checkout leaves the
 * files alone), and the work-shaped fields moved underneath. A site with
 * no ticket stays on trunk and simply gains an empty `branches` map, so the
 * migration is a no-op for anyone who never linked one.
 *
 * Idempotent and best-effort: a site whose directory is missing or is not a
 * repository must not block the app from starting.
 *
 * @param {string} sitePath
 */
async function migrateSiteToBranches(sitePath) {
    const m = await readSiteMeta(sitePath);
    if (m.branches) return m;
    // Nothing was being worked on, so there is no work to put on a branch. The
    // empty map is recorded so this does not re-run, and it costs no git I/O.
    if (!m.tracTicket) {
        return changeSiteMeta(sitePath, (now) => (now.branches ? now : { ...now, branches: {}, currentBranch: TRUNK }));
    }

    try {
        const prefix = branchPrefixFor(m);
        const ref = ticketBranchRef(m.tracTicket, prefix);
        const existing = await listTicketBranches(sitePath);
        // A branch that already exists was not created by this app, so its fork
        // point is not on record and cannot be recovered on a depth-1 clone.
        // Left null deliberately: patch operations refuse this branch instead
        // of guessing from today's trunk, which is not necessarily its fork
        // point (#308).
        const baseOid = existing.includes(ref)
            ? null
            : (await startTicketBranch(sitePath, m.tracTicket, { prefix })).baseOid;
        const migrated = {
            branches: {
                [ref]: {
                    tracTicket: m.tracTicket,
                    baseOid,
                    appliedPatch: m.appliedPatch || null,
                    lastUsedAt: new Date().toISOString()
                }
            },
            currentBranch: ref
        };
        // The git work above sits between this function's read and its write,
        // so a migration that finished in the meantime wins: its map is the one
        // with the branch point the checkout it made is on (#172).
        return changeSiteMeta(sitePath, (now) => (now.branches ? now : { ...now, ...migrated }));
    } catch (e) {
        // Losing the race is not failing. The winner created the branch, so
        // `startTicketBranch` threw `branch-exists` here rather than falling
        // through to the guard above, and the record on disk is already the
        // migrated one. Handing back the read from the top of this function
        // would tell every caller the site has no branches at all, and
        // `branches:rebase` would refuse a ticket whose base is on record as
        // having none.
        const current = await readSiteMeta(sitePath);
        if (current.branches) {
            // Logged even though it is benign: what this branch tests is the
            // record, not the error, so a genuine failure that happens to
            // coincide with another flow finishing the migration would
            // otherwise leave nothing anywhere.
            logEvent('branches', `migration of ${describeRefused(sitePath)} was finished by another flow first — ${String(e && e.message ? e.message : e)}`);
            return current;
        }
        // A site that cannot be branched right now — directory on a volume that
        // is not mounted, a clone that never finished — keeps working exactly as
        // it did before. Nothing is persisted, so the next attempt retries:
        // writing an empty `branches` map here would trip the guard above and
        // strand the site on the old shape permanently.
        logEvent('branches', `could not migrate ${describeRefused(sitePath)} — ${String(e && e.message ? e.message : e)}`);
        return m;
    }
}

/**
 * The branch the app believes is active, reconciled against what is actually
 * checked out — a user with their own git client can move HEAD behind our back,
 * and the registry is not the authority on the worktree.
 *
 * `migrate` is opt-in because migrating creates a branch and moves HEAD. That
 * must not happen as a side effect of a read — `branches:list` can be called
 * while an install, a build or the Playground server is running against the
 * directory. Only the handlers that are already about to move HEAD pass it.
 *
 * @param {string}  sitePath
 * @param {Object}  [root0]
 * @param {boolean} [root0.migrate]
 */
async function activeBranch(sitePath, { migrate = false } = {}) {
    const m = migrate ? await migrateSiteToBranches(sitePath) : await readSiteMeta(sitePath);
    let ref = null;
    try { ref = await currentBranchName(sitePath); } catch {}
    if (!ref) ref = m.currentBranch || TRUNK;
    return { ref, meta: (m.branches || {})[ref] || null, site: m };
}

/**
 * A switch whose checkout died part-way leaves HEAD on the branch it was
 * leaving, over a worktree that is half the other branch's. Parking in that
 * state would commit the mixture over the good WIP commit, so every operation
 * that parks refuses until it is reconciled. Two things reconcile it, both a
 * forced checkout with no park (`resumeSwitch`): retrying the same switch,
 * and Unlink, which finishes on trunk whatever the marker names.
 *
 * @param {string} sitePath
 * @param {Object} [options]
 * @param {string} [options.retryTo] The destination being asked for.
 */
async function midSwitchBlock(sitePath, { retryTo = null } = {}) {
    const { switchInProgress } = await readSiteMeta(sitePath);
    if (!switchInProgress) return null;
    // The retry the sentence below asks for: the same destination again,
    // which `resumeSwitch` finishes without parking. Any other destination
    // would park first, and parking is what the marker forbids.
    if (retryTo && switchInProgress.to === retryTo) return null;
    const { from, to } = switchInProgress;
    return {
        ok: false,
        code: 'switch-incomplete',
        switchInProgress,
        // Same branch on both ends: a move onto the current trunk whose file
        // swap did not finish. The card offers no retry for the ticket in
        // hand, so the sentence names the exit that exists.
        error: from === to
            ? `Moving your work on ${to} onto the current trunk did not finish its file swap. `
                + 'Unlink the ticket and continue it to finish; your work is committed on its branch.'
            : `A previous switch from ${from} to ${to} did not finish. `
                + `Retry it before making other changes — your work on ${from} is still committed on that branch.`
    };
}

/**
 * A site the old engine made is read but never written (#385): the binary and
 * isomorphic-git disagree on what a shallow checkout may do, and the decision
 * was a new site rather than a migration. Same shape as `midSwitchBlock`, so
 * the handlers and the renderer treat both refusals alike. Delete, the patch
 * export and opening a pull request are deliberately not behind it: they are
 * how the work leaves, and none of them touches the checkout. One write
 * outside the checkout still reaches such a site on purpose: `site:status`
 * keeps `.git/info/exclude` current.
 *
 * The export covers the branch that is checked out. Work parked on another
 * ticket's branch needs a switch to reach, and the switch is refused, so it
 * stays where it is; the docs say so.
 *
 * @param {string} sitePath
 */
const NO_ORIGIN_ERROR = 'This site has no origin remote to fetch from, so it cannot be updated. Add one from a terminal (git remote add origin <url>) or create a new site.';

/**
 * The update fetches from the checkout's own `origin` (#359), which every
 * site the app clones has and a site added from disk may not. Told before
 * the fetch, with the app's sentence, rather than by Git's stderr after the
 * ticket was parked. Same shape as the other two blocks.
 *
 * @param {string} sitePath
 */
async function noOriginBlock(sitePath) {
    let url = null;
    // A read that fails is not an answer: the fetch that follows reports its
    // own reason, the way a status read that fails reports `legacy: false`.
    try { url = await remoteUrl(sitePath, 'origin'); } catch { return null; }
    if (url) return null;
    return { ok: false, code: 'no-origin', error: NO_ORIGIN_ERROR };
}

async function legacySiteBlock(sitePath) {
    if (!await isLegacySite(sitePath)) return null;
    return { ok: false, code: 'legacy-site', error: legacySiteError() };
}

/**
 * A merge, rebase, cherry-pick, revert or three-way apply started outside
 * the app and not finished (#352). Every write here ends in a forced
 * checkout, and a forced checkout drops the unmerged entries, the head file
 * and the markers without a word; parking would commit the half-resolved
 * tree as the ticket's work. So the writes that touch the checkout refuse
 * until a terminal finishes or abandons it: the same shape as
 * `legacySiteBlock`, the sentence naming the files and both ways out. Read
 * from the repository on every call, never remembered. A read that fails
 * refuses too, unlike `noOriginBlock`: there the fetch that follows fails
 * on its own, here the checkout that follows would succeed and erase what
 * the read could not see (a mentor's Git holding `index.lock` is the
 * likely reason it could not). Reads, the patch export, opening a pull
 * request, deleting the site and deleting a ticket that is not checked out
 * stay open.
 *
 * @param {string} sitePath
 */
async function mergeInProgressBlock(sitePath) {
    let state = null;
    try {
        state = await mergeInProgress(sitePath);
    } catch (e) {
        logError('git', `could not read the merge state of ${describeRefused(sitePath)}: ${String(e && e.stack ? e.stack : e)}`);
        return { ok: false, code: 'merge-check-failed', error: mergeCheckFailedError(e) };
    }
    if (!state) return null;
    return { ok: false, code: 'merge-in-progress', kind: state.kind, paths: state.paths, error: mergeInProgressError(state) };
}

// What a switch's best-effort cleanup did and why any of it failed (#523):
// the switch never fails for these, so the log is the only trace. Every
// switch goes through withSwitchMarker; results without the fields log nothing.
function logSwitchCleanup(sitePath, result) {
    if (!result) return;
    const site = describeRefused(sitePath);
    if (result.removed && result.removed.length) logEvent('branches', `removed leftover installs in ${site}: ${result.removed.join(', ')}`);
    if (result.excluded && result.excluded.length) logEvent('branches', `excluded leftovers in ${site}: ${result.excluded.join(', ')}`);
    for (const { step, path: entry, error } of result.cleanupErrors || []) {
        logError('branches', `switch cleanup (${step}${entry ? ` ${entry}` : ''}) failed in ${site}: ${String(error && error.stack ? error.stack : error)}`);
    }
}

/**
 * Runs a branch switch with the mid-switch marker around it. The marker is set
 * only when the checkout itself fails: a failure while parking moved nothing, so
 * a retry is safe and does not deserve a blocked site.
 *
 * @param {string}   sitePath
 * @param {Function} run
 */
async function withSwitchMarker(sitePath, run) {
    try {
        const result = await run();
        logSwitchCleanup(sitePath, result);
        await mergeSiteMeta(sitePath, { switchInProgress: null });
        return result;
    } catch (e) {
        if (e && e.stage === 'checkout') {
            await mergeSiteMeta(sitePath, { switchInProgress: { from: e.from || null, to: e.to || null } });
            logError('branches', `checkout failed mid-switch in ${describeRefused(sitePath)}: ${String(e && e.stack ? e.stack : e)}`);
        }
        throw e;
    }
}

/**
 * Switch progress as terminal lines, for the trunk update (#173).
 *
 * `intervalMs: Infinity` suppresses everything except the first frame of a
 * stage and the last one held when it turns over, which is a handful of lines per switch instead of
 * thousands — the same module the panel drives live, in the mode an
 * append-only log wants.
 *
 * @param {Function} sendLog Writes one chunk to the update's log stream.
 * @return {{emit: Function, flush: Function}} Pass `emit` as `onProgress`.
 */
function updateSwitchLogger(sendLog) {
    return createProgressThrottle({
        intervalMs: Infinity,
        onEmit: (payload) => sendLog(`  ${describeSwitchProgress(payload)}\n`)
    });
}

/**
 * Tells the window how much loose work just came along into a new ticket (#108).
 *
 * Deliberately after the answer and deliberately not awaited: the count is a
 * full worktree walk, and linking a ticket is otherwise instant — `git.branch`
 * with a checkout only moves HEAD. Holding the reply for a sentence would make
 * the common Contributor Day sequence (install, link a ticket, then start
 * editing) pay a scan for an answer that is always zero.
 *
 * Counted against HEAD, which the branch now is, so the number says what this
 * ticket's patch will contain rather than what trunk happened to have.
 *
 * @param {Object} event    The IPC event, for its sender.
 * @param {string} sitePath
 * @param {number} ticketId
 */
function reportCarriedWork(event, sitePath, ticketId) {
    countChangesAgainst(sitePath).then((files) => {
        if (!files) return;
        try { event.sender.send(CARRIED_WORK_CHANNEL, { sitePath, ticket: ticketId, files }); } catch {}
    }).catch((e) => {
        // The link already happened and is not in doubt; what is lost is the
        // sentence about it. Logged rather than swallowed, because a worktree
        // this cannot walk is a state someone will need diagnosed later.
        logError('branches', `could not count the work carried into ticket/${ticketId} in ${describeRefused(sitePath)}: ${String(e && e.stack ? e.stack : e)}`);
    });
}

/**
 * Streams a switch's progress to the window that asked for it (#173).
 *
 * Additive on purpose: the handler still awaits and returns its result exactly
 * as before, and this only sends alongside. Restructuring into an
 * invoke-then-done pair would have meant the renderer subscribing after the
 * invoke answers — and the first checkout event lands about 4ms in, so the
 * beginning of every switch would be lost.
 *
 * Sends are wrapped because the window can be gone by the time a multi-second
 * checkout finishes, and a closed window must not turn a completed switch into
 * a failure.
 *
 * @param {Object} event    The IPC event, for its sender.
 * @param {string} sitePath Which site the progress belongs to.
 * @return {{emit: Function, flush: Function}} Pass `emit` as `onProgress`.
 */
function switchProgressReporter(event, sitePath) {
    return createProgressThrottle({
        onEmit: (payload) => {
            try { event.sender.send(SWITCH_PROGRESS_CHANNEL, { sitePath, ...payload }); } catch {}
        }
    });
}

/**
 * Where the state that describes the *work* lives: per branch once a ticket is
 * being worked on, at site level on trunk and for sites that predate #108. One
 * reader and one writer, so `appliedPatch` cannot drift between the two
 * shapes.
 *
 * @param {string} sitePath
 */
async function readWorkMeta(sitePath) {
    const { ref, meta, site } = await activeBranch(sitePath);
    return ref === TRUNK || !meta ? site : meta;
}

/**
 * Refuse to publish a checkout that still contains a named patch layer (#328).
 *
 * The diff against the ticket's base contains both that layer and any edits
 * made after it. There is no honest single owner for that combined diff, and
 * the app cannot separate the two safely. An ordinary, unattributed Save is
 * deliberately not routed through this guard: it remains available as the
 * backup contributors are told to make before reverting or discarding work.
 *
 * @param {string} sitePath
 * @return {Promise<?{ok: false, reason: string, error: string}>}
 */
async function appliedPatchSubmissionRefusal(sitePath) {
    const { ref, meta, site } = await activeBranch(sitePath);
    const number = prNumberFromRef(ref);
    if (number !== null) return { ok: false, reason: 'pr-checkout', error: prSubmissionRefusal(number) };
    const appliedPatch = (ref === TRUNK || !meta ? site : meta).appliedPatch;
    if (!appliedPatch) return null;

    const label = typeof appliedPatch.label === 'string' ? appliedPatch.label.trim() : '';
    return {
        ok: false,
        reason: 'applied-patch',
        error: label
            ? sprintf(
                // translators: %s: the name of the patch or pull request, such as 60001.diff or PR #6717.
                __('%s is applied. Revert it before submitting this checkout as your own work.'),
                label
            )
            : __('The patch you applied is applied. Revert it before submitting this checkout as your own work.')
    };
}

/**
 * A work-meta change computed from the work meta itself, applied at the moment
 * of the write instead of from a read taken before it.
 *
 * Which scope the write lands in is the one part that cannot be answered
 * without yielding, so it is answered first; everything after it is a single
 * read-change-write. The alternative, reading the work meta and deciding from
 * that read, is the shape that loses whatever another flow wrote in between
 * (#172).
 *
 * Against a named branch rather than HEAD: the caller that needs this has the
 * ref in hand and has already refused if it is trunk, so re-deriving it from
 * HEAD would spend a Git spawn to ask a question that is already answered and
 * could answer it differently.
 *
 * @param {string}                    sitePath
 * @param {string}                    ref
 * @param {(work: Object) => ?Object} change   Given the current work meta, the patch to merge, or null to write nothing.
 */
async function changeWorkMetaOn(sitePath, ref, change) {
    const scope = await workMetaScope(sitePath, ref);
    await changeSiteMeta(sitePath, (m) => {
        if (!scope) {
            const patch = change(m);
            return patch ? { ...m, ...patch } : m;
        }
        const branches = m.branches || {};
        // The scope was resolved before the store was awaited, so the entry it
        // named can have been deleted since. Re-creating it here would leave a
        // branch record holding this one field and no branch point.
        if (!branches[scope]) return m;
        const patch = change(branches[scope]);
        if (!patch) return m;
        return { ...m, branches: { ...branches, [scope]: { ...branches[scope], ...patch } } };
    });
}

/**
 * Moves the applied-patch record onto the branch a carry just took the files
 * to (#236).
 *
 * A carry is `branch` plus `checkout`: HEAD moves and the worktree is left
 * alone, so the edits ride along. The record describing them did not, and the
 * two ended in different places — the changes on the ticket, the claim about
 * them on trunk. Returning to trunk then met a panel naming a patch, counting
 * its files and offering to revert it over a clean tree, and the revert failed
 * blaming a trunk update that never happened.
 *
 * A function of the record rather than a write of its own, because it has to
 * land in the same `changeSiteMeta` that creates the branch's entry and moves
 * `currentBranch` onto it. Split off, the clear and the write can be separated
 * by a concurrent write, leaving the record in both places or in neither; and
 * even run back to back, a quit or a crash between the two writes persists the
 * state #236 described — the files on the branch, the claim about them still
 * on trunk (#474). Folded in, the entry is still created holding its branch
 * point, in the same write that gives it one (#172).
 *
 * @param {Object} m   The site's record, with the branch's entry already in it.
 * @param {string} ref The branch the work was carried onto.
 * @return {Object} The record to store.
 */
function carryAppliedPatch(m, ref) {
    const carried = m.appliedPatch;
    if (!carried) return m;
    const branches = { ...(m.branches || {}) };
    // An entry that already holds a record — left by a branch of this name
    // that Git no longer has — is not trunk's to replace. Overwriting it would
    // drop the text Revert reverses with, leaving a patch on disk the app
    // cannot undo — the same loss this function exists to prevent, in the
    // other direction. Trunk's record is left where it is, visibly wrong,
    // rather than taking the other one down with it.
    if (branches[ref].appliedPatch) return m;
    branches[ref] = { ...branches[ref], appliedPatch: carried };
    return { ...m, appliedPatch: null, branches };
}

async function writeWorkMeta(sitePath, patch) {
    const { ref } = await activeBranch(sitePath);
    const scope = await workMetaScope(sitePath, ref);
    return scope ? mergeBranchMeta(sitePath, scope, patch) : mergeSiteMeta(sitePath, patch);
}

/**
 * Which scope a work-meta write for `ref` lands in, branch or site, without
 * writing — the same rule `readWorkMeta` reads by, so a caller that needs to
 * know where the value it just wrote can be found does not have to guess.
 *
 * A ref with no entry of its own has nowhere per-branch to go: a site that
 * predates #108, one whose migration could not run, a branch the contributor's
 * own Git client checked out. The site is where the value lives for those, and
 * where the reader will look for it.
 *
 * @param {string} sitePath
 * @param {string} ref
 * @return {Promise<?string>} The branch, or null for the site.
 */
async function workMetaScope(sitePath, ref) {
    if (ref === TRUNK) return null;
    const m = await readSiteMeta(sitePath);
    return (m.branches || {})[ref] ? ref : null;
}

// The `branches` map is replaced whole, so it is computed from the record at
// the moment of the write, not from a read made a step earlier: the step in
// between is exactly where a branch another flow had just started went missing
// (#172).
async function mergeBranchMeta(sitePath, ref, patch) {
    await changeSiteMeta(sitePath, (m) => {
        const branches = { ...(m.branches || {}) };
        branches[ref] = { ...(branches[ref] || {}), ...patch };
        return { ...m, branches };
    });
}

/**
 * The diff base for whatever is checked out: a ticket branch's recorded branch
 * point, or null on trunk — where the patch generator falls back to HEAD.
 *
 * A ticket branch without a recorded base refuses rather than guessing from
 * today's trunk (#308). That state belongs to sites or branches created outside
 * the app; 1.0 does not attempt to adopt or repair it.
 *
 * @param {string} sitePath
 * @return {Promise<?string>}
 */
async function patchBaseOid(sitePath) {
    const ref = await currentBranchName(sitePath);
    if (!ref || ref === TRUNK) return null;

    const recorded = ((await readSiteMeta(sitePath)).branches || {})[ref];
    if (recorded && recorded.baseOid) return recorded.baseOid;
    throw new Error('This ticket has no recorded starting point, so the app cannot safely compare or discard its work.');
}

/**
 * The `trunkOid`/`trunkDate` pair a handoff header should carry (#166), for the
 * base the patch was really diffed against (#108).
 *
 * On trunk there is nothing to correct and the site record is used as it always
 * was. On a ticket branch the site record describes where trunk is *now*, which
 * an "Update to latest trunk" can have moved past the branch's own base — so the
 * date is read off the base commit itself. If that read fails the date is
 * dropped rather than guessed: a header with no date is honest, one that dates a
 * commit it is not describing is not.
 *
 * @param {string}  dir     Site working directory.
 * @param {?string} baseOid Base the patch was diffed against, or null on trunk.
 * @param {Object}  meta    The site's stored metadata.
 * @return {Promise<{trunkOid: ?string, trunkDate: ?string}>} Header fields.
 */
async function baseProvenance(dir, baseOid, meta) {
    if (!baseOid || baseOid === meta.trunkOid) {
        return { trunkOid: meta.trunkOid, trunkDate: meta.trunkDate };
    }
    try {
        const { date } = await readCommitInfo(dir, baseOid);
        return { trunkOid: baseOid, trunkDate: date };
    } catch {
        return { trunkOid: baseOid, trunkDate: null };
    }
}

/**
 * The files standing between where this ticket started and where it is now —
 * the note's measurement (#239). Same base and same walk as the patch, filtered
 * to the rows the patch would actually speak about, so the note and the modal
 * are two renderings of one answer. On trunk `patchBaseOid` answers null and the
 * walk falls back to HEAD, which is what the note has always read there.
 *
 * Throws when the base could not be read (#308) rather than measuring against
 * HEAD: on a resumed ticket HEAD is the contributor's own parked work, so the
 * fallback answers "nothing here" about the very tree this exists to speak for.
 * @param {string} sitePath
 * @return {Promise<Array<string>>} Paths, gitignored ones excluded.
 */
// Each changed file with whether it is new (#669): on the base's side or not,
// which is the status codes' answer, as `classifyChangedFile` reads them.
async function collectUnsubmittedEntries(sitePath) {
    const { files } = await collectChangedFiles(sitePath, await patchBaseOid(sitePath));
    return files
        .filter((file) => classifyChangedFile(file).kind !== 'unchanged')
        .map((file) => ({ path: file.path, added: !file.inHead && file.inWorkdir }));
}

async function collectUnsubmittedFiles(sitePath) {
    return (await collectUnsubmittedEntries(sitePath)).map((entry) => entry.path);
}

// Each of these files' fingerprint now, or null for one that is not there.
async function fingerprintsNow(sitePath, files) {
    const now = {};
    for (const file of files) {
        now[file] = fingerprint(await fs.promises.readFile(path.join(sitePath, file)).catch(() => null));
    }
    return now;
}

// The applied patch's or checked-out pull request's files the contributor
// has changed since (#669), for "also edited". `unsubmitted` is the branch's
// changed paths, which is the whole answer for a pull request (its head is
// the base); a patch is compared with what it wrote. A kept patch applied
// before the app fingerprinted what it wrote is read the way a pull request
// is: each of its files still changed may have been edited, so the discard
// and the revert that keep it stay offered. Nothing to say, or a branch that
// cannot be read, is none.
async function editedSinceAppliedChange(sitePath, unsubmitted) {
    try {
        const active = await activeBranch(sitePath);
        const work = active.ref === TRUNK || !active.meta ? active.site : active.meta;
        const fingerprints = work.appliedPatch?.fingerprints;
        if (fingerprints) {
            return editedSinceChange({ fingerprints, now: await fingerprintsNow(sitePath, Object.keys(fingerprints)) });
        }
        if (work.appliedPatch?.text) {
            return editedSinceChange({ prFiles: work.appliedPatch.files, unsubmitted });
        }
        if (prNumberFromRef(active.ref) !== null) {
            return editedSinceChange({ prFiles: work.files, unsubmitted });
        }
    } catch (e) {
        logError('git:unsubmitted-work', `could not compare with the applied change: ${String(e && e.message || e)}`);
    }
    return [];
}

// Two questions, deliberately two channels (#239). This one asks "are there
// edits not written down yet" — the narrow reading the checkout guards need:
// the trunk-update dirty dialog protects exactly the files a force checkout
// would overwrite, and parked work is not among them. Everything that asks
// what this ticket has done — the card's note, and the patch-apply collision
// scan (#301) — asks `git:unsubmitted-work`'s question instead.
ipcMain.handle('git:worktree-dirty', async (_e, sitePath) => {
    try {
        const files = await collectDirtyFiles(sitePath);
        return { ok: true, dirty: files.length > 0, changedCount: files.length, files };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// The other question: "is there work on this ticket that has not been
// submitted", measured from the branch point rather than from the last time
// anything was written down. Under the ticket-as-branch model (#108) a
// ticket's work lives in its parked WIP commit, so the HEAD-relative reading
// above is correctly "clean" for every change that has survived a ticket
// switch — which is exactly the work the note exists to speak about.
//
// `entries` and `editedSinceChange` are for "Changed files" (#669): which of
// the files are new, and which of the applied change's own the contributor
// has changed since. `renamedByChange` names the paths the applied patch
// renames, which have no revert button of their own.
ipcMain.handle('git:unsubmitted-work', async (_e, sitePath) => {
    try {
        const entries = await collectUnsubmittedEntries(sitePath);
        const files = entries.map((entry) => entry.path);
        const editedSince = await editedSinceAppliedChange(sitePath, files);
        let renamed = [];
        try {
            const { layout } = projectTypeForSite(await readSiteMeta(sitePath)).patch;
            renamed = renamedByPatch((await readWorkMeta(sitePath)).appliedPatch, layout);
        } catch {}
        return { ok: true, dirty: files.length > 0, changedCount: files.length, files, entries, editedSinceChange: editedSince, renamedByChange: renamed };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// "Discard this ticket to its base", and "Discard your changes" with
// `keepChange` below: throws away everything
// the modal shows, which on a ticket branch is measured from the branch point
// (#108/#239) and so includes the parked WIP commit. Rewinds to `patchBaseOid`
// — the same base the diff was taken against — so the modal ends on "No
// changes". The branch survives and the ticket stays linked; only its work is
// gone. On trunk there is nothing past HEAD to rewind, so it falls back to the
// uncommitted-only reset.
//
// A base the app could not read refuses outright (#308). The uncommitted-only
// reset is not a safe stand-in for it: it looks like a discard, leaves the
// parked WIP commit untouched, and the modal would come back still listing the
// work it just promised to throw away.
//
// `keepChange` is "Discard your changes" (#669): only the contributor's own
// work goes. A pull request is its branch's base, so the rewind already keeps
// it. An applied patch is put back from its stored text onto the base it was
// applied over (a move onto trunk drops the text). That usually applies, but
// not always: a patch applied over edits the contributor already had may have
// needed them, and then it goes, and the reply says so. Put back, its files
// are fingerprinted again, since the ones taken at apply included any such
// edits. Without the text the patch goes too, as the question warned. Without
// `keepChange` it is "Discard this ticket to its base", which removes the
// patch as well: that is what it is for.
ipcMain.handle('git:discard-to-base', async (_e, sitePath, options = {}) => {
    try {
        const blocked = await legacySiteBlock(sitePath) || await mergeInProgressBlock(sitePath);
        if (blocked) return blocked;
        const applied = (await readWorkMeta(sitePath)).appliedPatch || null;
        const baseOid = await patchBaseOid(sitePath);
        if (baseOid) {
            await discardToBase(sitePath, baseOid, { onChild: trackGitChild(sitePath) });
        } else {
            await discardChanges(sitePath, { onChild: trackGitChild(sitePath) });
        }
        let kept = false;
        let patchLost = false;
        if (options && options.keepChange && applied && applied.text) {
            const { layout } = projectTypeForSite(await readSiteMeta(sitePath)).patch;
            const reapplied = await applyPatchToDir({ dir: sitePath, patchText: applied.text, reverse: false, onLog: () => {}, layout });
            kept = reapplied.ok;
            if (!kept) {
                patchLost = true;
                logError('git:discard-to-base', `could not put ${applied.label} back: ${reapplied.error || 'unknown error'}`);
            }
        }
        if (kept) {
            // Read before the store is, and written only over the same record,
            // so nothing yields between the read and the write (#172).
            const { ref } = await activeBranch(sitePath);
            const fingerprints = await fingerprintsNow(sitePath, applied.files || []);
            await changeWorkMetaOn(sitePath, ref, (work) => (
                work.appliedPatch && work.appliedPatch.text === applied.text && work.appliedPatch.appliedAt === applied.appliedAt
                    ? { appliedPatch: { ...work.appliedPatch, fingerprints } }
                    : null
            ));
        } else {
            await writeWorkMeta(sitePath, { appliedPatch: null });
        }
        let patch = {};
        if (kept) patch = { keptPatch: applied.label };
        else if (applied) patch = patchLost ? { removedPatch: applied.label, patchLost } : { removedPatch: applied.label };
        let files = null;
        try { files = await collectUnsubmittedFiles(sitePath); } catch {}
        return files
            ? { ok: true, dirty: files.length > 0, changedCount: files.length, ...patch }
            : { ok: true, ...patch };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// Both ends of every rename in the applied patch (#669). A renamed file is
// one change spread over two paths, and neither end can be put back alone:
// the rename's section needs the old path present and the new one absent,
// and putting back the old one alone half-undoes the rename and leaves a
// patch that cannot be reverted either way. They go back with the whole
// patch, through "Discard your changes". None when no text was kept, since
// nothing is put back from it then.
function renamedByPatch(appliedPatch, layout) {
    if (!appliedPatch || !appliedPatch.text) return [];
    const parsed = parsePatchFiles(appliedPatch.text, { layout });
    if (!parsed.ok) return [];
    return parsed.files.filter((file) => file.kind === 'rename').flatMap((file) => [file.oldPath, file.newPath]);
}

// One file of "Discard your changes" (#669), from the list's revert button:
// the file ends as that discard would leave it. A file of the contributor's
// goes back to the base, or goes if they created it; an applied patch's file
// goes back to the base and has its own part of the patch put back; a pull
// request's file is the base already.
//
// Only a file the contributor changed. A patch's file is the contributor's
// when they edited it since (the answer the list marks it by); any other file
// when the walk names it. A path that is neither is refused, which is also
// what keeps it inside the site: both lists hold only paths Git reported.
// An untouched patch file is refused, since reverting it would take the patch
// out of it, and so is either end of a rename (see `renamedByPatch`).
//
// The file is snapshotted first, so a part of the patch that will not go back
// on leaves it as it was.
ipcMain.handle('git:revert-file', async (_e, sitePath, relPath) => {
    try {
        const blocked = await legacySiteBlock(sitePath) || await mergeInProgressBlock(sitePath);
        if (blocked) return blocked;
        const entries = await collectUnsubmittedEntries(sitePath);
        const entry = entries.find((candidate) => candidate.path === relPath);
        const applied = (await readWorkMeta(sitePath)).appliedPatch || null;
        const { layout } = projectTypeForSite(await readSiteMeta(sitePath)).patch;
        const fromPatch = Boolean(applied && Array.isArray(applied.files) && applied.files.includes(relPath));
        if (renamedByPatch(applied, layout).includes(relPath)) {
            // translators: %s: the path of a file in the site.
            return { ok: false, code: 'renamed', error: sprintf(__('The patch renames %s, so it can only go back with the whole patch. Use Discard your changes instead.'), relPath) };
        }
        if (fromPatch) {
            const edited = await editedSinceAppliedChange(sitePath, entries.map((candidate) => candidate.path));
            if (!edited.includes(relPath)) {
                // translators: %s: the path of a file in the site.
                return { ok: false, code: 'not-yours', error: sprintf(__('%s is as the patch left it, so there is nothing of yours to revert.'), relPath) };
            }
            if (!applied.text) {
                // translators: %s: the path of a file in the site.
                return { ok: false, code: 'no-patch-text', error: sprintf(__('The app did not keep a copy of the patch, so it cannot put %s back as the patch left it.'), relPath) };
            }
        } else if (!entry) {
            // translators: %s: the path of a file in the site.
            return { ok: false, code: 'unchanged', error: sprintf(__('%s has no changes to revert.'), String(relPath)) };
        }
        const baseOid = await patchBaseOid(sitePath) || await resolveRef(sitePath, 'HEAD');
        // A patch's file may not be in the walk at all (deleted since, or
        // edited back to the base), so whether the base has it is asked.
        const added = entry ? entry.added : (await treeEntryMode(sitePath, baseOid, relPath)) === null;
        const snapshot = snapshotFiles(sitePath, [relPath]);
        try {
            await discardFile(sitePath, baseOid, relPath, { added });
            if (fromPatch) {
                const reapplied = await applyPatchToDir({ dir: sitePath, patchText: applied.text, layout, paths: [relPath] });
                if (!reapplied.ok) throw new Error(reapplied.error || 'the patch did not apply');
            }
        } catch (e) {
            const why = String(e && e.message || e);
            const undone = rollback(sitePath, snapshot);
            if (undone.length) {
                logError('git:revert-file', `${relPath}: ${why}; could not put back: ${undone.join('; ')}`);
                // translators: 1: the path of a file in the site. 2: why it could not be reverted. 3: why it could not be put back as it was.
                return { ok: false, code: 'failed', error: sprintf(__('Could not revert %1$s (%2$s), and could not put it back as it was, so your changes to it may be lost: %3$s'), relPath, why, undone.join('; ')) };
            }
            logError('git:revert-file', `${relPath}: ${why}`);
            // translators: 1: the path of a file in the site. 2: why it could not be reverted.
            return { ok: false, code: 'failed', error: sprintf(__('Could not revert %1$s, so it was left as it was: %2$s'), relPath, why) };
        }
        if (fromPatch) {
            // Its part of the patch is back, so it is the patch's again. Read
            // before the store is, and written only over the same record (#172).
            // The file is reverted whatever happens here: a record that could
            // not be written only means the list may still mark it. A record
            // from before fingerprints gets one for each of its files: this
            // file's as it is now, and for the rest one nothing matches, so
            // they stay marked as edited until they are reverted too.
            try {
                const { ref } = await activeBranch(sitePath);
                const [now] = Object.values(await fingerprintsNow(sitePath, [relPath]));
                await changeWorkMetaOn(sitePath, ref, (work) => (
                    work.appliedPatch && work.appliedPatch.text === applied.text && work.appliedPatch.appliedAt === applied.appliedAt
                        ? { appliedPatch: { ...work.appliedPatch, fingerprints: { ...(work.appliedPatch.fingerprints || Object.fromEntries((work.appliedPatch.files || []).map((file) => [file, '']))), [relPath]: now } } }
                        : null
                ));
            } catch (e) {
                logError('git:revert-file', `${relPath} reverted, but its fingerprint was not recorded: ${String(e && e.message || e)}`);
            }
        }
        let files = null;
        try { files = await collectUnsubmittedFiles(sitePath); } catch {}
        return files
            ? { ok: true, dirty: files.length > 0, changedCount: files.length }
            : { ok: true };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

ipcMain.handle('git:discard-changes', async (_e, sitePath) => {
    try {
        const blocked = await legacySiteBlock(sitePath) || await mergeInProgressBlock(sitePath);
        if (blocked) return blocked;
        await discardChanges(sitePath, { onChild: trackGitChild(sitePath) });
        // Clearing the applied-patch record belongs with the reset that removed
        // the patch from the tree — not with the trunk update that may follow and
        // fail on the network, which would leave a revert banner for a patch that
        // is already gone.
        await writeWorkMeta(sitePath, { appliedPatch: null });
        // What survived rides on the reply: a discard rewinds to the last park,
        // and on a ticket branch the WIP commit is not its to take — destroying
        // a ticket is what deleting its branch is for. Answering nothing here
        // would let the card mark the tree clean over work that is still there,
        // the same silence #239 starts from. Counted after the reset; a count
        // that fails does not turn a discard that succeeded into an error, the
        // reply just says less and the next probe fills it in.
        let files = null;
        try { files = await collectUnsubmittedFiles(sitePath); } catch {}
        return files
            ? { ok: true, dirty: files.length > 0, changedCount: files.length }
            : { ok: true };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

ipcMain.handle('git:update-trunk', async (event, sitePath) => {
    const updateId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const sender = event.sender;
    const sendLog = (data) => {
        try { sender.send('git:update-trunk:log', { updateId, data }); } catch {}
    };
    const sendDone = (payload) => {
        try { sender.send('git:update-trunk:done', { updateId, ...payload }); } catch {}
    };

    (async () => {
        // Declared out here so the failure path can say which branch the work
        // was parked on — that message is the difference between "my work is
        // gone" and "my work is over there".
        let branchBefore = TRUNK;
        let ticketBefore = null;
        try {
            // The update rewrites `trunk` and checks it out, so it has to run
            // from trunk (#108). Park the ticket first, and return to it after.
            // The merge gate walks the worktree, the other two read a config value
            // and the store; cheap first, and the walk still precedes the park.
            const blocked = await legacySiteBlock(sitePath) || await midSwitchBlock(sitePath) || await noOriginBlock(sitePath) || await mergeInProgressBlock(sitePath);
            if (blocked) { sendLog(`\n${blocked.error}\n`); sendDone(blocked); return; }

            const active = await activeBranch(sitePath, { migrate: true });
            const branchMetaBefore = active.meta;
            branchBefore = active.ref;
            ticketBefore = branchBefore === TRUNK ? null : ticketIdFromRef(branchBefore);
            if (branchBefore !== TRUNK) {
                // translators: %s: the branch the contributor's work is on, such as ticket/59234.
                sendLog(`${sprintf(__('Parking your work on %s before updating…'), branchBefore)}\n`);
                // The same progress the ticket panel shows (#173), but into the
                // terminal this flow already streams to rather than onto the
                // switch channel: one operation with two progress surfaces is
                // how the two end up disagreeing. `Infinity` keeps it to one
                // line per stage, since this log is append-only.
                const parkLog = updateSwitchLogger(sendLog);
                try {
                    await withSwitchMarker(sitePath, () => switchToBranch(sitePath, TRUNK, {
                        onChild: trackGitChild(sitePath),
                        baseOid: branchMetaBefore && branchMetaBefore.baseOid,
                        onProgress: parkLog.emit
                    }));
                } finally {
                    // The last line of the stage a park died in is the one line
                    // a contributor reading this log actually wants.
                    parkLog.flush();
                }
                await mergeSiteMeta(sitePath, { currentBranch: TRUNK });
            }

            const result = await updateToLatestTrunk({ dir: sitePath, onLog: sendLog, onChild: trackGitChild(sitePath) });
            // HEAD has moved but install/build have not run yet: persist the
            // incomplete flag now so the state survives a crash or quit
            // mid-chain; the renderer clears it after a successful build. At
            // site level whichever branch the update returns to, because the
            // build it describes is the site's (#475). An up-to-date run moved
            // nothing and writes nothing, so a flag a failed run left stays.
            await mergeSiteMeta(sitePath, {
                trunkOid: result.upToDate ? result.oldOid : result.newOid,
                trunkDate: result.trunkDate,
                ...(result.upToDate ? {} : { updateIncomplete: true })
            });

            // An update resets the worktree, so any applied patch is gone with
            // it either way — clear the record so the "applied" banner does not
            // outlive the patch. (This is also where a discard's cleanup lands:
            // the dirty-tree modal always discards and then updates.)
            //
            // Only trunk's, though: the tree the update reset is trunk's. A
            // ticket's patch went into its WIP commit when the park committed
            // the worktree and comes back with the return checkout below, so
            // the branch's record must survive — `branches:rebase` keeps it
            // for the same reason, and #328 reads it to refuse publishing
            // another author's hunks as your own. A returning branch with no
            // entry of its own keeps its record at site level, so for that one
            // the site record is the branch's and is left alone.
            if (branchBefore === TRUNK || await workMetaScope(sitePath, branchBefore)) {
                await mergeSiteMeta(sitePath, { appliedPatch: null });
            }

            // Put the contributor back where they were. Without this the site
            // sits on trunk while the panel still names the ticket, every patch
            // comes out empty, and the only route back to a morning's work is to
            // unlink the ticket and link it again.
            //
            // The branch keeps its original branch point, so its patch stays
            // correct against the trunk it was written on. Bringing it forward
            // onto the new trunk is `branches:rebase`, offered by the ticket
            // card's notice — the app never silently rebases anyone.
            if (branchBefore !== TRUNK) {
                // translators: %s: the branch the contributor's work is on, such as ticket/59234.
                sendLog(`\n${sprintf(__('Returning to your work on %s…'), branchBefore)}\n`);
                const returnLog = updateSwitchLogger(sendLog);
                try {
                    await withSwitchMarker(sitePath, () => switchToBranch(sitePath, branchBefore, { onProgress: returnLog.emit, onChild: trackGitChild(sitePath) }));
                } finally {
                    returnLog.flush();
                }
                await mergeSiteMeta(sitePath, { currentBranch: branchBefore, ...(ticketBefore !== null ? { tracTicket: ticketBefore } : {}) });
            }
            sendDone({ ok: true, ...result, branch: branchBefore });
        } catch (e) {
            logError('git:update-trunk', String(e && e.stack ? e.stack : e));
            const stage = (e && e.stage) || 'fetch';
            // A failure during checkout leaves the ref moved over a partial
            // worktree — that is the "code is new, assets are old" state, so
            // persist it; a fetch failure moved nothing and stays plain.
            //
            // The applied-patch record needs the narrower question, which is why
            // it reads worktreeReset rather than the stage: once the forced
            // checkout has started it has taken the patch off disk, so keeping
            // the record would offer a revert the app cannot honour (#184). The
            // stage covers index and ref work that can fail with every file
            // untouched, and dropping the only copy of the patch text there
            // would strand a patch that is still applied.
            if (stage === 'checkout') {
                // The flag at site level, like the success path's (#475). The
                // record in the scope HEAD names, which here is the right
                // question, because both failures that reach this line end
                // where HEAD already is. The update's own checkout failed on
                // trunk, and the recovery below leaves the contributor there,
                // unlinked. A park whose checkout died arrives here too —
                // `switchToBranch` tags that `stage: 'checkout'` as well — with
                // HEAD still on the ticket, because Git moves it only once every
                // file operation has succeeded; that record belongs to the
                // ticket, and HEAD says so.
                //
                // Both in one write (#474): split, a quit between them keeps a
                // record for a patch the reset already took off disk. The scope
                // is resolved first, since it needs Git; if that fails, the flag
                // is still written and the record is left alone.
                let clearPatch = Boolean(e && e.worktreeReset);
                let scope = null;
                if (clearPatch) {
                    try { scope = await workMetaScope(sitePath, (await activeBranch(sitePath)).ref); } catch { clearPatch = false; }
                }
                try {
                    await changeSiteMeta(sitePath, (m) => {
                        const next = { ...m, updateIncomplete: true };
                        if (!clearPatch) return next;
                        if (!scope) return { ...next, appliedPatch: null };
                        const branches = m.branches || {};
                        // Deleted since the scope was resolved: nothing to clear,
                        // and re-creating the entry would leave one with no
                        // branch point (as in changeWorkMetaOn).
                        if (!branches[scope]) return next;
                        return { ...next, branches: { ...branches, [scope]: { ...branches[scope], appliedPatch: null } } };
                    });
                } catch {}
            }
            // One sentence per stage, which is a code: the fetch, or the
            // checkout that follows it.
            const why = String(e && e.message ? e.message : e);
            let failed;
            if (stage === 'checkout') {
                // translators: %s: the error the checkout failed with.
                failed = sprintf(__('Update failed during checkout: %s'), why);
            } else {
                // translators: %s: the error the fetch failed with.
                failed = sprintf(__('Update failed during fetch: %s'), why);
            }
            sendLog(`\n${failed}\n`);
            // The ticket was parked and the site left on trunk before this went
            // wrong. Saying so is the whole difference between "my work is gone"
            // and "my work is over there": the registry must not keep naming a
            // ticket the worktree is no longer on, or every patch from here
            // comes out empty under a panel that still says #59234.
            try {
                const { ref: nowOn } = await activeBranch(sitePath);
                if (nowOn === TRUNK && branchBefore !== TRUNK) {
                    await mergeSiteMeta(sitePath, { currentBranch: TRUNK, tracTicket: null });
                    let safe;
                    if (ticketBefore !== null) {
                        // translators: 1: the ticket's number. 2: the branch the work is committed on, such as ticket/59234.
                        safe = sprintf(__('Your work on #%1$s is safe — it is committed on %2$s. Link that ticket again to return to it.'), ticketBefore, branchBefore);
                    } else {
                        // translators: %s: the branch the work is committed on, such as pr/7701.
                        safe = sprintf(__('Your work is safe — it is committed on %s. Apply that pull request again to return to it.'), branchBefore);
                    }
                    sendLog(`${safe}\n`);
                }
            } catch {}
            sendDone({ ok: false, upToDate: false, error: String(e), stage, parkedOn: branchBefore === TRUNK ? null : branchBefore });
        }
    })();

    return { updateId };
});

// PRs retain their author's history. Only these handlers add the store record;
// the Git module owns the fetch and switch, including partial-checkout errors.
function pullRequestNumber(value) {
    if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
        throw Object.assign(new Error('Enter a positive whole pull request number.'), { code: 'bad-pr-number' });
    }
    return Number(value);
}

async function fetchPrHead(sitePath, number, onStderr = null) {
    try {
        return await fetchPullRequestHead(sitePath, number, { onStderr, onChild: trackGitChild(sitePath) });
    } catch (e) {
        throw Object.assign(new Error(`Could not fetch pull request #${number}: ${e.message}. Check the connection and try again; your checkout was not changed.`), { code: 'fetch-failed' });
    }
}

async function prNeedsInstall(sitePath, target) {
    const [before, after] = await Promise.all([
        blobOid(sitePath, 'HEAD', 'package-lock.json'),
        blobOid(sitePath, target, 'package-lock.json')
    ]);
    return lockfileChangedFromBlobOids(before, after);
}

// `files` are the paths the pull request changed at this head (#669), the
// list its preview showed, for "Changed files" while it is checked out.
// Measured before the store is read, so nothing yields between that read and
// the write (#172). A head that cannot be described records no list rather
// than keeping the one an earlier head left.
async function recordPrHead(sitePath, ref, number, headOid, returnTo) {
    let files = null;
    try {
        files = (await describePullRequestHead(sitePath, headOid)).files.map((file) => file.path);
    } catch (e) {
        logError('git:checkout-pr', `could not list the files of ${ref}: ${String(e && e.message || e)}`);
    }
    await changeSiteMeta(sitePath, (m) => {
        const branches = { ...(m.branches || {}) };
        const previous = branches[ref] || {};
        branches[ref] = {
            ...previous, pullRequest: number, headOid, baseOid: headOid, files,
            returnTo: previous.returnTo || returnTo, lastUsedAt: new Date().toISOString()
        };
        return { ...m, branches };
    });
}

ipcMain.handle('git:preview-pr', async (_event, sitePath, value) => withRegisteredSite(sitePath, async () => {
    const blocked = await legacySiteBlock(sitePath) || await midSwitchBlock(sitePath) || await noOriginBlock(sitePath);
    if (blocked) return blocked;
    const number = pullRequestNumber(value);
    // Origin's trunk first, so the files listed are the pull request's own
    // however far behind the site's trunk is (#701). Without it, the site's.
    let trunkRef = TRUNK;
    let measuredFromSite = false;
    try {
        ({ oid: trunkRef } = await fetchOriginTrunk(sitePath, { onChild: trackGitChild(sitePath) }));
    } catch (e) {
        measuredFromSite = true;
        logError('git:preview-pr', `could not fetch trunk, so #${number}'s files are measured from the site's: ${String(e && e.message || e)}`);
    }
    const { oid: headOid } = await fetchPrHead(sitePath, number);
    const active = await activeBranch(sitePath);
    const recorded = (active.site.branches || {})[prBranchRef(number)] || {};
    const description = await describePullRequestHead(sitePath, headOid, { trunkRef });
    const state = await pullRequestBranchState(sitePath, number, { headOid, recordedHeadOid: recorded.headOid });
    // What the checkout takes out of the files (#672): a work item's edits,
    // measured from its branch point as its card counts them, are parked on
    // its branch by the switch and are back only once that branch is. The
    // count only feeds a sentence, so a branch it cannot be taken on (no
    // recorded branch point) previews without it rather than not at all.
    let setAside = null;
    if (ticketIdFromRef(active.ref) !== null) {
        try { setAside = { ref: active.ref, files: (await collectUnsubmittedFiles(sitePath)).length }; } catch {}
    }
    return { ok: true, number, headOid, ...description, ...state, measuredFromSite, returnTo: recorded.returnTo || active.ref, setAside };
}));

// The same invoke/log/done contract as update-trunk. All refusals, including an
// unregistered site, finish the stream; a contributor must never wait forever.
function streamPrOperation(event, sitePath, channel, idKey, run) {
    const id = crypto.randomUUID();
    const sendLog = (data) => {
        try { event.sender.send(`${channel}:log`, { [idKey]: id, data }); } catch {}
    };
    const progress = updateSwitchLogger(sendLog);
    (async () => {
        let result;
        try {
            result = await withRegisteredSite(sitePath, () => run({ sendLog, onProgress: progress.emit, onChild: trackGitChild(sitePath) }));
        } catch (e) {
            logError(channel, String(e && e.stack || e));
            result = { ok: false, code: e.code, error: String(e.message || e) };
        } finally {
            progress.flush();
        }
        if (!result.ok) {
            result.error = prCheckoutRefusal(result);
            sendLog(`\n${result.error}\n`);
        }
        try { event.sender.send(`${channel}:done`, { [idKey]: id, ...result }); } catch {}
    })();
    return { [idKey]: id };
}

ipcMain.handle('git:checkout-pr', (event, sitePath, value) => streamPrOperation(event, sitePath, 'git:checkout-pr', 'checkoutId', async ({ sendLog, onProgress, onChild }) => {
    const number = pullRequestNumber(value);
    const ref = prBranchRef(number);
    const blocked = await legacySiteBlock(sitePath) || await midSwitchBlock(sitePath, { retryTo: ref }) || await noOriginBlock(sitePath) || await mergeInProgressBlock(sitePath);
    if (blocked) return { ...blocked, number };
    const active = await activeBranch(sitePath, { migrate: true });
    const recorded = (active.site.branches || {})[ref] || {};
    // A retry finishes the exact ref that was interrupted; fetching and moving
    // it first would replace the destination the marker promised to restore.
    const resume = active.site.switchInProgress;
    const returnTo = recorded.returnTo || (prNumberFromRef(active.ref) !== null ? active.meta?.returnTo || TRUNK : active.ref);
    let headOid = recorded.headOid;
    try {
        if (!resume) ({ oid: headOid } = await fetchPrHead(sitePath, number, sendLog));
        if (!headOid) return { ok: false, number, code: 'no-pr-head' };
        const branchState = !resume && recorded.headOid
            ? await pullRequestBranchState(sitePath, number, { headOid, recordedHeadOid: recorded.headOid })
            : null;
        // When GitHub moved but this site has work on the earlier head, the
        // safe meaning of "return" is the local copy. Replacing it is refused
        // by the lower layer; switching to its existing tip makes the UI's
        // keep-or-discard choices reachable without terminal Git (#458).
        const localCopy = Boolean(branchState?.moved && branchState.hasEdits);
        // An unchanged PR may carry a parked WIP with its own lockfile. The
        // switch restores that tip, not just the author's fetched head.
        let destination = headOid;
        if (resume) destination = ref;
        else if (localCopy) destination = branchState.tip;
        else if (recorded.headOid === headOid) destination = await resolveRef(sitePath, ref) || headOid;
        const needsInstall = await prNeedsInstall(sitePath, destination);
        sendLog(`${localCopy ? __('Returning to your saved copy of the pull request…') : __('Downloading the pull request\'s files and switching to its branch…')}\n`);
        let switchOperation = () => checkoutPullRequest(sitePath, number, { headOid, recordedHeadOid: recorded.headOid, fromBaseOid: active.meta?.baseOid, onProgress, onChild });
        if (resume) switchOperation = () => resumeSwitch(sitePath, ref, { onProgress, onChild });
        else if (localCopy) switchOperation = () => switchToBranch(sitePath, ref, { baseOid: active.meta?.baseOid, onProgress, onChild });
        const result = await withSwitchMarker(sitePath, switchOperation);
        await recordPrHead(sitePath, ref, number, localCopy ? recorded.headOid : headOid, returnTo);
        await mergeSiteMeta(sitePath, { currentBranch: ref });
        return { ok: true, number, from: resume?.from || active.ref, returnTo, parked: Boolean(result.parked), moved: Boolean(result.moved), localCopy, needsInstall };
    } catch (e) {
        // The ref can exist even when its checkout did not finish. Recording
        // it now is what makes the next attempt ours rather than a foreign PR.
        if (e.created || e.moved) await recordPrHead(sitePath, ref, number, e.headOid, returnTo);
        logError('git:checkout-pr', String(e.stack || e));
        if (e.cleanupError) {
            // translators: %s: the error Git gave.
            sendLog(`${sprintf(__('Could not remove the unused branch: %s'), e.cleanupError.message)}\n`);
        }
        return { ok: false, number, code: e.code, error: e.message, ...(e.code === 'dirty-trunk' ? { files: await countChangesAgainst(sitePath) } : {}) };
    }
}));

ipcMain.handle('git:leave-pr', (event, sitePath) => streamPrOperation(event, sitePath, 'git:leave-pr', 'leaveId', async ({ sendLog, onProgress, onChild }) => {
    const legacy = await legacySiteBlock(sitePath);
    if (legacy) return legacy;
    const active = await activeBranch(sitePath);
    const resume = active.site.switchInProgress;
    const from = resume?.from || active.ref;
    const number = prNumberFromRef(from);
    if (number === null) return { ok: false, code: 'not-on-pr' };
    const recorded = (active.site.branches || {})[from] || {};
    const branches = await listBranches(sitePath);
    const returnTo = branches.includes(recorded.returnTo) ? recorded.returnTo : TRUNK;
    const blocked = await midSwitchBlock(sitePath, { retryTo: returnTo }) || await mergeInProgressBlock(sitePath);
    if (blocked) return blocked;
    if (!recorded.headOid) return { ok: false, code: 'no-pr-head' };
    const needsInstall = await prNeedsInstall(sitePath, returnTo);
    sendLog(`${__('Restoring the files of your previous branch…')}\n`);
    const result = await withSwitchMarker(sitePath, () => resume
        ? resumeSwitch(sitePath, returnTo, { onProgress, onChild })
        : leavePullRequest(sitePath, { returnTo, headOid: recorded.headOid, onProgress, onChild }));
    const to = result.to || returnTo;
    await changeSiteMeta(sitePath, (m) => {
        const updatedBranches = { ...(m.branches || {}) };
        for (const [ref, work] of Object.entries(updatedBranches)) {
            if (work.activePr === from) updatedBranches[ref] = { ...work, activePr: null };
        }
        return { ...m, branches: updatedBranches };
    });
    await mergeSiteMeta(sitePath, { currentBranch: to, tracTicket: ticketIdFromRef(to) });
    if (to !== TRUNK) await mergeBranchMeta(sitePath, to, { lastUsedAt: new Date().toISOString() });
    return { ok: true, number, from, returnTo: to, parked: Boolean(result.parked), needsInstall };
}));

// --- Discovering the patches on a ticket (#109/#11) --- linked PRs come from
// GitHub; the network code is in src/github-prs.js, these handlers add the
// cache and IPC. A last-known-good copy per ticket, in electron-store, is what
// lets a rate-limited or offline lookup still show the work that exists.
//
// The cache is keyed per work item, and a work item is a number *in a
// repository* (#251): Trac ticket 62281 and Gutenberg issue 62281 are
// different things with different pull requests. Core keeps the bare key it
// always had, so nothing already cached is thrown away; any other target's
// key carries its repository.
const patchCacheKey = (ticketId, project) => (project.workItem.provider === 'trac'
    ? `ticketPatches:${ticketId}`
    : `ticketPatches:${project.upstream.owner}/${project.upstream.repo}:${ticketId}`);

ipcMain.handle('git:list-ticket-patches', async (_e, sitePath) => {
    try {
        const s = await getStore();
        const meta = (s.get('siteMeta') || {})[sitePath] || {};
        const ticketId = meta.tracTicket;
        if (!ticketId) return { ok: true, ticket: null, prs: { status: 'no-ticket', items: [] } };
        const project = projectTypeForSite(meta);
        const repo = `${project.upstream.owner}/${project.upstream.repo}`;

        // The cached list is passed back in, not just fallen back to: its commit
        // dates are still valid for any pull request GitHub reports with the
        // same `updatedAt`, so a Refresh does not re-spend the ranking, and a
        // Refresh on a spent quota cannot replace a ranking the contributor
        // could already read with an unranked one (#281).
        const cachedBefore = s.get(patchCacheKey(ticketId, project)) || null;
        const result = await fetchLinkedPrs(ticketId, { known: cachedBefore ? cachedBefore.items : null, repo, provider: project.workItem.provider });
        if (result.status === 'ok') {
            // `rankComplete` is cached with the items and handed back with them:
            // a list whose commit-date ranking was cut short must not come back
            // from the cache looking complete, or the "Latest" pill returns
            // without the evidence for it (#281).
            s.set(patchCacheKey(ticketId, project), { checkedAt: new Date().toISOString(), items: result.items, rankComplete: result.rankComplete });
            return { ok: true, ticket: ticketId, prs: { status: 'ok', items: result.items, rankComplete: result.rankComplete } };
        }

        // Could not read GitHub. Fall back to whatever was last seen for this
        // ticket, labelled with when — a stale-but-shown list beats a short one
        // presented as complete.
        const cached = cachedBefore;
        return {
            ok: true,
            ticket: ticketId,
            prs: {
                status: result.status,
                items: cached ? cached.items : [],
                rankComplete: cached ? cached.rankComplete === true : false,
                cachedAt: cached ? cached.checkedAt : null,
                error: result.error
            }
        };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// Trac attachments (#109/#11). Read on demand: opening a real Trac window can
// show the proof-of-work challenge, so it happens when the contributor asks,
// not on every ticket. See src/trac-view.js for the window and scrape.
//
// The last read that answered is kept per ticket (#695), facts and
// attachments together, so a relaunch shows what was read without opening
// Trac again. Trac tickets only, so the bare number is the key.
const tracReadKey = (ticketId) => `tracRead:${ticketId}`;
const TRAC_READ_STATUSES = new Set(['ok', 'no-attachments']);

ipcMain.handle('trac:list-attachments', async (_e, sitePath) => {
    try {
        const s = await getStore();
        const meta = (s.get('siteMeta') || {})[sitePath] || {};
        // Trac's alone (#251): a Gutenberg site stores its issue in the same
        // field, and the issue's number is also some Core ticket's number.
        // Opening that ticket here would show its facts and attachments under
        // the issue, so the window never opens for a site whose work item is
        // not a Trac ticket.
        if (projectTypeForSite(meta).workItem.provider !== 'trac') return { ok: true, status: 'not-trac', items: [] };
        const ticketId = meta.tracTicket;
        if (!ticketId) return { ok: true, status: 'no-ticket', items: [] };
        const result = await openAndScrape(ticketId, { backgroundColor: currentTheme().background, hidden: hideWindowsForTests });
        if (TRAC_READ_STATUSES.has(result.status)) {
            const saved = { checkedAt: new Date().toISOString(), status: result.status, items: result.items, ticket: result.ticket || null };
            s.set(tracReadKey(ticketId), saved);
            return { ok: true, ...saved };
        }
        // A read that did not answer keeps the last one that did, shown with
        // its failure and the time it was read, like the pull requests.
        const saved = s.get(tracReadKey(ticketId));
        if (!saved) return { ok: true, ...result };
        return { ok: true, ...result, items: saved.items, ticket: saved.ticket, checkedAt: saved.checkedAt };
    } catch (e) {
        logError('trac:list-attachments', String(e && e.stack ? e.stack : e));
        return { ok: false, status: 'error', items: [], error: String(e) };
    }
});

// The last read of the linked ticket, from the store alone: never opens Trac,
// so the site can show it as it loads, under the on-demand rule above.
ipcMain.handle('trac:cached-attachments', async (_e, sitePath) => {
    try {
        const s = await getStore();
        const meta = (s.get('siteMeta') || {})[sitePath] || {};
        if (projectTypeForSite(meta).workItem.provider !== 'trac' || !meta.tracTicket) return null;
        const saved = s.get(tracReadKey(meta.tracTicket));
        return saved ? { ok: true, ...saved } : null;
    } catch (e) {
        // Nothing to show is what the card shows anyway, with its button to
        // read the ticket; the log is where the reason goes.
        logError('trac:cached-attachments', String(e && e.stack ? e.stack : e));
        return null;
    }
});

ipcMain.handle('trac:fetch-attachment', async (_e, url) => {
    try {
        return await fetchAttachment(url);
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// --- Applying someone else's patch (#11) --- the diff mechanics live in
// src/patch-apply.js; these handlers add IPC plumbing and electron-store writes.

// A patch big enough to bloat the settings file is not worth keeping around for
// an undo button. Above this the patch still applies, only "Revert" is not
// offered — said out loud rather than silently dropped.
const REVERTABLE_PATCH_LIMIT = 512 * 1024;

// Reading a patch without touching the checkout, so the contributor sees which
// files it would change — and which of their own edits it collides with —
// before deciding.
//
// Measured from the ticket's base, not from HEAD (#301). Under the
// ticket-as-branch model a ticket's work lives in its parked WIP commit, so a
// ticket that has been left and resumed has a worktree matching HEAD exactly:
// HEAD-relative, the warning goes silent on precisely the tree it exists to
// protect, and speaks up about files edited back to what the base holds. This
// is the same measurement the patch itself is taken with, so what the warning
// calls "your own edits" is what the patch modal would show.
ipcMain.handle('git:preview-patch', async (_e, sitePath, patchText) => {
    try {
        // Paths are read the way this site's repository lays them out (#251):
        // steered under src/ on Core, left where the diff names them on
        // Gutenberg. The preview and the apply below read the same layout, so
        // what is shown is what is written.
        const { layout } = projectTypeForSite(await readSiteMeta(sitePath)).patch;
        const parsed = parsePatchFiles(patchText, { layout });
        if (!parsed.ok) return { ok: false, error: parsed.error };
        let dirtyPaths;
        try {
            dirtyPaths = await collectUnsubmittedFiles(sitePath);
        } catch (e) {
            // Failing open here would promise "no collisions" precisely when the
            // app could not look — surface the failure instead. An unreadable
            // base arrives here as a throw for exactly that reason (#308).
            logError('git:preview-patch', String(e && e.stack ? e.stack : e));
            return { ok: false, error: __('Could not check your work for conflicts, so the preview was not shown.') };
        }
        const plan = planApply({ files: parsed.files, dirtyPaths });
        return { ok: true, ...plan, files: parsed.files.map((f) => ({ kind: f.kind, path: f.path })) };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

ipcMain.handle('dialog:choose-patch-file', async () => {
    const result = await dialog.showOpenDialog({
        title: __('Choose a patch file'),
        properties: ['openFile'],
        filters: [
            { name: __('Patch Files'), extensions: ['patch', 'diff'] },
            { name: __('All Files'), extensions: ['*'] }
        ]
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    try {
        const text = await fs.promises.readFile(filePath, 'utf8');
        return { filePath, name: path.basename(filePath), text };
    } catch (e) {
        return { filePath, error: String(e) };
    }
});

ipcMain.handle('git:apply-patch', async (event, sitePath, options = {}) => {
    const applyId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const sender = event.sender;
    const sendLog = (data) => {
        try { sender.send('git:apply-patch:log', { applyId, data }); } catch {}
    };
    const sendDone = (payload) => {
        try { sender.send('git:apply-patch:done', { applyId, ...payload }); } catch {}
    };

    (async () => {
        try {
            const reverse = Boolean(options.reverse);
            // Reverting reads the patch the app stored when it applied it, so
            // the renderer never has to hold a copy of the text.
            let patchText = String(options.patchText || '');
            let label = String(options.label || 'patch');
            const s = await getStore();
            // sitePath crosses IPC untrusted and becomes the root for patch
            // writes, so it has to be a site the app actually manages — the same
            // gate sites:set-ticket applies before it touches metadata.
            if (!(s.get('sites') || []).includes(sitePath)) {
                sendDone({ ok: false, error: 'Site is not registered' });
                return;
            }
            const blocked = await legacySiteBlock(sitePath) || await mergeInProgressBlock(sitePath);
            if (blocked) { sendLog(`\n${blocked.error}\n`); sendDone(blocked); return; }
            const stored = (await readWorkMeta(sitePath)).appliedPatch;
            const { layout } = projectTypeForSite(await readSiteMeta(sitePath)).patch;
            if (reverse) {
                if (!stored || !stored.text) {
                    sendDone({ ok: false, error: __('There is no stored patch to revert.') });
                    return;
                }
                patchText = stored.text;
                label = stored.label || label;
            } else if (stored) {
                // Only one patch is tracked at a time, so a second apply would
                // make the first one silently unrevertable and invisible.
                sendDone({
                    ok: false,
                    // translators: %s: the name of the applied patch, such as a file name.
                    error: sprintf(__('%s is already applied. Revert it before applying another patch.'), stored.label)
                });
                return;
            }
            if (reverse) {
                // translators: %s: the name of the patch, such as a file name.
                sendLog(`\n${sprintf(__('Reverting %s…'), label)}\n`);
            } else {
                // translators: %s: the name of the patch, such as a file name.
                sendLog(`\n${sprintf(__('Applying %s…'), label)}\n`);
            }

            const result = await applyPatchToDir({ dir: sitePath, patchText, reverse, onLog: sendLog, layout });
            if (!result.ok) {
                // Nothing to revert means the record is describing a patch the
                // checkout no longer has. Keeping it would leave the site stuck:
                // the revert can never succeed, and the one-patch-at-a-time guard
                // above would refuse every other patch on its behalf.
                let recordCleared = false;
                if (reverse && result.notApplied) {
                    // Reported rather than assumed: if the store write fails the
                    // site is still stuck, and telling the contributor it is
                    // sorted would send them back to a button that still refuses.
                    try {
                        await writeWorkMeta(sitePath, { appliedPatch: null });
                        recordCleared = true;
                    } catch (e) {
                        logError('git:apply-patch', `clearing stale applied-patch record failed: ${String(e && e.stack ? e.stack : e)}`);
                    }
                }
                sendDone({ ok: false, ...result, recordCleared });
                return;
            }

            if (reverse) {
                await writeWorkMeta(sitePath, { appliedPatch: null });
            } else {
                const revertable = patchText.length <= REVERTABLE_PATCH_LIMIT;
                if (!revertable) {
                    sendLog(`${__('This patch is too large to keep for an undo, so Revert will not be offered.')}\n`);
                }
                // What the patch wrote, for telling a later edit to one of its
                // files from the patch itself (#669). Read before the record is
                // written, so nothing yields between the store's read and write.
                const fingerprints = await fingerprintsNow(sitePath, result.applied);
                try {
                    await writeWorkMeta(sitePath, {
                        appliedPatch: {
                            label,
                            appliedAt: new Date().toISOString(),
                            files: result.applied,
                            fingerprints,
                            text: revertable ? patchText : null
                        }
                    });
                } catch (persistErr) {
                    // Persistence is part of the transaction: the patch is on disk
                    // but its revert record could not be saved, so undo the apply
                    // rather than leave a patch the app cannot revert. If the undo
                    // also fails, say so plainly instead of reporting a clean fail.
                    logError('git:apply-patch', `persist failed, undoing apply: ${String(persistErr && persistErr.stack ? persistErr.stack : persistErr)}`);
                    const undo = await applyPatchToDir({ dir: sitePath, patchText, reverse: true, onLog: sendLog, layout });
                    const why = String(persistErr && persistErr.message ? persistErr.message : persistErr);
                    if (undo.ok) {
                        // translators: %s: why the record could not be saved, as the system said it.
                        sendDone({ ok: false, error: sprintf(__('The patch applied but its revert record could not be saved, so it was undone. %s'), why) });
                    } else {
                        // translators: %s: why the record could not be saved, as the system said it.
                        sendDone({ ok: false, appliedButUntracked: true, files: result.applied, error: sprintf(__('The patch applied but its revert record could not be saved and it could not be undone — the checkout has the patch and the app cannot revert it. %s'), why) });
                    }
                    return;
                }
            }
            sendDone({ ok: true, ...result, reverse });
        } catch (e) {
            logError('git:apply-patch', String(e && e.stack ? e.stack : e));
            // translators: %s: what went wrong, as the system said it.
            sendLog(`\n${sprintf(__('Applying the patch failed: %s'), String(e && e.message ? e.message : e))}\n`);
            sendDone({ ok: false, error: String(e) });
        }
    })();

    return { applyId };
});

ipcMain.handle('sites:mark-update-complete', async (_e, sitePath) => {
    // At site level, wherever the build finished: it rebuilt the one
    // node_modules and build/ every branch shares (#475).
    await mergeSiteMeta(sitePath, { updateIncomplete: false });
    return true;
});

app.whenReady().then(async () => {
	// The second copy this one refused (see the lock above) is on its way out;
	// it must not build a window or take the store with it on the way.
	if (!gotSingleInstanceLock) return;

	// Claims `wpct://` with the OS. Which form of the call, or none at all, is
	// `protocolRegistration` in deep-link.cjs, where the three branches are
	// testable — nothing in here runs in the unit suite.
	const registration = protocolRegistration({
		isPackaged: app.isPackaged,
		platform: process.platform,
		execPath: process.execPath,
		appPath: app.getAppPath()
	});
	if (registration) {
		app.setAsDefaultProtocolClient(registration.scheme, registration.execPath, registration.args);
	}

	// Before createWindow(): initLogging preloads the IPC bridge that carries
	// renderer output into the log file, which only applies to windows created
	// afterwards.
	initLogging();
	// Not awaited: the window does not wait for a tool that may never ask.
	startControlChannel();
	// Before the window: it is made in the theme, and kept in it when the
	// system's theme changes under 'system'.
	nativeTheme.on('updated', paintWindowForTheme);
	await applyStoredTheme();
	// Before the menu and the window: both build their labels from `__()`.
	applyLocale(await localeReply(), { setLocaleData, addFilter });
	Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate({
		onOpenLog: () => shell.openPath(getLogFilePath()),
		onShowLogsFolder: () => shell.showItemInFolder(getLogFilePath()),
		onOpenSettings: openSettingsFromMenu,
		appName: app.name
	})));

	// A `wpct://` link that arrived while the locale was being read has already
	// opened the window.
	if (BrowserWindow.getAllWindows().length === 0) createWindow();

	// Windows and Linux, cold start: the address that launched the app is in
	// this process's own argv. macOS does not use argv for this — it sends
	// `open-url`, which may already have fired and left a ticket queued.
	const launchUrl = pickDeepLinkArg(process.argv);
	if (launchUrl) receiveDeepLink(launchUrl);

	app.on('activate', function () {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

app.on('window-all-closed', function () {
	if (process.platform !== 'darwin') app.quit();
});

// Quitting must end everything the app started (#83). The children that matter
// are trees (runner → npm → shell → grunt → node), so each one goes through
// killChildTree rather than child.kill(), which signals only the first link.
// Known residual gap on Windows: taskkill /T walks parent links at kill time,
// so a grandchild whose intermediate parent is already gone can survive
// (observed with grunt _watch) — tracked in #83.
// With the quit setting on 'restart' (#559), what is running is written down
// before it is swept, for the next launch to start again. Written through
// the store's synchronous accessor: this handler is not awaited, and the
// store has been made by now, at startup, for the locale. A store not yet
// made is a launch that read nothing, with nothing running to remember.
function rememberRunningSites() {
	const s = peekStore();
	if (!s) return;
	const preferences = s.get('preferences') || {};
	if (readSettings(preferences).quitBehavior !== 'restart') return;
	const resume = sitesToResume({
		servers: Object.keys(playgroundServers).filter((sitePath) => playgroundServers[sitePath]?.child),
		scripts: Object.keys(runningScripts).map((runId) => scriptByRunId[runId]).filter(Boolean),
		watchFor: (sitePath) => {
			const meta = (s.get('siteMeta') || {})[sitePath];
			return meta ? projectTypeForSite(meta).build.watch : null;
		}
	});
	logEvent('quit', `remembering ${resume.servers.length} server(s) and ${resume.watches.length} watch(es) to start again`);
	s.set('preferences', { ...preferences, resume });
}

// The list the quit left, read once by the window as it opens and then
// forgotten, so a launch that ends badly does not start it all again twice.
ipcMain.handle('sites:resume', async () => {
	const s = await getStore();
	const preferences = s.get('preferences') || {};
	const resume = readResume(preferences);
	if ('resume' in preferences) {
		const { resume: _taken, ...rest } = preferences;
		s.set('preferences', rest);
	}
	return { ok: true, ...resume };
});

app.on('before-quit', () => {
	// Before the sweep, since it reads what is running; and unable to stop
	// the sweep, since a store that cannot be written is no reason to leave
	// every server and watch running.
	try {
		rememberRunningSites();
	} catch (e) {
		logError('quit', `could not remember what is running: ${String(e && e.message ? e.message : e)}`);
	}
	logEvent('quit', 'sweeping child processes');
	const children = [
		...Object.values(runningInstalls),
		...Object.values(runningScripts),
		...runningGit.values(),
		...Object.values(playgroundServers).map((s) => s.child),
		...(playgroundWebServer?.child ? [playgroundWebServer.child] : [])
	];
	for (const child of children) killChildTree(child);
	// Closing it removes the socket file. Not awaited, like the sweep above.
	if (controlServer) controlServer.close();
});

// What a tool asked the window to do, and is waiting to hear about; see
// control-window.cjs for why the window is asked at all.
const windowRequests = createWindowRequests({
	send: (request) => {
		if (!mainWindow || mainWindow.isDestroyed?.()) throw new Error('no window');
		mainWindow.webContents.send('control:request', request);
	},
	newId: () => crypto.randomUUID()
});

// The page is listening for requests. Its own mount calls this.
ipcMain.handle('control:ready', () => {
	windowRequests.markReady();
	return true;
});

// The page's answer to one request.
ipcMain.handle('control:reply', (_e, id, reply) => windowRequests.answer(id, reply));

// The switch in the settings a tool needs on, for more than a read of what
// the app has: refuses unless the person turned it on. `what` begins the
// sentence a tool is told.
async function requireToolAccess(what) {
	const s = await getStore();
	if (readSettings(s.get('preferences')).toolAccess) return;
	throw new ControlRefusal('tools-not-allowed', `${what} is turned off. In the WordPress Contributor Toolkit, open Settings, choose Tools, and turn on "Let tools on this computer change my sites".`);
}

// An action that changes a site: allowed only once the person has turned it
// on in the settings, about a site the app has, and carried out by the
// window. With no window, as on macOS after its close, one is opened: what a
// tool does to a site is done where the person can see it.
function windowAction(action, about = 'site') {
	return async (params) => {
		await requireToolAccess('Changing a site from a tool');
		// `about: 'app'` is for what is about no site yet: making one. The
		// folder a tool names for it is a full path or nothing, as the
		// settings' own is.
		if (about === 'app' && params.folder !== undefined && !(typeof params.folder === 'string' && path.isAbsolute(params.folder))) {
			throw new ControlRefusal('invalid-request', 'Name the folder for the new site by its full path.');
		}
		const sitePath = about === 'app' ? null : await controlSite(params.site);
		if (!mainWindow || mainWindow.isDestroyed?.()) createWindow();
		const { site: _site, ...rest } = params;
		const reply = await windowRequests.ask({ action, sitePath, params: rest });
		if (!reply.ok) {
			const refused = new ControlRefusal(reply.code, String(reply.error || ''));
			// What a refusal carries beside its sentence: the end of a failed
			// command's output, the site a failed setup did create.
			const { ok: _ok, code: _code, error: _error, ...detail } = reply;
			refused.detail = detail;
			throw refused;
		}
		return sitePath === null ? { ...reply.result } : { site: sitePath, ...reply.result };
	};
}

// The site a tool named, as a path out of the registry, or a refusal.
async function controlSite(ref) {
	const s = await getStore();
	const sites = s.get('sites') || [];
	const found = resolveSite(ref, { sites, siteMeta: s.get('siteMeta') || {} });
	if (found.ok) return found.sitePath;
	// The same folder under another name: a tool that passes the folder it
	// is in passes what the OS calls it, which on macOS is `/private/var/…`
	// for a site registered as `/var/…`, and the far side of any symlink.
	// Only looked up for a path nothing matched as written.
	if (found.code === 'unknown-site' && typeof ref === 'string' && path.isAbsolute(ref)) {
		const real = (p) => fs.promises.realpath(p).catch(() => null);
		const [realRef, ...realSites] = await Promise.all([real(ref), ...sites.map(real)]);
		const again = realRef ? resolveSite(realRef, { sites: realSites.filter(Boolean) }) : found;
		if (again.ok) return sites[realSites.indexOf(again.sitePath)];
	}
	throw new ControlRefusal(found.code, found.error);
}

// What a tool outside the window may ask for (#764), by name. This map is the
// whole of it: the channel in control-channel.cjs refuses any name that is not
// a key here. The list and the log answer what the settings file in the same
// directory, or a site's own folder, already says to anything that can open
// the socket, plus what is checked out and what is running. A site's mail
// asks for the switch (`requireToolAccess`). An action that changes a
// site is a different decision: it goes through `windowAction`, which
// refuses unless the person turned it on in the settings, and hands the work
// to the window, so every gate a button has (`legacySiteBlock`,
// `mergeInProgressBlock`, the terminal's lock) is the one that applies.
const controlActions = {
	'sites.list': async () => {
		const s = await getStore();
		const siteMeta = s.get('siteMeta') || {};
		// A few small reads per site, at once: this runs when a tool asks, not
		// on a timer or a render.
		const sites = await Promise.all((s.get('sites') || []).map(async (sitePath) => {
			const meta = siteMeta[sitePath] || {};
			// Git says what is checked out; the stored name is only for a
			// checkout Git cannot read, the rule `activeBranch` follows.
			let branch = null;
			try { branch = await currentBranchName(sitePath); } catch {}
			if (!branch) branch = meta.currentBranch || TRUNK;
			let appliedPatch = null;
			try { appliedPatch = (await readWorkMeta(sitePath)).appliedPatch?.label || null; } catch {}
			return describeSite({ sitePath, meta, branch, pullRequest: prNumberFromRef(branch), appliedPatch, server: playgroundServers[sitePath] });
		}));
		return { sites };
	},
	// The end of the site's debug.log, the file the Logs panel tails. Read
	// when asked, with the same ceiling the panel's first read has, so a log
	// of any size costs one bounded read.
	'site.log': async ({ site, lines }) => {
		const sitePath = await controlSite(site);
		const filePath = wpDebugLogPath(sitePath);
		let handle;
		try {
			handle = await fs.promises.open(filePath, 'r');
		} catch (e) {
			// Nothing has logged yet, which is the usual state of a site.
			if (e && e.code === 'ENOENT') return { site: sitePath, path: filePath, exists: false, lines: [] };
			throw e;
		}
		try {
			const { read } = planInitialRead((await handle.stat()).size);
			if (!read) return { site: sitePath, path: filePath, exists: true, lines: [] };
			const buffer = Buffer.alloc(read.end - read.start + 1);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, read.start);
			const text = buffer.subarray(0, bytesRead).toString('utf8');
			return { site: sitePath, path: filePath, exists: true, lines: lastLines(text, logLineCount(lines), { partialFirst: read.start > 0 }) };
		} finally {
			await handle.close();
		}
	},
	// The mail the site sent and the app caught, newest first, as the Mail
	// panel lists it: the newest few, and how many there are in all. Behind
	// the switch, unlike the other two reads: a site's mail carries password
	// reset links, which are a way into the site and not a fact about it.
	// The switch is the person's consent for a tool that asks, as it is for
	// a change, and no more: the mail is in the settings file all the same.
	'site.mail': async ({ site }) => {
		await requireToolAccess('Reading a site’s mail from a tool');
		const sitePath = await controlSite(site);
		const emails = await getSiteEmails(sitePath);
		const newestFirst = [...emails].sort((a, b) => new Date(b.sentAt || b.date || 0) - new Date(a.sentAt || a.date || 0));
		return { site: sitePath, total: newestFirst.length, emails: newestFirst.slice(0, MAX_MAILS).map(describeEmail) };
	},
	// From here down, actions that change a site. Each is a press of a button
	// the window already has; `windowAction` says who may ask and how.
	'site.server.start': windowAction('site.server.start'),
	'site.server.stop': windowAction('site.server.stop'),
	'site.script.run': windowAction('site.script.run'),
	'site.ticket.link': windowAction('site.ticket.link'),
	'site.ticket.unlink': windowAction('site.ticket.unlink'),
	'site.pr.checkout': windowAction('site.pr.checkout'),
	'site.pr.leave': windowAction('site.pr.leave'),
	'site.patch.apply-latest': windowAction('site.patch.apply-latest'),
	'site.trunk.update': windowAction('site.trunk.update'),
	'sites.create': windowAction('sites.create', 'app')
};

let controlServer = null;
// Where the `toolkit` command was written, once it has been.
let toolkitCommandPath = null;

// Starts answering tools outside the window, and writes the `toolkit` command
// they ask through. Both live in the profile directory, so the installed app,
// `npm start` and each e2e journey have their own. A failure costs the command
// and nothing else: it is logged and the app opens as it always did.
async function startControlChannel() {
	try {
		const userData = app.getPath('userData');
		const endpoint = controlEndpoint({ userData });
		controlServer = await startControlServer({
			endpoint,
			actions: controlActions,
			onError: (e) => logError('control', `the control channel failed: ${String(e && e.message ? e.message : e)}`)
		});
		// Written at every start: an update moves the app, and with it the
		// two paths the shim names. The CLI is run from where it ships, like
		// the npm CLI the other shims name.
		const shimPath = cliShimPath({ userData });
		// The command opens the app when it is closed, and is told how only by
		// an installed app: from source, or under a test's throwaway profile,
		// the copy it would open is not the one it belongs to.
		// An AppImage is not one either. It runs from a mount that is gone
		// once it quits, and the binary and the CLI the shim names are inside
		// it: with the app closed there is nothing left to run that could
		// open it, so the shim says the app is closed.
		const appImage = Boolean(process.env.APPIMAGE);
		const reopen = app.isPackaged && !appImage ? ['--shim', shimPath, '--app', process.execPath] : [];
		const shim = cliShim({
			execPath: nodeExecPath(),
			compatPath: null,
			cliPath: path.join(__dirname, 'cli.cjs'),
			cliArgs: ['--endpoint', endpoint, ...reopen],
			env: process.env,
			goneMessage: appImage ? 'The WordPress Contributor Toolkit is not running. Open it and try again.' : null
		});
		await fs.promises.mkdir(path.dirname(shimPath), { recursive: true });
		await fs.promises.writeFile(shimPath, shim, { mode: 0o755 });
		toolkitCommandPath = shimPath;
		logEvent('control', `answering at ${endpoint}; the command is ${shimPath}`);
	} catch (e) {
		logError('control', `could not start the control channel: ${String(e && e.message ? e.message : e)}`);
	}
}

// For the settings, which show the command's path and copy it. The command is
// written after the window is made, so a dialog opened in the first moments
// may be told there is none yet; it asks again each time it opens.
ipcMain.handle('control:command', () => (toolkitCommandPath ? { ok: true, path: toolkitCommandPath } : { ok: false }));

ipcMain.handle('sites:get', async () => {
	const s = await getStore();
	return s.get('sites');
});

ipcMain.handle('sites:getAll', async () => {
	const s = await getStore();
	return { sites: s.get('sites'), siteMeta: s.get('siteMeta') };
});

ipcMain.handle('site:status', async (_e, sitePath) => {
	try {
		const nmDir = path.join(sitePath, 'node_modules');
		const hasNodeModules = fs.existsSync(nmDir) && (() => { try { return fs.readdirSync(nmDir).length > 0; } catch { return false; } })();

		const s = await getStore();
		if ((s.get('sites') || []).includes(sitePath)) await ensureLocalExcludes(sitePath);
		const meta = s.get('siteMeta') || {};
		const m = meta[sitePath] || {};

		// "Is it built" is answered per target (#251): Core's marker is the dist
		// directory its build writes, Gutenberg's a script under build/scripts.
		const project = projectTypeForSite(m);
		const hasBuilt = fs.existsSync(path.join(sitePath, ...project.build.builtCheckRelPath));

		// Trunk snapshot age (#94). Read from HEAD each time (one object
		// read) and written through to siteMeta, so the sidebar can render
		// staleness dots from siteMeta alone, without per-site git I/O.
		let trunkOid = m.trunkOid || null;
		let trunkDate = m.trunkDate || null;
		try {
			const info = await readTrunkInfo(sitePath);
			trunkOid = info.trunkOid;
			trunkDate = info.trunkDate;
			if (m.trunkOid !== trunkOid || m.trunkDate !== trunkDate) {
				await mergeSiteMeta(sitePath, { trunkOid, trunkDate });
			}
		} catch {}

		// The applied patch belongs to the ticket being worked on, not to the
		// site (#108) — otherwise switching tickets would carry the other one's
		// "patch applied · Revert" banner over, and Revert would reverse its
		// hunks against this ticket's tree.
		const active = await activeBranch(sitePath);
		const work = active.ref === TRUNK || !active.meta ? active.site : active.meta;
		const prNumber = prNumberFromRef(active.ref);
		const pullRequest = prNumber === null ? null : {
			number: prNumber, returnTo: work.returnTo || TRUNK, headOid: work.headOid || null,
			hasEdits: Boolean(work.headOid && (await resolveRef(sitePath, active.ref)) !== work.headOid),
			// What it changed, for "Changed files" (#669); null for a branch
			// checked out before the app recorded it.
			files: Array.isArray(work.files) ? work.files : null
		};
		// A site the old engine made (#385): the card says so and the write
		// handlers refuse. A detector that fails answers false, the same as a
		// trunk read that fails answers null above: the status stays usable.
		let legacy = false;
		try { legacy = await isLegacySite(sitePath); } catch {}
		// A merge started outside the app (#352): the card says so and the
		// write handlers refuse. Same rule for a detector that fails.
		let merging = null;
		try { merging = await mergeInProgress(sitePath); } catch {}
		// A recorded branch point and the current trunk tip are enough to warn
		// that the context changed (#305). Missing metadata stays false: 1.0
		// refuses to guess, and deliberately offers no checkout rewrite.
		const ticketBehindTrunk = Boolean(!pullRequest && m.tracTicket && work.baseOid && trunkOid && work.baseOid !== trunkOid);

		// Summarised rather than passed through: the stored patch text is only
		// needed by the main process to reverse it, and this is polled.
		//
		// A routine status read does not open and diff the patch's files. Revert
		// performs that check when the contributor asks for it, and its existing
		// failure payload explains overlapping edits without freezing every
		// status refresh in the main process (#306).
		const appliedPatch = work.appliedPatch
			? {
				label: work.appliedPatch.label,
				appliedAt: work.appliedPatch.appliedAt,
				files: work.appliedPatch.files || [],
				// Whether a text was kept at all — the separate reason a patch
				// cannot be reverted, and a different sentence from absorption.
				kept: Boolean(work.appliedPatch.text),
				revertable: Boolean(work.appliedPatch.text)
			}
			: null;

		return { hasNodeModules, hasBuilt, projectType: project.id, skipInitWizard: Boolean(m.skipInitWizard), initialized: Boolean(m.initialized), installFailed: Boolean(m.installFailed), buildFailed: Boolean(m.buildFailed), trunkOid, trunkDate, updateIncomplete: Boolean(m.updateIncomplete), tracTicket: m.tracTicket || null, ticketBehindTrunk, appliedPatch, pullRequest, legacy, mergeInProgress: merging };
	} catch {
		return { hasNodeModules: false, hasBuilt: false, projectType: getProjectType().id, skipInitWizard: false, initialized: false, installFailed: false, buildFailed: false, trunkOid: null, trunkDate: null, updateIncomplete: false, tracTicket: null, ticketBehindTrunk: false, appliedPatch: null, pullRequest: null, legacy: false, mergeInProgress: null };
	}
});

ipcMain.handle('sites:set-skip-init', async (_e, sitePath, skip) => {
	const s = await getStore();
	const meta = s.get('siteMeta') || {};
	meta[sitePath] = { ...(meta[sitePath] || {}), skipInitWizard: Boolean(skip) };
	s.set('siteMeta', meta);
	return true;
});

ipcMain.handle('sites:add', async (_e, sitePath) => {
	// A pre-existing dir was likely cloned by a host Git, CRLF on Windows and
	// all; the reads and writes carry the `core.autocrlf` view for it
	// (windowsArgs in git-read.cjs), so nothing has to be written here.
	await ensureLocalExcludes(sitePath);
	const s = await getStore();
	const sites = s.get('sites');
	if (!sites.includes(sitePath)) {
		sites.push(sitePath);
		s.set('sites', sites);
		const meta = s.get('siteMeta');
		meta[sitePath] = meta[sitePath] || {
			initialized: false,
			createdAt: new Date().toISOString(),
			label: path.basename(sitePath)
		};
		s.set('siteMeta', meta);
	}
	return sites;
});

ipcMain.handle('dialog:choose-dir', async () => {
	const result = await dialog.showOpenDialog({
		properties: ['openDirectory', 'createDirectory']
	});
	if (result.canceled || result.filePaths.length === 0) return null;
	return result.filePaths[0];
});

ipcMain.handle('wordpress:setup', async (event, destDir, options = {}) => {
	if (!destDir) {
		throw new Error('No destination directory specified');
	}

	await fse.ensureDir(destDir);

	// The target decides what is cloned and what the site is called by default
	// (#251). Normalised at this write boundary: an unknown id is stored as
	// Core, not as whatever the renderer sent.
	const projectType = normalizeProjectType(options.projectType);
	const project = getProjectType(projectType);
	const requestedName = typeof options.siteName === 'string' ? options.siteName.trim() : '';
	const sanitizedName = requestedName.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '-').replace(/^-+|-+$/g, '') || project.defaultFolderName;
	const uniqueName = findAvailableDirName(destDir, sanitizedName);
	const siteDir = path.join(destDir, uniqueName);
	await fse.ensureDir(siteDir);

	// Tracked from here, where the directory starts existing, to the `done`
	// below, where the store takes over. In between, `siteDir` is a real folder
	// the app made and the registry has never heard of — so without this the
	// guards refuse to open it for the whole clone (#180), and `sites:delete`
	// would happily remove it if they did not. setup-tracker.js has the why;
	// `track` releases the entry however this ends.
	// The clone outlives the window that asked for it: on macOS closing it does
	// not quit the app (`window-all-changed` only quits elsewhere), and the
	// child keeps running until the quit sweep. Progress now arrives on a
	// stderr listener rather than inside the awaited chain the old engine used,
	// so a send into a destroyed webContents would throw "Object has been
	// destroyed" straight into the stream — an uncaught exception in the main
	// process rather than a rejected `invoke`. The clone still has to finish or
	// clean up after itself, so the report is what is dropped, not the work.
	const notify = (channel, payload) => {
		if (!event.sender.isDestroyed()) event.sender.send(channel, payload);
	};

	return setupTracker.track(siteDir, async () => {
		notify('download:status', { phase: 'cloning', target: siteDir });
		try {
			await cloneSite({
				url: project.clone.url,
				branch: project.clone.ref,
				dir: siteDir,
				onChild: trackGitChild(siteDir),
				onProgress: (evt) => {
					// Same line the old engine produced, so the terminal panel reads
					// the same: `<phase> <loaded>/<total>`.
					notify('download:progress', { target: siteDir, message: `${evt.phase} ${evt.loaded}/${evt.total}` });
				}
			});
		} catch (error) {
			// The directory is the app's own, picked so it did not exist before
			// (findAvailableDirName), and a half-written clone in it would be
			// adopted as a site by the next "Add a site" (#180's other half).
			await removeTree(siteDir).catch((e) => logError('wordpress:setup', `removing the failed clone: ${String(e && e.message ? e.message : e)}`));
			throw error;
		}
		await ensureLocalExcludes(siteDir);

		const s = await getStore();
		const sites = s.get('sites');
		if (!sites.includes(siteDir)) {
			sites.push(siteDir);
			s.set('sites', sites);
			const siteLabel = typeof options.siteLabel === 'string' && options.siteLabel.trim().length
				? options.siteLabel.trim()
				: uniqueName;
			// Read before the record is touched rather than in the middle of
			// writing it: this is a Git spawn on the clone that just finished,
			// and holding the whole site map across it would write back a map
			// that predates whatever another flow stored in the meantime — the
			// same read-await-write #172 is about, over every site at once.
			let trunkInfo = null;
			try { trunkInfo = await readTrunkInfo(siteDir); } catch {}
			await changeSiteMeta(siteDir, (m) => ({
				...m,
				initialized: false,
				projectType,
				createdAt: m.createdAt || new Date().toISOString(),
				label: m.label || siteLabel,
				...(trunkInfo ? { trunkOid: trunkInfo.trunkOid, trunkDate: trunkInfo.trunkDate } : {})
			}));
		}
		notify('download:status', { phase: 'done', target: siteDir, sitePath: siteDir });
		return siteDir;
	});
});

ipcMain.handle('sites:mark-initialized', async (_e, sitePath) => {
	const s = await getStore();
	const meta = s.get('siteMeta');
	meta[sitePath] = { ...(meta[sitePath] || {}), initialized: true };
	s.set('siteMeta', meta);
	return true;
});

// Only a path the app has on record gets removed from disk — see site-registry.js
// for why. A refusal is logged rather than dropped so a future caller that trips
// the guard shows up in the log file instead of just doing nothing.
ipcMain.handle('sites:delete', async (_e, sitePath) => {
	try {
		const s = await getStore();
		const allowed = await deleteRegisteredSite(sitePath, {
			sites: s.get('sites'),
			// A site whose clone is still running is refused outright, registered or
			// not: `remove` would be deleting a tree the clone is still writing into.
			pending: setupTracker.paths(),
			forget: () => {
				s.set('sites', s.get('sites').filter((p) => p !== sitePath));
				const meta = s.get('siteMeta');
				delete meta[sitePath];
				s.set('siteMeta', meta);
			},
			// Stop and fully close every child associated with this directory before
			// removeTree reaches it. Windows keeps a process's cwd locked until then.
			// removeTree still owns protected Git objects and transient filesystem
			// failures; only after it succeeds does site-registry forget the site.
			remove: async (p) => {
				await stopSiteChildren(p);
				if (projectTypeForSite((s.get('siteMeta') || {})[p]).serve.strategy === 'plugin-mount') {
					await removePersistentPlaygroundSite(p);
				}
				await removeTree(p);
			},
			onRefused: (description) => logEvent('sites', `refused to delete ${description}: not a registered site, or still being created`)
		});
		if (!allowed) return { ok: false, refused: true };
		return { ok: true };
	} catch (e) {
		logError('sites', `kept ${sitePath} in the registry because deletion could not safely finish and its folder may still be on disk: ${String(e && e.stack ? e.stack : e)}`);
		return { ok: false, reason: 'remove-failed', path: sitePath, code: e?.code };
	}
});

ipcMain.handle('sites:set-label', async (_e, sitePath, label) => {
	const s = await getStore();
	const meta = s.get('siteMeta') || {};
	const trimmed = typeof label === 'string' ? label.trim() : '';
	meta[sitePath] = { ...(meta[sitePath] || {}), label: trimmed || null };
	s.set('siteMeta', meta);
	return true;
});

// Every branch handler takes a path from the renderer, and each one ends in a
// checkout or a branch deletion. Same boundary as `sites:delete`: a path the app
// does not have on record is not one it acts on.
async function withRegisteredSite(sitePath, run) {
	const s = await getStore();
	const sites = s.get('sites') || [];
	if (!sites.includes(sitePath)) {
		logEvent('branches', `refused ${describeRefused(sitePath)} — not a registered site`);
		return { ok: false, error: 'Site is not registered' };
	}
	try {
		return await run();
	} catch (e) {
		// These handlers end in a checkout or a branch deletion. A failure that
		// only reaches the renderer as a returned string is invisible in the log
		// file a contributor attaches to a bug report — and two of the three
		// channels have no UI to show that string yet.
		logError('branches', `${describeRefused(sitePath)}: ${String(e && e.stack ? e.stack : e)}`);
		return {
			ok: false,
			error: String(e && e.message ? e.message : e),
			code: e && e.code,
			...(e && Array.isArray(e.conflicts) ? { conflicts: e.conflicts } : {}),
			// The kind of each conflict (`content`, `modify/delete`, `add/add`),
			// so the refusal can say which (#351).
			...(e && e.kinds && typeof e.kinds === 'object' ? { kinds: e.kinds } : {})
		};
	}
}

// Which work item a site is being used to work on (#109): a Trac ticket on a
// Core site, a GitHub issue on a Gutenberg one (#251), which under #108 is
// also which branch is checked out. The stored key stays `tracTicket` for
// both: renaming it touches every read on the card, the switcher and the
// patch handlers for no behavior, and a third provider is what would make
// the name wrong enough to pay that. Linking a ticket the site has seen before
// switches back to its branch — files and context as they were left; a new one
// starts a branch at the current trunk tip. Loose edits on trunk are no longer
// carried along unasked (#234): the handler refuses with `dirty-trunk` on both
// paths and the renderer asks, with `options.carryTrunkWork` as the answer that
// re-enters here and performs the old carry.
//
// The site-level `tracTicket` is kept in step with the active branch so the
// handlers that read it (`git:list-ticket-patches`, `trac:list-attachments`,
// `site:status`) need no change.
// Leaving a ticket parks its current PR without reverting its application.
// Persist before switching so an interrupted checkout can still be resumed.
async function rememberTicketPr(sitePath) {
    const active = await activeBranch(sitePath);
    if (active.site.switchInProgress || !active.site.tracTicket || prNumberFromRef(active.ref) === null) return;
    await mergeBranchMeta(sitePath, ticketBranchRef(active.site.tracTicket, branchPrefixFor(active.site)), { activePr: active.ref });
}

async function ticketPrImpact(sitePath, from, to) {
    if (from === to || (prNumberFromRef(from) === null && prNumberFromRef(to) === null)) return {};
    const destination = await resolveRef(sitePath, to) ? to : TRUNK;
    return { prTransition: true, needsInstall: await prNeedsInstall(sitePath, destination) };
}

// The pull request a switch to this work item would put back: the one parked on
// it, with a head to go back to. Read from the record alone, so both the flow
// that performs the switch and the list the renderer plans it from get the same
// answer (#510) — the renderer has to know a restore is coming before the
// switch starts, since that is the only switch that pauses the build watch.
function savedPrRef(site, ticketRef) {
    const ref = site.branches?.[ticketRef]?.activePr;
    if (!ref || prNumberFromRef(ref) === null || !site.branches?.[ref]?.headOid) return null;
    return ref;
}

async function ticketCheckoutRef(sitePath, ticketRef) {
    if (ticketIdFromRef(ticketRef) === null) return ticketRef;
    const site = await readSiteMeta(sitePath);
    const ref = savedPrRef(site, ticketRef);
    if (!ref) return ticketRef;
    return await resolveRef(sitePath, ref) ? ref : ticketRef;
}

// Whether the number typed into the issue field is a pull request (#736). Its
// own channel rather than a step of sites:set-ticket, so the renderer asks it
// only of what the field was given, and a journey can answer it without
// GitHub. A Core site has no GitHub issues to confuse it with.
ipcMain.handle('github:is-pull-request', async (_e, sitePath, id) => withRegisteredSite(sitePath, async () => {
	const meta = await readSiteMeta(sitePath);
	const workItem = workItemFor(meta);
	if (workItem.kind !== 'github-issue') return { ok: true, pullRequest: false };
	// The id crosses IPC untrusted, so it is read by the same parser, with the
	// same bound, as the link it is asked for.
	const parsed = workItem.parseRef(String(id));
	if (!parsed.ok) return { ok: false, error: parsed.error };
	const { owner, repo } = projectTypeForSite(meta).upstream;
	const answer = await isPullRequest(parsed.id, { repo: `${owner}/${repo}` });
	if (!answer.known) {
		logEvent('github', `could not tell whether #${parsed.id} on ${owner}/${repo} is a pull request, so linking it: ${answer.reason}`);
		return { ok: true, pullRequest: false };
	}
	return { ok: true, pullRequest: answer.pullRequest, fixes: answer.fixes || [] };
}));

ipcMain.handle('sites:set-ticket', async (event, sitePath, ref, options) => withRegisteredSite(sitePath, async () => {
	// Empty means unlink — the panel's Unlink button and a cleared field both
	// land here, and neither is an error. The branch and its work stay; going
	// back to trunk is not the same as throwing a ticket away.
	const raw = typeof ref === 'string' ? ref.trim() : '';
	// Both the link and the unlink end in a checkout, so both wait for a
	// merge started outside the app (#352); before the mid-switch marker,
	// whose retry is the forced checkout that would erase it.
	const refused = await legacySiteBlock(sitePath) || await mergeInProgressBlock(sitePath);
	if (refused) return refused;
	await rememberTicketPr(sitePath);
	if (!raw) {
		const { ref: current, meta, site } = await activeBranch(sitePath, { migrate: true });
		// Under a mid-switch marker the tree may be half another branch's and
		// the work of the branch being left is already committed, so the way
		// back to trunk is the forced checkout alone: parking here would write
		// the mixture over that commit. Also the one exit when HEAD is on trunk
		// already, which a switch that failed leaving trunk leaves behind.
		const resume = Boolean(site.switchInProgress);
		const impact = await ticketPrImpact(sitePath, current, TRUNK);
		if (current !== TRUNK || resume) {
			const progress = switchProgressReporter(event, sitePath);
			try {
				await withSwitchMarker(sitePath, () => (resume
					? resumeSwitch(sitePath, TRUNK, { onProgress: progress.emit, onChild: trackGitChild(sitePath) })
					: switchToBranch(sitePath, TRUNK, { baseOid: meta && meta.baseOid, onProgress: progress.emit, onChild: trackGitChild(sitePath) })));
			} finally {
				// In a finally because a switch that dies mid-checkout is exactly
				// when the last frame it reached is worth having.
				progress.flush();
			}
		}
		await mergeSiteMeta(sitePath, { tracTicket: null, currentBranch: TRUNK });
		return { ok: true, ticket: null, branch: TRUNK, ...impact };
	}

	// Parsed by the site's own provider, so a Gutenberg site reads `71234` and a
	// pasted issue URL, refuses a pull-request URL by name, and refuses an issue
	// from another repository — none of which the Trac parser could tell apart.
	const typeMeta = await readSiteMeta(sitePath);
	const parsed = workItemFor(typeMeta).parseRef(raw);
	if (!parsed.ok) return { ok: false, error: parsed.error };

	const prefix = branchPrefixFor(typeMeta);
	const branchRef = ticketBranchRef(parsed.id, prefix);
	const checkoutRef = await ticketCheckoutRef(sitePath, branchRef);
	const blocked = await midSwitchBlock(sitePath, { retryTo: checkoutRef });
	if (blocked) return blocked;
	const { ref: current, meta, site } = await activeBranch(sitePath, { migrate: true });
	const impact = await ticketPrImpact(sitePath, site.switchInProgress?.from || current, checkoutRef);
	if (checkoutRef !== branchRef) await mergeBranchMeta(sitePath, checkoutRef, { returnTo: branchRef });
	if (site.switchInProgress) {
		// The retry: finish the checkout the failed switch started, no park.
		const progress = switchProgressReporter(event, sitePath);
		try {
			await withSwitchMarker(sitePath, () => resumeSwitch(sitePath, checkoutRef, { onProgress: progress.emit, onChild: trackGitChild(sitePath) }));
		} finally {
			progress.flush();
		}
		await mergeBranchMeta(sitePath, branchRef, { lastUsedAt: new Date().toISOString() });
		await mergeSiteMeta(sitePath, { tracTicket: parsed.id, currentBranch: checkoutRef });
		return { ok: true, ticket: parsed.id, branch: checkoutRef, ...impact };
	}
	if (current === checkoutRef) {
		await mergeSiteMeta(sitePath, { tracTicket: parsed.id, currentBranch: checkoutRef });
		return { ok: true, ticket: parsed.id, branch: checkoutRef, ...impact };
	}

	const known = await listTicketBranches(sitePath);
	let baseOid;
	let carriedFrom = null;
	if (known.includes(branchRef)) {
		const progress = switchProgressReporter(event, sitePath);
		try {
			await withSwitchMarker(sitePath, () => switchToBranch(sitePath, checkoutRef, { baseOid: meta && meta.baseOid, onProgress: progress.emit, onChild: trackGitChild(sitePath) }));
		} finally {
			progress.flush();
		}
	} else {
		// Starting a ticket from another ticket parks that one first; from trunk
		// the loose edits ride along into the new branch (that is deliberate —
		// "I started editing, then realised which ticket this is").
		if (current !== TRUNK) {
			const progress = switchProgressReporter(event, sitePath);
			try {
				await withSwitchMarker(sitePath, () => switchToBranch(sitePath, TRUNK, { baseOid: meta && meta.baseOid, onProgress: progress.emit, onChild: trackGitChild(sitePath) }));
			} finally {
				progress.flush();
			}
		} else if (options && options.carryTrunkWork) {
			// The contributor chose to bring trunk's loose edits along (#234),
			// so this is the carry the app used to perform unasked: the
			// branch+checkout moves HEAD without touching the worktree, and the
			// count that confirms what came along still runs after the answer
			// rather than before it (see reportCarriedWork).
			carriedFrom = TRUNK;
		} else {
			// Deciding whether to ask means looking at the worktree before
			// answering — the scan #218 deliberately kept off this path.
			// Spent here on purpose (#234): the wait lands in front of a
			// question the contributor is about to read, not behind a move of
			// their work that has already happened. A tree this cannot scan
			// refuses the link (via withRegisteredSite) instead of guessing
			// that there is nothing to carry.
			const files = await countChangesAgainst(sitePath);
			if (files > 0) {
				logEvent('branches', `asked before carrying ${files} loose file(s) on trunk into ${branchRef} in ${describeRefused(sitePath)}`);
				// Same code the refused switch to an existing branch returns,
				// so the renderer asks the one question either way. `canCarry`
				// is what only this path can offer: an existing branch has its
				// own work to restore, so loose edits cannot ride into it.
				return {
					ok: false,
					error: __('There is uncommitted work on trunk — decide what happens to it before starting the ticket'),
					code: 'dirty-trunk',
					canCarry: true,
					files,
					ticket: parsed.id
				};
			}
		}
		({ baseOid } = await startTicketBranch(sitePath, parsed.id, { prefix }));
	}

	// One write for the branch's entry, the site's pointer to it and, on a
	// carry, the applied-patch record (#474): stored one after another, a quit
	// between them leaves the files on the branch and the record on trunk.
	await changeSiteMeta(sitePath, (m) => {
		const branches = { ...(m.branches || {}) };
		branches[branchRef] = {
			...(branches[branchRef] || {}),
			tracTicket: parsed.id,
			// Only when this flow is the one that created the branch. The
			// existing-branch path used to read the recorded base and write it
			// straight back, which rolled back a `branches:rebase` that moved it
			// while the switch was running — the base is the one value a branch
			// cannot recompute (#172), and a write is not the way to leave it
			// alone.
			...(baseOid === undefined ? {} : { baseOid }),
			lastUsedAt: new Date().toISOString()
		};
		const next = { ...m, branches, tracTicket: parsed.id, currentBranch: checkoutRef };
		// The record travels with the files (#236).
		return carriedFrom === TRUNK ? carryAppliedPatch(next, branchRef) : next;
	});
	// After the record has moved, so the notice that says the files arrived
	// never reaches a renderer still reading the patch as trunk's.
	if (carriedFrom === TRUNK) reportCarriedWork(event, sitePath, parsed.id);
	return { ok: true, ticket: parsed.id, branch: checkoutRef, ...impact };
}));

// The tickets open in a site, for the "Working on:" switcher. Reads the branches
// on disk rather than the registry alone, so a branch made outside the app shows
// up instead of being invisible until it collides with something.
ipcMain.handle('branches:list', async (_e, sitePath) => withRegisteredSite(sitePath, async () => {
	const { ref: current, site } = await activeBranch(sitePath);
	const stored = site.branches || {};
	const refs = await listTicketBranches(sitePath);
	const branches = refs.filter((ref) => ticketIdFromRef(ref) !== null).map((branchRef) => {
		// The pull request switching to this work item would restore, by number
		// (#510). `refs` is the same list the checkout's resolveRef would ask
		// about, so the existence check costs no extra Git read.
		const prRef = savedPrRef(site, branchRef);
		return {
			ref: branchRef,
			ticketId: ticketIdFromRef(branchRef),
			baseOid: (stored[branchRef] || {}).baseOid || null,
			lastUsedAt: (stored[branchRef] || {}).lastUsedAt || null,
			appliedPatch: Boolean((stored[branchRef] || {}).appliedPatch),
			savedPr: prRef && refs.includes(prRef) ? prNumberFromRef(prRef) : null
		};
	});
	return { ok: true, current, branches };
}));

ipcMain.handle('branches:switch', async (event, sitePath, targetRef) => withRegisteredSite(sitePath, async () => {
	const ticketRef = targetRef;
	targetRef = await ticketCheckoutRef(sitePath, ticketRef);
	const blocked = await legacySiteBlock(sitePath) || await mergeInProgressBlock(sitePath) || await midSwitchBlock(sitePath, { retryTo: targetRef });
	if (blocked) return blocked;
	await rememberTicketPr(sitePath);
	if (targetRef !== ticketRef) await mergeBranchMeta(sitePath, targetRef, { returnTo: ticketRef });
	const { ref: current, meta, site } = await activeBranch(sitePath, { migrate: true });
	const impact = await ticketPrImpact(sitePath, site.switchInProgress?.from || current, targetRef);
	const progress = switchProgressReporter(event, sitePath);
	let result;
	try {
		result = await withSwitchMarker(sitePath, () => (site.switchInProgress
			? resumeSwitch(sitePath, targetRef, { onProgress: progress.emit, onChild: trackGitChild(sitePath) })
			: switchToBranch(sitePath, targetRef, { baseOid: meta && meta.baseOid, onProgress: progress.emit, onChild: trackGitChild(sitePath) })));
	} finally {
		progress.flush();
	}
	const ticketId = ticketIdFromRef(ticketRef);
	if (targetRef !== TRUNK) {
		await mergeBranchMeta(sitePath, targetRef, { lastUsedAt: new Date().toISOString() });
	}
	await mergeSiteMeta(sitePath, { currentBranch: targetRef, tracTicket: ticketId });
	return { ok: true, from: current, to: targetRef, parked: result.parked, ticket: ticketId, ...impact };
}));

// "Update this ticket to the current trunk" (#385): the ticket's single WIP
// commit replayed onto trunk's tip, its recorded base moved with it. Only the
// active ticket: the notice that offers it is about the ticket in hand. Refuses
// on trunk and without a recorded base (#305: the app does not guess a base),
// and a conflict comes back with the paths and nothing moved. Unlike a discard,
// the applied-patch record survives (the patch is still in the work); only its
// revert text is dropped.
ipcMain.handle('branches:rebase', async (event, sitePath) => withRegisteredSite(sitePath, async () => {
	const blocked = await legacySiteBlock(sitePath) || await mergeInProgressBlock(sitePath) || await midSwitchBlock(sitePath);
	if (blocked) return blocked;
	const { ref, meta } = await activeBranch(sitePath, { migrate: true });
	if (ref === TRUNK) {
		return { ok: false, code: 'on-trunk', error: __('Link a ticket first: trunk is what tickets are measured against, not a ticket.') };
	}
	if (ticketIdFromRef(ref) === null) return { ok: false, code: 'not-a-ticket-branch', error: __('Only a ticket branch can be moved onto the current trunk.') };
	if (!meta || !meta.baseOid) {
		return { ok: false, code: 'no-base', error: __('This ticket has no recorded starting point, so the app cannot move its work onto the current trunk.') };
	}
	const progress = switchProgressReporter(event, sitePath);
	let result;
	try {
		result = await withSwitchMarker(sitePath, () => rebaseOntoTrunk(sitePath, ref, { baseOid: meta.baseOid, onProgress: progress.emit, onChild: trackGitChild(sitePath) }));
	} catch (e) {
		// The ref moved and only the checkout failed: the base has to follow
		// the ref now, not after the retry. Every patch reads `baseOid`, none
		// of those readers is behind the mid-switch marker, and a patch
		// measured from the old base would carry trunk's changes.
		if (e && e.movedTo) await mergeBranchMeta(sitePath, ref, { baseOid: e.movedTo });
		throw e;
	} finally {
		progress.flush();
	}
	await mergeBranchMeta(sitePath, ref, { baseOid: result.to, lastUsedAt: new Date().toISOString() });
	if (result.rebased) {
		// The patch someone applied is still in the work (the merge keeps the
		// ticket's tree), so the record stays and the #328 ownership guard
		// with it. Its text goes: reverse-applying hunks written against the
		// old trunk cannot be trusted on the new one, and a record without a
		// text is exactly "applied, not revertable" to site:status.
		//
		// Decided at the moment of the write, not from a read taken before it:
		// resolving the scope is a Git spawn, and an apply or a discard landing
		// in that window used to be replaced by this record, leaving a revert
		// banner for a patch that is not there (#172).
		//
		// Its fingerprints go too (#669): the merge brings trunk's changes into
		// files the patch wrote, and a file trunk changed is not one the
		// contributor edited. Without them the record marks nothing, like one
		// from before they were kept.
		await changeWorkMetaOn(sitePath, ref, (work) => {
			if (!work.appliedPatch || !(work.appliedPatch.text || work.appliedPatch.fingerprints)) return null;
			const { fingerprints: _dropped, ...kept } = work.appliedPatch;
			return { appliedPatch: { ...kept, text: null } };
		});
	}
	return { ok: true, ticket: ticketIdFromRef(ref), from: result.from, to: result.to, rebased: result.rebased, parked: result.parked };
}));

// "Delete this ticket's work" — a branch deletion, not a site reset (#108). The
// registry entry goes with it, or the switcher would keep offering a ticket that
// no longer exists.
ipcMain.handle('branches:delete', async (_e, sitePath, targetRef) => withRegisteredSite(sitePath, async () => {
	const legacy = await legacySiteBlock(sitePath);
	if (legacy) return legacy;
	// Deleting a ticket you are not on leaves you where you are — the module
	// only checks out trunk when the branch being deleted is the current one, so
	// resetting these unconditionally would unlink the ticket the contributor is
	// actually working on and strand its patch base.
	const { ref: current } = await activeBranch(sitePath);
	// That checkout is the one write here, so only the delete of the branch
	// in hand waits for a merge started outside the app (#352).
	if (current === targetRef) {
		const merging = await mergeInProgressBlock(sitePath);
		if (merging) return merging;
	}
	await deleteTicketBranch(sitePath, targetRef, { onChild: trackGitChild(sitePath) });
	const wasActive = current === targetRef;
	await changeSiteMeta(sitePath, (m) => {
		const branches = { ...(m.branches || {}) };
		delete branches[targetRef];
		for (const [ref, branch] of Object.entries(branches)) {
			if (branch.returnTo === targetRef) branches[ref] = { ...branch, returnTo: TRUNK };
		}
		return { ...m, branches, ...(wasActive ? { currentBranch: TRUNK, tracTicket: null } : {}) };
	});
	// `movedToTrunk` says the checkout itself changed, which `current` alone
	// cannot: a delete made from trunk reports trunk either way, and the note
	// re-walks the tree on this answer (#239) — re-walking one that never moved
	// blanks the sentence and rebuilds the identical one.
	return { ok: true, deleted: targetRef, current: wasActive ? TRUNK : current, movedToTrunk: wasActive };
}));

ipcMain.handle('url:open', async (_e, url) => openInBrowser(url));

// --- opening a site's code -----------------------------------------------
//
// See editor-launch.js for why none of this consults PATH. What is here is the
// wiring, and it holds no state: the application is an argument to "open this
// folder", not a setting configured beforehand. The window lists what is
// installed, the contributor names one, and that name is checked against the
// same detection before anything is spawned.

// Asynchronous on purpose: this runs on the process that draws the window, and
// probing a dozen locations that mostly do not exist is exactly what a slow
// volume or an antivirus filter driver turns into a frozen UI.
//
// Executability is asked of the OS with `access(X_OK)` rather than read off the
// mode bits, so the answer is about the user this app is running as, ACLs and
// mount options included. On Windows every file answers X_OK, which is why the
// `.exe` check there is the one that matters.
async function statPath(targetPath) {
	let stats;
	try {
		stats = await fs.promises.stat(targetPath);
	} catch {
		return null;
	}

	let isExecutable = false;
	try {
		await fs.promises.access(targetPath, fs.constants.X_OK);
		isExecutable = true;
	} catch {}

	return { isDirectory: stats.isDirectory(), isFile: stats.isFile(), isExecutable };
}

const editorLaunchDeps = () => ({ platform: process.platform, statPath, realPath: (p) => fs.promises.realpath(p) });

const detectionDeps = () => ({
	platform: process.platform,
	env: process.env,
	exists: async (p) => (await statPath(p)) !== null
});

// The editors on this machine. Detection stats a dozen or so absolute locations,
// so it runs when the contributor opens the menu rather than on every load.
// `names` is every editor the table knows on this platform, by id, so the
// settings can name the one chosen once it is no longer installed (#738).
ipcMain.handle('editor:list', async () => ({
	detected: await detectEditors(detectionDeps()),
	names: Object.fromEntries(editorCandidates({ platform: process.platform }).map(({ id, name }) => [id, name]))
}));

// The application the contributor just named, or null for "one this list does
// not have" — which opens the file dialog, and is the reason no editor is ever
// shown as unavailable with nothing to do about it.
//
// A named path is checked against a fresh detection before it is used. Nothing
// downstream needs that check to be safe — `openSiteInEditor` refuses anything
// that is not an absolute application of the platform's shape, and the folder
// must be one the registry holds — but this handler is now the one place where
// the *window* names an executable, and the window is where injected content
// ends up. So the answer to "which applications may this app be asked to
// launch?" stays what it always was: the ones detection found on this machine,
// plus the one a human picked in a native dialog.
//
// Everything after that is unchanged from when the path came out of the store.
//
// `relPath`, when there is one, is a file of the site to open in it (#669):
// editor-launch checks it is inside the site and there.
ipcMain.handle('editor:open', async (_e, sitePath, editorPath, relPath = null) => {
	let target = typeof editorPath === 'string' && editorPath !== '' ? editorPath : null;

	if (target) {
		const detected = await matchDetectedEditor(target, detectionDeps());
		if (!detected) {
			logEvent('editor', `refused to open ${describeRefused(target)} — not an application detection found`);
			return { ok: false, reason: REFUSAL_REASONS.UNKNOWN_EDITOR };
		}
		// The detected path, not the one that arrived: checking one string and
		// launching another is not a check. See external-url.js, which hands the
		// OS its parsed URL for the same reason.
		target = detected.path;
	} else {
		const filtersByPlatform = {
			darwin: [{ name: __('Applications'), extensions: ['app'] }],
			win32: [{ name: __('Programs'), extensions: ['exe'] }]
		};
		// Everywhere else an application is just a file, so the dialog does not
		// narrow what can be picked.
		const filters = filtersByPlatform[process.platform] || [];
		const result = await dialog.showOpenDialog({
			title: __('Choose the application to open this folder in'),
			properties: ['openFile'],
			defaultPath: process.platform === 'darwin' ? '/Applications' : undefined,
			filters
		});
		// Closing the dialog is an answer, not a failure: the caller says nothing
		// rather than showing an error for something the contributor just decided.
		if (result.canceled || result.filePaths.length === 0) return { ok: false, reason: 'cancelled' };
		target = result.filePaths[0];
	}

	const s = await getStore();
	return openSiteInEditor(sitePath, target, {
		...editorLaunchDeps(),
		sites: s.get('sites'),
		pending: setupTracker.paths(),
		spawn,
		onRefused: (reason, description) => logEvent('editor', `refused to open ${description} — ${reason}`),
		file: relPath ?? null
	});
});

// --- Who the patch came from, and where (#166) ---
//
// Both fields are asked once and kept, because they are facts about the
// contributor and their afternoon rather than properties of a checkout — unlike
// the application a folder is opened in, which is now named per open. They exist so a handed-off patch can say who wrote
// it and at which event; nothing here contacts wordpress.org, and the handle is
// never checked against a real account — an unverified name is what a props
// line is anyway.

async function setPreference(key, value) {
	const s = await getStore();
	s.set('preferences', { ...(s.get('preferences') || {}), [key]: value });
}

ipcMain.handle('provenance:get', async () => {
	const s = await getStore();
	const { wporgHandle, contributionEvent } = s.get('preferences') || {};
	return {
		ok: true,
		handle: typeof wporgHandle === 'string' ? wporgHandle : null,
		event: typeof contributionEvent === 'string' ? contributionEvent : null
	};
});

// Validation happens here rather than only in the window, because these values
// become a filename and lines in a file other people read. An empty ref clears
// the field, so "forget it" needs no second channel — the same shape
// `sites:set-ticket` uses.
ipcMain.handle('provenance:set-handle', async (_e, ref) => {
	if (typeof ref === 'string' && ref.trim() === '') {
		await setPreference('wporgHandle', null);
		return { ok: true, handle: null };
	}

	const parsed = parseHandle(ref);
	if (!parsed.ok) return { ok: false, error: parsed.error };

	await setPreference('wporgHandle', parsed.handle);
	return { ok: true, handle: parsed.handle };
});

ipcMain.handle('provenance:set-event', async (_e, ref) => {
	if (typeof ref === 'string' && ref.trim() === '') {
		await setPreference('contributionEvent', null);
		return { ok: true, event: null };
	}

	const parsed = parseEventName(ref);
	if (!parsed.ok) return { ok: false, error: parsed.error };

	await setPreference('contributionEvent', parsed.name);
	return { ok: true, event: parsed.name };
});

// --- The app's settings (#559) ---
//
// Beside the two fields above, under the same `preferences`, and for the same
// reason: app-wide. What each setting is and what it accepts is settings.cjs's;
// what is here is the store, and what the disk is asked.

// Whether a path is a folder, asked before the pure check and not inside it:
// a folder on a network drive that has gone can take the whole of its
// timeout to answer, and the main process is not held for it.
async function isDirectory(target) {
	try {
		return (await fs.promises.stat(target)).isDirectory();
	} catch {
		return false;
	}
}

ipcMain.handle('settings:get', async () => {
	const s = await getStore();
	return { ok: true, settings: readSettings(s.get('preferences')) };
});

// One setting at a time, and the answer is all of them as they then stand: the
// window holds the whole and replaces it, so what it shows is what was
// written and not what it sent.
ipcMain.handle('settings:set', async (_e, key, value) => {
	// The disk is asked only about a full path for a setting there is: what
	// the pure check would ask, and nothing a key that is not a setting sends.
	const directory = Object.hasOwn(SETTINGS, key) && typeof value === 'string' && path.isAbsolute(value) && await isDirectory(value);
	const known = await languages();
	const accepted = acceptSetting(key, value, {
		isAbsolute: path.isAbsolute,
		isDirectory: () => directory,
		isLanguage: (tag) => known.some((language) => language.tag === tag),
		isPhpVersion: (version) => phpVersions().includes(version),
		isEditor: (id) => editorCandidates({ platform: process.platform }).some((candidate) => candidate.id === id)
	});
	if (!accepted.ok) return { ok: false, error: accepted.error };
	await setPreference(key, accepted.value);
	const s = await getStore();
	const settings = readSettings(s.get('preferences'));
	// The theme applies at once (#560): Electron tells the page, and the
	// window's own colour is set here rather than left to Electron's
	// `updated`, which is not promised for a change to 'system'.
	if (THEME_KEYS.includes(key)) applyTheme(settings);
	return { ok: true, settings };
});

// The fallback that needs no configuration at all — see site-registry.js for why
// it is behind the same boundary as `sites:delete`.
//
// With `relPath`, a file of the site is selected in its folder instead (#669),
// behind the same boundary and then the one editor-launch puts on a file:
// inside the site, links followed, and there. `showItemInFolder` does nothing
// at all for a path that is not there, which would be a link that did nothing.
ipcMain.handle('dir:show', async (_e, sitePath, relPath = null) => {
	const s = await getStore();
	let refused = null;
	const result = await revealRegisteredSite(sitePath, {
		sites: s.get('sites'),
		pending: setupTracker.paths(),
		reveal: async (target) => {
			if (relPath === null) return shell.openPath(target);
			const { file, error } = await existingSiteFile(target, relPath, editorLaunchDeps());
			if (error) {
				refused = { ok: false, reason: REVEAL_REASONS.UNREADABLE_FILE, error };
			} else if (!file) {
				refused = { ok: false, reason: REVEAL_REASONS.MISSING_FILE };
			} else {
				shell.showItemInFolder(file);
				return '';
			}
			logEvent('sites', `refused to reveal ${describeRefused(relPath)} — ${refused.reason}${error ? ` (${error})` : ''}`);
			return refused.reason;
		},
		onRefused: (description) => logEvent('sites', `refused to reveal ${description} — not a registered site`)
	});
	return refused || result;
});

// What the terminal says when npm has exited but something it started still
// holds its output: one sentence per platform, and per whether a signal ended
// it, since Windows lets that process run on and elsewhere it is ended.
function npmLetGoLine(code, signal) {
	if (process.platform === 'win32') {
		if (signal) {
			// translators: 1: the code npm exited with. 2: the signal that ended it, such as SIGTERM.
			return sprintf(__('npm exited with code %1$s (signal %2$s), but something it started is still running and holding its output. Letting go; that process runs on until it finishes on its own.'), code, signal);
		}
		// translators: %s: the code npm exited with.
		return sprintf(__('npm exited with code %s, but something it started is still running and holding its output. Letting go; that process runs on until it finishes on its own.'), code);
	}
	if (signal) {
		// translators: 1: the code npm exited with. 2: the signal that ended it, such as SIGTERM.
		return sprintf(__('npm exited with code %1$s (signal %2$s), but something it started is still running and holding its output. Letting go and ending it.'), code, signal);
	}
	// translators: %s: the code npm exited with.
	return sprintf(__('npm exited with code %s, but something it started is still running and holding its output. Letting go and ending it.'), code);
}

// A function, so that it is said in the locale applied at startup.
const engineRetryNotice = () => `\n⚠ ${__('This site requires a newer Node.js than this app bundles.')}\n  ${__('Retrying with engine checks relaxed…')}\n\n`;

// Spawns an npm runner, and if it fails specifically because a dependency
// demands a newer Node than Electron bundles, retries once with engine checks
// relaxed. The first failure's output still reaches the log, so the real reason
// stays visible instead of being silently papered over.
//
// Two independent knobs, and each command uses exactly one of them:
//
// `retryOnEngineMismatch` (npm:install) runs strict first and retries relaxed.
// Scripts (build, grunt, …) must not do this: they can fail partway through
// with side effects already on disk, and npm prints EBADENGINE as a mere
// warning when engine-strict is off — so a warning followed by an unrelated
// non-zero exit would wrongly restart a half-finished script. An install, by
// contrast, is idempotent to re-run.
//
// `relaxEnginesFromStart` (npm:run-script) is the opposite trade and is safe
// for exactly that reason: nothing is ever restarted, engine checks are simply
// off from the first process onward. Scripts need it because they spawn nested
// installs that inherit this environment — wordpress-develop's Gruntfile calls
// install-changed at load time, which execSync's its own `npm install` (#54).
function runNpmWithEngineRetry({ runnerPath, args, cwd, onLog, onDone, register, logScope, retryOnEngineMismatch = false, relaxEnginesFromStart = false }) {
	// `initial` is the first start, the one that happens inside the IPC handler
	// before it has returned a run id. Nothing is listening on the log and done
	// channels yet — the renderer subscribes after the invoke resolves (#43) —
	// so a failure there is thrown for the handler to reject with, and reaches
	// the contributor through the caller's own catch. A retry's failure happens
	// later, with the listeners in place, and streams as usual.
	const start = (relaxEngines, initial = false) => {
		// Logged before the spawn: a child that fails to start at all (EPERM on
		// Windows) produces no output, so without this the log would show nothing
		// where the failure was.
		logEvent(logScope, `spawn ${path.basename(runnerPath)} ${args.join(' ')} in ${cwd}${relaxEngines ? ' (relaxed engines)' : ''}`);
		let child;
		try {
			child = spawnRunner(runnerPath, args, {
				cwd,
				extraEnv: relaxEngines ? RELAXED_ENGINES_ENV : {}
			});
		} catch (err) {
			// Synchronous, unlike a spawn failure: the shim directory refused to
			// hand out shims without the compat preload (#275).
			logError(logScope, `could not start: ${String(err)}`);
			if (initial) throw err;
			logEvent(logScope, 'never started; shims not written');
			// translators: %s: why npm could not be started.
			onLog('stderr', `\n${sprintf(__('Failed to start: %s'), err && err.message ? err.message : String(err))}\n`);
			setTimeout(() => onDone(null), 0);
			return;
		}
		register(child);

		const detector = createEngineMismatchDetector();
		const forward = (stream, type) => {
			stream.on('data', (data) => {
				const text = data.toString();
				if (retryOnEngineMismatch && !relaxEngines) detector.push(text);
				logChildOutput(logScope, type, text);
				onLog(type, text);
			});
		};
		forward(child.stdout, 'stdout');
		forward(child.stderr, 'stderr');

		// 'error' and 'close' are independent events, and Node documents that the
		// exit events "may or may not" follow a spawn failure. In practice close
		// does arrive (verified on Electron's Node 20: error, then close with code
		// -2), so the normal path below is left to win — it is the one that knows
		// about the engines retry. This only settles the request when close
		// genuinely never comes, which would otherwise leave the caller waiting
		// forever and the child registry never cleaned up.
		let settled = false;
		// The single exit point, so the caller is told exactly once no matter which
		// event gets there first.
		const settle = (code) => {
			if (settled) return;
			settled = true;
			onDone(code);
		};

		child.on('error', (err) => {
			logError(logScope, `spawn failed: ${String(err)}`);
			// Also surfaced in the app's terminal: the log file explains a failure
			// after the fact, but the person who just clicked the button needs to
			// see that the run never started.
			onLog('stderr', `\n${sprintf(
				// translators: %s: why npm could not be started.
				__('Failed to start: %s'),
				err && err.message ? err.message : String(err)
			)}\n`);
			// Deferred by a turn so that close — which knows about the engines
			// retry — wins whenever it does arrive. A spawn failure is the very
			// case this logging exists to expose, so it must not also become a
			// silent hang with the request never settled.
			setTimeout(() => {
				if (settled) return;
				flushChildOutput(logScope);
				logEvent(logScope, 'never started; no exit reported');
				settle(null);
			}, 0);
		});

		// `close` is the event the run settles on, and it waits for the stdio
		// pipes. A descendant that outlives npm keeps them open — wp-build after
		// its cmd.exe was closed by hand (#497) — so npm has exited, the step is
		// still IN PROGRESS, and the terminal keeps receiving the orphan's output
		// (#498). Mirror of the Stop escalation (#479) on the natural-exit path:
		// three seconds after `exit` with no `close`, force the group by pid on
		// POSIX, where the detached group outlives its leader and the orphan
		// goes with it, and destroy the pipes, which is what makes Node emit
		// `close` with the exit code npm gave. The close handler then settles as
		// usual, so the engines-retry decision stays in one place; whatever the
		// orphan writes afterwards goes with the stream. Not forced on Windows,
		// for the reason npm:kill gives: the pid is certainly dead by now, a
		// `taskkill /T` on it reaches nothing of the orphan (its parent chain
		// is gone) and could land on a reissued pid; there the orphan runs on
		// until it finishes, and the terminal line says so.
		let letGo = null;
		child.once('exit', (code, signal) => {
			letGo = setTimeout(() => {
				if (settled) return;
				const exit = `code ${code}${signal ? ` (signal ${signal})` : ''}`;
				logEvent(logScope, `exited with ${exit} but a descendant still holds its output; letting go`);
				onLog('stderr', `\n${npmLetGoLine(code, signal)}\n`);
				// Group only: the leader is dead (this is its exit), so a group that
				// is gone too leaves nothing to kill and a pid that may be reissued.
				if (process.platform !== 'win32') killTreeByPid(child.pid, 'SIGKILL', { groupOnly: true });
				for (const stream of [child.stdout, child.stderr, child.stdin]) {
					if (stream && typeof stream.destroy === 'function') stream.destroy();
				}
			}, 3000);
		});

		child.on('close', (code, signal) => {
			if (letGo) clearTimeout(letGo);
			flushChildOutput(logScope);
			logEvent(logScope, `exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
			// `!settled` guards the case where the error path got there first: the
			// caller has already been told the run finished, so starting a second
			// attempt behind its back would report output for a run it considers
			// over.
			const retry = !settled && retryOnEngineMismatch && shouldRetryWithRelaxedEngines({
				code,
				signal,
				sawEngineMismatch: detector.found,
				alreadyRelaxed: relaxEngines,
				cancelled: cancelledChildren.has(child)
			});
			if (retry) {
				onLog('stdout', engineRetryNotice());
				start(true);
				return;
			}
			settle(code);
		});
	};
	start(relaxEnginesFromStart, true);
}

ipcMain.handle('npm:install', async (event, directoryPath) => {
	if (!directoryPath) throw new Error('directoryPath is required');

	const installId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;

	runNpmWithEngineRetry({
		runnerPath: path.join(__dirname, 'install-runner.js'),
		args: [directoryPath],
		cwd: directoryPath,
		// Suffixed with the correlation id so two installs running at once stay
		// distinguishable in the log instead of interleaving.
		logScope: `install#${installId.slice(-4)}`,
		retryOnEngineMismatch: true,
		register: (child) => {
			runningInstalls[installId] = child;
			installIdByDirectory[directoryPath] = installId;
			trackDirectoryChild(directoryPath, child);
		},
		onLog: (type, data) => {
			event.sender.send('npm:install:log', { installId, type, data });
		},
		onDone: async (code) => {
			// Recorded before the done event so the renderer's status reload
			// sees the outcome. node_modules existing is not evidence the
			// install succeeded (#42); this flag is what site:status reports
			// so a failed install's partial node_modules doesn't read as a
			// completed setup step. Sites that predate the flag read as not
			// failed, which matches the old behaviour.
			try {
				const s = await getStore();
				const meta = s.get('siteMeta') || {};
				meta[directoryPath] = { ...(meta[directoryPath] || {}), installFailed: code !== 0 };
				s.set('siteMeta', meta);
			} catch {}
			event.sender.send('npm:install:done', { installId, code });
			untrackDirectoryChild(directoryPath, runningInstalls[installId]);
			delete runningInstalls[installId];
			// Guarded on identity: a second install for the same directory has
			// already claimed the slot, and clearing it blind would leave that
			// one unkillable.
			if (installIdByDirectory[directoryPath] === installId) {
				delete installIdByDirectory[directoryPath];
			}
		}
	});

	return { installId };
});

ipcMain.handle('npm:run-script', async (event, directoryPath, scriptName, scriptArgs = []) => {
	if (!directoryPath) throw new Error('directoryPath is required');
	if (!scriptName) throw new Error('scriptName is required');

	const runId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;

	runNpmWithEngineRetry({
		runnerPath: path.join(__dirname, 'script-runner.js'),
		args: [directoryPath, scriptName, ...scriptArgs],
		cwd: directoryPath,
		logScope: `${scriptName}#${runId.slice(-4)}`,
		// Baseline-relax rather than retry — see runNpmWithEngineRetry. Without
		// this the nested `npm install` a build task spawns fails with EBADENGINE
		// before grunt even starts (#54).
		relaxEnginesFromStart: true,
		register: (child) => {
			runningScripts[runId] = child;
			scriptByRunId[runId] = { directoryPath, scriptName, scriptArgs };
			runIdByDirectory[directoryPath] = runId;
			trackDirectoryChild(directoryPath, child);
		},
		onLog: (type, data) => {
			event.sender.send('npm:run-script:log', { runId, type, data });
		},
		onDone: async (code) => {
			// The build's counterpart to installFailed, recorded before the done
			// event for the same reason (#503): build/'s marker file is written
			// part-way through, so a build that failed late reads as complete
			// unless its outcome outlives the session.
			if (scriptName === 'build') {
				try { await mergeSiteMeta(directoryPath, { buildFailed: code !== 0 }); } catch (e) {
					logError('npm', `could not record how the build in ${directoryPath} ended (code ${code}): ${String(e && e.message ? e.message : e)}`);
				}
			}
			event.sender.send('npm:run-script:done', { runId, code });
			untrackDirectoryChild(directoryPath, runningScripts[runId]);
			delete runningScripts[runId];
			delete scriptByRunId[runId];
			if (runIdByDirectory[directoryPath] === runId) {
				delete runIdByDirectory[directoryPath];
			}
		}
	});

	return { runId };
});

ipcMain.handle('npm:kill', async (_event, { runId, directoryPath }) => {
	let child;
	if (runId && runningScripts[runId]) {
		child = runningScripts[runId];
	} else if (directoryPath && runIdByDirectory[directoryPath]) {
		const id = runIdByDirectory[directoryPath];
		child = runningScripts[id];
	}
	// An install is the other thing a directory can be busy with, and until this
	// fallback existed it was unstoppable: Stop resolved nothing, returned "No
	// running script", and the install ran to completion regardless. Checked
	// after the scripts because a runId can only ever mean a script, and the two
	// never run for the same directory at once.
	if (!child && directoryPath && installIdByDirectory[directoryPath]) {
		child = runningInstalls[installIdByDirectory[directoryPath]];
	}
	if (!child) return { ok: false, error: 'No running script' };
	try {
		// Also what stops `runNpmWithEngineRetry` respawning an install that a
		// cancel pushed into a non-zero exit — it reads this set to tell a real
		// engine mismatch from a stop.
		cancelledChildren.add(child);
		// A script is a tree — runner -> npm -> shell -> grunt — and child.kill()
		// signals only the first link, so stopping a build left the rest of it
		// running (#83, #146). An install is the same shape: runner -> npm.
		const attempted = killChildTree(child);
		// Last resort for a tree that ignores SIGTERM: the same group signal,
		// forced, by pid. It used to be a kill of the direct child, and the
		// runner dying took the pipes with it but not a descendant that had
		// chosen to sit through the first signal (Gutenberg's native `tsc
		// --build`, #251); and by the time the timer fires the runner has
		// usually died of the first signal, so a check on the ChildProcess
		// would say "nothing to do" about a tree that is still there. `close`
		// is what says the tree is gone (the pipes are), and stands this down.
		// Armed only when the polite signal was actually sent: a child that had
		// already closed when Stop landed has no tree left, and its pid may be
		// someone else's three seconds on. Not on Windows either, where the
		// first step is already a forced `taskkill` of the tree.
		if (attempted && process.platform !== 'win32') {
			const pid = child.pid;
			const escalation = setTimeout(() => { killTreeByPid(pid, 'SIGKILL'); }, 3000);
			child.once('close', () => clearTimeout(escalation));
		}
		return { ok: true };
	} catch (e) {
		return { ok: false, error: String(e) };
	}
});

// Servers for several sites can run at once, and two sites can share a folder
// name under different parents. The log's line buffers are keyed by scope, so a
// bare basename would let two servers' partial lines interleave into corrupted
// ones. The path hash disambiguates without putting an absolute path on every
// line; the full path is logged once at spawn.
function playgroundLogScope(sitePath) {
	const suffix = crypto.createHash('sha1').update(String(sitePath)).digest('hex').slice(0, 4);
	return `playground:${path.basename(sitePath)}#${suffix}`;
}

// Starts that have not spawned their server yet, by site, so that a stop
// that comes while one still reads the store can cancel it (#723): nothing
// else would, and the server would start with nothing in the window to stop
// it.
const playgroundStarts = {};

ipcMain.handle('playground:start', async (event, sitePath) => {
	const start = { cancelled: false };
	playgroundStarts[sitePath] = start;
	// Ensure a per-site SMTP server is running alongside the dev server and get its port
	const smtp = await ensureSmtpServerForSite(sitePath).catch(() => null);
	if (playgroundServers[sitePath]?.child) {
		delete playgroundStarts[sitePath];
		const { url, xdebug, xdebugHeldBy } = playgroundServers[sitePath];
		return { ok: true, url, xdebug, ...(xdebugHeldBy ? { xdebugHeldBy } : {}) };
	}
	// How the site is served is the target's (#251). Core's build/ is a whole
	// WordPress, mounted as the docroot; a Gutenberg checkout is a plugin,
	// mounted into the stock WordPress Playground installs. The runner turns
	// the config into Playground options (playground-plan.cjs); the store is
	// read here, once, and the map below keys on sitePath as before, so
	// playground:stop and the quit sweep are untouched.
	const serve = projectTypeForSite(await readSiteMeta(sitePath)).serve;
	// The PHP version and the debug flags the settings hold (#559), read at
	// each start so a change applies to the next. A version the bundled
	// Playground no longer has, after a bump, is passed over for the fallback.
	const logScope = playgroundLogScope(sitePath);
	// eslint-disable-next-line @wordpress/no-unused-vars-before-return -- this read is the start's last await, and the cancel check below has to come after it.
	const settings = readSettings((await getStore()).get('preferences'));
	// Stopped before it got here: nothing to spawn.
	if (playgroundStarts[sitePath] === start) delete playgroundStarts[sitePath];
	if (start.cancelled) {
		logEvent(logScope, 'start cancelled before the server was spawned');
		await stopSmtpServerForSite(sitePath).catch(() => {});
		return { ok: false, cancelled: true };
	}
	const isPluginMount = serve.strategy === 'plugin-mount';
	const buildDir = path.join(sitePath, 'build');
	const phpVersion = phpVersions().includes(settings.phpVersion) ? settings.phpVersion : SETTINGS.phpVersion.fallback;
	if (phpVersion !== settings.phpVersion) {
		logEvent(logScope, `PHP ${settings.phpVersion} is set but this build does not have it; starting on PHP ${phpVersion}`);
	}
	// Every server sends Xdebug to the same port, and an editor cannot tell
	// two apart, so one running server has it at a time (#723): a site started
	// while another's server has it, even one still starting, starts without
	// it, and the window is told whose it is. Read after the last await here,
	// so two starts at once cannot both take it.
	const xdebugHeldBy = settings.xdebug
		? Object.keys(playgroundServers).find((other) => other !== sitePath && playgroundServers[other]?.child && playgroundServers[other].xdebug) || null
		: null;
	const serveConfig = {
		...(isPluginMount
			? { strategy: 'plugin-mount', pluginDir: sitePath, pluginSlug: serve.pluginSlug }
			: { strategy: 'docroot', docroot: buildDir }),
		phpVersion,
		debug: { wpDebug: settings.wpDebug, scriptDebug: settings.scriptDebug },
		xdebug: settings.xdebug && !xdebugHeldBy
	};
	if (xdebugHeldBy) logEvent(logScope, `Xdebug is set, but the server for ${xdebugHeldBy} has it; starting without it`);
	// What the window is told of Xdebug: whether this server has it, and whose
	// server has it when the setting is on and this one does not.
	const xdebugReport = { xdebug: serveConfig.xdebug, ...(xdebugHeldBy ? { xdebugHeldBy } : {}) };
	const serveCwd = isPluginMount ? sitePath : buildDir;
	const runnerPath = path.join(__dirname, 'server-runner.js');
	logEvent(logScope, `starting ${serve.strategy} server for ${serveCwd} on PHP ${phpVersion}, WP_DEBUG ${settings.wpDebug ? 'on' : 'off'}, SCRIPT_DEBUG ${settings.scriptDebug ? 'on' : 'off'}, Xdebug ${serveConfig.xdebug ? 'on' : 'off'} (smtp port ${(smtp && smtp.port) ? smtp.port : 25})`);
	const child = spawnRunner(runnerPath, [JSON.stringify(serveConfig)], {
		cwd: serveCwd,
		extraEnv: {
			// Provide SMTP settings to the server runner so it can configure WP constants
			WP_MAIL_SMTP_HOST: '127.0.0.1',
			WP_MAIL_SMTP_PORT: String((smtp && smtp.port) ? smtp.port : 25),
			WP_MAIL_SMTP_AUTH: 'false',
			WP_MAIL_SMTP_SECURE: '',
			WP_MAIL_SMTP_USER: '',
			WP_MAIL_SMTP_PASS: ''
		}
	});
	// What the server started with, which the window shows rather than the
	// setting: a change to the setting applies at the next start (#723).
	playgroundServers[sitePath] = { child, ...xdebugReport };
	let resolved = false;
	let pendingResolve = null;
	let timeoutId = null;
	child.stdout.setEncoding('utf8');
	child.stderr.setEncoding('utf8');
	child.stdout.on('data', (data) => {
		const text = String(data);
		logChildOutput(logScope, 'stdout', text);
		event.sender.send('playground:log', { sitePath, type: 'stdout', data: text });
		const match = text.match(/SERVER_URL:(.*)/);
		if (match && !resolved) {
			resolved = true;
			playgroundServers[sitePath].url = match[1].trim();
			logEvent(logScope, `server ready at ${playgroundServers[sitePath].url}`);
			event.sender.send('playground:url', { sitePath, url: playgroundServers[sitePath].url, ...xdebugReport });
			if (typeof pendingResolve === 'function') {
				clearTimeout(timeoutId);
				pendingResolve({ ok: true, url: playgroundServers[sitePath].url, ...xdebugReport });
				pendingResolve = null;
			}
		}
	});
	child.stderr.on('data', (data) => {
		logChildOutput(logScope, 'stderr', String(data));
		event.sender.send('playground:log', { sitePath, type: 'stderr', data: String(data) });
	});
	child.on('error', (err) => {
		logError(logScope, `spawn failed: ${String(err)}`);
		event.sender.send('playground:log', { sitePath, type: 'stderr', data: String(err) + '\n' });
	});
	// `signal` is logged as well as `code`: a killed process reports a null code,
	// and "exited with code null" tells a reader nothing about why it stopped.
	child.on('close', (code, signal) => {
		flushChildOutput(logScope);
		logEvent(logScope, `server exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
		delete playgroundServers[sitePath];
		// A server that dies before reporting its URL must fail the start request
		// now, not at the 120s timeout: the stale resolution would arrive while a
		// restarted session is still starting and the renderer's failure handling
		// would tear down the wrong session (#82). The web-server variant below
		// settles on close the same way.
		if (typeof pendingResolve === 'function') {
			clearTimeout(timeoutId);
			let error;
			if (signal) {
				// translators: 1: the code the server exited with. 2: the signal that ended it, such as SIGTERM.
				error = sprintf(__('Server exited with code %1$s (signal %2$s) before reporting a URL'), code, signal);
			} else {
				// translators: %s: the code the server exited with.
				error = sprintf(__('Server exited with code %s before reporting a URL'), code);
			}
			pendingResolve({ ok: false, error });
			pendingResolve = null;
		}
		event.sender.send('playground:stopped', { sitePath, code });
		// Stop WP debug tail if running
		stopWpDebugTail(sitePath);
		// Stop SMTP server
		stopSmtpServerForSite(sitePath);
	});

	// The server must report SERVER_URL within this window or the start has
	// failed. Generous on purpose: booting WASM PHP on a slow Windows VM can
	// legitimately take tens of seconds, and cutting off a slow-but-healthy
	// boot would be worse than the wait. What this converts is "hangs forever"
	// into "fails loudly" (issue #73): on expiry the child is killed — which
	// fires the close handler and the playground:stopped event — and the
	// renderer surfaces the returned error.
	//
	// With Xdebug, Playground's own requests while the server starts connect
	// to the editor as well, so a contributor paused on a breakpoint there has
	// a server that is waiting, not hung (#723), so it has longer. The window
	// can cancel a start, so the limit is only for a start nobody cancels.
	const START_TIMEOUT_MS = serveConfig.xdebug ? 15 * 60 * 1000 : 120000;
	return new Promise((resolve) => {
		pendingResolve = resolve;
		timeoutId = setTimeout(() => {
			if (!resolved && typeof pendingResolve === 'function') {
				logError(logScope, `server did not report a URL within ${START_TIMEOUT_MS / 1000}s; killing it`);
				// The tree, not the runner alone: a server that hung on the way up
				// still has its worker underneath it.
				killChildTree(child);
				const seconds = START_TIMEOUT_MS / 1000;
				// translators: %d: how many seconds the server was given to start.
				pendingResolve({ ok: false, error: sprintf(_n('Server did not start within %d second', 'Server did not start within %d seconds', seconds), seconds) });
				pendingResolve = null;
			}
		}, START_TIMEOUT_MS);
	});
});

ipcMain.handle('playground:stop', async (_event, sitePath) => {
	const server = playgroundServers[sitePath];
	if (!server?.child) {
		// A start that has not spawned yet stops itself when it gets there.
		if (playgroundStarts[sitePath]) playgroundStarts[sitePath].cancelled = true;
		return { ok: true };
	}
	try {
		// The runner spawns the PHP-WASM server under it, so the same tree kill the
		// quit sweep uses (#83) is what actually stops the site (#146).
		killChildTree(server.child);
		await stopSmtpServerForSite(sitePath);
		return { ok: true };
	} catch (e) {
		return { ok: false, error: String(e) };
	}
});

// --- Global Playground web server (serves local-playground-web) ---
// A single global server, so unlike the per-site ones its log scope is constant.
const WEB_LOG_SCOPE = 'playground-web';

ipcMain.handle('playground-web:available', async () => {
    const webDirCandidates = [
        path.join(app.getAppPath(), 'local-playground-web'),
        path.join(__dirname, '..', 'local-playground-web')
    ];
    for (const p of webDirCandidates) {
        try { if (fs.existsSync(p)) return true; } catch {}
    }
    return false;
});

ipcMain.handle('playground-web:start', async () => {
    if (playgroundWebServer?.child) {
        return { ok: true, url: playgroundWebServer.url || 'http://127.0.0.1:39372/' };
    }

    // If something is already listening on the desired port, treat it as started
    const expectedUrl = 'http://127.0.0.1:39372/';
    const reachable = await new Promise((resolve) => {
        try {
            const req = nodeHttp.get(expectedUrl, () => { try { req.destroy(); } catch {}; resolve(true); });
            req.on('error', () => { try { req.destroy(); } catch {}; resolve(false); });
            req.setTimeout(1000, () => { try { req.destroy(); } catch {}; resolve(false); });
        } catch { resolve(false); }
    });
    if (reachable) {
        broadcastToAll('playground-web:url', { url: expectedUrl });
        return { ok: true, url: expectedUrl };
    }

    const webDirCandidates = [
        path.join(app.getAppPath(), 'local-playground-web'),
        path.join(__dirname, '..', 'local-playground-web')
    ];
    const webDir = webDirCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (!webDir) {
        // translators: %s: the name of the folder the web server serves, local-playground-web.
        return { ok: false, error: sprintf(__('%s directory not found.'), 'local-playground-web') };
    }

    const runnerPath = path.join(__dirname, 'playground-web-runner.js');
    logEvent(WEB_LOG_SCOPE, `starting web server for ${webDir} on port 39372`);
    const child = spawnRunner(runnerPath, [webDir, '39372'], { cwd: webDir });
    playgroundWebServer = { child };

    let resolved = false;
    let pendingResolve = null;
    let timeoutId = null;
    let probeIntervalId = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (data) => {
        const text = String(data);
        logChildOutput(WEB_LOG_SCOPE, 'stdout', text);
        try { broadcastToAll('playground-web:log', { type: 'stdout', data: text }); } catch {}
        const match = text.match(/WEB_SERVER_URL:(.*)/);
        if (match && !resolved) {
            resolved = true;
            playgroundWebServer.url = match[1].trim();
            logEvent(WEB_LOG_SCOPE, `web server ready at ${playgroundWebServer.url}`);
            broadcastToAll('playground-web:url', { url: playgroundWebServer.url });
            if (typeof pendingResolve === 'function') {
                clearTimeout(timeoutId);
                if (probeIntervalId) clearInterval(probeIntervalId);
                pendingResolve({ ok: true, url: playgroundWebServer.url });
                pendingResolve = null;
            }
        }
    });
    child.stderr.on('data', (data) => {
        logChildOutput(WEB_LOG_SCOPE, 'stderr', String(data));
        try { broadcastToAll('playground-web:log', { type: 'stderr', data: String(data) }); } catch {}
    });
    child.on('error', (err) => {
        logError(WEB_LOG_SCOPE, `spawn failed: ${String(err)}`);
        try { broadcastToAll('playground-web:log', { type: 'stderr', data: String(err) + '\n' }); } catch {}
    });
    child.on('close', (code, signal) => {
        flushChildOutput(WEB_LOG_SCOPE);
        logEvent(WEB_LOG_SCOPE, `web server exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
        const stillPending = !resolved && typeof pendingResolve === 'function';
        playgroundWebServer = null;
        if (stillPending) {
            clearTimeout(timeoutId);
            if (probeIntervalId) clearInterval(probeIntervalId);
            try { pendingResolve({ ok: false, error: __('Server exited before becoming ready') }); } catch {}
            pendingResolve = null;
        }
        broadcastToAll('playground-web:stopped', { code });
    });

    return new Promise((resolve) => {
        pendingResolve = resolve;
        // Fallback readiness probe if CLI output is not captured
        const probe = () => {
            try {
                const req = nodeHttp.get(expectedUrl, () => {
                    try { req.destroy(); } catch {}
                    if (!resolved) {
                        resolved = true;
                        playgroundWebServer.url = expectedUrl;
                        broadcastToAll('playground-web:url', { url: expectedUrl });
                        if (typeof pendingResolve === 'function') {
                            clearTimeout(timeoutId);
                            if (probeIntervalId) clearInterval(probeIntervalId);
                            pendingResolve({ ok: true, url: expectedUrl });
                            pendingResolve = null;
                        }
                    }
                });
                req.on('error', () => { try { req.destroy(); } catch {} });
                req.setTimeout(1500, () => { try { req.destroy(); } catch {} });
            } catch {}
        };
        probeIntervalId = setInterval(probe, 600);
        timeoutId = setTimeout(() => {
            if (!resolved && typeof pendingResolve === 'function') {
                pendingResolve({ ok: false, error: __('Timed out starting web server') });
                pendingResolve = null;
            }
            if (probeIntervalId) clearInterval(probeIntervalId);
        }, 20000);
    });
});

ipcMain.handle('playground-web:stop', async () => {
    if (!playgroundWebServer?.child) return { ok: true };
    try {
        killChildTree(playgroundWebServer.child);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// --- SMTP IPC ---
ipcMain.handle('smtp:get', async (_e, sitePath) => {
    const emails = await getSiteEmails(sitePath);
    const srv = smtpServers[sitePath];
    const s = await getStore();
    const meta = s.get('siteMeta') || {};
    const port = srv?.port || meta?.[sitePath]?.smtpPort || 0;
    // Return sorted by sentAt desc
    const sorted = [...emails].sort((a, b) => new Date(b.sentAt || b.date || 0) - new Date(a.sentAt || a.date || 0));
    return { port, emails: sorted };
});

ipcMain.handle('smtp:clear', async (_e, sitePath) => {
    await saveSiteEmails(sitePath, []);
    return true;
});

ipcMain.handle('smtp:start', async (_e, sitePath) => {
    try {
        const { port } = await ensureSmtpServerForSite(sitePath);
        return { ok: true, port };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

ipcMain.handle('smtp:stop', async (_e, sitePath) => {
    try {
        await stopSmtpServerForSite(sitePath);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: String(e) };
    }
});

// --- WordPress debug.log tailing ---

// Written into the stream between the backlog replayed on attach and the lines
// this run produces. Distinguishable from a WordPress entry, which always opens
// with a bracketed timestamp.
const WP_DEBUG_SESSION_MARKER = '—— tail attached; everything above is from an earlier run ——';

// Where WordPress writes it, for the three things that need to agree on it: the
// tail, the Clear button and Show in folder. Composed here rather than in the
// renderer, which would have to concatenate with '/' and be wrong on Windows.
//
// Under `build/`, not `src/`, because `build/` is what Playground serves — the
// asymmetry worth naming, since a contributor editing src/wp-content/themes/…
// will look for their log next to the file they just edited.
function wpDebugLogPath(sitePath) {
	return path.join(sitePath, 'build', 'wp-content', 'debug.log');
}

function startWpDebugTail(sitePath, webContents) {
	if (wpDebugWatchers[sitePath]?.fileWatcher || wpDebugWatchers[sitePath]?.dirWatcher) {
		return true;
	}
	const filePath = wpDebugLogPath(sitePath);
	const wpContentDir = path.dirname(filePath);
	wpDebugWatchers[sitePath] = { filePath, lastSize: 0 };
	const state = wpDebugWatchers[sitePath];

	// `backlog` says the lines are not news: what the file already held when
	// the tail started, and the app's own line that marks where that ends.
	// The panel shows them like any others and does not count them as unseen.
	// The tail is started before the server is (use-dev-server.jsx), so what
	// the file holds then is what earlier runs left.
	function send(data, backlog = false) {
		webContents.send('wp:debug-log:data', { sitePath, data, backlog });
	}

	// `fromBefore` is true for the one attempt made as the tail starts: a file
	// found then was left by earlier runs. One that appears later, or comes
	// back after being removed, was written while this run was being watched:
	// its lines are news, and nothing is said under them about earlier runs.
	function attachFileWatcher(fromBefore = false) {
		try {
			const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
			if (!stat) return false;
			// A file found again after a 'rename' is taken for the one the tail
			// was reading, carried on from where it stopped, until its size says
			// otherwise: an editor saving debug.log writes a new file at the old
			// path, and replaying that would show every line a second time and
			// count them all as unseen. With no offset — the first attach, a file
			// that was gone when the app looked (watchForFile), or one that was
			// empty or cleared — the file is new and read whole, up to the cap.
			const plan = state.lastSize > 0 ? planTailRead(state.lastSize, stat.size) : planInitialRead(stat.size);
			state.lastSize = plan.lastSize;
			if (plan.read) {
				const rs = fs.createReadStream(filePath, plan.read);
				rs.on('data', (chunk) => send(chunk.toString(), fromBefore));
				// The file outlives the dev server, so what was just replayed is
				// whatever previous runs left behind — with WordPress's own
				// timestamps on it, which is exactly what makes it read as
				// something that happened just now. The marker is the app saying
				// where the backlog ends.
				if (fromBefore) rs.on('end', () => send(`${WP_DEBUG_SESSION_MARKER}\n`, true));
			}
			state.fileWatcher = fs.watch(filePath, (evt) => {
				// 'rename' is the file being replaced or removed under the
				// watcher, which stays bound to the old inode and would never
				// fire again. Re-attaching is what keeps the panel alive across a
				// `grunt clean`, a manual delete or an editor's save.
				if (evt === 'rename') { reattachAfterLoss(); return; }
				if (evt !== 'change') return;
				try {
					// Including the case the panel's Clear button creates: a file
					// that shrank has to be re-read from the start, not from the
					// old offset. See log-tail.js.
					const next = planTailRead(state.lastSize, fs.statSync(filePath).size);
					state.lastSize = next.lastSize;
					if (next.read) {
						const rs2 = fs.createReadStream(filePath, next.read);
						rs2.on('data', (chunk) => send(chunk.toString()));
					}
				} catch {}
			});
			return true;
		} catch {
			return false;
		}
	}

	// Watch the directory for the file appearing. Used both before it exists at
	// all — the common case, since nothing writes it until WordPress logs
	// something — and again if it is later removed.
	function watchForFile(fromBefore = false) {
		if (attachFileWatcher(fromBefore)) return;
		// Not there: whatever appears at the path is a new file, read whole.
		state.lastSize = 0;
		try {
			state.dirWatcher = fs.watch(wpContentDir, () => {
				if (attachFileWatcher() && state.dirWatcher) {
					state.dirWatcher.close();
					state.dirWatcher = undefined;
				}
			});
		} catch {}
	}

	function reattachAfterLoss() {
		try { state.fileWatcher?.close(); } catch {}
		state.fileWatcher = undefined;
		watchForFile();
	}

	watchForFile(true);
	return true;
}

function stopWpDebugTail(sitePath) {
	const state = wpDebugWatchers[sitePath];
	if (!state) return;
	try { state.fileWatcher?.close(); } catch {}
	try { state.dirWatcher?.close(); } catch {}
	delete wpDebugWatchers[sitePath];
}

// Returns the path as well as starting the tail. The panel shows it, because a
// contributor who wants to `tail -f` it in a terminal, open it in an editor or
// attach it to a ticket cannot guess it: the log is under `build/`, while the
// file they were editing when it appeared is under `src/`.
ipcMain.handle('wp-debug:start', async (event, sitePath) => {
	startWpDebugTail(sitePath, event.sender);
	return { ok: true, filePath: wpDebugLogPath(sitePath) };
});

ipcMain.handle('wp-debug:stop', async (_event, sitePath) => {
	stopWpDebugTail(sitePath);
	return true;
});

// Clearing the panel alone would be a promise the app cannot keep: the file
// outlives the dev server, and the tail replays it the next time it attaches, so
// the same lines come straight back. This empties the file the panel is showing.
ipcMain.handle('wp-debug:clear', async (_event, sitePath) => {
	const s = await getStore();
	return clearRegisteredSiteLog(sitePath, {
		sites: s.get('sites'),
		truncate: async (target) => {
			const filePath = wpDebugLogPath(target);
			try {
				// Truncated rather than unlinked: WordPress opens the file per
				// write, but the app's own fs.watch is bound to the inode, and
				// removing it would leave the watcher listening to a file nothing
				// writes to again. The watcher's own truncation branch handles
				// this too — this keeps the two in step without waiting for it.
				await fs.promises.truncate(filePath, 0);
				const state = wpDebugWatchers[target];
				if (state) state.lastSize = 0;
				return { ok: true };
			} catch (e) {
				// Nothing has been logged yet, so there is nothing to clear and
				// nothing went wrong.
				if (e && e.code === 'ENOENT') return { ok: true };
				logError('wp-debug', `could not clear the debug log: ${String(e && e.message ? e.message : e)}`);
				return { ok: false, reason: 'truncate-failed', error: String(e && e.message ? e.message : e) };
			}
		},
		onRefused: (description) => logEvent('sites', `refused to clear the debug log for ${description} — not a registered site`)
	});
});

// Shows the log file in Finder/Explorer. Same boundary and same helper as
// `dir:show` — this reveals a file inside the site rather than the site itself,
// which is the only difference, so the gate is reused rather than reimplemented.
ipcMain.handle('wp-debug:reveal', async (_event, sitePath) => {
	const s = await getStore();
	return revealRegisteredSite(sitePath, {
		sites: s.get('sites'),
		// Resolves to electron's convention: '' for success, a message otherwise.
		// The existence check is the message that matters — showItemInFolder does
		// nothing at all for a path that is not there, which from the contributor's
		// chair is a button that did nothing.
		reveal: async (target) => {
			const filePath = wpDebugLogPath(target);
			try {
				await fs.promises.access(filePath);
			} catch {
				return 'WordPress has not written a debug.log for this site yet.';
			}
			shell.showItemInFolder(filePath);
			return '';
		},
		onRefused: (description) => logEvent('sites', `refused to reveal the debug log for ${description} — not a registered site`)
	});
});
