'use strict';

/**
 * Reading what a contributor typed when asked which GitHub issue they are
 * working on (#251) — the Gutenberg counterpart of trac-ticket.cjs.
 *
 * Same shape as the Trac parser on purpose: a contributor arrives from a
 * browser, so the input is as likely to be a pasted URL — with a comment
 * anchor, a trailing slash or a query still attached — as it is a bare `#1234`.
 * Keeping the two behind one interface is what lets the rest of the app ask
 * "which work item is this site on?" without knowing where the answer lives.
 *
 * Kept pure so it can be unit tested without a DOM: the renderer bundle
 * imports it and `node --test` requires it directly.
 */

const { __, _n, sprintf } = require('@wordpress/i18n');
const { listOf } = require('./applied-layer.cjs');

const GITHUB_HOST = 'github.com';

// Gutenberg is in the 70,000s. Seven digits leaves decades of headroom while
// still rejecting a pasted timestamp — the same bound, and the same reasoning,
// as the Trac parser's.
const MAX_ISSUE_ID = 9999999;

/**
 * Canonical URL for an issue in a repository.
 *
 * @param {number|string} id
 * @param {string}        repoPath `owner/repo`.
 */
function issueUrl(id, repoPath) {
	return `https://${GITHUB_HOST}/${repoPath}/issues/${id}`;
}

/**
 * Resolves free-form input to an issue id. Accepts `1234`, `#1234` and an issue
 * URL for this site's own repository; rejects everything else with a message
 * meant for the contributor, not for a log.
 *
 * A pull-request URL is rejected by name rather than falling through to the
 * generic message: pasting the PR instead of the issue it fixes is the obvious
 * mistake here, and "that is a pull request" is the answer that unsticks it.
 *
 * @param {string} input
 * @param {Object} [options]
 * @param {string} [options.repoPath] `owner/repo` whose issues this site tracks.
 * @return {{ok: true, id: number, url: string}|{ok: false, error: string}}
 */
function parseIssueRef(input, { repoPath = 'WordPress/gutenberg' } = {}) {
	const notAnIssue = () => sprintf(
		// translators: %s: a GitHub repository, such as WordPress/gutenberg.
		__('Enter an issue number like 1234, or a %s issue URL.'),
		repoPath
	);
	const raw = typeof input === 'string' ? input.trim() : '';
	if (!raw) return { ok: false, error: __('Enter an issue number or URL.') };

	// Both branches below go through this, the way the Trac parser routes both of
	// its own through fromDigits. A URL's digits are no more trustworthy than a
	// typed one's: `/issues/0` would otherwise store a falsy id that every
	// `ticketId ? …` reads as "no work item" while the site sits on `ticket/0`,
	// and a 20-digit path would become a branch named after a float.
	const fromDigits = (digits) => {
		const id = Number(digits);
		if (!Number.isSafeInteger(id) || id < 1 || id > MAX_ISSUE_ID) {
			return { ok: false, error: notAnIssue() };
		}
		return { ok: true, id, url: issueUrl(id, repoPath) };
	};

	const bare = raw.replace(/^#/, '');
	if (/^\d+$/.test(bare)) return fromDigits(bare);

	// Anything else has to be a URL. Accept it without a scheme too — copying a
	// host out of an address bar often drops it. But `new URL` is lenient
	// (`new URL('https://abc')` succeeds), so only take this branch when the
	// input actually looks like a URL; otherwise a bare word would be reported
	// as a wrong host rather than as not-an-issue.
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
	if (!hasScheme && !raw.includes('/') && !raw.includes('.')) {
		return { ok: false, error: notAnIssue() };
	}

	let parsed;
	try {
		parsed = new URL(hasScheme ? raw : `https://${raw}`);
	} catch {
		return { ok: false, error: notAnIssue() };
	}

	if (parsed.hostname.toLowerCase() !== GITHUB_HOST) {
		// translators: %s: GitHub's host name, github.com.
		return { ok: false, error: sprintf(__('Only %s issues are supported.'), GITHUB_HOST) };
	}

	// Reading the id off the path drops ?foo= and #issuecomment- for free.
	const match = /^\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)\/?$/.exec(parsed.pathname);
	if (!match) return { ok: false, error: notAnIssue() };
	if (match[2] === 'pull') {
		return { ok: false, error: __('That is a pull request. Link the issue it fixes instead.') };
	}
	if (match[1].toLowerCase() !== String(repoPath).toLowerCase()) {
		// translators: %s: a GitHub repository, such as WordPress/gutenberg.
		return { ok: false, error: sprintf(__('Only %s issues can be linked here.'), repoPath) };
	}
	return fromDigits(match[3]);
}

/**
 * The issue number to ask GitHub about before linking what the field holds, or
 * null when there is nothing to ask (#736).
 *
 * GitHub numbers issues and pull requests from one sequence, so a bare number
 * is only known to be an issue once GitHub says so. A Trac site has no such
 * mix-up to catch, and input the parser refuses is refused by the link itself,
 * with the parser's own message.
 *
 * Nor is a number that already has its branch on the site (#747): the one the
 * link would switch to, `issue/N` on a Gutenberg site, by that exact name.
 * Linking it goes back to work already here, which the branch list's own
 * switch does without asking, so the check would only cost a wait and a
 * request from GitHub's shared 60 an hour. That holds for every such branch
 * the list reads from disk, including ones the check never saw: one a release
 * before #749 made for a pull request's number, or one made by hand. Linking
 * either goes back to the work on it, as the switch would; refusing it would
 * only take away the field's way back to that work.
 *
 * Only that name counts. `ticket/N`, or `issue/0007` for 7, carries the number
 * too, but the link would make a new `issue/N` beside it rather than go back
 * to it, and a new branch is exactly what the check is for. The list has to
 * be a fresh read for the same reason: one from before the branch was deleted
 * in a terminal would waive the check for a link that creates it again. A read
 * that failed comes in as null and waives nothing.
 *
 * @param {{kind: string, parseRef: Function}} workItem       The site's work-item provider.
 * @param {string}                             input          What the contributor typed.
 * @param {?Array<{ref: string}>}              [branches]     The site's work-item branches, as `branches:list` reports them, or null when they could not be read.
 * @param {string}                             [branchPrefix] What the site's links name a branch with, `issue/` on Gutenberg. Without it nothing is waived.
 * @return {number|null}
 */
function issueToCheck(workItem, input, branches = [], branchPrefix = '') {
	if (!workItem || workItem.kind !== 'github-issue') return null;
	const parsed = workItem.parseRef(input);
	if (!parsed.ok) return null;
	const ownBranch = `${branchPrefix}${parsed.id}`;
	if (branchPrefix && Array.isArray(branches) && branches.some((branch) => branch.ref === ownBranch)) return null;
	return parsed.id;
}

/**
 * What the issue field says when the number it was given is a pull request, or
 * null when the link should go ahead (#736).
 *
 * Only a clear "this is a pull request" refuses. A failed or missing answer
 * links: not being able to reach GitHub is no reason to stop someone linking
 * the issue they meant, and main logs why it could not tell.
 *
 * When the pull request's description closes issues, the sentence names them
 * and `issues` lists them, so the field can offer to link each one (#748).
 * Most pull requests name none, and the sentence says so, rather than sending
 * the contributor to look for an issue the description does not name.
 *
 * @param {number}  id
 * @param {?Object} answer What `github:is-pull-request` returned, if anything.
 * @return {{message: string, issues: number[]}|null}
 */
function pullRequestRefusal(id, answer) {
	if (!answer || answer.ok !== true || answer.pullRequest !== true) return null;
	// The same bound the field holds a typed number to: a description can say
	// anything, and a button must not offer what the link would refuse.
	const issues = Array.isArray(answer.fixes) ? answer.fixes.filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_ISSUE_ID) : [];
	if (!issues.length) {
		return {
			message: sprintf(
				// translators: %d: a pull request number, such as 71234.
				__('#%d is a pull request, not an issue, and its description does not say which issue here it fixes. To test it, use Check out a pull request.'),
				id
			),
			issues
		};
	}
	return {
		message: sprintf(
			// translators: 1: a pull request number, such as 71234. 2: the issues it fixes, such as "#70001" or "#70001 and #70002".
			_n(
				'#%1$d is a pull request. It fixes %2$s. Link that issue instead, or use Check out a pull request to test it.',
				'#%1$d is a pull request. It fixes %2$s. Link one of those issues instead, or use Check out a pull request to test it.',
				issues.length
			),
			id,
			listOf(issues.map((n) => `#${n}`))
		),
		issues
	};
}

/**
 * The issues to offer as links under the issue field (#748): those of the
 * pull-request refusal, while its sentence is still the error shown. Any later
 * error, a cleared field or a link under way replaces that sentence, and the
 * offer goes with it.
 *
 * @param {?{message: string, issues: number[]}} offer      What pullRequestRefusal last returned.
 * @param {string}                               errorShown The issue field's error now.
 * @return {number[]}
 */
function issuesOnOffer(offer, errorShown) {
	if (!offer || !errorShown || offer.message !== errorShown) return [];
	return offer.issues;
}

module.exports = {
	GITHUB_HOST,
	MAX_ISSUE_ID,
	issueUrl,
	issueToCheck,
	issuesOnOffer,
	parseIssueRef,
	pullRequestRefusal
};
