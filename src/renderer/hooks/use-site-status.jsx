import { useCallback, useEffect, useRef, useState } from 'react';
import { createLatestRead } from '../latest-read.cjs';

// What the main process says about a site (#554): whether it is installed and
// built, which ticket it is working on, what is applied to it, how old its
// trunk is, and the two states the app only reads and refuses to write over,
// a site the old engine made and a merge left unfinished outside the app.
//
// `loadStatus` reads all of it in one answer. It runs when the site's view
// mounts, which is when the site joins the list and not when it is first
// shown: for the sites already listed, as the app opens. It runs again when
// whoever calls it has changed what it would say: an install or a build
// ending, a ticket linked, left, switched or moved onto trunk, a ticket's
// work deleted when that leaves the checkout on trunk, an apply, a revert or
// a pull request switch landing on disk and again ending however it ends, an
// update, the setup chain, and the window coming back into focus while the
// site is the one on screen.
//
// `loadStatus` returns the status as well as storing it. The setup chain
// re-probes when a clone finishes and decides from that read, which React has
// not committed yet. It keeps its identity for as long as `sitePath` does, and
// the effect that calls it on mount depends on that: `metaPatchRef` is a ref
// for the same reason, so that a parent handing down a new callback does not
// read the status again.
//
// Two reads can overlap, the window coming back into focus while a build's
// end reads too, and the older one can answer last (#720). Only the read
// started last is applied: an older one stores nothing, sends nothing to
// `metaPatchRef` and leaves `statusLoading` set, which the latest read clears
// when it answers. The older call then resolves with what the latest one
// returns, once that one has answered, and never with its own read. So a
// caller that awaits `loadStatus` continues after the newest status is
// stored, and the setup chain, the one caller that reads the return value,
// decides from the newest read; a null there would have read as a failed read
// and kept the chain from starting. Null still means the read that counted
// failed, which for an older call includes the latest one failing after its
// own read answered. The counting, and the choice of which read is applied,
// are in latest-read.cjs.
//
// Not everything here comes from that one answer. Five setters are handed
// out, and what they set can be newer than the rest until the next read:
// linking or leaving a ticket sets `tracTicket` and `ticketBehindTrunk` and
// then reads the status, so until that read answers the screen shows the new
// ticket beside the old branch's applied patch; moving a ticket onto trunk clears
// `ticketBehindTrunk` the same way; the dev server's start asks the main
// process itself whether the site is built and copies that into `hasBuilt`;
// skipping the first-run checklist sets `skipInit`; and discarding every
// change clears `appliedPatch`, with no read after it. The other nine change
// only through `loadStatus`.
export function useSiteStatus({ sitePath, metaPatchRef }) {
  const [hasNodeModules, setHasNodeModules] = useState(false);
  const [installFailed, setInstallFailed] = useState(false);
  // How the last npm run build ended, kept in the site's meta by main.js like
  // the install's (#503): build/'s marker is written part-way through a build,
  // so without it a build that failed late read as complete after a restart.
  const [buildFailed, setBuildFailed] = useState(false);
  const [hasBuilt, setHasBuilt] = useState(false);
  const [skipInit, setSkipInit] = useState(false);
  const [statusLoading, setStatusLoading] = useState(true);
  // Trac ticket association (#109)
  const [tracTicket, setTracTicket] = useState(null);
  const [ticketBehindTrunk, setTicketBehindTrunk] = useState(false);
  // A site the old engine made (#385): read, never written.
  const [legacy, setLegacy] = useState(false);
  // A merge started outside the app and not finished (#352): read, and
  // every checkout write refused until a terminal ends it.
  const [mergeInProgress, setMergeInProgress] = useState(null);
  // What the site's status says about its trunk (#94): the date of the commit
  // it is on, and whether an update was left incomplete. The update itself is
  // useTrunkUpdate.
  const [trunkDate, setTrunkDate] = useState(null);
  const [updateIncomplete, setUpdateIncomplete] = useState(false);
  const [appliedPatch, setAppliedPatch] = useState(null);
  const [pullRequest, setPullRequest] = useState(null);

  const statusReadsRef = useRef(createLatestRead());
  const loadStatus = useCallback(()=>statusReadsRef.current.run({
    read: ()=>{
      setStatusLoading(true);
      return window.api.getSiteStatus(sitePath);
    },
    // Called for the latest read only, as `settle` is (#720).
    apply: (s)=>{
      setHasNodeModules(Boolean(s?.hasNodeModules));
      setInstallFailed(Boolean(s?.installFailed));
      setBuildFailed(Boolean(s?.buildFailed));
      setHasBuilt(Boolean(s?.hasBuilt));
      setSkipInit(Boolean(s?.skipInitWizard));
      setTrunkDate(s?.trunkDate || null);
      setUpdateIncomplete(Boolean(s?.updateIncomplete));
      setTracTicket(s?.tracTicket || null);
      setTicketBehindTrunk(Boolean(s?.ticketBehindTrunk));
      setLegacy(Boolean(s?.legacy));
      setMergeInProgress(s?.mergeInProgress || null);
      setAppliedPatch(s?.appliedPatch || null);
      setPullRequest(s?.pullRequest || null);
      if (metaPatchRef.current) {
        // A null trunkDate here means the git read failed (e.g. clone still
        // running) — keep whatever the sidebar already shows in that case.
        const patch = { updateIncomplete: Boolean(s?.updateIncomplete), tracTicket: s?.tracTicket || null };
        if (s?.trunkDate) patch.trunkDate = s.trunkDate;
        metaPatchRef.current(sitePath, patch);
      }
    },
    settle: ()=>setStatusLoading(false)
    // The run resolves with the status as well as storing it: the setup chain
    // (#246) re-probes when the clone finishes and has to decide from that
    // read, not from state React has not committed yet.
  }), [sitePath, metaPatchRef]);
  useEffect(()=>{ loadStatus(); }, [loadStatus]);

  return {
    hasNodeModules,
    installFailed,
    buildFailed,
    hasBuilt,
    setHasBuilt,
    skipInit,
    setSkipInit,
    statusLoading,
    tracTicket,
    setTracTicket,
    ticketBehindTrunk,
    setTicketBehindTrunk,
    legacy,
    mergeInProgress,
    trunkDate,
    updateIncomplete,
    appliedPatch,
    setAppliedPatch,
    pullRequest,
    loadStatus
  };
}
