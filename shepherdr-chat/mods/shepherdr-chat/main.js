// chat (the herdr-chat mod): an agent (Pi, Claude Code, Codex) as a native chat in a Herdr tab. A `tab.new {mod: "shepherdr-chat",
// props: {chat, cwd}}` pane. It finds (or starts) the chat's herdr-chat-host in
// a herdr-core terminal whose pane sits in this tab, hidden (hostpane.js: the
// tab and the agents list show the agent's status, nothing draws the host),
// connects over TCP and renders the host's timeline. It never talks to Pi directly.
//
// Modules: connection (host life + socket), hostpane (the host's hidden pane), store (state + items), rows
// (items → timeline rows: work groups, footers, activity), timeline (own
// measured scroller), cards (rows), rich (blocks, code, diffs, output),
// composer (text, keys, the card), chrome (footer controls, statuses,
// widgets, queue, the plan strip, empty state), menus (slash/@ menus, pickers), dialogs,
// files (open in an editor), keymap (its key bindings, kept when Herdr rebuilds
// the app's keymap), debug (E2E dump).
//
// Commands (`shepherdr-chat.<c>`, also how E2E drives what a click does):
//   focus · toggle:<id> (an item, a group `g-…`, `code:…`) · click:<control>
//   · scroll:up|down · scroll:by:<dy> (the timeline by dy layout px: a wheel event of dy × the UI zoom pt) · hover:<itemId> · svghover:<itemId>:<k> (a diagram's ⤢ hint) · key:<k> · drop:<paths> · clear · type:<text>
//   · wheel:<dy> (the open menu or picker, as the mouse wheel does) · outside (a press outside it)
//   · shortcut:<action> (keys.default.json's actions, as their keys do)
//   controls: chip:model|thinking|permission, latest, send, stop, restart,
//   dialog:submit|cancel|choice:<id>|reason:<text>|other:<q>:<text>,
//   picker:<n>, picker:scope:<n> (its scope tabs: /resume's folder/all, /model's accounts), copy:<itemId>, edit:<itemId>, open:<itemId>, enlarge:<itemId>:<k> (the viewer: viewer.js, its own viewer:… commands),
//   enlarge:chip:<i>, chip-x:<i> (a composer image chip's thumbnail and ✕),
//   widget:<key>, status:hide|show:<key>, queue:edit|move|remove:<message id> (a queued row),
//   status:toggle-hidden, statuses (the +N popover), plan (opens or closes the plan strip's steps),
//   handoff:return|show|close|cancel (the hand-off banner), conflict:go|take

import { View, div } from "gpui-kit";
import { fps_monitor } from "gpui-fps";
import { v_flex, h_flex, Popup, TextareaState } from "gpui-base";
import { agents, appHome, closeOverlay, exec, hc, home, keys, nextCommand, notify, openOverlay, props, readTextFile, settings, setShared, shared, theme, updates, window as appWindow } from "herdr";
import { focused, panes, run, spaces, terminals, withHeld, withTickHeld } from "./reads.js";
import { randomBytes } from "crypto";
import * as fs from "fs/promises";
import { modPanes, readDoc } from "./place.js";
import { getDoc, hideHost, locate } from "./hostpane.js";
import { SHORTCUTS, actionName, chordOf, errors as keyErrors, keyHint, loadShortcuts, shortcuts, withKey } from "./shortcuts.js";
import { keepKeys } from "./keymap.js";
import { Connection, readConfig, readRegistry, registeredHost, runsHost, stateDir } from "./connection.js";
import { PLATFORM } from "./platform.js";
import { Store } from "./store.js";
import { Timeline } from "./timeline.js";
import { lineOf, planProgress, row, samePlan } from "./cards.js";
import { buildRows, cardLive, defaultOpen, groupCards } from "./rows.js";
import { space } from "./space.js";
import { branchChip, emptyState, footerControls, footerTier, planStrip, queueChips, queueLabels, widgetTray } from "./chrome.js";
import { openFile } from "./files.js";
import { COMMENTS, Composer, FILE_COMMENTS, rank, withComments } from "./composer.js";
const PR_LOCAL = "agents-sidebar.pr-local"; // github-pr's local threads on PR comments: thread id -> { …, replies }
const TASK_LOCAL = "project-board.task-local"; // project-board's local comments on a task's lines: id -> { task, text, replies }
const BOOKLET_LOCAL = "build-booklet.local"; // build-booklet's comments on a booklet's parts: id -> { file, where, text, replies }
import { Picker, menuView, slashItems, wheel as wheelMenu } from "./menus.js";
import { DialogCard } from "./dialogs.js";
import { Debug } from "./debug.js";
import { Updater, quiet } from "./update.js";
import { CodeView, RowView, owners } from "./codeview.js";
import { Viewer, readSvgSize } from "./viewer.js";
import { TermBar } from "./termbar.js";
import { DEFAULT_PROVIDER, MOD, PROVIDERS, PROVIDER_NAMES, alpha, darken, homeRel, icon, message, monoFont, plural, relTime, scrollHover, shortPath, spansText, skillsOf, uiScale, spinner, splitAttachments, splitReplies, taskAttachment, tildePath, typedText, unwrapHc, senderOf } from "./util.js";

const COL_MAX = 800;
const APP_READ_AFTER_ECHO = 380; // ms from seeing a label echo to just before the app's next read (beforeAppRead)
let VIEWS = 0;

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

// A model provider's name for the model picker's scope tabs: its id with the dashes
// out. The agent names its providers (two Claude Code logins are two providers, so an
// account is a tab); the mod names none of them.
const modelTab = (p) => p.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// Local edit: the footer's Worktree box (toggleWorktree).
// A new worktree of the repo `cwd` is in, on a new branch from its HEAD, in Herdr's worktree folder
// (settings.json's worktrees.directory, as Herdr's worktree mod reads it): its path. The branch is `name` (a task's,
// project-board's props.branch), with -2, -3… if it's taken, else `chat-<hex>`.
async function newWorktree(cwd, name) {
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
  if (common.code !== 0) throw new Error((common.stderr || common.stdout).trim());
  const repo = common.stdout.trim().split("/").slice(-2, -1)[0]; // the folder its .git (or a hidden .bare) sits in
  let branch = name || `chat-${randomBytes(4).toString("hex")}`;
  for (let n = 2; name && (await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd })).code === 0; n++) branch = `${name}-${n}`;
  const dir = worktreesDir();
  const path = `${dir}/${repo}/${branch}`;
  const r = await exec("git", ["worktree", "add", "-b", branch, path, "HEAD"], { cwd, timeout: 600_000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  return path;
}

// Local edit: a worktree on an existing branch (a PR's head: agents-sidebar-search's props.checkout), fetched from
// origin first, in the same folder newWorktree would use. A branch already checked out somewhere (the repo's own
// folder included) isn't checked out twice: that folder is used.
async function checkoutWorktree(cwd, branch) {
  const list = await exec("git", ["worktree", "list", "--porcelain"], { cwd });
  if (list.code !== 0) throw new Error((list.stderr || list.stdout).trim());
  const at = list.stdout.split(/\n\n/).find((b) => b.split("\n").includes(`branch refs/heads/${branch}`));
  if (at) return at.split("\n")[0].replace(/^worktree /, "");
  const fetched = await exec("git", ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd, timeout: 120_000 });
  const local = (await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd })).code === 0;
  if (fetched.code !== 0 && !local) throw new Error(`couldn't fetch ${branch} from origin: ${(fetched.stderr || fetched.stdout).trim()}`);
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
  if (common.code !== 0) throw new Error((common.stderr || common.stdout).trim());
  const repo = common.stdout.trim().split("/").slice(-2, -1)[0];
  const dir = worktreesDir();
  const path = `${dir}/${repo}/${branch}`;
  const r = await exec("git", ["worktree", "add", ...(local ? [path, branch] : ["--track", "-b", branch, path, `origin/${branch}`])], { cwd, timeout: 600_000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  return path;
}

const worktreesDir = () => String(settings()?.worktrees?.directory ?? "~/.herdr/worktrees").replace(/^~(?=\/|$)/, home()).replace(/\/+$/, "");

// Local edit: a worktree newWorktree or checkoutWorktree made (<worktrees>/<repo>/<branch>) and archiving removed, back
// on its branch (checkoutWorktree: the local one, else origin's). The repo: a space's folder (the chat's own first)
// whose repo has that name.
async function restoreWorktree(gone, spaceId) {
  const dir = worktreesDir();
  const [repo, ...branch] = gone.startsWith(`${dir}/`) ? gone.slice(dir.length + 1).split("/") : [];
  if (!branch.length) throw new Error(`${gone} isn't a worktree a chat made, so there's no branch to restore it from.`);
  const dirs = shared("space.dirs") ?? {};
  const local = spaces().filter((s) => !s.machine);
  const folders = new Set([local.find((s) => s.id === spaceId), ...local].filter(Boolean).map((s) => dirs[s.id] || s.folder).filter(Boolean));
  for (const f of folders) {
    const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: f }).catch(() => null);
    if (common?.code === 0 && common.stdout.trim().split("/").slice(-2, -1)[0] === repo) return checkoutWorktree(f, branch.join("/"));
  }
  throw new Error(`No space's folder is in the ${repo} repo.`);
}

// Local edit: /fork's carry-over. Everything uncommitted in `src` (staged, unstaged, deletions and untracked files
// git doesn't ignore) applied to the worktree `dst` as uncommitted changes. A throwaway index keeps src's own as it was.
async function copyChanges(src, dst) {
  const diff = await exec("sh", ["-c", 'set -e; i="$(git rev-parse --absolute-git-dir)/fork-index"; cp "$(git rev-parse --git-path index)" "$i"; GIT_INDEX_FILE="$i" git add -A; GIT_INDEX_FILE="$i" git diff --cached --binary HEAD; rm -f "$i"'], { cwd: src, timeout: 120_000 });
  if (diff.code !== 0) throw new Error((diff.stderr || diff.stdout).trim());
  if (!diff.stdout.trim()) return false;
  const gitDir = (await exec("git", ["rev-parse", "--absolute-git-dir"], { cwd: dst })).stdout.trim();
  const file = `${gitDir}/fork.patch`;
  await fs.writeFile(file, diff.stdout);
  const r = await exec("git", ["apply", "--binary", "--whitespace=nowarn", file], { cwd: dst, timeout: 120_000 });
  await fs.rm(file, { force: true });
  if (r.code !== 0) throw new Error(`couldn't carry the changes over: ${(r.stderr || r.stdout).trim()}`);
  return true;
}

// Local edit: what earlier hosts said, per agent, so a held chat (Connection.hold) can show and pick a model, thinking
// level and mode, and list commands, before its host exists: {caps, models, defaults: {model, thinking,
// permissionMode} (a new session's, as a new chat's host first reported them), last: {model, thinking, permissionMode,
// worktree} (what the last launched chat started with, a fallback for a space with none of its own), spaces: {space id:
// last} (the same, per space, which a new chat in that space starts on, under the space's own "space.defaults"), commands: {folder: [...]}}.
// A file, not localStorage: that's per chat (a mod's views share it only with the same props).
const PREFILL_FOLDERS = 8;
const PICK_OPS = ["set_model", "set_thinking", "set_permission_mode"];
// tab → marks that tab's chat's turn seen; shared by every mod (one JS runtime), so the context panel can call it.
const SESSION_TOUCHED = (globalThis[Symbol.for("shepherdr.sessionTouched")] ??= new Map());
const prefillPath = () => `${stateDir()}/prefill.json`;

async function loadPrefill() {
  try {
    return JSON.parse(await fs.readFile(prefillPath(), "utf8")) ?? {};
  } catch {
    return {};
  }
}

// Read, change, write, one at a time (module code is shared by the mod's copies, so this queue is every chat's).
let prefillWrites = Promise.resolve();
function rememberPrefill(provider, fn) {
  prefillWrites = prefillWrites.then(async () => {
    const all = await loadPrefill();
    const mine = (all[provider] ??= {});
    fn(mine);
    const folders = Object.keys(mine.commands ?? {});
    for (const f of folders.slice(0, Math.max(0, folders.length - PREFILL_FOLDERS))) delete mine.commands[f];
    const live = new Set(spaces().map((sp) => sp.id));
    for (const id of Object.keys(mine.spaces ?? {})) if (!live.has(id)) delete mine.spaces[id]; // closed spaces
    await fs.writeFile(prefillPath(), JSON.stringify(all));
  }).catch(() => {});
}

// Local edit: a held chat's unsent text, per folder ({folder: text}), so a new chat there opens with it. Each new chat
// is a new chat id, so the folder is the key; a project-board task's chat keys it by the task (task:<key>) instead,
// kept apart from the folder's until it's sent. A send clears its key. Read, change, write, one at a time (every chat's queue, as rememberPrefill).
// Local edit: each chat's booklet cards (/build-booklet), {chat: [{id, ts}]}: local timeline items, drawn by build-booklet.
const cardsPath = () => `${stateDir()}/booklet-cards.json`;
const loadCards = () => fs.readFile(cardsPath(), "utf8").then((s) => JSON.parse(s) ?? {}).catch(() => ({}));
let cardWrites = Promise.resolve();
function saveCards(chat, list) {
  cardWrites = cardWrites.then(async () => { const d = await loadCards(); d[chat] = list; await fs.writeFile(cardsPath(), JSON.stringify(d)); }).catch(() => {});
}

const draftsPath = () => `${stateDir()}/drafts.json`;
const loadDrafts = () => fs.readFile(draftsPath(), "utf8").then((s) => JSON.parse(s) ?? {}).catch(() => ({}));
let draftWrites = Promise.resolve();
function saveDraft(folder, text) {
  draftWrites = draftWrites.then(async () => {
    const d = await loadDrafts();
    if (text.trim()) d[folder] = text;
    else delete d[folder];
    await fs.writeFile(draftsPath(), JSON.stringify(d));
  }).catch(() => {});
}

// The @ menu's files for a held chat: git's tracked and untracked (not ignored) files whose path has the query,
// those whose name starts with it first. Null if git fails. The listing is reused for 30 s.
async function searchFiles(v, query, limit = 50) {
  if (!v.fileList || Date.now() - v.fileList.at > 30000 || v.fileList.cwd !== v.cwd) {
    const r = await exec("git", ["ls-files", "-co", "--exclude-standard"], { cwd: v.cwd });
    if (r.code !== 0) return null;
    v.fileList = { at: Date.now(), cwd: v.cwd, files: r.stdout.split("\n").filter(Boolean) };
  }
  const q = String(query ?? "").toLowerCase();
  const rank = (f) => {
    const name = f.slice(f.lastIndexOf("/") + 1).toLowerCase();
    return name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2;
  };
  const hits = v.fileList.files.filter((f) => f.toLowerCase().includes(q));
  return { files: hits.sort((a, b) => rank(a) - rank(b) || a.length - b.length).slice(0, limit) };
}

// The clipboard's image as a PNG in the chat's attachments folder (where its host keeps them), for a held chat on
// macOS, as the host does it there. {path: null}: no image.
async function clipboardPng(chat) {
  const dir = `${stateDir()}/attachments/${chat}`;
  const path = `${dir}/${Date.now()}-${randomBytes(3).toString("hex")}-paste.png`;
  await exec("mkdir", ["-p", dir]);
  // A PNG on the clipboard (screenshots, browsers) written as it is by JXA, ~0.05 s; AppleScript's coercion (~0.7 s)
  // only for other types. The host does the same (host.patch).
  const jxa = 'function run(a){ObjC.import("AppKit");const d=$.NSPasteboard.generalPasteboard.dataForType("public.png");return !d.isNil()&&d.writeToFileAtomically(a[0],true)?"ok":""}';
  const r = await exec("osascript", ["-l", "JavaScript", "-e", jxa, path], { timeout: 10000 });
  if (r.code === 0 && r.stdout.trim() === "ok") return { path };
  const script = ["set png to (the clipboard as «class PNGf»)", `set f to open for access (POSIX file ${JSON.stringify(path)}) with write permission`,
    "set eof f to 0", "write png to f", "close access f"];
  await exec("osascript", script.flatMap((l) => ["-e", l]), { timeout: 10000 });
  return { path: (await exec("test", ["-s", path])).code === 0 ? path : null };
}

export default class HerdrChat extends View {
  init(_props, cx) {
    // Local edit: nested in another mod's view (cx.new(HerdrChat, { embedded: true, … })), its props are these.
    const p = _props?.embedded ? _props : props() ?? {};
    if (p.viewer) {
      // An enlarged image or diagram, opened by a chat as an overlay (viewer.js: zoom and pan).
      this.viewer = new Viewer(p.viewer, cx);
      return;
    }
    if (p.linkMenu) {
      // A link's right-click menu, opened by prose() (rich.js).
      this.linkMenu = p.linkMenu;
      return;
    }
    if (p.termbar) {
      // The bar over an agent's terminal a chat opened in a dialog (termbar.js).
      this.termbar = new TermBar(p.termbar, cx);
      return;
    }
    this.chat = p.chat ?? "c-unknown";
    this.bookletCards = [];
    cx.spawn(async (cx) => { const d = await loadCards(); this.bookletCards = [...(d[this.chat] ?? []), ...this.bookletCards]; cx.notify(); });
    // A sub-agent's chat (docs/dev/research/subagent-chat.md): its host is another agent's child, started
    // with `hc run` (bin/herdr-chat-subagent), and is the parent's to end. This view never starts, kills,
    // restarts, hides or moves it. `peek`: the chat as the agents list's peek dialog (no place, no
    // layout writes); `subagent`: the chat in a tab of its own (Open as tab), the host left paneless.
    this.sub = p.peek || p.subagent || null;
    this.peekMode = Boolean(p.peek);
    // Local edit: `embedded`: a sub-agent's chat drawn inside another mod (the context panel's Sub-agents tab,
    // subagents-shepherdr), with `subagent`. Like the peek, it has no pane of its own (no place, no layout
    // writes); it takes no commands either (nextCommand would take the hosting mod's).
    this.embedded = Boolean(p.embedded);
    // Local edit: a side chat (subagents-shepherdr's side.js): read-only, so its permission mode is fixed.
    this.side = Boolean(p.side);
    // Local edit: a read-only chat (project-board's drafting agent: its agentArgs keep it off the code in any mode):
    // it starts in its own mode rather than the last chat's, and it never makes a worktree.
    this.readOnly = Boolean(p.readOnly);
    // Local edit: an archived chat's preview (agents-sidebar-agents' Archived agents tab, embedded): its composer is
    // a button, { label, restore() }, that brings the chat back.
    this.preview = p.preview ?? null;
    this.provider = p.provider ?? null; // an id of PROVIDERS; null: the registry's, else DEFAULT_PROVIDER
    this.cwd = p.cwd || null;
    this.store = new Store();
    this.timeline = new Timeline("herdr-chat-timeline", uiScale);
    this.expanded = new Set();
    this.full = new Map();
    this.dialog = new DialogCard((cx) => { this.debug?.mark(); cx?.notify(); }, () => this.composer.focus());
    this.picker = null;
    this.handoff = null;
    this.transcript = false;
    this.flashText = null;
    this.ops = [];
    this.logLines = [];
    this.loadingOlder = false;
    this.editorAcked = null;
    this.hover = null; // the message under the pointer (its action row shows)
    this.copiedAt = new Map(); // copy button id → when (✓ for 1.5 s)
    this.groups = new Map(); // work group id → open (the person's choice)
    this.groupAnims = new Map(); // work group id → {target, step, h} while it slides
    this.groupH = new Map(); // work group id → its cards' natural height (layout px)
    this.codeViews = new Map();
    this.codeSel = new Map(); // code block key → its CodeView (codeview.js registers itself): the E2E's shepherdr-chat.codesel // "<item>:<block>" → {entity, props}: finished code blocks (codeview.js)
    this.uid = `v${++VIEWS}`;
    owners.set(this.uid, this);
    this.svgSizes = new Map(); // image path → {w, h} | null (loading)
    this.thumbsSeen = null; // debug only: image path → [[ms, w, h]…], the boxes its thumbnail was drawn at
    this.widthPt = 0; // the chat's width as reported (window pt); `width` is in layout px
    this.homeDir = home();
    this.prefs = loadPrefs();
    this.place = null; // {pane, tab, space}: this chat's own pane, from the layout document (place.js)
    this.placeFrom = null; // "doc" | "guess" (no document to read)
    this.hide = null; // the host's pane in the layout document: {terminal, pane, hidden, …} (keepHostHidden)
    this.fallback = null; // {terminal, reason, at}: the hidden flag can't be written, the pane is 0 px instead
    this.debug = new Debug(cx, this.peekMode ? `${this.chat}.peek` : this.chat, () => this.dump(), () => {
      this.timeline.trace(this.debug);
      this.thumbsSeen = this.debug.trace();
    });
    // Retained timeline rows (rowEl): row id → {entity, key, used}; rows drawn inline last render whose
    // view is missing or stale (id → key), made or updated off render (syncRows).
    this.rowViews = new Map();
    this.rowStale = new Map();
    this.serials = new WeakMap(); // store item → a number: items are replaced, never changed, on update
    // A retained row's handlers get the row's cx, so its notify redraws only the row: wake() redraws the chat too,
    // from this task (a task's cx belongs to the view that started it).
    cx.spawn(async (cx) => { for (;;) { await new Promise((r) => (this.wakeUp = r)); cx.notify(); } });
    if (!this.peekMode && !this.embedded) this.lookupPlace(cx);
    // Chat-scoped shortcuts (shortcuts.js): defaults, then the person's keys.json; then the
    // chat's bindings in the app's keymap, kept there when Herdr rebuilds it (keymap.js).
    cx.spawn(async (cx) => {
      await loadShortcuts();
      keepKeys(cx);
      this.keysReady = true;
      this.debug.mark();
      cx.notify();
    });
    this.composer = new Composer(cx, {
      placeholder: `Message ${PROVIDER_NAMES[this.provider ?? DEFAULT_PROVIDER] ?? "the agent"}…`,
      onChange: (cx) => { this.updateMenu(cx); this.debug.mark(); cx.notify(); },
      onPasteOther: (cx) => this.pasteImage(cx),
      // req logs a failure. An older host has no detach_image: its chips aren't the chat's copies.
      onRemoveChip: (ch) => ch.path && this.req("detach_image", { path: ch.path }).catch(() => {}),
      skills: () => this.commandList().filter((c) => c.source === "skill").map((c) => ({ command: c.name, name: c.name.replace(/^skill:/, "") })),
    });
    // Typed in but not sent (project-board's startAgent). Its draft is the task's (draftKey), not the folder's.
    this.seeded = Boolean(p.text || p.attach?.length);
    // Attachments it starts with, queued but not sent (project-board's startAgent: the task as a card).
    this.seedAttach = p.attach ?? [];
    this.task = p.task ?? null;
    // Local edit: a board-free discovery agent (agents-sidebar-agents' New discovery agent): its spec file. Its stage,
    // from discovery.sh status (<spec>.status), drives the Discovery Mode box, as a task's draft-status does.
    this.discovery = p.discovery ?? null;
    this.branch = p.branch ?? null; // the task's worktree branch, if the Worktree box is on
    this.checkout = p.checkout ?? null; // local edit: an existing branch for the worktree instead (checkoutWorktree)
    this.seedText = p.text ?? "";
    if (p.text) this.composer.set(p.text);
    // What's on file already: renderChat saves only an edit. A sent chat reopened is held until its registry entry is
    // read (Connection.once), so saving what it opened with would bring back a draft that was sent.
    this.savedDraft = p.text ?? "";
    // A new chat: until its first message it shows as having no agent, even once its host is up (unsent()).
    this.fresh = !p.session && !p.afterPid && !this.sub && !p.forkFrom;
    this.conn = new Connection({
      chat: this.chat,
      cwd: this.cwd ?? home(),
      session: p.session ?? null,
      // Local edit: a /fork's new agent starts as a fork of its parent's session (forkAgent).
      fork: p.forkFrom ? { from: p.forkFrom, at: p.forkAt ?? null, of: p.forkOf ?? null } : null,
      provider: this.provider,
      hostEnv: p.hostEnv ?? null,
      agentArgs: Array.isArray(p.agentArgs) ? p.agentArgs : null, // local edit: extra agent arguments (connection.js)
      // Continue as chat on a top-level Pi TUI (shepherdr-new-chat's continueInPlace): its pid, model and thinking.
      handOver: p.afterPid ? { pid: p.afterPid, model: p.model ?? null, thinking: p.thinking ?? null } : null,
      // Local edit: a new chat's host waits for its first message (launch).
      hold: this.fresh,
      attachOnly: Boolean(this.sub),
      place: () => this.findPlace(),
      onRecord: (rec, cx) => this.onRecord(rec, cx),
      onFlush: (cx) => { this.debug.mark(); cx.notify(); },
      onChange: (cx) => { this.debug.mark(); cx.notify(); },
      log: (m) => this.log(m),
    });
    if (!this.cwd) this.cwd = p.cwd ?? null;
    // Local edit: until the first message (launch), the box's choice, what's been picked (op → args, as for the
    // host), and what earlier hosts said (this.pre, loadPrefill) in the store's place. worktreeOf: the folder launch left.
    this.worktreeWanted = Boolean(this.checkout);
    this.worktreeOf = null;
    this.picks = {};
    this.pre = null;
    // Messages sent while launch starts the host, shown in the timeline until the agent has them (renderChat).
    this.pendingSends = [];
    if (this.conn.hold) cx.spawn(async (cx) => {
      this.pre = (await loadPrefill())[this.provider ?? DEFAULT_PROVIDER] ?? {};
      if (!this.conn.hold) return;
      // The last launch's choices are shown and, as picks, applied by launch (the host starts on its own defaults).
      // The space's own defaults (Manage spaces' Edit form, shared "space.defaults") win over what it last used.
      const own = Object.fromEntries(Object.entries(shared("space.defaults")?.[this.spaceId()] ?? {}).filter(([, x]) => x != null));
      const { worktree, ...last } = { ...(this.pre.spaces?.[this.spaceId()] ?? this.pre.last), ...own };
      const seed = {};
      if (last.model?.id) seed.set_model = { provider: last.model.provider, modelId: last.model.id };
      if (last.thinking) seed.set_thinking = { level: last.thinking };
      if (last.permissionMode && !this.readOnly) seed.set_permission_mode = { mode: last.permissionMode };
      this.picks = { ...seed, ...this.picks };
      if (worktree != null && !this.readOnly && !this.checkout) this.worktreeWanted = worktree;
      const chosen = Object.fromEntries(Object.entries(last).filter(([, x]) => x != null));
      this.store.state = { ...this.store.state, capabilities: this.pre.caps ?? null, commands: this.pre.commands?.[this.cwd] ?? [], ...this.pre.defaults, ...chosen };
      this.debug.mark();
      cx.notify();
    });
    // Local edit: the folder's unsent draft (saveDraft), unless something's typed already.
    if (this.conn.hold) cx.spawn(async (cx) => {
      const draft = (await loadDrafts())[this.draftKey()];
      if (!draft || !this.conn.hold || this.composer.value !== (p.text ?? "") || await readRegistry(this.chat)) return;
      this.savedDraft = draft;
      this.draftAt = this.draftKey();
      this.composer.set(draft);
      this.debug.mark();
      cx.notify();
    });
    // The Worktree box shows only in a git repo (worktreeBox).
    if (this.cwd && !this.sub) cx.spawn(async (cx) => { this.inRepo = (await exec("git", ["rev-parse", "--git-dir"], { cwd: this.cwd })).code === 0; cx.notify(); });
    this.updater = new Updater({ sub: Boolean(this.sub), log: (m) => this.log(m) }); // a host older than the install (update.js)
    cx.spawn(async (cx) => { await this.updater.load(); this.debug.mark(); cx.notify(); });
    this.conn.start(cx);
    if (!this.embedded) this.commands(cx);
    // Data, not animation: where the host pane is, a TUI that finished, a
    // dialog's countdown. Cheap when nothing changed (no notify).
    cx.timer.every(400, (cx) => this.tick(cx));
    this.composer.focus();
    cx.timer.after(400, () => this.composer.focus());
    // The right-click menu's Open as a chat tab (shepherdr-chat-menu): straight on to the tab.
    if (this.peekMode && p.then === "tab") this.openAsTab(cx);
  }

  draftKey() {
    if (this.task) return `task:${this.task}`;
    return this.seeded ? `chat:${this.chat}` : this.cwd ?? home();
  }

  log(m) {
    this.logLines.push(`${new Date().toISOString().slice(11, 23)} ${m}`);
    if (this.logLines.length > 60) this.logLines.shift();
    this.debug?.mark();
  }

  flash(text, cx) {
    this.flashText = text ? { text, at: Date.now() } : null;
    this.debug.mark();
    cx?.notify();
  }

  // ---- where this chat lives ---------------------------------------------------

  // This chat's space: its place, else the focused one (a new chat's tab opens focused, before its place is known).
  spaceId() {
    return this.findPlace()?.space ?? focused()?.space ?? null;
  }

  // This chat's pane, tab and space, or null until known. Never guessed from
  // focus (feedback row 12): lookupPlace() reads it from the layout document.
  findPlace() {
    if (!this.place) return null;
    const p = panes().find((x) => x.pane === this.place.pane);
    if (!p) {
      this.log(`place lost: pane ${this.place.pane} is gone`);
      this.place = null;
      this.placeFrom = null;
      return null;
    }
    // The pane moved to another tab, or its tab to another space (spinout.js): each keeps its id. Local edit: the space
    // too, or the host is labeled for the space it left (keepHostHidden) and agent.mjs starts agents there.
    const space = spaces().find((sp) => sp.tabs.some((x) => x.id === p.tab))?.id ?? this.place.space;
    if (p.tab !== this.place.tab || space !== this.place.space) {
      this.place.tab = p.tab;
      this.place.space = space;
    }
    return this.place;
  }

  // Ask the core's layout document which pane has this chat's props. The
  // document may lag a new tab by a moment: tick() asks again until it knows.
  lookupPlace(cx) {
    if (this.placeLooking || Date.now() - (this.placeTried ?? 0) < 600) return;
    if (this.place && this.findPlace()) return;
    this.placeLooking = true;
    this.placeTried = Date.now();
    cx.spawn(async (cx) => {
      try {
        const doc = await readDoc();
        this.docPanes = modPanes(doc, MOD);
        this.docAt = Date.now();
        const live = this.docPanes.filter((x) => x.props?.chat === this.chat).find((x) => panes().some((p) => p.pane === x.pane));
        if (live) {
          this.place = { pane: live.pane, tab: live.tab, space: live.space };
          this.placeFrom = "doc";
          this.log(`place: pane ${live.pane} in tab ${live.tab} (layout document)`);
          this.publishStarted(); // now, not next tick: New agent's selected state and the tab strip wait on it
        } else this.placeMisses = (this.placeMisses ?? 0) + 1;
      } catch (e) {
        this.placeError = message(e);
        this.placeErrors = (this.placeErrors ?? 0) + 1;
        if (this.placeErrors === 1) this.log(`layout document: ${this.placeError}`);
        if (this.placeErrors >= 3 && !this.place) this.guessPlace();
      } finally {
        this.placeLooking = false;
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // No layout document (no hc on PATH?): the host's tab label, else the only chat pane.
  guessPlace() {
    const mine = panes().filter((p) => p.mod === MOD);
    const hostTab = this.conn.hostTerminal()?.labels?.["herdr.tab"];
    const pane = (hostTab && mine.find((p) => p.tab === hostTab)) || (mine.length === 1 ? mine[0] : null);
    if (!pane || String(pane.tab).includes("/")) return;
    const space = spaces().find((sp) => sp.tabs.some((x) => x.id === pane.tab))?.id;
    if (!space) return;
    this.place = { pane: pane.pane, tab: pane.tab, space };
    this.placeFrom = "guess";
    this.log(`place guessed: pane ${pane.pane} (${this.placeError})`);
  }

  // What the chat is called: the session's name, an extension's title, else
  // the first thing the person asked (trimmed), else "New chat".
  displayName() {
    const s = this.store.state;
    if (s.sessionName) return s.sessionName;
    if (s.title) return s.title;
    // Local edit: a held chat's first message waits in pendingSends while launch runs: name the tab from it now.
    const first = this.store.items.find((it) => it.kind === "user" && (it.text?.trim() || skillsOf(it).length))
      ?? this.pendingSends.find((it) => it.text?.trim());
    if (first) {
      const att = splitAttachments(first.text);
      const own = att.text.trim() || [...att.fixes, ...att.comments][0]?.label || "";
      const line = (own.trim() ? own : typedText(first)).replace(/<hc [^>]*>|<\/hc>/g, "").trim().split("\n")[0].replace(/\s+/g, " ");
      return line.length > 120 ? line.slice(0, 119).trimEnd() + "…" : line;
    }
    return "New chat";
  }

  // The Herdr tab follows the chat's name while nobody renamed it: only when
  // it's still the agent's id (the launcher's) or the name we gave it last.
  renameTab() {
    const me = this.myPane();
    const name = this.displayName();
    if (!me || name === "New chat") return;
    const tab = spaces().flatMap((sp) => sp.tabs).find((t) => t.id === me.tab);
    if (!tab) return;
    // Local edit: a shorter cut of this name (what earlier builds gave it) is ours too.
    const cut = tab.name.endsWith("…") && name.startsWith(tab.name.slice(0, -1).trimEnd());
    // The launcher names it after the agent; New discovery agent names it "Discovery".
    const ours = tab.name === name || PROVIDERS.includes(tab.name) || (this.discovery && tab.name === "Discovery") || tab.name === this.tabName || !tab.named || cut;
    // Local edit: tabs someone (the person or an agent) renamed, in shared "chat.named-tabs", tab id -> true, so the
    // agents sidebar shows that name rather than its Haiku title.
    const named = shared("chat.named-tabs") ?? {};
    if (!ours !== Boolean(named[tab.id])) {
      const { [tab.id]: _, ...rest } = named;
      setShared("chat.named-tabs", ours ? rest : { ...rest, [tab.id]: true });
    }
    if (!ours || tab.name === name) return;
    // Local edit: the whole name; the sidebar truncates to its width (no tab pills here).
    const short = name;
    if (tab.name === short) return;
    this.tabName = short;
    run("tab.rename", { id: me.tab, name: short });
  }

  // Local edit: this chat's folder (its worktree once launch makes one) in shared "chat.dirs" by pane id, for the
  // files and changes panels: a mod pane has no cwd of its own. Entries for closed panes drop on the next write.
  publishDir() {
    const me = this.myPane(), dirs = shared("chat.dirs") ?? {};
    if (!me || !this.cwd || dirs[me.pane] === this.cwd) return;
    const live = new Set(panes().map((p) => p.pane));
    setShared("chat.dirs", { ...Object.fromEntries(Object.entries(dirs).filter(([pane]) => live.has(pane))), [me.pane]: this.cwd });
  }

  // Local edit: a sub-agent's chat tab in shared "chat.subs", pane id -> the sub-agent's terminal: its host has no
  // pane, so the context panel finds the agent (folder, branch) through this. Entries for closed panes drop on the next write.
  publishSub() {
    const me = this.myPane(), subs = shared("chat.subs") ?? {};
    if (!me || subs[me.pane] === this.sub) return;
    const live = new Set(panes().map((p) => p.pane));
    setShared("chat.subs", { ...Object.fromEntries(Object.entries(subs).filter(([pane]) => live.has(pane))), [me.pane]: this.sub });
  }

  // Local edit: chats past their first message (or never held) in shared "chat.started", pane id → provider. The
  // agents sidebar lists only these until their agent shows, with the provider's icon: a chat that hasn't reported
  // yet gets no row to lose.
  // Entries for closed panes drop on the next write.
  // Local edit: each chat's model and thinking level in shared "chat.models", its host's terminal -> {model, thinking}:
  // a side chat (subagents-shepherdr) starts on its orchestrator's (matchOrchestrator). Hosts that are gone drop on the next write.
  publishModel() {
    const host = this.conn.hostTerminal()?.address, s = this.store.state;
    if (!host || !s.model?.id) return;
    const entry = { model: { provider: s.model.provider, id: s.model.id }, thinking: s.thinking ?? null };
    const all = shared("chat.models") ?? {};
    if (JSON.stringify(all[host]) === JSON.stringify(entry)) return;
    const live = new Set(terminals().filter((t) => t.state === "live").map((t) => t.address));
    setShared("chat.models", { ...Object.fromEntries(Object.entries(all).filter(([a]) => live.has(a))), [host]: entry });
  }

  // Local edit: a side chat takes its orchestrator's model and thinking level once, when it first connects (its host
  // starts on Claude Code's defaults; the fork copies the conversation, not those). Later picks are the person's.
  matchOrchestrator(cx) {
    if (this.matched || this.conn.status !== "connected" || !this.store.loaded) return;
    const main = this.subTerm()?.labels?.["shepherdr.side-of"];
    const want = main && shared("chat.models")?.[main];
    this.matched = true;
    if (!want) return;
    const s = this.store.state;
    if (want.model && s.model?.id !== want.model.id) this.fire("set_model", { provider: want.model.provider, modelId: want.model.id }, cx);
    if (want.thinking && s.thinking !== want.thinking) this.fire("set_thinking", { level: want.thinking }, cx);
  }

  publishStarted() {
    const me = this.myPane(), started = shared("chat.started") ?? {}, provider = this.provider ?? DEFAULT_PROVIDER;
    if (!me) return;
    const live = new Set(panes().map((p) => p.pane));
    const keep = (map) => Object.fromEntries(Object.entries(map).filter(([pane]) => live.has(pane) && pane !== me.pane));
    // Shared "chat.unsent": new chats with nothing sent yet. The agents list, tab strip and project board treat a tab
    // with one as having no agent, though a request launch can't answer offline may have started its host already.
    // Each entry is { provider, task }: New agent reuses the space's plain (task-less) one for the same provider.
    const unsent = this.unsent(), was = shared("chat.unsent") ?? {};
    const entry = unsent ? { provider, task: this.task, ...(this.discovery ? { discovery: true } : {}) } : undefined;
    if (JSON.stringify(entry) !== JSON.stringify(was[me.pane])) setShared("chat.unsent", { ...keep(was), ...(entry ? { [me.pane]: entry } : {}) });
    // Shared "chat.launching": chats whose first message hasn't reached the agent yet (its worktree and host starting).
    // The project board shows their agent as starting meanwhile, though its host may already report idle.
    const launching = Boolean(this.launching || this.pendingSends.length), wasL = shared("chat.launching") ?? {};
    if (launching !== Boolean(wasL[me.pane])) setShared("chat.launching", { ...keep(wasL), ...(launching ? { [me.pane]: true } : {}) });
    if (unsent || started[me.pane] === provider || (this.conn.hold && !this.launching)) return;
    setShared("chat.started", { ...keep(started), [me.pane]: provider });
  }

  // An unsent chat you've left for another tab in its space closes (switching spaces doesn't count), so New agent's chats don't pile up as hidden tabs (New agent reuses one
  // still open). Typed text survives as the draft while held (renderChat); with a host up, or attachments, it stays.
  closeIfLeft(me, shown) {
    if (shown) return void (this.wasShown = true);
    if (!this.wasShown || !me || !this.unsent() || this.launching || this.pendingSends.length) return;
    if (this.composer.chips.length || (!this.conn.hold && this.composer.value.trim())) return;
    const space = spaces().find((sp) => sp.tabs.some((t) => t.id === me.tab));
    if (!space?.active) return; // another space shown: coming back should find it still open
    const tabs = space.tabs;
    if (tabs.filter((t) => !t.settled).length < 2) return; // the space's last tab: closing it closes the space
    this.wasShown = false;
    run("tab.close", { id: me.tab, confirmed: true });
  }

  unsent() {
    return this.fresh && !this.sentAny();
  }

  // Anything sent, pending or delivered. Sticky once the agent has it: the store holds only the latest page of a long
  // chat, so its first user message can drop out of items, which brought a task's seed text back into the composer.
  sentAny() {
    this.delivered ||= this.store.hasOlder || this.store.items.some((it) => it.kind === "user");
    return this.delivered || this.pendingSends.length > 0;
  }

  myPane() {
    return this.place ? panes().find((p) => p.pane === this.place.pane) ?? null : null;
  }

  // A sent attachment's button: it where it came from in this agent's context panel. A code comment in Changes; a
  // check or PR comment in the PR tab (github-pr's reveal); a task or booklet comment, their tab. Else its URL.
  revealAttachment(a, cx) {
    const me = this.myPane(), reg = globalThis.contextPanel ?? {};
    if (!a.prompt) return reg["changes-shepherdr"]?.revealComment?.(me?.tab, a);
    // The panel's agent: the tab's terminal pane (the chat's own pane has none).
    const term = me && panes().find((p) => p.tab === me.tab && p.terminal)?.terminal;
    // A task card: the panel's Task tab shows only this agent's own task; another opens in Notion.
    if (a.kind === "task") {
      const key = /^\S+/.exec(a.label)?.[0];
      const mine = this.task ?? /^[A-Z][A-Z0-9]*-\d+\b/.exec(this.displayName())?.[0];
      if (key !== mine || !term || !reg["project-board"]) return a.url && cx.open_url(a.url);
    }
    const tab = a.kind === "task-comment" || a.kind === "task" ? "project-board" : a.kind === "booklet-comment" ? "build-booklet" : null;
    if (tab && term && reg[tab]) {
      setShared("agents-sidebar.changes-goto", { agent: term, tab, at: Date.now() });
      return globalThis.contextPanelShow?.(me.tab);
    }
    if (!tab && term && reg["github-pr"]?.reveal?.(term, a.url)) return;
    if (a.url) cx.open_url(a.url);
  }

  // Code comments from the Changes and Files tabs for this chat's tab, sent with the next prompt. An embedded chat
  // has no pane: its queue is keyed "chat:<chat id>" (project-board's task comments queue a draft's chat so).
  queueKey() {
    return this.myPane()?.tab ?? (this.embedded ? `chat:${this.chat}` : null);
  }

  // With the attachments it starts with (seedAttach) until they're queued, so they show from the first frame: the
  // queue needs the chat's pane, which takes a moment to find (lookupPlace).
  comments() {
    const queued = this.queuedComments();
    if (this.seedAttached || !this.seedAttach.length || this.sentAny()) return queued;
    return [...queued, ...this.seedAttach.filter((a) => !queued.some((q) => q.id === a.id))];
  }

  queuedComments() {
    const tab = this.queueKey();
    return (tab && shared(COMMENTS)?.[tab]) || [];
  }

  // A write takes the starting attachments over (a ✕ on one drops it for good, and a send sends them).
  setComments(list) {
    this.seedAttached = true;
    const tab = this.queueKey();
    if (tab) setShared(COMMENTS, { ...(shared(COMMENTS) ?? {}), [tab]: list });
  }

  // The same comments as kept on their files (changes-shepherdr's comments.js): `sent` once a prompt took them (their
  // cards then offer Resolve), or gone when a chip is dropped before that. Replies on their threads go the same way.
  fileComments(ids, change) {
    const all = shared(FILE_COMMENTS) ?? {}, set = new Set(ids);
    setShared(FILE_COMMENTS, Object.fromEntries(Object.entries(all).map(([abs, list]) => [abs,
      change(list, set).map((c) => (c.replies?.some((r) => set.has(r.id)) ? { ...c, replies: change(c.replies, set) } : c))])));
  }

  // The agent's <comment-reply> tags (util.js splitReplies) onto their comments' threads, as `replies` [{ key, text, at }]
  // (Changes draws them under the comment). `key` (the answer and the tag's place in it) keeps a replayed history from
  // adding one twice.
  syncReplies() {
    const all = shared(FILE_COMMENTS) ?? {}, add = new Map();
    for (const it of this.store.items) {
      if (it.kind !== "assistant" || it.streaming || !it.text?.includes("<comment-reply")) continue;
      splitReplies(it.text).forEach((p, j) => p.reply && add.set(`${it.id}:${j}`, { ...p.reply, at: it.ts ?? Date.now() }));
    }
    let changed = false;
    const withReplies = (c, id) => {
      const mine = [...add].filter(([k, r]) => r.id === id && !c.replies?.some((x) => x.key === k));
      if (!mine.length) return c;
      changed = true;
      return { ...c, replies: [...(c.replies ?? []), ...mine.map(([key, r]) => ({ key, text: r.text, at: r.at }))] };
    };
    const next = Object.fromEntries(Object.entries(all).map(([abs, list]) => [abs, list.map((c) => withReplies(c, c.id))]));
    if (changed) setShared(FILE_COMMENTS, next);
    // PR comments' local threads (github-pr's PR_LOCAL), answered as id "pr-<thread id>".
    changed = false;
    const local = shared(PR_LOCAL) ?? {};
    const nextLocal = Object.fromEntries(Object.entries(local).map(([k, th]) => [k, withReplies(th, `pr-${k}`)]));
    if (changed) setShared(PR_LOCAL, nextLocal);
    // Task lines' local comments (project-board's TASK_LOCAL), answered as id "task-<id>".
    changed = false;
    const task = shared(TASK_LOCAL) ?? {};
    const nextTask = Object.fromEntries(Object.entries(task).map(([k, th]) => [k, withReplies(th, `task-${k}`)]));
    if (changed) setShared(TASK_LOCAL, nextTask);
    // Build booklets' comments (build-booklet's BOOKLET_LOCAL), answered as id "booklet-<id>".
    changed = false;
    const booklet = shared(BOOKLET_LOCAL) ?? {};
    const nextBooklet = Object.fromEntries(Object.entries(booklet).map(([k, th]) => [k, withReplies(th, `booklet-${k}`)]));
    if (changed) setShared(BOOKLET_LOCAL, nextBooklet);
  }

  // A code comment by id, from its file (for a reply's card): its absolute path as `path`. A PR comment's local
  // thread ("pr-<thread id>"): `pr` and `prComment` set, its path as GitHub has it (its `url`, the comment's).
  commentOf(id) {
    if (id.startsWith("pr-")) {
      const th = (shared(PR_LOCAL) ?? {})[id.slice(3)];
      return th ? { ...th, pr: true, prComment: true, path: th.path ?? "PR conversation" } : null;
    }
    if (id.startsWith("task-")) {
      const th = (shared(TASK_LOCAL) ?? {})[id.slice(5)];
      return th ? { ...th, pr: true, path: th.task } : null;
    }
    if (id.startsWith("booklet-")) {
      const th = (shared(BOOKLET_LOCAL) ?? {})[id.slice(8)];
      return th ? { ...th, pr: true, path: th.where } : null;
    }
    for (const [abs, list] of Object.entries(shared(FILE_COMMENTS) ?? {})) {
      const c = list.find((x) => x.id === id);
      if (c) return { ...c, path: abs };
    }
    return null;
  }

  // A code comment changed on its file (FILE_COMMENTS), from its reply card in the feed.
  editFileComment(id, change) {
    const all = shared(FILE_COMMENTS) ?? {};
    setShared(FILE_COMMENTS, Object.fromEntries(Object.entries(all).map(([abs, list]) => [abs, list.map((c) => (c.id === id ? change(c, abs) : c))])));
  }

  // Resolve / Unresolve from a reply card, as Changes' card does (changes-shepherdr's toggleResolved).
  toggleResolved(id, cx) {
    this.editFileComment(id, (c) => ({ ...c, resolved: !c.resolved }));
    if (this.replyForm?.id === id) this.replyForm = null;
    cx.notify();
  }

  // A reply card's Reply: a field under its card (`key`, rich.js replyCard), one open at a time.
  openReply(key, id, cx) {
    const ta = TextareaState.new({ placeholder: "Reply…", rows: 1 });
    ta.set_auto_grow(1, 8);
    ta.on("submit", (e, cx) => { if (!e.shift) this.sendReply(cx); });
    this.replyForm = { key, id, ta };
    cx.timer.after(50, () => ta.focus()); // once it's drawn
    cx.notify();
  }

  closeReply(cx) {
    this.replyForm = null;
    this.focusInput();
    cx.notify();
  }

  // As Changes' Reply (changes-shepherdr's replyComment): on the comment's thread (`mine`, `sent` once a prompt
  // takes it) and queued as a chip with the comment's id, so the next prompt sends it and the agent answers there.
  sendReply(cx) {
    const f = this.replyForm, text = f?.ta.value().trim();
    if (!text) return;
    const rid = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let at = null;
    this.editFileComment(f.id, (c, abs) => {
      at = { abs, c };
      return { ...c, replies: [...(c.replies ?? []), { id: rid, key: rid, text, at: Date.now(), mine: true }] };
    });
    if (at) this.setComments([...this.comments(), { id: rid, replyTo: f.id, path: shortPath(at.abs, this.cwd), start: at.c.start, end: at.c.end, old: at.c.old, text }]);
    this.closeReply(cx);
  }

  hostPane() {
    const term = this.conn.hostTerminal();
    return term ? panes().find((p) => p.terminal === term.address) ?? null : null;
  }

  // Zoom another pane of this tab over the rest (a hand-off's terminal, the
  // editor): one pane fills the tab. The app may not take it while focus is
  // moving, so tick() retries for a few seconds. (pane null: the chat's own.)
  zoomPane(pane, on = true) {
    this.zoomWant = { pane, on, until: Date.now() + 3000, last: 0 };
    this.applyZoom();
  }

  applyZoom() {
    const w = this.zoomWant;
    const me = this.myPane();
    if (!w || !me) return;
    if (focused()?.tab !== me.tab) return; // not while another tab shows
    const target = w.pane ? panes().find((p) => p.pane === w.pane) : me;
    if (!target || Boolean(target.zoomed) === w.on || Date.now() > w.until) {
      this.zoomWant = null;
      return;
    }
    if (Date.now() - w.last < 700) return;
    w.last = Date.now();
    run("pane.zoom", { pane: target.pane });
  }

  // The app hands the keyboard to the pane a moment after pane.focus: take
  // it into the composer (or the open picker / dialog field) then.
  refocus(cx) {
    cx.timer.after(150, () => this.focusInput());
    cx.timer.after(500, () => this.focusInput());
  }

  focusInput() {
    const me = this.myPane();
    if (me && focused()?.tab !== me.tab) return; // never take the keyboard from another tab
    if (this.picker) this.picker.focus();
    else if (this.store.state.dialog && this.dialog.field && ["input", "editor"].includes(this.store.state.dialog.method)) this.dialog.field.focus();
    else this.composer.focus();
  }

  // Brought to the front on this pane (a held chat has no host pane for redirectFocus to catch): into the composer.
  // Only as the tab comes to the front, so a click into another field here keeps its focus. From render and tick: a
  // tab in the background may not render as it's left, so render alone can miss it going and coming back.
  checkFront(cx) {
    const me = !this.peekMode && !this.sub ? this.myPane() : null;
    // The tab, not the pane: a started host's hidden pane takes the focus first (redirectFocus hands it back).
    const front = Boolean(me) && focused()?.tab === me.tab;
    const was = this.wasFront;
    this.wasFront = front;
    if (!front || was) return false;
    this.log(`to the front: task ${this.task} hold ${this.conn.hold} launching ${Boolean(this.launching)} text ${JSON.stringify(this.composer.value)} chips ${this.composer.chips.length}`);
    // A task's held chat emptied and opened again (the project board's avatar): back to the task's ID and title.
    // Nothing sent yet, held or not: a host can start before the first message (a request launch can't answer offline).
    if (this.task && !this.sentAny() && !this.composer.value.trim() && !this.composer.chips.length) {
      // Only with text to put back: this runs from render too, where setting the field throws (Herdr's error bar).
      if (this.seedText) this.composer.set(this.seedText);
      if (!this.queuedComments().length) this.seedAttached = false;
    }
    this.refocus(cx);
    return true;
  }

  tick(cx) {
    withTickHeld(() => this.tickHeld(cx));
  }

  tickHeld(cx) {
    if (this.checkFront(cx)) cx.notify();
    if (this.discovery && !this.readingStage) {
      this.readingStage = true;
      fs.readFile(`${this.discovery}.status`, "utf8").catch(() => "").then((text) => {
        this.readingStage = false;
        const [stage, n] = text.trim().split(" ");
        const st = { stage: stage || null, n: Number(n) || 0 };
        if (JSON.stringify(st) !== JSON.stringify(this.discoveryStage)) { this.discoveryStage = st; cx.notify(); }
      });
    }
    // Its starting attachments, queued once it has a queue (its pane), and again as above, until it's sent.
    if (this.seedAttach.length && !this.seedAttached && this.queueKey()) {
      this.seedAttached = true;
      if (!this.sentAny()) {
        const have = new Set(this.comments().map((q) => q.id));
        const add = this.seedAttach.filter((a) => !have.has(a.id));
        if (add.length) { this.setComments([...this.comments(), ...add]); cx.notify(); }
      }
    }
    // A task's ID and title, put in the composer by every open (the tab's props keep them): once the chat turns out
    // to be sent (reopened, restarted, reloaded), gone for good unless it's been edited.
    if (this.seedText && this.sentAny()) {
      if (this.composer.value === this.seedText) this.composer.clear();
      this.seedText = "";
      cx.notify();
    }
    if (!this.peekMode && !this.embedded && !this.findPlace()) this.lookupPlace(cx);
    this.applyZoom();
    if (!this.peekMode && !this.embedded) { this.publishDir(); this.publishStarted(); this.publishModel(); }
    if (this.side) this.matchOrchestrator(cx);
    if (this.sub && !this.peekMode && !this.embedded) this.publishSub();
    if ((this.store.loaded || this.pendingSends.length) && !this.sub) this.renameTab();
    const me = this.myPane();
    let changed = Boolean(this.preview && !this.previewLoaded); // its loading gate waits on time, too
    const zk = `${Boolean(me?.zoomed)}:${panes().find((p) => p.tab === me?.tab && p.zoomed)?.pane ?? ""}`;
    if (zk !== this.lastZoomed) { this.lastZoomed = zk; this.debug.mark(); } // the dump shows it
    // Layout moves only while this tab is the shown one: a chat in a
    // background tab must never pull the person over to it.
    const shown = Boolean(me) && focused()?.tab === me.tab;
    if (!this.sub && !this.peekMode) this.closeIfLeft(me, shown);
    if (!this.sub) {
      if (this.healHost(cx)) changed = true;
      if (this.updateTick(cx)) changed = true;
      this.keepHostHidden(me, cx);
      if (this.redirectFocus(cx)) changed = true;
    }
    if (this.sub && this.subKey() !== this.lastSubKey) { this.lastSubKey = this.subKey(); changed = true; } // the header bar
    this.loadAgentDef(cx);
    // The hand-off's terminal (in its dialog): finished, back to the chat (the
    // host resumes the agent by itself).
    if (this.handoff?.terminal) {
      const t = terminals().find((x) => x.address === this.handoff.terminal);
      // terminals() learns of a new terminal a moment after hc run returns.
      if (t?.state === "live") this.handoff.seen = true;
      const gone = this.handoff.seen ? t?.state !== "live" : Date.now() - this.handoff.at > 15000;
      if (gone) this.finishHandoff(cx);
    }
    // A reopened chat in a hand-off: its TUI gone (closed while the mod was away), resume;
    // still running but never reported (the mod reloaded before it could), report it.
    if (this.store.loaded && !this.handoffChecked && Date.now() - (this.loadedAt ?? 0) > 1500) {
      this.handoffChecked = true;
      const h = this.store.state.handoff;
      const live = (a) => terminals().some((x) => x.address === a && x.state === "live");
      if (this.store.state.phase === "handoff" && h && !this.handoff) {
        const tui = h.terminal ?? terminals().find((x) => x.state === "live" && x.labels?.["herdr-chat.tui"] === this.chat)?.address ?? null;
        if (h.terminal && !live(h.terminal)) {
          this.log(`the hand-off's terminal ${h.terminal} is gone: resume`);
          this.fire("resume", {}, cx);
        } else if (tui) {
          this.log(`hand-off in ${tui}: reported again`);
          this.req("handoff_started", { terminal: tui }, cx).catch(() => {});
        }
      }
    }
    if (this.olderWanted && !this.loadingOlder && this.conn.status === "connected") this.fetchOlder(cx);
    // The editor, zoomed over the tab; closed, its pane goes (and the zoom with it): back to the chat.
    if (this.editorTerm) {
      const t = terminals().find((x) => x.address === this.editorTerm.address);
      if (t?.state === "live") this.editorTerm.seen = true;
      const tp = !this.editorTerm.focused && panes().find((p) => p.terminal === this.editorTerm.address);
      if (tp && shown) { run("pane.focus", { pane: tp.pane }); this.zoomPane(tp.pane, true); this.editorTerm.focused = true; }
      if (this.editorTerm.seen ? t?.state !== "live" : Date.now() - this.editorTerm.at > 15000) {
        this.editorTerm = null;
        changed = true;
        if (shown) {
          if (me) run("pane.focus", { pane: me.pane });
          this.refocus(cx);
        }
      }
    }
    if (this.conn.status === "connected" && this.store.loaded) this.syncTheme(cx);
    if (this.svgWanted?.size) this.loadSizes(cx);
    if (Date.now() - (this.sweptAt ?? 0) > 30000) this.sweepOrphans(cx);
    // Elapsed seconds (thinking, the activity line) while Pi works: data, once a second.
    const sec = Math.floor(Date.now() / 1000);
    if ((this.store.working() || this.store.state.dialog) && sec !== this.lastSec) { this.lastSec = sec; changed = true; }
    if (this.copiedAt.size) for (const [k, at] of this.copiedAt) if (Date.now() - at > 1500) {
      this.copiedAt.delete(k);
      changed = true;
      if (k.startsWith("code:")) this.setCodeProps(k.slice(5), null, cx);
    }
    if (this.flashText && Date.now() - this.flashText.at > 6000) { this.flashText = null; changed = true; }
    if (this.confirmClose && Date.now() - this.confirmClose > 10000) { this.confirmClose = null; changed = true; }
    if (this.store.state.dialog?.timeoutAt) changed = true;
    if (changed) { this.debug.mark(); cx.notify(); }
  }

  // ---- the host's pane ------------------------------------------------------------

  // Feedback row 12: a host that sits in another tab (labeled for it, or its
  // pane there in the layout document) is restarted in this chat's own tab,
  // on the same session (the registry keeps it). Only once the place is
  // certain (the layout document). The new host gets a new hidden pane.
  healHost(cx) {
    // The old host, shutting down, can still take a reconnect (its welcome clears
    // autoStart): once its terminal has ended, start the new one for certain.
    const hl = this.healing;
    // An old host that said bye but hangs on its way out (hosts before 0.3 waited on their clients): ended for it.
    if (hl && !hl.restarted && !hl.killed && Date.now() - hl.at > 5000 && this.conn.status !== "connected" && terminals().some((t) => t.address === hl.terminal && t.state === "live")) {
      hl.killed = true;
      this.log(`the old host ${hl.terminal} didn't end after its shutdown: killing it`);
      run("terminal.kill", { terminal: hl.terminal });
    }
    if (hl && !hl.restarted && !terminals().some((t) => t.address === hl.terminal && t.state === "live") && this.conn.status !== "connected") {
      hl.restarted = true;
      this.byeAt = null; // (its bye was ours, not another chat's)
      this.conn.restart();
      this.log(`the old host ${hl.terminal} ended: starting its replacement`);
    }
    const term = this.conn.hostTerminal();
    if (term?.parent) return false; // a sub-agent is its parent's: never restarted from here
    const label = term?.labels?.["herdr.tab"];
    const docTab = this.hide?.terminal === term?.address ? this.hide?.tab : null;
    const tab = label || docTab;
    if (!term || !tab || this.placeFrom !== "doc" || !this.place || tab === this.place.tab) return false;
    if (this.healing && Date.now() - this.healing.at < 15000) return false;
    this.healed = (this.healed ?? 0) + 1;
    this.log(`host ${term.address} sits in tab ${tab}, not this chat's ${this.place.tab}: restarting it here on the same session`);
    this.replaceHost(term, tab, cx);
    return true;
  }

  // A new host on the same session (the registry keeps it): the old one shuts
  // down (killed if it doesn't answer), and healHost starts the new one once
  // the old terminal has ended. `from`: why, for the dump (a tab, "update").
  replaceHost(term, from, cx) {
    this.healing = { at: Date.now(), from, terminal: term.address, oldPid: this.conn.welcome?.host?.pid ?? null };
    this.conn.restart();
    const kill = () => run("terminal.kill", { terminal: term.address });
    if (this.conn.status === "connected") this.req("shutdown", {}, cx, { timeout: 5000 }).catch(kill);
    else kill();
  }

  // Local edit: the bar's Restore worktree (a chat whose folder is gone): the worktree again, then a new host in it on
  // the same session in place of the one standing in from the app's folder.
  restoreWorktree(cx) {
    const gone = this.conn.gone;
    if (!gone || this.restoring) return;
    this.restoring = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.cwd = this.conn.o.cwd = await restoreWorktree(gone, this.spaceId());
        this.conn.gone = null;
        const term = this.conn.hostTerminal();
        if (term) this.replaceHost(term, "worktree", cx);
        else this.conn.restart();
      } catch (e) {
        notify({ title: "Couldn't restore the worktree", body: message(e), level: "error" });
      }
      this.restoring = false;
      cx.notify();
    });
  }

  // A replacement host is on its way (replaceHost): the old one's bye and welcome are ours.
  replacing() {
    return Boolean(this.healing && !this.healing.restarted);
  }

  // A host older than the install (update.js): restart it once the person asked and the chat is quiet.
  updateTick(cx) {
    if (this.conn.status !== "connected" || !this.store.loaded) return false;
    const host = this.conn.hostTerminal();
    if (!this.updater.due({ welcome: this.conn.welcome, state: this.store.state, host, replacing: this.replacing() })) return false;
    this.replaceHost(host, "update", cx);
    return true;
  }

  // Feedback row 11 (docs/dev/research/split-glitch.md): the host's pane stays in
  // the chat's tab for the chat's whole life, hidden (hostpane.js), so a
  // split is one ordinary reflow and the chat stays in Herdr's agents list.
  // A new host (started without herdr.* labels) gets a hidden node, then its
  // labels; a host that shows (an older chat's, a client that dropped the
  // flag) gets the flag; a parked one (an older chat's) gets a node. The
  // document is checked when the tab's panes change, and every 5 s while
  // the tab shows (30 s when it doesn't), and written only when the tab is quiet. If the flag can't be written or
  // doesn't stick, the pane is resized to 0 px instead (fallbackHide).
  keepHostHidden(me, cx) {
    const term = this.conn.hostTerminal();
    if (!me || !term || this.placeFrom !== "doc" || !this.place) return;
    let h = this.hide;
    if (h?.terminal !== term.address) {
      h = this.hide = { terminal: term.address, at: Date.now(), pane: null, tab: null, hidden: null, checkedAt: 0, writes: [], errors: 0, stale: true };
      this.debug.mark();
    }
    const sig = panes().filter((p) => p.tab === me.tab).map((p) => p.pane).sort().join(",");
    if (sig !== this.tabSig) { this.tabSig = sig; this.tabSigAt = Date.now(); h.stale = true; }
    // Quiet: no pane or tab moved in the last second, here or in any tab (see beforeAppRead).
    const world = `${spaces().flatMap((s) => s.tabs.map((t) => t.id)).join(",")}|${panes().map((p) => p.pane).join(",")}`;
    if (world !== this.worldSig) { this.worldSig = world; this.worldSigAt = Date.now(); }
    const quiet = Date.now() - (this.tabSigAt ?? 0) > 400 && Date.now() - (this.worldSigAt ?? 0) > 1000;
    // Another client can drop the flag without moving a pane: checked every 5 s while the tab shows.
    const period = focused()?.tab === me.tab ? 5000 : 30000;
    const due = h.stale || h.hidden !== true || Date.now() - h.checkedAt > period;
    if (h.busy || !quiet || !due || Date.now() - h.checkedAt < 900) return;
    h.busy = true;
    h.stale = false;
    cx.spawn(async (cx) => {
      try {
        const { value } = await getDoc();
        const at = locate(value, this.chat, term.address);
        h.checkedAt = Date.now();
        const was = h.hidden;
        h.pane = at.host?.pane ?? null;
        h.tab = at.host?.tab ?? null;
        h.hidden = at.host ? at.host.hidden : null;
        if (was !== h.hidden) this.log(`host ${term.address}: ${at.host ? `pane ${at.host.pane}${at.host.hidden ? ", hidden" : ", shown"}` : "no pane"} in the layout document`);
        // No pane of this chat in the document: closing, or not written yet. Never write then.
        if (!at.chat || at.chat.tab !== this.place.tab) return;
        if (this.fallback?.terminal === term.address) return this.fallbackHide(term, null, cx, at.host?.px);
        if (at.host && at.host.tab !== this.place.tab) return; // another tab's: healHost restarts it here
        if (!h.hidden) {
          const recent = h.writes.filter((t) => Date.now() - t < 20000);
          if (recent.length >= 3) return this.fallbackHide(term, `the hidden flag didn't stick (${recent.length} writes in 20 s)`, cx);
          // The app's own change goes first; after ~20 s of that (a mismatch inStep can't explain), write anyway.
          const r = await hideHost(this.place.tab, term.address, { force: (h.waiting ?? 0) >= 20, beforeWrite: () => this.beforeAppRead(term.address, cx) });
          if (r.did === "waiting") {
            h.waits = (h.waits ?? 0) + 1;
            h.waiting = (h.waiting ?? 0) + 1;
            h.stale = true;
            if (h.waiting === 20) this.log(`host ${term.address}: the layout document still differs from the app's tabs: writing anyway`);
            return;
          }
          h.waiting = 0;
          h.writes.push(Date.now());
          h.stale = true; // read it back
          this.log(`host ${term.address}: ${r.did === "added" ? `hidden pane ${r.pane} added` : r.did === "flagged" ? `pane ${r.pane} hidden` : `pane ${r.pane} already hidden`} (layout document)`);
          return;
        }
        h.errors = 0;
        // In the document, hidden: now its labels, so `hc ls` and every client agree where it is.
        // (A host labeled for another tab is healHost's.) Local edit: labeled again when its tab moved to another space.
        const { space, tab } = this.place;
        const labels = term.labels ?? {};
        if ((!labels["herdr.tab"] || (labels["herdr.tab"] === tab && labels["herdr.space"] !== space)) && !h.labeling) {
          h.labeling = true;
          const r = await hc(["label", term.address, `herdr.space=${space}`, `herdr.tab=${tab}`]);
          h.labeling = false;
          if (r.code !== 0) this.log(`hc label ${term.address}: ${(r.stderr || r.stdout).trim()}`);
          else this.log(`host ${term.address}: labeled for tab ${tab}`);
        }
        // An older chat was zoomed over its host: the host hidden now, the zoom has nothing to hide.
        // (Once, while its tab shows: layout moves never happen in a background tab.)
        const mine = this.myPane();
        if (!this.unzoomed && mine && focused()?.tab === mine.tab && !this.handoff && !this.editorTerm && this.store.state.phase !== "handoff") {
          this.unzoomed = true;
          const others = panes().filter((p) => p.tab === mine.tab && p.pane !== mine.pane && p.pane !== h.pane);
          if (mine.zoomed && !others.length) { this.log("the host is hidden: the chat's zoom goes"); this.zoomPane(null, false); }
        }
      } catch (e) {
        h.errors++;
        h.error = message(e);
        this.log(`hiding the host ${term.address}: ${h.error}`);
        if (h.errors >= 3) this.fallbackHide(term, `the layout document can't be written: ${h.error}`, cx);
      } finally {
        h.busy = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }

  // The app reads the layout document once per loop of its own (500 ms
  // apart). A change it makes between a write of ours and that read is lost:
  // its own write then conflicts, and it takes our document instead ("Layout
  // changed elsewhere": a tab just opened with a mod in it is gone). So the
  // write is rare (once per host), waits for a second with no tab or pane
  // moving, and lands just before the app's next read: a label written now
  // shows in terminals() when the app's loop takes it in, and the next loop
  // runs about 500 ms later. The write's process is started ahead and sends
  // at that time (hostpane.js rpc `at`), so its start-up doesn't push it
  // past the read. A host that can't take the label (it just ended) gets no write.
  async beforeAppRead(address, cx) {
    const n = String(Date.now());
    const r = await hc(["label", address, `herdr-chat.sync=${n}`]);
    if (r.code !== 0) return false;
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      if (terminals().find((t) => t.address === address)?.labels?.["herdr-chat.sync"] === n) {
        this.phased = (this.phased ?? 0) + 1;
        return Date.now() + APP_READ_AFTER_ECHO;
      }
      await cx.sleep(10);
    }
    this.unphased = (this.unphased ?? 0) + 1; // no echo: written anyway
    return null;
  }

  // The fallback (split-glitch.md §4-E): the host's pane at 0 px
  // (layout.resize, a documented command), an 8 px seam instead of a hidden
  // pane. Never parked. A host without a pane is labeled for this tab first,
  // so the app adopts it.
  fallbackHide(term, reason, cx, px = null) {
    if (reason && this.fallback?.terminal !== term.address) {
      this.fallback = { terminal: term.address, reason, at: Date.now(), resized: null, resizedAt: 0 };
      this.log(`fallback for the host ${term.address}: ${reason}`);
      this.noticeFallback(reason);
    }
    const f = this.fallback;
    const pane = panes().find((p) => p.terminal === term.address);
    if (!pane) {
      if (term.labels?.["herdr.tab"] || f.labeled) return;
      f.labeled = true;
      const { space, tab } = this.place;
      cx.spawn(async () => { await hc(["label", term.address, `herdr.space=${space}`, `herdr.tab=${tab}`]); });
      return;
    }
    if (px === 0 || (f.resized === pane.pane && Date.now() - f.resizedAt < 3000)) return; // (px: what the document says)
    f.resized = pane.pane;
    f.resizedAt = Date.now();
    run("layout.resize", { id: pane.pane, px: 0 });
    this.log(`fallback: the host's pane ${pane.pane} resized to 0 px`);
  }

  // The fallback's notice: once per Herdr version (shared, so not once per
  // chat), naming the likely cause: the hidden flag is a Herdr internal.
  noticeFallback(reason) {
    let version = null;
    try { version = updates()?.app?.version ?? null; } catch {}
    const key = "chat.hiddenPaneFallback";
    if (shared(key) === (version ?? "unknown")) return;
    setShared(key, version ?? "unknown");
    notify({
      title: "Chat",
      body: `Herdr${version ? ` ${version}` : ""} changed how panes hide; the chat uses a fallback: the agent's terminal sits in a thin seam at the tab's edge. (${reason})`,
      level: "warning",
    });
  }

  // Any route to the agent (the agents list, agent.next, a notification)
  // lands on the host's hidden pane: give the chat the focus back at once.
  // From render too (focused() changes re-render), not only the 400 ms tick.
  redirectFocus(cx) {
    const me = this.myPane();
    const host = this.hostPane();
    if (!me || !host || host.tab !== me.tab || focused()?.pane !== host.pane || this.handoff) return false;
    if (Date.now() - (this.redirectAt ?? 0) < 250) return false;
    this.redirectAt = Date.now();
    this.redirects = (this.redirects ?? 0) + 1;
    run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    return true;
  }

  // Herdr marks an agent seen only when its terminal is drawn, and the host
  // never is: when the person uses the chat (a press, key or scroll in it, the
  // window active, its tab shown), the host's turn is labeled seen (herdr.seen,
  // shared by every client), so "done" becomes "idle". Local edit: on input,
  // not on render, so a chat left open stays "done" until it's touched.
  // Also on any click in the window, and on keys and scrolls in the tab's other mods (SESSION_TOUCHED), while
  // its tab is shown: using any part of the session, not only the chat.
  markSeen(me, cx) {
    if (!me) return;
    const term = this.conn.hostTerminal();
    if (!term || term.turn == null || !appWindow()?.active || focused()?.tab !== me.tab) return;
    const key = `${term.address}:${term.turn}`;
    if (String(term.labels?.["herdr.seen"] ?? "") === String(term.turn) || this.seenSent === key) return;
    this.seenSent = key;
    cx.spawn(async () => {
      const r = await hc(["label", term.address, `herdr.seen=${term.turn}`]);
      if (r.code !== 0) { this.seenSent = null; this.log(`hc label herdr.seen: ${(r.stderr || r.stdout).trim()}`); }
    });
  }

  // A host terminal that shouldn't run, ended once two checks 30 s apart agree:
  // - an orphan: its chat has no pane any more, and it didn't end itself
  //   (host/panewatch.ts): a host from before that, one whose chat's pane closed
  //   before it ever saw it (never armed), one whose watch couldn't reach the core;
  // - a duplicate: a second host of a chat whose registry names another live
  //   host (from before a host refused to be a chat's second, host/claim.ts);
  // - the shell herdr-core restored in a host's place.
  sweepOrphans(cx) {
    this.sweptAt = Date.now();
    cx.spawn(async () => {
      let doc;
      try { doc = await readDoc(); } catch { return; }
      if (!doc?.spaces) return;
      this.docPanes = modPanes(doc, MOD);
      this.docAt = Date.now();
      const chats = new Set(this.docPanes.map((x) => x.props?.chat).filter(Boolean));
      // Local edit: upstream herdr-chat's panes (mod "chat") share the host labels, so their hosts aren't orphans.
      // Upstream's own sweep has no such check: an open "chat" pane ends this fork's hosts (RECIPE.md).
      const theirs = new Set(modPanes(doc, "chat").map((x) => x.props?.chat).filter(Boolean));
      const registries = new Map(); // chat → its registry entry, read once per sweep
      const toEnd = new Map(); // terminal → why it goes
      const all = terminals();
      for (const t of all) {
        const chat = t.labels?.["herdr-chat.chat"];
        if (t.state !== "live" || !chat) continue;
        // A sub-agent (a parent, or the launcher's role=subagent) has no pane by design and is its parent's.
        if (runsHost(t) && (t.parent || t.labels?.["herdr-chat.role"] !== "host")) continue;
        let why = null;
        if (!runsHost(t)) why = `${t.address} is a shell restored in chat ${chat}'s host's place`;
        else if (theirs.has(chat) && !chats.has(chat)) continue;
        else if (!chats.has(chat)) why = `orphan host ${t.address} (chat ${chat} has no pane)`;
        else {
          if (!registries.has(chat)) registries.set(chat, await readRegistry(chat));
          const host = registeredHost(registries.get(chat), all);
          if (host && host.address !== t.address) why = `${t.address} is a second host of chat ${chat} (its registry names ${host.address})`;
        }
        if (!why) continue;
        toEnd.set(t.address, why);
        if (this.orphans?.get(t.address) !== why) continue;
        this.log(`${why}: ending it`);
        run("terminal.kill", { terminal: t.address });
      }
      this.orphans = toEnd;
      // The host removes the attachments of chats closed while their host was down (protocol.md
      // "Attachments"). An older host has no sweep_attachments: req logs it.
      if (this.conn.status === "connected") this.req("sweep_attachments", { open: [...chats] }).catch(() => {});
    });
  }

  // ---- records ------------------------------------------------------------------

  // Finished code blocks become retained views (codeview.js): made here, in
  // the record handler (never in render), updated when their props change.
  syncCode(cx) {
    const seen = new Set();
    const items = this.store.items;
    for (let i = Math.max(0, items.length - 400); i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "assistant" || !it.blocks?.length) continue;
      const last = it.blocks.length - 1;
      it.blocks.forEach((b, k) => {
        // Markdown: once the stream moved past it. Code: once its fence closed.
        if (b.type === "markdown" ? it.streaming && k === last : b.type !== "code" || b.open) return;
        const key = `${it.id}:${k}`;
        seen.add(key);
        this.setCodeProps(key, b, cx);
      });
    }
    for (const [k, v] of this.codeViews) if (!seen.has(k)) { v.entity.release(); this.codeViews.delete(k); this.codeSel.delete(k); }
  }

  setCodeProps(key, b, cx) {
    const cur = this.codeViews.get(key);
    const block = b ?? cur?.block;
    if (!block) return;
    const props = block.type === "markdown" ? { owner: this.uid, key, markdown: block.text ?? "", id: `md-${key.replace(":", "-")}` }
      : { owner: this.uid, key, lang: block.lang ?? null, code: block.code ?? "", lines: block.lines ?? null,
        full: this.expanded.has(`code:${key}`), copied: this.copiedAt.has(`code:${key}`) };
    if (!cur) {
      if (!cx?.new) return;
      this.codeViews.set(key, { entity: cx.new(CodeView, props), props, block });
      return;
    }
    const p = cur.props;
    if (p.markdown === props.markdown && p.code === props.code && p.lang === props.lang && p.full === props.full && p.copied === props.copied && (p.lines?.length ?? 0) === (props.lines?.length ?? 0)) return;
    cur.props = props;
    cur.block = block;
    cur.entity.set_props(props);
  }

  // set_theme (protocol v2): the colors the host draws mermaid SVGs with.
  // After each connect, and whenever theme() changes.
  syncTheme(cx) {
    const t = theme();
    const colors = { background: t.background, foreground: t.foreground, muted: t.muted, border: t.border, accent: t.accent };
    for (let i = 0; i < 16; i++) colors[`ansi${i}`] = t[`ansi${i}`];
    const dark = Boolean(settings()?.dark ?? true);
    const key = `${this.conn.connects}:${JSON.stringify(colors)}:${dark}`;
    if (key === this.themeSent) return;
    this.themeSent = key;
    this.req("set_theme", { colors, dark }, cx).then(() => { this.themeOk = true; }, () => { this.themeOk = false; });
  }

  onRecord(rec, cx) {
    if (rec.t === "welcome") {
      cx.spawn(async (cx) => {
        const note = await this.updater.onWelcome(rec, this.healing?.oldPid);
        if (note) this.flash(note, cx);
        this.debug.mark();
        cx.notify();
      });
    } else if (rec.t === "snapshot") {
      this.store.snapshot(rec);
      this.loadedAt = Date.now();
      // Local edit: the host's folder wins. After a mod reload this.cwd is the props' folder, not the worktree launch
      // made; worktreeOf gets back the folder it was made from. Not a host in the app's folder: one standing in for a
      // folder that's gone (connection.js).
      const ran = this.store.state.cwd;
      if (ran && ran !== this.cwd && ran !== appHome()) {
        if (this.cwd) this.worktreeOf ??= this.cwd;
        this.cwd = this.conn.o.cwd = ran;
      }
      this.full.clear();
      this.afterState(cx);
      this.syncCode(cx);
      this.syncReplies();
      this.remember(rec.state ?? {});
    } else if (rec.t === "patch") {
      if (!this.store.patch(rec)) {
        this.log(`seq gap at ${rec.seq} (had ${this.store.seq}): resync`);
        this.conn.resync();
        return;
      }
      if (rec.state) this.afterState(cx);
      if (rec.state) this.remember(rec.state);
      if (rec.upsert?.some((it) => it.kind === "assistant" && it.blocks)) this.syncCode(cx);
      if (rec.upsert?.some((it) => it.kind === "assistant" && !it.streaming && it.text?.includes("<comment-reply"))) this.syncReplies();
    } else if (rec.t === "toast") {
      notify({ title: this.providerName(), body: rec.text, level: rec.level === "warning" ? "warning" : rec.level === "error" ? "error" : "info" });
      this.log(`toast ${rec.level}: ${rec.text}`);
    } else if (rec.t === "bye") {
      this.log(`bye: ${rec.reason}`);
      // Closed on purpose: another chat took the session over (not our own replaceHost).
      if (rec.reason === "shutdown" && !this.replacing()) this.byeAt = Date.now();
    }
  }

  afterState(cx) {
    const s = this.store.state;
    // A permission or questions card leaves the keyboard in the composer
    // (number keys, Enter and Esc answer while it's empty).
    this.dialog.sync(s.dialog);
    this.composer.dialogKeys = s.dialog?.method === "select" || s.dialog?.method === "confirm";
    this.composer.askCard = s.dialog?.method === "permission" || s.dialog?.method === "questions" ? s.dialog.method : null;
    if (s.editorText != null && s.editorText !== this.editorAcked) {
      this.editorAcked = s.editorText;
      this.composer.set(s.editorText);
      this.composer.focus();
      this.req("ack_editor_text", {}, cx);
    } else if (s.editorText == null) this.editorAcked = null;
    if (this.composer.menu?.kind === "slash") this.updateMenu(cx);
    // The strip's steps stay open while the same plan is on, not for the next one.
    if (!samePlan(this.planShown, s.plan)) this.planOpen = false;
    this.planShown = s.plan;
  }

  // ---- ops ------------------------------------------------------------------------

  req(op, args = {}, cx, opts) {
    const at = Date.now();
    const entry = { op, at, ok: null };
    this.ops.push(entry);
    if (this.ops.length > 40) this.ops.shift();
    // Local edit: a held chat answers what it can itself (offline); anything else starts it first (launch).
    if (this.side && op === "set_permission_mode") return Promise.reject(new Error("A side chat stays read-only"));
    const local = this.conn.hold ? this.offline(op, args) : undefined;
    if (local === undefined && this.conn.hold && !this.launching) {
      this.log(`launch: for ${op}`);
      this.launching = this.launch(cx).finally(() => { this.launching = null; });
    }
    const sent = local !== undefined ? Promise.resolve(local) : (this.launching ?? Promise.resolve()).then(() => this.conn.req(op, args, opts));
    return sent.then((data) => {
      entry.ok = true;
      entry.data = data;
      this.debug.mark();
      return data;
    }, (e) => {
      entry.ok = false;
      entry.error = message(e);
      this.log(`${op} failed: ${message(e)}`);
      this.debug.mark();
      throw e;
    });
  }

  // Run an op from an event: errors go to the flash line.
  fire(op, args, cx, then, failed) {
    cx.spawn(async (cx) => {
      try {
        const d = await this.req(op, args, cx);
        then?.(d, cx);
      } catch (e) {
        this.flash(`${op}: ${message(e)}`, cx);
        failed?.(e, cx);
      }
      cx.notify();
    });
  }

  // `mode`: "auto" (Enter: steers while the agent works) or "followUp" (Alt+Enter: after this run).
  // A follow-up taken out of its lane for editing goes back to it on Enter (its lane never changes implicitly).
  send(cx, mode = "auto") {
    if (mode === "auto" && this.editingQueued?.lane === "followUp") mode = "followUp";
    this.editingQueued = null;
    const text = this.composer.message().replace(/\s+$/, "");
    if (this.composer.chips.some((c) => !c.path)) return this.flash("The pasted image is still loading", cx);
    const images = this.composer.chips.map((c) => c.path);
    const comments = this.comments();
    if (!text.trim() && !images.length && !comments.length) return;
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim());
    // /reload on a host older than the install restarts the host, not just the agent.
    if (m?.[1] === "reload" && !images.length && !comments.length && this.updater.canRestart(this.conn.welcome)) {
      this.composer.clear();
      this.updater.want();
      const quietNow = quiet(this.store.state, this.conn.hostTerminal()?.address);
      return this.flash(quietNow ? `Restarting on ${this.updater.label()}` : `Restarts on ${this.updater.label()} when ${this.providerName()} is done`, cx);
    }
    // Local edit: /build-booklet starts the booklet builder, a side chat forked from this session (subagents-shepherdr's
    // side.js), instead of sending it here, so this conversation stays quiet. The text after it says what to cover.
    const host = this.conn.hostTerminal()?.address, buildBooklet = globalThis.shepherdr?.buildBooklet;
    if (m?.[1] === "build-booklet" && !images.length && !comments.length && host && buildBooklet && !this.sub && !this.side) {
      this.composer.clear();
      // Its card in the timeline (build-booklet's bookletCard): building, then the booklet.
      this.bookletCards = [...this.bookletCards, { id: `booklet-${Date.now()}`, ts: Date.now() }];
      saveCards(this.chat, this.bookletCards);
      this.timeline.toBottom();
      cx.spawn(async () => { try { await buildBooklet(host, this.cwd, m[2].trim()); } catch {} }); // errors: its toast
      cx.notify();
      return;
    }
    if (m && !images.length && !comments.length) {
      const cmd = this.commandList().find((c) => c.name === m[1]);
      if (cmd?.handler === "client") {
        this.composer.clear();
        this.clientCommand(m[1], m[2].trim(), cx);
        return;
      }
    }
    const typed = this.composer.value;
    this.composer.clear();
    if (comments.length) {
      this.setComments([]);
      this.fileComments(comments.map((c) => c.id), (list, ids) => list.map((c) => (ids.has(c.id) ? { ...c, sent: true } : c)));
    }
    const sent = withComments(text, comments);
    // Not only while held: an op the held chat can't answer (launch) may have started its host before this send, and a
    // worktree launch moves cwd, so the draft goes under the key it was saved at.
    if (this.savedDraft || this.draftAt) { saveDraft(this.draftAt ?? this.draftKey(), ""); this.savedDraft = ""; this.draftAt = null; }
    this.timeline.toBottom();
    // Local edit: a held chat goes straight to the conversation, its message in the timeline, while launch runs.
    const pending = this.conn.hold || this.launching ? { id: `pending-${Date.now()}`, kind: "user", source: "composer", text: sent, ts: Date.now(), imagePaths: images } : null;
    if (pending) this.pendingSends.push(pending);
    this.fire("send", { text: sent, ...(images.length ? { images } : {}), mode }, cx, (d) => {
      this.lastSend = { text: sent, disposition: d?.disposition ?? null, at: Date.now() };
    }, () => {
      this.pendingSends = this.pendingSends.filter((p) => p !== pending);
      // Local edit: a send that failed (a worktree launch couldn't make) is the person's to send again.
      if (this.composer.value.trim() || this.composer.chips.length) return;
      this.composer.set(typed);
      for (const p of images) this.composer.addChip(p);
      if (comments.length && !this.comments().length) {
        this.setComments(comments);
        this.fileComments(comments.map((c) => c.id), (list, ids) => list.map((c) => (ids.has(c.id) ? { ...c, sent: false } : c)));
      }
    });
  }

  abort(cx) {
    this.fire("abort", {}, cx, (d, cx) => {
      const restored = (d?.restored ?? []).filter(Boolean);
      if (restored.length) {
        const now = this.composer.value.trim();
        this.composer.set([...restored, ...(now ? [now] : [])].join("\n\n"));
      }
      this.composer.focus();
      cx.notify();
    });
  }

  clientCommand(name, rest, cx) {
    if (name === "model") {
      if (rest) {
        const [provider, ...id] = rest.split("/");
        return this.fire("set_model", id.length ? { provider, modelId: id.join("/") } : { model: rest }, cx);
      }
      return this.openModelPicker(cx);
    }
    if (name === "thinking") {
      if (rest) return this.fire("set_thinking", { level: rest }, cx);
      return this.openThinkingPicker(cx);
    }
    if (name === "resume") return this.openSessionsPicker(cx);
    if (name === "rewind") return this.openForkPicker(cx);
    if (name === "fork") return this.openForkAgentPicker(cx);
    if (name === "transcript") return this.showTranscript(cx);
    if (name === "copy") {
      const text = this.store.lastAssistantText();
      if (text) {
        cx.write_to_clipboard(text);
        this.copiedLen = text.length;
        this.flash("Copied the last answer", cx);
      } else this.flash("Nothing to copy yet", cx);
      return;
    }
    // The rest of the client built-ins come from the host, per provider (protocol
    // "Built-in commands per provider"): one with `argv` is a terminal utility
    // (/login, /settings…) run as it is; any other is a hand-off to the agent's
    // own TUI on this session (/tui, and /tree, /export… where the agent lists them).
    const cmd = this.store.state.commands.find((c) => c.name === name && c.handler === "client");
    if (cmd?.argv?.length) return this.startHandoff("utility", name, cx, cmd.argv, cmd.input);
    if (cmd || name === "tui") return this.startHandoff("session", name, cx, null, cmd?.input);
    this.fire("send", { text: `/${name}${rest ? " " + rest : ""}`, mode: "auto" }, cx);
  }

  // A clipboard the host can't read at all (Linux: no wl-paste or xclip, no display) answers an
  // error that says why, shown as it is; an empty one, "no image".
  // The chip shows at once, on a spinner (pending, no path) until the host has the clipboard's image.
  pasteImage(cx) {
    const chip = this.composer.addChip(null, { pending: true, label: "Pasted image" });
    cx.notify();
    cx.spawn(async (cx) => {
      const drop = () => { const i = this.composer.chips.indexOf(chip); if (i >= 0) this.composer.chips.splice(i, 1); };
      try {
        const d = await this.req("clipboard_image", {}, cx);
        if (!d?.path) {
          drop();
          this.flash("The clipboard has no image", cx);
        } else if (this.composer.chips.includes(chip)) Object.assign(chip, { path: d.path, size: d.size ?? null, label: d.path.split("/").pop(), pending: false });
        else this.req("detach_image", { path: d.path }).catch(() => {});
      } catch (e) {
        drop();
        this.flash(message(e), cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  drop(paths, cx) {
    let text = this.composer.value;
    for (const p of paths) {
      if (IMAGE.test(p)) {
        this.attachImage(this.composer.addChip(p, { pending: true }), cx);
        continue;
      }
      const rel = this.cwd && p.startsWith(this.cwd + "/") ? p.slice(this.cwd.length + 1) : p;
      text += (text && !/\s$/.test(text) ? " " : "") + `@${rel} `;
    }
    if (text !== this.composer.value) this.composer.set(text);
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // A dropped image's chip holds the dropped file until the host has made the chat's copy
  // (attach_image), which the chip can show: a send in between carries the file itself, and a copy
  // the chip no longer holds goes again. A file the host refuses leaves with its reason. An older
  // host has no attach_image: the chip keeps the file.
  attachImage(chip, cx) {
    cx.spawn(async (cx) => {
      try {
        const { path, size } = await this.req("attach_image", { path: chip.path }, cx);
        if (this.composer.chips.includes(chip)) Object.assign(chip, { path, size: size ?? null });
        else this.req("detach_image", { path }).catch(() => {});
      } catch (e) {
        const i = this.composer.chips.indexOf(chip);
        if (i >= 0 && !/^Unknown op/.test(message(e))) {
          this.composer.removeChip(i);
          this.flash(message(e), cx);
        }
      }
      chip.pending = false;
      this.debug.mark();
      cx.notify();
    });
  }

  // ---- menus and pickers --------------------------------------------------------

  updateMenu(cx) {
    const w = this.composer.wanted();
    if (!w) {
      this.composer.menu = null;
      return;
    }
    const prev = this.composer.menu;
    if (w.kind === "slash") {
      const list = w.skillsOnly ? this.commandList().filter((c) => c.source === "skill") : this.commandList();
      const items = slashItems(list, w.query);
      const same = prev?.kind === "slash" && prev.query === w.query && prev.start === w.start;
      const sel = same ? Math.min(prev.sel, Math.max(0, items.length - 1)) : 0;
      this.composer.menu = items.length ? { kind: "slash", query: w.query, items, sel, start: w.start, skillsOnly: Boolean(w.skillsOnly) } : null;
      return;
    }
    // # picks a project board task (the board's, as it last loaded them) to attach.
    if (w.kind === "tasks") {
      const seen = new Set(), all = Object.values(globalThis.projectBoardKept?.spaces ?? {}).flatMap((s) => s.tasks ?? [])
        .filter((x) => !x.draft && x.key && !seen.has(x.key) && seen.add(x.key));
      const items = all.map((x) => ({ x, r: rank(`${x.key} ${x.title}`, w.query) })).filter((e) => e.r > 0)
        .sort((a, b) => b.r - a.r).slice(0, 50).map((e) => e.x);
      const sel = prev?.kind === "tasks" && prev.query === w.query ? Math.min(prev.sel, Math.max(0, items.length - 1)) : 0;
      this.composer.menu = items.length ? { kind: "tasks", query: w.query, items, sel } : null;
      return;
    }
    if (prev?.kind === "files" && prev.query === w.query) return;
    const menu = { kind: "files", query: w.query, items: prev?.kind === "files" ? prev.items : [], sel: 0, loading: true };
    this.composer.menu = menu;
    const token = (this.filesToken = (this.filesToken ?? 0) + 1);
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("files", { query: w.query, limit: 50 }, cx);
        if (token !== this.filesToken || this.composer.menu !== menu) return;
        menu.items = d?.files ?? [];
        menu.loading = false;
        if (!menu.items.length) this.composer.menu = null;
      } catch {
        if (this.composer.menu === menu) this.composer.menu = null;
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The slash commands: the host's (built-ins, then the agent's).
  commandList() {
    return this.store.state.commands ?? [];
  }

  // The shortcut a slash command shares, for the menu: "⇧⌘M" beside /model.
  slashKey(name) {
    const a = { model: "model", thinking: "effort", resume: "resume", tui: "tui" }[name];
    return a ? keyHint(a) : null;
  }

  pickMenu(i, cx, { complete = false } = {}) {
    const m = this.composer.menu;
    const it = m?.items?.[i ?? m.sel];
    if (!it) return;
    if (m.kind === "files") {
      this.composer.insertFile(it);
    } else if (m.kind === "tasks") {
      this.composer.set(this.composer.value.replace(/(^|\s)#[^\s#]*$/, "$1"));
      this.composer.menu = null;
      const a = taskAttachment(it);
      if (!this.comments().some((q) => q.id === a.id)) this.setComments([...this.comments(), a]);
    } else if (it.source === "skill") { // a pill; the person goes on typing
      this.composer.insertSkill({ command: it.name, name: it.name.replace(/^skill:/, "") });
    } else if (complete || /^</.test(it.args ?? "")) { // required args: complete, let the person type them
      this.composer.set(`/${it.name} `);
      this.composer.menu = null;
    } else {
      this.composer.set(`/${it.name}`);
      this.composer.menu = null;
      this.send(cx);
    }
    // A command that opened a picker (/resume, /thinking) leaves the keyboard in it.
    if (this.picker) this.picker.focus();
    else this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  openPicker(picker, cx) {
    // A press outside the picker closed it on the way to the chip that opens it: a toggle, not a reopen.
    if (this.pickerClosed?.kind === picker.kind && Date.now() - this.pickerClosed.at < 350) return;
    this.picker = picker;
    this.composer.menu = null;
    picker.focus();
    this.debug.mark();
    cx.notify();
  }

  closePicker(cx) {
    this.picker = null;
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // A press outside the open menu or picker closes it (the composer keeps its text).
  outside(cx) {
    if (this.picker) {
      this.pickerClosed = { kind: this.picker.kind, at: Date.now() };
      this.closedBy = "outside";
      return this.closePicker(cx);
    }
    if (this.composer.menu) {
      this.composer.menu = null;
      this.closedBy = "outside";
      this.debug.mark();
      cx.notify();
    }
  }

  // The mouse wheel over the open menu or picker: its rows move, the selection stays.
  wheel(dy, cx) {
    const m = this.picker ?? this.composer.menu;
    if (!m) return;
    const moved = this.picker ? this.picker.wheel(dy) : wheelMenu(m, dy, m.items?.length ?? 0);
    this.debug.mark();
    if (moved) cx.notify();
  }

  // The chat-scoped shortcuts (shortcuts.js, KEYS.md). The same actions for
  // every agent; one it can't do says so.
  shortcut(a, cx) {
    this.lastShortcut = { action: a, at: Date.now() };
    this.log(`shortcut ${a}`);
    const caps = this.caps();
    const toggle = (kind, open) => (this.picker?.kind === kind ? this.closePicker(cx) : open());
    switch (a) {
      case "steer": return this.send(cx);
      case "followUp": return this.send(cx, "followUp");
      case "model": return toggle("model", () => this.openModelPicker(cx));
      case "effort":
        if (!this.hasThinking()) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx);
        return toggle("thinking", () => this.openThinkingPicker(cx));
      case "cycleEffort": return this.cycleEffort(cx);
      case "mode": return toggle("permission", () => this.openModePicker(cx));
      case "cycleMode": return this.cycleMode(cx);
      case "stop":
        if (!this.store.working()) return this.flash("Nothing to stop", cx);
        return this.abort(cx);
      case "tui":
        if (caps?.tui === false) return this.flash(`${this.providerName()} has no terminal UI to continue in`, cx);
        return this.startHandoff("session", "tui", cx);
      case "resume": return toggle("sessions", () => this.openSessionsPicker(cx));
      case "latest": this.timeline.toBottom(); break;
      case "focusComposer":
        if (this.picker) this.picker = null;
        this.composer.focus();
        break;
      case "newChat": return this.newChat(cx);
      default: this.log(`unknown shortcut ${a}`);
    }
    this.debug.mark();
    cx.notify();
  }

  hasThinking() {
    return this.thinkingLevels().length > 0;
  }

  // Shift+Tab: the agent's next permission mode (Ask → Accept edits → Plan → …);
  // an agent with none (Pi) cycles the thinking level instead, as its own TUI does.
  cycleMode(cx) {
    const s = this.store.state;
    const modes = this.caps()?.permissionModes ?? [];
    if (!modes.length) return this.cycleEffort(cx);
    const i = modes.findIndex((m) => m.id === s.permissionMode);
    const next = modes[(i + 1) % modes.length];
    this.flash(`Mode: ${next.label}`, cx);
    this.fire("set_permission_mode", { mode: next.id }, cx);
  }

  // The next thinking level (effort) the current model allows, wrapping around.
  cycleEffort(cx) {
    if (!this.hasThinking()) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx);
    const levels = this.thinkingLevels();
    if (!levels.length) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx);
    const next = levels[(levels.indexOf(this.store.state.thinking) + 1) % levels.length]; // unknown or unset: the first
    this.flash(`Thinking: ${next}`, cx);
    this.fire("set_thinking", { level: next }, cx);
  }

  // A queued row (chrome.js queueChips): × removes it, ⇄ moves it to the other
  // lane, a click takes it back into the composer (sending re-queues it).
  queueRow(op, id, cx) {
    const q = /** @type {{steeringIds?: (string | null)[]}} */ (this.store.state.queue);
    const lane = q?.steeringIds?.includes(id) ? "steer" : "followUp";
    if (op === "remove") return this.fire("queue_remove", { message: id }, cx);
    if (op === "move") {
      const to = lane === "steer" ? "followUp" : "steer";
      this.flash(to === "steer" ? "Steering with it now" : "Moved to the follow-ups: it goes after this run", cx);
      return this.fire("queue_move", { message: id, to }, cx);
    }
    if (op === "edit") {
      return this.fire("queue_edit", { message: id }, cx, (d, cx) => {
        const now = this.composer.value.replace(/\s+$/, "");
        this.composer.set(now.trim() ? `${now}\n\n${d?.text ?? ""}` : d?.text ?? "");
        for (const p of d?.images ?? []) this.composer.addChip(p);
        this.editingQueued = { lane };
        this.composer.focus();
        const k = chordOf("steer") === "enter" || !chordOf("steer") ? "Enter" : keyHint("steer");
        this.flash(lane === "followUp" ? `Editing a follow-up: ${k} queues it again` : `Editing a steer: ${k} steers with it`, cx);
        this.debug.mark();
      });
    }
    this.log(`unknown queue control ${op}`);
  }

  // A new chat tab beside this one: same agent, this folder, or `cwd` on `session` (/resume, another folder's).
  newChat(cx, { cwd = this.cwd, session = null } = {}) {
    const place = this.findPlace();
    const provider = this.providerId();
    const chat = `c-${randomBytes(4).toString("hex")}`;
    const hostEnv = props()?.hostEnv; // (E2E: the fake agent's scenario)
    this.lastNewChat = chat;
    run("tab.new", { name: provider, ...(place?.space ? { space: place.space } : {}), mod: MOD,
      props: { chat, provider, ...(cwd ? { cwd } : {}), ...(session ? { session } : {}), ...(hostEnv ? { hostEnv } : {}) } });
    this.debug.mark();
  }

  // Local edit: the footer's Worktree box (chrome.js), in a git repo, until the chat's first message starts it
  // (launch). null: not shown. Ticked: launch makes a new worktree and starts the chat there.
  worktreeBox() {
    if (this.sub || this.readOnly || !this.inRepo || !this.conn.hold || this.launching) return null;
    return { on: this.worktreeWanted };
  }

  toggleWorktree(cx) {
    this.worktreeWanted = !this.worktreeWanted;
    this.debug.mark();
    cx.notify();
  }

  // Local edit: a held chat's start, on its first request that needs a host (req): the worktree the box asked for,
  // the host in it, then the model, thinking and mode picked meanwhile, before that request goes.
  // launchStep: what the banner says meanwhile.
  async launch(cx) {
    const step = (text) => { this.launchStep = text; this.debug.mark(); cx?.notify(); };
    const s = this.store.state;
    const worktree = this.inRepo ? this.worktreeWanted : null; // outside a repo the box wasn't offered: keep the last choice
    const space = this.spaceId();
    if (!this.readOnly) rememberPrefill(this.providerId(), (p) => { // a read-only chat's choices aren't the next chat's
      const pick = (prev) => ({ ...prev, model: s.model ?? null, thinking: s.thinking ?? null, permissionMode: s.permissionMode ?? null, ...(worktree != null ? { worktree } : {}) });
      p.last = pick(p.last);
      if (space) (p.spaces ??= {})[space] = pick(p.spaces[space]);
    });
    try {
      if (this.worktreeWanted) {
        step("Making a new worktree…");
        // A branch that can't be checked out (a fork's PR, not on origin): the chat starts in its folder instead.
        const path = this.checkout
          ? await checkoutWorktree(this.cwd, this.checkout).catch((e) => void notify({ title: `No worktree on ${this.checkout}`, body: message(e), level: "warning" }))
          : await newWorktree(this.cwd, this.branch);
        if (path && path !== this.cwd) {
          this.worktreeOf = this.cwd;
          this.cwd = this.conn.o.cwd = path;
        }
      }
      step(`Starting ${this.providerName()}${this.worktreeOf ? " in the worktree" : ""}…`);
      this.launched = true;
      await this.conn.wake();
      // The agent's own state (its model, the levels and modes it has) comes once it's up (remember).
      if (!this.agentUp()) await new Promise((resolve) => (this.whenUp = resolve));
      for (const [op, args] of Object.entries(this.picks)) await this.conn.req(op, args).catch((e) => this.flash(`${op}: ${message(e)}`, cx));
      this.picks = {};
    } finally {
      this.launchStep = null;
    }
  }

  agentUp() {
    return this.store.loaded && this.store.state.phase !== "starting";
  }

  // Local edit: what a held chat answers itself, so nothing before its first message starts its host. undefined:
  // the host's to answer (launch).
  offline(op, args) {
    if (PICK_OPS.includes(op)) return this.pick(op, args);
    if (op === "models") return this.pre?.models ? { models: this.pre.models } : undefined;
    if (op === "files" && this.inRepo) return searchFiles(this, args.query, args.limit).then((r) => r ?? { files: [] });
    if (op === "clipboard_image" && PLATFORM.mac) return clipboardPng(this.chat);
    if (op === "attach_image") return { path: args.path, size: null }; // the chip keeps the file: a send carries it
    if (op === "detach_image") return {};
    return undefined;
  }

  // A model, thinking level or mode picked in a held chat: shown now, applied by launch.
  pick(op, args) {
    const s = this.store.state;
    if (op === "set_model") {
      const id = args.modelId ?? args.model;
      const m = (this.pre?.models ?? []).find((x) => (args.provider ? x.provider === args.provider && x.id === id : x.id === id || `${x.provider}/${x.id}` === id));
      this.store.state = { ...s, model: m ?? { provider: args.provider ?? null, id } };
      this.picks[op] = m ? { provider: m.provider, modelId: m.id } : args;
    } else if (op === "set_thinking") {
      this.store.state = { ...s, thinking: args.level };
      this.picks[op] = args;
    } else {
      this.store.state = { ...s, permissionMode: args.mode };
      this.picks[op] = args;
    }
    this.debug.mark();
    return {};
  }

  // Local edit: keeps what this host says its agent has for the next held chat (loadPrefill), and its model list once.
  // A chat launch started: its first state is a new session's defaults (before launch applies the picks).
  // `delta`: the record's state (a snapshot's whole, a patch's changes).
  remember(delta) {
    if (this.conn.hold || this.sub || !this.agentUp()) return;
    const first = !this.kept;
    // The store replaces its state, never changes it: `s` stays the defaults while launch's picks go.
    const s = this.store.state;
    if (this.whenUp) { this.whenUp(); this.whenUp = null; }
    if (!first && !delta.capabilities && !delta.commands) return;
    this.kept = true;
    const provider = this.providerId();
    const folder = this.worktreeOf ?? this.cwd;
    rememberPrefill(provider, (p) => {
      if (first && this.launched) p.defaults = { model: s.model ?? null, thinking: s.thinking ?? null, permissionMode: s.permissionMode ?? null };
      if (s.capabilities) p.caps = s.capabilities;
      if (s.commands?.length && folder) {
        p.commands ??= {};
        delete p.commands[folder]; // (to the end: the newest folders stay)
        p.commands[folder] = s.commands;
      }
    });
    if (first) this.conn.req("models").then((d) => d?.models?.length && rememberPrefill(provider, (p) => { p.models = d.models; }), () => {});
  }

  openModelPicker(cx) {
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("models", {}, cx);
        const cur = this.store.state.model;
        const models = [...(d?.models ?? [])].sort((a, b) => Number(Boolean(b.enabled)) - Number(Boolean(a.enabled)));
        const rows = (provider) => models.filter((m) => !provider || m.provider === provider)
          .map((m) => ({ value: `${m.provider}/${m.id}`, label: m.name || m.id, detail: `${m.provider}/${m.id}${m.enabled ? "" : " · not enabled"}`, current: cur && cur.provider === m.provider && cur.id === m.id, m }));
        // One tab per provider, after All, so a model is picked from one account at a
        // time. In id order: the agent lists its models in no order the tabs can keep.
        const providers = [...new Set(models.map((m) => m.provider))].sort();
        const tabs = [{ label: "All", provider: null }, ...providers.map((p) => ({ label: modelTab(p), provider: p }))];
        const picker = new Picker("model", "Model", rows(null), (it, cx) => {
          this.closePicker(cx);
          this.fire("set_model", { provider: it.m.provider, modelId: it.m.id }, cx);
        }, {
          hint: keyHint("model"),
          scopes: providers.length < 2 ? null
            : {
              labels: tabs.map((x) => x.label), index: 0,
              onChange: (i, cx) => { picker.setItems(rows(tabs[i].provider), {}, cx); this.debug.mark(); },
            },
        });
        this.openPicker(picker, cx);
      } catch (e) {
        this.flash(`models: ${message(e)}`, cx);
      }
    });
  }

  openThinkingPicker(cx) {
    const cur = this.store.state.thinking ?? "off";
    const items = this.thinkingLevels().map((l) => ({ value: l, label: l, current: l === cur }));
    this.openPicker(new Picker("thinking", "Thinking level", items, (it, cx) => {
      this.closePicker(cx);
      this.fire("set_thinking", { level: it.value }, cx);
    }, { hint: keyHint("effort") }), cx);
  }

  // Permission modes (capabilities.permissionModes): Ask, Accept edits, Plan… as the agent names them.
  openModePicker(cx) {
    const s = this.store.state;
    const items = (s.capabilities?.permissionModes ?? []).map((m) => ({ value: m.id, label: m.label, detail: m.description ?? "", current: m.id === s.permissionMode }));
    if (!items.length) return this.flash(`${this.providerName()} has no permission modes`, cx);
    this.openPicker(new Picker("permission", "Permission mode", items, (it, cx) => {
      this.closePicker(cx);
      this.fire("set_permission_mode", { mode: it.value }, cx);
    }, { hint: keyHint("mode") }), cx);
  }

  // What the agent can do (state.capabilities); null until the host says.
  caps() {
    return this.store.state.capabilities ?? null;
  }

  thinkingLevels() {
    return this.caps()?.thinkingLevels ?? [];
  }

  providerId() {
    return this.store.state.provider ?? this.conn.provider ?? this.provider ?? DEFAULT_PROVIDER;
  }

  providerName() {
    return this.store.state.providerName ?? PROVIDER_NAMES[this.providerId()] ?? "the agent";
  }

  // /resume: this folder's sessions, or every folder's (Tab, as in Pi's own picker),
  // every one, newest first. The host searches them (name, first message, folder) as
  // the filter changes, and is asked again while it's still reading them (`loading`).
  // This folder's switches this chat; another folder's opens in a chat tab there.
  openSessionsPicker(cx) {
    const SCOPES = ["cwd", "all"];
    let seq = 0;
    const row = (s, scope, now) => ({
      value: s.path, s, current: s.path === this.store.state.sessionFile,
      label: oneLine(s.name || s.firstMessage) || s.path.split("/").pop(),
      meta: [scope === "all" && s.cwd ? tildePath(s.cwd, this.homeDir) : null, s.messageCount == null ? null : plural(s.messageCount, "message"), relTime(s.modified, now)]
        .filter(Boolean).join(" · "),
    });
    const load = (cx, refresh) => {
      const n = ++seq;
      const live = () => n === seq && this.picker === picker;
      cx.spawn(async (cx) => {
        try {
          for (let again = refresh; ; again = false) {
            const scope = SCOPES[picker.scopes.index];
            const d = await this.req("sessions", { scope, query: picker.query, refresh: again }, cx);
            if (!live()) return;
            const now = Date.now();
            picker.empty = scope === "all" ? "No sessions yet" : "No sessions in this folder yet";
            // A host from before this picker (a chat open across the upgrade) ignores `query`, has no
            // `loading`: the picker filters what it sent itself, as it did then.
            if (d && !("loading" in d)) picker.onQuery = null;
            picker.setItems((d?.sessions ?? []).map((s) => row(s, scope, now)), { progress: d?.loading ?? null }, cx);
            this.debug.mark();
            cx.notify();
            if (!d?.loading) return;
            await cx.sleep(300);
            if (!live()) return;
          }
        } catch (e) {
          if (!live()) return;
          picker.setItems([], {}, cx);
          this.flash(`sessions: ${message(e)}`, cx);
        }
      });
    };
    const picker = new Picker("sessions", "Resume a session", [], (it, cx) => {
      this.closePicker(cx);
      // (A host older than `here` lists only this folder's.)
      if (it.s.here !== false || !it.s.cwd) this.fire("switch_session", { path: it.value }, cx);
      else this.newChat(cx, { cwd: it.s.cwd, session: it.value });
    }, {
      hint: keyHint("resume"), loading: true,
      scopes: { labels: ["This folder", "All folders"], index: 0, onChange: (_i, cx) => load(cx, true) },
      onQuery: (cx) => load(cx, false),
    });
    this.openPicker(picker, cx);
    load(cx, true);
  }

  // /fork: the person's messages, newest first. The pick makes a new session up to
  // that message (the agent's own fork; this one stays as it was) and puts the
  // message back in the composer, to edit and send.
  openForkPicker(cx) {
    if (this.sub) return this.flash("/rewind isn't available in a sub-agent's chat: its parent drives this session", cx);
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("fork_points", {}, cx);
        const items = (d?.points ?? []).map((p, i) => ({ value: p.id, label: oneLine(p.text) || "(an image)", detail: i === 0 ? "the last message" : null }));
        if (!items.length) return this.flash("Nothing to rewind to yet", cx);
        this.openPicker(new Picker("fork", "Rewind to a message", items, (it, cx) => {
          this.closePicker(cx);
          this.fire("fork", { point: it.value }, cx, (r, cx) => {
            this.composer.set(r?.text ?? "");
            this.composer.focus();
          });
        }), cx);
      } catch (e) {
        this.flash(`fork: ${message(e)}`, cx);
      }
    });
  }

  // Local edit: /fork: a new agent in a new tab, in its own worktree (a new branch from this one's HEAD) with this
  // one's uncommitted changes, and a copy of its history: all of it, or up to a message picked, which then goes in
  // the fork's composer. Its host carries the label shepherdr.forked-from (this one's host), for the sidebar and
  // Summary. /rewind is the old in-place fork. Claude Code only so far (the host's forkFrom).
  openForkAgentPicker(cx) {
    if (this.sub) return this.flash("/fork isn't available in a sub-agent's chat: its parent drives this session", cx);
    const provider = this.store.state.provider ?? this.conn.provider ?? this.provider ?? DEFAULT_PROVIDER;
    if (provider !== "claude") return this.flash("/fork into a new agent works with Claude Code only so far (/rewind forks in place)", cx);
    const from = this.store.state.sessionFile;
    if (!from || !this.cwd || this.conn.hold) return this.flash("Nothing to fork yet: send a message first", cx);
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("fork_points", {}, cx);
        const points = d?.points ?? [];
        const texts = new Map(points.map((p) => [p.id, p.text]));
        const items = [{ value: "", label: "Everything so far", detail: "carry on from here" },
          ...points.map((p) => ({ value: p.id, label: oneLine(p.text) || "(an image)", detail: "before this message" }))];
        this.openPicker(new Picker("fork", "Fork into a new agent", items, (it, cx) => {
          this.closePicker(cx);
          this.forkAgent(from, it.value || null, it.value ? texts.get(it.value) ?? "" : "", cx);
        }), cx);
      } catch (e) {
        this.flash(`fork: ${message(e)}`, cx);
      }
    });
  }

  forkAgent(from, at, text, cx) {
    const space = this.findPlace()?.space ?? null;
    const of = this.conn.hostTerminal()?.address ?? null;
    const name = `${this.displayName()} (fork)`;
    this.flash("Forking: making a worktree…", cx);
    cx.spawn(async (cx) => {
      try {
        const path = await newWorktree(this.cwd);
        const carried = await copyChanges(this.cwd, path);
        this.log(`fork: worktree ${path}${carried ? " with this one's changes" : ""}, session ${from} at ${at ?? "its end"}`);
        run("tab.new", { name: name.length > 32 ? name.slice(0, 31) + "…" : name, ...(space ? { space } : {}), mod: MOD,
          props: { chat: `c-${randomBytes(4).toString("hex")}`, provider: "claude", cwd: path, forkFrom: from,
            ...(at ? { forkAt: at } : {}), ...(of ? { forkOf: of } : {}), ...(text ? { text } : {}) } });
      } catch (e) {
        this.flash(`fork: ${message(e)}`, cx);
      }
    });
  }

  // ---- keys ---------------------------------------------------------------------

  action(a, cx) {
    this.log(`action ${a}`);
    const pk = this.picker;
    const m = this.composer.menu?.items?.length ? this.composer.menu : null;
    const dlg = this.store.state.dialog;
    // A permission or questions card, the composer empty: 1–9, ↑↓, Space, Enter, Esc answer it.
    if (!pk && !m && dlg && this.composer.askCard && !this.composer.value.trim() && this.askAction(a, dlg, cx)) {
      this.debug.mark();
      cx.notify();
      return;
    }
    if (!pk && !m && dlg && this.composer.dialogKeys && !this.composer.value.trim() && ["herdrchat_up", "herdrchat_down", "herdrchat_enter"].includes(a)) {
      const n = dlg.method === "select" ? (dlg.options ?? []).length : 2;
      if (a === "herdrchat_enter") {
        if (dlg.method === "select") this.answer("value", dlg.options[this.dialog.sel], cx);
        else this.answer("confirm", this.dialog.sel === 0, cx);
      } else if (n) this.dialog.sel = (this.dialog.sel + (a === "herdrchat_up" ? -1 : 1) + n) % n;
    } else if (pk) {
      if (a === "herdrchat_up") pk.move(-1);
      else if (a === "herdrchat_down") pk.move(1);
      else if (a === "herdrchat_enter") pk.choose(null, cx);
      else if (a === "herdrchat_tab") pk.tab(cx);
      else if (a === "herdrchat_escape") this.closePicker(cx);
    } else if (a === "herdrchat_up" && m) this.composer.moveSel(-1);
    else if (a === "herdrchat_down" && m) this.composer.moveSel(1);
    else if (a === "herdrchat_enter" && m) return this.pickMenu(null, cx);
    else if (a === "herdrchat_tab" && m) return this.pickMenu(null, cx, { complete: true });
    else if (a === "herdrchat_up") this.composer.recall(this.store.sentPrompts(), -1);
    else if (a === "herdrchat_down") this.composer.recall(this.store.sentPrompts(), 1);
    else if (a === "herdrchat_enter") this.send(cx);
    else if (a === "herdrchat_stop") this.abort(cx);
    else if (a === "herdrchat_escape") {
      if (m) this.composer.menu = null;
      else if (this.store.state.dialog) this.answer("cancel", null, cx);
      else if (this.store.working()) this.abort(cx);
      else if (this.peekMode) return this.closePeek();
    }
    this.debug.mark();
    cx.notify();
  }

  askAction(a, d, cx) {
    const digit = /^herdrchat_digit_(\d)$/.exec(a);
    if (d.method === "permission") {
      const n = (d.choices ?? []).length;
      if (digit) return this.answer("choice", this.dialog.choiceFor(d, Number(digit[1])), cx), true;
      if (a === "herdrchat_enter") return this.answer("choice", this.dialog.choiceFor(d, "enter"), cx), true;
      if (a === "herdrchat_escape") {
        const deny = this.dialog.choiceFor(d, "escape");
        if (deny) this.answer("choice", deny, cx); else this.answer("cancel", null, cx);
        return true;
      }
      if ((a === "herdrchat_up" || a === "herdrchat_down") && n) { this.dialog.sel = (this.dialog.sel + (a === "herdrchat_up" ? -1 : 1) + n) % n; return true; }
      return false;
    }
    if (d.method === "questions") {
      const key = /^herdrchat_(up|down|space|enter)$/.exec(a)?.[1];
      if (a === "herdrchat_escape") this.answer("cancel", null, cx);
      else if (digit) this.dialog.form.digit(Number(digit[1]));
      else if (key) { const ans = this.dialog.form.key(key); if (ans) this.answer("answers", ans, cx); }
      else return false;
      return true;
    }
    return false;
  }

  answer(kind, value, cx) {
    const d = this.store.state.dialog;
    if (!d) return;
    let args;
    if (kind === "cancel") args = { dialog: d.id, cancelled: true };
    else if (kind === "confirm") args = { dialog: d.id, confirmed: Boolean(value) };
    else if (kind === "submit") args = { dialog: d.id, value: this.dialog.value() };
    else if (kind === "choice") { if (!value) return; args = { dialog: d.id, ...value }; }
    else if (kind === "answers") { if (!value) return; args = { dialog: d.id, answers: value }; }
    else args = { dialog: d.id, value };
    this.lastAnswer = { ...args, at: Date.now() };
    this.fire("dialog_answer", args, cx);
    this.composer.focus();
  }

  toggle(id, cx) {
    if (id.startsWith("g-")) {
      const r = buildRows(this.store.items, this.store.state).find((x) => x.id === id);
      const now = this.groups.get(id) ?? (r ? defaultOpen(r) : false);
      this.groups.set(id, !now);
      this.animateGroup(id, now ? "close" : "open", cx);
    } else if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
    if (id.startsWith("code:")) this.setCodeProps(id.slice(5), null, cx);
    this.debug.mark();
    cx.notify();
  }

  // A group's cards slide open or shut: step 0 draws the start height, step
  // 1 the end one (the transition runs natively between them), then the
  // explicit height goes. `groupH` keeps each open group's natural height.
  animateGroup(id, target, cx) {
    const a = { target, step: 0, h: this.groupH.get(id) ?? null, at: Date.now() };
    this.groupAnims.set(id, a);
    cx.spawn(async (cx) => {
      if (target === "close" || a.h != null) {
        await cx.sleep(20);
        if (this.groupAnims.get(id) !== a) return;
        a.step = 1;
        cx.notify();
      }
      await cx.sleep(240);
      if (this.groupAnims.get(id) === a) { this.groupAnims.delete(id); cx.notify(); }
    });
  }

  // h: as on_size_change reports it (window pt); kept in layout px, the unit .h() takes.
  groupMeasured(id, pt, cx) {
    const h = pt / uiScale();
    if (Math.abs((this.groupH.get(id) ?? -1) - h) < 0.01) return;
    this.groupH.set(id, h);
    const a = this.groupAnims.get(id);
    if (a?.target === "open" && a.h == null) {
      a.h = h;
      a.step = 1;
      cx.notify();
    }
  }

  // While a scroll slides rows under the pointer, every row it crosses would re-render the chat: the hover
  // changes are held (hoverWant) and the last one lands once the scroll stops (hoverLater).
  setHover(id, on, cx) {
    const cur = this.hoverWant ? this.hoverWant.hover : this.hover;
    const next = on ? id : cur === id ? null : cur;
    if (this.timeline.scrolling()) return this.hoverLater({ hover: next, svgHover: this.hoverWant?.svgHover ?? this.svgHover ?? null }, cx);
    this.hoverWant = null;
    if (next === this.hover) return;
    this.hover = next;
    this.debug.mark();
    cx.notify();
  }

  // The diagram under the pointer (rich.js shows its ⤢ enlarge hint).
  setSvgHover(key, on, cx) {
    const cur = this.hoverWant ? this.hoverWant.svgHover : this.svgHover ?? null;
    const next = on ? key : cur === key ? null : cur;
    if (this.timeline.scrolling()) return this.hoverLater({ hover: this.hoverWant?.hover ?? this.hover ?? null, svgHover: next }, cx);
    this.hoverWant = null;
    if (next === (this.svgHover ?? null)) return;
    this.svgHover = next;
    this.debug.mark();
    cx.notify();
  }

  // A wheel moved the timeline (its handler: the chat's cx). From the first one until the scroll stops, rows
  // and code blocks are built without hover styles (scrollHover): the rows rebuild twice a scroll, not per frame.
  wheeled(cx) {
    if (this.hoverOff) return;
    this.hoverOff = true;
    this.frozenHover = scrollHover.live; // the control under the pointer now keeps its hover look
    for (const v of this.codeViews.values()) cx.notify(v.entity);
    const check = (cx) => {
      if (this.timeline.scrolling()) return void cx.timer.after(100, check);
      this.hoverOff = false;
      for (const v of this.codeViews.values()) cx.notify(v.entity);
      cx.notify();
    };
    cx.timer.after(160, check);
  }

  hoverLater(want, cx) {
    this.hoverWant = want;
    // (A timer stamp, not a flag: the timer can be a retained row's, cancelled if that row's view goes.)
    if (Date.now() - (this.hoverTimer ?? 0) < 500) return;
    this.hoverTimer = Date.now();
    const check = (cx) => {
      if (this.timeline.scrolling()) { this.hoverTimer = Date.now(); return void cx.timer.after(100, check); }
      this.hoverTimer = 0;
      const w = this.hoverWant;
      this.hoverWant = null;
      if (!w || (w.hover === this.hover && w.svgHover === (this.svgHover ?? null))) return;
      this.hover = w.hover;
      this.svgHover = w.svgHover;
      this.debug.mark();
      this.wake(); // the timer may be a retained row's: redraw the chat itself
    };
    cx.timer.after(160, check);
  }

  // The status chips' popover (chrome.js), opened and closed by its trigger.
  setStatusesOpen(open, cx) {
    this.statusesOpen = open;
    this.debug.mark();
    cx.notify();
  }

  // Text selected in a code block (codeview.js), on ⌘C.
  copySelection(text, cx) {
    cx.write_to_clipboard(text);
    this.lastCopy = { id: "code-selection", len: text.length, text: text.slice(0, 500) };
    this.flash(`Copied ${text.length} character${text.length === 1 ? "" : "s"}`, cx);
  }

  copy(id, text, cx) {
    cx.write_to_clipboard(text ?? "");
    this.copiedLen = (text ?? "").length;
    this.copiedAt.set(id, Date.now());
    this.lastCopy = { id, len: (text ?? "").length };
    if (id.startsWith("code:")) this.setCodeProps(id.slice(5), null, cx);
    this.debug.mark();
    cx.notify();
  }

  // Edit and resend: the message's text back in the composer.
  editResend(it, cx) {
    const env = /^\s*<hc from="[^"]*"[^>]*>([\s\S]*?)<\/hc>\s*$/.exec(it.text ?? "");
    this.composer.set(env ? env[1] : typedText(it));
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // Local edit: a message's rewind button. A first click arms it (for 4 s); a second rewinds the conversation to
  // before the message (the host's fork, as /rewind: a new session up to it, its text back in the composer) and
  // first reverts the files changed since (Claude Code's checkpoints; nothing changes if it can't).
  rewindTo(it, cx) {
    if (this.rewindArmed !== it.id) {
      this.rewindArmed = it.id;
      cx.timer.after(4000, () => { if (this.rewindArmed === it.id) { this.rewindArmed = null; cx.notify(); } });
      return cx.notify();
    }
    this.rewindArmed = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // The message's fork point: fork_points has no item ids, so its text, counting from the newest.
        const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();
        const want = norm(typedText(it));
        const users = this.store.items.filter((x) => x.kind === "user" && norm(typedText(x)) === want);
        const nth = users.length - 1 - users.findIndex((x) => x.id === it.id);
        const d = await this.req("fork_points", {}, cx);
        const point = (d?.points ?? []).filter((p) => norm(p.text) === want)[nth];
        if (!point) return this.flash("Can't rewind to that message: it isn't in this session any more", cx);
        const r = await this.req("fork", { point: point.id, files: true }, cx);
        this.composer.set(r?.text ?? "");
        this.composer.focus();
      } catch (e) {
        this.flash(`Rewind: ${message(e)}`, cx);
      }
      cx.notify();
    });
  }

  // An image or diagram, big, in a dialog over the window.
  enlarge(path, size, cx) {
    const rel = homeRel(path, appHome());
    if (!rel) return this.flash("Can't show a file outside the app's folder", cx);
    const w = Math.min(1400, Math.max(320, (size?.w ?? 900) + 48));
    const h = Math.min(1000, Math.max(240, (size?.h ?? 600) + 80));
    this.enlarged = path;
    openOverlay({ mod: MOD, kind: "dialog", width: 0.85, height: 0.85, props: { viewer: { path: rel, w: size?.w ?? null, h: size?.h ?? null, want: [w, h] } } });
    this.debug.mark();
  }

  // An SVG's natural size, from its viewBox / width / height (read once, off
  // render). Raster images come with theirs (items' `imageSizes`): the mod
  // can't read them (no fs.read grant), and a size read late would resize a drawn row.
  svgSize(path) {
    if (!path) return null;
    if (this.svgSizes.has(path)) return this.svgSizes.get(path);
    if (/\.svg$/i.test(path)) (this.svgWanted ??= new Set()).add(path);
    return null;
  }

  loadSizes(cx) {
    const want = [...this.svgWanted];
    this.svgWanted.clear();
    for (const p of want) this.svgSizes.set(p, null);
    cx.spawn(async (cx) => {
      for (const p of want) {
        try {
          const sz = await readSvgSize(p);
          if (sz) this.svgSizes.set(p, sz);
        } catch {}
      }
      cx.notify();
    });
  }

  // A file a tool touched, in an editor (files.js).
  openFile(path, line, cx) {
    const me = this.myPane();
    const abs = path.startsWith("/") ? path : `${this.cwd ?? this.store.state.cwd}/${path}`;
    this.lastOpen = { path: abs, line, at: Date.now(), how: null };
    cx.spawn(async (cx) => {
      try {
        const r = await openFile({ path: abs, line, cwd: this.cwd ?? this.store.state.cwd, pane: me?.pane, tab: me?.tab, space: this.place?.space });
        this.lastOpen.how = r.how;
        if (r.terminal) {
          this.editorTerm = { address: r.terminal, at: Date.now(), seen: false };
        }
      } catch (e) {
        this.lastOpen.how = "failed";
        this.flash(`open ${path}: ${message(e)}`, cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // Extension statuses: the non-empty ones, minus those hidden from the footer.
  visibleStatuses() {
    if (this.caps()?.extensionUi === false) return []; // this agent has no extension UI
    const hidden = new Set(this.prefs.hiddenStatuses);
    return this.store.state.statuses.map((x) => ({ key: x.key, spans: x.spans, text: spansText(x.spans).trim() }))
      .filter((x) => x.text && !hidden.has(x.key));
  }

  hiddenStatuses() {
    const hidden = new Set(this.prefs.hiddenStatuses);
    return this.store.state.statuses.filter((x) => hidden.has(x.key) && spansText(x.spans).trim());
  }

  widgetOpen(key) {
    return Boolean(this.prefs.widgetsOpen[key]);
  }

  more(id, cx) {
    this.fire("tool_output", { item: id }, cx, (d) => {
      this.full.set(id, d?.text ?? "");
      this.debug.mark();
    });
  }

  // The click handlers' code, by name (also `shepherdr-chat.click:<name>`).
  control(name, cx) {
    const what = name;
    const d = this.store.state.dialog;
    switch (what) {
      case "chip:model": return this.openModelPicker(cx);
      case "chip:thinking": return this.openThinkingPicker(cx);
      case "chip:permission": return this.openModePicker(cx);
      case "handoff:return": return this.returnToChat(cx);
      case "handoff:show": return this.showHandoff(cx);
      case "handoff:close": return this.closeTui(cx);
      case "handoff:cancel": this.confirmClose = null; break;
      case "conflict:go": return this.goToConflict(cx);
      case "conflict:take": return this.fire("take_over", {}, cx);
      case "statuses": return this.setStatusesOpen(!this.statusesOpen, cx);
      case "update:restart": this.updater.want(); break;
      case "branch": {
        const what = this.store.state.git?.name;
        if (!what) return;
        cx.write_to_clipboard(what);
        this.copiedLen = what.length;
        this.lastCopy = { id: "branch", len: what.length, text: what };
        return this.flash(`Copied ${what}`, cx);
      }
      case "status:toggle-hidden": this.showHidden = !this.showHidden; break;
      case "plan": this.planOpen = !this.planOpen; break;
      case "latest": this.timeline.toBottom(); break;
      case "send": return this.send(cx);
      case "peek:tab": return this.openAsTab(cx);
      case "peek:close": return this.closePeek();
      case "stop": return this.abort(cx);
      case "restart":
        if (this.conn.status === "stopped" || this.conn.status === "failed") { this.byeAt = null; this.conn.restart(); }
        else this.fire("resume", {}, cx);
        break;
      case "dialog:submit": return this.answer("submit", null, cx);
      case "dialog:cancel": return this.answer("cancel", null, cx);
      default:
        if (what.startsWith("dialog:choice:")) {
          const ch = d?.choices?.find((x) => x.id === what.slice(14));
          if (ch) return this.answer("choice", this.dialog.choiceAnswer(ch), cx);
          break;
        }
        if (what.startsWith("dialog:reason:")) { this.dialog.field?.set_value?.(what.slice(14)); break; }
        if (what.startsWith("dialog:other:")) { // dialog:other:<question index>:<text>
          const [qi, ...rest] = what.slice(13).split(":");
          this.dialog.form?.setOther(Number(qi), rest.join(":"));
          break;
        }
        if (what.startsWith("picker:scope:")) return this.picker?.scope(Number(what.slice(13)), cx);
        if (what.startsWith("picker:")) return this.picker?.choose(Number(what.slice(7)), cx);
        if (what.startsWith("copy:")) {
          const it = this.store.get(what.slice(5));
          if (it) this.copy(`msg:${it.id}`, it.kind === "user" ? typedText(it) : it.text ?? "", cx);
          break;
        }
        if (what.startsWith("edit:")) {
          const it = this.store.get(what.slice(5));
          if (it) this.editResend(it, cx);
          break;
        }
        if (what.startsWith("enlarge:chip:")) {
          const ch = this.composer.chips[Number(what.slice(13))];
          if (ch) this.enlarge(ch.path, ch.size, cx);
          break;
        }
        if (what.startsWith("chip-x:")) {
          this.composer.removeChip(Number(what.slice(7)));
          break;
        }
        if (what.startsWith("enlarge:")) {
          const [, id, k] = what.split(":");
          const it = this.store.get(id);
          const svg = it?.blocks?.[Number(k)]?.svg;
          const img = svg ?? it?.images?.[Number(k)] ?? it?.imagePaths?.[Number(k)];
          if (img) this.enlarge(img, svg ? this.svgSize(svg) : it.imageSizes?.[Number(k)] ?? null, cx);
          break;
        }
        if (what.startsWith("open:")) {
          const it = this.store.get(what.slice(5));
          const d = it?.detail;
          if (d?.path) this.openFile(d.path, lineOf(d), cx);
          break;
        }
        if (what.startsWith("queue:")) {
          const [, op, id] = what.split(":");
          return this.queueRow(op, id, cx);
        }
        if (what.startsWith("widget:")) {
          const k = what.slice(7);
          this.prefs.widgetsOpen[k] = !this.prefs.widgetsOpen[k];
          savePrefs(this.prefs);
          break;
        }
        if (what.startsWith("status:hide:") || what.startsWith("status:show:")) {
          const k = what.slice(12);
          const set = new Set(this.prefs.hiddenStatuses);
          if (what.startsWith("status:hide:")) set.add(k); else set.delete(k);
          this.prefs.hiddenStatuses = [...set];
          savePrefs(this.prefs);
          break;
        }
        this.log(`unknown control ${name}`);
    }
    this.debug.mark();
    cx.notify();
  }

  commands(cx) {
    const queue = [];
    let wake = null;
    cx.spawn(async () => {
      for (;;) {
        queue.push(await nextCommand());
        if (wake) wake();
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        if (!queue.length) await new Promise((r) => (wake = r));
        wake = null;
        const c = queue.shift();
        try {
          this.command(c, cx);
        } catch (e) {
          this.log(`command ${c}: ${message(e)}`);
        }
        this.debug.mark();
        cx.notify();
      }
    });
  }

  command(c, cx) {
    this.log(`command ${c}`);
    // codesel:<block key>:<line>:<col>:<line>:<col>: select in a code block, as a drag does (E2E).
    if (c.startsWith("codesel:")) {
      const [r0, c0, r1, c1] = c.split(":").slice(-4).map(Number);
      const key = c.slice(8).split(":").slice(0, -4).join(":");
      const v = this.codeSel.get(key);
      if (v) { v.sel = { a: { r: r0, c: c0 }, b: { r: r1, c: c1 } }; v.focus?.focus(); cx.notify(this.codeViews.get(key)?.entity); }
      else this.log(`codesel: no code block ${key}`);
      return;
    }
    if (c === "focus") this.focusInput(); else if (c.startsWith("toggle:")) this.toggle(c.slice(7), cx);
    else if (c.startsWith("click:")) this.control(c.slice(6), cx);
    else if (c.startsWith("scroll:by:")) {
      const dy = Number(c.slice(10));
      if (Number.isFinite(dy)) this.timeline.scrollBy(dy); else this.log(`scroll:by: not a number: ${c.slice(10)}`);
    }
    else if (c === "scroll:up") this.timeline.scrollBy(600);
    else if (c === "scroll:down") this.timeline.scrollBy(-600);
    else if (c.startsWith("key:")) this.action(`herdrchat_${c.slice(4)}`, cx);
    else if (c.startsWith("drop:")) this.drop(c.slice(5).split(","), cx);
    else if (c.startsWith("hover:")) this.setHover(c.slice(6) || this.hover, Boolean(c.slice(6)), cx);
    else if (c.startsWith("svghover:")) this.setSvgHover(c.slice(9) || this.svgHover, Boolean(c.slice(9)), cx);
    else if (c === "clear") this.composer.clear();
    else if (c.startsWith("wheel:")) this.wheel(Number(c.slice(6)), cx);
    else if (c === "outside") this.outside(cx);
    else if (c.startsWith("shortcut:")) this.shortcut(c.slice(9), cx);
    else if (c.startsWith("type:")) { this.composer.set(this.composer.value + c.slice(5)); this.updateMenu(cx); } // E2E: when the window drops keys
  }

  // ---- terminal hand-offs ----------------------------------------------------------

  showTranscript(cx) {
    // The host's pane is hidden (a zoom can't show it): a peek over the tab.
    const term = this.conn.hostTerminal();
    if (!term) return this.flash("The chat's host isn't running", cx);
    run("terminal.peek", { terminal: term.address });
    this.transcript = "peek";
    this.debug.mark();
    cx.notify();
  }

  // mode "session": the chat's session in the agent's TUI (op handoff → its
  // argv, then resume); "utility": a built-in's own argv (/login, /settings),
  // in the chat's folder, then resume. Either runs in a terminal with no pane,
  // shown in a dialog over the chat (openTermDialog): the chat stays where it
  // is, and the dialog closes when the terminal ends. `input`: typed into the
  // terminal once the agent is idle ("/login"), so the person lands on that screen.
  startHandoff(mode, name, cx, utilityArgv, input) {
    if (this.sub) return this.flash(`/${name} isn't available in a sub-agent's chat: its parent drives this session (/transcript shows the host's terminal)`, cx);
    if (this.handoff) return this.flash(`${this.providerName()}'s terminal is already open`, cx);
    this.handoff = { mode, name, terminal: null, at: Date.now(), overlay: null };
    this.debug.mark();
    cx.spawn(async (cx) => {
      try {
        const cfg = await readConfig();
        // The TUI's command: the adapter's (e.g. `claude --resume <id>`). The
        // person's settings `<agent>.tui` replaces the program, keeping its arguments.
        const prog = cfg.agent(this.providerId()).tui;
        let argv;
        if (mode === "session") {
          const d = await this.req("handoff", {}, cx, { timeout: 20000 });
          if (!d?.argv?.length) throw new Error("this chat has no session yet");
          argv = prog ? withProgram(d.argv, prog) : [...d.argv];
        } else argv = prog ? withProgram(utilityArgv, prog) : [...utilityArgv];
        // No herdr.space/tab labels: no pane, so the layout and the chat's tab stay as they are.
        const r = await hc(["run", "--bg", "--json", "--no-parent", "--name", `chat-tui-${this.chat}`, "--cwd", this.cwd ?? this.store.state.cwd ?? "/",
          "--label", `herdr-chat.tui=${this.chat}`, "--", ...argv]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "hc run failed");
        this.handoff.terminal = JSON.parse(r.stdout).address;
        this.handoff.argv = argv;
        this.log(`handoff ${name}: ${argv.join(" ")} in ${this.handoff.terminal}`);
        this.openTermDialog();
        // The host owns the hand-off: it watches this terminal and resumes when it ends.
        if (mode === "session") this.req("handoff_started", { terminal: this.handoff.terminal }, cx)
          .then(() => { this.handoff && (this.handoff.reported = true); }, () => {});
        if (input) this.typeWhenIdle(this.handoff.terminal, input);
      } catch (e) {
        this.flash(`/${name}: ${message(e)}`, cx);
        const wasSession = this.handoff?.mode === "session"; // (a utility never stopped the agent)
        this.handoff = null;
        if (wasSession && this.store.state.phase === "handoff") this.fire("resume", {}, cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The hand-off's terminal in a dialog over the window, under termbar.js's bar.
  openTermDialog() {
    const h = this.handoff ?? (this.store.state.handoff?.terminal ? { mode: "session", name: "tui", terminal: this.store.state.handoff.terminal } : null);
    if (!h?.terminal) return;
    const agent = this.providerName();
    const termbar = { terminal: h.terminal, mode: h.mode, provider: this.providerId(), agent,
      title: h.name === "tui" ? `${agent} · terminal UI` : `${agent} · /${h.name}` };
    h.overlay = openOverlay({ kind: "dialog", modal: true, width: 0.86, height: 0.86, layout: { type: "column", children: [
      { type: "block", size: { px: 40 }, content: { mod: MOD, props: { termbar } } },
      { type: "block", content: { terminal: h.terminal } },
    ] } });
    if (!this.handoff) this.handoff = { ...h, at: Date.now(), seen: true, reported: true };
  }

  // Types `text` into a terminal once its agent is idle (`hc wait`, then `hc send --if idle`).
  typeWhenIdle(terminal, text) {
    hc(["wait", terminal, "--timeout", "30", "--json"])
      .then(() => hc(["send", terminal, text, "--if", "idle", "--json"]))
      .then((r) => this.log(`typed ${text} into ${terminal}: ${(r?.stdout ?? "").trim()}`), (e) => this.log(`typing ${text} into ${terminal}: ${message(e)}`));
  }

  // A host that owns the hand-off (state.handoff) resumes by itself; an older one is asked to.
  hostOwnsHandoff() {
    return "handoff" in this.store.state;
  }

  finishHandoff(cx) {
    const h = this.handoff;
    this.handoff = null;
    this.confirmClose = null;
    if (h.overlay) closeOverlay(h.overlay);
    this.log(`handoff ${h.name} finished`);
    if (h.mode === "utility" || !this.hostOwnsHandoff() || !h.reported) this.fire("resume", {}, cx);
    const me = this.myPane();
    if (me) run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    this.debug.mark();
  }

  // The banner's Show it: the hand-off's terminal in its dialog again (closed, or
  // gone with an app restart), else its tab when Open as tab gave it one.
  showHandoff(cx) {
    const term = this.handoff?.terminal ?? this.store.state.handoff?.terminal ?? null;
    if (!term) return;
    const pane = panes().find((p) => p.terminal === term);
    if (pane) run("pane.focus", { pane: pane.pane });
    else this.openTermDialog();
    this.debug.mark();
    cx.notify();
  }

  // The banner's Return to chat: a TUI still running is closed first, after a confirm.
  returnToChat(cx) {
    const term = this.store.state.handoff?.terminal ?? this.handoff?.terminal ?? null;
    const live = term && terminals().some((t) => t.address === term && t.state === "live");
    if (live) {
      this.confirmClose = Date.now();
      this.debug.mark();
      cx.notify();
      return;
    }
    this.closeTui(cx);
  }

  closeTui(cx) {
    const term = this.store.state.handoff?.terminal ?? this.handoff?.terminal ?? null;
    this.confirmClose = null;
    if (term) run("terminal.kill", { terminal: term });
    if (this.handoff?.overlay) closeOverlay(this.handoff.overlay);
    this.log(`return to chat${term ? `: closed ${term}` : ""}`);
    this.handoff = null;
    this.fire("resume", {}, cx);
    const me = this.myPane();
    if (me) run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    this.debug.mark();
    cx.notify();
  }

  // The conflict banner's Go to that chat: its own pane (the layout document), else its host's terminal.
  goToConflict(cx) {
    const c = this.store.state.conflict;
    if (!c) return;
    cx.spawn(async (cx) => {
      try {
        this.docPanes = modPanes(await readDoc(), MOD);
      } catch {}
      const other = this.docPanes?.find((x) => x.props?.chat === c.chat && panes().some((p) => p.pane === x.pane));
      this.lastGo = other ? { pane: other.pane } : { terminal: c.terminal ?? null };
      if (other) {
        run("tab.select", { id: other.tab });
        run("pane.focus", { pane: other.pane });
      } else if (c.terminal) run("agent.focus", { terminal: c.terminal });
      else this.flash("The other chat isn't open in this window", cx);
      this.debug.mark();
      cx.notify();
    });
  }

  close() {
    if (this.viewer || this.termbar || this.linkMenu) return;
    owners.delete(this.uid);
    for (const v of this.rowViews?.values() ?? []) v.entity.release();
    // A sub-agent's host is its parent's: closing its peek or its tab leaves it running.
    if (this.sub || this.conn.hostTerminal()?.parent) {
      this.conn?.close();
      return;
    }
    // Local edit: when the chat closed, on its host, which exits seconds later: reopen-tab orders closes by it
    // (its plan.js closedAt). A view closed for another reason (a mod reload) stamps a live host; the next close
    // stamps it again.
    const host = this.conn?.hostTerminal();
    if (host) hc(["label", host.address, `herdr-chat.closed=${Date.now()}`]).catch(() => {});
    // The chat's pane closed alone leaves the host's hidden pane, a tab that
    // shows nothing. The host watches for that itself (host/panewatch.ts): it
    // closes its pane, and the tab with it.
    this.conn?.close();
  }

  // ---- a sub-agent's chat ----------------------------------------------------------

  subTerm() {
    return this.sub ? terminals().find((t) => t.address === this.sub) ?? null : null;
  }

  // Local edit: a chat that starts with a copy of another's conversation: a side chat, or a sub-agent forked from
  // its parent (subagents-shepherdr's booklet builder, labelled shepherdr.side-since). Only what came after shows.
  copied() {
    return this.side || Boolean(this.subTerm()?.labels?.["shepherdr.side-since"]);
  }

  subStatus() {
    return agents().find((a) => a.address === this.sub)?.status ?? this.subTerm()?.status ?? null;
  }

  // Local edit: the .claude/agents type it runs as (its terminal's `agent` label, hc run --label agent=<name>), read
  // once, for the agent card over its brief (cards.js agentDefCard).
  loadAgentDef(cx) {
    const name = (this.subTerm() ?? this.conn?.hostTerminal())?.labels?.agent;
    if (!name || this.agentDefOf === name) return;
    this.agentDefOf = name;
    cx.spawn(async (cx) => {
      this.agentDef = await readAgentDef(name, this.cwd).catch(() => null);
      cx.notify();
    });
  }

  // A terminal's name for a card's head ("from t1nx"): its title or name, else its tab (the last part of `where`).
  // A background Agent call's id (its hand-back): the call's description, from the result that names the id
  // ('delivered to you as a message from "<id>"').
  termName(addr) {
    const k = /^t\w+$/.test(addr) && terminals().find((x) => x.address === addr);
    if (k) return k.labels?.title || k.name || k.labels?.where?.split(" / ").pop() || null;
    const call = this.store.items.find((it) => it.detail?.type === "agent" && it.output?.includes(addr));
    return call?.title?.replace(/^Agent\s+/, "") || null;
  }

  subKey() {
    const k = this.subTerm();
    return `${k?.state}:${this.subStatus()}:${k?.name}:${k?.parent}`;
  }

  closePeek() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  // Open as tab: the chat in a tab of the parent's space (the one already open, if any). The host
  // stays paneless, under its parent: a tab closed (which ends its panes' terminals) leaves it running.
  openAsTab(cx) {
    const k = this.subTerm();
    const all = terminals();
    const parent = k?.parent ? all.find((t) => t.address === k.parent) : null;
    const tabOf = (addr) => parent?.labels?.["herdr.tab"] ?? panes().find((p) => p.terminal === addr)?.tab ?? null;
    const ptab = parent ? tabOf(parent.address) : null;
    const space = parent?.labels?.["herdr.space"] ?? spaces().find((sp) => sp.tabs.some((x) => x.id === ptab))?.id ?? focused()?.space ?? null;
    const name = k?.name || this.displayName();
    const provider = this.store.state.provider ?? this.conn.provider ?? this.provider ?? null;
    cx.spawn(async (cx) => {
      let open = null;
      try {
        open = modPanes(await readDoc(), MOD).find((x) => x.props?.chat === this.chat && x.props?.subagent && panes().some((p) => p.pane === x.pane));
      } catch {}
      if (open) {
        run("tab.select", { id: open.tab });
        run("pane.focus", { pane: open.pane });
      } else {
        run("tab.new", { name: name.length > 32 ? name.slice(0, 31) + "…" : name, ...(space ? { space } : {}), mod: MOD,
          props: { chat: this.chat, subagent: this.sub, ...(provider ? { provider } : {}), ...(this.cwd ? { cwd: this.cwd } : {}) } });
      }
      this.openedTab = { at: Date.now(), space, existing: open?.tab ?? null };
      this.log(`open as tab: ${open ? `tab ${open.tab} already has it` : `new tab in ${space ?? "the focused space"}`}`);
      this.closePeek();
      this.debug.mark();
      cx.notify();
    });
  }

  // The bar on top of a sub-agent's chat, as the peek mod draws it: who, how it's doing, from whom.
  subBar(t) {
    const k = this.subTerm();
    const st = this.subStatus();
    const parent = k?.parent ? terminals().find((p) => p.address === k.parent) : null;
    const words = { working: "working", blocked: "needs you", done: "finished", idle: "idle", error: "error" };
    const color = st === "error" ? t.ansi1 : t[st] ?? t.dim;
    const button = (id, label, what) => div().id(id).flex_none().px(8).py(2).rounded(5).text_color(t.muted).cursor_pointer()
      .hover((x) => x.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.control(what, cx)).child(label);
    const ended = k?.state !== "live";
    return h_flex().id("sub-bar").flex_none().h(34).w_full().px(12).gap(8).items_center().bg(t.surface).border_b_1().border_color(t.border).text_size(12)
      .child(st === "working" && !ended ? spinner(11) : div().w(12).flex_none().text_color(color).child(ended ? "·" : st === "idle" ? "○" : "●"))
      .child(div().truncate().font_semibold().text_color(t.foreground).child(k?.name || k?.template || this.displayName()))
      .child(div().flex_none().text_color(ended ? t.dim : color).child(ended ? "ended" : words[st] ?? st ?? ""))
      .when(Boolean(parent), (e) => e.child(div().truncate().text_color(t.dim).child(`from ${parent.name || parent.address}`)))
      .child(div().flex_1())
      .when(this.peekMode && !ended, (e) => e.child(button("sub-tab", "↗ Open as tab", "peek:tab")))
      .when(this.peekMode, (e) => e.child(button("sub-close", "✕", "peek:close")));
  }

  // ---- what the E2E reads -------------------------------------------------------

  dump() {
    const s = this.store.state;
    const host = this.conn.hostTerminal();
    const me = this.myPane();
    const m = this.composer.menu;
    // Built here too, not taken from the last render: a window that isn't drawn (locked screen) doesn't render.
    const rows = buildRows(this.store.items, s);
    const group = (r) => {
      const open = this.groups.get(r.id) ?? defaultOpen(r);
      return { items: r.items.map((x) => x.id), open, cards: groupCards(r, open, rows.children).map((x) => x.id) };
    };
    return {
      chat: this.chat, cwd: this.cwd, props: props(), renders: this.renders ?? 0,
      sub: this.sub, peekMode: this.peekMode, subStatus: this.sub ? this.subStatus() : null, subState: this.subTerm()?.state ?? null, openedTab: this.openedTab ?? null,
      connection: { status: this.conn.status, error: this.conn.error, connects: this.conn.connects, autoStart: this.conn.autoStart, link: this.conn.link?.kind ?? null },
      seq: this.store.seq, snapshots: this.store.snapshots,
      provider: s.provider ?? this.conn.provider ?? this.provider ?? null, providerName: this.providerName(),
      capabilities: s.capabilities ?? null, permissionMode: s.permissionMode ?? null,
      phase: s.phase, error: s.error, model: s.model ? `${s.model.provider}/${s.model.id}` : null, thinking: s.thinking,
      sessionFile: s.sessionFile, sessionName: s.sessionName, usage: s.usage, queue: s.queue,
      plan: s.plan?.steps?.length ? { ...planProgress(s.plan), steps: s.plan.steps.map((x) => [x.text, x.status]), open: Boolean(this.planOpen) } : null,
      dialog: s.dialog ? { id: s.dialog.id, method: s.dialog.method, title: s.dialog.title, value: this.dialog.field ? this.dialog.value() : null,
        ...this.dialog.form?.debugState() } : null,
      statuses: s.statuses.map((x) => ({ key: x.key, text: x.spans.map((y) => y.text).join("") })),
      widgets: s.widgets.map((w) => w.key), commands: s.commands.length, commandNames: s.commands.map((c) => c.name),
      items: this.store.items.map((it) => ({ id: it.id, kind: it.kind, ...(it.parent ? { parent: it.parent } : {}), ...(it.status ? { status: it.status } : {}), ...(it.streaming ? { streaming: true } : {}),
        ...(it.detail?.type === "agent" ? { live: cardLive(it, rows.children).map((x) => x.id) } : {}),
        ...(it.kind === "user" ? { text: it.text.slice(0, 200), source: it.source, from: it.from ?? null, skills: skillsOf(it).map((s) => s.name) } : {}),
        ...(it.kind === "tool" ? { name: it.name, title: it.title, images: it.images ?? [] } : {}),
        ...(it.kind === "assistant" ? { len: it.text.length, stopReason: it.stopReason ?? null } : {}),
        ...(it.kind === "notice" ? { level: it.level, text: (it.text ?? "").slice(0, 200), source: it.source ?? null } : {}) })),
      hasOlder: this.store.hasOlder, loadingOlder: this.loadingOlder || Boolean(this.olderWanted),
      expanded: [...this.expanded], full: [...this.full.keys()],
      sticky: this.timeline.sticky, top: Math.round(this.timeline.top), viewH: this.timeline.viewH, scale: uiScale(), rowsAt: this.timeline.rowsAt(), shown: this.timeline.shown,
      composer: { text: this.composer.value, pills: this.composer.tokens().map((x) => ({ ...x.range, id: x.token.id, label: x.token.label ?? null })), cursor: this.composer.cursor, message: this.composer.message(), chips: this.composer.chips.map((c) => c.path), pending: this.composer.chips.filter((c) => c.pending).length, chipImages: this.composer.chips.map((c) => homeRel(c.path, appHome())), chipSizes: this.composer.chips.map((c) => c.size), focused: this.composer.focused, context: this.composer.context(), history: this.composer.history ? this.composer.history.i : null },
      menu: m ? { kind: m.kind, query: m.query, start: m.start ?? null, sel: m.sel, top: m.top ?? 0, wheeled: m.wheeled ?? 0, count: m.items.length,
        items: m.items.slice(0, 12).map((x) => (typeof x === "string" ? x : x.name)) } : null,
      picker: this.picker ? pickerDump(this.picker) : null,
      closedBy: this.closedBy ?? null, footerTier: this.footerTier ?? null, footerStatuses: this.footerStatuses ?? null, bottomH: this.bottomH ?? null, queueLabels: queueLabels(s).map((x) => x[0]), byeAt: this.byeAt ?? null,
      handoff: this.handoff, transcript: this.transcript, hostHandoff: s.handoff ?? null, conflict: s.conflict ?? null,
      confirmClose: Boolean(this.confirmClose), lastGo: this.lastGo ?? null,
      placeFrom: this.placeFrom, placeError: this.placeError ?? null, healed: this.healed ?? 0,
      hostHidden: this.hide?.hidden ?? null, hostNodePane: this.hide?.pane ?? null, hostNodeTab: this.hide?.tab ?? null, hideWrites: this.hide?.writes.length ?? 0, hideWaits: this.hide?.waits ?? 0, hidePhased: this.phased ?? 0, hideUnphased: this.unphased ?? 0,
      hideError: this.hide?.error ?? null, widths: this.widths ?? [],
      hostAgent: ((a) => (a ? { pane: a.pane, tab: a.tab, status: a.status } : null))(host && agents().find((x) => x.address === host.address)),
      windowActive: Boolean(appWindow()?.active), tabStatus: spaces().flatMap((sp) => sp.tabs).find((x) => x.id === me?.tab)?.status ?? null, fallback: this.fallback, redirects: this.redirects ?? 0, redirectsFromRender: this.redirectsFromRender ?? 0, seenSent: this.seenSent ?? null,
      hostTab: host?.labels?.["herdr.tab"] ?? null, tabPanes: panes().filter((p) => p.tab === me?.tab).map((p) => ({ pane: p.pane, terminal: p.terminal, mod: p.mod ?? null })),
      shortcuts: this.keysReady ? shortcuts() : null, keyErrors: keyErrors, lastShortcut: this.lastShortcut ?? null, lastNewChat: this.lastNewChat ?? null,
      reports: this.store.items.filter((it) => it.kind === "user" && isReport(it)).map((it) => it.id),
      place: this.place, zoomed: me?.zoomed ?? null, zoomedPane: panes().find((p) => p.tab === me?.tab && p.zoomed)?.pane ?? null, paneTitle: me?.title ?? null, name: this.displayName(),
      tabName: spaces().flatMap((sp) => sp.tabs).find((x) => x.id === me?.tab)?.name ?? null, host: host ? { address: host.address, status: host.status } : null,
      hostPane: this.hostPane()?.pane ?? null, focusedPane: focused()?.pane ?? null,
      flash: this.flashText?.text ?? null, lastSend: this.lastSend ?? null, lastAnswer: this.lastAnswer ?? null, copied: this.copiedLen ?? null,
      ops: this.ops.slice(-20).map((o) => ({ op: o.op, ok: o.ok, error: o.error, data: o.op === "send" || o.op === "abort" || o.op === "handoff" ? o.data : undefined })),
      log: this.logLines.slice(-30),
      // v2 view state
      width: this.width, colW: this.colW(), empty: this.isEmpty(), retainedRows: this.rowViews?.size ?? 0, rowStale: this.rowStale?.size ?? 0, rowSyncError: this.rowSyncError ?? null, rowSyncs: this.rowSyncs ?? 0, rowSyncIds: this.rowSyncIds ?? null,
      rows: space(rows).map((r) => ({ id: r.id, kind: r.kind, gap: r.gap, slot: r.slot, ...(r.kind === "group" ? group(r) : {}),
        ...(r.footer ? { footer: r.footer } : {}), ...(r.kind === "item" ? { item: r.item.kind } : {}) })),
      activity: this.activity(), lastCopy: this.lastCopy ?? null,
      codeBlocks: [...this.codeSel].map(([key, v]) => ({ key, linesW: Math.round(v.linesW), viewW: Math.round(v.viewW), sel: v.sel, focused: Boolean(v.focus?.is_focused?.()) })), lastOpen: this.lastOpen ?? null, editorTerm: this.editorTerm ?? null,
      statusesShown: this.visibleStatuses().map((x) => x.key), statusesHidden: this.prefs.hiddenStatuses, footerChips: this.footerChips ?? null, branch: this.branchShown ?? null,
      update: { ...this.updater.dump(this.conn.welcome), healing: this.healing ?? null },
      widgetsOpen: this.prefs.widgetsOpen, themeSent: Boolean(this.themeSent), themeOk: this.themeOk ?? null,
      enlarged: this.enlarged ?? null, svgHover: this.svgHover ?? null, svgSizes: Object.fromEntries(this.svgSizes),
      heightsSeen: this.timeline.heightsSeen?.dump() ?? null, thumbsSeen: this.thumbsSeen?.dump() ?? null,
      blocks: this.store.items.filter((it) => it.kind === "assistant" && it.blocks?.length).map((it) => ({ id: it.id, types: it.blocks.map((b) => b.type + (b.open ? "*" : "")) })),
      renderError: this.renderError ?? null,
      perf: this.perf ? { renders: this.perf.n, avgMs: +(this.perf.total / this.perf.n).toFixed(2), maxMs: this.perf.max } : null,
      settings: { font_family: settings()?.font_family ?? null, font: settings()?.font ?? null, dark: settings()?.dark ?? null },
    };
  }

  // ---- view -------------------------------------------------------------------------

  banner(t) {
    const c = this.conn;
    const s = this.store.state;
    // buttons: [[id, label, control]] (the first is the main one)
    const row = (color, iconEl, text, buttons = []) => h_flex().w_full().px(12).py(8).gap(10).items_center().rounded(10).border_1()
      .border_color(alpha(color, 0.35)).bg(alpha(color, 0.08)).text_size(12.5).text_color(t.foreground)
      .child(iconEl.text_color(color)).child(div().flex_1().min_w(0).child(text))
      .children(buttons.map(([id, label, what], i) => h_flex().id(id).flex_none().h(26).px(10).items_center().rounded(6).cursor_pointer()
        .bg(i === 0 ? t.solid : t.raised).text_color(i === 0 ? t.solid_foreground : t.foreground)
        .border_1().border_color(i === 0 ? t.solid : t.input).text_size(12).hover((x) => x.opacity(0.85))
        .on_click((_e, cx) => this.control(what, cx)).child(label)));
    const restart = (label) => [["banner-btn", label, "restart"]];
    if (this.sub && (c.status === "stopped" || c.status === "failed")) return row(t.muted, icon("info", 13), "The sub-agent ended. Its parent started it and ends it; the session is kept.");
    if (c.status === "stopped" && this.byeAt) return row(t.muted, icon("info", 13), "This chat was closed: its session moved to another chat (Take over there).", restart("Reopen here"));
    if (c.status === "stopped") return row(t.blocked, icon("alert", 13), "The chat's host stopped. The session is kept.", restart("Restart"));
    if (c.status === "failed") return row(t.ansi1, icon("alert", 13), c.error ?? "Couldn't start the host", restart("Retry"));
    // Local edit: a held chat's first message waits for launch (its worktree, its host).
    if (this.launchStep) return row(t.muted, spinner(12), `${this.launchStep} Your message goes once it's ready.`);
    if (c.status === "starting") return row(t.muted, spinner(12), `Starting ${this.providerName()}…`);
    if (c.status === "connecting" && !this.store.loaded) return row(t.muted, spinner(12), c.error ? `Connecting… (${c.error})` : "Connecting…");
    if (c.status === "reconnecting" || c.status === "connecting") return row(t.blocked, spinner(12), "Reconnecting…");
    if (s.phase === "exited" || s.phase === "error") return row(t.ansi1, icon("alert", 13), s.error ?? `${this.providerName()} exited`, restart(`Restart ${this.providerName()}`));
    if (s.phase === "handoff") {
      if (this.confirmClose) return row(t.blocked, icon("terminal", 13), `Close ${this.providerName()}'s terminal UI? What it's doing there stops.`,
        [["handoff-close", "Close it", "handoff:close"], ["handoff-cancel", "Cancel", "handoff:cancel"]]);
      return row(t.muted, icon("terminal", 13), `${this.providerName()} is open in its terminal UI. Quit it there, or come back here.`,
        [["handoff-show", "Show it", "handoff:show"], ["handoff-return", "Return to chat", "handoff:return"]]);
    }
    if (s.phase === "conflict") {
      const k = s.conflict ?? {};
      const where = k.chat ? "another chat" : `another ${this.providerName()}${k.pid ? ` (pid ${k.pid})` : ""}`;
      if (!k.chat) return row(t.blocked, icon("alert", 13), `This session is open in ${where}. Quit it there, then check again.`,
        [["conflict-again", "Check again", "restart"]]);
      return row(t.blocked, icon("alert", 13), `This session is open in ${where}. Two writers would corrupt it.`,
        [["conflict-go", "Go to that chat", "conflict:go"], ["conflict-take", "Take over", "conflict:take"]]);
    }
    const u = this.updater.bar(c.welcome, this.providerName());
    if (u) return row(t.muted, icon("rotate", 13), u.text, u.button ? [["update-restart", "Restart", "update:restart"]] : []);
    return null;
  }

  // A new chat: nothing said yet (startup notices don't count).
  isEmpty() {
    return (this.store.loaded || this.conn.hold || this.launching) && !this.pendingSends.length && (this.copied() || !this.store.hasOlder) && !this.ownItems().some((it) => it.kind !== "notice") && !this.store.working();
  }

  // Local edit: the items shown. A side chat's copy of the agent's conversation (its fork) is the agent's context, not
  // shown: only what came after its terminal started (nor is older history loaded).
  ownItems() {
    // Its start, kept through a reopen (subagents-shepherdr's shepherdr.side-since label), else its terminal's.
    const t = this.copied() ? this.subTerm() : null;
    const since = t ? Number(t.labels?.["shepherdr.side-since"]) || t.created_ms || 0 : 0;
    return since ? this.store.items.filter((it) => !(it.ts < since)) : this.store.items;
  }

  // What the activity line says while Pi works or waits.
  activity() {
    const s = this.store.state;
    if (s.dialog) return { text: "Waiting for you", waiting: true, since: null };
    if (s.phase === "compacting") return { text: "Compacting…", since: null };
    if (s.phase !== "working") return null;
    const items = this.store.items;
    for (let i = items.length - 1; i >= 0 && i >= items.length - 40; i--) {
      const it = items[i];
      if (it.kind === "tool" && (it.status === "running" || it.status === "pending")) return { text: `Running ${it.name}`, since: it.ts };
      // Its row counts the seconds, or the live row of the folded card it's in (rows.js liveSteps).
      if (it.kind === "thinking" && it.streaming) return { text: "Working", since: null };
      if (it.kind === "assistant" && it.streaming) return { text: it.text ? "Writing" : "Working", since: null };
      if (it.kind === "user") break;
    }
    return { text: "Working", since: null };
  }

  // The one column everything shares: ≤ 800 px, centered, 24 px padding (12 below 600 px).
  column(el) {
    return div().w_full().flex().justify_center().child(el.w_full().max_w(COL_MAX).px(this.pad()));
  }

  // The widths the chat was laid out at, newest last (the E2E counts a split's reflows).
  sized(w) {
    (this.widths ??= []).push(Math.round(w));
    if (this.widths.length > 16) this.widths.shift();
    this.debug.mark();
  }

  // Layout px: the width as reported, at the zoom now (a zoom change needn't re-report it).
  get width() {
    return this.widthPt / uiScale();
  }

  widthKey() {
    return `${this.pad()}|${footerTier(this.colW() - 50)}`;
  }

  pad() {
    return this.width && this.width < 600 ? 12 : 24;
  }

  colW() {
    return Math.min(COL_MAX, this.width || COL_MAX) - 2 * this.pad();
  }

  ctx(t) {
    return {
      t, mono: monoFont(), expanded: this.expanded, full: this.full, cwd: this.cwd, colW: this.colW(), now: Date.now(),
      codeBg: t.background, line: alpha(t.border, 0.7), hover: this.hover, activity: this.activity(),
      codeView: (key) => this.codeViews.get(key)?.entity ?? null,
      toggle: (id, cx) => this.toggle(id, cx), more: (id, cx) => this.more(id, cx),
      copy: (id, text, cx) => this.copy(id, text, cx), copied: (id) => this.copiedAt.has(id),
      enlarge: (p, size, cx) => this.enlarge(p, size, cx), svgSize: (p) => this.svgSize(p), traceThumb: (p, w, h) => this.thumbsSeen?.add(p, w, h),
      openFile: (p, line, cx) => this.openFile(p, line, cx), editResend: (it, cx) => this.editResend(it, cx),
      rewindTo: this.sub ? null : (it, cx) => this.rewindTo(it, cx), rewindArmed: this.rewindArmed ?? null, // local edit
      revealComment: (cm) => globalThis.contextPanel?.["changes-shepherdr"]?.revealComment?.(this.myPane()?.tab, cm),
      revealAttachment: (a, cx) => this.revealAttachment(a, cx),
      agentDef: this.agentDef ?? null, termName: (addr) => this.termName(addr), // local edit: a sub-agent's brief (cards.js user)
      commentOf: (id) => this.commentOf(id),
      // A file comment's Reply and Resolve on its reply cards (rich.js replyCard).
      replyForm: this.replyForm ?? null, openReply: (key, id, cx) => this.openReply(key, id, cx),
      sendReply: (cx) => this.sendReply(cx), closeReply: (cx) => this.closeReply(cx), toggleResolved: (id, cx) => this.toggleResolved(id, cx),
      setHover: (id, on, cx) => this.setHover(id, on, cx), svgHover: this.svgHover ?? null,
      setSvgHover: (key, on, cx) => this.setSvgHover(key, on, cx), groupOpen: (id) => this.groups.get(id),
      groupAnim: (id) => this.groupAnims.get(id) ?? null, groupMeasured: (id, h, cx) => this.groupMeasured(id, h, cx),
      modelName: (m) => this.modelName(m), showCost: this.caps()?.cost !== false,
      children: this.children, color: (fg) => (fg?.startsWith("#") ? fg : theme()[fg] ?? null),
    };
  }

  modelName(m) {
    const s = this.store.state.model;
    if (s && (`${s.provider}/${s.id}` === m || s.id === m)) return s.name || s.id;
    // An alias resolved by the agent ("haiku" → "claude-haiku-5-5"): the current model's name.
    if (s?.id && s.name && String(m).toLowerCase().includes(String(s.id).toLowerCase())) return s.name;
    const known = this.modelNames?.get(m);
    return known ?? String(m).split("/").pop();
  }

  render(cx) {
    return withHeld(() => this.renderHeld(cx));
  }

  renderHeld(cx) {
    if (this.viewer) return this.viewer.render(cx);
    if (this.termbar) return this.termbar.render(cx);
    if (this.linkMenu) {
      const t = theme(), one = this.linkMenu.length === 1;
      return v_flex().size_full().p(4).gap(2).text_size(13).bg(t.popover).children(this.linkMenu.map((url, i) =>
        h_flex().id(`link-copy-${i}`).h(30).px(10).rounded(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.write_to_clipboard(url); closeOverlay(props()?.overlay); })
          .child(div().flex_1().min_w(0).truncate().child(one ? "Copy link" : `Copy ${url.replace(/^https?:\/\//, "")}`))));
    }
    // The host's hidden pane took the focus (agent.focus, the agents list, cmd-]): a
    // focus change re-renders, so give it back now, not on the next tick.
    const fp = focused()?.pane;
    this.checkFront(cx);
    // Keys and scrolls in the tab's other mods (the context panel) count as using the session: they call this.
    const mine = this.myPane();
    if (mine) SESSION_TOUCHED.set(mine.tab, (cx) => this.markSeen(this.myPane(), cx));
    const shown = focused()?.tab === mine?.tab;
    if (shown !== this.tabShown) { this.tabShown = shown; this.tabShownAt = Date.now(); }
    // A comment queued with `submit` (the comment form's Fix) sends the prompt now, next tick: send() changes state.
    if (!this.autoSubmit && this.comments().some((c) => c.submit)) {
      this.autoSubmit = true;
      cx.spawn(async (cx) => { await cx.sleep(1); this.autoSubmit = false; if (this.comments().some((c) => c.submit)) this.send(cx); cx.notify(); });
    }
    if (fp && fp === this.hide?.pane && !this.handoff) cx.spawn(async (cx) => { await cx.sleep(1); if (this.redirectFocus(cx)) { this.redirectsFromRender = (this.redirectsFromRender ?? 0) + 1; this.debug.mark(); cx.notify(); } });
    const t0 = Date.now();
    let el;
    try {
      el = this.renderChat(cx);
    } catch (e) {
      // A render that throws keeps the last frame: say why in the dump (and on screen).
      this.renderError = `${message(e)} ${String(e?.stack ?? "").split("\n").slice(0, 4).join(" | ")}`;
      this.debug.mark();
      return div().p(16).text_color(theme().ansi1).child(`render failed: ${this.renderError}`);
    }
    this.renderError = null;
    const ms = Date.now() - t0;
    const p = (this.perf ??= { n: 0, total: 0, max: 0 });
    p.n++; p.total += ms; p.max = Math.max(p.max, ms);
    return el;
  }

  // Local edit: a drafting agent's (project-board's draft.js: readOnly, with a task) Discovery Mode box: its stage, from
  // its `task.sh status` (the board's shared "project-board.draft-status"), and Make It So, which has project-board
  // (globalThis.projectBoard.implement) archive this agent and open an implementation agent's chat.
  discoveryBox(t) {
    const st = this.readOnly && (this.task ? shared("project-board.draft-status")?.[this.task] : this.discovery && (this.discoveryStage ?? {}));
    if (!st) return null;
    const ready = st.stage === "ready";
    // [icon, badge colour, text]
    const [name, color, text] = {
      explore: ["search", t.accent, "Exploring existing code and behaviour"],
      draft: ["pencil", t.accent, "Drafting the spec"],
      questions: ["help", t.ansi3, `${plural(st.n, "question")} ${st.n === 1 ? "needs a decision" : "need decisions"}`],
      ready: ["check", t.ansi2, "Ready for implementation"],
    }[st.stage] ?? ["sparkles", t.accent, "Starting discovery"];
    // As github-pr's status badge: a pale ring round a darker solid circle with a white icon.
    const badge = div().relative().size(32).flex_none()
      .child(div().absolute().inset_0().rounded_full().bg(color).opacity(0.25))
      .child(div().absolute().inset(4).rounded_full().bg(darken(color, 0.45)).flex().items_center().justify_center()
        .child(icon(name, 14).text_color("#ffffff")));
    // Joined to the composer above it (attached): no top border, square top corners, its border (focused or not).
    // Plain until the agent is ready, then blue: the background, the stage and the button.
    return h_flex().w_full().px(12).py(10).gap(10).items_center().rounded_b(14).border_l_1().border_r_1().border_b_1()
      .border_color(this.composer.focused ? alpha(t.accent, 0.55) : t.input).bg(ready ? alpha(t.accent, 0.1) : t.surface)
      .child(badge)
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(13).line_height("16px").font_bold().text_color(t.foreground).child("Discovery Mode"))
        .child(div().truncate().text_size(12).line_height("15px").text_color(ready ? t.accent : t.muted).child(text)))
      .child(h_flex().id("discovery-implement").flex_none().h(28).px(12).rounded(6).items_center().cursor_pointer().text_size(12.5)
        .map((e) => (ready ? e.bg(t.accent).text_color(t.background).font_semibold().hover((s) => s.opacity(0.9))
          : e.border_1().border_color(t.input).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))))
        .on_click((_e, cx) => {
          if (!this.task) return this.implementSpec(cx);
          const implement = globalThis.projectBoard?.implement;
          if (implement) implement(this.task, this.myPane()?.tab);
          else this.flash("The project board isn't loaded", cx);
        })
        .child("Make It So"));
  }

  // Local edit: a board-free discovery agent's Make It So: an implementation agent's chat on its spec, typed in but
  // not sent (as project-board's startAgent leaves one), then this agent archived (its host stopped, its tab closed).
  implementSpec(cx) {
    const me = this.myPane();
    cx.spawn(async () => {
      const spec = await fs.readFile(this.discovery, "utf8").catch(() => "");
      const title = spec.match(/^#\s+(.+)/m)?.[1].trim() || "Implement spec";
      const space = spaces().find((s) => s.tabs.some((t) => t.id === me?.tab)) ?? spaces().find((s) => s.active);
      run("tab.new", { name: title.length > 32 ? title.slice(0, 31) + "…" : title, space: space?.id, mod: MOD,
        props: { chat: `c-${randomBytes(4).toString("hex")}`, provider: "claude", cwd: this.cwd,
          text: `Implement the spec in ${this.discovery}. Read it first; it's the source of truth for what to build and how to check it's done.` } });
      const host = terminals().find((t) => t.state === "live" && t.labels?.["herdr-chat.chat"] === this.chat);
      if (host) await hc(["kill", host.address]);
      if (me) run("tab.close", { id: me.tab, confirmed: true });
    });
  }

  renderChat(cx) {
    this.renders = (this.renders ?? 0) + 1;
    scrollHover.off = Boolean(this.hoverOff);
    scrollHover.frozen = this.hoverOff ? this.frozenHover : null;
    // Local edit: a held chat's text, saved for the folder (saveDraft). Here, not on the field's change event: a
    // set() (a recalled prompt, an @file, a command) doesn't fire that.
    const typed = this.composer.value;
    if (this.conn.hold && !this.launching && typed !== (this.savedDraft ?? "")) {
      this.savedDraft = typed;
      this.draftAt = this.draftKey();
      saveDraft(this.draftAt, typed);
    }
    const t = theme();
    const s = this.store.state;
    // Local edit: a preview stays on its loading spinner (agents-sidebar-agents' archived.js draws the same one before
    // the chat exists) until its host has loaded the history, not through connecting and an empty chat on the way.
    if (this.preview && !this.previewLoaded) {
      // Until the new host writes the registry, the old entry's dead host reads as "stopped" (The sub-agent ended),
      // and terminals() lists the new host only a moment after hc run: so "stopped" counts only after a while. The
      // host's first snapshot comes before its history: so connected counts once there are items, or after a while
      // (an empty session).
      const age = Date.now() - (this.previewSince ??= Date.now());
      const ended = this.conn.status === "failed" || (this.conn.status === "stopped" && age > 5000);
      const ready = this.conn.status === "connected" && this.store.loaded && s.phase !== "starting" && (this.store.items.length > 0 || age > 5000);
      if (s.error || ended || ready) this.previewLoaded = true;
      else return v_flex().id("herdr-chat").size_full().items_center().justify_center().gap(10).bg(t.background)
        .child(spinner(16, t.muted)).child(div().text_size(12.5).text_color(t.muted).child("Opening the conversation…"));
    }
    // A held chat's session starts empty, so its n-th user item is the n-th pending send.
    const delivered = this.pendingSends.length ? this.store.items.filter((it) => it.kind === "user").length : 0;
    if (delivered >= this.pendingSends.length) this.pendingSends = [];
    let own = this.ownItems();
    // Local edit: the booklet cards, at their time among the items.
    for (const b of this.bookletCards) {
      const i = own.findIndex((it) => it.ts > b.ts); // before the first item after it; items without a ts stay put
      own = i < 0 ? [...own, { ...b, kind: "booklet" }] : [...own.slice(0, i), { ...b, kind: "booklet" }, ...own.slice(i)];
    }
    const items = this.pendingSends.length ? [...own, ...this.pendingSends.slice(delivered)] : own;
    // Local edit: a sub-agent's chat marks the replies its host sent back to the parent (rows.js reportTo).
    const parent = (this.sub ? this.subTerm() : this.conn.hostTerminal())?.parent ?? null;
    const rows = (this.rows = space(buildRows(items, s, parent)));
    this.children = rows.children;
    const c = this.ctx(t);
    const host = this.conn.hostTerminal()?.address;
    c.booklet = (id) => (host ? globalThis.shepherdr?.bookletCard?.(t, host, id, cx) ?? null : null); // local edit
    const empty = this.isEmpty();
    const banner = this.banner(t);
    const widgets = s.capabilities?.extensionUi === false ? [] : s.widgets;
    const above = widgets.filter((w) => w.placement !== "belowEditor");
    const below = widgets.filter((w) => w.placement === "belowEditor");
    // The open menu or picker: an overlay above the composer (a Popup anchored to it,
    // painted over the timeline), never in the flow.
    const menu = this.picker ? this.picker.view(t, (a, cx) => this.action(a, cx), { onOutside: (cx) => this.outside(cx) })
      : menuView(this.composer.menu, t, { onPick: (i, cx) => this.pickMenu(i, cx), onWheel: (dy, cx) => this.wheel(dy, cx),
        onOutside: (cx) => this.outside(cx), keys: (name) => this.slashKey(name) });
    const working = this.store.working();
    const footer = footerControls(this, t, { width: this.colW() - 50 });
    const keyName = (a, plain) => (chordOf(a) === "enter" ? plain : keyHint(a));
    const sendKey = keyName("steer", "Enter");
    const followKey = keyName("followUp", null);
    const hintText = this.flashText?.text ?? (s.dialog ? (s.dialog.method === "permission" ? "Answer above · Esc denies" : "Answer above · Esc cancels") : working
      ? [sendKey && `${sendKey} ${s.capabilities?.steer === false ? "queues" : "steers"}`, followKey && `${followKey} after this run`, "Esc stops"].filter(Boolean).join(" · ")
      : this.composer.focused && !this.composer.value ? [sendKey && `${sendKey} sends`, "Shift+Enter new line", "/ commands", "@ files", this.peekMode && "Esc closes"].filter(Boolean).join(" · ") : null);
    const discovery = this.discoveryBox(t);
    const composer = Popup.new("composer-anchor", this.composer.view(t, { ...c, working, footer, attached: Boolean(discovery), action: (a, cx) => this.action(a, cx),
      comments: this.comments(),
      // Its file and line in the context panel's Changes tab (changes-shepherdr, through its registry).
      revealComment: (cm) => globalThis.contextPanel?.["changes-shepherdr"]?.revealComment?.(this.myPane()?.tab, cm),
      removeComment: (i) => {
        const gone = this.comments()[i];
        this.setComments(this.comments().filter((_, j) => j !== i));
        if (gone) this.fileComments([gone.id], (list, ids) => list.filter((c) => !ids.has(c.id)));
      } }))
      .anchor("bottom_left").w_full()
      .when(Boolean(menu), (e) => e.content(div().w(this.colW()).pb(8).child(menu)));
    // Its height is in the dump: an open menu must not change it (an overlay, not the flow).
    const trays = [widgetTray(this, above, t), queueChips(this, s, t), planStrip(this, s, t)].filter(Boolean);
    // Local edit: a preview's bar in the composer's place: what it was (preview.title, preview.detail, the model) and Restore.
    // A chat whose folder is gone (connection.js) gets the same bar, with Restore worktree: no prompt until it's back.
    // In a wrapper: column() sets its own side padding on what it's given, which would replace the box's.
    // px 14: the text is a little taller than the button, so 14 to its sides matches the ~14 above and below it.
    const bar = this.preview ?? (this.conn.gone ? { title: "Its worktree was removed", detail: tildePath(this.conn.gone, home()),
      label: this.restoring ? "Restoring…" : "Restore worktree", restore: (cx) => this.restoreWorktree(cx) } : null);
    const bottom = bar ? div().id("chat-bottom").w_full().child(h_flex().w_full().mb(8).px(14).py(12).gap(12).items_center()
      .rounded(14).border_1().border_color(t.input).bg(t.surface)
      .on_size_change((sz) => { if (sz.height !== this.bottomH) { this.bottomH = sz.height; this.debug.mark(); } })
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(13).text_color(t.foreground).child(bar.title ?? "Archived"))
        .child(div().truncate().text_size(11.5).text_color(t.dim)
          .child([bar.detail, s.model?.name ?? s.model?.id].filter(Boolean).join(" · "))))
      .child(h_flex().id("chat-restore").flex_none().h(30).px(14).rounded(6).items_center().cursor_pointer().bg(t.accent).text_color(t.background)
        .text_size(13).font_semibold().hover((st) => st.opacity(0.9)).on_click((_e, cx) => bar.restore(cx)).child(bar.label ?? "Restore")))
      : v_flex().id("chat-bottom").w_full().gap(8)
      .on_size_change((sz, cx) => { if (sz.height !== this.bottomH) { this.bottomH = sz.height; this.debug.mark(); } })
      .when(Boolean(s.dialog), (e) => e.child(this.dialog.view(s.dialog, s.dialogsPending, t, (k, v, cx) => this.answer(k, v, cx), c)))
      .children(trays)
      .child(v_flex().w_full().child(composer).children(discovery ? [discovery] : []))
      .children([widgetTray(this, below, t)].filter(Boolean))
      // The hint line, and the branch at its right end.
      .child(h_flex().h(16).px(6).gap(10).items_center()
        .child(div().flex_1().min_w(0).text_size(11).truncate().text_color(this.flashText ? t.blocked : t.dim).child(hintText ?? ""))
        .children([branchChip(this, t, { width: this.colW() })].filter(Boolean)));
    let root = v_flex().id("herdr-chat").key_context("HerdrChat").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change((sz, cx) => {
        if (Math.abs(sz.width - this.widthPt) <= 0.5) return;
        // Mid-drag, the flex layout follows the width by itself: render now only when the padding or the
        // footer's tier changes, else once the width holds still (timeline.settle).
        const was = this.widthPt ? this.widthKey() : null;
        this.widthPt = sz.width;
        this.sized(this.width);
        if (was !== this.widthKey()) cx.notify();
        this.timeline.settle(cx);
      })
      .on_drop((e, cx) => this.drop(e.paths ?? [], cx))
      // A click anywhere while this chat's tab is shown (the panel, a terminal; markSeen checks the tab).
      // Not the release of the click that brought the tab up (a sidebar row): that's visiting it, not using it.
      .on_window_mouse_up("left", (_e, cx) => { if (Date.now() - this.tabShownAt > 400) this.markSeen(this.myPane(), cx); })
      .on_window_mouse_up("right", (_e, cx) => { if (Date.now() - this.tabShownAt > 400) this.markSeen(this.myPane(), cx); })
      .on_key_down((_e, cx) => this.markSeen(this.myPane(), cx))
      .on_scroll_wheel((_e, cx) => this.markSeen(this.myPane(), cx))
      .children(this.sub && !this.embedded ? [this.subBar(t)] : []) // embedded: the Sub-agents list says whose it is
      .children(banner ? [div().flex_none().pt(10).child(this.column(div().child(banner)))] : []);
    for (const a of Object.keys(SHORTCUTS)) root = root.on_action(actionName(a), (_e, cx) => this.shortcut(a, cx));
    root = root.on_action("herdrchat_herdr_undo", () => herdrUndo());

    if (empty) {
      // Startup notices (an extension's warning) don't end the empty state: they show under it.
      const notes = rows.filter((r) => r.kind === "item" && r.item.kind === "notice").slice(-3);
      return this.hud(root.child(v_flex().flex_1().min_h(0).justify_center().pb(40)
        .child(this.column(v_flex().gap(18).child(emptyState(this, t)).child(bottom)
          .when(notes.length > 0, (e) => e.child(v_flex().gap(2).children(notes.map((r) => row(r, c)))))))));
    }
    this.rowById = new Map(rows.map((r) => [r.id, r]));
    this.rowCtx = this.rowContext(c);
    this.rowGenKey = this.rowGen(t);
    // A bottom pad row: the gap above the composer scrolls with the text, so rows aren't cut off above it.
    // With the composer on top, the timeline also runs `under` px beneath it, so text shows past its rounded
    // corners instead of being cut square at its top edge (a tray above it has no backing to hide text).
    const under = s.dialog || trays.length ? 0 : 14;
    const timeline = this.timeline.view([...rows, { id: `bottom-pad-${under}`, kind: "pad" }],
      (r) => (r.kind === "pad" ? div().h(20 + under) : this.rowEl(r, c)), {
      onNearTop: () => this.wantOlder(),
      thumb: alpha(t.muted, 0.35),
      onWheel: (cx) => this.wheeled(cx),
    });
    this.syncRows(cx);
    return this.hud(root
      .child(div().relative().flex_1().min_h(0).flex().flex_col()
        .child(timeline)
        // Scrolling: a bare cover on top holds the cursor (the topmost element's wins) at what it was when the
        // scroll started, a hand over a control, else the arrow, while rows slide under it. No handlers: wheels
        // and clicks still reach the timeline.
        .when(Boolean(this.hoverOff), (e) => e.child(div().id("scroll-cursor").absolute().inset_0()
          .map((c) => (this.frozenHover ? c.cursor_pointer() : c.cursor_default())))))
      // ↓ Latest sits on the timeline's bottom edge, over the gap above the composer, not the text.
      // Always drawn so its opacity can fade; hidden, it takes no hover or click.
      // The room between the last output and the composer (feedback row 5) is the timeline's pad row.
      .child(div().relative().flex_none().mt(-under).pb(6).child(this.column(bottom))
        .child(div().absolute().top(-34).left(0).right(0).flex().justify_center()
          .child(h_flex().id("latest").h(26).px(11).gap(6).items_center()
            .rounded(13).bg(t.popover).border_1().border_color(t.input).text_size(12).text_color(t.foreground).shadow_md()
            .opacity(this.timeline.sticky ? 0 : 1).transition("opacity", { duration: 160, easing: "ease-out" })
            .when(!this.timeline.sticky, (b) => b.cursor_pointer().hover((x) => x.bg(t.hover))
              .on_click((_e, cx) => this.control("latest", cx)))
            .child(icon("arrow-down", 12)).child("Latest")))));
  }

  // ---- retained rows ----------------------------------------------------------

  wake() {
    const r = this.wakeUp;
    this.wakeUp = null;
    r?.();
  }

  // The ctx a retained row is built with: a cx its handlers pass on notifies the chat as well as the row.
  rowContext(c) {
    const isCx = (x) => x && typeof x === "object" && typeof x.notify === "function" && typeof x.spawn === "function";
    const via = (cx) => new Proxy(cx, { get: (o, k) => {
      if (k === "notify") return (e) => { o.notify(e); if (!e) this.wake(); };
      const v = o[k];
      return typeof v === "function" ? v.bind(o) : v;
    } });
    const out = {};
    for (const [k, v] of Object.entries(c)) out[k] = typeof v === "function" ? (...a) => v(...a.map((x) => (isCx(x) ? via(x) : x))) : v;
    return out;
  }

  serial(it) {
    let n = this.serials.get(it);
    if (n === undefined) this.serials.set(it, (n = this.serialN = (this.serialN ?? 0) + 1));
    return n;
  }

  busy(it, kids) {
    return Boolean(it.streaming || it.status === "running" || it.status === "pending" || (kids.get(it.id) ?? []).some((k) => this.busy(k, kids)));
  }

  // A row's inputs, beyond what every row shares (rowGen): its items (and an agent card's), its spacing and
  // footer, and the hover when it's on one of them. null: built every render (live: a timer or a stream).
  rowKey(r, kids) {
    if (r.kind === "activity") return null;
    if (r.item?.kind === "booklet") return null; // local edit: its state is the booklet builder's, not the chat's
    if (r.kind === "group" && this.groupAnims.has(r.id)) return null;
    const items = r.kind === "group" ? r.items : r.kind === "item" ? [r.item] : [];
    if (items.some((it) => this.busy(it, kids))) return null;
    // Its comment replies' cards (rich.js replyCard) read their comments live: a reply field open in one is built
    // every render, and their resolved state and threads are in the key.
    const replied = items.filter((it) => it.text?.includes("<comment-reply"));
    if (this.replyForm && replied.some((it) => this.replyForm.key.startsWith(`md-${it.id}-`))) return null;
    const ids = [r.id];
    let k = `${this.rowGenKey}|${r.gap}|${r.slot}|${r.footer ? JSON.stringify(r.footer) : ""}|${r.reportTo ?? ""}`;
    for (const it of replied) for (const p of splitReplies(it.text)) {
      const cm = p.reply && this.commentOf(p.reply.id);
      if (cm) k += `|${cm.resolved ? "r" : ""}${cm.replies?.length ?? 0}`;
    }
    for (const it of items) {
      k += `|${this.serial(it)}`;
      ids.push(it.id);
      for (const kid of kids.get(it.id) ?? []) { k += `.${this.serial(kid)}`; ids.push(kid.id); }
    }
    return ids.includes(this.hover) ? `${k}|h` : k;
  }

  // What every row reads from the chat (cards.js ctx): a change rebuilds them all, once.
  rowGen(t) {
    const m = this.store.state.model;
    return JSON.stringify([t, monoFont(), this.colW(), this.cwd, this.caps()?.cost !== false, Math.floor(Date.now() / 30000),
      Boolean(this.hoverOff), this.frozenHover ?? null, this.rewindArmed ?? null, [...this.expanded], [...this.full], [...this.copiedAt.keys()], [...this.groups], this.svgHover ?? null,
      [...this.svgSizes.values()].filter(Boolean).length, this.codeViews.size, m?.id ?? null, m?.name ?? null, this.modelNames?.size ?? 0,
      this.agentDef?.title ?? null]);
  }

  rowEl(r, c) {
    const key = this.rowKey(r, c.children);
    if (key === null) return this.column(row(r, c));
    const v = this.rowViews.get(r.id);
    if (v && v.key !== key) this.rowStale.set(r.id, key);
    if (v) {
      // A stale view stays in place for the frame until syncRows updates it: drawn inline instead, its
      // elements would have new ids, and a long bubble's TextView, laid out again from nothing, comes out
      // the wrong height for a frame (one measured 72 px, then 2704 px), throwing the scroll position off.
      v.used = this.renders;
      return v.entity;
    }
    this.rowStale.set(r.id, key);
    return this.column(row(r, c));
  }

  // RowView.render: the row as of the chat's latest render.
  rowBody(id) {
    const r = this.rowById?.get(id);
    scrollHover.off = Boolean(this.hoverOff);
    scrollHover.frozen = this.hoverOff ? this.frozenHover : null;
    return r ? this.column(row(r, this.rowCtx)) : div();
  }

  // From render: make or update the stale rows' views off render, then redraw with them.
  syncRows(cx) {
    if (!this.rowStale.size || this.rowSync) return;
    this.rowSync = true;
    cx.spawn(async (cx) => {
      await cx.sleep(0); // off the render that spawned it: cx.new can't run during render
      this.rowSync = false;
      this.rowSyncs = (this.rowSyncs ?? 0) + 1;
      this.rowSyncIds = [...this.rowStale.keys()];
      const stale = this.rowStale;
      this.rowStale = new Map();
      try {
        for (const [id, key] of stale) {
          const props = { owner: this.uid, id, key };
          const v = this.rowViews.get(id);
          if (v) { v.entity.set_props(props); v.key = key; v.used = this.renders; }
          else this.rowViews.set(id, { entity: cx.new(RowView, props), key, used: this.renders });
        }
      } catch (e) {
        this.rowSyncError = message(e);
      }
      // Views unused for 300 renders go; a long chat scrolled end to end holds one per row until then.
      for (const [id, v] of this.rowViews) if (this.renders - v.used > 300) { v.entity.release(); this.rowViews.delete(id); }
      cx.notify();
    });
  }

  // The FPS HUD (debug/fps): on top of the chat, last child of the root.
  hud(el) {
    return this.debug?.fps ? el.relative().child(fps_monitor()) : el;
  }

  // From render: only notice; tick() fetches.
  wantOlder() {
    if (this.store.hasOlder && !this.copied() && !this.loadingOlder && this.store.items.length) this.olderWanted = true;
  }

  fetchOlder(cx) {
    this.olderWanted = false;
    this.loadingOlder = true;
    const before = this.store.items[0]?.id;
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("history", { before, limit: 100 }, cx);
        const older = d?.items ?? [];
        this.timeline.prepended();
        this.store.prepend(older, d?.hasOlder);
      } catch (e) {
        this.flash(`history: ${message(e)}`, cx);
      } finally {
        this.loadingOlder = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }
}

// Cmd-Z on the chat with nothing typed (composer.js): what Herdr's keys.json binds it to, the layout's first.
// The chat's text field would take the key otherwise, so the agents sidebar's undo (reopen the last archived chat)
// never ran while a chat had the keyboard.
function herdrUndo() {
  const lay = shared("layout");
  const bound = keys().filter((k) => k.keys === "cmd-z");
  const a = (bound.find((k) => k.section === `layout:${lay}`) ?? bound.find((k) => k.section === "global"))?.action;
  if (a) run(a);
}

// The open picker in the debug dump: its first 12 rows.
function pickerDump(pk) {
  const items = pk.items();
  const top = items.slice(0, 12);
  return {
    kind: pk.kind, sel: pk.sel, top: pk.top ?? 0, wheeled: pk.wheeled ?? 0, count: items.length, hint: pk.hint,
    items: top.map((x) => x.value), labels: top.map((x) => x.label), metas: top.map((x) => x.meta ?? null),
    scope: pk.scopes?.index ?? null, scopeLabels: pk.scopes?.labels ?? null, loading: pk.loading, stale: pk.stale, progress: pk.progress,
  };
}

// A message on one line, for a picker row.
function oneLine(text) {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > 140 ? t.slice(0, 139).trimEnd() + "…" : t;
}

// Local edit: a .claude/agents definition (the project's, else the user's): { title, description, model, tools,
// body }. One a plugin gave ("plugin:name"), or a file named otherwise than its `name:`, isn't read: only its title.
async function readAgentDef(name, cwd) {
  const bare = name.replace(/^[\w-]+:/, "");
  const title = bare[0].toUpperCase() + bare.slice(1).replace(/[-_]+/g, " ");
  for (const dir of name.includes(":") ? [] : [`${cwd}/.claude/agents`, `${home()}/.claude/agents`]) {
    const text = await readTextFile(`${dir}/${name}.md`).catch(() => null);
    if (!text) continue;
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
    const field = (k) => m?.[1].match(new RegExp(`^${k}:[ \\t]*(.+)$`, "m"))?.[1].trim().replace(/^["']|["']$/g, "") || null;
    return { title, description: field("description"), model: field("model"), tools: field("tools"), body: (m?.[2] ?? text).trim() || null };
  }
  return { title, description: null, model: null, tools: null, body: null };
}

// A message another agent sent (cards.js draws it as a report card): an
// `hc send` report (source external, or queued as a steer first) with its sender.
function isReport(it) {
  return Boolean(senderOf(it));
}

// An argv with its program replaced (settings `<agent>.tui`), keeping an
// `env K=V…` prefix (Pi's hand-off: `env HERDR_CHAT_HANDOFF=… pi --session <f>`).
function withProgram(argv, prog) {
  let i = 0;
  if (/(^|\/)env$/.test(argv[0] ?? "")) {
    i = 1;
    while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) i++;
  }
  return [...argv.slice(0, i), ...prog, ...argv.slice(i + 1)];
}

// Per-key choices that outlive the chat: statuses hidden from the footer,
// widgets left open (localStorage, per mod copy).
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem("herdr-chat.prefs") ?? "{}");
    return { hiddenStatuses: Array.isArray(p.hiddenStatuses) ? p.hiddenStatuses : [], widgetsOpen: p.widgetsOpen ?? {} };
  } catch {
    return { hiddenStatuses: [], widgetsOpen: {} };
  }
}

function savePrefs(p) {
  try {
    localStorage.setItem("herdr-chat.prefs", JSON.stringify(p));
  } catch {}
}
