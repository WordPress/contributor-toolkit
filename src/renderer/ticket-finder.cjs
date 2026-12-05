// What the ticket finder says (#745). The component draws; what is drawn is
// decided here, as ticket-card.cjs does for the card above it. The lists are
// main's (trac:find-tickets, trac:cached-tickets), already parsed; which of
// their tickets a tab shows is availableTickets, below.
'use strict';

const { __, _n, sprintf } = require('@wordpress/i18n');
const { TICKET_VIEWS } = require('../trac-query.cjs');
const { filterAvailable } = require('../ticket-availability.cjs');
const { tracReadAt } = require('./ticket-card.cjs');

// Trac's cap on a query's rows (`max=200` in src/trac-query.cjs).
const TRAC_LIST_CAP = 200;
const PAGE_SIZE = 10;

/**
 * The card's words. Each tab has a sentence saying who it is for, since the
 * keyword alone means nothing to a first-time contributor.
 *
 * @return {Object} The words, by what they are for.
 */
function finderWords() {
	return {
		title: __('Find a ticket'),
		lead: __('Open tickets on Trac that nobody has taken yet.'),
		tabs: {
			'good-first-bug': { label: __('Good first bugs'), lead: __('Small bugs picked out for first-time contributors.') },
			'needs-patch': { label: __('Needs a patch'), lead: __('Tickets waiting for someone to write the code.') },
			'needs-testing': { label: __('Needs testing'), lead: __('Patches waiting for someone to try them. No code needed.') }
		},
		refresh: __('Refresh'),
		refreshing: __('Reading tickets from Trac'),
		loading: __('Reading tickets from Trac…'),
		tryAgain: __('Try again'),
		seeAll: __('See all on Trac'),
		emptyTitle: __('No open tickets here right now'),
		emptyBody: __('Try another tab, or check back later.'),
		showDetails: __('Show details'),
		readRest: __('Read the rest on Trac'),
		pages: __('Pages'),
		firstPage: __('First page'),
		previousPage: __('Previous page'),
		nextPage: __('Next page'),
		lastPage: __('Last page')
	};
}

/**
 * The tabs in the order the card shows them, with their words.
 *
 * @return {Array<{view: string, label: string, lead: string}>} One per tab.
 */
function finderTabs() {
	const { tabs } = finderWords();
	return TICKET_VIEWS.map((view) => ({ view, ...tabs[view] }));
}

const localDateTime = (when) => new Date(when).toLocaleString();

/**
 * The tickets a tab shows: the ones free to pick up. On "Needs testing" an
 * owner does not count, since anyone can test a patch.
 *
 * @param {string} view    The tab.
 * @param {Array}  tickets The tab's tickets as main sent them.
 * @return {Array} The ones to show.
 */
function availableTickets(view, tickets) {
	return filterAvailable(tickets, { ignoreOwner: view === 'needs-testing' });
}

/**
 * Where one tab's list is. A failed read still carries the list last kept,
 * so a failure and rows can be on screen together; its two sentences, why
 * and what is shown instead, are kept apart for the card to place. A status
 * this file does not know reads as the general failure.
 *
 * Empty and the kept list are judged on what the tab shows, not on what Trac
 * sent: a list whose every ticket is taken is empty.
 *
 * @param {Object}   root0
 * @param {string}   [root0.view]           The tab.
 * @param {Object}   [root0.result]         What main answered, `{ status, tickets, checkedAt, error }`, or null before it has.
 * @param {Function} [root0.formatDateTime] Writes a time the way the reader's locale does.
 * @return {{waiting: boolean, empty: boolean, failure: ({reason: string, fallback: string}|null), readAt: string}} What to say.
 */
function finderStatus({ view, result = null, formatDateTime = localDateTime } = {}) {
	if (!result) return { waiting: true, empty: false, failure: null, readAt: '' };
	const tickets = availableTickets(view, result.tickets);
	const ok = result.status === 'ok';
	let failure = null;
	if (!ok) {
		// translators: “I am human” is what Trac's own page calls its button, in English whatever the reader's language; leave it as it is.
		let reason = __('Trac’s human-check did not complete in time. Try again, and click “I am human” if it appears.');
		if (result.status === 'closed') reason = __('The Trac window was closed before the tickets finished loading.');
		else if (result.status !== 'challenge-timeout') {
			// translators: %s: an error message, as the system gave it.
			reason = result.error ? sprintf(__('Could not read the tickets from Trac. (%s)'), result.error) : __('Could not read the tickets from Trac.');
		}
		// translators: %s: a date and a time.
		const fallback = tickets.length && result.checkedAt ? sprintf(__('Showing the list last read %s.'), formatDateTime(result.checkedAt)) : '';
		failure = { reason, fallback };
	}
	return {
		waiting: false,
		empty: ok && tickets.length === 0,
		failure,
		readAt: ok ? tracReadAt({ checkedAt: result.checkedAt || null, formatDateTime }) : ''
	};
}

/**
 * A tab's state once main has answered a read. A successful answer replaces
 * the list, even with an empty one. A failure that carries no tickets of its
 * own (main's handler threw, or the call itself failed) keeps the list and
 * the time already shown, so the failure sits over the last list rather than
 * wiping it.
 *
 * @param {?Object} shown  The tab's state before the answer, or null.
 * @param {?Object} answer What main answered, or null for no answer.
 * @return {?Object} The tab's state after it.
 */
function withAnswer(shown, answer) {
	if (!answer) return shown;
	if (answer.status === 'ok' || (answer.tickets && answer.tickets.length) || !shown) return answer;
	return { ...answer, tickets: shown.tickets || [], checkedAt: shown.checkedAt };
}

/**
 * A tab's state once main's kept list has come back. The kept list is only
 * a stand-in until the read answers, so it never replaces an answer that
 * came first.
 *
 * @param {?Object} shown The tab's state before it, or null.
 * @param {?Object} kept  The kept list, or null when main kept none.
 * @return {?Object} The tab's state after it.
 */
function withKept(shown, kept) {
	return shown || kept || null;
}

/**
 * What the finder does about one tab when it renders: nothing is read while
 * it is off screen, and each time it comes back each tab reads again as it
 * is shown, so a list from hours ago is not kept past main's ten minutes.
 *
 * @param {Object}  root0
 * @param {boolean} root0.enabled The finder is on screen.
 * @param {boolean} root0.read    This tab has read since the finder came on screen.
 * @return {('forget'|'read'|'none')} `forget` clears what was read, `read` reads this tab.
 */
function onShow({ enabled, read }) {
	if (!enabled) return 'forget';
	return read ? 'none' : 'read';
}

/**
 * Whether a tab's list may have been cut at Trac's cap. Measured on the list
 * as Trac sent it, before the availability filter.
 *
 * @param {Array} tickets The tab's tickets, unfiltered.
 * @return {string} The sentence to show, or ''.
 */
function cutShortNote(tickets) {
	if (!Array.isArray(tickets) || tickets.length < TRAC_LIST_CAP) return '';
	// translators: %d: how many tickets the finder reads from Trac at most.
	return sprintf(__('Only the %d most recently changed tickets are read from Trac.'), TRAC_LIST_CAP);
}

/**
 * One page of a tab's list, and what the pager says. The page asked for is
 * held to the pages there are, so a list that got shorter on a refresh shows
 * its last page rather than nothing.
 *
 * @param {Array}  tickets The tab's tickets.
 * @param {number} page    The page asked for, from 1.
 * @return {{tickets: Array, page: number, pages: number, isFirst: boolean, isLast: boolean, showing: string, position: string}} The page and its words.
 */
function finderPage(tickets, page) {
	const all = Array.isArray(tickets) ? tickets : [];
	const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
	const current = Math.min(Math.max(Number.isInteger(page) ? page : 1, 1), pages);
	const start = (current - 1) * PAGE_SIZE;
	const shown = all.slice(start, start + PAGE_SIZE);
	return {
		tickets: shown,
		page: current,
		pages,
		isFirst: current === 1,
		isLast: current === pages,
		// translators: 1: the number of the first ticket on this page, 2: the number of the last, 3: how many tickets there are in all.
		showing: all.length ? sprintf(_n('Showing %1$d–%2$d of %3$d ticket', 'Showing %1$d–%2$d of %3$d tickets', all.length), start + 1, start + shown.length, all.length) : '',
		// translators: 1: the page shown, 2: how many pages there are.
		position: sprintf(__('Page %1$d of %2$d'), current, pages)
	};
}

const localDate = (iso) => new Date(iso).toLocaleDateString();

/**
 * One ticket as a row. Trac's values stay as Trac wrote them; only the labels
 * are translated. Type and component are the line under the summary, so the
 * details hold the rest.
 *
 * @param {Object}   ticket               One ticket, as main answers it.
 * @param {Object}   [options]
 * @param {Function} [options.formatDate] Writes an ISO date the way the reader's locale does.
 * @return {{key: number, id: string, summary: string, url: string, meta: string, facts: Array<{id: string, label: string, value: string}>, description: string, truncated: boolean, hasDetails: boolean}} What to draw.
 */
function ticketRow(ticket, { formatDate = localDate } = {}) {
	const t = ticket || {};
	// The CSV is remote text, so a time that is not one is left out.
	const date = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? formatDate(iso) : '');
	const facts = [
		// translators: The label of the milestone a ticket is set for, such as "7.2" or "Awaiting Review".
		{ id: 'milestone', label: __('Milestone'), value: t.milestone || '' },
		// translators: The label of a Trac ticket's keywords, such as "has-patch".
		{ id: 'keywords', label: __('Keywords'), value: Array.isArray(t.keywords) ? t.keywords.join(' ') : '' },
		// translators: The label of when a Trac ticket was opened.
		{ id: 'opened', label: __('Opened'), value: date(t.time) },
		// translators: The label of when a Trac ticket last changed.
		{ id: 'changed', label: __('Last changed'), value: date(t.changetime) }
	].filter((fact) => fact.value);
	const description = typeof t.description === 'string' ? t.description.trim() : '';
	return {
		key: t.id,
		id: `#${t.id}`,
		summary: t.summary || '',
		url: t.url || '',
		meta: [t.type, t.component].filter(Boolean).join(' · '),
		facts,
		description,
		truncated: Boolean(t.descriptionTruncated),
		// "Show details" that opens onto nothing is worse than no button.
		hasDetails: facts.length > 0 || Boolean(description)
	};
}

module.exports = { TRAC_LIST_CAP, PAGE_SIZE, finderWords, finderTabs, availableTickets, finderStatus, withAnswer, withKept, onShow, cutShortNote, finderPage, ticketRow };
