'use strict';

/**
 * The ticket finder's lists, read from Trac's query export (issue #745).
 *
 * A contributor who has not picked a ticket yet needs a short list of open
 * ones to choose from. Trac's Custom Query page can export any query as CSV,
 * which is a far steadier contract than scraping the HTML results table, so
 * each finder tab is one query, read as one CSV download.
 *
 * The query narrows only by the tab's keyword, by status and by how recently
 * the ticket changed. Whether a ticket is free to pick up (no owner, no
 * `close` / `reporter-feedback` / `commit` keyword) is the availability
 * filter's decision, made in one place on the records this returns, so it is
 * deliberately not repeated in the query.
 *
 * Pure, with no Electron, so `node --test` covers it directly; the fetch
 * through the challenge-passing session lives in trac-view.js. The CSV is
 * remote content, so it is parsed as untrusted text: columns are found by
 * name, rows without a real ticket number are dropped, and anything that is
 * not a ticket CSV at all — Trac's proof-of-work page, most often — is
 * reported as such rather than read as an empty list.
 */

const { ticketUrl } = require('./renderer/trac-ticket.cjs');

const TRAC_QUERY = 'https://core.trac.wordpress.org/query';

// The finder's tabs. Each is named after the Trac keyword it lists.
const TICKET_VIEWS = Object.freeze(['good-first-bug', 'needs-patch', 'needs-testing']);

// Trac's query syntax, in one place so it is one edit to correct. Assumed from
// the TracQuery documentation and still to be checked against the Custom Query
// page on core.trac.wordpress.org:
// - `status=!closed`: the `!` negates, so "any status but closed".
// - `keywords=~<kw>`: the `~` means "contains", so a ticket keyworded
//   `has-patch needs-testing` matches `needs-testing`.
// - `changetime=12monthsago..`: a range with a relative start and an open
//   end, so "changed in the last 12 months".
// - `order=changetime&desc=1`: most recently changed first.
// - `max=200`: Trac's own cap on rows, so a broad keyword cannot return
//   thousands of tickets.
const QUERY_FILTERS = Object.freeze({
	status: '!closed',
	changetime: '12monthsago..',
	order: 'changetime',
	desc: '1',
	max: '200'
});
const KEYWORD_OPERATOR = '~';

// The columns asked for, in Trac's names. `time` is when the ticket was
// opened, for "Reported 8 months ago".
const COLUMNS = Object.freeze(['id', 'summary', 'status', 'owner', 'type', 'component', 'keywords', 'milestone', 'time', 'changetime']);

// Asked for in the CSV only, so the details panel can show the start of each
// description (cut below). On Trac's HTML page a description column prints
// every description in full under its row, which turned a list of 121 tickets
// into 44 printed pages: too much for "See all on Trac", and a page the
// challenge window would have to load in full before the read could go on.
const CSV_ONLY_COLUMNS = Object.freeze(['description']);

// The most of a description a record carries. Enough to judge a ticket by;
// the rest is a "Show more" away on Trac, and a cut keeps three tabs of 200
// rows from filling the settings file the lists are kept in.
const DESCRIPTION_MAX_LENGTH = 2000;

/**
 * The address of a tab's query as Trac's HTML results page: what the finder's
 * "See all on Trac" link opens, and the page the challenge window loads, since
 * the proof-of-work runs on a page and not on a CSV download. Every column but
 * the description.
 *
 * @param {string} view One of TICKET_VIEWS.
 * @return {string|null} Null for anything that is not a known tab.
 */
function browseUrl(view) {
	if (!TICKET_VIEWS.includes(view)) return null;
	const params = new URLSearchParams();
	params.append('keywords', `${KEYWORD_OPERATOR}${view}`);
	for (const [key, value] of Object.entries(QUERY_FILTERS)) params.append(key, value);
	for (const col of COLUMNS) params.append('col', col);
	return `${TRAC_QUERY}?${params}`;
}

/**
 * The address of a tab's query as a CSV download: the browse page's query,
 * with the description added.
 *
 * @param {string} view One of TICKET_VIEWS.
 * @return {string|null} Null for anything that is not a known tab.
 */
function queryUrl(view) {
	const page = browseUrl(view);
	if (!page) return null;
	const extra = new URLSearchParams(CSV_ONLY_COLUMNS.map((col) => ['col', col]));
	extra.append('format', 'csv');
	return `${page}&${extra}`;
}

/**
 * Splits CSV text into rows of fields, per RFC 4180: a field in double quotes
 * may hold commas, line breaks and `""` for a literal quote, and a row ends at
 * CRLF or LF. A final line break does not start an empty row.
 *
 * @param {string} text
 * @return {string[][]}
 */
function parseCsvRows(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c !== '"') field += c;
			else if (text[i + 1] === '"') { field += '"'; i++; }
			else quoted = false;
		} else if (c === '"') {
			quoted = true;
		} else if (c === ',') {
			row.push(field);
			field = '';
		} else if (c === '\r' || c === '\n') {
			if (c === '\r' && text[i + 1] === '\n') i++;
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
		} else {
			field += c;
		}
	}
	if (field !== '' || row.length) {
		row.push(field);
		rows.push(row);
	}
	return rows;
}

/**
 * A keywords cell as a list. Trac stores keywords as free text, and people
 * separate them with spaces, commas or both.
 *
 * @param {string} text
 * @return {string[]}
 */
function splitKeywords(text) {
	return text.split(/[\s,]+/).filter(Boolean);
}

/**
 * A description cut to DESCRIPTION_MAX_LENGTH, never between the two halves
 * of a surrogate pair, which would leave half an emoji at the end.
 *
 * @param {string} text
 * @return {{description: string, descriptionTruncated: boolean}}
 */
function cutDescription(text) {
	if (text.length <= DESCRIPTION_MAX_LENGTH) return { description: text, descriptionTruncated: false };
	let end = DESCRIPTION_MAX_LENGTH;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--;
	return { description: text.slice(0, end), descriptionTruncated: true };
}

/**
 * Reads Trac's CSV query export into ticket records.
 *
 * @param {string} text The response body.
 * @return {Array<{id: number, summary: string, status: string, owner: string, type: string, component: string, milestone: string, keywords: string[], time: string, changetime: string, description: string, descriptionTruncated: boolean, url: string}>|null}
 *   Null when the text is not a Trac ticket CSV (its first column is not
 *   `id`), which is how the caller tells Trac's challenge page from a query
 *   that found nothing; an empty array for the latter.
 */
function parseTicketCsv(text) {
	if (typeof text !== 'string') return null;
	// Trac starts its CSV with a UTF-8 byte order mark, which survives decoding.
	const rows = parseCsvRows(text.replace(/^\uFEFF/, ''));
	const header = (rows[0] || []).map((name) => name.trim());
	if (header[0] !== 'id') return null;

	const column = new Map(header.map((name, index) => [name, index]));
	const tickets = [];
	for (const row of rows.slice(1)) {
		const cell = (name) => (column.has(name) ? (row[column.get(name)] || '').trim() : '');
		const id = cell('id');
		if (!/^[1-9]\d*$/.test(id)) continue;
		tickets.push({
			id: Number(id),
			summary: cell('summary'),
			status: cell('status'),
			owner: cell('owner'),
			type: cell('type'),
			component: cell('component'),
			milestone: cell('milestone'),
			keywords: splitKeywords(cell('keywords')),
			time: cell('time'),
			changetime: cell('changetime'),
			...cutDescription(cell('description')),
			url: ticketUrl(id)
		});
	}
	return tickets;
}

module.exports = { TICKET_VIEWS, DESCRIPTION_MAX_LENGTH, browseUrl, queryUrl, parseTicketCsv };
