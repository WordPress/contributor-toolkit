'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createLatestRead } = require('../../src/renderer/latest-read.cjs');

/**
 * A promise settled by hand, so a test decides the order answers come back in.
 *
 * @return {{promise: Promise<*>, resolve: Function, reject: Function}}
 */
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

/**
 * A read wired the way the status hook wires one: loading is set when the
 * read starts, `apply` stores the answer, `settle` clears loading. Which of
 * the two are called, and when, is the module's decision.
 *
 * @param {Object} reads   A createLatestRead().
 * @param {Object} screen  Where the answer is stored: { status, loading, applied }.
 * @param {Object} pending The deferred answer of this read.
 * @return {Promise<*>}
 */
function load(reads, screen, pending) {
	return reads.run({
		read: () => {
			screen.loading = true;
			return pending.promise;
		},
		apply: (status) => {
			screen.status = status;
			screen.applied.push(status);
		},
		settle: () => { screen.loading = false; }
	});
}

test('a single read stores its answer, clears loading and returns it', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const only = deferred();

	const result = load(reads, screen, only);
	assert.strictEqual(screen.loading, true);
	only.resolve({ buildFailed: false });

	assert.deepStrictEqual(await result, { buildFailed: false });
	assert.deepStrictEqual(screen.status, { buildFailed: false });
	assert.strictEqual(screen.loading, false);
});

// The bug in #720: the focus reload read the meta before the build's outcome
// was written, the build's own reload read it after, and the focus reload
// answered last and put the old outcome back.
test('an older read that answers after the newer one stores nothing', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const older = deferred();
	const newer = deferred();

	const olderResult = load(reads, screen, older);
	const newerResult = load(reads, screen, newer);

	newer.resolve({ buildFailed: false, hasBuilt: true });
	await newerResult;
	older.resolve({ buildFailed: true, hasBuilt: false });
	await olderResult;

	assert.deepStrictEqual(screen.status, { buildFailed: false, hasBuilt: true });
	assert.deepStrictEqual(screen.applied, [{ buildFailed: false, hasBuilt: true }]);
	assert.strictEqual(screen.loading, false);
});

test('a superseded read resolves with the latest read\'s answer, not its own and not null', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const older = deferred();
	const newer = deferred();

	const olderResult = load(reads, screen, older);
	const newerResult = load(reads, screen, newer);

	newer.resolve({ hasNodeModules: true });
	older.resolve({ hasNodeModules: false });

	assert.deepStrictEqual(await olderResult, { hasNodeModules: true });
	assert.deepStrictEqual(await newerResult, { hasNodeModules: true });
});

// An older read answering first must not release whoever awaits it, nor
// clear loading, while the read that counts is still in flight.
test('an older read that answers first waits for the latest and leaves loading set', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const older = deferred();
	const newer = deferred();
	let olderSettled = false;

	const olderResult = load(reads, screen, older).then((value) => { olderSettled = true; return value; });
	const newerResult = load(reads, screen, newer);

	older.resolve({ hasBuilt: false });
	await new Promise((resolve) => setImmediate(resolve));

	assert.strictEqual(olderSettled, false);
	assert.strictEqual(screen.loading, true);
	assert.deepStrictEqual(screen.applied, []);

	newer.resolve({ hasBuilt: true });

	assert.deepStrictEqual(await olderResult, { hasBuilt: true });
	assert.deepStrictEqual(await newerResult, { hasBuilt: true });
	assert.deepStrictEqual(screen.applied, [{ hasBuilt: true }]);
	assert.strictEqual(screen.loading, false);
});

test('with three overlapping reads only the last started is stored, whatever order they answer in', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const first = deferred();
	const second = deferred();
	const third = deferred();

	const results = [load(reads, screen, first), load(reads, screen, second), load(reads, screen, third)];

	second.resolve('second');
	third.resolve('third');
	first.resolve('first');

	assert.deepStrictEqual(await Promise.all(results), ['third', 'third', 'third']);
	assert.deepStrictEqual(screen.applied, ['third']);
	assert.strictEqual(screen.loading, false);
});

test('an older read that fails after the newer one answered changes nothing', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const older = deferred();
	const newer = deferred();

	const olderResult = load(reads, screen, older);
	const newerResult = load(reads, screen, newer);

	newer.resolve('newer');
	await newerResult;
	older.reject(new Error('read failed'));

	assert.strictEqual(await olderResult, 'newer');
	assert.deepStrictEqual(screen.applied, ['newer']);
	assert.strictEqual(screen.loading, false);
});

test('when the latest read fails, it and the read it superseded both answer null and loading clears', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const older = deferred();
	const newer = deferred();

	const olderResult = load(reads, screen, older);
	const newerResult = load(reads, screen, newer);

	older.resolve('older');
	newer.reject(new Error('read failed'));

	assert.strictEqual(await newerResult, null);
	assert.strictEqual(await olderResult, null);
	assert.deepStrictEqual(screen.applied, []);
	assert.strictEqual(screen.loading, false);
});

test('reads that do not overlap each store their own answer', async () => {
	const reads = createLatestRead();
	const screen = { status: null, loading: false, applied: [] };
	const first = deferred();
	const second = deferred();

	const firstResult = load(reads, screen, first);
	first.resolve('first');
	assert.strictEqual(await firstResult, 'first');

	const secondResult = load(reads, screen, second);
	second.resolve('second');
	assert.strictEqual(await secondResult, 'second');

	assert.deepStrictEqual(screen.applied, ['first', 'second']);
});

test('a read whose apply throws answers null and still clears loading', async () => {
	const reads = createLatestRead();
	let loading = true;

	const result = await reads.run({
		read: async () => 'answer',
		apply: () => { throw new Error('apply failed'); },
		settle: () => { loading = false; }
	});

	assert.strictEqual(result, null);
	assert.strictEqual(loading, false);
});
