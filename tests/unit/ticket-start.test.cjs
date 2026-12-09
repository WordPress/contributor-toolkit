'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sameTicket, startButton, findAnotherWords, finderPlacement, finderStartAnswer, finderStartStep } = require('../../src/renderer/ticket-start.cjs');

const branch = (ticketId) => ({ ref: `ticket/${ticketId}`, ticketId, baseOid: 'abc123', lastUsedAt: null });
const HELD = 'Wait for the build to finish.';

// --- sameTicket ---------------------------------------------------------------

test('sameTicket: a number and its string are the same ticket (#745)', () => {
	assert.equal(sameTicket(61234, '61234'), true);
	assert.equal(sameTicket('61234', 61234), true);
	assert.equal(sameTicket(61234, 61235), false);
});

test('sameTicket: nothing is never a ticket, not even another nothing', () => {
	assert.equal(sameTicket(null, null), false);
	assert.equal(sameTicket(undefined, undefined), false);
	assert.equal(sameTicket(61234, null), false);
	assert.equal(sameTicket(null, 61234), false);
});

// --- startButton --------------------------------------------------------------

test('startButton: a ticket with no work on the site is started (#745)', () => {
	assert.deepEqual(startButton({ ticketId: 61234 }), { label: 'Work on this ticket', reason: null });
	assert.deepEqual(startButton({ ticketId: 61234, branches: [branch(60001)] }), { label: 'Work on this ticket', reason: null });
});

test('startButton: a ticket the site already has a branch for is continued, not started', () => {
	assert.deepEqual(startButton({ ticketId: 61234, branches: [branch(60001), branch(61234)] }), { label: 'Continue this ticket', reason: null });
});

test('startButton: the ticket the site is on is held, and says why, whatever else holds the card', () => {
	const linked = { label: 'Work on this ticket', reason: 'You are already working on this ticket.' };
	assert.deepEqual(startButton({ ticketId: 61234, linkedTicket: 61234, branches: [branch(61234)] }), linked);
	assert.deepEqual(startButton({ ticketId: 61234, linkedTicket: '61234', reason: HELD }), linked);
});

test('startButton: what holds every ticket action holds the finder\'s too', () => {
	assert.deepEqual(startButton({ ticketId: 61234, reason: HELD }), { label: 'Work on this ticket', reason: HELD });
	assert.deepEqual(startButton({ ticketId: 61234, linkedTicket: 60001, branches: [branch(61234)], reason: HELD }), { label: 'Continue this ticket', reason: HELD });
});

test('startButton: a branch list that is missing or holds a branch with no ticket is read as no work', () => {
	assert.equal(startButton({ ticketId: 61234, branches: null }).label, 'Work on this ticket');
	assert.equal(startButton({ ticketId: 61234, branches: [null, { ref: 'my-branch' }] }).label, 'Work on this ticket');
});

// --- findAnotherWords ---------------------------------------------------------

test('findAnotherWords: the folded finder offers itself, and the open one offers to fold', () => {
	assert.deepEqual(findAnotherWords(false), { lead: 'Looking for something else?', action: 'Find another ticket' });
	assert.deepEqual(findAnotherWords(true), { lead: 'Looking for something else?', action: 'Hide the ticket finder' });
});

// --- finderStartAnswer --------------------------------------------------------

test('finderStartAnswer: a question is brought into view and given the focus', () => {
	assert.deepEqual(finderStartAnswer({ asking: true, failed: false, linked: false }), { target: 'answer', focus: true });
});

test('finderStartAnswer: a refusal is brought into view, and its alert speaks for it', () => {
	assert.deepEqual(finderStartAnswer({ asking: false, failed: true, linked: false }), { target: 'answer', focus: false });
});

test('finderStartAnswer: a link that went through takes the focus to the ticket, since the button pressed is gone', () => {
	assert.deepEqual(finderStartAnswer({ asking: false, failed: false, linked: true }), { target: 'ticket', focus: true });
});

test('finderStartAnswer: a link that ended with nothing to say and nothing linked moves nothing', () => {
	assert.equal(finderStartAnswer({ asking: false, failed: false, linked: false }), null);
});

// --- finderPlacement ----------------------------------------------------------

test('finderPlacement: a set-up Core site with no ticket shows the finder open, and no line', () => {
	assert.deepEqual(finderPlacement({ setUp: true, trac: true, linkedTicket: null, findingAnother: false }), { finder: true, foldLine: false });
});

test('finderPlacement: a linked ticket folds the finder to its line, which opens it again', () => {
	assert.deepEqual(finderPlacement({ setUp: true, trac: true, linkedTicket: 60001, findingAnother: false }), { finder: false, foldLine: true });
	assert.deepEqual(finderPlacement({ setUp: true, trac: true, linkedTicket: 60001, findingAnother: true }), { finder: true, foldLine: true });
});

test('finderPlacement: a site still being set up, or one on GitHub issues, has neither', () => {
	for (const findingAnother of [false, true]) {
		assert.deepEqual(finderPlacement({ setUp: false, trac: true, linkedTicket: null, findingAnother }), { finder: false, foldLine: false });
		assert.deepEqual(finderPlacement({ setUp: true, trac: false, linkedTicket: 60001, findingAnother }), { finder: false, foldLine: false });
	}
});

// --- finderStartStep -----------------------------------------------------------

test('finderStartStep: a question takes the focus once, and the link stays the finder\'s until it is answered', () => {
	assert.deepEqual(finderStartStep({ asking: true, failed: false, linked: false, focused: false }), { move: { target: 'answer', focus: true }, keep: true });
	assert.deepEqual(finderStartStep({ asking: true, failed: false, linked: false, focused: true }), { move: null, keep: true });
});

test('finderStartStep: once the question is answered and the ticket linked, the focus goes to it', () => {
	assert.deepEqual(finderStartStep({ asking: false, failed: false, linked: true, focused: true }), { move: { target: 'ticket', focus: true }, keep: false });
});

test('finderStartStep: a question closed unanswered, or a refusal, ends the finder\'s link', () => {
	assert.deepEqual(finderStartStep({ asking: false, failed: false, linked: false, focused: true }), { move: null, keep: false });
	assert.deepEqual(finderStartStep({ asking: false, failed: true, linked: false, focused: true }), { move: { target: 'answer', focus: false }, keep: false });
});

test('finderStartStep: a site not on screen keeps its question, refusal or linked ticket until it is shown again', () => {
	const hidden = { focused: false, shown: false };
	assert.deepEqual(finderStartStep({ ...hidden, asking: true, failed: false, linked: false }), { move: null, keep: true });
	assert.deepEqual(finderStartStep({ ...hidden, asking: false, failed: true, linked: false }), { move: null, keep: true });
	assert.deepEqual(finderStartStep({ ...hidden, asking: false, failed: false, linked: true }), { move: null, keep: true });
});

test('finderStartStep: a question asked while its site was hidden takes the focus when the site is shown', () => {
	assert.deepEqual(finderStartStep({ asking: true, failed: false, linked: false, focused: false, shown: true }), { move: { target: 'answer', focus: true }, keep: true });
});

test('finderStartStep: a link with nothing left to move ends at once, shown or not', () => {
	assert.deepEqual(finderStartStep({ asking: false, failed: false, linked: false, focused: true, shown: false }), { move: null, keep: false });
	assert.deepEqual(finderStartStep({ asking: true, failed: false, linked: false, focused: true, shown: false }), { move: null, keep: true });
});
