# Working on a Trac ticket

::: info WordPress Core sites
The Trac ticket card is on WordPress Core sites. A Gutenberg site works on a [GitHub issue](./gutenberg-issues) instead, in the same card; a `wpct://ticket` link opened while a Gutenberg site is in front says so and waits for a Core site to be opened.
:::

Every WordPress core change starts life on a [Trac](https://core.trac.wordpress.org/) ticket. The **Trac ticket** panel on the site view links your site to the ticket you are working on, and then shows you the work that already exists on it — pull requests on GitHub and patch files attached on Trac — so you can test it before adding your own.

![The Trac ticket card, showing a linked ticket's number and status above its summary, then its type, component, milestone, opening date and keywords as labelled rows, and when it was read from Trac with a refresh button](/screenshots/trac-ticket-panel.png)

## Link a ticket

1. Type the ticket number or paste its full URL (for example `62281` or `https://core.trac.wordpress.org/ticket/62281`) into the field.
2. Click **Link ticket**.

The ticket is stored with the site, so it survives restarts. You can change or remove it at any time.

If you do not have a ticket yet, pick one in the **Find a ticket** card, below.

## Find a ticket

When no ticket is linked, the **Find a ticket** card under the panel lists open tickets on Trac that nobody has taken yet, read from Trac without leaving the app. It has three tabs, one for each way in:

- **Good first bugs** — small bugs picked out for first-time contributors.
- **Needs a patch** — tickets waiting for someone to write the code.
- **Needs testing** — patches waiting for someone to try them. No code needed. This tab also lists tickets that have an owner, because anyone can test a patch: an owner here means someone wrote the patch, not that the testing is taken.

Click **Show details** under a ticket to read its milestone, keywords, dates and the start of its description, or its summary to open it on Trac. **See all on Trac** opens the tab's whole list in your browser.

Click **Work on this ticket** to start. It links the ticket exactly as typing its number into the field does: the ticket gets its own branch, and if you have edits that are not on any ticket yet, the panel asks what should happen to them, and the page moves up to the question so you can answer it. A ticket you already have work on in this site says **Continue this ticket** instead, and takes you back to that work.

Once a ticket is linked, the card folds to one line under the panel: **Looking for something else? Find another ticket**. Clicking it opens the finder again, and choosing a ticket there switches to it. The ticket you leave keeps its work, under **Other tickets on this site**. **Hide the ticket finder** folds it again.

## Open a ticket from your browser

The app answers links of the form `wpct://ticket/62281`. Opening one brings the app forward with that ticket ready, and asks whether to link it to the site you have open. Nothing happens to your site until you answer: linking parks whatever the site is working on and checks out the ticket's branch, so a link fills the number in and leaves the decision to you.

![The question a link raises above the Trac ticket panel: Link ticket #62281 to my-first-patch?, with Link ticket and Not now](/screenshots/deep-link-prompt.png)

If you have no site yet, the app says the ticket is waiting and points you at creating one. With several sites, the question is asked for the site you have open; to work the ticket in a different one, choose it in the sidebar first and open the link again.

The scheme is registered the first time you run an installed build, so a link works from anywhere your browser or terminal can open one. Nothing on the web uses it yet: this is the address for anything that wants to hand a ticket to the app, including tools you or your team write.

Linking a ticket gives it its own branch inside the site, so the work you do for it is kept apart from every other ticket on that site. A site can hold as many tickets as you like — see [Working on several tickets](./ticket-branches).

If you have edited anything before linking, the app asks what should happen to those edits rather than deciding for you. The four choices are described under [Edits you made before picking a ticket](./ticket-branches#edits-you-made-before-picking-a-ticket).

Once a ticket is linked, the panel shows its number with these actions:

- **Open in Trac** — opens the ticket in your browser.
- **Read details from Trac** — fills in what the ticket actually says, described below. It is only there until the details are loaded. After that, a refresh button beside them reads them again.
- **Unlink** — removes the link and puts the site back on trunk. Nothing on Trac is affected, and nothing you did for the ticket is lost: the work stays attached to the ticket in this site, and the ticket moves to the **Your tickets on this site** card, ready to continue.

## What the ticket says

A ticket number on its own tells you nothing about the ticket. One closed `wontfix` three years ago reads exactly like one filed last week — and you find out on Trac, after the afternoon is spent.

Click **Read details from Trac** and the panel fills in the ticket's own facts:

- Its **summary**, as the title, with the ticket number above it.
- A **status pill** beside the number, with the resolution folded in — `closed (wontfix)` rather than a bare `closed`, because "closed (fixed)" and "closed (wontfix)" are opposite instructions to a contributor.
- Its **type**, **component**, **milestone**, the date it was **opened**, and its **keywords**, each on its own labelled row. The component and keywords are links. These use Trac's own query URLs, lifted from the page rather than rebuilt, and open in your browser like any other link.

The app keeps what it read. Quit and reopen it, and the details are still there, with the time they were read: *Read from Trac 9/2/2026, 2:05:00 PM*. Click the refresh button beside that line to read the ticket again. A read that does not finish, for example because the Trac window was closed, keeps the last details on screen.

This reads the same embedded Trac window the attachment list uses, so it costs the same single human check — see [Trac attachments](#trac-attachments) below. Clearing that check once serves both.

## Unsubmitted work

When the linked ticket has changes you have not submitted anywhere, the panel says so in a notice, *1 unsubmitted change for ticket #29798*, with **Review and submit** and **Discard changes** buttons.

The count is the ticket's whole work, including everything parked when you last switched away from it, and it is measured the same way [the patch](./submitting-changes) is — the note and the diff read the same walk of your files.

## Linked pull requests

The panel searches GitHub for pull requests on `WordPress/wordpress-develop` that cite the ticket number, and lists them newest first. Each row shows the PR number (click it to open the PR in your browser), its title, its state, and a date labelled with what it is: **last commit** when the newest commit's date could be resolved, **updated** only as a fallback when it could not. Click **Refresh** to search again.

The pull requests and the Trac attachments below are shown the same way, newest first. With nothing applied, each list shows its newest at the top, which is the one marked **Latest** when the ticket's latest patch is in that list. Once a pull request or a patch is applied, it is the only one shown, in a green box in its own list, and the newest are no longer pinned. Everything else is folded away under headings that count it: **Other open PRs** and **Closed PRs** (or **Open PRs** and **Other closed PRs** when the one shown is closed; merged counts as closed), and **Other attachments**, or **Attachments** when none is shown above. Click a heading to open its group or fold it again.

![The ticket card's two lists: the open pull request marked Latest, the Closed PR (1) group opened to show a closed one, and a patch attached on Trac, each with an Apply… button](/screenshots/linked-pull-requests.png)

The state is a coloured pill, in GitHub's own three colours: green **OPEN**, purple **MERGED**, red **CLOSED**. Red here is a label and not a warning — a closed pull request is an outcome, not a failure. Merged is rare on `wordpress-develop`, where a pull request is opened for review and the change usually lands as a commit instead.

Each pull request has a **Apply…** button, which fetches its commits from the site's origin and shows you a file preview before checking out its own `pr/NNNN` branch — see [Applying patches and PRs](applying-patches).

The search uses GitHub's unauthenticated API, which allows 60 requests per hour from your machine. If the limit is spent or you are offline, the panel says so and falls back to the last list it saw, noting when that was. A pull request that changed state since then keeps its old pill until the next successful lookup.

## Trac attachments

On many tickets — good first bugs especially — the existing work is a `.diff` file attached on Trac rather than a pull request. Click **Show Trac attachments** to list them.

Trac answers non-browser clients with a proof-of-work interstitial, so the app cannot simply download the list. Instead it opens the ticket in a real browser window, where the check runs — usually automatically within a few seconds, staying hidden. If Trac escalates to an "I am human" checkbox, the window appears so you can click it once. The window then closes on its own; the attachment list is read from the page and shown in the panel.

Each attachment row shows the filename (click it to open the file in your browser), the author, the date, and the size. Rows for patch files have a **Apply…** button that previews the file and applies it as a removable layer on the current ticket branch.

Two things can go wrong:

- If the human-check does not complete within 90 seconds, the panel says so — try again, and click "I am human" if it appears.
- If you close the Trac window before the list loads, click **Show Trac attachments** again.

## Which patch is newest

When a ticket has both pull requests and attachments, the panel marks the most recent one with a **Latest** pill, and points out when the latest work is a file attachment rather than a pull request. Testing the newest patch first is usually what a ticket needs.

"Most recent" means the newest **commit**, not the last time the pull request was touched. GitHub's "updated" timestamp is bumped just as hard by a comment, a label change or a bot sweep as by a push — and an upstream force-push of trunk can restamp thousands of open pull requests inside one window, which is enough to crown a patch whose newest code is eighteen months old over one that still applies.

## Next steps

- [Work on more than one ticket in the same site](ticket-branches)
- [Apply a patch or PR on your site](applying-patches)
- [Submit your own changes](submitting-changes)
