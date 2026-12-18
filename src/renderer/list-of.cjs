// A list said the way a person reads one (#774).
//
// Several sentences name a handful of things in a row: the files a patch
// lands on, the issues a pull request fixes, the files still in conflict. One
// definition, so they share one translatable string and its comment says
// nothing about what is being listed. DOM-free and free of Node, like the
// modules that use it: the renderer bundle imports it, `node --test` requires
// it, and main reaches it through merge-in-progress.cjs.
'use strict';

const { __, sprintf } = require('@wordpress/i18n');

/**
 * `a`, `a and b`, `a, b and c` — a list a person reads rather than a join.
 *
 * @param {string[]} items
 * @return {string}
 */
function listOf(items) {
	if (items.length <= 1) return items[0] || '';
	// translators: 1: every item of a list but the last, separated by commas. 2: the last item of the list.
	return sprintf(__('%1$s and %2$s'), items.slice(0, -1).join(', '), items[items.length - 1]);
}

module.exports = { listOf };
