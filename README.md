# WordPress Contributor Toolkit

[![Unit tests](https://github.com/WordPress/contributor-toolkit/actions/workflows/unit-tests.yml/badge.svg?branch=trunk)](https://github.com/WordPress/contributor-toolkit/actions/workflows/unit-tests.yml) [![E2E](https://github.com/WordPress/contributor-toolkit/actions/workflows/e2e.yml/badge.svg?branch=trunk)](https://github.com/WordPress/contributor-toolkit/actions/workflows/e2e.yml) [![Latest release](https://img.shields.io/github/v/release/WordPress/contributor-toolkit)](https://github.com/WordPress/contributor-toolkit/releases/latest) [![Downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FWordPress%2Fcontributor-toolkit%2Fmetrics%2Fbadge.json)](https://github.com/WordPress/contributor-toolkit/blob/trunk/STATS.md)

The [WordPress Contributor Toolkit](https://wordpress.github.io/contributor-toolkit/) is a free, open-source desktop app from the WordPress project. It sets up a WordPress Core (`wordpress-develop`) or Gutenberg development environment, runs it, and turns your changes into a patch or pull request. You don't need to install Git, Node.js, npm or Docker.

It is made for first-time contributors, including people at Contributor Days, and runs on macOS (Apple Silicon), Windows (x64) and Linux (x86_64).

**[Download the latest release](https://github.com/WordPress/contributor-toolkit/releases/latest)** or **[read the getting started guide](https://wordpress.github.io/contributor-toolkit/guide/getting-started)**.

![A site ready for work: the sites list, the page's header with the server's and the build watch's buttons and Review & submit changes, the Trac ticket card with a ticket linked and the pull requests that cite it, and the site's details with its server and build watch](https://wordpress.github.io/contributor-toolkit/screenshots/site-view.png)

## Why

One of the most common complaints from Contributor Day facilitators is this: participants spend the entire session trying to set up their local environment and never get to actually contribute.

Before writing a single line of code, a first-time WordPress core contributor typically needs to install Git, Node.js, npm, Docker, configure everything correctly, and troubleshoot whatever breaks along the way. At in-person events, this alone can take hours — sometimes the full day.

Setup is the first wall, not the only one. A newcomer with a running environment still has to find whether somebody already wrote a patch for the ticket, get that patch into their checkout, understand why it does not apply when it does not, and work out how to send a change back to a project that reviews on Trac but takes pull requests on GitHub. Each of those steps has its own tooling and its own way to fail quietly.

The toolkit aims to remove that whole path, not just its first step.

## What you can do with it

Each of these has a page in the user guide.

- **[Create a WordPress Core or Gutenberg development site](https://wordpress.github.io/contributor-toolkit/guide/creating-a-site)** with nothing installed on the host. A Core site is a `wordpress-develop` checkout; a Gutenberg site is a `gutenberg` checkout served as a plugin in a stock WordPress. The clone, the dependency install and the first build run as [one continuous chain](https://wordpress.github.io/contributor-toolkit/guide/setup-wizard) rather than four clicks.
- **[Link a Trac ticket](https://wordpress.github.io/contributor-toolkit/guide/trac-tickets)** to a Core site and read its facts in the app: summary, status and resolution, type, milestone, component, keywords, age. A ticket can also arrive from a browser: the app answers `wpct://ticket/62281` links and offers the ticket to the site you have open. On a Gutenberg site, **[link a GitHub issue](https://wordpress.github.io/contributor-toolkit/guide/gutenberg-issues)** instead, and the app lists the pull requests that cite it.
- **[Try the work that already exists on it](https://wordpress.github.io/contributor-toolkit/guide/applying-patches)**: pull requests are checked out on their own branches with the author's commits, on both projects, while on Core `.diff` and `.patch` files are previewed and applied to the current ticket as removable layers. When a patch file will not apply, the app says which regions failed and why, and leaves the checkout untouched.
- **[Hold work for several tickets or issues in one site](https://wordpress.github.io/contributor-toolkit/guide/ticket-branches)**. Each one gets its own branch inside the site, so moving between them is a file swap of seconds instead of another clone and another install.
- **[Run the site](https://wordpress.github.io/contributor-toolkit/guide/running-the-site)** and debug it: a [debug log tab](https://wordpress.github.io/contributor-toolkit/guide/logs-and-debugging) with fatals surfaced instead of hidden behind the recovery screen, [the database](https://wordpress.github.io/contributor-toolkit/guide/database), [captured mail](https://wordpress.github.io/contributor-toolkit/guide/mail), [a terminal](https://wordpress.github.io/contributor-toolkit/guide/terminal) using the Node.js runtime the app bundles, and [step debugging with Xdebug](https://wordpress.github.io/contributor-toolkit/guide/step-debugging) in VS Code, Cursor, PhpStorm, Zed or Sublime Text.
- **[Send the change back](https://wordpress.github.io/contributor-toolkit/guide/submitting-changes)**: [a GitHub pull request](https://wordpress.github.io/contributor-toolkit/guide/submit-github-pr) to `wordpress-develop` or `WordPress/gutenberg`, opened through device sign-in with no credential on disk, [a patch attached to Trac](https://wordpress.github.io/contributor-toolkit/guide/submit-trac) (Core only), or [a patch handed to a mentor](https://wordpress.github.io/contributor-toolkit/guide/submit-mentor) that keeps your name on the work.
- **[Keep the site current with trunk](https://wordpress.github.io/contributor-toolkit/guide/trunk-updates)** without recreating it, fetching only what changed.

## Documentation

**The user guide lives at <https://wordpress.github.io/contributor-toolkit/>** — installing the app, creating a site, working on a Trac ticket, applying patches and PRs, and submitting your changes as a pull request, a Trac attachment, or a patch for a mentor.

Make WordPress posts:
- [WordPress Core Dev Environment Toolkit: A Faster Path to Your First Core Contribution](https://make.wordpress.org/core/2026/04/16/wordpress-core-dev-environment-toolkit-a-faster-path-to-your-first-core-contribution/) (April 2026)
- [WordPress Contributor Toolkit 1.0: A smoother workflow for your first Core contribution](https://make.wordpress.org/core/2026/08/14/wordpress-contributor-toolkit-1-0-a-smoother-workflow-for-your-first-core-contribution/) (August 2026)
- [WordPress Contributor Toolkit 1.2: One app for your first Core or Gutenberg contribution](https://make.wordpress.org/core/2026/09/25/wordpress-contributor-toolkit-1-2-one-app-for-your-first-core-or-gutenberg-contribution/) (September 2026)
- [WordPress Contributor Toolkit 2.0: A redesigned app, in your language](https://make.wordpress.org/core/2026/10/23/wordpress-contributor-toolkit-2-0-a-redesigned-app-in-your-language/) (October 2026)
- [WordPress Contributor Toolkit 2.1: Step through Core with Xdebug](https://make.wordpress.org/core/2026/12/08/wordpress-contributor-toolkit-2-1-step-through-core-with-xdebug/) (December 2026)

What follows here is only what a contributor to *this repository* needs.

## Getting started

### Just using the app

Download the latest packaged build from the [Releases page](https://github.com/WordPress/contributor-toolkit/releases/latest) and follow [Getting started](https://wordpress.github.io/contributor-toolkit/guide/getting-started) in the user guide — it covers picking the right file per platform, the macOS Gatekeeper notes, and the first-contribution walkthrough.

### Build from source

Requirements: a recent Node.js to build the Electron app itself (runtime for the app is bundled).

```bash
npm install
npm start            # run Electron + renderer in watch mode

# Package installers (no publishing):
npm run dist         # all configured targets
npm run dist:win     # Windows (x64 by default)
npm run dist:win:arm64
```

The renderer is bundled by esbuild into `src/renderer/index.js` and `index.css`. Those are generated files, are not committed, and are rebuilt by `npm install`, `npm start` and every `npm run dist` — so there is no bundling step to remember after changing `src/renderer/index.jsx` or the components and hooks it imports from `src/renderer/components/` and `src/renderer/hooks/`. `npm run build:once` still exists if you want to rebuild on its own.

Output goes to `dist/`. On Linux, `npm run dist` creates an AppImage, a `.deb` and an `.rpm`; building the `.rpm` needs `rpmbuild` (the `rpm` package on Debian and Ubuntu). macOS packages use the build machine's architecture, and the published macOS builds currently target Apple Silicon (`arm64`) only.

### App icon

This app uses the official WordPress “W mark” as its icon.

- Source SVG: `build/wordpress-wmark.svg`
- Packaged icons: `build/icon.icns` (macOS), `build/icon.png` (Linux), `build/icon.ico` (Windows)

Electron Builder picks these up via `build` configuration in `package.json`.

## Technical notes

How the app works from a user's point of view — the toolchain it bundles, keeping a site up to date with trunk, what SQLite does and doesn't cover — is documented in the [user guide](https://wordpress.github.io/contributor-toolkit/), not here.

### Why Electron?

* WordPress core relies on Node.js, npm, and webpack for its build system. Electron is an easy way to install Node.js on all major platforms.
* It's a single, self-contained file. It's easy to distribute and install – it can be distributed on a USB sticks if everything else fails.

### Ideas and future work

- Explore bundling MySQL server with the app.
- Potentially integrate with Studio to benefit from wp-cli integration and other Studio features.
- Resolve conflicts in the app. Branches, commits and pushes are already handled for each work item, but when a work item's branch cannot move onto current trunk, the app still hands it to a mentor.

### Download stats

Release downloads are the only usage signal this project has, and GitHub keeps no history of them, so a weekly workflow records the counts to a `metrics` branch. See [STATS.md](STATS.md) for how to read them and what they do and don't measure.

### Contributing

Much of the work here happens with the support of AI coding agents, and the quality bar is held by a set of guardrails rather than by trusting the agent. See [CONTRIBUTING.md](CONTRIBUTING.md) for what runs on every pull request (repo-wide lint, unit tests and end-to-end journeys on macOS and Windows) and the single review standard to run yourself before opening one, as the `/self-review` skill in Claude Code, or by following the standard directly on any other agent.

### License

GPLv2 or later. See [LICENSE](LICENSE).
