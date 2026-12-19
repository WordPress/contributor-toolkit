'use strict';

// The Gutenberg counterpart of trac-ticket.test.cjs (#251). A contributor
// arrives from a browser, so what they paste is as likely to be a URL — with an
// anchor, a query or a trailing slash still on it — as a bare `#1234`.

const test = require('node:test');
const assert = require('node:assert');
const { MAX_ISSUE_ID, parseIssueRef, issueUrl, issueToCheck, issuesOnOffer, pullRequestRefusal } = require('../../src/renderer/github-issue.cjs');
const { workItemProvider } = require('../../src/work-item.cjs');
const { addFilter, removeFilter } = require('@wordpress/hooks');
const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');

const GB = 'WordPress/gutenberg';

test('issueUrl builds the canonical issue address', () => {
	assert.strictEqual(issueUrl(71234, GB), 'https://github.com/WordPress/gutenberg/issues/71234');
});

test('parseIssueRef: a bare number, with or without the #', () => {
	assert.deepStrictEqual(parseIssueRef('71234'), { ok: true, id: 71234, url: issueUrl(71234, GB) });
	assert.deepStrictEqual(parseIssueRef('#71234'), { ok: true, id: 71234, url: issueUrl(71234, GB) });
	assert.deepStrictEqual(parseIssueRef('  71234  '), { ok: true, id: 71234, url: issueUrl(71234, GB) });
});

test('parseIssueRef: an issue URL, with the noise a copy-paste brings', () => {
	for (const input of [
		'https://github.com/WordPress/gutenberg/issues/71234',
		'https://github.com/WordPress/gutenberg/issues/71234/',
		'github.com/WordPress/gutenberg/issues/71234',
		'https://github.com/WordPress/gutenberg/issues/71234#issuecomment-123456',
		'https://github.com/WordPress/gutenberg/issues/71234?foo=bar'
	]) {
		const res = parseIssueRef(input);
		assert.strictEqual(res.ok, true, `${input}: ${res.error}`);
		assert.strictEqual(res.id, 71234, input);
	}
});

// Pasting the pull request instead of the issue it fixes is the obvious mistake
// here, so it gets an answer that unsticks it rather than the generic one.
test('parseIssueRef: a pull request URL is refused by name', () => {
	const res = parseIssueRef('https://github.com/WordPress/gutenberg/pull/4496');
	assert.strictEqual(res.ok, false);
	assert.match(res.error, /pull request/i);
});

// The repo guard is what stops a site tracking an issue from another project,
// whose number would then be cited in a pull request that has nothing to do
// with it.
test('parseIssueRef: another repository’s issue is refused', () => {
	const res = parseIssueRef('https://github.com/WordPress/wordpress-develop/issues/1234');
	assert.strictEqual(res.ok, false);
	assert.match(res.error, /WordPress\/gutenberg/);

	// And the guard moves with the site.
	const ok = parseIssueRef('https://github.com/WordPress/wordpress-develop/issues/1234', { repoPath: 'WordPress/wordpress-develop' });
	assert.strictEqual(ok.ok, true);
	assert.strictEqual(ok.id, 1234);
});

test('parseIssueRef: another host is refused', () => {
	const res = parseIssueRef('https://gitlab.com/WordPress/gutenberg/issues/1');
	assert.strictEqual(res.ok, false);
	assert.match(res.error, /github\.com/);
});

test('parseIssueRef: empty and nonsense input are rejected with a reason', () => {
	assert.strictEqual(parseIssueRef('').ok, false);
	assert.strictEqual(parseIssueRef('   ').ok, false);
	assert.strictEqual(parseIssueRef(undefined).ok, false);
	// A bare word must read as not-an-issue, not as a wrong host: `new URL` is
	// lenient enough to accept `https://nonsense` as a valid hostname.
	const res = parseIssueRef('nonsense');
	assert.strictEqual(res.ok, false);
	assert.match(res.error, /issue number/i);
});

test('parseIssueRef: zero and absurd numbers are rejected', () => {
	assert.strictEqual(parseIssueRef('0').ok, false);
	assert.strictEqual(parseIssueRef('99999999999').ok, false, 'a pasted timestamp is not an issue');
});

// The URL branch has to apply the same bounds as the typed one — it reads digits
// off a pasted address, which are no more trustworthy. Each of these parsed
// before the guard was shared:
//
//   /issues/0   → a falsy id, so the site sits on branch `ticket/0` while every
//                 `ticketId ? …` reads it as having no work item at all, and
//                 "open a pull request" refuses on a site that looks linked.
//   /issues/<20 digits> → Number() overflows to a float, and the branch is named
//                 after it (`fix/issue-100000000000000000000`).
//   /issues/012 → id 12, but a url still pointing at `/012`.
test('parseIssueRef: a URL’s number is bounds-checked like a typed one', () => {
	const url = (n) => `https://github.com/WordPress/gutenberg/issues/${n}`;

	assert.strictEqual(parseIssueRef(url(0)).ok, false, 'issue 0 is not a work item');
	assert.strictEqual(parseIssueRef(url('99999999999999999999')).ok, false, 'an overflowing number is not an issue');
	// A padded number resolves to the canonical id and a canonical URL.
	const padded = parseIssueRef(url('012'));
	assert.strictEqual(padded.ok, true);
	assert.strictEqual(padded.id, 12);
	assert.strictEqual(padded.url, url(12), 'the URL is rebuilt from the parsed id, not echoed back');
});

// Main parses what was typed and returns the refusal, so it is said in the
// locale main applied, with the repository and the host as they are.
test('parseIssueRef refuses in the locale applied (#629)', (t) => {
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	addFilter('i18n.ngettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => {
		removeFilter('i18n.gettext', 'test/pseudo-locale');
		removeFilter('i18n.ngettext', 'test/pseudo-locale');
	});

	assert.equal(parseIssueRef('').error, pseudoLocalize('Enter an issue number or URL.'));
	assert.equal(parseIssueRef('abc').error, pseudoLocalize('Enter an issue number like 1234, or a %s issue URL.').replace('%s', 'WordPress/gutenberg'));
	assert.equal(parseIssueRef('https://example.com/a/b/issues/1').error, pseudoLocalize('Only %s issues are supported.').replace('%s', 'github.com'));
	assert.equal(parseIssueRef('https://github.com/WordPress/gutenberg/pull/1').error, pseudoLocalize('That is a pull request. Link the issue it fixes instead.'));
	assert.equal(parseIssueRef('https://github.com/other/repo/issues/1').error, pseudoLocalize('Only %s issues can be linked here.').replace('%s', 'WordPress/gutenberg'));
});

// --- a pull request's number in the issue field (#736) ---------------------

test('issueToCheck asks about what a GitHub-issue site would link, and nothing else', () => {
	const gutenberg = workItemProvider('github-issue', GB);
	assert.strictEqual(issueToCheck(gutenberg, '71234'), 71234);
	assert.strictEqual(issueToCheck(gutenberg, '#71234'), 71234);
	assert.strictEqual(issueToCheck(gutenberg, 'https://github.com/WordPress/gutenberg/issues/71234'), 71234);
	// Refused by the parser already, so the link says why without GitHub.
	assert.strictEqual(issueToCheck(gutenberg, 'https://github.com/WordPress/gutenberg/pull/71234'), null);
	assert.strictEqual(issueToCheck(gutenberg, ''), null);
	assert.strictEqual(issueToCheck(gutenberg, 'not a number'), null);
	// A Trac ticket shares no numbers with GitHub.
	assert.strictEqual(issueToCheck(workItemProvider('trac'), '71234'), null);
});

// Linking a number that already has a branch goes back to the work on it, as
// the branch list's switch does without asking.
test('issueToCheck does not ask about a number that already has its branch on the site (#747)', () => {
	const gutenberg = workItemProvider('github-issue', GB);
	const branches = [{ ref: 'issue/4496', ticketId: 4496 }, { ref: 'issue/70001', ticketId: 70001 }];
	assert.strictEqual(issueToCheck(gutenberg, '4496', branches, 'issue/'), null);
	assert.strictEqual(issueToCheck(gutenberg, 'https://github.com/WordPress/gutenberg/issues/70001', branches, 'issue/'), null);
	// Any other number is still asked about, and so is every number when the
	// branch list could not be read, or the site's prefix is not known.
	assert.strictEqual(issueToCheck(gutenberg, '71234', branches, 'issue/'), 71234);
	assert.strictEqual(issueToCheck(gutenberg, '4496', [], 'issue/'), 4496);
	assert.strictEqual(issueToCheck(gutenberg, '4496', null, 'issue/'), 4496);
	assert.strictEqual(issueToCheck(gutenberg, '4496', branches), 4496);
	assert.strictEqual(issueToCheck(gutenberg, '4496'), 4496);
});

// The link would make a new issue/N beside these rather than go back to them,
// so the number on them waives nothing.
test('issueToCheck still asks when the only branch with the number is not the one the link would switch to (#747)', () => {
	const gutenberg = workItemProvider('github-issue', GB);
	// What branches:list reports for each: it reads the number out of any
	// ticket/ or issue/ branch, leading zeros and all.
	assert.strictEqual(issueToCheck(gutenberg, '7', [{ ref: 'issue/0007', ticketId: 7 }], 'issue/'), 7);
	assert.strictEqual(issueToCheck(gutenberg, '4496', [{ ref: 'ticket/4496', ticketId: 4496 }], 'issue/'), 4496);
	assert.strictEqual(issueToCheck(gutenberg, '4496', [{ ref: 'pr/4496', ticketId: null }], 'issue/'), 4496);
});

test('pullRequestRefusal refuses only on a clear pull-request answer, and says where a pull request goes', () => {
	const told = { message: '#71234 is a pull request, not an issue, and its description does not say which issue here it fixes. To test it, use Check out a pull request.', issues: [] };
	assert.deepStrictEqual(pullRequestRefusal(71234, { ok: true, pullRequest: true }), told);
	assert.deepStrictEqual(pullRequestRefusal(71234, { ok: true, pullRequest: true, fixes: [] }), told);
	for (const answer of [{ ok: true, pullRequest: false }, { ok: false, error: 'Site is not registered' }, null, undefined]) {
		assert.strictEqual(pullRequestRefusal(71234, answer), null);
	}
});

test('pullRequestRefusal names the issues a pull request fixes and offers each (#748)', () => {
	assert.deepStrictEqual(pullRequestRefusal(71234, { ok: true, pullRequest: true, fixes: [70001] }), {
		message: '#71234 is a pull request. It fixes #70001. Link that issue instead, or use Check out a pull request to test it.',
		issues: [70001]
	});
	assert.deepStrictEqual(pullRequestRefusal(71234, { ok: true, pullRequest: true, fixes: [70001, 70002, 70003] }), {
		message: '#71234 is a pull request. It fixes #70001, #70002 and #70003. Link one of those issues instead, or use Check out a pull request to test it.',
		issues: [70001, 70002, 70003]
	});
	// Only numbers the field itself would link cross into a button.
	assert.deepStrictEqual(pullRequestRefusal(71234, { ok: true, pullRequest: true, fixes: ['70001', 0, null, 1.5, MAX_ISSUE_ID + 1, 1e21] }).issues, []);
	assert.deepStrictEqual(pullRequestRefusal(71234, { ok: true, pullRequest: true, fixes: [1, MAX_ISSUE_ID] }).issues, [1, MAX_ISSUE_ID]);
});

test('issuesOnOffer keeps the offer only while its own sentence is the error shown (#748)', () => {
	const offer = pullRequestRefusal(71234, { ok: true, pullRequest: true, fixes: [70001] });
	assert.deepStrictEqual(issuesOnOffer(offer, offer.message), [70001]);
	assert.deepStrictEqual(issuesOnOffer(offer, ''), [], 'cleared by typing or by a link under way');
	assert.deepStrictEqual(issuesOnOffer(offer, '#70001 is a pull request, not an issue, and its description does not say which issue here it fixes. To test it, use Check out a pull request.'), [], 'replaced by a later refusal');
	assert.deepStrictEqual(issuesOnOffer(null, offer.message), []);
});
