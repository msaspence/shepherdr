# shepherdr-chat

A fork of [herdr-chat](https://github.com/ChmaraX/herdr-chat) 0.6.0 (MIT, see `LICENSE`): a native GUI
chat for Claude Code, Codex and Pi in a Herdr tab. Only the mods are forked; the host (the Node program
each chat talks to) is herdr-chat 0.6.0's release with `host.patch` applied, kept apart from herdr-chat's
own install in `~/.local/share/shepherdr-chat/0.6.0` so the two run side by side.

## Mods

| Mod | Upstream | What it is |
|---|---|---|
| `shepherdr-chat` | `chat` | The chat itself. |
| `shepherdr-chat-agents` | `chat-agents` | The agents list; sub-agents open as chats. |
| `shepherdr-chat-menu` | `chat-menu` | The right-click menu, with Open/Continue as chat. |
| `shepherdr-new-chat` | `new-chat` | The New chat launcher and its commands (`shepherdr-new-chat.claude`, …). |
| `shepherdr-chat-tabs` | (Herdr's `tabs`) | The tab bar; showing a chat tab puts the keyboard in its prompt. |
| `shepherdr-chat-new-menu` | (Herdr's `new-menu`) | The + menu; agents start as chats. |

Commands follow the mod names (`shepherdr-chat.focus`, `shepherdr-chat.type:<text>`). Kept from
upstream so existing chats and other mods still line up: the host's terminal labels (`herdr-chat.*`),
its state in `data/herdr-chat/`, and shared keys (`chat.dirs`, `herdr-chat.update.*`).

## Changes from upstream

Marked `Local edit:` in the code.

- **Chat:** a Worktree box (start the chat in a new git worktree); no host until the first message;
  the last model and thinking level carried into new chats; plan usage limits in the footer; the
  chat's folder in shared `chat.dirs`; `/fork` makes a new agent in its own worktree (a new branch from
  HEAD, the uncommitted changes carried over, the history copied, all of it or up to a message), its host
  labelled `shepherdr.forked-from`; upstream's in-place fork is `/rewind`. A message's rewind button (under
  its bubble, a second click to confirm) does `/rewind` to it and first reverts the files changed since. A sub-agent's chat tab publishes
  its terminal in shared `chat.subs`. In a sub-agent's chat, the reply its host sent back to the parent shows as a
  card like the parent's message ("↑ to t7"), and a parent's report cards leave out the host's `[Report from …]` line.
  `embedded` props: the chat nested in another mod's view (subagents-shepherdr), with no pane or commands of its own.
- **Agents list:** the sidebar drawer (hover the rail), a 44px rail lined up with the full list,
  shared folds, pane names first, no per-row kind icons.
- **Menu:** a space's Folder….
- **New chat:** agents start in the space's folder; no upstream release check (its Update
  installs herdr-chat, not the fork).
- **Host (`host.patch`):** reads `mods/shepherdr-chat/config.json`, longer startup timeouts (`send --timeout` covers the host's answer too), plan
  limits passed to the footer, no cost estimate; a run a plan limit stopped carries on by itself a minute after the
  limit resets (Claude Code's rejected `rate_limit_event` gives the time; a "from plan limit" message, sent once,
  called off if a request goes through first or the chat is busy); `serve --fork-from <session> [--fork-at <message>]` (Claude
  Code) and the `/rewind` command; Claude Code runs with file checkpoints on and Artifacts on (`CLAUDE_CODE_ARTIFACT=1`; `-p` leaves the `claude-artifacts` MCP off), and `fork` takes `files` (Claude Code's
  `rewind_files`, a dry run first). Sub-agents (`run`) as Claude Code's Agent tool: an `agent=<type>` label
  (`hc run --label agent=reviewer claude-chat …`) starts Claude Code with `--agent <type>` (`.claude/agents`); a turn
  its parent started (hc run's task, or the parent's `hc send`) ends by `hc send`-ing its last reply back, headed
  `[Report from sub-agent <name>]`; the chat record keeps `parent`, `parentChat`, `name` and `agent` (the context
  panel's Sub-agents tab lists ended ones from these). `bin/herdr-chat-subagent` reads `mods/shepherdr-chat/config.json`.
- **Template (`templates/claude-chat.md`):** `hc run … claude-chat "<task>"` starts a sub-agent on this host
  (upstream's template points at herdr-chat's own): a role on the caller's own task (QA, review, research), its
  report sent back; its preamble says the last message is the report.
- **First-class agents (`mods/shepherdr-chat/agent.mjs`):** `agent.mjs [--space <id|name>] [--cwd <dir>] [--title <name>]
  [--session <id|file>] [--focus] "<brief>"` starts an agent of its own: a chat tab in the space (in the background
  unless `--focus`), no parent, nothing reported back, for a sub-task with its own ticket and PR or separate work
  handed off whole. It opens the tab (`tab.new`, mod `shepherdr-chat`), starts the chat's host as the chat would
  (`connection.js` ensureHost), gives the host its hidden pane in the tab and its `herdr.space`/`herdr.tab` labels (as
  the chat's view would, but that view starts only once its tab shows), and sends the brief with `herdr-chat-host send`,
  so the agent works, and is listed in its space, before anyone shows its tab. The default space is where the caller's
  tab is in the layout document, not its `herdr.space` label. Launches take turns (a lock in `data/herdr-chat`): one
  writing the layout document while another's tab is new would drop that tab. A send that times out once the host has
  the message isn't a failure (`"sent": "pending"`); the watcher and the JSON line follow either way. `agent.mjs --watch <chat|terminal>` subscribes the caller to another agent: a watcher terminal
  (`watch-<its chat>-<yours>`, the caller's child) follows `hc events` on its `herdr-chat.chat` label, so it outlives a
  restarted host, and each time its turn ends (working to done, idle, blocked or error) `hc send`s the caller a note
  with its transcript to read and how to ask it; `hc kill` it to stop. `--report-to <terminal>` (an orchestrator
  waiting on it) has that agent watch the new one, rather than a brief asking for a report it may forget.
  `agent.mjs --report <chat> "<text>"` `hc send`s to that chat's host as it runs now, headed: a question to it. A TUI agent already running
  becomes a chat with `shepherdr-new-chat.continue:<terminal>`.

## Installing

1. The host: unpack herdr-chat's 0.6.0 release
   (`https://github.com/ChmaraX/herdr-chat/releases/download/v0.6.0/herdr-chat-0.6.0.tar.gz`) into
   `~/.local/share/shepherdr-chat/0.6.0`, then
   `patch -p1 -d ~/.local/share/shepherdr-chat/0.6.0 < host.patch`.
2. Copy (or symlink) each folder under `mods/` into `~/.config/herdr-app/mods/`.
3. Write `mods/shepherdr-chat/config.json`: `{"host": "~/.local/share/shepherdr-chat/0.6.0/bin/herdr-chat-host",
   "node": …, "hc": …, "claude": …, "version": "0.6.0", "build": "de9f121ba161"}` (absolute paths; the shape
   herdr-chat's installer writes for `mods/chat`).
4. `herdr-app check ~/.config/herdr-app/mods/<mod>` for each.
5. Symlink `templates/claude-chat.md` into `~/.config/herdr-core/templates/` (over upstream's).
6. Optional: a block in `~/.claude/CLAUDE.md` (when `HC_TERMINAL_ID` is set) telling Claude Code which of two kinds
   of agent to start. A sub-agent (`hc run … claude-chat`, in place of its Agent tool, `--label agent=<type>` for
   agent types, its report arriving by itself) for a role on its own task: QA, review, research, a narrow brief. A
   first-class agent (`agent.mjs`) for each sub-task with its own ticket and PR, from the start, and for separate
   work the person wants handled on its own.

Upstream herdr-chat can stay installed alongside (its `chat`, `new-chat`, …), and updating it doesn't
touch the fork. Both hosts keep their state in `data/herdr-chat/`. To take an upstream change, diff its
release's `herdr-app/mods/` and port it by hand.

Don't keep upstream `chat` panes open. Both hosts carry the same labels, and upstream's 30 s orphan sweep
ends any host whose chat has no `chat` pane, so every `shepherdr-chat` host stops within a minute
("The chat's host stopped"). The fork's sweep leaves hosts of `chat` panes alone. Panes left from before
the rename can be moved by setting `content.mod` from `chat` to `shepherdr-chat` in the core's `herdr-app`
layout document (`doc.get` / `doc.set` over `hc connect`).
