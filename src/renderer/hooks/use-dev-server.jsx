import { useCallback, useEffect, useRef, useState } from 'react';
import { __, sprintf } from '@wordpress/i18n';
import { serveWithoutWatch } from '../dev-server-command.cjs';

// The site's dev server (#554): whether it is starting or up, its address, and
// what starts and stops it, which the header's menu and the details each
// have a control for (#557), as the setup checklist has before them.
//
// Starting is a sequence. The server serves build/, so a start first makes
// sure there is one: it starts the build watch and hangs the server's start
// off the watch being ready, or, on a project whose watcher would remove a
// build that is already there, starts the server at once. Then the server
// boots, which takes a while, can fail, and can be overtaken by a stop. The
// refs here are the guards for that: one start at a time, a stop that was
// asked for told from an exit that was not, a boot that was abandoned not
// brought back by a late answer.
//
// The server is the thing that brings the rest of a running site to life, so
// what it needs from the other domains comes in as arguments. `startBuildWatch`,
// `watchStateRef` and `buildInterruptedRef` are the build watch and the state
// of build/. `appendRuntime` and `ensureStick` are the Server tab of the
// logs, `revealServerLog` brings that tab up for a server that could not
// start or went by itself, which the details say in a line that points
// there (#558), and `startDebugTail` and `stopDebugTail` are its debug.log
// tail.
// `listenForMail`, `stopListeningForMail` and `loadMail` are the site's mail.
// `hasBuilt`, `setHasBuilt` and `skipInit` are what the site's status says,
// and `projectBuild` is the project's build plan. `confirm` says, in the
// window's notices, that a start was refused for want of a build.
//
// `toggleDevServer` is what each of them does. `serverXdebug` is whether the
// running server started with Xdebug, and `serverXdebugHeldBy` the site whose
// server had it when this one started without it. `isServerStarting`,
// `isDevProcessActive` and `serverFailure` are what the page's words about
// the server are decided from, in site-processes.cjs, and `startElapsed` is
// how long a start has been going.
export function useDevServer({ sitePath, confirm, projectBuild, hasBuilt, setHasBuilt, skipInit, appendRuntime, revealServerLog, ensureStick, startDebugTail, stopDebugTail, listenForMail, stopListeningForMail, loadMail, startBuildWatch, watchStateRef, buildInterruptedRef }) {
  const [serverUrl, setServerUrl] = useState('');
  // Whether the running server started with Xdebug (#723), which is what the
  // page shows: the setting applies only at the next start.
  const [serverXdebug, setServerXdebug] = useState(false);
  // One running server has Xdebug at a time, so a server started while
  // another site's had it started without it: that site's path, or null.
  const [serverXdebugHeldBy, setServerXdebugHeldBy] = useState(null);
  const [starting, setStarting] = useState(false);
  const [running, setRunning] = useState(false);
  const [waitingForWatch, setWaitingForWatch] = useState(false);
  // How the last run ended, when it ended badly: 'stopped' for a server that
  // went by itself, 'start' for one that could not start. The page says it
  // until the server is started again.
  const [serverFailure, setServerFailure] = useState('');
  const serverStartRequestedRef = useRef(false);
  const stoppingRef = useRef(false);
  // True from a Stop we asked for until the server reports it has exited.
  // playground:stop returns once the signal is sent, and the 'stopped' event
  // arrives after stopDevServer has already cleared stoppingRef; without this
  // every ordinary stop read as a crash, and the crash path killed "the last
  // script in the directory", the watcher (#488).
  const serverStopRequestedRef = useRef(false);
  const runningRef = useRef(false);
  const waitingForWatchRef = useRef(false);
  // "A dev-server boot is in progress or live." The terminal lock used to double
  // as this signal, but the watcher no longer holds that lock (#247), so
  // startPhpServer needs its own flag to know the boot was not aborted.
  const devServerActiveRef = useRef(false);
  // Moves on at each stop, so that a start that was stopped while it started
  // (#723) is told apart by what it hears back afterwards: its address, its
  // exit and its failed reply are of a start that is over, and are not a
  // running server, a crash or a start that failed.
  const startGenerationRef = useRef(0);

  useEffect(() => { runningRef.current = running; }, [running]);
  useEffect(() => { waitingForWatchRef.current = waitingForWatch; }, [waitingForWatch]);

  const stopDevServer = useCallback(async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    startGenerationRef.current += 1;
    if (runningRef.current) serverStopRequestedRef.current = true;
    devServerActiveRef.current = false;
    setWaitingForWatch(false);
    waitingForWatchRef.current = false;
    serverStartRequestedRef.current = false;
    try { await window.api.stopServer(sitePath); } catch {}
    // Said only now: until main has answered, a start asked for would find
    // this stop still going and never run (#723).
    setStarting(false);
    stopDebugTail();
    stopListeningForMail();
    setRunning(false);
    runningRef.current = false;
    setServerUrl('');
    setServerXdebug(false);
    setServerXdebugHeldBy(null);
    stoppingRef.current = false;
    waitingForWatchRef.current = false;
    // The watcher is independent now (#247): stopping the dev server leaves it
    // running, so a contributor can keep compiling on save without serving the
    // site. Stopping it is its own control's business. The server holds
    // neither the terminal nor a script run, so a stop leaves those alone:
    // a start cancelled during the build before the watch leaves that build
    // the terminal's, for Ctrl+C to stop (#723).
  }, [setRunning, setServerUrl, setStarting, setWaitingForWatch, sitePath, stopDebugTail, stopListeningForMail]);

  const startPhpServer = useCallback(async () => {
    if (serverStartRequestedRef.current || stoppingRef.current || !devServerActiveRef.current) {
      serverStartRequestedRef.current = false;
      return;
    }
    serverStartRequestedRef.current = true;
    serverStopRequestedRef.current = false;
    const generation = startGenerationRef.current;
    const over = () => generation !== startGenerationRef.current;
    setWaitingForWatch(false);
    waitingForWatchRef.current = false;
    ensureStick('runtime');
    setStarting(true);
    // Subscribe to SMTP events before starting to avoid missing early events
    listenForMail();
    // And debug.log is tailed from before the server starts, for the same
    // reason and one more: what the file holds when the tail starts is what
    // earlier runs left, shown and not counted as unseen (#558). Started
    // after the server was up, the tail took whatever WordPress had logged
    // while it booted for an earlier run's as well.
    await startDebugTail();
    // Cancelled while the tail came up: main had no start to cancel then, so
    // asking now would spawn a server nothing in the window can stop.
    if (over()) return;
    try {
      const res = await window.api.startServer(
        sitePath,
        (p)=>appendRuntime(p.data || ''),
        (url, xdebug, xdebugHeldBy)=>{
          if (stoppingRef.current || over()) {
            serverStartRequestedRef.current = false;
            return;
          }
          const u = url.replace(/\/$/,'/');
          setServerUrl(u);
          setServerXdebug(xdebug);
          setServerXdebugHeldBy(xdebugHeldBy);
          window.api.openExternal(u);
          setRunning(true);
          runningRef.current = true;
          setStarting(false);
          serverStartRequestedRef.current = false;
        },
        ()=>{
          if (over()) return;
          const requested = serverStopRequestedRef.current;
          serverStopRequestedRef.current = false;
          setRunning(false); runningRef.current = false; setServerUrl(''); setServerXdebug(false); setServerXdebugHeldBy(null); serverStartRequestedRef.current = false;
          // A stop the user did not ask for is a crash: say so, and tear the
          // server session down instead of leaving its controls at
          // "Starting development server…" forever (issue #73). The watcher
          // is not part of that session (#247) and is left running.
          if (!stoppingRef.current && !requested) {
            // The menu item by the words the menu shows it with.
            appendRuntime(`${sprintf(
              // translators: %s: the item in the Help menu that opens the app's log, "Open App Log".
              __('Dev server stopped unexpectedly (see Help → %s for details).'),
              __('Open App Log')
            )}\n`);
            setServerFailure('stopped');
            revealServerLog();
            stopDevServer().catch(() => {});
          }
        }
      );
      // A failed start reports through the return value, not an exception.
      // This also covers spawn failures that never produce a "stopped" event.
      if (over()) return;
      if (res && res.ok === false && !stoppingRef.current && !runningRef.current) {
        // translators: %s: why the server did not start.
        appendRuntime(`${sprintf(__('Dev server failed to start: %s'), res.error || __('unknown error'))}\n`);
        setServerFailure('start');
        revealServerLog();
        stopDevServer().catch(() => {});
        return;
      }
    } catch (error) {
      if (over()) return;
      // translators: %s: why the server did not start.
      appendRuntime(`${sprintf(__('Failed to start PHP server: %s'), error && error.message ? error.message : String(error))}\n`);
      setServerFailure('start');
      revealServerLog();
      setStarting(false);
      serverStartRequestedRef.current = false;
      runningRef.current = false;
      devServerActiveRef.current = false;
      // This way out does not go through stopDevServer, which is what ends
      // the tail and the mail subscription everywhere else.
      stopDebugTail();
      stopListeningForMail();
      return;
    }
    await loadMail();
  }, [appendRuntime, ensureStick, listenForMail, loadMail, revealServerLog, setRunning, setServerUrl, setStarting, sitePath, startDebugTail, stopDebugTail, stopDevServer, stopListeningForMail]);

  const toggleDevServer = async ()=>{
    // A stop is going, a cancel's included: the press waits for it to end.
    if (stoppingRef.current) return;
    if (!running) {
      // A start is already queued behind the watch (or in flight): a press
      // now cancels it (#723), and never queues a second server start (#488).
      if (devServerActiveRef.current) {
        appendRuntime(`${__('Dev server start cancelled.')}\n`);
        await stopDevServer();
        return;
      }
      if (!skipInit && !hasBuilt) { confirm(__('Please complete the full build before starting the dev server. You can also skip the wizard.'), { tone: 'error' }); return; }
      serverStartRequestedRef.current = false;
      devServerActiveRef.current = true;
      setServerFailure('');
      setStarting(true);
      // This start's generation, which a cancel moves on: taken before the
      // read below, so a cancel during it ends the start there (#723).
      const generation = startGenerationRef.current;
      const current = () => generation === startGenerationRef.current;
      // A built site whose watch would first remove build/ (Gutenberg's npm run
      // dev, #488) has nothing to wait for: the server starts on the build/ it
      // has, in seconds instead of the watch's rebuild (#499). The watch stays
      // where the contributor left it; Start build watch, or an apply, brings
      // it up when it is wanted. The rule, including what a watch already up
      // or cut short means, is serveWithoutWatch's. "Built" is read afresh:
      // the state copy is as old as the last status poll, and build/ may
      // have gone since (a watch rebuild, a clean by hand). Whether the last
      // npm run build failed comes with the same read (#721); a status that
      // cannot be read leaves it false, as it leaves "built" as it was.
      let builtNow = hasBuilt;
      let buildFailedNow = false;
      try { const fresh = await window.api.getSiteStatus(sitePath); builtNow = Boolean(fresh?.hasBuilt); buildFailedNow = Boolean(fresh?.buildFailed); setHasBuilt(builtNow); } catch {}
      if (!current()) return;
      if (serveWithoutWatch({ hasBuilt: builtNow, watchState: watchStateRef.current, buildInterrupted: buildInterruptedRef.current, buildFailed: buildFailedNow }, projectBuild)) {
        // translators: %s: the folder the site is served from, build/.
        appendRuntime(`${sprintf(__('%s is complete: starting the server without the build watch. Start build watch to compile edits on save.'), 'build/')}\n`);
        startPhpServer().catch(() => {});
        return;
      }
      // The server needs build/ on disk, which the build watch guarantees. Start
      // the watch first (automatically, if it is not already running) and hang
      // the server start off its readiness — the watch stays independent after.
      // The watch keeps every start's wait, a cancelled one's too, so each
      // answers only while its own start is the one going (#723).
      startBuildWatch({
        onReady: () => { if (current()) startPhpServer().catch(() => {}); },
        // The watch never got to a complete build/: nothing to serve, so the
        // server goes back to offering a start instead of starting forever.
        onFail: () => {
          if (!current() || serverStartRequestedRef.current) return;
          devServerActiveRef.current = false;
          setStarting(false);
          // translators: %s: the folder the site is served from, build/.
          appendRuntime(`${sprintf(__('Dev server start cancelled: the build watch stopped before %s was complete. Start it again once the watch is running.'), 'build/')}\n`);
        }
      });
    } else {
      // Only the server. The watch is independent (#247), and this branch
      // used to kill it by accident: killCurrent with no tracked run falls
      // back to the last script in the directory, which is the watcher. On
      // Core that cost a cheap grunt restart nobody noticed; on Gutenberg
      // it is the whole 20 s rebuild on every Stop/Start (#488).
      await stopDevServer();
    }
  };
  const isServerStarting = waitingForWatch || (starting && !serverUrl);
  const isDevProcessActive = running || isServerStarting;
  // Elapsed-seconds counter for the starting state, so a slow boot is
  // distinguishable from a hang (issue #73).
  const [startElapsed, setStartElapsed] = useState(0);
  useEffect(() => {
    if (!isServerStarting) {
      setStartElapsed(0);
      return undefined;
    }
    const id = setInterval(() => setStartElapsed((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [isServerStarting]);

  return {
    serverUrl,
    serverXdebug,
    serverXdebugHeldBy,
    starting,
    running,
    isServerStarting,
    isDevProcessActive,
    serverFailure,
    startElapsed,
    toggleDevServer
  };
}
