import { useCallback, useEffect, useRef, useState } from 'react';
import { TICKET_VIEWS } from '../../trac-query.cjs';
import { availableTickets, cutShortNote, onShow, withAnswer, withKept } from '../ticket-finder.cjs';

/**
 * The ticket finder's lists (#745), one per tab. A tab shows the list main
 * kept at once, then reads again; main answers from its ten-minute keep
 * unless `force` is set, which Refresh and Try again do. Each tab keeps its
 * own answer and page, so a late answer lands in its own tab only.
 *
 * Nothing is read while `enabled` is false: a read can open Trac's
 * human-check window. Each time the finder comes back on screen, each tab
 * asks main again as it is shown, so a list from hours ago is not kept past
 * main's ten minutes.
 *
 * @param {Object}  root0
 * @param {boolean} root0.enabled The finder is on screen.
 * @return {Object} The shown tab's state, and what changes it.
 */
export function useTicketFinder({ enabled }) {
  const [view, setView] = useState(TICKET_VIEWS[0]);
  const [results, setResults] = useState({});
  const [loading, setLoading] = useState({});
  const [pages, setPages] = useState({});
  const readOnce = useRef(new Set());

  const read = useCallback(async (tab, force) => {
    setLoading((prev) => ({ ...prev, [tab]: true }));
    try {
      const answer = await window.api.findTracTickets(tab, { force });
      setResults((prev) => ({ ...prev, [tab]: withAnswer(prev[tab] || null, answer) }));
    } catch (e) {
      // The call itself failed; the list already shown stays under the failure.
      const failed = { ok: false, status: 'error', error: String(e?.message || e) };
      setResults((prev) => ({ ...prev, [tab]: withAnswer(prev[tab] || null, failed) }));
    } finally {
      setLoading((prev) => ({ ...prev, [tab]: false }));
    }
  }, []);

  useEffect(() => {
    const next = onShow({ enabled, read: readOnce.current.has(view) });
    if (next === 'forget') readOnce.current.clear();
    if (next !== 'read') return;
    readOnce.current.add(view);
    const tab = view;
    // The kept list, never over an answer that came first. Losing it costs
    // nothing: the read below answers either way, and says why if it fails.
    window.api.cachedTracTickets(tab).then((kept) => {
      setResults((prev) => ({ ...prev, [tab]: withKept(prev[tab] || null, kept) }));
    }).catch(() => {});
    read(tab, false);
  }, [enabled, view, read]);

  const result = results[view] || null;
  const raw = result?.tickets || [];
  const refresh = useCallback(() => read(view, true), [read, view]);
  const setPage = useCallback((page) => setPages((prev) => ({ ...prev, [view]: page })), [view]);

  return {
    view,
    setView,
    result,
    loading: Boolean(loading[view]),
    // The cut-short note stays on `raw`, since Trac's cap applies before the filter.
    tickets: availableTickets(view, raw),
    cutShort: cutShortNote(raw),
    page: pages[view] || 1,
    setPage,
    refresh
  };
}
