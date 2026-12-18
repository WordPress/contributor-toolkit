---
name: release
description: Cut a release of the WordPress Contributor Toolkit, stable or beta, from the version bump to the published GitHub release and docs deploy. Use when the user asks to release, cut, ship or publish a version, bump the version for a release, or names a version such as 2.0.0 or 2.1.0-beta.1 to release.
---

# Release

Drive a release through `RELEASING.md`, pausing wherever a step is public or needs a person.

## Procedure

**Read [`RELEASING.md`](../../../RELEASING.md) and follow it.** Use trunk's copy throughout, as it says, even after switching to a release branch. It is the specification for this task, not background reading: every step and every command lives there, including the artifact checks, how to pick the base for the release notes, and the checks after publishing. Do not restate it here; run it. Changes to how releases work go there, not into this wrapper.

The skill takes the version as its argument (`2.0.0`, `2.1.0-beta.1`). If none is given, ask. A version of the form `X.Y.Z` is stable and `X.Y.Z-beta.N` is a beta. Stop and ask about any other form, such as `2.1.0-rc.1`, rather than treating it as stable.

What this skill adds on top:

**Check the starting state first.** Run the two checks that open section 1, item 1 of `RELEASING.md`, not the branch commands after them, and stop and report if any fails. If a milestone named for the full version exists, report any issues and pull requests still open in it, without stopping. For a beta, do the same for the milestone of the stable version it leads to (`2.2.0` for `2.2.0-beta.1`), and point out any that says it has to be done before the beta or before the line branch is cut. Milestones are named with or without a leading `v`, so look for both.

**Wait for the person's yes before each of these:**

1. Cutting the line branch `release/X.Y` from trunk, when it does not exist yet, and creating the release branch from it, after confirming both names. A patch is never cut from trunk: when its line branch does not exist, because the version was released without one or the branch was deleted, confirm which tag the line branch is cut from.
2. Pushing the branch and opening the bump pull request.
3. Pushing to the branch again, when it has to be updated with the line branch before the merge. Never update it with trunk: that brings unreleased features into the release. Then repeat the artifact checks on the new head's build.
4. `gh release create`, after showing the final notes and the exact command.
5. Dispatching the docs workflow for a stable release (a beta or a patch to an older line skips it), and closing the milestone if the release has one.

Before the merge, list every check in section 2 of `RELEASING.md` that has not run, such as the Windows signature check, so that merging without one is the person's decision rather than an omission. Also confirm that `gh pr checks <number>` lists no failing or pending check, and report any that it does: GitHub may not require them on a line branch. Do not merge while one is failing or pending. The merge is the person's. Wait to be told it is merged, unless the person asks this skill to merge: then merge with the command in section 3 of `RELEASING.md`, guarded by the head commit the artifacts were checked on. However it was merged, run the checks that follow the merge in section 3 before anything else. If the check after the merge prints anything, stop and report it; do not tag until the artifacts have been checked again as that section says.

**The bump pull request is an ordinary pull request, based on the line branch, not trunk.** Fill in `.github/pull_request_template.md` and run the review AGENTS.md requires before opening it.

**The person downloads the artifacts; this skill checks them.** This skill cannot see Buildkite: the build reports nothing to the pull request. Ask the person to confirm that the build's commit matches the pull request's current head, and to download the five files from it into a directory they name. Then run the checks in section 2 of `RELEASING.md`, *Check the signed artifacts*, and report each result. Do not report the build as matching the head until the person has said it does.

**Draft the release notes once the pull request is merged.** Write them plainly, save them to a temporary directory outside the repository, and show them in the chat for editing before `gh release create` (item 4 above).

**Run the checks in section 7 of `RELEASING.md`, *Check the result*, before reporting done**, and report each one.

## Notes

- This is the same skill as [`.claude/skills/release/`](../../../.claude/skills/release/), placed here because agents built on the Agent Skills open standard discover skills under `.agents/skills/`. Both are thin wrappers over `RELEASING.md`.
- If a step in `RELEASING.md` turns out wrong or incomplete during a release, say so at the end. That file is meant to accumulate what each release teaches.
