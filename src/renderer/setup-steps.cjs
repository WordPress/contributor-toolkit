'use strict';

const { __, sprintf } = require('@wordpress/i18n');
const { getProjectType } = require('../project-type.cjs');

/**
 * Derives the done/ready/disabled state of every step in the site setup
 * checklist.
 *
 * Kept as a pure, dependency-free module so it can be unit tested without a
 * DOM: the renderer bundle imports it, `node --test` requires it directly.
 *
 * `isPending` means the `wordpress-develop` clone for this site is still
 * running, so nothing that touches the working tree may be offered yet.
 * `isUpdating` means the trunk-update chain (#94) owns the working tree —
 * its own fetch/checkout step runs before `installing`/`building` are set,
 * so without this flag the checklist's install/build buttons stay clickable
 * during that window and a click races `git.checkout({force: true})`.
 *
 * @param {Object} flags
 */
function computeSetupStepState(flags = {}) {
	const isPending = Boolean(flags.isPending);
	const statusLoading = Boolean(flags.statusLoading);
	const hasNodeModules = Boolean(flags.hasNodeModules);
	const hasBuilt = Boolean(flags.hasBuilt);
	const installing = Boolean(flags.installing);
	const building = Boolean(flags.building);
	const starting = Boolean(flags.starting);
	const installFailed = Boolean(flags.installFailed);
	const buildFailed = Boolean(flags.buildFailed);
	const isUpdating = Boolean(flags.isUpdating);

	// node_modules existing is not evidence the install succeeded: a failed
	// install leaves a partial one behind, and treating that as a completed
	// step disabled the retry and unlocked a build that could not work (#42).
	// The recorded outcome of the last install run overrides existence. So
	// does an install still running: a status refresh mid-install (switching
	// back to the window is enough) sees a half-written node_modules, and
	// read it as done, with the build unlocked over it (#495).
	const installOk = hasNodeModules && !installFailed && !installing;
	// The same for the build: "built" is one marker file, and on Gutenberg
	// that file (block-library's bundle) lands mid-way through npm run build,
	// with later phases still writing build/. A status refresh during the
	// build read the step as done and unlocked the server over a half-written
	// build/ (#502). A build still running overrides the marker, and so does
	// one that failed or was stopped: it may have cleaned build/ and rewritten
	// only part of it, and every build path clears the flag on a later success
	// (main.js records it as each npm run build ends, #503), so a flag still
	// set means the last attempt lost, whatever the marker says, across
	// restarts too.
	const builtOk = hasBuilt && !building && !buildFailed;

	return {
		download: {
			done: !isPending,
			ready: true
		},
		install: {
			done: installOk,
			ready: !isPending,
			// A failed attempt is reported as its own state rather than folded
			// into "not done yet" (#44): the difference between a step nobody
			// has started and one that ran and lost is the whole reason a
			// contributor knows to look at the terminal.
			failed: installFailed && !installing,
			disabled: isPending || statusLoading || installing || installOk || isUpdating
		},
		build: {
			done: builtOk,
			ready: installOk,
			failed: buildFailed && !building,
			disabled: statusLoading || building || !installOk || builtOk || isUpdating
		},
		dev: {
			done: false,
			ready: builtOk,
			disabled: statusLoading || starting || !builtOk || isUpdating
		}
	};
}

/**
 * Walks the checklist and gives every step its status word.
 *
 * The ladder: a finished step is `complete`; a step whose last attempt lost is
 * `failed`; the first unfinished step whose prerequisites are met is `current`;
 * later reachable steps are `pending`; anything still waiting on a prerequisite
 * is `locked`.
 *
 * `failed` outranks `current` so a step that ran and lost keeps the row rather
 * than handing it to whatever comes next — and it does not consume `current`,
 * because the thing to do next is still to retry it.
 *
 * Every one of these states is derived from what is on disk plus the recorded
 * outcome of the last run, never from the position of a chain — which is what
 * lets a site reopened days later, with nothing running, still show the truth.
 *
 * Lived in the renderer as an inline loop until #246; moved here because it is a
 * decision with branches, and those belong in a module by this project's own
 * rule.
 *
 * @param {Array} steps Steps carrying `done`, `ready` and optional `failed`.
 * @return {Array} The same steps, each with a `status`.
 */
function setupStepStatuses(steps = []) {
	let currentCaptured = false;
	return steps.map((step) => {
		let status;
		if (step.done) {
			status = 'complete';
		} else if (step.failed) {
			status = 'failed';
		} else if (!currentCaptured && step.ready) {
			status = 'current';
			currentCaptured = true;
		} else if (step.ready) {
			status = 'pending';
		} else {
			status = 'locked';
		}
		return { ...step, status };
	});
}

/**
 * The status word shown on a checklist step.
 *
 * `current` is the step a contributor should act on next — but being next is
 * not the same as being under way (#257). Its old label, "In progress", read as
 * "the app is already doing this" on a step whose button had not been touched:
 * on a fresh site *Install npm dependencies* announced itself as running while
 * nothing was, so a contributor waited instead of clicking. The distinction the
 * label was missing is `isRunning` — whether the step's own action (the clone,
 * install, build or dev-server start) is actually in flight — which the caller
 * already knows from the flags that drive the buttons. A current step reads
 * "Ready" until that is true, and "In progress" only once it is.
 *
 * Kept here, pure and tested, rather than as a lookup in the component: it is a
 * decision with branches, and those belong in a module by this project's own
 * rule.
 *
 * @param {string}  status    One of complete|failed|current|pending|locked.
 * @param {boolean} isRunning The current step's action is under way.
 * @return {string}
 */
function setupStepLabel(status, isRunning) {
	switch (status) {
		case 'complete':
			return __('Completed');
		case 'failed':
			return __('Failed');
		case 'pending':
			return __('Pending');
		case 'locked':
			return __('Locked');
		default:
			return isRunning ? __('In progress') : __('Ready');
	}
}

/**
 * The colour a step's state is said in, as a badge's intent (#557): green
 * for one that is done, red for one that failed, blue for the one that is
 * next or under way, and none of them for one still waiting its turn.
 *
 * @param {string} status One of complete|failed|current|pending|locked.
 * @return {string} A badge's intent.
 */
function setupStepBadge(status) {
	switch (status) {
		case 'complete':
			return 'stable';
		case 'failed':
			return 'high';
		case 'current':
			return 'informational';
		default:
			return 'draft';
	}
}

/**
 * The button label and description on the install and build steps.
 *
 * Both read differently in four situations — not started, running, done, and
 * failed — and both are strings a contributor reads to decide what to do, so
 * they belong here rather than as ternaries in the component. Derived from the
 * same flags as `computeSetupStepState` so the words and the button state can
 * never disagree.
 *
 * `setup` is the registry's `setup` entry for the site's type (#251): what
 * the build step says before and after it ran. It defaults to Core's, so a
 * caller that does not know the type reads what every site read before.
 *
 * @param {Object} [flags] The flags computeSetupStepState takes.
 * @param {Object} [setup]
 * @return {{installLabel: string, installDescription: string, buildLabel: string, buildDescription: string}}
 */
function setupStepCopy(flags = {}, setup = getProjectType().setup) {
	const state = computeSetupStepState(flags);
	const installFailed = Boolean(flags.installFailed);
	const hasBuilt = state.build.done;

	let installLabel = setup.installCommand || __('Install npm dependencies');
	if (state.install.done) installLabel = __('Dependencies installed');
	else if (installFailed) {
		// translators: %s: the command that installs dependencies, npm install.
		installLabel = sprintf(__('Retry %s'), setup.installCommand || 'npm install');
	}

	let installDescription = __('Install npm packages so commands can run.');
	if (state.install.done) {
		// Once done, this button never re-enables (#182), so the step says where a
		// later install lives rather than leaving a dead control unexplained.
		installDescription = sprintf(
			// translators: 1: a file name, package.json. 2: the command that installs dependencies, npm install.
			__('Installed. Added a dependency to %1$s since? Run %2$s in the Terminal.'),
			'package.json',
			'npm install'
		);
	} else if (state.install.failed) {
		// A failure the contributor did not start (the chain runs install on its
		// own now) has to say where the evidence is, or "Failed" is all they get.
		installDescription = __('The install did not finish. Its output is in the Terminal — retry when you have read it.');
	}

	if (setup.installCommand && !state.install.failed) {
		installDescription = state.install.done ? __('Dependencies are ready.') : __('Install the plugin dependencies using the tools included with the app.');
	}
	let buildLabel = setup.buildCommand || __('Run full build');
	if (hasBuilt) buildLabel = __('Build complete');
	else if (state.build.failed) buildLabel = __('Retry the build');

	let buildDescription = setup.buildDescription;
	if (hasBuilt) {
		buildDescription = setup.builtDescription;
	} else if (state.build.failed) {
		buildDescription = __('The build did not finish. Its output is in the Terminal — retry when you have read it.');
	}

	return { installLabel, installDescription, buildLabel, buildDescription };
}

/**
 * What the renderer should do about auto-starting the setup chain (#246).
 *
 * Three answers, because the decision is taken in two halves: the trigger is an
 * edge — the clone going from running to finished — and only once that holds is
 * it worth reading the site's state off disk. So `probe` means "this is the
 * moment, go and read the status", and the caller comes back with that status
 * for the second, final call.
 *
 * Getting the edge wrong is the difference between a wizard that finishes
 * itself and one that launches a half-hour build every time the app opens,
 * which is why this is a tested decision rather than a chain of conditions in
 * an effect. The refusals, and why each one:
 *
 * - not the edge: a site already cloned when its row appeared never triggers,
 *   which is what makes reopening the app safe;
 * - already armed: once per mount, so a re-render cannot start a second chain;
 * - the wizard was skipped: that contributor has said they want the manual path;
 * - node_modules already exists: this is not the fresh clone it looks like, and
 *   the tree may be one somebody is already working in.
 *
 * @param {Object}  root0
 * @param {boolean} root0.wasPending     The clone was running on the last render.
 * @param {boolean} root0.isPending      The clone is running now.
 * @param {boolean} [root0.alreadyArmed] This row has already triggered once.
 * @param {?Object} [root0.status]       A fresh site:status read; omit to ask
 *                                       whether reading one is worthwhile.
 * @return {'skip'|'probe'|'start'}
 */
function setupAutoStartDecision({ wasPending, isPending, alreadyArmed, status } = {}) {
	if (!wasPending || isPending || alreadyArmed) return 'skip';
	if (status === undefined) return 'probe';
	// A read that failed is not evidence the site is fresh, so it refuses.
	if (!status) return 'skip';
	if (status.skipInitWizard || status.hasNodeModules) return 'skip';
	return 'start';
}

module.exports = {
	computeSetupStepState,
	setupStepStatuses,
	setupStepCopy,
	setupAutoStartDecision,
	setupStepLabel,
	setupStepBadge
};
