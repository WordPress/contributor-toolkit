# Contributing

Much of the work on this project happens with the support of AI coding agents. The quality bar is not held by trusting the agent — it is held by a small set of guardrails, some automated on every pull request, some run by the author before the PR exists. This page is the map of them.

If you are an agent, start with **[AGENTS.md](AGENTS.md)** — it is the canonical, tool-neutral set of instructions. This file is the human-facing companion: what the guardrails are and what you are expected to do before opening a PR.

## Checks that run on every pull request

Three GitHub Actions workflows run on every PR, and also on push to `trunk` so the default branch carries a status a branch-protection rule can require. None needs a secret, and none is credential-gated — everything here is safe to run on a public repository.

### Lint — [`.github/workflows/lint.yml`](.github/workflows/lint.yml)

ESLint over the **whole repo**: `eslint . --max-warnings=0`. A single warning fails the check. The backlog that once made a repo-wide run impractical was cleared (#117), so the check now covers every file rather than only the ones a PR touched.

The same job then runs Stylelint over the window's stylesheet, `src/renderer/shell.css`. Its rules are only about design-system tokens and colours: a token has to exist, is not set in the stylesheet, is written bare with no fallback value beside it, and a colour is never written by hand (`stylelint.config.mjs` says why for each). `npm run lint` runs both locally.

It installs with `npm ci --ignore-scripts`, which skips lifecycle scripts — so linting **never executes the PR's code** (this repo's `postinstall` would otherwise pull the Electron binary, which the linter does not need). If ESLint flags something mechanical, `npm run lint:fix` handles it; check what it rewrote before committing, since it too is repo-wide.

### Tests — [`unit-tests.yml`](.github/workflows/unit-tests.yml) and [`e2e.yml`](.github/workflows/e2e.yml)

Everything runs on the **two platforms the app ships to, macOS and Windows**:

- **The fast suite** (`npm test`) — and on each platform it runs **twice**, once on the system Node pinned in `.nvmrc` and once on the Node that Electron bundles. That second pass is not redundant: child processes in this app run on Electron's own Node, and the two versions are set independently and have drifted before (#37/#46).
- **The end-to-end suites** (`npm run test:e2e`, and the packaged one) — on every pull request that is not a draft, as two jobs, because one takes seconds and the other packages the app first.

Every matrix uses `fail-fast: false`, so a Windows failure never hides the macOS result.

**[TESTING.md](TESTING.md) is the full picture** — what to run locally, the five layers the suite is made of, where a new test belongs, and how to read a failure. Read it before adding a test.

## The review standard, and who reads it

There is **one** source of truth for how a change is reviewed: **[`.github/instructions/code-review.instructions.md`](.github/instructions/code-review.instructions.md)**. It holds the five review dimensions (architecture, security, performance, cross-platform, tests), this project's specific invariants, and the procedure to run them. It is deliberately the only copy — everything else points at it rather than restating it, so nothing can drift.

Two things consume that one file:

### AI review on pull requests

**CodeRabbit** reviews a pull request when you comment `@coderabbitai review`; automatic review is off because the free open-source plan includes about one review per hour for the whole WordPress organisation. If it answers "Review rate limited", wait the time it names and ask once more. It is a GitHub App installed on the WordPress organisation, so it needs no secret in this repository. [`.coderabbit.yaml`](.coderabbit.yaml) points it at the same review standard the author runs, [`code-review.instructions.md`](.github/instructions/code-review.instructions.md), asks for that file's labelling on every finding, and keeps it to comments: it never approves or requests changes. Talk to it with `@coderabbitai` in a PR comment; `@coderabbitai help` lists the commands. Its "Learnings" live in CodeRabbit's dashboard, not in the repository, so anything worth keeping from there goes into the instructions file.

**Copilot code review** reads `.github/instructions/*.instructions.md` **natively**, selecting files by their `applyTo` glob (this one is `**`, so it applies to every PR). That is the entire reason the standard lives at this path and not somewhere better-named — Copilot follows no links, so a pointer would not have reached it. Copilot is **assigned manually** as a reviewer when a second reader is wanted; it is not automatic.

### The author's own pass — before you open the PR

The author runs the review against their branch **before** the PR exists — because a finding fixed now costs one message, and the same finding on the PR costs a full review cycle. This means running `npm run lint` and `npm test`, then reviewing the five dimensions against the diff.

How you invoke it depends on your agent:

- **Claude Code** ships this as the [`/self-review`](.claude/skills/self-review/) skill. It adds one thing worth knowing: it hands the judgement pass to a **fresh subagent**, given only the diff and the standard. If the session that wrote the code also grades it, it reviews its own reasoning and finds it sound — so the review runs in a context that did not write the change. It reports in the chat and touches nothing on GitHub; you decide what is a real finding.
- **Open-standard agents** (Command Code and others that scan `.agents/skills/`) find the same review as [`/self-review`](.agents/skills/self-review/), a wrapper mirroring the Claude Code one.
- **Any other agent** — no wrapper sits on the path it reads, so there is no `/self-review` command to find. Point it at [`code-review.instructions.md`](.github/instructions/code-review.instructions.md) directly, or just follow the standard yourself. That file is where all the content lives; the skill is only a wrapper over it. If your agent reads a skills directory nobody has wrapped yet, adding a pointer there is a few lines — see [AGENTS.md](AGENTS.md).

## What is *not* a PR gate

Worth knowing so you don't wait on them:

- **Buildkite builds** produce Windows, Linux, and macOS artifacts for every branch with an open PR, so a change is testable on a real machine without a local build. The Windows installer is signed on trunk and `release/*` only; on other branches, unblock **Sign the Windows build?** in the Buildkite build when you need a signed one, and download it from the **Windows Build (signed)** job. Force-pushing a branch invalidates earlier artifacts — check the build matches the current head commit before testing.
- **Download stats** ([`download-stats.yml`](.github/workflows/download-stats.yml)) is a weekly cron that records release-asset counts to a `metrics` branch. It is not related to PR quality.
- **Translatable strings** ([`i18n-pot.yml`](.github/workflows/i18n-pot.yml)) runs after a push to trunk and publishes the `.pot` to the `translations` branch for translate.wordpress.org. It never runs on a PR.

## Tracking issues

An issue that groups other issues gets the `tracking-issue` label, and the issues it groups are added to it as [sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues), so GitHub shows their progress on it. It stays open until its sub-issues close, and work happens in the sub-issues, not on the tracking issue. [All open tracking issues](https://github.com/WordPress/contributor-toolkit/issues?q=is%3Aissue%20state%3Aopen%20label%3Atracking-issue).

## Branch names

Branches follow [Gutenberg's convention](https://github.com/WordPress/gutenberg/blob/trunk/docs/contributors/code/git-workflow.md#branch-naming), `[type]/[change]`: `add/`, `try/`, `update/`, `remove/` or `fix/`, then a short description, with the issue number first when there is one. For example, `fix/736-pr-number-in-issue-field`. Release branches are `release/X.Y` for a version's line and `release/X.Y.Z` for each release cut from it. [AGENTS.md](AGENTS.md#branch-names-follow-gutenbergs-convention) has the full rule.

## Before you open a pull request

In an agent-assisted change your agent runs steps 1–3 — it invokes the review, applies or defers the findings, and drafts the PR summary. Your job is to see that they happen and that the summary is honest; you own the result even though the agent produced it.

1. **Run the review standard** against your branch — [`code-review.instructions.md`](.github/instructions/code-review.instructions.md). In Claude Code that is the `/self-review` skill; on any other agent, follow the file directly.
2. **Fix or consciously defer** every finding — a deferral is a decision, not an omission.
3. **Summarise the outcome in the PR description**: what the checks reported, what you fixed, and what you left as a follow-up and why.
4. **Write a "How to test this" section** — a starting state, numbered steps naming what to click, the expected result of each, and what must *not* have happened. Required on every PR, including ones with green tests: this app fails in places the suite cannot reach, and a reviewer should never have to guess how to drive the change. The shape is spelled out in [AGENTS.md](AGENTS.md#every-pull-request-says-how-to-test-it-by-hand).
5. Open the PR and, when it is ready for review, comment `@coderabbitai review`; CodeRabbit reviews it against the same standard; optionally **assign Copilot** as a further reader.

GitHub fills every new pull request with [the template](.github/pull_request_template.md); steps 3 and 4 have their place in it already. It is built so a reviewer gets the change in five minutes — Why, What changes, How to test this, Risks, Related stay visible and everything deeper goes in a collapsed `<details>` block. Move detail out of the way rather than dropping it. The same template covers a fix, a feature and a process change; it flags the few places where the three want different things.

Nothing enforces steps 1–4. Skipping them means a human reviewer is the first person to read the diff — which is exactly the cost this process exists to avoid.

## Translatable strings

The app is being made translatable with [`@wordpress/i18n`](https://developer.wordpress.org/block-editor/reference-guides/packages/packages-i18n/), one area at a time. The first-run screen and the create-site dialog are done; the rest is still plain English. When you wrap a string, or write a new one in an area that is already wrapped:

- **Call `__()` when the string is shown, never when a module loads.** The locale arrives from main just before the first render, so a constant such as `const MESSAGE = __('…')` is evaluated too early and stays English. Make it a function, or a getter as in `src/project-type.cjs`.
- **Pass a string literal.** `__(message)` or a template literal with `${}` cannot be extracted; `npm run i18n:pot` refuses it and names the line.
- **Interpolate with `sprintf`, pluralise with `_n`.** A sentence built with `+` or `${}` fixes English word order into every language.
- **Leave product names alone**: WordPress Core, Gutenberg, Trac, GitHub.

To see what is wrapped, run the app in the pseudo-locale from the repository root: `npx electron . --lang=en-XA` (either platform). Every wrapped string shows accented and in brackets; plain English is a string nobody wrapped yet. `tests/e2e/journeys/i18n.spec.js` makes the same check on each finished screen, so when you finish wrapping a screen, add it there.

### How strings reach translators, and translations reach the app

Translations happen on translate.wordpress.org, in the project `meta/contributor-toolkit`: <https://translate.wordpress.org/projects/meta/contributor-toolkit/>. The Meta team creates a project like this on request, from the WordPress.org Meta Trac or the #meta channel on Make WordPress Slack; translating the app as a whole is tracked in [#540](https://github.com/WordPress/contributor-toolkit/issues/540).

- **Out:** every push to trunk that touches `src/` runs [`i18n-pot.yml`](.github/workflows/i18n-pot.yml), which regenerates the `.pot` and commits it to the `translations` branch. translate.wordpress.org imports its strings from <https://raw.githubusercontent.com/WordPress/contributor-toolkit/translations/contributor-toolkit.pot>. Nothing to do by hand; run `npm run i18n:pot` from the repository root to see the same file locally, at `contributor-toolkit.pot` in the repository root.
- **Back:** in the version-bump pull request for the first release on a line branch cut from trunk ([step 1 of RELEASING.md](RELEASING.md#1-open-the-version-bump-pull-request)), run `npm run i18n:download` from the repository root. It writes a catalog to `src/languages/` for every locale at least 80% translated, removes the catalog of any locale that fell below that, and prints a table; commit `src/languages/` and paste the table into the pull request. Do not run it in full for any later release on that line, where it can remove locales the line already ships; `RELEASING.md` says what to do instead. To include strings awaiting approval, run `npm run i18n:download -- --status=current,waiting` from the repository root; approved and waiting strings count toward the same 80% cutoff and appear in the exported catalogs. Use `--status=waiting` for waiting strings only, or include `fuzzy` in the comma-separated status list. Add `--locales=de,fr` to limit downloads and removals to those locale slugs, leaving other catalogs untouched. Explicitly specifying `--status` or `--locales` (`--locale` is accepted as an alias) bypasses the 80% cutoff; locale eligibility rules still apply. Unknown flags are rejected before any catalogs change. To choose another project, pass its full path, for example `--project=meta/contributor-toolkit` (the default).

The app picks the catalog for the language chosen in its settings, or else for the operating system's language. Right-to-left locales such as Arabic, Hebrew and Persian pass the cut-off and still do not ship, and the table names them: the page already follows a catalog's text direction, but the app's styles are not right-to-left yet, so those locales wait until they are. Every other locale over the cut-off ships, even one no operating system language selects, such as `pirate`; the table names those too.

## The documentation site

The user guide under `docs/` is a VitePress site, built by [`docs.yml`](.github/workflows/docs.yml) whenever it changes, on the pull request and again on the push to trunk, and deployed to GitHub Pages only when someone runs that workflow by hand. The live site therefore tracks the latest **release**, not trunk: your docs land with your change, and reach users when the version that contains the feature ships. Advancing it is one command, run from trunk as part of [cutting a release](RELEASING.md):

```bash
gh workflow run docs.yml --ref trunk -f ref=v1.2.0
```

The `ref` input is what gets published, so it is the release tag, not a branch. The dispatch itself has to be on trunk: a run started on any other ref builds but will not deploy.

It is a **separate npm package** with its own lockfile, so a root `npm ci` does not install it and the commands below fail with `vitepress: not found` until you run this once:

```bash
npm ci --prefix docs
```

- `npm run docs:dev` — live-reloading editing server. Pages are served at their `.html` paths (`/guide/getting-started.html`); the bare directory URL the banner prints does not resolve in dev, only in the built site.
- `npm run docs:build` — what CI runs. It fails on dead links, so run it before pushing.
- `npm run docs:preview` — serves the built site exactly as GitHub Pages will, clean URLs and all. This is the one to check a change against before opening a PR.

Its screenshots are captured by `npm run shots` (see `scripts/screenshots/`), not by CI: the harness launches the app against a seeded, throwaway site registry and photographs each screen at a fixed size. **A PR that changes what a documented screen looks like re-runs `npm run shots` and commits the new images** — nothing automated catches a stale screenshot. All but one are taken that way. The one the fixture cannot reach, a site in the middle of being set up (`setup-wizard`), is in the live tier: `npm run shots -- --tier=live` pauses while you set the real screen up, and that image shows real paths, so look at it before committing it.
