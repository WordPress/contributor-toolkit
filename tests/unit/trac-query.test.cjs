'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TICKET_VIEWS, DESCRIPTION_MAX_LENGTH, browseUrl, queryUrl, parseTicketCsv } = require('../../src/trac-query.cjs');
const { secureTracUrl } = require('../../src/trac-attachments.cjs');

const HEADER = 'id,summary,status,owner,type,component,keywords,milestone,changetime';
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

// Hand-written in the shape Trac exports: a byte order mark, CRLF rows, an
// unowned ticket, a quoted comma and doubled quotes. To be replaced by one
// saved from the browser.
test('parseTicketCsv: reads the fixture into ticket records', () => {
	const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'trac-query-good-first-bug.csv'), 'utf8');
	const tickets = parseTicketCsv(text);
	assert.equal(tickets.length, 3);
	assert.deepEqual(tickets[0], {
		id: 61234,
		summary: 'Login: "Lost your password?" link ignores redirect_to, on multisite',
		status: 'new',
		owner: '',
		type: 'defect (bug)',
		component: 'Login and Registration',
		milestone: 'Future Release',
		keywords: ['has-patch', 'good-first-bug'],
		time: '2026-03-02T09:15:40Z',
		changetime: '2026-11-20T14:03:12Z',
		description: 'On a multisite network, the "Lost your password?" link drops `redirect_to`.\r\n\r\nSteps to reproduce:\r\n1. Visit `wp-login.php?redirect_to=/wp-admin/`, then click the link.\r\n2. Reset the password.\r\n\r\nExpected: back at /wp-admin/, not the dashboard.',
		descriptionTruncated: false,
		url: 'https://core.trac.wordpress.org/ticket/61234'
	});
	assert.equal(tickets[1].component, 'Posts, Post Types');
	assert.equal(tickets[1].description, 'The `@return` line says "WP_Eror".');
	assert.equal(tickets[2].description, '', 'an empty description');
	assert.equal(tickets[1].owner, 'jdoe');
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
	const [ticket] = parseTicketCsv('id,changetime,reporter,summary,owner\n11,t,someone,Reordered,me\n');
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
		changetime: 't',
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
	const text = `${COLUMNS.join(',')}\r\n14,Summary,new,,defect (bug),General,needs-patch,,t0,t1,${quoted}\r\n15,Next,new,,task (blessed),General,needs-patch,,t0,t1,\r\n`;

	const tickets = parseTicketCsv(text);

	assert.deepEqual(tickets.map((t) => t.id), [14, 15], 'the row-like line did not become ticket 62000');
	assert.equal(tickets[0].description, description);
	assert.equal(tickets[0].descriptionTruncated, false);
	assert.equal(tickets[0].changetime, 't1');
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
