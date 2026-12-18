'use strict';

/**
 * Which of several overlapping reads of the same thing is the one to believe,
 * and what the others answer with.
 *
 * A site's status is read again whenever something may have changed it, and
 * two of those reads can be in flight at once: the window coming back into
 * focus while a build's end is reading too (#720). The answers do not have to
 * come back in the order the reads were started, and an older read that
 * answers last would put back what it saw before the newer one. This module
 * is the counter that tells them apart, kept out of the hook so the ordering
 * has a test.
 */

/**
 * Runs reads so that only the most recently started one counts.
 *
 * `run({ read, apply, settle })` calls `read()` at once and returns a
 * promise. When the read answers and no later `run` has started, `apply` is
 * called with the answer, then `settle`, and the promise resolves with the
 * answer. A read that fails, or whose `apply` throws, resolves with null
 * instead, and `settle` is still called.
 *
 * A read that a later `run` has superseded gets neither call, whether it
 * answered or failed, so it stores nothing and does not end a wait the latest
 * read is still in. It resolves with what the latest read resolves with, and
 * only once that one has, so whoever awaits any `run` continues after the
 * newest answer has been applied and never decides from an older one.
 *
 * @return {{run: (steps: {read: () => Promise<*>, apply: (value: *) => void, settle: () => void}) => Promise<*>}}
 */
function createLatestRead() {
	let latestId = 0;
	let latest = null;
	return {
		run({ read, apply, settle }) {
			latestId += 1;
			const id = latestId;
			const isLatest = () => id === latestId;
			// `latest` is read when this one answers, not when it starts: by then
			// it is the newest run's promise, which follows a newer one in turn.
			const answer = (async () => {
				try {
					const value = await read();
					if (!isLatest()) return latest;
					apply(value);
					return value;
				} catch {
					return isLatest() ? null : latest;
				} finally {
					if (isLatest()) settle();
				}
			})();
			latest = answer;
			return answer;
		}
	};
}

module.exports = { createLatestRead };
