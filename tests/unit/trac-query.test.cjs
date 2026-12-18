'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TICKET_VIEWS, DESCRIPTION_MAX_LENGTH, browseUrl, queryUrl, parseTicketCsv } = require('../../src/trac-query.cjs');
const { secureTracUrl } = require('../../src/trac-attachments.cjs');

// Trac heads its CSV with field labels, so the dates are Created and Modified.
const HEADER = 'id,Summary,Status,Owner,Type,Component,Keywords,Milestone,Modified';
const LABELS = ['id', 'Summary', 'Status', 'Owner', 'Type', 'Component', 'Keywords', 'Milestone', 'Created', 'Modified', 'Description'];
const COLUMNS = ['id', 'summary', 'status', 'owner', 'type', 'component', 'keywords', 'milestone', 'time', 'changetime', 'description'];

// --- the query --------------------------------------------------------------

test('queryUrl: each tab is a CSV query for its keyword, open tickets changed in the last year', () => {
	assert.deepEqual([...TICKET_VIEWS], ['good-first-bug', 'needs-patch', 'needs-testing']);
	assert.ok(Object.isFrozen(TICKET_VIEWS));
	for (const view of TICKET_VIEWS) {
		const url = new URL(queryUrl(view));
		assert.equal(url.origin + url.pathname, 'https://core.trac.wordpress.org/query');
		assert.equal(url.searchParams.get('keywords'), `~${view}`);
		assert.equal(url.searchParams.get('status'), '!closed');
		assert.equal(url.searchParams.get('changetime'), '12monthsago..');
		assert.equal(url.searchParams.get('order'), 'changetime');
		assert.equal(url.searchParams.get('desc'), '1');
		assert.equal(url.searchParams.get('max'), '200');
		assert.equal(url.searchParams.get('format'), 'csv');
		assert.deepEqual(url.searchParams.getAll('col'), COLUMNS, 'when it was opened and its description included');
	}
});

// The availability rule is the filter module's, in one place; repeating it in
// the query would hide tickets that rule should be the one to judge.
test('queryUrl: the query does not narrow by owner or by the availability keywords', () => {
	for (const view of TICKET_VIEWS) {
		const url = new URL(queryUrl(view));
		assert.equal(url.searchParams.has('owner'), false);
		assert.deepEqual(url.searchParams.getAll('keywords'), [`~${view}`]);
	}
});

test('queryUrl: the address is the secure Trac origin, unchanged by normalising it', () => {
	for (const view of TICKET_VIEWS) {
		assert.equal(secureTracUrl(queryUrl(view)), queryUrl(view));
		assert.equal(secureTracUrl(browseUrl(view)), browseUrl(view));
	}
});

// "See all on Trac" opens the same query the list came from, as Trac's own
// page, so what the contributor sees there is what the finder listed. The
// description stays off that page: Trac prints a description column in full
// under every row, a page of 121 tickets ran to 44 printed pages, and the
// challenge window loads the same page.
test('browseUrl: each tab\'s query as Trac\'s results page, the CSV\'s query without the description', () => {
	for (const view of TICKET_VIEWS) {
		const page = new URL(browseUrl(view));
		assert.equal(page.origin + page.pathname, 'https://core.trac.wordpress.org/query');
		assert.equal(page.searchParams.has('format'), false);
		assert.equal(page.searchParams.get('keywords'), `~${view}`);
		assert.equal(page.searchParams.getAll('col').includes('description'), false);
		assert.deepEqual(page.searchParams.getAll('col'), COLUMNS.filter((col) => col !== 'description'));
		assert.equal(`${browseUrl(view)}&col=description&format=csv`, queryUrl(view));
	}
});

test('queryUrl: anything that is not a tab has no query', () => {
	for (const view of [undefined, null, '', 'close', 'GOOD-FIRST-BUG', 'good-first-bug&owner=x', 42, {}, ['needs-patch']]) {
		assert.equal(queryUrl(view), null, String(view));
		assert.equal(browseUrl(view), null, String(view));
	}
});

// --- the CSV ----------------------------------------------------------------

// Saved from Trac on 2026-12-02 with the good-first-bug tab's own query,
// queryUrl('good-first-bug'), with `max=6` for `max=200`: so these are the
// tab's first six rows, newest change first. It holds what Trac actually
// sends: a byte order mark, field labels for a header, dates as
// `11/19/2026 04:16:23 AM`, CRLF rows and CRLF inside descriptions, a quoted
// comma in a short field, doubled quotes, a description over the cut, and
// tickets both free to pick up (#64588, #66815: no owner) and taken.
test('parseTicketCsv: reads the good-first-bug tab, saved from Trac, into ticket records', () => {
	const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'trac-query-good-first-bug.csv'), 'utf8');
	const tickets = parseTicketCsv(text);
	assert.equal(tickets.length, 6);

	// An unowned ticket, field by field.
	assert.deepEqual(tickets[3], {
		id: 64588,
		summary: 'Update message slightly uneven',
		status: 'new',
		owner: '',
		type: 'defect (bug)',
		component: 'Upgrade/Install',
		milestone: 'Awaiting Review',
		keywords: ['good-first-bug', 'has-screenshots', 'has-patch', 'needs-testing'],
		time: '2026-02-03T15:03:40Z',
		changetime: '2026-12-01T06:35:46Z',
		description: 'After updating a plugin there\'s a message "Plugin updated successfully. More details." The margin is 1px off. It has a top margin of 6px and a bottom margin of 7px. Because it\'s only 1px, it\'s hard to show.\r\n\r\nThe values are calculated by\r\n\r\n\r\n{{{\r\n.notice p, .notice-title, div.updated p, div.error p, .form-table td .notice p {\r\n    margin: 0.5em 0;\r\n}}}\r\n\r\nThe computed values are 6.5px. I assume one time it gets rounded down, on time up.',
		descriptionTruncated: false,
		url: 'https://core.trac.wordpress.org/ticket/64588'
	});

	assert.deepEqual(tickets.map((t) => [t.id, t.status, t.owner, t.component, t.milestone]), [
		[66739, 'reviewing', 'westonruter', 'General', '7.3'],
		[66780, 'accepted', 'joedolson', 'General', '7.3'],
		[40353, 'assigned', 'loru88', 'Options, Meta APIs', 'Awaiting Review'],
		[64588, 'new', '', 'Upgrade/Install', 'Awaiting Review'],
		[66815, 'new', '', 'REST API', 'Awaiting Review'],
		[36259, 'assigned', 'vagios', 'I18N', 'Future Release']
	]);

	// #66739's Modified is the moment its ticket page links the timeline to,
	// checked by hand against Trac: the dates are UTC.
	assert.deepEqual(tickets.map((t) => [t.time, t.changetime]), [
		['2026-11-19T04:16:23Z', '2026-12-02T22:05:37Z'],
		['2026-11-23T09:55:16Z', '2026-12-02T12:43:20Z'],
		['2017-04-04T12:33:11Z', '2026-12-02T02:08:11Z'],
		['2026-02-03T15:03:40Z', '2026-12-01T06:35:46Z'],
		['2026-11-25T04:23:39Z', '2026-11-26T06:17:40Z'],
		['2016-03-16T07:43:07Z', '2026-11-25T15:34:47Z']
	]);
	const changed = tickets.map((t) => Date.parse(t.changetime));
	assert.deepEqual(changed, [...changed].sort((x, y) => y - x), 'newest change first, as the query orders it');

	// A real description over the limit is cut and says so; the rest are whole.
	assert.equal(tickets[0].description.length, DESCRIPTION_MAX_LENGTH);
	assert.equal(tickets[0].descriptionTruncated, true);
	assert.ok(tickets[0].description.startsWith('This ticket is for various code quality issues and improvements surfaced via PHPStan.\r\n\r\n'));
	assert.deepEqual(tickets.slice(1).map((t) => t.descriptionTruncated), [false, false, false, false, false]);
	assert.ok(tickets[5].description.startsWith('Previously: #11226'), 'the last row is read');

	for (const ticket of tickets) assert.ok(ticket.keywords.includes('good-first-bug'));
});

test('parseTicketCsv: a byte order mark does not hide the id column', () => {
	const tickets = parseTicketCsv(`\uFEFF${HEADER}\n1,A,new,,defect (bug),General,needs-patch,,2026-01-01T00:00:00Z\n`);
	assert.equal(tickets.length, 1);
	assert.equal(tickets[0].id, 1);
});

test('parseTicketCsv: CRLF and LF rows read the same, with or without a final line break', () => {
	const rows = [HEADER, '1,A,new,,defect (bug),General,needs-patch,,t1', '2,B,new,,defect (bug),General,needs-patch,,t2'];
	const expected = parseTicketCsv(rows.join('\n'));
	assert.deepEqual(expected.map((t) => t.summary), ['A', 'B']);
	assert.deepEqual(parseTicketCsv(`${rows.join('\r\n')}\r\n`), expected);
	assert.deepEqual(parseTicketCsv(`${rows.join('\n')}\n`), expected);
});

test('parseTicketCsv: a quoted field keeps its commas, doubled quotes and line breaks', () => {
	const text = `${HEADER}\r\n7,"Comma, ""quoted"" and\r\nbroken",new,,defect (bug),General,needs-patch,,t\r\n8,After,new,,task (blessed),General,needs-patch,,t\r\n`;
	const tickets = parseTicketCsv(text);
	assert.deepEqual(tickets.map((t) => t.id), [7, 8], 'the line break inside quotes did not start a row');
	assert.equal(tickets[0].summary, 'Comma, "quoted" and\r\nbroken');
	assert.equal(tickets[1].type, 'task (blessed)');
});

test('parseTicketCsv: empty fields are empty strings, and keywords split on spaces and commas', () => {
	const [ticket] = parseTicketCsv(`${HEADER}\n9,S,new,,,,"  has-patch,needs-testing ,, good-first-bug  ",,\n`);
	assert.equal(ticket.owner, '');
	assert.equal(ticket.milestone, '');
	assert.equal(ticket.changetime, '');
	assert.deepEqual(ticket.keywords, ['has-patch', 'needs-testing', 'good-first-bug']);
	assert.deepEqual(parseTicketCsv(`${HEADER}\n10,S,new,,,,,,\n`)[0].keywords, []);
});

test('parseTicketCsv: columns are read by name, in any order, and unknown or missing ones are harmless', () => {
	const [ticket] = parseTicketCsv('id,Modified,Reporter,Summary,Owner\n11,01/02/2026 03:04:05 PM,someone,Reordered,me\n');
	assert.deepEqual(ticket, {
		id: 11,
		summary: 'Reordered',
		status: '',
		owner: 'me',
		type: '',
		component: '',
		milestone: '',
		keywords: [],
		time: '',
		changetime: '2026-01-02T15:04:05Z',
		description: '',
		descriptionTruncated: false,
		url: 'https://core.trac.wordpress.org/ticket/11'
	});
	assert.equal('reporter' in ticket, false);
});

test('parseTicketCsv: a header with no rows is an empty list, not a failure', () => {
	assert.deepEqual(parseTicketCsv(`\uFEFF${HEADER}\r\n`), []);
	assert.deepEqual(parseTicketCsv(HEADER), []);
});

// Trac answers a client that has not passed its check with an HTML page, often
// with a 200. That must not read as "no tickets", or the caller would never
// open the window that passes the check.
test('parseTicketCsv: Trac\'s challenge page, or anything else that is not a ticket CSV, is null', () => {
	const challenge = '<!DOCTYPE html>\n<html><head><title>Checking your browser</title></head><body><form id="challenge">id,summary</form></body></html>';
	assert.equal(parseTicketCsv(challenge), null);
	assert.equal(parseTicketCsv(''), null);
	assert.equal(parseTicketCsv('summary,id\nA,1\n'), null, 'id has to be the first column');
	assert.equal(parseTicketCsv(undefined), null);
	assert.equal(parseTicketCsv(null), null);
});

test('parseTicketCsv: a row whose id is not a positive integer is skipped', () => {
	const text = [HEADER, ',No id', '0,Zero', '-3,Negative', '1.5,Fraction', 'abc,Letters', '12abc,Trailing', '', '13,Kept'].join('\n');
	assert.deepEqual(parseTicketCsv(text).map((t) => [t.id, t.summary]), [[13, 'Kept']]);
});

// A description is free text: it holds line breaks, commas, quotes, and
// lines that look like rows of the CSV around it. None of that may start a
// row or shift a column.
test('parseTicketCsv: a description with line breaks, commas, quotes and a line like a CSV row stays one field', () => {
	const description = 'First line, with a comma.\r\nSecond line with "quotes".\n62000,Not a ticket,new,,defect (bug),General,needs-patch,,t,t,\nLast line.';
	const quoted = `"${description.replace(/"/g, '""')}"`;
	const dates = '01/01/2026 08:00:00 AM,01/02/2026 09:00:00 PM';
	const text = `${LABELS.join(',')}\r\n14,Summary,new,,defect (bug),General,needs-patch,,${dates},${quoted}\r\n15,Next,new,,task (blessed),General,needs-patch,,${dates},\r\n`;

	const tickets = parseTicketCsv(text);

	assert.deepEqual(tickets.map((t) => t.id), [14, 15], 'the row-like line did not become ticket 62000');
	assert.equal(tickets[0].description, description);
	assert.equal(tickets[0].descriptionTruncated, false);
	assert.equal(tickets[0].changetime, '2026-01-02T21:00:00Z', 'the columns after the description did not shift');
	assert.equal(tickets[1].type, 'task (blessed)');
});

test('parseTicketCsv: a description is cut to its limit and says so; one at the limit is whole', () => {
	assert.equal(DESCRIPTION_MAX_LENGTH, 2000);
	const row = (description) => parseTicketCsv(`id,description\n1,"${description}"\n`)[0];

	const atLimit = row('a'.repeat(DESCRIPTION_MAX_LENGTH));
	assert.equal(atLimit.description.length, DESCRIPTION_MAX_LENGTH);
	assert.equal(atLimit.descriptionTruncated, false);

	const over = row('a'.repeat(DESCRIPTION_MAX_LENGTH + 500));
	assert.equal(over.description, 'a'.repeat(DESCRIPTION_MAX_LENGTH));
	assert.equal(over.descriptionTruncated, true);
});

test('parseTicketCsv: a cut never splits an emoji in half', () => {
	// The emoji is two UTF-16 units; its first sits on the last kept position.
	const text = `${'a'.repeat(DESCRIPTION_MAX_LENGTH - 1)}\u{1F600}tail`;
	const { description, descriptionTruncated } = parseTicketCsv(`id,description\n1,"${text}"\n`)[0];

	assert.equal(descriptionTruncated, true);
	assert.equal(description, 'a'.repeat(DESCRIPTION_MAX_LENGTH - 1));
	assert.equal(description.isWellFormed(), true);

	// One unit earlier, the whole emoji fits and is kept.
	const fits = parseTicketCsv(`id,description\n1,"${'a'.repeat(DESCRIPTION_MAX_LENGTH - 2)}\u{1F600}tail"\n`)[0].description;
	assert.equal(fits.length, DESCRIPTION_MAX_LENGTH);
	assert.ok(fits.endsWith('\u{1F600}'));
});

// --- the header and the dates -----------------------------------------------

// Trac writes labels where the query asked for names; the case of either must
// not decide whether a column is read.
test('parseTicketCsv: headers are matched whatever their case, and Created / Modified are the two dates', () => {
	const row = '21,S,new,me,task (blessed),General,needs-patch,6.9,01/01/2026 08:00:00 AM,01/02/2026 09:00:00 PM,D';
	const expected = parseTicketCsv(`${LABELS.join(',')}\n${row}\n`);
	assert.equal(expected[0].summary, 'S');
	assert.equal(expected[0].milestone, '6.9');
	assert.equal(expected[0].time, '2026-01-01T08:00:00Z');
	assert.equal(expected[0].changetime, '2026-01-02T21:00:00Z');
	assert.equal(expected[0].description, 'D');
	for (const header of [LABELS.map((l) => l.toUpperCase()), LABELS.map((l) => l.toLowerCase()), [' ID ', ...LABELS.slice(1).map((l) => ` ${l} `)]]) {
		assert.deepEqual(parseTicketCsv(`${header.join(',')}\n${row}\n`), expected, header.join(','));
	}
});

// Read as UTC: a ticket page's timeline link and its title give the same
// moment in ISO and in this format, and agree to the second with a `Z`.
test('parseTicketCsv: a Trac date becomes an ISO time in UTC, the 12-hour clock read right at both ends', () => {
	const changed = (date) => parseTicketCsv(`id,Modified\n1,${date}\n`)[0].changetime;
	assert.equal(changed('11/19/2026 04:16:23 AM'), '2026-11-19T04:16:23Z');
	assert.equal(changed('11/19/2026 04:16:23 PM'), '2026-11-19T16:16:23Z');
	assert.equal(changed('01/05/2026 12:00:00 AM'), '2026-01-05T00:00:00Z', 'midnight');
	assert.equal(changed('01/05/2026 12:30:00 PM'), '2026-01-05T12:30:00Z', 'noon');
	assert.equal(changed('1/5/2026 1:02:03 pm'), '2026-01-05T13:02:03Z');
	assert.equal(changed('07/04/2026 09:00:00 AM'), '2026-07-04T09:00:00Z', 'no daylight saving shift in summer');
	// The pairs from the saved ticket pages, title and timeline link.
	assert.equal(changed('08/28/2023 11:50:14 PM'), '2023-08-28T23:50:14Z');
	assert.equal(changed('02/12/2024 02:03:01 PM'), '2024-02-12T14:03:01Z');
});

test('parseTicketCsv: a date that is not one Trac writes is empty, not a wrong time', () => {
	const changed = (date) => parseTicketCsv(`id,Modified\n1,"${date}"\n`)[0].changetime;
	for (const date of ['', 'yesterday', '2026-11-19T04:16:23Z', '19/11/2026 04:16:23 AM', '02/30/2026 01:00:00 AM', '11/19/2026 13:16:23 PM', '11/19/2026 00:16:23 AM', '11/19/2026 04:60:23 AM', '11/19/2026 04:16:23', '11/19/2026 04:16:23 AM extra']) {
		assert.equal(changed(date), '', date);
	}
});
