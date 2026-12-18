const test = require('node:test');
const assert = require('node:assert/strict');

const { TRAC_LIST_CAP, finderTabs, availableTickets, finderStatus, withAnswer, withKept, onShow, cutShortNote, finderPage, ticketRow } = require('../../src/renderer/ticket-finder.cjs');
const { TICKET_VIEWS } = require('../../src/trac-query.cjs');

const formatDateTime = (when) => `at ${when}`;
const TICKET = {
	id: 61234,
	summary: 'Login link ignores redirect_to',
	owner: '',
	type: 'defect (bug)',
	component: 'Login and Registration',
	milestone: 'Future Release',
	keywords: ['has-patch', 'good-first-bug'],
	time: '2026-03-02T09:15:40Z',
	changetime: '2026-11-20T14:03:12Z',
	description: '  On multisite, the link drops `redirect_to`.\n',
	descriptionTruncated: false,
	url: 'https://core.trac.wordpress.org/ticket/61234'
};
// Changed today, so the availability filter's twelve months always hold.
const FRESH = { ...TICKET, changetime: new Date().toISOString() };
const many = (n) => Array.from({ length: n }, (_, i) => ({ ...TICKET, id: i + 1 }));

test('the finder has a tab for each list main can read, in the same order, each with its words', () => {
	assert.deepEqual(finderTabs().map((tab) => tab.view), [...TICKET_VIEWS]);
	for (const tab of finderTabs()) assert.ok(tab.label && tab.lead, tab.view);
});

test('a tab waits for its first answer, then says when its list was read, or that it is empty', () => {
	assert.equal(finderStatus({ result: null }).waiting, true);
	const read = finderStatus({ view: 'good-first-bug', result: { status: 'ok', checkedAt: '2026-11-28T10:00:00Z', tickets: [FRESH] }, formatDateTime });
	assert.deepEqual(read, { waiting: false, empty: false, failure: null, readAt: 'Read from Trac at 2026-11-28T10:00:00Z' });
	assert.equal(finderStatus({ result: { status: 'ok', tickets: [] } }).empty, true);
});

test('a failed read says why, and that the kept list is what is shown when there is one', () => {
	const kept = finderStatus({ view: 'good-first-bug', result: { status: 'challenge-timeout', checkedAt: '2026-11-27T09:00:00Z', tickets: [FRESH] }, formatDateTime });
	assert.match(kept.failure.reason, /human-check/);
	assert.equal(kept.failure.fallback, 'Showing the list last read at 2026-11-27T09:00:00Z.');
	assert.equal(kept.readAt, '', 'the fallback says when, so it is not said twice');
	const none = finderStatus({ result: { status: 'closed', tickets: [] } });
	assert.match(none.failure.reason, /window was closed/);
	assert.equal(none.failure.fallback, '');
	assert.equal(none.empty, false, 'a failure is never also the empty state');
});

test('a tab shows only tickets free to pick up, and on Needs testing an owner does not count', () => {
	const owned = { ...FRESH, id: 2, owner: 'someone' };
	const closing = { ...FRESH, id: 3, keywords: ['close'] };
	const list = [FRESH, owned, closing];
	assert.deepEqual(availableTickets('good-first-bug', list).map((t) => t.id), [61234]);
	assert.deepEqual(availableTickets('needs-testing', list).map((t) => t.id), [61234, 2]);
});

test('a list whose every ticket is taken is the empty state, and a failure kept with only taken tickets promises no list', () => {
	const taken = [{ ...FRESH, owner: 'someone' }, { ...FRESH, id: 3, keywords: ['reporter-feedback'] }];
	const read = finderStatus({ view: 'good-first-bug', result: { status: 'ok', checkedAt: '2026-11-28T10:00:00Z', tickets: taken }, formatDateTime });
	assert.equal(read.empty, true);
	const failed = finderStatus({ view: 'good-first-bug', result: { status: 'error', checkedAt: '2026-11-27T09:00:00Z', tickets: taken }, formatDateTime });
	assert.equal(failed.failure.fallback, '');
	assert.equal(finderStatus({ view: 'needs-testing', result: { status: 'ok', tickets: taken.slice(0, 1) } }).empty, false, 'an owned ticket still shows on Needs testing');
});

test('an error says what the system said, and a status main has not named yet reads as the general failure', () => {
	const reason = (result) => finderStatus({ result: { tickets: [], ...result } }).failure.reason;
	assert.equal(reason({ status: 'error', error: 'net::ERR_TIMED_OUT' }), 'Could not read the tickets from Trac. (net::ERR_TIMED_OUT)');
	assert.equal(reason({ status: 'offline' }), 'Could not read the tickets from Trac.');
});

test('a list as long as Trac\'s cap says it may have been cut', () => {
	assert.equal(cutShortNote(many(TRAC_LIST_CAP - 1)), '');
	assert.match(cutShortNote(many(TRAC_LIST_CAP)), /200 most recently changed/);
});

test('a tab shows ten tickets a page, and says which of how many', () => {
	const first = finderPage(many(72), 1);
	assert.deepEqual(first.tickets.map((t) => t.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	assert.deepEqual([first.pages, first.isFirst, first.isLast], [8, true, false]);
	assert.equal(first.showing, 'Showing 1–10 of 72 tickets');
	assert.equal(first.position, 'Page 1 of 8');
	const last = finderPage(many(72), 8);
	assert.deepEqual(last.tickets.map((t) => t.id), [71, 72]);
	assert.equal(last.showing, 'Showing 71–72 of 72 tickets');
	assert.equal(finderPage(many(1), 1).showing, 'Showing 1–1 of 1 ticket');
	assert.equal(finderPage([], 1).showing, '');
});

test('a page out of range is held to the pages there are', () => {
	assert.equal(finderPage(many(23), 9).page, 3, 'a list that got shorter on a refresh shows its last page');
	assert.equal(finderPage(many(23), 0).page, 1);
	assert.equal(finderPage(many(23), undefined).page, 1);
});

test('a ticket row keeps Trac\'s words, and its description as plain text', () => {
	const row = ticketRow(TICKET, { formatDate: (iso) => iso.slice(0, 10) });
	assert.equal(row.id, '#61234');
	assert.equal(row.meta, 'defect (bug) · Login and Registration');
	assert.deepEqual(row.facts.map((fact) => [fact.id, fact.value]), [
		['milestone', 'Future Release'],
		['keywords', 'has-patch good-first-bug'],
		['opened', '2026-03-02'],
		['changed', '2026-11-20']
	]);
	assert.equal(row.description, 'On multisite, the link drops `redirect_to`.');
	assert.equal(row.hasDetails, true);
});

test('a ticket with nothing but its number has no details, and a time that is not one is left out', () => {
	const bare = ticketRow({ id: 66739, keywords: [], time: 'yesterday', url: 'https://core.trac.wordpress.org/ticket/66739' });
	assert.deepEqual(bare.facts, []);
	assert.equal(bare.meta, '');
	assert.equal(bare.hasDetails, false);
});

test('an answer replaces the list, even with nothing, and a failure with no tickets of its own keeps the list and time shown', () => {
	const shown = { ok: true, status: 'ok', checkedAt: '2026-11-28T10:00:00Z', tickets: [FRESH] };
	const empty = { ok: true, status: 'ok', checkedAt: '2026-11-28T11:00:00Z', tickets: [] };
	assert.equal(withAnswer(shown, empty), empty);
	const thrown = { ok: false, status: 'error', tickets: [], error: 'Error: disk full' };
	assert.deepEqual(withAnswer(shown, thrown), { ...thrown, tickets: [FRESH], checkedAt: '2026-11-28T10:00:00Z' });
	// Kept under the failure, the list is still said to be the one last read.
	const status = finderStatus({ view: 'good-first-bug', result: withAnswer(shown, thrown), formatDateTime });
	assert.equal(status.failure.fallback, 'Showing the list last read at 2026-11-28T10:00:00Z.');
	// A failure that brings main's own kept list is taken as it is.
	const keptByMain = { ok: false, status: 'challenge-timeout', checkedAt: '2026-11-27T09:00:00Z', tickets: [TICKET] };
	assert.equal(withAnswer(shown, keptByMain), keptByMain);
	// Before anything is shown there is nothing to keep, and no answer changes nothing.
	assert.equal(withAnswer(null, thrown), thrown);
	assert.equal(withAnswer(shown, null), shown);
});

test('the kept list fills a tab only until an answer has come, whichever arrives first', () => {
	const kept = { ok: true, status: 'ok', checkedAt: '2026-11-28T09:00:00Z', tickets: [TICKET] };
	const answer = { ok: true, status: 'ok', checkedAt: '2026-11-28T10:00:00Z', tickets: [FRESH] };
	// Kept list first, then the answer replaces it.
	assert.equal(withAnswer(withKept(null, kept), answer), answer);
	// The answer first: the kept list arriving late does not replace it.
	assert.equal(withKept(withAnswer(null, answer), kept), answer);
	assert.equal(withKept(null, null), null);
});

test('nothing is read while the finder is hidden, and each tab reads again once it is back', () => {
	assert.equal(onShow({ enabled: false, read: true }), 'forget');
	assert.equal(onShow({ enabled: true, read: false }), 'read');
	assert.equal(onShow({ enabled: true, read: true }), 'none');
});
