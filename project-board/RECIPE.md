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
- **PR checks:** `gh pr list` every 30s; the avatar ring shows failed / running / passed, or merged (`ansi5`, one of the last 50 merged PRs, when the task has no open one).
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
month calendar. The page's comments are listed under its text, oldest first, with one box under them that continues the
latest thread, posted under your name (needs the Notion connection's comment capabilities; comments on blocks
aren't shown).

## Draft cards

`draft.js`. The card tool (**C**, or the toolbar's +) places a draft card where you click: a card in no project
tool, with just a title and a description, written in the side panel. Its corner shows a Notion icon where an agent
would be, with the same dotted ring as the no-agent button. Click it, or **Create in Notion** in the side panel, to open
the draft and start a conversion chat below it. The chat is a headless Claude Code session (`claude -p`, one run per
turn, resumed with `--session-id`/`--resume`, read-only tools in the space's folder, no MCP), so it never shows up
in the agents list. It's given the card and the space's first Notion database's fields and options, asks about
anything missing, contradictory or ambiguous, and then proposes the task as a ```` ```task ```` JSON block. That
shows as a card with a **Create task** button. Creating the task fills the fields (assigned to you unless people were
named) and writes the body as one block per line. The draft is removed and its spot on the board goes to the new
task. Drafts are kept in shared `project-board.drafts`, chat included. Removing one from the board deletes it.

## State

Shared keys `project-board.pos` (card positions), `.view` (pan and zoom), `.sessions` (each task's
last chat session, so a closed one can be resumed), `.grid-frozen`. Avatars and Lucide icons download
into the mod's `.cache/`. On first load it copies any old `notion-board.*` keys.
