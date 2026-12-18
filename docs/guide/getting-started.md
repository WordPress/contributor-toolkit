# Getting started

The WordPress Contributor Toolkit is a desktop application for macOS (Apple Silicon), Windows, and Linux that sets up a full WordPress core or Gutenberg development environment with zero prerequisites.

You install it, choose a directory and a project, click a button, and you have:

- A cloned `wordpress-develop` or `gutenberg` repository
- A running WordPress dev server
- The ability to make code changes and turn them into a patch or pull request

No Git, no Node.js, no npm, no Docker needed. Everything is bundled inside the application as JavaScript/WASM, powered by [WordPress Playground](https://wordpress.github.io/wordpress-playground/).

::: tip Prepare at home before Contributor Day
Creating your first site downloads the full repository, installs its dependencies, and runs the first build. That means downloading a lot of files, so we recommend having at least one site fully set up a day or a few days before the event.

On Contributor Day, open that site and run [**Update to latest trunk**](./trunk-updates). The app fetches the changes made since your initial setup and only reinstalls dependencies if they changed. Most packages will already be cached, which uses far less of the venue's shared bandwidth than starting from scratch.
:::

## Install the app

<DownloadButton />

Download the latest build for your platform with the button above, or from the [Releases page](https://github.com/WordPress/contributor-toolkit/releases/latest), then open the app.

On Linux the button downloads an AppImage. The Releases page also has a `.deb` for Debian and Ubuntu and an `.rpm` for Fedora, which add the app to your application menu. From the folder you downloaded the file to, run `sudo apt install ./wordpress-contributor-toolkit-X.Y.Z-linux-amd64.deb` or `sudo dnf install ./wordpress-contributor-toolkit-X.Y.Z-linux-x86_64.rpm`, with the version you downloaded in place of `X.Y.Z`. To remove it, run `sudo apt remove wordpress-contributor-toolkit` or `sudo dnf remove wordpress-contributor-toolkit`.

If macOS blocks the app when you first open it, see [Troubleshooting](./troubleshooting#macos-blocks-the-app-from-opening).

## Your first contribution

1. Click **Create new site** at the top of the sidebar, choose a destination folder, and pick what to contribute to: **WordPress Core** (the default) or **Gutenberg**.
2. Wait. The app downloads the repository, then installs the dependencies and runs the first build on its own — go and get a coffee. See [The setup wizard](./setup-wizard).
3. When the checklist reaches its last step, click **Start dev server and finish the wizard**.
4. A browser window opens automatically. If not, click **View site** under **Server** in the site's details, or **wp-admin** to go straight to the dashboard.
5. Give the work a home: link a [Trac ticket](./trac-tickets) on a Core site or a [GitHub issue](./gutenberg-issues) on a Gutenberg site.
6. Make changes to the code — [open the site in your editor](./editors) straight from the app.
7. Click **Review & submit changes** to see a diff of everything you changed.
8. Choose how to send it. Every site can [open a pull request](./submit-github-pr) or [save a patch for a mentor](./submit-mentor); a Core site can also [attach the patch to Trac](./submit-trac).

That's it — you've contributed to WordPress.

::: tip You are not left guessing what to do next
When a site has something pending — a setup step to run, a warning to act on, work in flight — that one block is ringed in amber and scrolls itself into view, and is announced to screen readers as *Next step: …*. A site that is set up, running and clean has nothing pending, so nothing is ringed. And when an action finishes — a patch saved, trunk updated, a pull request opened — a brief notice says so out loud rather than leaving you to check.
:::

![A site ready for work: the sites list, the page's header with the server's and the build watch's buttons and Review & submit changes, the Trac ticket card with a ticket linked and the pull requests that cite it, and the site's details with its server and build watch](/screenshots/site-view.png)

The rest of this guide walks through each of these screens in detail, starting with [creating a site](./creating-a-site).

::: tip A second work item does not need a second site
Every ticket or issue you link gets its own branch inside the site and keeps its own work, so moving between two of them takes seconds instead of another clone and another install. See [Working on several work items](./ticket-branches).
:::

::: tip You never need a new site to get newer code
**Update to latest trunk**, in the **Site actions** menu (⋮) at the right end of any site's header, is available at any time on any site, however old: it fetches the latest trunk, reinstalls dependencies if they changed, and rebuilds. See [Staying up to date with trunk](./trunk-updates).
:::

## How it works under the hood

- Git operations run on a Git binary bundled inside the app (never one installed on your machine): cloning, switching work items, updating trunk, applying patches and checking out pull requests. Reading a patch and generating one are done by the app itself.
- Node scripts and npm commands run on the Node.js runtime bundled with the Electron app. A small shim directory is injected into the `PATH` so subprocesses find `node`, `npm`, and `npx` without a system install.
- The WordPress server runs on `@wp-playground/cli` from [WordPress Playground](https://wordpress.github.io/wordpress-playground/), backed by SQLite.
- Patches are generated with the `diff` npm package.
