'use strict';

// The one list sentence the renderer's modules share (#774): what it reads
// like at each length, and that the joining word is the translation's to say.

const test = require('node:test');
const assert = require('node:assert');
const { listOf } = require('../../src/renderer/list-of.cjs');

test('listOf: reads as a sentence rather than a join (#306)', () => {
	assert.strictEqual(listOf([]), '');
	assert.strictEqual(listOf(['a']), 'a');
	assert.strictEqual(listOf(['a', 'b']), 'a and b');
	assert.strictEqual(listOf(['a', 'b', 'c']), 'a, b and c');
});

test('listOf: the joining word is said in the locale, the items left as they are (#628)', (t) => {
	const { addFilter, removeFilter } = require('@wordpress/hooks');
	const { sprintf } = require('@wordpress/i18n');
	const { pseudoLocalize } = require('../../src/renderer/pseudo-locale.cjs');
	addFilter('i18n.gettext', 'test/pseudo-locale', (text) => pseudoLocalize(text));
	t.after(() => {
		removeFilter('i18n.gettext', 'test/pseudo-locale');
	});
	const pseudo = (format, ...args) => sprintf(pseudoLocalize(format), ...args);

	assert.strictEqual(listOf(['a']), 'a');
	assert.strictEqual(listOf(['a', 'b']), pseudo('%1$s and %2$s', 'a', 'b'));
	assert.strictEqual(listOf(['a', 'b', 'c']), pseudo('%1$s and %2$s', 'a, b', 'c'));
});
