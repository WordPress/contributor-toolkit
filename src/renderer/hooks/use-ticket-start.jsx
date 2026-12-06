import { useCallback, useEffect, useRef, useState } from 'react';
import { finderStartStep, sameTicket } from '../ticket-start.cjs';

/**
 * Starting work from the ticket finder (#745). Choosing a ticket is the
 * work-item card's own link, `link` (useSiteTicket's linkOfferedIssue), so
 * nothing here writes anything. What this adds is what the finder needs around
 * that link:
 *
 * - **Where the page goes after it.** A link can stop to ask what happens to
 *   loose edits on trunk, or be refused, and both are said in the card above
 *   the finder; one that goes through takes the finder, and the button that
 *   was pressed, off the page. When the link was started from the finder, the
 *   page moves to what the card says, or to the ticket now linked, and the
 *   focus goes with it where ticket-start.cjs says it should.
 * - **The finder after a ticket is linked.** It folds to one line under the
 *   card ("Looking for something else? Find another ticket"), which opens it
 *   again. Choosing a ticket from it switches, as the card's other lists do,
 *   and any switch folds it back.
 *
 * Which ticket the finder started is a ref, not state: it has to survive the
 * renders the link's own round trip causes, and nothing on screen depends on
 * it.
 *
 * @param {Object}   root0
 * @param {boolean}  root0.isActive     This site is the one on screen.
 * @param {?number}  root0.linkedTicket The ticket the site is linked to, or null.
 * @param {Function} root0.link         Links a ticket, given its number.
 * @param {boolean}  root0.saving       A link or a switch is running.
 * @param {boolean}  root0.asking       The card is asking what happens to loose edits.
 * @param {boolean}  root0.failed       The card is showing a refusal.
 * @param {Object}   root0.containerRef The site's view, where the linked ticket's heading is found.
 * @return {{start: Function, answerRef: Object, findingAnother: boolean, toggleFindAnother: Function}}
 *   `start` is the finder's onSelect; `answerRef` goes on the question and on
 *   the refusal, whichever of the two the card is showing.
 */
export function useTicketStart({ isActive, linkedTicket, link, saving, asking, failed, containerRef }) {
  const [findingAnother, setFindingAnother] = useState(false);
  const answerRef = useRef(null);
  const startedRef = useRef(null);
  const focusedRef = useRef(false);

  // Any change of ticket, chosen in the finder or anywhere else, folds the
  // finder that a linked ticket brought back.
  useEffect(() => { setFindingAnother(false); }, [linkedTicket]);

  const start = useCallback((ticket) => {
    startedRef.current = ticket.id;
    focusedRef.current = false;
    link(ticket.id);
  }, [link]);

  // Read each time the link pauses or finishes: the question is raised, a
  // refusal set and the new ticket named before `saving` drops, so by then
  // whichever it was is on screen. A question keeps the link the finder's,
  // so the focus still reaches the ticket once it is answered. A site that is
  // not on screen moves nothing, and the move waits for it to come back.
  useEffect(() => {
    if (saving || startedRef.current === null) return;
    const started = startedRef.current;
    const { move: answer, keep } = finderStartStep({ asking, failed, linked: sameTicket(started, linkedTicket), focused: focusedRef.current });
    if (!answer) {
      if (!keep) startedRef.current = null;
      return;
    }
    // A site not on screen keeps its move, whatever it is, until it comes back.
    if (!isActive) return;
    if (!keep) startedRef.current = null;
    // The ticket's heading is its link to Trac, a button, so it can take the
    // focus without being made focusable for this.
    const el = answer.target === 'answer' ? answerRef.current : containerRef.current?.querySelector('.ticket-heading h3 button');
    if (!el) return;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
    if (!answer.focus) return;
    const target = answer.target === 'answer' ? el.querySelector('button:not([disabled])') : el;
    target?.focus({ preventScroll: true });
    // Counted only once the question really has the focus: one asked while
    // another site was on screen still takes it when this site comes back.
    if (keep && target && target.ownerDocument.activeElement === target) focusedRef.current = true;
  }, [saving, asking, failed, linkedTicket, isActive, containerRef]);

  const toggleFindAnother = useCallback(() => setFindingAnother((open) => !open), []);

  return { start, answerRef, findingAnother, toggleFindAnother };
}
