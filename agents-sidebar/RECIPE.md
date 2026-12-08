# Agents sidebar

One sidebar for everything: spaces on top, the active space's agents below, and the selected agent's
chat (or terminal) filling the rest of the window. No tab bar, status bar or side panels. The sidebar
collapses to a 46px icon rail; hovering the rail opens the full sidebar over the work area, growing out
of the rail with its labels fading in, and closes when the pointer leaves.

![Agents sidebar](preview.png)

## What you see

Top to bottom, left to right:

- **Title bar** (42px, the full window width, the theme's `chrome` with a 1px `border` line under it):
  room for the macOS traffic lights, then a sidebar toggle (the `workspace-chrome/sidebar.svg` icon,
  26px hit area, `muted`). Dragging the bar moves the window.
- **Sidebar** (268px by default, 160–480px expanded, 46px collapsed; `chrome` background; a 1px `border`
  line on its right edge). Two panels split horizontally, then a footer:
  - **Spaces.** A "Spaces" label (11.5px, `dim`) with a + button pinned 10px from the right. One 30px row
    per space: an 18px rounded avatar in the space's color with its initial, the name (13px,
    `foreground`), then where the space is now (11.5px, `dim`, `~` for home). The active space's row has
    the `selected` background. Squeezed below 72px tall, the panel becomes a single dropdown row: the
    active space's avatar, name and folder, and a chevron.
  - **Agents.** At the top, items other mods register (an icon and a title, 30px rows), then a line.
    Under an "Agents" label, the active space's agents in priority sections: Needs you (`blocked`),
    Done (`done`), Working (`working`), Idle (`dim`), each with a count. A row (30px) is the status
    indicator in a 14px column on the left, the agent's name (filling the width, truncated), how long
    since its state changed (11px, `dim`), and an archive button. Pinned agents come first. A
    shepherdr-chat that hasn't started its host yet (no message sent) is listed as Idle too, with no pin
    button. Last, a "New agent" row with a +.
  - **Footer** (a `border` line above): Settings and Add machine.
- **Work area:** the active tab, unframed. With shepherdr-chat, a chat tab is the chat itself.
- **Context panel** (optional, per agent): a 340px pane on the right of the agent's tab, opened from the
  title bar's panel button (`workspace-chrome/panel-right.svg`, right of the Open In icons). Tabs across
  the top (36px, `selected` behind the active one, no line under them); once the pane is narrower than
  the tabs' own width, a dropdown instead, switching live as it's resized. `chrome` background, like the
  sidebar, with a 1px `border` line on its left edge.
  The Summary tab: the agent's folder (`folder.svg`, `~` for home) with an Open In button on the right
  (opens opens-in's menu for that folder), and its git branch (`git-branch.svg`) with the change from
  the base branch on the right, `+added` in `ansi2` and `-removed` in `ansi1` (`dim` when 0). The Files
  tab is shepherdr-files'; Herdr's own Files panel is there too as "Herdr Files" (turn it off in the tab
  chooser); the Changes tab is changes-shepherdr's. Herdr's own Changes
  panel is there too as "Herdr Changes", off until turned on in the tab chooser. Other mods can add their own tabs, and lines under these two (see
  Registering a panel tab).

Every row keeps its icon in the same 14px column 16px from the sidebar's edge (8px list margin, 8px row
padding), so the rail is the same rows with the labels hidden.

## How it behaves

- **Agent status:** working is a spinning ring (`working`), blocked a `!` badge (`blocked`), done a
  filled dot (`done`), idle an outlined dot. An idle or done agent with an open PR (on its folder's branch, else
  its task's by ID as the project board matches it) takes the board's PR colors instead, with a tooltip: has problems `ansi1`,
  checks running a spinner in `ansi4`, ready to merge `ansi2`, merged `ansi5` (one of the last 50
  merged PRs, when the branch or task has no open one) (`pr-checks.js`: the one PR poller, for the shown space only, by REST with ETags so an unchanged PR is a free 304; every 30s while a check runs, else 120s, 300s after 10 minutes in the background; each call logged to `data/github-calls.log`, and a rate limit stops all calls until it resets). Sub-agents nest under their parent with tree lines; a
  parent's fold chevron shows how many and the most urgent state when folded.
- **Agents:** click a row to show it in the work area. Double-click or right-click renames it in place
  (Enter or clicking away saves, Escape cancels, empty goes back to the automatic name). Archive settles
  its tab: it leaves the list but keeps running, and comes back when it needs you. An agent in a linked git worktree also has its leftovers committed
  ("Clean up commit"), its branch pushed to origin, then the worktree and local branch removed (kept
  if another tab is still in it; any git failure stops there with an error toast). Hover shows a pin.
- **New agent:** with one installed agent it starts it; with several, a menu picks one.
- **Items:** an item with a `tab` opens its mod as a named tab in the active space, or selects that tab
  if it's already open; the item is highlighted while that tab is shown. An item with a `command` runs it.
- **Spaces:** click to switch, right-click for the space menu, drag to reorder. The dropdown opens a menu
  of every space with New orchestrated space (a new chat, spun out into its own space as its orchestrator once its first message is sent) at the bottom; right-clicking the dropdown opens the space menu.
- **Collapse:** the title bar toggle or ⌘B switches between the rail and the last expanded width.
  Dragging the sidebar's edge snaps as you go: from the rail it expands to 160px once the pointer is
  16px past the rail; expanded, it holds at 160px until the pointer is back within 8px of the rail, then
  collapses. Labels fade in and out (200ms in, 160ms out) as it switches.
- **Hover drawer:** on the rail, the pointer resting anywhere on it (except within 6px of a divider, or
  with a button held) opens the full sidebar over the work area at once. It starts at the rail's width
  and grows to the expanded width while its labels fade in; it closes, in reverse, once the pointer is
  past its right edge. Its title bar area keeps the toggle in place ("Keep sidebar open").
- **Spaces/agents split:** drag the line between the panels, in all three modes. The line is `border`,
  `input` on hover and `accent` while dragging; the cursor stays row-resize for the whole drag, and rows
  don't hover-highlight while it lasts. The sidebar's edge works the same way with a col-resize cursor.

## Built from

**Layout** (`layouts/agents-sidebar.json`): a `column` root with `"titlebar": "none"` and
`"traffic_lights": [14, 13]`:

- `titlebar`: column, 42px, `window_drag`, `chrome`, `"resizable": false`.
  - `titlebar-slot`: row, weight 1, `"resizable": false`.
    - `titlebar-main`: block, weight 1, mod `agents-sidebar-titlebar`.
    - The slot: any block added after `titlebar-main` sits at the bar's right end, in order. Give it a px
      width (with its own margin), stop presses on its controls (the bar is `window_drag`), and leave
      its background transparent. For example,
      `{ "id": "my-status", "type": "block", "size": { "px": 120 }, "content": { "mod": "my-status" } }`.
    - `titlebar-opens-in`: block, 200px, mod [`opens-in`](../opens-in/) with props
      `{ "variant": "horizontal-icons", "path_shared": "agents-sidebar.active-cwd" }`: the person's chosen
      apps, opening the selected agent's folder.
    - `titlebar-context-panel`: block, 46px, mod `agents-sidebar-context-panel` with props `{ "variant": "toggle" }`.
  - `titlebar-rule`: row, 1px, `border` background, no children: the bar's bottom line.
- `body`: row, `"resizable": false`, a 1px `border` divider.
  - `sidebar`: column, 268px (min 46, max 480), `chrome`, `"resizable": false`, no divider.
    - `spaces`: block, weight 1, min 40, mod `agents-sidebar-spaces`.
    - `agents`: block, weight 2, min 120, mod `agents-sidebar-agents`.
  - `main`: block, `{ "tab": "active" }` with pane frames `{ "gap": 0, "background": "background" }`
    (no gap, so the context panel's own edge line is the only thing between it and the agent).

Both resizable flags are off: the mods draw and drive the sidebar edge and the spaces/agents split
themselves (Herdr's dividers can't snap, and can't be dragged inside a window overlay).

**Mods:**

- `agents-sidebar-titlebar`: the bar. With `props.peek`, the drawer's transparent title bar spacer;
  with `props.cursor` (`"row"`/`"col"`), a full-window cursor layer during a drag.
- `agents-sidebar-spaces`: the spaces panel, started from Herdr's shipped `spaces` mod (machine groups,
  worktree nesting and git reads come from there). Its header's gear (and the dropdown's Manage spaces…)
  opens `manage.js`, the same mod as a dialog with props { manage: true }: drag to reorder, close, and New space… /
  Edit (the mod again on top, props { create: true } or { edit: id }) for the name and project folder. The project
  folder is shared `space.dirs`, which new agents, chats and board drafts start in (Herdr can't change a space's own folder).
- `agents-sidebar-agents`: the agents panel (`agents-base.js`, started from Herdr's shipped `agents` mod)
  and `main.js`, which adds the item slot, New agent, the footer, and runs the sidebar: the collapse
  toggle, the drawer, and both drags.
- `agents-sidebar-context-panel`: the context panel (`main.js`; `tabs.js` the tab registry and loader; `settings.js`
  the choose-tabs dialog), a mod pane split right of the tab's agent pane
  (`pane.split { direction: "right", pane, mod, props: { tab } }`), so every agent tab has its own;
  the toggle closes it with `pane.close`. On its first size it shrinks itself to 340px with
  `pane.resize { direction: "right" }`. The tab strip measures its own width with `on_size_change`
  (shown until it's measured) and the panel compares it to its own width on every resize. Every 5s it runs `git` in the agent's folder: the base is
  `origin/HEAD`, else `main` or `master`; the change is `git diff --shortstat $(git merge-base HEAD base)`
  (working tree included, untracked files not).
- `drawer.js`, identical in the spaces and agents folders (a mod imports only its own files): the label
  fades (`drawerFade`), the drawer's grow animation, the edge and split handles, the drag cursor cover,
  and which optional mods are installed.

**Mod commands:** `agents-sidebar-agents.collapse` (toggle), `agents-sidebar-agents.undo` (unarchive the last archived agent, ⌘Z), `agents-sidebar-agents.open` (open the
drawer), `agents-sidebar-agents.peek:<address>`, `agents-sidebar-agents.menu:<address>`.

**Registering an item** from another mod's `mod.json`:

```json
"sidebar": [{ "title": "Project Board", "icon": "mods/notion-board/notion.svg", "tab": { "name": "Board" } }]
```

`tab: { name, props? }` opens the mod as a named tab (`tab.new { name, space, mod, props }`) or selects
it; `command` / `args` runs an app command instead. `icon` is a path in the Herdr home, tinted.
`mod.json` files are read at start and every 30 seconds.

**Herdr functions:** `spaces`, `agents`, `terminals`, `panes`, `focused`, `layout`, `knownAgents`,
`setAgentOrder`, `openOverlay`/`closeOverlay` (the drawer is a frameless `window` overlay holding a copy
of the sidebar's blocks with `props.peek`), `shared`/`setShared` (`agents-sidebar.*` keys), `run` with
`layout.resize`, `tab.new`, `tab.select`, `tab.settle`, `pane.focus`, `pane.rename`, `terminal.pin`,
`space.select`, `space.new`, `space.move`, `app.settings`, `mod.open`. The spaces panel runs `git` and
`hc` like the shipped one. Icons are the shipped `mods/workspace-chrome/*.svg`.

**Optional, shepherdr-chat:** with its `shepherdr-chat-menu` installed, right-click menus use it instead of the
shipped `menu`; with `shepherdr-new-chat`, New agent starts Claude, Codex and Pi as chats; chat sub-agents open as
the chat. To get shepherdr-chat's terminal menu and its shepherdr-new-chat commands in this layout, add to the root:
`"terminal_menu": "shepherdr-chat-menu"` and
`"floating": [{ "id": "shepherdr-new-chat-commands", "content": { "mod": "shepherdr-new-chat", "props": { "role": "commands" } }, "edge": "bottom", "align": "start" }]`.

**Registering a panel tab** from another mod. Mods can't import each other or draw inside each other,
but they share one JS runtime. A tab mod offers itself in its `mod.json` with
`"context-panel": { "title": "My tab" }` and registers from its `main.js` module code:

```js
(globalThis.contextPanel ??= {})["my-mod"] = {
  render: (ctx) => div().child("…"),         // the tab's content (optional)
  summary: (ctx) => ctx.line("my-line", "mods/workspace-chrome/folder.svg", "text", rightEl), // optional
};
```

`header` (optional) is a label over the mod's Summary lines (13px, semibold, `dim`): a string, or `(ctx) => string | null`.
`title` (optional) names the tab for this agent, `(ctx) => string`, else mod.json's title.
`command` (optional), `(name, ctx) => boolean`, gets the panel's key commands (keys.json
`"agents-sidebar-context-panel.<name>"`, read with `nextCommand()` by the panel in the focused tab), offered to
each tab mod in order; returning true takes it and shows that mod's tab.
`fill: true` (optional) gives `render` the whole tab body, unpadded and unscrolled, to lay out itself (no
detail column). A tab can't nest its own View (`cx.new`): its module copy lives in the 1px loader window, and
the entity and any timers it starts from a render are released when that closes. Draw elements from `render`,
keep state in `ctx.state`, and make inputs (`InputState.new`) in an event handler.
`ctx` is `{ t, cx, agent, cwd, branch, width, state, show, line }`: the theme, the panel's `cx` (spawn fetches
on it; `cx.notify()` redraws the panel), the agent's pane (`panes()` entry), its folder and branch, the pane's
width, an object the panel keeps for this mod (UI state such as an open dropdown), `show(tabId)` to switch the
panel's tab, and the Summary's own row builder. Handlers in the returned elements get the panel's `cx`.
The panel scans `mods/*/mod.json` for tab mods when it opens, so a newly installed one shows without the dialog.

**subagents-shepherdr** (`mods/subagents-shepherdr`, tab "Sub-agents" with a count of live ones, and a Summary
section): the agent's sub-agents, live (its children in `terminals()` that are agents or chat hosts) then ended (chat
records whose host.patch `parent`/`parentChat` name it), newest first. Wide, selecting a chat sub-agent shows its
`shepherdr-chat` embedded in the detail column: the chat's view nested with `cx.new` (props `embedded` and `subagent`;
the chat then takes no commands and writes no layout), offered with `ctx.detail(key, render, { fill: true })` so it
fills the column. A mod imports only its own folder, so the chat's `.js` files are copied into `chat/` (git-ignored)
as the mod loads. Narrow, it opens in a dialog as the agents list's peek. An ended one is first started again (`hc run --parent <agent> … herdr-chat-host serve
--chat <id>`), resuming its session. A TUI sub-agent opens in Herdr's peek. Each row: status mark (the agents list's),
an icon (bot: sub-agent, message: side chat), its label. The label follows the conversation: after each finished turn
`claude -p --model haiku --setting-sources ""` (no plugin hooks) titles its transcript, kept in
`data/subagents-shepherdr/labels.json`; before that, the `title` label the agent started it with, else its first prompt.
The embedded chat leaves out its sub-agent bar.

**github-pr-repairs** (`mods/github-pr-repairs`, tab "Repairs" with a count of problems, and a Summary section under
"Repairs" shown only when there's something to fix): a mod only so it gets its own tab; its rows come from github-pr's
registration (`repairs`). For each open PR, with a checkbox on the left of each (all ticked to start, kept per panel):
Requested changes (its unresolved review threads, or a review's text when it has none; collapsed list; CodeRabbit's
review is left out while it reviews again: its "CodeRabbit" check running, or its summary comment holding its
"review in progress by coderabbit.ai" block; meanwhile the PR's Reviews row and CodeRabbit's reviewer row show the
blue running spinner as their icon), Merge
conflicts, and Failing checks (the failed checks; collapsed list). Checkboxes are the theme's foreground when ticked. A group's checkbox ticks or unticks all its
items (a dash when some are). An outline Fix button (wrench, no count) under them queues the ticked items in the agent's chat (the PR tab's own Fix
prompts) and marks the last `submit`, so the chat sends them at once.

**github-pr** (`mods/github-pr`, tab "Pull Request", "Pull Requests" with none or more than one): the agent's branch's open pull request, from `gh pr list --head`
and one GraphQL query per PR (`data.js`, cached per folder and branch; refetched only when `pr-checks.js`'s poller sees one of its PRs change (shared `agents-sidebar.pr-revs`), after a change made in the tab, and once a session; shows "GitHub rate limit reached, resumes at HH:MM" while limited).
Summary lines under "Pull Request": `#n` (dim, in the icon's place) + title (click: the PR tab; GitHub icon: the
browser), then indented 8px: the repo (`book-marked.svg`, owner/name; only when some PR shown isn't from the
space's repo, and then on every PR), status (an
indicator, first that applies: red ring for conflicts, approved/changes/pending arcs when changes are requested,
passed/running/failed/not-reporting arcs when checks fail, green check when ready; dropdown with Merge (merges at once
with the method the caret picks) and Auto-merge), changes, reviews, comments (review-thread and conversation
comments grouped by author, each labelled file + lines, or the start of its text; one opens in a popup), checks (required ones not reporting come from branch protection) and
conflicts (worked out locally: `git fetch origin <base>` then `git merge-tree --write-tree` against HEAD, only
when GitHub says the PR conflicts). Dropdowns are `Popover`s; a nested list replaces the menu with a back row.
In the PR tab the same rows expand in place below 560px, and from 560px are one list of every PR's rows beside a
single pane with the selected row's content (headed "#n · Row" when there are several PRs); nested lists and comments then expand in place. An agent's PRs are its branch's open PRs plus ones attached to it, minus ones removed from it (a removed
branch PR isn't added back). Kept per agent terminal in `mods/github-pr/.links.json` (`{ "<terminal>": { "add":
[url], "drop": [url] } }`, git-ignored). Under each PR's rows in the PR tab, right-aligned, an outline "Unlink PR" button (`unlink.svg`) removes it. Under the PRs in the PR tab (in the Summary only while there are none), two small
buttons side by side: Create New, then Attach Existing (`link.svg`; a 480×520 dialog: a repository picker, defaulting to the
space's repo: its first terminal's folder (as Herdr names spaces), else the agent's, else the space's folder, filled from `gh api user/repos` (first 100, most recently pushed), then that repo's open
PRs with a filter; clicking one attaches it, PRs already shown are greyed. Herdr refuses `InputState.new` during
render, so the inputs are made in the dialog's init). Create New, which `hc send`s the agent a message asking it to open one (on
main/master: to branch first), then reads "Asked the agent". Agents can't change their PRs themselves yet:
Herdr has no way for a mod to give an agent tools. Merged and closed attached PRs show as such.
Needs `gh` signed in. Avatars are round, check app logos
rounded 4px (`image(...).size(n).rounded(...)` directly; a rounded parent doesn't clip an image).

**shepherdr-files** (`mods/shepherdr-files`, tab "Files", `fill`): changes-shepherdr's layout for the agent's
whole folder, without diffs. The files (`git ls-files -co --exclude-standard`, else `rg --files`) as a tree
(folders start closed) or flat list, in a `v_virtual_list`, with the same search, list / tree switch and narrow
fold; changes-shepherdr's icons. Picking one opens it in Herdr's `EditorState`, editable: ⌘S or the bar's Save
writes it with `writeTextFile` against the text it was read as, so a file changed on disk since offers Reload or
Overwrite; with no unsaved edits, a disk change reloads it (polled every 3s). Opening another file with unsaved
edits asks first. ⌘-click a name: `rg` for a line declaring it (function / class / const / def / fn / method
shapes), this file's first, and opens it there; a regex, not a language server, as Herdr has no webview for
Monaco and `exec` can't hold an LSP open. The bar's VS Code icon button (`vscode.svg`, in VS Code blue) runs `code -g file:line:col` for the person's
own VS Code and its extensions.

**changes-shepherdr** (`mods/changes-shepherdr`, tab "Changes", `fill`): the agent's changed files and the
selected one's diff. A toolbar over the files: the scope dropdown (left; its menu 4px below the trigger), and at the right end (before
the fold button) a 28px search icon button. Clicked, or ⌘K (`agents-sidebar-context-panel.find`, which also
shows the tab), it widens leftwards (`transition("width")`) over the scope trigger to the column's start as an
input (made the first time) that filters the files; Enter opens the first, Escape leaves it. With a filter set
and the box closed, the icon is `accent`. From
560px the files are a resizable column (260px) beside the diff; narrower, they sit above it, as tall as their
rows up to half the tab (then they scroll), with a fold button (`panel-top-close.svg` / `panel-top-open.svg`) that leaves only the toolbar, which then
shows the list over the diff while it has the keyboard (held open while the pointer is over it). The diff bar
has the path, counts, a VS Code icon button (`vscode.svg`; `code -g` at the first added line, not for a deleted file) and one button toggling unified and side by side (it shows `columns.svg` or `rows.svg`,
the layout it switches to); side by side pairs each run of
removed lines with the added lines after it and truncates long lines, unified scrolls sideways. Code is
highlighted by `syntax.js`, a line tokenizer picked by file extension (C-like, `#`-comment, `--`-comment and
markup families; one shared keyword list): keywords `ansi5`, strings `ansi3`, numbers and types `ansi6`, calls
and tags `ansi4`, comments `dim`. Block comments carry over lines separately for the old and new sides, and
reset at each hunk. Herdr's `Editor` highlights too, but only as a whole editor, not inside list rows. Scopes:
The default scope is "Against base" (Unstaged when there is no base). Scopes:
Unstaged, Staged, "Against default (origin/main)" (origin's HEAD, else main/master), "Against base (<base>)"
(the branch's reflog "Created from", else the recent local branch whose merge-base is fewest commits behind
HEAD, else the default), Last agent turn, then under a `border` line and a heading each, "Pull requests" (the
agent's PRs as github-pr last fetched them, from its registration's `cachedPrs`; `#n title`, with its state when
not open) and "Commits" (`<base>..HEAD`). A PR's files and diff come from `gh pr diff <url>` (so a PR attached
from another repo works), parsed per file and fetched again after 30s. Each scope is two trees for `git diff A B`: the index is `git write-tree`,
the working tree a snapshot with untracked files (a copy of the index outside `.git`, `git add -A`,
`git write-tree`), a commit is its first parent against it. The last turn: on every panel render (its `badge`
hook) a working agent whose tab's `working_since` is newer than its saved snapshot gets one, kept in
`shared("agents-sidebar.changes-turns")` (`{ "<terminal>": { root, tree, at } }`); only turns that start while
the agent's panel is open are seen. Refreshes every 3s while shown; a file's diff reloads only when its trees change.

**Files and Herdr Changes:** Herdr's shipped `files` and `changes` mods, nested in the panel with
`cx.new(ViewClass, {})` the first time their tab is shown (each panel keeps its own copy, which follows the
focused pane's folder as it does in Herdr's layouts). A mod can import only its own files, so the panel copies
each one's `main.js` (a single file importing only `gpui-kit`, `gpui-base` and `herdr`) into its own folder as
`herdr-files.js` / `herdr-changes.js` (git-ignored) with `readTextFile` / `writeTextFile`, rewriting it when
Herdr's differs, then `import()`s it. A Herdr update shows once the panel mod reloads.

**Choosing tabs:** the palette's "Context panel: choose tabs" (`mod.open { name: "agents-sidebar-context-panel" }`,
a 440×420 dialog like opens-in's) reads every `mods/*/mod.json` for `context-panel` and lists Summary (built
in, always on), Files and Herdr Changes ("From Herdr") and each tab mod, each with a switch and a drag grip. New mods start on; the list and order are
`shared("agents-sidebar.context-panel-tabs")` (`[{ id, title, on }]`). A turned-off mod adds neither its tab nor
its Summary lines. A mod's code only runs once a copy of it is shown, so the panel (when it opens) and the
dialog (when it opens, or a mod is switched on) open each enabled mod that hasn't registered, or whose
`main.js` changed, in a 1px frameless window (`props["context-panel"] = "load"`; the mod draws an empty
`div()` there), closed 500ms later, then bump `agents-sidebar.context-panel-loaded` so every panel redraws. There's
no background scan: a new tab mod appears once the dialog has been opened, and an edited one reloads when
the dialog or a new panel opens. A tab or line that throws shows its error in its own place.

## Watch out

- Herdr's dividers can't be dragged inside a window overlay, and `layout.resize` can't reach an
  overlay's blocks. The drawer's split is a drawn handle; dragging it resizes the real layout's `spaces`
  block and redraws the drawer at most every 50ms. Each redraw opens a new window on top under the other
  of two keys and closes the previous one 35ms later; the window the press began in stays open
  underneath until release, because closing it ends the drag's pointer events.
- The drag follows the pointer from the agents rail copy's `on_window_mouse_move`, which keeps seeing
  moves over overlays and through redraws. Releases come from `on_window_mouse_up`; a move with no
  button held ends a drag released outside the window.
- A row under a still pointer flashes its hover on every drawer redraw, so hover styles are off while a
  drag lasts, and a cover holds the drag cursor over each panel's rows.
- A layout block's `init` doesn't get its props: read `props()`.
- A transparent layout divider is a hole the window shows through; the drawer has no divider, and the
  agents copy starts 1px down under its own line so its rows sit where the rail's do.
- The theme's `border` color is translucent: draw edge lines as 1px elements over an opaque background,
  not as borders outside it.
- Reloading a mod loses the ids of open drawer windows; the agents panel closes leftovers on load by
  reopening each drawer key empty and closing it.
- The drawer is as wide as the last expanded width (`agents-sidebar.width`, 268px until the sidebar has
  been expanded and resized).
- ⌘B is macOS; on Linux and Windows bind `agents-sidebar-agents.collapse` yourself.

## Done when

- The window shows the title bar, the sidebar (spaces, a line, the agents with New agent last, the
  footer) and the active tab, with no tab bar or status bar.
- Only the active space's agents are listed, by priority, status on the left and archive on the right;
  archiving one removes it until it needs you.
- ⌘B or the title bar toggle switches to a 46px rail whose icons sit exactly where the expanded ones do,
  and back to the previous width.
- Dragging the sidebar edge out of the rail expands it to 160px before release; dragging it in collapses
  it once the pointer nears the rail, with labels fading both ways.
- On the rail, the pointer on the sidebar opens the drawer at once; it grows from the rail and closes when
  the pointer leaves it, with nothing showing through its edges.
- The spaces/agents line drags live in expanded, rail and drawer modes, without flicker, with a steady
  row-resize cursor and no hover flashes.
- Squeezing the spaces panel below 72px shows the dropdown; its menu ends with New orchestrated space.
- A mod with a `"sidebar"` entry in its `mod.json` gets an item in the slot within 30 seconds.
- Without shepherdr-chat installed, right-click menus and New agent still work.
