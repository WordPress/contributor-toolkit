/**
 * The `toolkit` command (#764): a tool outside the window asking the app that
 * is open what sites it has and what one of them logged, and, once the person
 * allows it, reading its mail and changing it.
 *
 * The unit suite proves each half: the socket and its refusals, the command's
 * arguments and output, the list main.js answers with. What it cannot see is
 * the whole of it on a real machine: that the app, started the way it starts,
 * listens where the command it wrote looks; that the command runs on
 * Electron's own Node, with no Node of the host's, from a process the app did
 * not start; and that the pipe on Windows and the socket file elsewhere both
 * carry it. So the command is run here the way a terminal runs it, as the file
 * in the profile directory, and only its output is read.
 *
 * What this leaves out: a server that is running, since a journey starts none
 * (dev-server.spec.js says why), so `server` is only ever read as stopped; and
 * a packaged app, where the command names a CLI inside `app.asar` and a signed
 * Helper binary.
 *
 * Assertions are marked INVARIANT or CHARACTERISATION; see
 * ticket-branches.spec.js for why.
 */

const { spawn, spawnSync } = require( 'node:child_process' );
const fs = require( 'node:fs' );
const path = require( 'node:path' );
const { test, expect } = require( '../helpers/app.cjs' );
const ui = require( '../helpers/ui.cjs' );
const { makeSite, makePatchFile, addPullRequestToOrigin, advanceOrigin, currentBranch, read, write, LOGIN } = require( '../helpers/git-site.cjs' );

// Runs the command the app wrote, as a shell would. A `.cmd` cannot be
// spawned directly, so on Windows it goes through cmd.exe, which is also what
// a terminal there does with it.
const WINDOWS = process.platform === 'win32';
const shimOf = ( session ) => path.join( session.userDataDir, 'bin', WINDOWS ? 'toolkit.cmd' : 'toolkit' );

function toolkit( session, ...args ) {
	return toolkitIn( undefined, session, ...args );
}

// How long a command that is waited for gets. `spawnSync` stops the worker,
// and with it the test's own time limit, so a command the app never answers
// has to be ended here to fail as itself.
const COMMAND_TIMEOUT_MS = 100_000;

// The same, run in a folder, as a tool working in a checkout runs it.
function toolkitIn( cwd, session, ...args ) {
	const shim = shimOf( session );
	const result = WINDOWS
		? spawnSync( 'cmd.exe', [ '/d', '/s', '/c', `""${ shim }" ${ args.join( ' ' ) }"` ], { cwd, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, windowsVerbatimArguments: true, windowsHide: true } )
		: spawnSync( shim, args, { cwd, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS } );
	if ( result.error ) {
		throw new Error( `toolkit ${ args.join( ' ' ) }: ${ result.error.message }\n${ result.stderr || '' }` );
	}
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// The same command, not waited for: for one that is answered only after the
// person has pressed something in the window, which the test has to do while
// the command is still out.
function toolkitWaiting( session, ...args ) {
	const shim = shimOf( session );
	const child = WINDOWS
		? spawn( 'cmd.exe', [ '/d', '/s', '/c', `""${ shim }" ${ args.join( ' ' ) }"` ], { windowsVerbatimArguments: true, windowsHide: true } )
		: spawn( shim, args );
	let stdout = '';
	let stderr = '';
	let ended = false;
	child.stdout.on( 'data', ( chunk ) => {
		stdout += chunk;
	} );
	child.stderr.on( 'data', ( chunk ) => {
		stderr += chunk;
	} );
	const result = new Promise( ( resolve, reject ) => {
		child.on( 'error', reject );
		child.on( 'close', ( status ) => {
			ended = true;
			resolve( { status, stdout, stderr } );
		} );
	} );
	return { result, hasEnded: () => ended };
}

test( 'the toolkit command lists the open app\'s sites and reads one\'s log, keeps its mail behind the switch, and says so when the app is closed', async ( { session } ) => {
	const site = await makeSite( session, { label: 'listed-site' } );
	const { page } = await session.start( site.settings );
	await expect( ui.siteHeading( page, 'listed-site' ) ).toBeVisible( { timeout: 30_000 } );

	// CHARACTERISATION — the command is a file in the profile directory,
	// written once the app is listening, which the window does not wait for.
	await expect.poll( () => fs.existsSync( shimOf( session ) ), { timeout: 15_000 } ).toBe( true );

	// INVARIANT — asked for JSON, the command prints the site the app has,
	// where it is and what is checked out there, and nothing else on stdout.
	const listing = toolkit( session, 'sites', '--json' );
	expect( listing.stderr ).toBe( '' );
	expect( listing.status ).toBe( 0 );
	expect( JSON.parse( listing.stdout ) ).toEqual( {
		ok: true,
		sites: [ {
			path: site.dir,
			label: 'listed-site',
			project: 'core',
			workItem: null,
			branch: 'trunk',
			pullRequest: null,
			appliedPatch: null,
			initialized: true,
			installFailed: false,
			buildFailed: false,
			updateIncomplete: false,
			server: { running: false, url: null },
		} ],
	} );

	// INVARIANT — without the flag the same answer is sentences a person reads.
	const text = toolkit( session, 'sites' );
	expect( text.status ).toBe( 0 );
	expect( text.stdout ).toContain( 'listed-site (WordPress Core)' );
	expect( text.stdout ).toContain( `Path:    ${ site.dir }` );
	expect( text.stdout ).toContain( 'Work:    none (branch trunk)' );
	expect( text.stdout ).toContain( 'Server:  stopped' );

	// INVARIANT — run inside the checkout with no site named, the command is
	// about that site: it prints the end of the debug.log WordPress wrote
	// there. The folder is one the test's own process and the app may know by
	// two names (`/var` and `/private/var` on macOS), which is the case a tool
	// in a real checkout behind a symlink is in.
	const logDir = path.join( site.dir, 'build', 'wp-content' );
	fs.mkdirSync( logDir, { recursive: true } );
	fs.writeFileSync( path.join( logDir, 'debug.log' ), '[13-Nov-2026 09:00:00 UTC] PHP Notice:  first\n[13-Nov-2026 09:00:01 UTC] PHP Warning:  second\n' );
	const log = toolkitIn( path.join( site.dir, 'src' ), session, 'log', '--lines', '1' );
	expect( log.stderr ).toBe( '' );
	expect( log.status ).toBe( 0 );
	expect( log.stdout.trim() ).toBe( '[13-Nov-2026 09:00:01 UTC] PHP Warning:  second' );

	// INVARIANT — run in a folder that is no site's, it is refused, by name.
	const elsewhere = toolkitIn( session.userDataDir, session, 'log', '--json' );
	expect( elsewhere.status ).toBe( 1 );
	expect( JSON.parse( elsewhere.stdout ) ).toMatchObject( { ok: false, code: 'unknown-site' } );

	// INVARIANT — the mail is not one of the reads a tool has out of the box:
	// with the switch as the app ships it, off, it is refused, by name.
	const mail = toolkit( session, 'mail', 'listed-site', '--json' );
	expect( mail.status ).toBe( 1 );
	expect( JSON.parse( mail.stdout ) ).toMatchObject( { ok: false, code: 'tools-not-allowed' } );

	// INVARIANT — asking changed nothing: the site is still the one on screen.
	await expect( ui.siteHeading( page, 'listed-site' ) ).toBeVisible();

	// INVARIANT — with the app closed the command fails, and says why in words
	// a tool can pass on, with a code it can branch on.
	await session.close();
	const closed = toolkit( session, 'sites', '--json' );
	expect( closed.status ).toBe( 1 );
	expect( JSON.parse( closed.stdout ) ).toMatchObject( { ok: false, code: 'not-running' } );
} );

/**
 * A tool changing a site: the dev server, started and stopped.
 *
 * What only a launch can show is the whole road: the command, the socket,
 * main's gate, the window asked, the row pressing its own button, the page's
 * state read back, and the answer on stdout. And the two things a person
 * does first: find the command, and turn the switch on.
 *
 * Nothing is run, as in dev-server.spec.js, which says what that leaves out:
 * the handlers that start and stop a server, start a script and open a page
 * in the browser are answered by stubs. The stub that starts the server says
 * its address itself, on the channel the real one says it on, and answers at
 * once; the real one answers only once the server is up.
 */
test( 'a tool can start and stop a site\'s server only once the settings allow it, and the window shows what it did', async ( { session } ) => {
	const URL = 'http://127.0.0.1:9400/';
	const site = await makeSite( session, { label: 'served-site' } );
	const { app, page } = await session.start( site.settings );
	await expect( ui.siteHeading( page, 'served-site' ) ).toBeVisible( { timeout: 30_000 } );
	await expect.poll( () => fs.existsSync( shimOf( session ) ), { timeout: 15_000 } ).toBe( true );
	await app.evaluate( ( { ipcMain }, url ) => {
		const asked = { starts: [], stops: [], opened: [] };
		global.__e2eToolkit = asked;
		const replace = ( channel, handler ) => {
			ipcMain.removeHandler( channel );
			ipcMain.handle( channel, handler );
		};
		replace( 'playground:start', ( event, dir ) => {
			asked.starts.push( dir );
			event.sender.send( 'playground:url', { sitePath: dir, url } );
			return { ok: true, url };
		} );
		replace( 'playground:stop', ( event, dir ) => {
			asked.stops.push( dir );
			return { ok: true };
		} );
		replace( 'npm:run-script', () => ( { runId: 'e2e-watch' } ) );
		replace( 'npm:kill', () => ( { ok: true } ) );
		replace( 'url:open', ( event, opened ) => {
			asked.opened.push( opened );
			return true;
		} );
	}, URL );
	const asked = () => app.evaluate( () => global.__e2eToolkit );
	const startButton = page.getByRole( 'button', { name: 'Start development server', exact: true } );
	await expect( startButton.first() ).toBeVisible( { timeout: 30_000 } );

	// INVARIANT — with the switch as the app ships it, off, a tool is refused
	// and told where the switch is, and no server is asked for.
	const refused = toolkit( session, 'server', 'start', 'served-site', '--json' );
	expect( refused.status ).toBe( 1 );
	expect( JSON.parse( refused.stdout ) ).toMatchObject( { ok: false, code: 'tools-not-allowed' } );
	expect( ( await asked() ).starts ).toEqual( [] );

	// INVARIANT — the settings say where the command is, as a shell takes it,
	// and hold the switch.
	await ui.settingsButton( page ).click();
	const dialog = ui.settingsDialog( page );
	await ui.settingsTab( page, 'Tools' ).click();
	await expect( dialog.getByText( `"${ shimOf( session ) }"`, { exact: true } ) ).toBeVisible();
	const allow = dialog.getByRole( 'switch', { name: 'Let tools on this computer change my sites', exact: true } );
	await expect( allow ).not.toBeChecked();
	await allow.click();
	await expect( allow ).toBeChecked();
	await ui.closeDialogButton( dialog ).click();

	// INVARIANT — turned on, the same switch lets a tool read the site's mail:
	// a site that has sent nothing has none, and says so.
	const mail = toolkit( session, 'mail', 'served-site', '--json' );
	expect( mail.status ).toBe( 0 );
	expect( JSON.parse( mail.stdout ) ).toEqual( { ok: true, site: site.dir, total: 0, emails: [] } );

	// INVARIANT — turned on, the command starts the site's server, once, and
	// answers with its address; and the page says the server is up, as it
	// would had the button been pressed.
	const started = toolkit( session, 'server', 'start', 'served-site', '--json' );
	expect( started.stderr ).toBe( '' );
	expect( JSON.parse( started.stdout ) ).toEqual( { ok: true, site: site.dir, url: URL, started: true } );
	expect( ( await asked() ).starts ).toEqual( [ site.dir ] );
	await expect( page.getByRole( 'link', { name: 'View site', exact: true } ).first() ).toBeVisible();

	// INVARIANT — asked again, it starts nothing and says the address it has.
	const again = toolkit( session, 'server', 'start', 'served-site' );
	expect( again.stdout ).toBe( `The server was already running at ${ URL }\n` );
	expect( ( await asked() ).starts ).toEqual( [ site.dir ] );

	// INVARIANT — stop stops that server, and the page offers the start again.
	const stopped = toolkit( session, 'server', 'stop', 'served-site', '--json' );
	expect( JSON.parse( stopped.stdout ) ).toEqual( { ok: true, site: site.dir, stopped: true } );
	expect( ( await asked() ).stops ).toEqual( [ site.dir ] );
	await expect( startButton.first() ).toBeVisible();
} );

/**
 * A tool doing a contributor's round on a ticket: link it, build, check out
 * the pull request on it, leave it, unlink, and update trunk.
 *
 * The pull request and the Trac attachment are the steps the person takes part
 * in: the command opens the preview and is answered only after the preview's
 * own button is pressed, or it is closed.
 *
 * Every one of these is the page's own flow, started from outside, so what
 * this asserts is the two things only a launch shows: that the page's
 * function was reached with what the tool sent, and that the command was
 * answered when the flow had ended and not before. The checkout is read
 * from the repository after each answer, which is what "ended" means.
 *
 * Git is real, against an origin on disk, and so is `npm run build`, which
 * in the fixture does nothing and exits 0. What is stubbed is what would
 * leave the machine: the ticket's pull requests and attachments, and the
 * GitHub account, as in pr-checkout.spec.js.
 */
test( 'a tool links a ticket, builds, checks out a pull request and applies a patch once the person confirms each, unlinks, and updates trunk', async ( { session } ) => {
	test.setTimeout( 240_000 );
	const PR = 7;
	const site = await makeSite( session, { label: 'worked-site', origin: true } );
	addPullRequestToOrigin( site.origin, PR, { [ LOGIN ]: '<?php // pull request 7\n' } );
	const { app, page } = await session.start( { ...site.settings, preferences: { toolAccess: true } } );
	await expect( ui.siteHeading( page, 'worked-site' ) ).toBeVisible( { timeout: 30_000 } );
	await expect.poll( () => fs.existsSync( shimOf( session ) ), { timeout: 15_000 } ).toBe( true );
	await app.evaluate( ( { ipcMain } ) => {
		const replace = ( channel, handler ) => {
			ipcMain.removeHandler( channel );
			ipcMain.handle( channel, handler );
		};
		replace( 'git:list-ticket-patches', () => ( { ok: true, prs: { status: 'ok', items: [] } } ) );
		replace( 'trac:list-attachments', () => ( { ok: true, status: 'ok', items: [] } ) );
		replace( 'github:account', () => ( { ok: true, login: 'janedoe', configured: true, testMode: null } ) );
	} );
	const json = ( ...args ) => {
		const result = toolkit( session, ...args, 'worked-site', '--json' );
		return { status: result.status, ...JSON.parse( result.stdout ) };
	};

	// INVARIANT — linked, the site is on the ticket's branch by the time the
	// command answers, and the page names the ticket.
	const linked = json( 'ticket', 'link', '60001' );
	expect( linked ).toMatchObject( { status: 0, ok: true, ticket: 60001 } );
	expect( currentBranch( site.dir ) ).toBe( linked.branch );
	expect( linked.branch ).not.toBe( 'trunk' );
	await expect( ui.workItemNumber( page, '60001' ).first() ).toBeVisible();

	// INVARIANT — a script on the terminal's list runs to its end and its
	// exit is the answer; one that is a watch, or is not on the list, is
	// refused and runs nothing.
	expect( json( 'run', 'build' ) ).toMatchObject( { status: 0, ok: true, command: 'npm run build', code: 0 } );
	expect( json( 'run', 'watch' ) ).toMatchObject( { status: 1, ok: false, code: 'unsupported-script' } );
	expect( json( 'run', 'postinstall' ) ).toMatchObject( { status: 1, ok: false, code: 'unsupported-script' } );

	const waitingJson = ( ...args ) => {
		const command = toolkitWaiting( session, ...args, 'worked-site', '--json' );
		return { ...command, answer: command.result.then( ( result ) => ( { status: result.status, ...JSON.parse( result.stdout ) } ) ) };
	};
	const preview = page.getByRole( 'dialog' ).filter( { hasText: `PR #${ PR } changes 1 file.` } );

	// INVARIANT — a tool cannot check out a pull request by itself. The
	// command opens the preview in the window and waits there: nothing is
	// checked out, and the command has not answered, until the person has.
	const declining = waitingJson( 'pr', 'checkout', String( PR ) );
	await expect( preview ).toBeVisible( { timeout: 30_000 } );
	expect( declining.hasEnded() ).toBe( false );
	expect( currentBranch( site.dir ) ).toBe( linked.branch );
	// INVARIANT — closed without its button pressed, the pull request is not
	// checked out, and the tool is told the person said no.
	await preview.getByRole( 'button', { name: 'Cancel', exact: true } ).click();
	expect( await declining.answer ).toMatchObject( { status: 1, ok: false, code: 'declined' } );
	expect( currentBranch( site.dir ) ).toBe( linked.branch );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // trunk\n' );

	// INVARIANT — confirmed, the pull request is checked out, its file is on
	// disk, and the build after it has ended, by the time the command answers.
	const checking = waitingJson( 'pr', 'checkout', String( PR ) );
	await expect( preview ).toBeVisible( { timeout: 30_000 } );
	expect( currentBranch( site.dir ) ).toBe( linked.branch );
	await ui.applyAndRebuildButton( page ).click();
	expect( await checking.answer ).toMatchObject( { status: 0, ok: true, pullRequest: PR, checkedOut: true } );
	expect( currentBranch( site.dir ) ).toBe( `pr/${ PR }` );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // pull request 7\n' );
	await expect( page.getByText( `PR #${ PR } is applied.`, { exact: true } ) ).toBeVisible();
	// Asked again, there is nothing to do.
	expect( json( 'pr', 'checkout', String( PR ) ) ).toMatchObject( { ok: true, checkedOut: false } );

	// INVARIANT — leaving puts the ticket's branch back, with trunk's file.
	expect( json( 'pr', 'leave' ) ).toMatchObject( { status: 0, ok: true, left: true, ticket: 60001 } );
	expect( currentBranch( site.dir ) ).toBe( linked.branch );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // trunk\n' );

	// INVARIANT — a Trac attachment waits for the person as a pull request
	// does. Closed, nothing is written and the tool is told the answer was no;
	// confirmed, it is on disk and built by the time the command answers.
	const PATCH = 'ticket-60001.diff';
	const patchText = fs.readFileSync( makePatchFile( session, PATCH, [ { file: 'wp-login.php', from: '<?php // trunk', to: '<?php // from Trac' } ] ), 'utf8' );
	await app.evaluate( ( { ipcMain }, [ filename, text ] ) => {
		const url = `https://core.trac.wordpress.org/raw-attachment/ticket/60001/${ filename }`;
		const answers = {
			'trac:list-attachments': () => ( { ok: true, status: 'ok', items: [ { filename, url, applyable: true, dateText: '11/10/2026 10:00:00 AM' } ] } ),
			'trac:fetch-attachment': () => ( { ok: true, text } )
		};
		for ( const [ channel, answer ] of Object.entries( answers ) ) {
			ipcMain.removeHandler( channel );
			ipcMain.handle( channel, answer );
		}
	}, [ PATCH, patchText ] );
	const patchPreview = page.getByRole( 'dialog', { name: `Apply ${ PATCH }`, exact: true } );
	const refusing = waitingJson( 'patch', 'apply' );
	await expect( patchPreview ).toBeVisible( { timeout: 30_000 } );
	expect( refusing.hasEnded() ).toBe( false );
	await patchPreview.getByRole( 'button', { name: 'Cancel', exact: true } ).click();
	expect( await refusing.answer ).toMatchObject( { status: 1, ok: false, code: 'declined' } );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // trunk\n' );
	const applying = waitingJson( 'patch', 'apply' );
	await expect( patchPreview ).toBeVisible( { timeout: 30_000 } );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // trunk\n' );
	await ui.applyAndRebuildButton( page ).click();
	expect( await applying.answer ).toMatchObject( { status: 0, ok: true, appliedPatch: PATCH } );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // from Trac\n' );
	expect( json( 'patch', 'apply' ) ).toMatchObject( { status: 1, ok: false, code: 'already-applied' } );

	// INVARIANT — unlinked, the site is on trunk.
	expect( json( 'ticket', 'unlink' ) ).toMatchObject( { status: 0, ok: true, ticket: null } );
	expect( currentBranch( site.dir ) ).toBe( 'trunk' );

	// INVARIANT — an update brings what trunk has now, and is answered once
	// the build after it has passed; asked again, there is nothing to bring.
	advanceOrigin( site.origin, { [ LOGIN ]: '<?php // trunk moved on\n' } );
	expect( json( 'update' ) ).toMatchObject( { status: 0, ok: true, updated: true } );
	expect( read( site.dir, LOGIN ) ).toBe( '<?php // trunk moved on\n' );
	expect( json( 'update' ) ).toMatchObject( { status: 0, ok: true, updated: false, upToDate: true } );
} );

/**
 * A tool is turned away from a site while the window is asking about it.
 *
 * The question an update asks over edits in the tree lists the files of the
 * ticket that was checked out when it opened, and its Discard throws away
 * whatever is in the tree when it is pressed. A tool that linked another
 * ticket and edited there while the dialog was open had Discard take that
 * ticket's edits. The unit suite gives the row a state that says "asking";
 * what only a launch shows is that the real dialogs, the update's and the
 * confirmation over it, and the panel about edits on trunk, are what set it.
 *
 * Git is real, as in the journey above, with the same three stubs.
 */
test( 'a tool cannot switch a site\'s ticket while the window is asking what to do with the edits an update would reset', async ( { session } ) => {
	test.setTimeout( 240_000 );
	const EDIT = '<?php // ticket 60001, edited\n';
	const site = await makeSite( session, { label: 'asked-site', origin: true } );
	const { app, page } = await session.start( { ...site.settings, preferences: { toolAccess: true } } );
	await expect( ui.siteHeading( page, 'asked-site' ) ).toBeVisible( { timeout: 30_000 } );
	await expect.poll( () => fs.existsSync( shimOf( session ) ), { timeout: 15_000 } ).toBe( true );
	await app.evaluate( ( { ipcMain } ) => {
		const replace = ( channel, handler ) => {
			ipcMain.removeHandler( channel );
			ipcMain.handle( channel, handler );
		};
		replace( 'git:list-ticket-patches', () => ( { ok: true, prs: { status: 'ok', items: [] } } ) );
		replace( 'trac:list-attachments', () => ( { ok: true, status: 'ok', items: [] } ) );
		replace( 'github:account', () => ( { ok: true, login: 'janedoe', configured: true, testMode: null } ) );
	} );
	const json = ( ...args ) => {
		const result = toolkit( session, ...args, 'asked-site', '--json' );
		return { status: result.status, ...JSON.parse( result.stdout ) };
	};

	// INVARIANT — the question about edits on trunk holds a tool as the
	// dialogs below do: a link to another ticket would retarget the panel
	// the person is reading, so it is refused, and nothing moves.
	write( site.dir, LOGIN, EDIT );
	expect( json( 'ticket', 'link', '60001' ) ).toMatchObject( { status: 1, ok: false, code: 'dirty-trunk' } );
	expect( json( 'ticket', 'link', '60002' ) ).toMatchObject( { status: 1, ok: false, code: 'busy' } );
	expect( json( 'run', 'build' ) ).toMatchObject( { status: 1, ok: false, code: 'busy' } );
	expect( currentBranch( site.dir ) ).toBe( 'trunk' );
	// INVARIANT — the one way through is the answer the refusal names: the
	// same ticket, with --carry. The edit comes along, and is nowhere but in
	// the files.
	const first = json( 'ticket', 'link', '60001', '--carry' );
	expect( first ).toMatchObject( { status: 0, ok: true, ticket: 60001 } );
	expect( currentBranch( site.dir ) ).toBe( first.branch );
	expect( read( site.dir, LOGIN ) ).toBe( EDIT );

	// INVARIANT — an update over that edit is not made: the window asks, and
	// the tool is told it is asking.
	expect( json( 'update' ) ).toMatchObject( { status: 1, ok: false, code: 'dirty' } );
	const question = page.getByRole( 'dialog', { name: 'Update to latest trunk?' } );
	await expect( question ).toBeVisible();
	// The file is listed as the platform writes its path, so only its name
	// is looked for.
	await expect( question.getByText( path.basename( LOGIN ), { exact: false } ) ).toBeVisible();

	// INVARIANT — while that question is open, a tool cannot move the site to
	// another ticket: the link is refused, the branch is the one the question
	// is about, and the edit is still in the file.
	const refused = json( 'ticket', 'link', '60002' );
	expect( refused ).toMatchObject( { status: 1, ok: false, code: 'busy' } );
	expect( refused.error ).toContain( 'asking a question' );
	expect( currentBranch( site.dir ) ).toBe( first.branch );
	expect( read( site.dir, LOGIN ) ).toBe( EDIT );
	// Nor start anything else there.
	expect( json( 'run', 'build' ) ).toMatchObject( { status: 1, ok: false, code: 'busy' } );
	expect( json( 'update' ) ).toMatchObject( { status: 1, ok: false, code: 'busy' } );

	// INVARIANT — the same holds one step further in, with Discard chosen and
	// the confirmation over it open: this is the moment a switch would have
	// had the answer discard the other ticket's work.
	await question.getByRole( 'button', { name: /^Discard them/ } ).click();
	await question.getByRole( 'button', { name: 'Discard & update', exact: true } ).click();
	await expect( ui.confirmDialog( page ) ).toBeVisible();
	expect( json( 'ticket', 'link', '60002' ) ).toMatchObject( { status: 1, ok: false, code: 'busy' } );
	expect( currentBranch( site.dir ) ).toBe( first.branch );
	expect( read( site.dir, LOGIN ) ).toBe( EDIT );

	// INVARIANT — with both questions answered no, nothing was discarded, and
	// the site takes a tool's switch again. The first ticket's edit went with
	// its branch, and is there when the site comes back to it.
	await ui.confirmNoButton( page ).click();
	await expect( ui.confirmDialog( page ) ).toHaveCount( 0 );
	await question.getByRole( 'button', { name: 'Cancel', exact: true } ).click();
	await expect( question ).toHaveCount( 0 );
	expect( read( site.dir, LOGIN ) ).toBe( EDIT );
	const second = json( 'ticket', 'link', '60002' );
	expect( second ).toMatchObject( { status: 0, ok: true, ticket: 60002 } );
	expect( currentBranch( site.dir ) ).toBe( second.branch );
	expect( second.branch ).not.toBe( first.branch );
	expect( json( 'ticket', 'link', '60001' ) ).toMatchObject( { status: 0, ok: true, ticket: 60001 } );
	expect( read( site.dir, LOGIN ) ).toBe( EDIT );

	// INVARIANT — a review of the changes holds a tool too: the pull request
	// opened from it is made from whatever is checked out when its button is
	// pressed. Closed, the site takes a tool's switch again.
	await ui.reviewChangesButton( page ).click();
	const review = page.getByRole( 'dialog', { name: 'Review & submit changes', exact: true } );
	await expect( review ).toBeVisible();
	expect( json( 'ticket', 'link', '60002' ) ).toMatchObject( { status: 1, ok: false, code: 'busy' } );
	expect( currentBranch( site.dir ) ).toBe( first.branch );
	await page.keyboard.press( 'Escape' );
	await expect( review ).toHaveCount( 0 );
	expect( json( 'ticket', 'link', '60002' ) ).toMatchObject( { status: 0, ok: true, ticket: 60002 } );
} );
