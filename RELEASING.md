# Releasing

How to cut a release of the WordPress Contributor Toolkit. Run every command from the repository root unless a step says otherwise. Follow trunk's copy of this file throughout (`git fetch origin trunk`, then `git show origin/trunk:RELEASING.md`): the copy on a release branch dates from when its line was cut.

Versions are `X.Y.Z` for a stable release and `X.Y.Z-beta.N` for a beta. Tags add a `v`: `v1.2.0`, `v1.2.0-beta.2`. Any other suffix, such as `-rc.1`, is not covered here: stop and decide how to release it before using these steps. In the commands below, `X.Y.Z` stands for the full version, `-beta.N` included, and `X.Y` for its major and minor numbers alone.

## The line branch

Each major or minor version has a branch of its own, `release/X.Y`. `release/2.2` carries 2.2.0-beta.1 through 2.2.0, and every 2.2.x patch after it. Releases are cut from it, not from trunk, so trunk stays open for the next version while a beta is tested. Only version bumps and the fixes in [Fixes for a version that has a line branch](#fixes-for-a-version-that-has-a-line-branch) are merged into it. Trunk's own version and catalogs are not bumped, so identify a trunk build by its commit, not its version.

Cut it once, from trunk, before that version's first release, which is usually its first beta. The `ls-remote` line prints nothing when the branch does not exist yet; if it prints anything, stop. The push only creates the branch: the empty value after `--force-with-lease=…:` refuses it when the branch already exists, so it cannot move an existing line branch onto trunk:

```bash
git fetch origin trunk
git ls-remote --heads origin refs/heads/release/X.Y
git push --force-with-lease=refs/heads/release/X.Y: origin origin/trunk:refs/heads/release/X.Y
```

A patch to a version whose line branch does not exist, because it was released without one (such as 2.1.1) or the branch was deleted, cuts the branch from that version's last tag, never from trunk. Run `git fetch origin --tags`, then `git push --force-with-lease=refs/heads/release/X.Y: origin 'vX.Y.Z^{commit}:refs/heads/release/X.Y'`, with the tag of the release being patched.

Delete the line branch once the version is no longer patched. Its tags keep everything it released.

## 1. Open the version-bump pull request

`electron-builder` names the artifacts after the version in `package.json`, so the version moves before anything is built.

1. Check that nothing tracked has changed (untracked files are fine) and that the tag does not exist yet. Both lines print nothing:

   ```bash
   git status --porcelain --untracked-files=no
   git ls-remote --tags origin refs/tags/vX.Y.Z
   ```

   Then cut the line branch, `release/X.Y`, if it does not exist yet ([The line branch](#the-line-branch)).

   For any release except the first on a line cut from trunk, look for fixes that landed on trunk and never reached the line. Nothing else reports one, and the release ships without it:

   ```bash
   git fetch origin trunk release/X.Y
   git log --oneline --no-merges --cherry-pick --right-only origin/release/X.Y...origin/trunk
   ```

   The list also holds the next version's work, and can hold a fix that was already cherry-picked, when its conflicts were resolved or the code around it differs, so read it by hand. The release manager decides which fixes the release needs. Bring those to the line branch first, as [Fixes for a version that has a line branch](#fixes-for-a-version-that-has-a-line-branch) says.

   Then branch `release/X.Y.Z` from the line branch:

   ```bash
   git fetch origin release/X.Y
   git switch --no-track -c release/X.Y.Z origin/release/X.Y
   ```
2. Change the version in three places: `"version"` in `package.json`, and the two root `"version"` fields at the top of `package-lock.json` (the top-level one and `packages[""]`). No dependency version changes.
3. Check the two files agree:

   ```bash
   node -e "console.log(require('./package.json').version)"
   python3 -c "import json;d=json.load(open('package-lock.json'));print(d['version'], d['packages']['']['version'])"
   ```

4. For the first release on a line branch cut from trunk, run `npm run i18n:download` and commit `src/languages/`. For any other release, read the next paragraph first. The script writes a catalog for every locale at least 80% translated on translate.wordpress.org, removes every other catalog in `src/languages/` (an untracked one included), and prints a coverage table. Right-to-left locales are held back even at 80%, and the output lists them after the table under `Not shipped:`. When no locale reaches 80% and there is no catalog to remove, it prints `No locales downloaded.` instead of a table. If it exits with an error, nothing in `src/languages/` changed; run it again. Skipping the run for a line's first release ships the previous release's translations, or none, and nothing fails. See [Translatable strings](CONTRIBUTING.md#translatable-strings) in `CONTRIBUTING.md`.

   Do not run it in full for any other release: a later beta, the stable release, a patch, or the first release on a line cut from a tag. translate.wordpress.org measures every locale against trunk's strings, not the line's, so a later run there can lose a translation for a string trunk has changed since the cut, and can drop a whole locale the line already ships because new trunk strings lowered its percentage. Keep the catalogs the line has. To ship a translation that was fixed, improved or completed since, limit the run to those locales with `npm run i18n:download -- --locales=<slug>,<slug>`, which also bypasses the 80% cutoff, and say in the pull request that strings trunk changed since the cut may show in English for them. Before a stable release that had betas, check translate.wordpress.org for such locales, since translators work during the beta.

   The script holds right-to-left locales back by slug, so a right-to-left locale missing from its list ships anyway: Southern Balochi (`bcc`) did in 2.1.0-beta.1 ([#787](https://github.com/WordPress/contributor-toolkit/issues/787)). Check the direction each catalog declares. Every line ends in `ltr`:

   ```bash
   node -e 'const fs=require("fs");for(const f of fs.readdirSync("src/languages").filter(f=>f.endsWith(".json"))){const t=JSON.parse(fs.readFileSync("src/languages/"+f)).locale_data.messages["text direction\u0004ltr"];console.log(f.slice(0,-5),(t&&t[0])||"ltr")}'
   ```

   If any line ends in `rtl`, stop. Add that locale to `RTL_LANGUAGES` in `scripts/download-translations.cjs` in its own pull request to trunk, bring it to the line branch as [Fixes for a version that has a line branch](#fixes-for-a-version-that-has-a-line-branch) says, update the release branch with the line branch, and run `npm run i18n:download -- --locales=<slug>` for that locale alone, which removes its catalog. A full run could remove other locales the line already ships.

   Shipping the locale anyway is the release manager's decision, and 2.1.0 shipped `bcc` that way. Say so under **Risks and limitations** in the bump pull request, and list the locale under **Known issues** in the release notes.
5. Run `npm run lint` and `npm test`.
6. Push the branch with `git push -u origin release/X.Y.Z` and open the pull request into the line branch (`gh pr create --base release/X.Y`), titled `Bump version to X.Y.Z`, and paste the coverage table into its description, or the script's message if it printed no table. If the download was skipped, say that the catalogs are unchanged from the line's previous release. [#533](https://github.com/WordPress/contributor-toolkit/pull/533) is a good model. Outside `src/languages/`, the diff must be the three version lines, plus any change to `build.electronLanguages` in `package.json`, and nothing else:

   ```bash
   git diff origin/release/X.Y -- . ':!src/languages'
   ```

   `npm run i18n:download` rewrites `build.electronLanguages` whenever the Chromium locales the catalogs need change, and prints the resulting list as `Chromium locales kept`. Name the locales it added or removed in the pull request description.

   Check that every translation keeps the placeholders and tags of its source string. 2.1.0 shipped two that did not: `es-cr` dropped the GitHub sign-in address and `cs` dropped a `%2$s`. This prints one line per such string, and nothing when there are none:

   ```bash
   node -e 'const fs=require("fs");const re=/%(\d+\$)?[sd]|\{[a-zA-Z_]+\}|<\/?[a-zA-Z][^>]*>/g;for(const f of fs.readdirSync("src/languages").filter(f=>f.endsWith(".json"))){const m=JSON.parse(fs.readFileSync("src/languages/"+f)).locale_data.messages;for(const[k,v]of Object.entries(m)){if(!k)continue;const s=k.split("\u0004").pop(),a=(s.match(re)||[]).sort().join(" ");for(const t of v)if(t&&(t.match(re)||[]).sort().join(" ")!==a)console.log(f,JSON.stringify(s).slice(0,80))}}'
   ```

   Do not edit a catalog in `src/languages/`: the next download overwrites it. Either get the string fixed on [translate.wordpress.org](https://translate.wordpress.org/projects/meta/contributor-toolkit/), which usually needs that locale's translation editor to approve it, then run `npm run i18n:download -- --locales=<slug>` for that locale alone before the artifacts are built and update the coverage table in the pull request, or ship it and list it under **Known issues** in the release notes.

## 2. Check the signed artifacts

Buildkite builds signed Windows, macOS and Linux artifacts for the pull request's branch. Before merging, open the build for the pull request's **current head commit** (`gh pr view <number> --json headRefOid --jq .headRefOid`), download the five files into one directory, and check them. Buildkite reports nothing back to the pull request (`.buildkite/pipeline.yml` asks for a commit status per platform, but none reached the 2.0.0 bump pull request), so the commit can only be read on the build's page in Buildkite: compare it with `headRefOid` there, by eye.

- The files are named `wordpress-contributor-toolkit-X.Y.Z-win-x64.exe`, `wordpress-contributor-toolkit-X.Y.Z-mac-arm64.dmg`, `wordpress-contributor-toolkit-X.Y.Z-linux-x86_64.AppImage`, `wordpress-contributor-toolkit-X.Y.Z-linux-amd64.deb` and `wordpress-contributor-toolkit-X.Y.Z-linux-x86_64.rpm`. The Windows file may download as `dist_wordpress-contributor-toolkit-X.Y.Z-win-x64.exe`, because the Windows build uploads it from `dist\`. Rename it to remove the `dist_` prefix, so its name matches the others. Before the other checks, list the five by their exact names, since in 2.1.0 the AppImage was missing from the first download. A glob such as `X.Y.Z-*` would also match that version's beta files. `ls` fails with `No such file or directory` for any that is missing:

  ```bash
  cd "<dir>" && ls wordpress-contributor-toolkit-X.Y.Z-win-x64.exe wordpress-contributor-toolkit-X.Y.Z-mac-arm64.dmg wordpress-contributor-toolkit-X.Y.Z-linux-x86_64.AppImage wordpress-contributor-toolkit-X.Y.Z-linux-amd64.deb wordpress-contributor-toolkit-X.Y.Z-linux-x86_64.rpm
  ```
- The macOS app is signed with Automattic's Developer ID, notarized, and has its ticket stapled.
- The Windows installer carries an Authenticode signature from Automattic Inc.
- The app's `app.asar` root holds exactly `node_modules`, `package.json` and `src`, with npm 11 under `node_modules/npm` and no `.codesigning` directory.
- On macOS, `CFBundleShortVersionString` in the app's `Info.plist` reads `X.Y.Z`.

All but the name and Windows checks run on the macOS artifact, on a Mac, from the repository root (so `@electron/asar` resolves from `node_modules`). Replace `<dir>` with the directory holding the downloads:

```bash
mnt="$(mktemp -d)"
diskutil image attach --nobrowse --readOnly --mountPoint "$mnt" "<dir>/wordpress-contributor-toolkit-X.Y.Z-mac-arm64.dmg"
app="$mnt/WordPress Contributor Toolkit.app"
codesign --verify --deep --strict "$app" && echo signed
spctl -a -vv -t exec "$app"
xcrun stapler validate "$app"
npx asar list "$app/Contents/Resources/app.asar" | grep -E '^/[^/]+$'
node -p "JSON.parse(require('@electron/asar').extractFile(process.argv[1], 'node_modules/npm/package.json')).version" "$app/Contents/Resources/app.asar"
plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist"
diskutil eject "$mnt" && rmdir "$mnt"
```

`hdiutil` is deprecated on macOS 27. On a macOS without `diskutil image`, use `hdiutil attach -nobrowse -readonly -mountpoint` and `hdiutil detach` instead.

`codesign` prints `signed`. `spctl` prints `accepted`, `source=Notarized Developer ID` and an `origin` naming `Automattic, Inc.`. `stapler` prints `The validate action worked!`. The `asar list` command prints `/node_modules`, `/package.json` and `/src`, and nothing else. The `node` command prints a version starting with `11.`. `plutil` prints `X.Y.Z`.

Read the npm version with `extractFile` as above, in memory. `npx asar extract-file` writes the file into the current directory, which from the repository root replaces its own `package.json`.

Verify the Windows signature on Windows, in PowerShell: `Get-AuthenticodeSignature "<dir>\wordpress-contributor-toolkit-X.Y.Z-win-x64.exe"` prints `Status` `Valid` and a signer naming Automattic Inc. This, or `osslsigncode` below, is the check that counts, because it confirms the signature matches the file. On a Mac, `openssl` can show who signed the installer before that check, but it does not verify the signature:

```bash
node -e 'const fs=require("fs");const b=fs.readFileSync(process.argv[1]);const o=b.readUInt32LE(0x3c)+24;const d=o+(b.readUInt16LE(o)===0x20b?112:96)+32;const at=b.readUInt32LE(d),n=b.readUInt32LE(d+4);if(!n)throw new Error("not signed");process.stdout.write(b.subarray(at+8,at+n))' "<dir>/wordpress-contributor-toolkit-X.Y.Z-win-x64.exe" | openssl pkcs7 -inform DER -print_certs -noout | grep subject
```

It prints a `subject` line naming `O=Automattic Inc.`, and fails with `not signed` when the installer has no signature. A tampered installer that kept the certificate prints the same, so this does not replace either signature check.

Without a Windows machine, `osslsigncode` verifies the signature on a Mac. It checks that the signature matches the file, that the signing and timestamp certificates chain to Microsoft Identity Verification Root Certificate Authority 2020 and to no other root, and that none of them is revoked. The commands fetch that root from Microsoft's PKI site and trust only it:

```bash
brew install osslsigncode
ca="$(mktemp -d)"
curl -fsSL -o "$ca/root.crt" "https://www.microsoft.com/pkiops/certs/Microsoft%20Identity%20Verification%20Root%20Certificate%20Authority%202020.crt"
openssl x509 -inform DER -in "$ca/root.crt" -out "$ca/root.pem"
openssl x509 -in "$ca/root.pem" -noout -fingerprint -sha256
osslsigncode verify -in "<dir>/wordpress-contributor-toolkit-X.Y.Z-win-x64.exe" -CAfile "$ca/root.pem" -TSA-CAfile "$ca/root.pem"
rm -r "$ca"
```

The fingerprint reads `53:67:F2:0C:7A:DE:0E:2B:CA:79:09:15:05:6D:08:6B:72:0C:33:C1:FA:2A:26:61:AC:F7:87:E3:29:2E:12:70`; stop if it does not. `osslsigncode` prints the same value for `Current message digest` and `Calculated message digest`, a signer `Subject` naming `O=Automattic Inc.`, `ok` for `Signature verification`, `Signature CRL verification`, `Timestamp Server Signature verification` and `Timestamp Server Signature CRL verification`, and ends with `Succeeded`. It does not apply Windows' own trust store or code-signing policy, so say in the pull request whether `Get-AuthenticodeSignature` or `osslsigncode` ran.

## 3. Merge

List every check in section 2 that has not run, such as the Windows signature check when neither a Windows machine nor `osslsigncode` was at hand. Merge with a check outstanding only as a decision, and name the check in the pull request.

Check that the head you checked already contains the line branch, which moves when a fix is merged into it. The second command prints `up to date`; if it prints nothing, update the branch as shown below, wait for the new head's build, and download and check the artifacts again from it:

```bash
git fetch origin release/X.Y "pull/<number>/head"
git merge-base --is-ancestor origin/release/X.Y <head commit you checked> && echo up to date
```

To update the branch, merge the line branch into it, never trunk:

```bash
git switch release/X.Y.Z
git merge origin/release/X.Y
git push origin release/X.Y.Z
```

The files from the build you checked last are what the release ships.

Check that the pull request's checks passed. GitHub may not require them on a line branch, so it can accept a merge with a failing one. This lists no failing or pending check:

```bash
gh pr checks <number>
```

Then squash-merge, with the head you checked as a guard, so the merge is refused if anything was pushed after the check:

```bash
gh pr merge <number> --squash --match-head-commit <head commit you checked>
```

The merged commit has the same content as that build, and it is the one you tag. Find it with:

```bash
gh pr view <number> --json mergeCommit --jq .mergeCommit.oid
```

Check that it matches the build: after `git fetch origin release/X.Y`, `git diff --stat <head commit you checked> <merged commit>` prints nothing. If it prints anything, the line branch moved before the merge, and the artifacts are not the merged code. Do not tag yet: the release needs artifacts built from the merged commit. Open the Buildkite build of `release/X.Y` for the merged commit, starting one with **New Build** on that branch and commit if none started on its own, download its five files and repeat section 2 on them, comparing the build's commit with the merged commit instead of `headRefOid`. Tag only once they pass.

## 4. Publish the GitHub release

Write the notes first. They open with what changed for a contributor, grouped by theme, with the pull request number on each line, and end with a **Downloads** section naming the file for each platform. Anything shipped with a known problem, such as a locale from section 1, goes in a **Known issues** section after the changes and before **Development** and **Downloads**. The [v1.2.0 notes](https://github.com/WordPress/contributor-toolkit/releases/tag/v1.2.0) are a good model for a stable release, and the previous beta's notes for a beta.

The guide's screenshots use `/screenshots/…` paths, which resolve only on the docs site, and a beta does not deploy the docs. To show a screenshot in a beta's notes, embed it from `docs/public/screenshots/` with a raw URL pinned to a commit on the line branch that has it, such as the bump commit:

```markdown
![Alt text describing the screenshot](https://raw.githubusercontent.com/WordPress/contributor-toolkit/<commit SHA>/docs/public/screenshots/<name>.png)
```

The notes cover everything since the previous stable release for a stable release, the betas' changes included, and since the previous tag of any kind for a beta. The base tag is the highest version below `vX.Y.Z`, and for a stable release the highest without a `-`. Releases live on different line branches, so it is chosen by version, not by history: `git describe` cannot see a tag on another line's branch. The first command lists the tags highest first, each beta just below its stable release:

```bash
git fetch origin --tags
git -c versionsort.suffix=- tag --list 'v*' --sort=-v:refname
git log --oneline --no-merges --cherry-pick --right-only <base tag>...<bump commit SHA>
git rev-list --count --no-merges --cherry-pick --right-only <base tag>...<bump commit SHA>
```

The `log` line lists the commits the notes cover, and the `rev-list` line gives the count the opening paragraph uses (it includes the bump commit). `--cherry-pick` drops a trunk fix that an earlier patch already shipped as a cherry-pick. A cherry-pick whose conflicts were resolved, or that landed beside different code, may no longer match its trunk commit and stays listed: leave it out of the notes by hand.

Then create the tag and the release together, on the bump commit. Every file is named by its path and `--repo` names the repository, so the command can run from anywhere:

```bash
gh release create vX.Y.Z \
  --repo WordPress/contributor-toolkit \
  --target <bump commit SHA on release/X.Y> \
  --title vX.Y.Z \
  --notes-file "<path>/notes.md" \
  "<dir>/wordpress-contributor-toolkit-X.Y.Z-win-x64.exe" \
  "<dir>/wordpress-contributor-toolkit-X.Y.Z-mac-arm64.dmg" \
  "<dir>/wordpress-contributor-toolkit-X.Y.Z-linux-x86_64.AppImage" \
  "<dir>/wordpress-contributor-toolkit-X.Y.Z-linux-amd64.deb" \
  "<dir>/wordpress-contributor-toolkit-X.Y.Z-linux-x86_64.rpm"
```

- **A beta** adds `--prerelease`, so `releases/latest` stays on the last stable release.
- **A stable release** adds `--latest`, so it takes `releases/latest`.
- **A patch to an older line**, such as 2.1.1 when 2.2.0 is already out, adds `--latest=false` instead, so `releases/latest` stays on the newer version. A release is one when `gh api repos/WordPress/contributor-toolkit/releases/latest --jq .tag_name` prints a higher version before you create it.

## 5. Deploy the docs

Skip this step for a beta and for a patch to an older line. The docs site tracks the latest release, not trunk, and neither takes `releases/latest`, so their docs would not match the build the Download button gives.

For any other stable release, publish the docs for the new tag:

```bash
gh workflow run docs.yml --ref trunk -f ref=vX.Y.Z
```

The dispatch has to be on trunk; the `ref` input is the tag, so the site is built from the line branch, and a docs change for this version has to be on it ([Fixes for a version that has a line branch](#fixes-for-a-version-that-has-a-line-branch)). A dispatch on any other branch finishes green without deploying, so check that the run's **deploy to Pages** job succeeded. A new run takes a few seconds to appear, so check that the run listed was created after the dispatch, not the previous release's:

```bash
gh run list --workflow docs.yml --event workflow_dispatch --branch trunk -L 1 --json databaseId,createdAt
gh run watch <run id> --exit-status
gh run view <run id> --json jobs --jq '.jobs[] | select(.name=="deploy to Pages") | .conclusion'
```

The last command prints `success`.

See [the documentation site](CONTRIBUTING.md#the-documentation-site) in `CONTRIBUTING.md`.

## 6. Close the milestone

If the release has a milestone named `vX.Y.Z`, close it and move anything still open in it to the next one. A beta often has none; close the beta's own milestone if it has one, and leave the stable release's milestone open until the stable release ships.

```bash
gh issue list --milestone vX.Y.Z --state open
gh pr list --search 'milestone:vX.Y.Z' --state open
gh api 'repos/WordPress/contributor-toolkit/milestones?state=open' --jq '.[] | "\(.number) \(.title)"'
gh api -X PATCH repos/WordPress/contributor-toolkit/milestones/<number> -f state=closed
```

The first two list the issues and pull requests still open, the third finds the milestone's number, and the fourth closes it.

## 7. Check the result

- `gh release view vX.Y.Z` lists the five files under the names from section 2, and shows the release as a pre-release only for a beta.
- `gh api repos/WordPress/contributor-toolkit/releases/latest --jq .tag_name` prints `vX.Y.Z` for a stable release, and the tag it printed before the release for a beta or a patch to an older line.
- `git ls-remote origin refs/tags/vX.Y.Z` points at the bump commit.
- For a stable release that is not a patch to an older line, the docs run from step 5 finished with its deploy job.
- The Download button on [the docs site](https://wordpress.github.io/contributor-toolkit/) reads the same tag as `releases/latest` above. Open the site in a new tab or a private window: the button keeps the release it read in the tab's session storage (`docs/.vitepress/theme/DownloadButton.vue`), so a tab opened before the release goes on showing the old one, reloads included.
- The milestone, if the release has one, is closed.

## Fixes for a version that has a line branch

A fix for a version that has a line branch lands on trunk first, as an ordinary pull request, so the next version cannot lose it. Then it goes to the line branch in a second pull request, as a cherry-pick of the squash commit from trunk:

```bash
git fetch origin trunk release/X.Y
git switch --no-track -c <type>/<issue>-<change>-X.Y origin/release/X.Y
git cherry-pick -x <squash commit on trunk>
git push -u origin <type>/<issue>-<change>-X.Y
gh pr create --base release/X.Y --title "<trunk pull request's title> (X.Y backport of #<number>)"
```

`<type>` is `fix/` for a fix and `update/` for docs or screenshots, as in [AGENTS.md](AGENTS.md#branch-names-follow-gutenbergs-convention). `-x` writes the trunk commit into the local commit message, but the squash merge replaces that message with the pull request's description, so name the trunk commit and the trunk pull request in the description. Each fix gets its own pull request, so it can be reviewed and reverted alone. Before merging it, check that `gh pr checks <number>` lists no failing or pending check, as in section 3. A fix for two line branches takes one pull request for each.

Only fixes, and docs and screenshots for that version, go to a line branch, never a feature. A bug that no longer exists on trunk is fixed on the line branch alone; say why in the pull request.

When the version's next release is cut, its bump pull request starts from the line branch, so it carries every fix merged into it by then.

### When a cherry-pick conflicts

Resolve it on the same branch, then continue:

```bash
git status
git add <resolved files>
git cherry-pick --continue
```

`git cherry-pick --abort` puts the branch back as it was. Say in the pull request's description what differs from the trunk change, and test it on the line branch's code, since it is no longer the change that was tested on trunk.

### When a fix depends on work that is only on trunk

Do not bring the other work along with it. Write a smaller fix for the line branch, in a pull request that names the trunk one and says how it differs, or leave the fix for the next version and list the problem under **Known issues** in the release notes.

### When a feature has to come out of a release

Revert it on the line branch only. Trunk keeps it, so the next version still has it:

```bash
git fetch origin release/X.Y
git switch --no-track -c remove/<issue>-<feature>-X.Y origin/release/X.Y
git revert <squash commit of the feature>
git push -u origin remove/<issue>-<feature>-X.Y
gh pr create --base release/X.Y --title "Remove <feature> from X.Y"
```

A feature that took several pull requests is reverted newest first, with every commit named in that order on the `git revert` line.

The commands in [section 4](#4-publish-the-github-release) that list what the release notes cover can get both versions wrong here. In this version's notes, leave out the feature and its revert, except in a beta that follows one with the feature: its notes say that the feature was removed. In the next version's notes, add the feature by hand: its commit is already in this version's history, so the list omits it. Open an issue in the next version's milestone when you revert, so that it is not forgotten.
