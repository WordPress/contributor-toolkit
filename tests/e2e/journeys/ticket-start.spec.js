/**
 * Starting work from the ticket finder (#745): what choosing a ticket does
 * when the site has loose edits, when a ticket is already linked, and when
 * the site already has work on the ticket chosen. The finder's own states
 * are ticket-finder.spec.js's.
 *
 * The link itself is the card's, through `sites:set-ticket` and the bundled
 * Git, so the branches here are real. Nothing reaches the network: the
 * finder's lists, the ticket card's reads and the handler that opens a page
 * in the browser are stand-ins.
 *
 * Assertions are marked INVARIANT or CHARACTERISATION; see
 * ticket-branches.spec.js for why.
 */

const fs = require( 'fs' );
const path = require( 'path' );
const { test, expect } = require( '../helpers/app.cjs' );
const ui = require( '../helpers/ui.cjs' );
const { makeSite } = require( '../helpers/git-site.cjs' );

const LOGIN = path.join( 'src', 'wp-login.php' );
const MY_EDIT = '<?php // my edit, made before picking a ticket\n';

const ticket = ( id ) => ( {
	id,
	summary: `Ticket number ${ id }`,
	status: 'new',
	owner: '',
	type: 'defect (bug)',
	component: 'General',
	milestone: 'Awaiting Review',
	keywords: [ 'good-first-bug' ],
	time: '2026-03-02T09:15:40Z',
	// A day ago, so the finder's twelve-month window never ages it out.
	changetime: new Date( Date.now() - 24 * 60 * 60 * 1000 ).toISOString(),
	description: '',
	descriptionTruncated: false,
	url: `https://core.trac.wordpress.org/ticket/${ id }`,
} );

// Every tab answers the same list; the reads a linked ticket makes on its
// own answer that there is nothing on GitHub or Trac.
function install( app, ids ) {
	return app.evaluate( ( { ipcMain }, list ) => {
		const replace = ( channel, handler ) => {
			ipcMain.removeHandler( channel );
			ipcMain.handle( channel, handler );
		};
		replace( 'trac:find-tickets', () => ( { ok: true, status: 'ok', checkedAt: '2026-11-28T10:00:00Z', tickets: list } ) );
		replace( 'trac:cached-tickets', () => null );
		replace( 'url:open', () => true );
		replace( 'git:list-ticket-patches', () => ( { ok: true, prs: { status: 'ok', items: [] } } ) );
		replace( 'trac:list-attachments', () => ( { ok: true, status: 'no-attachments', ticket: null, items: [] } ) );
	}, ids.map( ticket ) );
}

test( 'a ticket chosen far down the finder, with edits loose on trunk, brings the question into view, and the edits come along', async ( { session } ) => {
	const site = await makeSite( session );
	const { app, page } = await session.start( site.settings );
	const finder = ui.ticketFinderCard( page );
	await expect( finder ).toBeVisible( { timeout: 30_000 } );
	await install( app, Array.from( { length: 10 }, ( _, i ) => 61230 + i ) );
	await finder.getByRole( 'button', { name: 'Refresh', exact: true } ).click();
	await expect( ui.finderStartButton( page, 61239 ) ).toBeVisible();

	// An edit made before any ticket was chosen, which linking has to ask about.
	fs.writeFileSync( path.join( site.dir, LOGIN ), MY_EDIT );

	// The last row on the page, so the card that asks is well above it.
	await ui.finderStartButton( page, 61239 ).click();

	// INVARIANT — the question is asked, in view, and waits on the focus for
	// an answer, rather than above a list that did not move.
	const question = page.getByText( 'You have 1 uncommitted change on this site, not on any ticket yet. What should happen to them?', { exact: true } );
	await expect( question ).toBeInViewport( { timeout: 30_000 } );
	const carry = page.getByRole( 'button', { name: 'Take these edits into #61239', exact: true } );
	await expect( carry ).toBeFocused();

	// INVARIANT — nothing was linked or moved while it was asking.
	await expect( ui.workItemNumber( page, '61239' ) ).toHaveCount( 0 );
	expect( fs.readFileSync( path.join( site.dir, LOGIN ), 'utf8' ) ).toBe( MY_EDIT );

	// INVARIANT — answering links the ticket chosen in the finder, with the
	// edits on it, and folds the finder to its one line.
	await carry.click();
	await ui.workItemNumber( page, '61239' ).first().waitFor( { timeout: 30_000 } );
	expect( fs.readFileSync( path.join( site.dir, LOGIN ), 'utf8' ) ).toBe( MY_EDIT );
	await expect( finder ).toHaveCount( 0 );
	await expect( page.getByRole( 'button', { name: 'Find another ticket', exact: true } ) ).toBeVisible();

	// INVARIANT — the answer that was pressed went with the question, so the
	// focus is on the ticket now linked, not lost to the page.
	await expect( ui.workItemNumber( page, '61239' ).first() ).toBeFocused();
} );

test( 'a linked ticket folds the finder to one line, which brings it back to switch tickets, and back again to continue the first', async ( { session } ) => {
	const site = await makeSite( session );
	const { app, page } = await session.start( site.settings );
	const finder = ui.ticketFinderCard( page );
	await expect( finder ).toBeVisible( { timeout: 30_000 } );
	await install( app, [ 60001, 61234 ] );

	// Linked through the card's own field, the way it was before the finder.
	await ui.linkTicket( page, '60001' );

	// INVARIANT — with a ticket linked the finder is folded, and says how to
	// bring it back.
	await expect( finder ).toHaveCount( 0 );
	await expect( page.getByText( 'Looking for something else?', { exact: true } ) ).toBeVisible();
	await page.getByRole( 'button', { name: 'Find another ticket', exact: true } ).click();
	await expect( finder ).toBeVisible();
	await finder.getByRole( 'button', { name: 'Refresh', exact: true } ).click();

	// INVARIANT — the ticket the site is on cannot be chosen again; another can.
	await expect( ui.finderStartButton( page, 60001 ) ).toBeDisabled();
	await expect( ui.finderStartButton( page, 61234 ) ).toBeEnabled();

	// INVARIANT — the open finder folds again from the same line, and opens again.
	await page.getByRole( 'button', { name: 'Hide the ticket finder', exact: true } ).click();
	await expect( finder ).toHaveCount( 0 );
	await page.getByRole( 'button', { name: 'Find another ticket', exact: true } ).click();
	await expect( ui.finderStartButton( page, 61234 ) ).toBeVisible();

	// INVARIANT — choosing another ticket switches to it, parks the first
	// one's work on this site, and folds the finder.
	await ui.finderStartButton( page, 61234 ).click();
	await ui.workItemNumber( page, '61234' ).first().waitFor( { timeout: 30_000 } );
	await expect( finder ).toHaveCount( 0 );

	// INVARIANT — the button that was pressed went with the finder, so the
	// focus is on the ticket now linked, in view, and not lost to the page.
	const linkedHeading = ui.workItemNumber( page, '61234' ).first();
	await expect( linkedHeading ).toBeFocused();
	await expect( linkedHeading ).toBeInViewport();
	await expect( ui.ticketListCard( page ) ).toHaveAccessibleName( 'Other tickets on this site' );
	await expect( ui.ticketListCard( page ).getByText( '#60001', { exact: true } ) ).toBeVisible();

	// INVARIANT — the first ticket, which has work on this site now, is
	// continued from the finder rather than started, and switching back to it
	// is the same switch the card's own list makes.
	await page.getByRole( 'button', { name: 'Find another ticket', exact: true } ).click();
	await finder.getByRole( 'button', { name: 'Refresh', exact: true } ).click();
	await ui.finderStartButton( page, 60001, 'Continue this ticket' ).click();
	await ui.workItemNumber( page, '60001' ).first().waitFor( { timeout: 30_000 } );
	await expect( finder ).toHaveCount( 0 );
} );
