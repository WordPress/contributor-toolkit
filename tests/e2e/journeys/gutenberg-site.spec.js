/**
 * A Gutenberg site, seen through the app (#251).
 *
 * The same page as a Core site, told apart by a tag and by what it works on:
 * a GitHub issue where Core has a Trac ticket, on a branch under issue/, with
 * no patch-file picker, no Trac attachments and no "Attach to Trac", and a
 * Trac ticket that arrives from a link turned away rather than linked. The
 * decisions live in the registry, the work-item provider and the notice
 * module; this is the one place that says the page follows them.
 */

const { test, expect } = require( '../helpers/app.cjs' );
const ui = require( '../helpers/ui.cjs' );
const { makeSite, branches, addPullRequestToOrigin, currentBranch, read, write, LOGIN } = require( '../helpers/git-site.cjs' );
const { gitOk } = require( '../../unit/helpers/git.cjs' );

const PR = 7;
const PR_CONTENT = '<?php // pull request 7\n';

test( 'a Gutenberg site is tagged, works on a GitHub issue under issue/, and turns a ticket link away', async ( { session } ) => {
	const site = await makeSite( session, { origin: true } );
	site.settings.siteMeta[ site.dir ].projectType = 'gutenberg';
	addPullRequestToOrigin( site.origin, PR, { [ LOGIN ]: PR_CONTENT } );
	const { app, page } = await session.start( site.settings );
	// Trac stands in for itself: if anything on this site asks for the ticket
	// with the issue's number, the stub answers with a Core ticket's facts and
	// records the call, so the check below can fail by name.
	await app.evaluate( ( { ipcMain }, pr ) => {
		ipcMain.removeHandler( 'trac:list-attachments' );
		ipcMain.handle( 'trac:list-attachments', () => {
			global.__tracScrapes = ( global.__tracScrapes || 0 ) + 1;
			return { ok: true, status: 'ok', items: [], ticket: { summary: 'A CORE TICKET WITH THE SAME NUMBER', keywords: [] } };
		} );
		// GitHub stands in too, for whether a number is a pull request: the
		// fixture's own pull request is one, and so are 4497, whose
		// description closes 4498 and issue 70001, and 4498, which closes
		// nothing. On the real repository 71234 is a pull request as well.
		// Each number it is asked about is recorded, so a check that should
		// not have happened can fail by name too.
		ipcMain.removeHandler( 'github:is-pull-request' );
		ipcMain.handle( 'github:is-pull-request', ( _e, _sitePath, id ) => {
			global.__pullRequestChecks = ( global.__pullRequestChecks || [] ).concat( id );
			if ( id === 4497 ) return { ok: true, pullRequest: true, fixes: [ 4498, 70001 ] };
			return { ok: true, pullRequest: id === pr || id === 4498, fixes: [] };
		} );
	}, PR );

	// INVARIANT — the row and the header say which kind of site this is.
	await expect( page.getByText( 'Gutenberg', { exact: true } ).first() ).toBeVisible( { timeout: 30_000 } );

	// INVARIANT — the work-item card asks for a GitHub issue, and nothing on
	// the page asks for a Trac ticket or a patch file.
	await expect( ui.workItemHeading( page, 'GitHub issue' ) ).toBeVisible();
	await expect( page.getByRole( 'button', { name: 'Browse good first issues on GitHub', exact: true } ) ).toBeVisible();
	await expect( page.getByText( 'Check out a pull request', { exact: true } ) ).toBeVisible();
	await expect( page.getByText( 'Trac ticket', { exact: true } ) ).toHaveCount( 0 );
	await expect( ui.ticketField( page ) ).toHaveCount( 0 );
	await expect( ui.anyPatchFileButton( page ) ).toHaveCount( 0 );

	// INVARIANT — a pull-request URL pasted where the issue goes is refused by
	// name, before anything is written.
	const field = ui.issueField( page );
	await field.fill( 'https://github.com/WordPress/gutenberg/pull/4496' );
	await ui.linkIssueButton( page ).click();
	await expect( page.getByRole( 'alert' ).filter( { hasText: 'That is a pull request' } ) ).toBeVisible();
	expect( branches( site.dir ) ).toEqual( [ 'trunk' ] );

	// INVARIANT — so is a pull request's bare number, which only GitHub can
	// tell apart from an issue's, and the refusal says where a pull request
	// goes instead (#736).
	await field.fill( String( PR ) );
	await ui.linkIssueButton( page ).click();
	await expect( page.getByRole( 'alert' ).filter( { hasText: `#${ PR } is a pull request, not an issue, and its description does not say which issue here it fixes. To test it, use Check out a pull request.` } ) ).toBeVisible();
	expect( branches( site.dir ) ).toEqual( [ 'trunk' ] );

	// INVARIANT — a pull request that names the issues it fixes says which,
	// and offers to link each in its place (#748). Nothing is written until
	// an offer is taken.
	const offerFrom4497 = async () => {
		await field.fill( '4497' );
		await ui.linkIssueButton( page ).click();
		await expect( page.getByRole( 'alert' ).filter( { hasText: '#4497 is a pull request. It fixes #4498 and #70001. Link one of those issues instead' } ) ).toBeVisible();
	};
	await offerFrom4497();
	expect( branches( site.dir ) ).toEqual( [ 'trunk' ] );

	// INVARIANT — an offer is checked like the field: one that names another
	// pull request is refused, and its button goes with the sentence it
	// belonged to.
	await page.getByRole( 'button', { name: 'Link #4498', exact: true } ).click();
	await expect( page.getByRole( 'alert' ).filter( { hasText: '#4498 is a pull request, not an issue, and its description does not say which issue here it fixes.' } ) ).toBeVisible();
	await expect( page.getByRole( 'button', { name: 'Link #70001', exact: true } ) ).toHaveCount( 0 );
	expect( branches( site.dir ) ).toEqual( [ 'trunk' ] );

	// INVARIANT — taking an offer that is an issue links it.
	await offerFrom4497();
	await page.getByRole( 'button', { name: 'Link #70001', exact: true } ).click();
	await expect( ui.workItemNumber( page, 70001 ) ).toBeVisible( { timeout: 30_000 } );
	expect( branches( site.dir ) ).toContain( 'issue/70001' );
	await ui.unlinkButton( page ).click();
	await expect( ui.issueField( page ) ).toBeVisible( { timeout: 30_000 } );

	// INVARIANT — a number that already has a branch here is linked again
	// without asking GitHub, the way the branch list's own switch goes back to
	// it (#747). The check is made before the link starts, so once the card
	// names the issue, any check would already have been recorded.
	const checksOf = ( id ) => app.evaluate( ( _electron, n ) => ( global.__pullRequestChecks || [] ).filter( ( asked ) => asked === n ).length, id );
	// Once already: taking the offer asked, before 70001 had a branch.
	const checkedBefore = await checksOf( 70001 );
	expect( checkedBefore ).toBe( 1 );
	await field.fill( '70001' );
	await ui.linkIssueButton( page ).click();
	await expect( ui.workItemNumber( page, 70001 ) ).toBeVisible( { timeout: 30_000 } );
	expect( await checksOf( 70001 ) ).toBe( checkedBefore );
	await ui.unlinkButton( page ).click();
	await expect( ui.issueField( page ) ).toBeVisible( { timeout: 30_000 } );

	// INVARIANT — a branch deleted outside the app waives nothing. The list the
	// panel read when 70001 was unlinked still has it, but the link would make
	// the branch again, so GitHub is asked first (#747).
	gitOk( [ 'branch', '-D', 'issue/70001' ], site.dir );
	await field.fill( '70001' );
	await ui.linkIssueButton( page ).click();
	await expect( ui.workItemNumber( page, 70001 ) ).toBeVisible( { timeout: 30_000 } );
	expect( await checksOf( 70001 ) ).toBe( checkedBefore + 1 );
	await ui.unlinkButton( page ).click();
	await expect( ui.issueField( page ) ).toBeVisible( { timeout: 30_000 } );

	// INVARIANT — linking an issue by URL names it on the card and gives it a
	// branch under issue/, the noun its upstream uses; the Trac-only pieces
	// stay off the linked card too.
	await field.fill( 'https://github.com/WordPress/gutenberg/issues/71234#issuecomment-1' );
	await ui.linkIssueButton( page ).click();
	await expect( ui.workItemNumber( page, 71234 ) ).toBeVisible( { timeout: 30_000 } );
	await expect( ui.openWorkItemButton( page, 71234 ) ).toHaveAttribute( 'title', 'Open on GitHub' );
	await expect( ui.readTicketDetailsButton( page ) ).toHaveCount( 0 );
	await expect( page.getByText( 'Trac attachments', { exact: true } ) ).toHaveCount( 0 );
	await expect( page.getByText( 'Attach to Trac', { exact: true } ) ).toHaveCount( 0 );
	expect( branches( site.dir ) ).toContain( 'issue/71234' );
	expect( branches( site.dir ) ).not.toContain( 'ticket/71234' );

	// INVARIANT — linking an issue by hand does not read the Core ticket that
	// shares its number: no Trac window, and nothing of that ticket on the
	// card (#251). On a Core site the same link would open Trac (#292).
	await expect( page.getByText( 'No pull requests cite this issue yet.' ) ).toBeVisible( { timeout: 30_000 } );
	expect( await app.evaluate( () => global.__tracScrapes || 0 ) ).toBe( 0 );
	await expect( page.getByText( 'A CORE TICKET WITH THE SAME NUMBER' ) ).toHaveCount( 0 );
	await expect( page.getByText( /file attachment, not a pull request/ ) ).toHaveCount( 0 );

	// INVARIANT — a pull request is checked out from the site's own
	// repository: a wordpress-develop URL is refused by name, a
	// WordPress/gutenberg one is fetched. While it is applied the card says so
	// and offers the way back, and the way back is the issue's branch.
	const prField = ui.prField( page );
	await prField.fill( `https://github.com/WordPress/wordpress-develop/pull/${ PR }` );
	await ui.applyPrButton( page ).last().click();
	await expect( page.getByRole( 'alert' ).filter( { hasText: 'Only WordPress/gutenberg pull requests' } ) ).toBeVisible();
	await prField.fill( `https://github.com/WordPress/gutenberg/pull/${ PR }` );
	await ui.applyPrButton( page ).last().click();
	await expect( page.getByText( `PR #${ PR } changes 1 file.`, { exact: true } ) ).toBeVisible( { timeout: 30_000 } );
	await ui.applyAndRebuildButton( page ).click();
	await expect.poll( () => currentBranch( site.dir ), { timeout: 60_000 } ).toBe( `pr/${ PR }` );
	await expect( page.getByText( `PR #${ PR } is applied.`, { exact: true } ) ).toBeVisible( { timeout: 60_000 } );
	await expect( page.getByText( 'Your issue changes are saved separately and return when you revert this PR.' ) ).toBeVisible();
	expect( read( site.dir, LOGIN ) ).toBe( PR_CONTENT );

	await ui.revertPrButton( page ).click();
	await expect.poll( () => currentBranch( site.dir ), { timeout: 60_000 } ).toBe( 'issue/71234' );
	await expect( ui.workItemNumber( page, 71234 ) ).toBeVisible();
	await expect( page.getByText( `PR #${ PR } is applied.`, { exact: true } ) ).toHaveCount( 0 );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // trunk\n' );

	// INVARIANT — the pull-request destination is offered on a Gutenberg site
	// (#251), worded for GitHub: it costs a GitHub account, and nothing on the
	// pane says the flow is missing. Sending is not exercised here; that needs
	// a live GitHub and a sandbox upstream.
	write( site.dir, LOGIN, '<?php // my change\n' );
	await ui.reviewChangesButton( page ).click();
	await expect( page.getByText( 'Where this patch goes', { exact: true } ) ).toBeVisible( { timeout: 30_000 } );
	await expect( page.getByText( 'Open a pull request', { exact: true } ) ).toBeVisible();
	await expect( page.getByText( /A GitHub account\. The fork is made for you/ ) ).toBeVisible();
	await expect( page.getByText( /not supported yet|Not available yet/ ) ).toHaveCount( 0 );
	await expect( page.getByText( 'Attach to Trac', { exact: true } ) ).toHaveCount( 0 );
	await page.keyboard.press( 'Escape' );
	await expect( page.getByText( 'Where this patch goes', { exact: true } ) ).toHaveCount( 0 );

	// INVARIANT — a ticket from a link is refused by name, with nothing to
	// confirm, and no ticket branch appears.
	await app.evaluate( ( { app: electronApp }, url ) => {
		electronApp.emit( 'open-url', { preventDefault() {} }, url );
	}, 'wpct://ticket/62281' );
	await expect( page.getByText( 'Ticket #62281 cannot be linked to' ) ).toBeVisible( { timeout: 30_000 } );
	await expect( ui.linkTicketButton( page ) ).toHaveCount( 0 );
	expect( branches( site.dir ) ).not.toContain( 'ticket/62281' );

	// CHARACTERISATION — hiding the note is this site's business; the ticket
	// is not consumed by it.
	await page.getByRole( 'button', { name: 'Hide', exact: true } ).click();
	await expect( page.getByText( 'Ticket #62281 cannot be linked to' ) ).toHaveCount( 0 );
} );

test( 'a branch lost after the issue check decision cannot be recreated unchecked', async ( { session } ) => {
	const site = await makeSite( session, { origin: true } );
	site.settings.siteMeta[ site.dir ].projectType = 'gutenberg';
	const { app, page } = await session.start( site.settings );
	await app.evaluate( ( { ipcMain } ) => {
		// The last snapshot still includes the branch. Git no longer has it.
		ipcMain.removeHandler( 'branches:list' );
		ipcMain.handle( 'branches:list', () => ( {
			ok: true, current: 'trunk', branches: [ { ref: 'issue/7', ticketId: 7 } ],
		} ) );
		ipcMain.removeHandler( 'github:is-pull-request' );
		ipcMain.handle( 'github:is-pull-request', () => ( { ok: true, pullRequest: true, fixes: [] } ) );
	} );
	await ui.issueField( page ).fill( '7' );
	await ui.linkIssueButton( page ).click();
	await expect( page.getByRole( 'alert' ).filter( { hasText: 'The issue branch is gone. Link the issue again to check the number.' } ) ).toBeVisible();
	expect( branches( site.dir ) ).toEqual( [ 'trunk' ] );
} );
