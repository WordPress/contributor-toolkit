'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TICKET_LIST_MAX_AGE_MS, ticketListKey, isSavedList, isFresh, answerSaved, answerFailure } = require('../../src/trac-ticket-cache.cjs');

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const savedAt = (msAgo) => ({ checkedAt: new Date(NOW - msAgo).toISOString(), tickets: [{ id: 1 }] });

test('ticketListKey: each tab has its own key, and nothing else has one', () => {
	assert.equal(ticketListKey('good-first-bug'), 'tracQuery:good-first-bug');
	assert.equal(ticketListKey('needs-patch'), 'tracQuery:needs-patch');
	assert.equal(ticketListKey('needs-testing'), 'tracQuery:needs-testing');
	// electron-store reads a dot as a path, so an unchecked string could name
	// any key in the settings file.
	for (const view of [undefined, null, '', 'siteMeta', 'needs-patch.x', '../sites', 42, {}, ['needs-patch']]) {
		assert.equal(ticketListKey(view), null, String(view));
	}
});

test('isSavedList: only a record with a list and a time is a saved list', () => {
	assert.equal(isSavedList(savedAt(0)), true);
	assert.equal(isSavedList({ checkedAt: 'x', tickets: [] }), true, 'an empty list is still a list that was read');
	for (const value of [undefined, null, {}, { tickets: [] }, { checkedAt: 'x' }, { checkedAt: 'x', tickets: 'no' }, { checkedAt: 1, tickets: [] }]) {
		assert.equal(isSavedList(value), false, JSON.stringify(value));
	}
});

test('isFresh: a list is fresh until it is ten minutes old', () => {
	assert.equal(TICKET_LIST_MAX_AGE_MS, 10 * 60 * 1000);
	assert.equal(isFresh(savedAt(0), NOW), true);
	assert.equal(isFresh(savedAt(TICKET_LIST_MAX_AGE_MS - 1), NOW), true);
	assert.equal(isFresh(savedAt(TICKET_LIST_MAX_AGE_MS), NOW), false);
	assert.equal(isFresh(savedAt(24 * 60 * 60 * 1000), NOW), false);
});

test('isFresh: nothing saved, a time that cannot be read, or one in the future, is not fresh', () => {
	assert.equal(isFresh(undefined, NOW), false);
	assert.equal(isFresh(null, NOW), false);
	assert.equal(isFresh({ checkedAt: 'yesterday', tickets: [] }, NOW), false);
	assert.equal(isFresh({ tickets: [] }, NOW), false);
	assert.equal(isFresh({ checkedAt: new Date(NOW).toISOString() }, NOW), false, 'a record with no list answers nothing');
	assert.equal(isFresh(savedAt(-60 * 1000), NOW), false, 'saved by a clock that was ahead');
});

test('answerSaved: a saved list as the finder reads it', () => {
	const saved = savedAt(0);
	assert.deepEqual(answerSaved(saved), { ok: true, status: 'ok', checkedAt: saved.checkedAt, tickets: [{ id: 1 }] });
});

test('answerFailure: a failed read answers its failure with the saved list and when it was read', () => {
	const saved = savedAt(60 * 60 * 1000);
	assert.deepEqual(
		answerFailure({ status: 'challenge-timeout', tickets: [] }, saved),
		{ ok: true, status: 'challenge-timeout', tickets: [{ id: 1 }], checkedAt: saved.checkedAt }
	);
	assert.deepEqual(
		answerFailure({ status: 'error', tickets: [], error: 'Offline' }, saved),
		{ ok: true, status: 'error', tickets: [{ id: 1 }], error: 'Offline', checkedAt: saved.checkedAt }
	);
});

test('answerFailure: with nothing saved, the failure is all there is', () => {
	assert.deepEqual(answerFailure({ status: 'closed', tickets: [] }, undefined), { ok: true, status: 'closed', tickets: [] });
	assert.deepEqual(answerFailure({ status: 'closed', tickets: [] }, { checkedAt: 'x' }), { ok: true, status: 'closed', tickets: [] });
});
