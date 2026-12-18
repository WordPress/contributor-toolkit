// VitePress configuration for the user documentation site.
//
// The docs are a separate npm package (docs/package.json) on purpose: the root package's
// postinstall runs electron-builder and an esbuild build, which a docs-only CI job has no
// reason to pay for, and the app's dependency tree stays free of a static-site generator.
//
// `base` comes from the environment because this is a project Pages site — the site is
// served under /<repo-name>/, and this repository has already been renamed once
// (experimental-wp-dev-env → contributor-toolkit). The deploy workflow passes the live
// repository name in, so another rename cannot break asset URLs. The fallback only has
// to keep `npm run build` working locally.

import { defineConfig } from 'vitepress';
import llmstxt from 'vitepress-plugin-llms';

// The summary at the top of llms.txt. The page list below it is generated; this is not, so
// update it when the supported platforms or the limits change. Its headings are ### because the
// llms.txt format keeps ## for lists of links.
const llmsSummary = `The WordPress Contributor Toolkit is a free, open-source desktop app from the WordPress project. It sets up a WordPress Core (wordpress-develop) or Gutenberg development environment, runs it, and turns your changes into a patch or pull request. You don't need to install Git, Node.js, npm or Docker.

It is made for first-time contributors, including people at Contributor Days. Experienced contributors can use it too.

- Download: https://github.com/WordPress/contributor-toolkit/releases/latest
- User guide: https://wordpress.github.io/contributor-toolkit/
- Source code: https://github.com/WordPress/contributor-toolkit

### Supported computers

- macOS on Apple Silicon
- Windows on x64
- Linux on x86_64 (AppImage, .deb and .rpm)

### What it doesn't do

- There are no builds for Intel Macs or Windows on Arm.
- It can't add a checkout you already have. Every site is a new clone.
- It doesn't run in the browser. It uses WordPress Playground inside the desktop app.
- It uses SQLite, not MySQL.
- It doesn't upload patches to Trac for you. It saves the file and opens the ticket's attach page.
- Only Core sites can apply .diff or .patch files, or use Trac attachments. Both projects can open pull requests and save a patch for a mentor.`;

export default defineConfig( {
	title: 'WordPress Contributor Toolkit',
	description:
		'A desktop app that sets up a full WordPress core development environment with zero prerequisites.',
	base: process.env.DOCS_BASE ?? '/contributor-toolkit/',
	// A link to a page that does not exist should fail the build, not ship a 404.
	ignoreDeadLinks: false,
	// Markdown under docs/ that is written for contributors, not users, and so has
	// no business on the public user guide. testing.md (#70) documents how to run
	// the suites; CONTRIBUTING.md is its home for humans. Excluded rather than
	// moved so that PR does not have to change to land.
	srcExclude: [ 'testing.md' ],
	vite: {
		// Generates llms.txt and llms-full.txt into the build output, so AI
		// tools can read the guide without scraping the HTML. Generated at
		// build time rather than hand-written, so a page added or renamed
		// cannot leave them behind.
		plugins: [
			llmstxt( {
				// Full URLs, so the links in llms.txt still work when it is read away from the site.
				domain: 'https://wordpress.github.io',
				// Off: the plugin would add hidden text for AI tools to the home page.
				injectLLMHint: false,
				details: llmsSummary,
			} ),
		],
		server: {
			watch: {
				// The build writes into .vitepress/dist, which sits inside the
				// directory the dev server watches — so running `npm run docs:build`
				// with the dev server open makes it reload once per generated page.
				ignored: [ '**/.vitepress/dist/**' ],
			},
		},
	},
	themeConfig: {
		nav: [
			{ text: 'Guide', link: '/guide/getting-started' },
			// "Releases", not "Download": the platform-aware Download button is
			// on the landing page and in the guide, and two links called
			// "Download" that behave differently is the confusion this avoids.
			// This one goes to the list of every asset and past version.
			{
				text: 'Releases',
				link: 'https://github.com/WordPress/contributor-toolkit/releases/latest',
			},
		],
		sidebar: [
			{
				text: 'Start here',
				items: [
					{ text: 'Getting started', link: '/guide/getting-started' },
					{ text: 'Creating a site', link: '/guide/creating-a-site' },
					{ text: 'The setup wizard', link: '/guide/setup-wizard' },
				],
			},
			{
				text: 'Daily workflow',
				items: [
					{ text: 'Running the site', link: '/guide/running-the-site' },
					{ text: 'Staying up to date with trunk', link: '/guide/trunk-updates' },
					{ text: 'Opening your editor', link: '/guide/editors' },
				],
			},
			{
				text: 'Contributing changes',
				items: [
					{ text: 'Working on a Trac ticket', link: '/guide/trac-tickets' },
					{ text: 'Working on a GitHub issue', link: '/guide/gutenberg-issues' },
					{ text: 'Working on several tickets', link: '/guide/ticket-branches' },
					{ text: 'Applying patches and PRs', link: '/guide/applying-patches' },
					{ text: 'Submitting your changes', link: '/guide/submitting-changes' },
					{ text: 'Opening a pull request', link: '/guide/submit-github-pr' },
					{ text: 'Attaching a patch to Trac', link: '/guide/submit-trac' },
					{ text: 'Handing a patch to a mentor', link: '/guide/submit-mentor' },
				],
			},
			{
				text: 'Tools',
				items: [
					{ text: 'The terminal', link: '/guide/terminal' },
					{ text: 'Logs and debugging', link: '/guide/logs-and-debugging' },
					{ text: 'Step debugging with Xdebug', link: '/guide/step-debugging' },
					{ text: 'Catching outgoing email', link: '/guide/mail' },
					{ text: 'Browsing the database', link: '/guide/database' },
					{ text: 'The toolkit command', link: '/guide/toolkit-command' },
				],
			},
			{
				text: 'Reference',
				items: [
					{ text: 'Managing sites', link: '/guide/managing-sites' },
					{ text: 'Settings', link: '/guide/settings' },
					{ text: 'Troubleshooting', link: '/guide/troubleshooting' },
				],
			},
		],
		socialLinks: [
			{
				icon: 'github',
				link: 'https://github.com/WordPress/contributor-toolkit',
			},
		],
		outline: 'deep',
		search: { provider: 'local' },
	},
} );
