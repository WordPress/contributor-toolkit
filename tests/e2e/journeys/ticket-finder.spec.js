/**
 * The ticket finder (#745): open Trac tickets nobody has taken, in three tabs
 * under the work-item card.
 *
 * Nothing reaches the network: trac:find-tickets and trac:cached-tickets,
 * the ticket card's own reads and the handler that opens a page in the
 * browser are stand-ins. Main's keep of each list, Trac's human-check window
 * and the CSV are left to trac-ticket-cache, trac-view and trac-query's unit
 * tests.
 *
 * Assertions are marked INVARIANT or CHARACTERISATION; see
 * ticket-branches.spec.js for why.
 */

const { test, expect } = require( '../helpers/app.cjs' );
const ui = require( '../helpers/ui.cjs' );
const { makeSite } = require( '../helpers/git-site.cjs' );
const { browseUrl } = require( '../../../src/trac-query.cjs' );

const ticket = ( id, rest ) => ( {
	id,
	status: 'new',
	owner: '',
	type: 'defect (bug)',
	component: 'General',
	milestone: 'Awaiting Review',
	keywords: [],
	time: '2026-03-02T09:15:40Z',
	changetime: '2026-11-20T14:03:12Z',
	description: '',
	descriptionTruncated: false,
	url: `https://core.trac.wordpress.org/ticket/${ id }`,
	...rest,
} );
const listOf = ( tickets, rest ) => ( { ok: true, status: 'ok', checkedAt: '2026-11-28T10:00:00Z', tickets, ...rest } );

// Each tab answers what `answers` holds for it; every ask is kept, with
// whether it was forced.
function install( app, answers ) {
	return app.evaluate( ( { ipcMain }, given ) => {
		const state = { asked: [], opened: [] };
		global.__e2eFinder = state;
		const replace = ( channel, handler ) => {
			ipcMain.removeHandler( channel );
			ipcMain.handle( channel, handler );
		};
		replace( 'trac:find-tickets', ( event, view, opts ) => {
			state.asked.push( { view, force: Boolean( opts && opts.force ) } );
			return given[ view ] || { ok: true, status: 'ok', checkedAt: '2026-11-28T10:00:00Z', tickets: [] };
		} );
		replace( 'trac:cached-tickets', () => null );
		replace( 'url:open', ( event, url ) => {
			state.opened.push( url );
			return true;
		} );
		replace( 'git:list-ticket-patches', () => ( { ok: true, prs: { status: 'ok', items: [] } } ) );
		replace( 'trac:list-attachments', () => ( { ok: true, status: 'no-attachments', ticket: null, items: [] } ) );
	}, answers );
}

const asked = ( app ) => app.evaluate( () => global.__e2eFinder );

// The finder, once its first read has come back, with the stand-ins in
// place and the tab read again through them.
async function openFinder( session, answers ) {
	const site = await makeSite( session );
	const { app, page } = await session.start( site.settings );
	const finder = page.getByRole( 'region', { name: 'Find a ticket', exact: true } );
	await expect( finder ).toBeVisible( { timeout: 30_000 } );
	// INVARIANT — the launcher's stand-in answered the first read with
	// nothing, which is the empty state and not a failure.
	await expect( finder.getByText( 'No open tickets here right now', { exact: true } ) ).toBeVisible();
	await install( app, answers );
	await finder.getByRole( 'button', { name: 'Refresh', exact: true } ).click();
	return { app, page, finder };
}

test( 'the finder lists open tickets by tab, keeps a failed tab\'s last list in view, and links the ticket chosen', async ( { session } ) => {
	const { app, page, finder } = await openFinder( session, {
		'good-first-bug': listOf( [ ticket( 61234, { summary: 'Login link ignores redirect_to', description: 'Steps:\n<b>not bold</b>', descriptionTruncated: true } ) ] ),
		'needs-testing': listOf( [ ticket( 60999, { summary: 'A patch that needs a tester' } ) ], { status: 'challenge-timeout', checkedAt: '2026-11-27T09:00:00Z' } ),
	} );

	// INVARIANT — Refresh asks Trac again regardless of main's keep.
	await expect( finder.getByRole( 'button', { name: 'Login link ignores redirect_to', exact: true } ) ).toBeVisible();
	expect( ( await asked( app ) ).asked ).toEqual( [ { view: 'good-first-bug', force: true } ] );

	// INVARIANT — a description is Trac's wiki text, shown as text, never as
	// markup; a cut one links to the rest on Trac.
	await finder.getByRole( 'button', { name: 'Show details', exact: true } ).click();
	await expect( finder.getByText( /<b>not bold<\/b>/ ) ).toBeVisible();
	await expect( finder.locator( 'b' ) ).toHaveCount( 0 );
	await finder.getByRole( 'button', { name: 'Read the rest on Trac', exact: true } ).click();
	await expect.poll( async () => ( await asked( app ) ).opened ).toEqual( [ 'https://core.trac.wordpress.org/ticket/61234' ] );

	// INVARIANT — a failed tab says why and keeps its last list under the
	// failure; Try again forces a new read of that tab.
	await finder.getByRole( 'tab', { name: 'Needs testing', exact: true } ).click();
	await expect( finder.getByText( /human-check did not complete/ ) ).toBeVisible();
	await expect( finder.getByText( /^Showing the list last read / ) ).toBeVisible();
	await finder.getByRole( 'button', { name: 'Try again', exact: true } ).click();
	await expect.poll( async () => ( await asked( app ) ).asked ).toEqual( [
		{ view: 'good-first-bug', force: true },
		{ view: 'needs-testing', force: false },
		{ view: 'needs-testing', force: true },
	] );

	// INVARIANT — "See all on Trac" opens the tab's own query on Trac.
	await finder.getByRole( 'button', { name: 'See all on Trac', exact: true } ).click();
	await expect.poll( async () => ( await asked( app ) ).opened ).toContain( browseUrl( 'needs-testing' ) );

	// INVARIANT — choosing a ticket links it, and the finder is gone.
	await finder.getByRole( 'button', { name: 'Work on this ticket #60999', exact: true } ).click();
	await ui.workItemNumber( page, '60999' ).first().waitFor( { timeout: 30_000 } );
	await expect( finder ).toHaveCount( 0 );
} );

test( 'a long tab shows ten tickets a page, with the first, previous, next and last pages a click away', async ( { session } ) => {
	const { finder } = await openFinder( session, {
		'good-first-bug': listOf( Array.from( { length: 23 }, ( _, i ) => ticket( i + 1, { summary: `Ticket number ${ i + 1 }` } ) ) ),
	} );
	const pager = finder.getByRole( 'navigation', { name: 'Pages', exact: true } );
	const shown = finder.getByRole( 'button', { name: /^Ticket number \d+$/ } );
	const go = ( name ) => pager.getByRole( 'button', { name, exact: true } );

	// INVARIANT — ten at a time, said as which of how many.
	await expect( pager.getByText( 'Showing 1–10 of 23 tickets', { exact: true } ) ).toBeVisible();
	await expect( shown ).toHaveCount( 10 );
	await expect( go( 'First page' ) ).toBeDisabled();
	await expect( go( 'Previous page' ) ).toBeDisabled();

	// INVARIANT — next, last, previous and first each go where they say.
	await go( 'Next page' ).click();
	await expect( shown.first() ).toHaveText( 'Ticket number 11' );
	await go( 'Last page' ).click();
	await expect( pager.getByText( 'Page 3 of 3', { exact: true } ) ).toBeVisible();
	await expect( shown ).toHaveCount( 3 );
	await expect( go( 'Last page' ) ).toBeDisabled();
	await go( 'Previous page' ).click();
	await expect( pager.getByText( 'Page 2 of 3', { exact: true } ) ).toBeVisible();
	await go( 'First page' ).click();
	await expect( shown.first() ).toHaveText( 'Ticket number 1' );

	// INVARIANT — each tab keeps its own page.
	await go( 'Last page' ).click();
	await finder.getByRole( 'tab', { name: 'Needs a patch', exact: true } ).click();
	await finder.getByRole( 'tab', { name: 'Good first bugs', exact: true } ).click();
	await expect( pager.getByText( 'Page 3 of 3', { exact: true } ) ).toBeVisible();
} );

test( 'a ticket Trac gave nothing but its number for shows the number once, and no details to open', async ( { session } ) => {
	const { finder } = await openFinder( session, {
		'good-first-bug': listOf( [ { id: 66739, summary: '', keywords: [], url: 'https://core.trac.wordpress.org/ticket/66739' } ] ),
	} );
	// CHARACTERISATION — what live Trac's labelled CSV columns gave before the
	// parser read them: still a way to the ticket and to working on it.
	await expect( finder.getByRole( 'button', { name: '#66739', exact: true } ) ).toBeVisible();
	await expect( finder.getByText( '#66739', { exact: true } ) ).toHaveCount( 1 );
	await expect( finder.getByRole( 'button', { name: 'Show details', exact: true } ) ).toHaveCount( 0 );
	await expect( finder.getByRole( 'button', { name: 'Work on this ticket #66739', exact: true } ) ).toBeVisible();
} );
