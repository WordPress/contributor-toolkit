# The toolkit command

::: warning Experimental
This is new ([#764](https://github.com/WordPress/contributor-toolkit/issues/764)). The command, its output and where it lives may all change.
:::

The app writes a small command, `toolkit`, that a script, a Contributor Day facilitator or an AI coding tool with a terminal can run to work with your sites: find them, create one, link a ticket, apply the latest patch, start the server, and read what the site logged and mailed. A tool then works in the checkout the app made, with the app's own Git, Node and server, instead of building an environment of its own beside it.

It needs nothing installed. Like the app's own `npm`, the command runs on the Node that ships inside the app.

![An AI coding tool asked to set up a site for a Trac ticket, running the toolkit command four times](/images/toolkit-ai-tool-example.png)

*An illustration of an AI coding tool with a terminal using the command. The commands and what they print are the real ones.*

## Giving a tool the command

Open **Settings**, choose **Tools**, and press **Copy command**. Paste what it copied to your tool: it is the command's full path, in quotes, since the path has a space in it. On Windows the file is `toolkit.cmd`.

![The Tools tab of the settings, with the command's path, a Copy command button and the switch that lets tools change sites](/screenshots/settings-tools.png)

If your tool can use [Agent Skills](https://agentskills.io), give it the app's skill as well, which teaches it the commands and the traps: [`SKILL.md`](https://wordpress.github.io/contributor-toolkit/skills/wordpress-contributor-toolkit/SKILL.md).

## Using it from an AI app without a terminal

An AI app that has no terminal, such as Claude Desktop, can use the same commands as an [MCP](https://modelcontextprotocol.io) server: `toolkit mcp` ([#769](https://github.com/WordPress/contributor-toolkit/issues/769)). In **Settings**, **Tools**, press **Copy MCP config** and add what it copied to the app's MCP settings. On macOS and Linux it reads like this, with your own path:

```json
{
  "mcpServers": {
    "wordpress-contributor-toolkit": {
      "command": "/Users/you/Library/Application Support/WordPress Contributor Toolkit/bin/toolkit",
      "args": ["mcp"]
    }
  }
}
```

On Windows the entry starts `toolkit.cmd` through `cmd /d`, since a batch file cannot be started on its own, and `/d` keeps any AutoRun command set in the registry from printing into the conversation before it starts. If your Windows user folder has `&`, `(`, `)`, `@`, `^` or `%` in its name, `cmd` reads the path wrong and the AI app reports that the server failed to start.

From the Linux AppImage, the server can only start while the app is open: with the app closed, the AI app reports that the server failed to start. Open the app, then restart the server from the AI app's settings.

Each command is a tool: `list_sites`, `read_debug_log`, `read_mail`, `create_site`, `link_ticket`, `unlink_ticket`, `apply_latest_patch`, `checkout_pr`, `leave_pr`, `update_trunk`, `npm_install`, `run_script`, `start_server` and `stop_server`. They do what the commands below do and nothing more, and the switch below governs them the same way. Three things differ from the command:

- **The site is always named**, by its path or its name. A command left without one means the folder it was run in, and an AI app runs the server in a folder of its own choosing.
- **A refusal is an answer, not an error.** The tool answers with the app's sentence and its code, from [When the app refuses](#when-the-app-refuses), so the model can tell you what to do.
- **A tool waits for under a minute.** The command waits until what it asked for has ended; an AI app gives up on a call much sooner, Claude Desktop after about a minute, and then tells the model the call failed while the app carries on. So a tool that is still waiting after 45 seconds answers `still-running` instead, saying what is still going on: a site being set up, a build, or a pull request's preview waiting for you to check it out or close it. The app finishes it in its window, and the model checks how it ended with `list_sites`, or asks you.

The server reads where the app is from the `toolkit` file at every call, so it keeps working when you quit and reopen the app. Run from source with `npm start` on Windows, it cannot: restart the server from the AI app after restarting the toolkit.

A pull request is still yours to confirm, in the window, as it is for the command: `checkout_pr` opens its preview and answers `still-running` if you have not decided within the wait. Pressing the preview's button after that still checks the pull request out; the model learns it from `list_sites`.

## Letting a tool change your sites

Out of the box the command can only list your sites and read a site's log. To let it change a site, or read the mail a site sent, turn on **Let tools on this computer change my sites** in that same tab.

| Without the switch | With the switch |
| --- | --- |
| List your sites | Create a site |
| Read a site's `debug.log` | Link and unlink a ticket or issue |
| | Apply the latest patch, check out or leave a pull request |
| | Update to the latest trunk |
| | Run `npm install` and the site's npm scripts |
| | Start and stop the dev server |
| | Read a site's caught mail |

Mail is behind the switch because of what it carries: a password reset mail holds a link that signs in to the site, so a tool reads it only once you have said it may. Like the switch itself, that is your consent and not a lock: the mail is kept in the app's data folder, with the settings.

A tool can never delete a site, discard your changes, attach a patch to Trac or open a pull request. Those stay with you, in the window.

Everything a tool changes is done by the app's window, as if you had pressed the button yourself, so you see it happen: the terminal shows the build, the ticket card shows the ticket. When the app has a question, such as what to do with edits you made on trunk, it asks it in the window, and the command tells the tool so. While a question is open in the window, a tool that asks to change that site's files or its branch is turned away with `busy` until you have answered it. The one exception is the question about edits on trunk, which `ticket link` with `--carry` for the same ticket answers.

Checking out a pull request is the one change a tool cannot make by itself. A pull request is somebody else's code, and checking one out runs its install and its build. So the app opens the pull request's preview in the window, with the files it changes, and the command waits until you press its button or close it.

## The commands

Every command takes `--json` for an answer a tool can read, and exits with a status other than zero when it fails. With `--json` a failure is still printed as JSON, with `"ok": false`, a `code` and an `error` sentence.

A site is named by its path, by any folder inside it, or by its name in the app. Leave the site out and the command uses the site the current folder is in, which is what a tool working in the checkout wants.

Each command waits until what it asked for has ended. For a new site, an update or a build that is minutes. If the installed app is closed, the command opens it first. On Linux it does not: the app is an AppImage, which the command cannot start, so open the app before running a command.

### Reading

| Command | What it does |
| --- | --- |
| `toolkit sites` | Lists your sites: path, project, linked ticket or issue, branch, checked-out pull request, and the dev server's address. |
| `toolkit log [site] [--lines N]` | Prints the end of the site's WordPress `debug.log`, the file the [Logs panel](./logs-and-debugging) shows: the last 100 lines unless told otherwise, never more than 1000 or the last 256 KB. |
| `toolkit mail [site]` | Prints the mail the site sent and the app caught, as the [Mail panel](./mail) lists it: the newest 50, text only. Needs the switch. |

### Changing a site

| Command | What it does |
| --- | --- |
| `toolkit create <name> [--project core\|gutenberg] [--folder <path>]` | Creates a site and waits until it is installed and built. Without `--folder` it goes in the folder for new sites from the settings. |
| `toolkit ticket link <ticket> [site] [--carry]` | Links a Trac ticket or a GitHub issue, by number or address, and switches to its branch. `--carry` brings edits made on trunk into a new ticket. |
| `toolkit ticket unlink [site]` | Unlinks the ticket and goes back to trunk. The ticket's work stays on its branch. |
| `toolkit patch apply [site]` | Applies the latest patch on the linked ticket: its newest attachment, or its newest pull request, whichever the app marks **Latest**. A pull request is confirmed in the window first, as `pr checkout` is. |
| `toolkit pr checkout <number> [site]` | Opens the pull request's preview in the window and waits for you to confirm it there, then checks it out. |
| `toolkit pr leave [site]` | Leaves the pull request and goes back to where the site was. |
| `toolkit update [site]` | Updates to the latest trunk, then installs and builds as needed. |
| `toolkit install [site]` | Runs `npm install`. |
| `toolkit run <script> [site]` | Runs one of the scripts [the terminal](./terminal) allows, such as `build`, and prints the end of its output. |
| `toolkit server start [site]` | Starts the dev server and prints its address. |
| `toolkit server stop [site]` | Stops the dev server. |

### For an AI app

| Command | What it does |
| --- | --- |
| `toolkit mcp` | Serves the commands above as an MCP server on its input and output, for an AI app without a terminal. The AI app starts it; it is not something to run in a terminal yourself. See [Using it from an AI app without a terminal](#using-it-from-an-ai-app-without-a-terminal). |

`toolkit run` refuses `watch` and `dev`: they never end, and would hold the site's terminal. On a WordPress Core site, starting the server starts the build watch, so edits are compiled as they are saved. On a Gutenberg site that is already built, the server starts without the watch: run `toolkit run build` after editing, or start the watch in the window.

## An example

Setting up a site for a ticket and trying its latest patch, the way an AI tool would:

```
toolkit create "Ticket 65930"
toolkit ticket link 65930 "Ticket 65930"
toolkit patch apply "Ticket 65930"
toolkit server start "Ticket 65930"
```

The last command prints the site's address. From there the tool can edit the files under the site's folder, run `toolkit run build`, and read `toolkit log` to see what PHP said.

## When the app refuses

The `code` says why, so a tool can decide what to do next:

| Code | What it means |
| --- | --- |
| `tools-not-allowed` | The switch in **Settings → Tools** is off. It is yours to turn on. |
| `unknown-site`, `ambiguous-site` | No site, or more than one, matches what was named. `toolkit sites` lists them. |
| `busy` | The site is in the middle of something: a build, an update, a switch, or a question the window is asking you, about this site or, for a pull request, about another. Try again when it has finished or been answered. |
| `declined` | The pull request's preview was closed in the window without checking it out. |
| `site-not-open`, `window-not-ready`, `window-closed` | The app's window was not there to do it: it was closed, reloaded, or the site is still being created or deleted. Try again. |
| `not-running` | The app is closed and the command could not open it. Open the app and try again. |
| `timeout` | The app did not answer the command in time. It may still be doing what was asked: look at its window, and do not run the command again until you have. |
| `no-folder` | `create` was given no `--folder`, and no folder for new sites is chosen in the settings. |
| `not-built` | The site's setup has not finished, so there is nothing to serve. Run `toolkit install`, then `toolkit run build`. |
| `unsupported-script` | The script is not one the terminal allows for this site, or is a watch. |
| `no-ticket`, `already-applied` | `patch apply` needs a linked ticket, and no patch applied already. |
| `is-pull-request` | The number given to `ticket link` on a Gutenberg site is a pull request, not an issue. Use `pr checkout`. |
| `legacy-site`, `merge-in-progress` | The checkout is in a state the app does not change: made by an old version of the app, or with a merge or rebase left unfinished from a terminal. The site's page says what to do. |
| `dirty-trunk`, `dirty` | Edits in the checkout would be left behind or reset. The app is asking what to do with them in its window. |
| `preview-failed` | The app could not read the pull request or the patch to preview it. The error says why. |
| `no-latest-patch` | The ticket has no patch, or two are too close in time for the app to call one the latest. Choose one in the window. |
| `trac-failed`, `patches-failed` | Trac or GitHub could not be read. If Trac asked for a human check, answer it in the app's window. |
| `timed-out` | The app is still working on it, or still waiting for you to confirm a pull request. Look at its window before asking again. |
| `script-failed`, `setup-failed`, `update-failed`, `apply-failed`, `server-failed` | The step ran and failed. The error says which, and the app's terminal has the output. |

## Who can use it

Programs on this computer that can read the app's data folder, which is yours. The command talks to the app over a local socket in that folder, not over the network, so a web page or another computer cannot reach it. On Windows it is a named pipe whose name changes each time the app starts and is only written into that folder.

The switch is your consent, not a lock. It is kept in the app's settings file in that same folder, so it stops a tool that asks the app, which is what a well-behaved tool does; it does not stop a program that is already able to change your files. With the switch on, `toolkit create --folder` makes a site in whatever folder the tool names.
