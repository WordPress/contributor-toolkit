// Starting work from the ticket finder (#745). The finder lists tickets; what
// choosing one does is the work-item card's existing link (`sites:set-ticket`
// through useSiteTicket), so every guard that link has (a build running, a
// merge left in a terminal, the question about loose edits on trunk) applies
// unchanged. What is decided here is what each row's button says, whether it
// can be pressed, whether the finder is open or folded to its one line and
// what that line says, and where the page goes when a link started from the
// finder has finished.
'use strict';

const { __ } = require('@wordpress/i18n');

/**
 * Whether two ticket numbers are the same ticket, whichever of a number or a
 * string each one arrived as: the finder's are numbers from the CSV, the
 * card's is what the site record holds.
 *
 * @param {*} a
 * @param {*} b
 * @return {boolean}
 */
function sameTicket(a, b) {
	return a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);
}

/**
 * One finder row's button. A ticket the site already has work on is gone on
 * with, as the "Your tickets on this site" card says it, rather than started:
 * linking it switches to its branch and starts nothing new. The ticket the
 * site is on now has nowhere to go, so its button is held, and says so.
 *
 * @param {Object}  input
 * @param {number}  input.ticketId       The row's ticket.
 * @param {?number} [input.linkedTicket] The ticket the site is linked to, or null.
 * @param {?Array}  [input.branches]     As `branches:list` returned them.
 * @param {?string} [input.reason]       Why ticket actions are held right now (ticketActionDisabledReason), or null.
 * @return {{label: string, reason: ?string}} What the button says, and why it is held, if it is.
 */
function startButton({ ticketId, linkedTicket = null, branches = [], reason = null }) {
	if (sameTicket(ticketId, linkedTicket)) {
		return { label: __('Work on this ticket'), reason: __('You are already working on this ticket.') };
	}
	const hasWork = (Array.isArray(branches) ? branches : []).some((b) => b && sameTicket(b.ticketId, ticketId));
	return {
		label: hasWork ? __('Continue this ticket') : __('Work on this ticket'),
		reason: reason || null
	};
}

/**
 * The line under a linked ticket that brings the finder back, and what its
 * button says while the finder is open.
 *
 * @param {boolean} open Whether the finder is showing.
 * @return {{lead: string, action: string}}
 */
function findAnotherWords(open) {
	return {
		lead: __('Looking for something else?'),
		action: open ? __('Hide the ticket finder') : __('Find another ticket')
	};
}

/**
 * Whether the site view shows the finder, the line that folds it, both or
 * neither. The finder is for a set-up Core site: with no ticket linked it is
 * open, the way in; with one linked it folds to its line, which opens it
 * again to switch.
 *
 * @param {Object}  input
 * @param {boolean} input.setUp          The site is past its setup wizard.
 * @param {boolean} input.trac           The site works on Trac tickets.
 * @param {?number} input.linkedTicket   The ticket the site is linked to, or null.
 * @param {boolean} input.findingAnother The folded finder has been opened.
 * @return {{finder: boolean, foldLine: boolean}}
 */
function finderPlacement({ setUp, trac, linkedTicket, findingAnother }) {
	if (!setUp || !trac) return { finder: false, foldLine: false };
	const linked = linkedTicket !== null && linkedTicket !== undefined && linkedTicket !== '';
	return { finder: !linked || Boolean(findingAnother), foldLine: linked };
}

/**
 * Where the page goes when a link started from the finder has finished.
 *
 * - A question about loose edits, or a refusal, is said in the work-item card,
 *   above the finder, so a contributor who chose a ticket further down the
 *   list would otherwise be left looking at a list that did not move. The
 *   question takes the focus, since it waits for an answer; a refusal is read
 *   out by its own `role="alert"`.
 * - A link that went through takes the finder, and the button that was
 *   pressed, off the page, so the focus goes to the ticket now linked rather
 *   than to nowhere.
 *
 * @param {Object}  answer
 * @param {boolean} answer.asking The card is asking what happens to loose edits.
 * @param {boolean} answer.failed The card is showing a refusal.
 * @param {boolean} answer.linked The ticket chosen is the one now linked.
 * @return {?{target: ('answer'|'ticket'), focus: boolean}} Null when nothing moves.
 */
function finderStartAnswer({ asking, failed, linked }) {
	if (asking) return { target: 'answer', focus: true };
	if (failed) return { target: 'answer', focus: false };
	if (linked) return { target: 'ticket', focus: true };
	return null;
}

/**
 * What to do each time a link started from the finder pauses or finishes,
 * and whether to keep remembering that the finder started it.
 *
 * A question about loose edits is a pause, not the end: the link carries on
 * once it is answered, and the focus has to reach the ticket then, so the
 * finder's link is remembered through it. The question takes the focus once,
 * when it first appears. Anything else ends the link, and a question closed
 * without an answer ends it with nothing to move, so a later link from the
 * card cannot pick it up.
 *
 * A site that is not on screen moves nothing: whatever move it has waits,
 * with the link kept, until the site is shown again, so a contributor who
 * looked at another site meanwhile still lands on the question, the refusal
 * or the ticket when they come back.
 *
 * @param {Object}  root0
 * @param {boolean} root0.asking       The card is asking what happens to loose edits.
 * @param {boolean} root0.failed       The card is showing a refusal.
 * @param {boolean} root0.linked       The ticket chosen is the one now linked.
 * @param {boolean} root0.focused      The question already took the focus for this link.
 * @param {boolean} [root0.shown=true] The site is the one on screen.
 * @return {{move: ?{target: ('answer'|'ticket'), focus: boolean}, keep: boolean}} Where the page goes, if anywhere, and whether the link is still the finder's.
 */
function finderStartStep({ asking, failed, linked, focused, shown = true }) {
	const step = asking
		? { move: focused ? null : finderStartAnswer({ asking }), keep: true }
		: { move: finderStartAnswer({ asking, failed, linked }), keep: false };
	if (!shown && step.move) return { move: null, keep: true };
	return step;
}

module.exports = { sameTicket, startButton, findAnotherWords, finderPlacement, finderStartAnswer, finderStartStep };
