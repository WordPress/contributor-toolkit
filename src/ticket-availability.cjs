'use strict';

/**
 * Decides which of the finder's tickets a contributor is actually free to
 * pick up (issue #745).
 *
 * trac-query.cjs already filters the list by keyword, status, and how
 * recently the ticket changed. It does NOT yet check who owns the ticket or
 * whether it has a close / reporter-feedback / commit keyword. That's left
 * to this file on purpose, so that check lives in one place instead of being
 * copied into the query. The one exception is the "Needs testing" tab: you
 * don't need to own a ticket to test someone else's patch, so that tab skips
 * the ownership check. That's the only difference between the three tabs.
 *
 * Pure, with no Electron, so `node --test` covers it directly; Trac's own query uses "contains"
 * matching on keywords, so a ticket tagged `needs-patch-recommit` would
 * wrongly match a search for `commit` if we copied that same logic here.
 * This file checks each keyword for an exact match instead, to avoid that.
 */

// These are Trac KEYWORDS, not the ticket's status field. A ticket can be
// tagged "close" while its actual status is still "open". This list catches that case.

const EXCLUDED_KEYWORDS = ['close', 'reporter-feedback', 'commit'];

// Trac already only sends us tickets changed in the last 12 months (see
// trac-query.cjs). We check it again here anyway, so this function still
// gives the right answer even if it's ever called with a ticket that wasn't
// pre-filtered (included in our tests).

const AVAILABLE_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Turns a ticket's keywords into a simple lowercase list. trac-query.cjs always gives an array of strings;
 * the other two shapes are accepted just in case, so this doesn't break if
 * that ever changes.
 *
 * @param {string|string[]|Array<{label: string}>} keywords
 * @return {string[]}
 */

function normalizeKeywords(keywords) {
	if (!keywords) return [];
	if (typeof keywords === 'string') {
		return keywords.split(/\s+/).filter(Boolean).map((k) => k.toLowerCase());
	}
	if (Array.isArray(keywords)) {
		return keywords
			.map((k) => (typeof k === 'string' ? k : k && k.label))
			.filter(Boolean)
			.map((k) => String(k).toLowerCase());
	}
	return [];
}


/**
 * Turns a ticket's changetime value into a real Date.
 * trac-query.cjs gives this as plain text straight from Trac's CSV, so if
 * it's not actually a valid date, this returns null.
 *
 * @param {*} value
 * @return {?Date}
 */

function normalizeDate(value) {
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
	if (typeof value === 'number') {
		// trac-query.cjs never actually sends a number here, but just in case:
		// treat small numbers as seconds and big ones as milliseconds.
		const ms = value > 1e12 ? value : value * 1000;
		const d = new Date(ms);
		return Number.isNaN(d.getTime()) ? null : d;
	}
	if (typeof value === 'string' && value.trim()) {
		const d = new Date(value);
		return Number.isNaN(d.getTime()) ? null : d;
	}
	return null;
}



/**
 * Checks if this is one ticket that should show up in its tab.
 *
 * @param {Object}  ticket             One ticket object, shaped like what
 *                                     trac-query.cjs's parseTicketCsv returns.
 * @param {Object}  [opts]
 * @param {boolean} [opts.ignoreOwner] Pass true for the "Needs testing" tab,
 *                                     which doesn't care who owns the ticket.
 * @param {Date}    [opts.now]         Lets tests pretend it's a different day;
 *                                     defaults to the real current time.
 * @return {boolean}
 */

function isAvailable(ticket, opts = {}) {
	if (!ticket || typeof ticket !== 'object') return false;

	const status = String(ticket.status || '').toLowerCase();
	if (status === 'closed') return false;

	if (!opts.ignoreOwner && String(ticket.owner || '').trim()) return false;

	const changed = normalizeDate(ticket.changetime);
	if (!changed) return false;
	const now = opts.now instanceof Date ? opts.now : new Date();
	if (now.getTime() - changed.getTime() > AVAILABLE_WINDOW_MS) return false;

	// Check each keyword on its own (exact match), never a "contains" check
	// against the whole list - that's the mistake we're avoiding here.
	const keywords = normalizeKeywords(ticket.keywords);
	if (keywords.some((k) => EXCLUDED_KEYWORDS.includes(k))) return false;

	return true;
}

/**
 * Runs isAvailable over a whole list and keeps only the tickets that pass.
 *
 * @param {Array<Object>} tickets The list from trac-query.cjs's
 *                                parseTicketCsv.
 * @param {Object}        [opts]  Same options as isAvailable.
 * @return {Array<Object>}
 */
function filterAvailable(tickets, opts = {}) {
	if (!Array.isArray(tickets)) return [];
	return tickets.filter((t) => isAvailable(t, opts));
}

module.exports = { isAvailable, filterAvailable, EXCLUDED_KEYWORDS, AVAILABLE_WINDOW_MS };
