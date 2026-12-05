'use strict';

/**
 * Keeping the ticket finder's lists between reads (issue #745).
 *
 * A finder tab is one Trac query, and asking it can mean Trac's proof-of-work
 * window. A contributor flicking between tabs, or reopening the finder a
 * minute later, should not pay that again for a list that cannot have moved
 * much, so the last list each tab read is kept in electron-store, the app's
 * one persistence layer, and handed back while it is fresh. What is kept is
 * the parsed list before the availability filter, which runs on read, so a
 * change to that rule needs no new read from Trac.
 *
 * A read that fails keeps the last list in view with the failure, as the
 * linked pull requests (#281) and the Trac attachments (#695) do: a list
 * labelled with when it was read beats an empty one. A read that fails never
 * replaces the saved list.
 *
 * Pure, so `node --test` covers the decisions; the store and the fetch are
 * the handlers', in main.js.
 */

const { TICKET_VIEWS } = require('./trac-query.cjs');

// How long a tab's list is answered from the store before Trac is asked
// again. Long enough that moving between tabs and back costs nothing; short
// enough that a ticket someone took in the last session of a Contributor Day
// does not linger for long. The finder's Refresh and Try again skip it.
const TICKET_LIST_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * The store key a tab's list is kept under. Only a known tab has one, so a
 * renderer-supplied string never names a key of its own; electron-store
 * reads dots as a path, which an unchecked string could use to reach
 * another key.
 *
 * @param {string} view
 * @return {string|null}
 */
function ticketListKey(view) {
	return TICKET_VIEWS.includes(view) ? `tracQuery:${view}` : null;
}

/**
 * Whether what the store holds is a list this module saved.
 *
 * @param {*} saved
 * @return {boolean}
 */
function isSavedList(saved) {
	return Boolean(saved) && Array.isArray(saved.tickets) && typeof saved.checkedAt === 'string';
}

/**
 * Whether a saved list is recent enough to answer without asking Trac. A
 * time in the future, from a clock that was wrong when it was saved, is not
 * fresh: it would otherwise stay fresh until the clock caught up.
 *
 * @param {{checkedAt: string, tickets: Array}|null|undefined} saved
 * @param {number}                                             now   Unix time in milliseconds.
 * @return {boolean}
 */
function isFresh(saved, now) {
	if (!isSavedList(saved)) return false;
	const age = now - Date.parse(saved.checkedAt);
	return age >= 0 && age < TICKET_LIST_MAX_AGE_MS;
}

/**
 * A saved list as the finder reads it: a fresh one, one just read, or the
 * one the cached channel hands back while a new read runs.
 *
 * @param {{checkedAt: string, tickets: Array}} saved
 * @return {{ok: true, status: 'ok', checkedAt: string, tickets: Array}}
 */
function answerSaved(saved) {
	return { ok: true, status: 'ok', checkedAt: saved.checkedAt, tickets: saved.tickets };
}

/**
 * What a failed read answers: its own status and error, with the last saved
 * list and when it was read, or only the failure when nothing was saved.
 *
 * @param {{status: string, tickets: Array, error?: string}}   result
 * @param {{checkedAt: string, tickets: Array}|null|undefined} saved
 * @return {{ok: true, status: string, tickets: Array, error?: string, checkedAt?: string}}
 */
function answerFailure(result, saved) {
	if (!isSavedList(saved)) return { ok: true, ...result, tickets: [] };
	return { ok: true, ...result, tickets: saved.tickets, checkedAt: saved.checkedAt };
}

module.exports = { TICKET_LIST_MAX_AGE_MS, ticketListKey, isSavedList, isFresh, answerSaved, answerFailure };
