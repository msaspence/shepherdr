# project-board

A mod: a whiteboard of the shown space's project tasks, from the provider that space is configured with
(only Notion so far: a Tech Tasks database's In progress, Queued, and Done-until-Released tasks).
Cards are draggable, "Blocked by" relations are orthogonal arrows, the agents working each task hang
off its card as avatars, and recent agent-to-agent messages show as fading green curves.

## Placing it

`mod.json` adds a **Project Board** sidebar entry that opens it as a tab named "Board". It takes no props.

## Configuring a space

A space with no project shows a call to action: **Set up project board** opens the setup dialog
(`setup.js`, this mod with props `{ variant: "setup", space, spaceName }`). It lists the providers; picking
one runs its `connect` (Notion: `notion-login.py`, OAuth in the browser on `localhost:8765`, the token saved
per space in `~/.config/herdr-app/data/project-board/tokens/`), then its `projects` (Notion: the databases
shared while connecting), as a checklist: the board shows every one ticked, merged (**Show on board**). With
exactly one there's nothing to pick. The choice is saved as `projects`, and the board reloads
at once (the dialog bumps `shared("project-board.config-rev")`).

Once set up, a settings button (gear, left of refresh, top right) opens the same dialog with variant
`settings` and two tabs: **Databases**, the checklist again with the saved ones ticked (a saved one no longer
shared is listed so it can be unticked), saved with **Save**; and **Disconnect**, a red button that calls the
provider's `disconnect` (Notion: deletes the space's token file; the connection stays listed in Notion's
Settings > Connections until removed there) and removes the space's entry, so the board shows its set up call.

Saved in `~/.config/herdr-app/data/project-board/spaces.json`, by space id, hand-editable:

```json
{ "sp3f6f…": { "provider": "notion", "tokenFile": "…", "assignee": "<Notion user id>", "projects": ["<data source id>", …] } }
```

The board follows the shown space (it's on screen only in its own space), and re-reads the file every minute.

## Providers

`providers/index.js` lists the providers and documents the contract: `load({ config, onBoard })` resolves to tasks
in one shape (`id`, `key`, `title`, `icon`, `status { name, stage }`, `rank`, `people`, `blockedBy`,
`url`), plus `name`, `icon`, `setupHint`, `open(task)` and an optional `check()` for `herdr-app check`.
Everything else (layout, arrows, agents, PR checks) works from that shape. To add an integration, write
`providers/<name>.js` like `notion.js` and add it to `providers`.

## Setup

- **Notion:** `~/.config/notion-board/client.json` holds the public integration's `client_id` and
  `client_secret`, with `http://localhost:8765/callback` as its redirect URI. A config without `tokenFile`
  reads `~/.config/notion-board/token` (where `notion-login.py` saves when run by hand).
- **Agents:** a card's dotted avatar starts a herdr-chat tab named after the task, in the space's folder,
  with the task ID typed into the composer.
  Agents are matched to tasks by the task ID in their pane, tab, title, branch or space name.
- **PR checks:** from agents-sidebar-agents' PR poller (shared `agents-sidebar.pr-checks`, the active space's `tasks`), so GitHub is asked once; the avatar ring shows failed / running / passed, or merged (`ansi5`, one of the last 50 merged PRs, when the task has no open one).
- **Message curves:** `log-link.sh` is a Claude Code PostToolUse hook (matcher `SendMessage`) that
  appends to `/tmp/herdr-agent-links.jsonl`; the board tails it every 5s.

## Context panel

`mod.json` declares `"context-panel": { "title": "Task" }` and `panel.js` registers on `globalThis.contextPanel`
(agents-sidebar's panel). The agent's task is the ID in its tab, pane, branch or space name, looked up in the
agent's space's databases, then any other space's. **Summary** gets the board's card (click it for the tab);
the **Task** tab (titled with the ID) shows the whole Notion page, editable: click text to edit, click away to
save. Title, text, number, url, date, select, status, multi-select, people and checkbox properties are editable;
relations, files, rollups and formulas aren't. Empty properties are hidden behind **+ Add property**. Page text is edited per block as Markdown (bold, italic, strike,
code, links); a block Markdown can't hold losslessly (mentions, colors) is shown but left to Notion. A block
edited to empty is deleted; **Add text** appends one (`# `, `- `, `1. `, `[] `, `> ` set its type). Dates pick from a
month calendar. While an agent works the task (the panel's own agent, or on the board an attached one or one with
the ID in its tab, pane or branch), a hovered line of text shows a bubble in its left gutter: a local comment on that line, never posted
to Notion. Its form and cards are the Changes tab's own (changes-shepherdr's `comments.js`, lent on `globalThis.contextPanel`):
Send to chat or Fix, then edit or delete until the chat sends it, Reply and Resolve after. It's queued in the agent's
chat (a drafting chat's too) as a task comment and kept in shared `project-board.task-local`; the agent answers in `<comment-reply id="task-<id>">`,
which shepherdr-chat adds to the thread. The page's comments are listed under its text, oldest first, with one box under them that continues the
latest thread, posted under your name (needs the Notion connection's comment capabilities; comments on blocks
aren't shown).

## Draft cards

`draft.js`. The card tool (**C**, or the toolbar's +) places a draft card where you click: a card in no project
tool, with just a title and a description, written in the side panel. Its corner shows a Notion icon where an agent
would be, with the same dotted ring as the no-agent button. Click it, or **Create in Notion** in the side panel, and the
task is made in Notion from the card as it stands (title, the description as its body, assigned to you); the card becomes
the task's, and a drafting chat starts with it. The panel slides out wider (its split width is kept in shared
`project-board.split-w`) and splits: the chat on the left, the task's page on the right, the same page the side panel
shows for any task, editable as ever.

The chat is a full shepherdr-chat, its view embedded as subagents-shepherdr embeds it (its `.js` copied into
`chat-<checksum>/`, git-ignored). Its host is shepherdr-chat's, started with `hc run --no-parent` and no pane, labelled
`herdr-chat.role=draft` (so shepherdr-chat's orphan sweep leaves it be) and `project-board.draft=<key>`, so it isn't in
the agents list. Claude Code runs in the space's folder with a normal agent's tools and the host's permission mode;
`task.sh` and `board.sh` run outside Claude Code's sandbox (via `--settings`). Nothing stops it writing the code: the
brief does, allowing only temporary debug code to explore, reverted before it moves on. Its brief is `brief.md`, `{{placeholders}}`
filled in. It's built on GitHub's Spec Kit (specify, clarify), Kiro's requirements phase and BMAD's product owner agent:
gather from every source first, classify (bug, feature, improvement, refactor, spike), draft the whole spec with no TBDs
(gaps as typed `Assumption:` / `Open question:` / `Source conflict:` lines, answers as dated `Decision:` lines), critique
it (testability, contradictions, a pre-mortem), then ask one question at a time (AskUserQuestion), ordered by impact and uncertainty,
with options and a recommendation, writing each answer back, until the bar is met.

The agent works on the task's spec as JSON in `data/project-board/drafts/<key>.json` through `task.sh <get|save>
<spec>`, which writes the command to `<spec>.go` and prints the board's answer from `<spec>.result` (the board checks
each second, while a board view that has opened its side panel runs). `get` writes the task as it stands in Notion, the
person's edits included; `save` writes its title, the properties given and the body in place of the old one, says which
properties it couldn't set, and has the page on the right fetched again. The agent leaves the status alone until the
spec meets its bar and the person agrees, then sets the queued one. The chat stays with the task: opening its card
splits the panel again. **End chat** ends the host and forgets the draft (the task stays). A host that's gone (Herdr
restarted) starts again on the same chat, resuming its session. Drafts are kept in shared `project-board.drafts`.

Under the drafting chat's prompt, shepherdr-chat draws a blue **Discovery Mode** box (`discoveryBox`, for a readOnly chat
with a task): the agent's stage and **Move to implementation**. The agent sets its stage with `task.sh status <spec>
<explore|draft|questions|ready> [n]`, which writes `<spec>.status` straight away (no round trip); the board's draft
poll publishes every drafting chat's stage in shared `project-board.draft-status` (task key -> `{stage, n}`), only when
it changed. Its button, **Make It So**, calls `globalThis.projectBoard.implement(key, tab)` (main.js registers it on
load, so it works with the board closed): an implementation agent's chat as New agent opens one (`startAgent`: the
task's ID and title in the composer, unsent), then the drafting host stopped and its tab closed. The card keeps the draft as a closed chat to reopen.

## Agents' board tool

`board.sh` lets any agent put things on its space's board (else the only space with one): `draft "<title>"
"<description>"`, `add <ID>`, `sticky "<text>"`, `text "<text>"`, each with an optional `--near <ID>` (else by the
spawn marker), in the free spot nearest. It writes `data/project-board/requests/<id>.go`; a running board view takes
it (renaming it, so only one does), does it and answers in `<id>.result`. A task added keeps any spot it already has
(positions are by task). Drafting agents are allowed it and told of it in `brief.md`; it runs outside Claude Code's
sandbox, which can't write Herdr's data.

## State

Shared keys `project-board.pos` (card positions), `.view` (pan and zoom), `.sessions` (each task's
last chat session, so a closed one can be resumed), `.grid-frozen`. Avatars and Lucide icons download
into the mod's `.cache/`. On first load it copies any old `notion-board.*` keys.
