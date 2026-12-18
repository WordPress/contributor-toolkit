const test = require('node:test');
const assert = require('node:assert/strict');

const {
	isAvailable,
	filterAvailable,
	EXCLUDED_KEYWORDS,
	AVAILABLE_WINDOW_MS
} = require('../../src/ticket-availability.cjs');

const NOW = new Date('2026-12-01T00:00:00Z');
const recent = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000); // 30 days ago
const stale = new Date(NOW.getTime() - 400 * 24 * 60 * 60 * 1000); // 400 days ago

function baseTicket(overrides = {}) {
	return {
		id: 64712,
		summary: 'Login error message is not announced to screen readers',
		status: 'new',
		owner: '',
		type: 'defect (bug)',
		component: 'Login and Registration',
		milestone: '',
		keywords: ['good-first-bug'],
		time: recent,
		changetime: recent,
		description: '',
		descriptionTruncated: false,
		url: 'https://core.trac.wordpress.org/ticket/64712',
		...overrides
	};
}

test('an open, unowned, recently-touched ticket with no blocking keyword is available', () => {
	assert.equal(isAvailable(baseTicket(), { now: NOW }), true);
});

test('a closed ticket is never available', () => {
	assert.equal(isAvailable(baseTicket({ status: 'closed' }), { now: NOW }), false);
	assert.equal(isAvailable(baseTicket({ status: 'Closed' }), { now: NOW }), false);
});

test('an owned ticket is excluded unless ownership is ignored', () => {
	const owned = baseTicket({ owner: 'someone' });
	assert.equal(isAvailable(owned, { now: NOW }), false);
	assert.equal(isAvailable(owned, { now: NOW, ignoreOwner: true }), true);
});

test('"Needs testing" (ignoreOwner) still honours every other rule', () => {
	assert.equal(
		isAvailable(baseTicket({ owner: 'someone', status: 'closed' }), { now: NOW, ignoreOwner: true }),
		false
	);
});

test('a ticket untouched for over 12 months is excluded', () => {
	assert.equal(isAvailable(baseTicket({ changetime: stale }), { now: NOW }), false);
});

test('each excluded keyword blocks the ticket, matched case-insensitively', () => {
	for (const keyword of EXCLUDED_KEYWORDS) {
		assert.equal(isAvailable(baseTicket({ keywords: [keyword] }), { now: NOW }), false);
		assert.equal(isAvailable(baseTicket({ keywords: [keyword.toUpperCase()] }), { now: NOW }), false);
	}
});

test('a blocking keyword excludes the ticket even alongside other, allowed keywords', () => {
	assert.equal(
		isAvailable(baseTicket({ keywords: ['good-first-bug', 'reporter-feedback'] }), { now: NOW }),
		false
	);
});


test('a keyword that only contains an excluded word as a substring is not a match', () => {
	assert.equal(isAvailable(baseTicket({ keywords: ['needs-patch-recommit'] }), { now: NOW }), true);
	assert.equal(isAvailable(baseTicket({ keywords: ['precommitment'] }), { now: NOW }), true);
	assert.equal(isAvailable(baseTicket({ keywords: ['needs-patch-recommit', 'commit'] }), { now: NOW }), false);
});

test('keywords accept Trac\'s space-separated CSV string as well as an array', () => {
	assert.equal(isAvailable(baseTicket({ keywords: 'good-first-bug needs-patch' }), { now: NOW }), true);
	assert.equal(isAvailable(baseTicket({ keywords: 'good-first-bug commit' }), { now: NOW }), false);
});

test('keywords accept {label} rows too, in case that shape is ever used upstream', () => {
	const scraped = [{ label: 'good-first-bug' }];
	assert.equal(isAvailable(baseTicket({ keywords: scraped }), { now: NOW }), true);

	const blocking = [{ label: 'close' }];
	assert.equal(isAvailable(baseTicket({ keywords: blocking }), { now: NOW }), false);
});

test('changetime accepts a Date, an ISO string, and epoch seconds', () => {
	assert.equal(isAvailable(baseTicket({ changetime: recent }), { now: NOW }), true);
	assert.equal(isAvailable(baseTicket({ changetime: recent.toISOString() }), { now: NOW }), true);
	assert.equal(isAvailable(baseTicket({ changetime: Math.floor(recent.getTime() / 1000) }), { now: NOW }), true);
});

test('the 12-month window is exactly 365 days, not a calendar-month approximation', () => {
	assert.equal(AVAILABLE_WINDOW_MS, 365 * 24 * 60 * 60 * 1000);
});

test('missing or unparsable input degrades to "not available" rather than throwing', () => {
	for (const junk of [null, undefined, 42, 'nope', []]) {
		assert.equal(isAvailable(junk, { now: NOW }), false);
	}
	assert.equal(isAvailable(baseTicket({ changetime: undefined }), { now: NOW }), false);
	assert.equal(isAvailable(baseTicket({ changetime: 'not a date' }), { now: NOW }), false);
});

test('filterAvailable keeps only the available tickets, in order', () => {
	const tickets = [
		baseTicket({ id: 1 }),
		baseTicket({ id: 2, status: 'closed' }),
		baseTicket({ id: 3, owner: 'someone' }),
		baseTicket({ id: 4, keywords: ['commit'] }),
		baseTicket({ id: 5 })
	];
	assert.deepEqual(filterAvailable(tickets, { now: NOW }).map((t) => t.id), [1, 5]);
});

test('filterAvailable degrades to [] for non-array input', () => {
	assert.deepEqual(filterAvailable(null), []);
	assert.deepEqual(filterAvailable(undefined), []);
	assert.deepEqual(filterAvailable('nope'), []);
});
