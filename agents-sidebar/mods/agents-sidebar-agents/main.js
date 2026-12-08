// The agents-sidebar layout's agents panel: the agents list (agents-base.js) plus, above it, items other
// mods register in their mod.json: `"sidebar": [{ "title", "icon", "tab": { "name", "props"? } }]` opens
// that mod as a named tab in the active space (selecting it if there is one already), or
// `{ "title", "icon", "command", "args"? }` runs an app command. `"needs": { "file", "rev"? }` hides the item
// until that JSON file (under the app home) has a key for the active space; a change to shared(rev) rereads it. After the agents, New agent: one
// installed harness starts it, several open a menu to pick one. At the base, Settings and Add machine.
// It also runs the sidebar: the rail <-> expanded toggle, the hover drawer, and the edge and split drags.

import Agents, { RAIL, focusAgent, toggleSidebar } from "./agents-base.js";
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, closeOverlay, focused, updates, settings, knownAgents, layout, nextCommand, notify, openOverlay, panes, props, readTextFile, run, setShared, shared, spaces, terminals, theme } from "herdr";
import { archiveDialog, initArchive, openArchive, takeCleanUps, undoArchive } from "./archive.js";
import { canSpinOut, moveTargets, moveToSpace, spinOut } from "./spinout.js";
import { TAB_NAME, archiveList, archiveTab, initArchiveList, openArchiveTab, stopStrayPreview } from "./archived.js";
import { dragCursor, drawerFade, drawerHover, hasMod, loadMods, menuMod, modNames, sidebarIdle } from "./drawer.js";

let shown = null; // the chat dialog this list opened last
let items = []; // registered sidebar items, every copy's
let itemsRev = null; // the needs revs items were last read at
const shownItems = () => {
  const space = spaces().find((s) => s.active)?.id;
  return items.filter((it) => !it.needs || it.spaces?.has(space));
};

// The last agents each machine reported (new-menu's key, so both menus warm each other).
const KNOWN = "new-menu.agents";
// With shepherdr-chat installed, these start as its GUI chat (shepherdr-new-chat's commands); otherwise, and for the rest
// and other machines' spaces, they run as terminals.
const CHAT = new Set(["claude", "codex", "pi"]);
// A chat harness goes back to the space's unsent plain chat of that harness if there is one (shared "chat.unsent"),
// rather than opening another beside it.
const startAgent = (a, space) => CHAT.has(a.key) && !space?.machine && hasMod("shepherdr-new-chat")
  ? (reuseChat(a.key, space) || (setShared(NEW_CHAT, { at: Date.now(), from: chatPanes() }), run(`shepherdr-new-chat.${a.key}`)))
  : run("tab.new", { name: a.name, space: space?.id, argv: a.run, ...(space ? { folder: shared("space.dirs")?.[space.id] ?? space.folder } : {}) });
// A new chat focuses its composer before Herdr hands its pane the keyboard, then retries 400 ms later.
// The chat panes that existed before it started, so the main copy's render can hand it the keyboard on arrival.
const NEW_CHAT = "agents-sidebar.new-chat";
const chatPanes = () => panes().filter((p) => p.mod === "shepherdr-chat").map((p) => p.pane);
// Once found, its pane stays in NEW_CHAT until the chat publishes itself as unsent (its place lookup lags), so New
// agent shows selected from the moment the tab opens.
function focusNewChat() {
  const want = shared(NEW_CHAT);
  if (!want) return;
  const late = Date.now() - want.at > 5000; // it never came; don't grab some later chat
  if (late || (want.pane && shared("chat.unsent")?.[want.pane])) return void setShared(NEW_CHAT, null);
  if (want.pane) return;
  const fresh = panes().find((p) => p.mod === "shepherdr-chat" && p.focused && !want.from.includes(p.pane));
  if (!fresh) return;
  setShared(NEW_CHAT, { ...want, pane: fresh.pane });
  run("shepherdr-chat.focus");
}
// New orchestrated space (the spaces dropdown): a new chat that, once its first message is sent, is spun out into a
// space of its own as its orchestrator, as its row's Create space would. Shared { at, pane? }: the chat's pane once seen.
const ORCHESTRATED = "agents-sidebar.orchestrated";
function watchOrchestrated() {
  const want = shared(ORCHESTRATED);
  if (!want) return;
  const unsent = shared("chat.unsent") ?? {};
  if (!want.pane) {
    if (Date.now() - want.at > 60000) return void setShared(ORCHESTRATED, null); // no chat was started
    const fresh = panes().find((p) => p.mod === "shepherdr-chat" && p.focused && unsent[p.pane]);
    if (fresh) setShared(ORCHESTRATED, { ...want, pane: fresh.pane });
    return;
  }
  if (unsent[want.pane]) return;
  const pane = panes().find((p) => p.pane === want.pane);
  if (!pane) return void setShared(ORCHESTRATED, null); // closed unsent
  const a = agents().find((x) => x.tab === pane.tab);
  if (!a) return; // sent, its agent not listed yet
  setShared(ORCHESTRATED, null);
  if (!canSpinOut(a)) return void notify({ title: "Couldn't make it a space", body: "Its space has no other tab to leave behind.", level: "error" });
  const tab = spaces().flatMap((s) => s.tabs).find((t) => t.id === a.tab);
  spinOut(a, tab?.named ? tab.name : pane.title || pane.name);
}
const startOrchestrated = () => { setShared(ORCHESTRATED, { at: Date.now() }); newAgent(); };
const installed = () => (shared(KNOWN)?.[spaces().find((s) => s.active)?.machine ?? ""] ?? []).filter((a) => a.installed);

async function loadItems() {
  await loadMods();
  const dir = `${appHome()}/mods`;
  const out = [];
  for (const mod of modNames()) {
    try {
      const m = JSON.parse(await readTextFile(`${dir}/${mod}/mod.json`));
      for (const it of Array.isArray(m.sidebar) ? m.sidebar : []) {
        if (!it?.title) continue;
        const setUp = it.needs?.file ? new Set(Object.keys(JSON.parse((await readTextFile(`${appHome()}/${it.needs.file}`).catch(() => null)) || "{}"))) : null;
        out.push({ ...it, spaces: setUp, mod, key: `${mod}:${it.title}` });
      }
    } catch {}
  }
  items = out;
  itemsRev = revs();
}
const revs = () => items.map((it) => it.needs?.rev && shared(it.needs.rev)).join();

// The item's tab: named for it and showing its mod, so a same-named tab left from another mod isn't picked.
const itemTab = (it, space) => it.tab && space?.tabs.find((tab) => tab.named && tab.name === it.tab.name
  && panes().some((p) => p.tab === tab.id && p.mod === it.mod));
function openItem(it) {
  const space = spaces().find((s) => s.active);
  if (!it.tab) return run(it.command, it.args ?? {});
  const tab = itemTab(it, space);
  if (tab) run("tab.select", { id: tab.id });
  else run("tab.new", { name: it.tab.name, space: space?.id, mod: it.mod, ...(it.tab.props ? { props: it.tab.props } : {}) });
}

// The space's new chat with nothing sent yet (shared "chat.unsent"), if any: New agent's stop in cmd-] / cmd-[.
const NEW = "new-agent";
function reuseChat(provider, space) {
  const unsent = shared("chat.unsent") ?? {};
  const chat = panes().find((p) => p.mod === "shepherdr-chat" && unsent[p.pane]?.provider === provider && !unsent[p.pane].task && !unsent[p.pane].discovery
    && space?.tabs.some((t) => t.id === p.tab));
  if (chat) { run("pane.focus", { pane: chat.pane }); run("shepherdr-chat.focus"); }
  return Boolean(chat);
}
function unsentChat() {
  const space = spaces().find((s) => s.active), unsent = shared("chat.unsent") ?? {};
  return panes().find((p) => p.mod === "shepherdr-chat" && unsent[p.pane] && !unsent[p.pane].discovery && space?.tabs.some((t) => t.id === p.tab));
}
// Whether a tab holds an unsent chat: New agent's selected state, however it was opened (a space can have several).
// With `discovery`, an unsent board-free discovery chat instead: New discovery agent's.
const unsentTab = (tab, discovery = false) => Boolean(tab) && panes().some((p) => {
  if (p.tab !== tab || p.mod !== "shepherdr-chat") return false;
  const u = shared("chat.unsent")?.[p.pane];
  return u ? Boolean(u.discovery) === discovery : !discovery && shared(NEW_CHAT)?.pane === p.pane;
});

// New agent's row, as stepping onto it: the space's unsent chat, else start one.
function toNewAgent() {
  const chat = unsentChat();
  return chat ? (run("pane.focus", { pane: chat.pane }), run("shepherdr-chat.focus")) : newAgent();
}
// New discovery agent. With a project board: its draft card (open in its side panel to write in), whose Create in
// Notion starts the task's drafting (Discovery Mode) agent; shared { at, space }, for the board to run once it renders.
// Without one: a read-only shepherdr-chat with discovery.md's brief, writing its spec to a local Markdown file.
const BOARD_MOD = "project-board";
const boardItem = () => shownItems().find((it) => it.mod === BOARD_MOD && it.tab);
function newDiscovery() {
  const it = boardItem();
  const space = spaces().find((s) => s.active);
  if (it) {
    setShared("project-board.new-draft", { at: Date.now(), space: space?.id });
    return openItem(it);
  }
  const chat = `c-${Math.random().toString(16).slice(2, 10)}`;
  const dir = `${appHome()}/mods/shepherdr-chat`, sh = `${dir}/discovery.sh`;
  const cwd = (space && (shared("space.dirs")?.[space.id] || space.folder)) || undefined;
  const vars = { file: `${appHome()}/data/discovery/${chat}.md`, sh, cwd: cwd ?? "the space's folder", today: new Date().toISOString().slice(0, 10) };
  readTextFile(`${dir}/discovery.md`).then((brief) => {
    if (!brief) throw new Error("mods/shepherdr-chat/discovery.md is missing");
    run("tab.new", { name: "Discovery", space: space?.id, mod: "shepherdr-chat",
      props: { chat, provider: "claude", cwd, readOnly: true, discovery: vars.file,
        agentArgs: ["--settings", JSON.stringify({ sandbox: { excludedCommands: [`${sh}:*`] } }),
          "--append-system-prompt", brief.replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m)] } });
  }).catch((e) => notify({ title: "Couldn't start the discovery agent", body: String(e?.message ?? e), level: "error" }));
}
function newAgent() {
  const list = installed();
  const space = spaces().find((s) => s.active);
  if (list.length === 1) return startAgent(list[0], space);
  openOverlay({ mod: "agents-sidebar-agents", kind: "popup", width: 220, height: 10 + Math.max(1, list.length) * 31, props: { harness: true } });
}

// The sidebar drawer: the layout's sidebar, copied with props.peek on each block, in a frameless
// window over the work area, as wide as the sidebar was before it folded.
function findNode(n, id) {
  if (n?.id === id) return n;
  for (const c of n?.children ?? []) { const f = findNode(c, id); if (f) return f; }
  return null;
}
// Narrower than this the sidebar is the rail. Dragging its edge (drag) never stops between the two.
const EXPANDED_MIN = 160;
const MAX_WIDTH = 480;
// Dragging the edge: from the rail it expands once the pointer passes RAIL + EXPAND_PAST; expanded, it
// holds at EXPANDED_MIN until the pointer is back within RAIL + COLLAPSE_WITHIN. The gap between the two
// keeps it from flipping back and forth.
const EXPAND_PAST = 16;
// The spaces block's layout min, and how often a split drag redraws the drawer.
const SPLIT_MIN = 40;
const SPLIT_FRAME = 50;
const SPLIT_OVERLAP = 35;
const COLLAPSE_WITHIN = 8;
const sidebarWidth = () => findNode(layout(), "sidebar")?.size?.px ?? Infinity;
const railed = () => sidebarWidth() < EXPANDED_MIN;
const peekCopy = (n) => ({
  ...n, id: `peek-${n.id}`,
  ...(n.content?.mod ? { content: { ...n.content, props: { ...n.content.props, peek: true } } } : {}),
  ...(n.children ? { children: n.children.map(peekCopy) } : {}),
});
// No divider in the drawer: a visible one would cross the whole window while the drawer is still
// rail-wide, and a transparent one is a gap the chat shows through. The agents block draws the line.
const drawerTree = ({ divider, ...n }) => (n.children ? { ...n, children: n.children.map(drawerTree) } : n);
function openDrawer(key = "sidebar-drawer") {
  const side = findNode(layout(), "sidebar");
  if (!side || side.hidden || !railed()) return null;
  // No background: each block draws its own as it slides in (drawer.js).
  // Over the title bar too, whose spacer (agents-sidebar-titlebar's peek copy) keeps the toggle where it was.
  const { size, min, max, background, ...tree } = drawerTree(peekCopy(side));
  const bar = findNode(layout(), "titlebar");
  const layoutTree = { id: "peek-root", type: "column", children: [
    { id: "peek-titlebar", type: "block", size: bar?.size ?? { px: 42 }, content: { mod: "agents-sidebar-titlebar", props: { peek: true } } },
    tree,
  ] };
  return openOverlay({ kind: "window", key, frame: "none", at: { x: 0, y: 0 },
    width: shared("agents-sidebar.width") ?? 268, height: 1, layout: layoutTree });
}

// Drawer windows (and the drag's full-window cursor layer) a reload left behind: nothing tracks their ids any
// more, so they'd never close, and the cursor layer would swallow every click over the chat. Opening a key again
// replaces its window, so each is replaced by an empty one that closes straight away.
const DRAWER_KEYS = ["sidebar-drawer", "sidebar-drawer-b", "sidebar-drawer-c", "sidebar-drag-cursor"];
function closeStrayDrawers() {
  for (const key of DRAWER_KEYS) closeOverlay(openOverlay({ kind: "window", key, frame: "none", at: { x: 0, y: 0 }, width: 1, height: 1, layout: { id: `stray-${key}`, type: "column", children: [] } }));
  setShared("agents-sidebar.drawer.closing", null);
  setShared("agents-sidebar.drawer.instant", false);
}

// asTab: straight on to the chat's tab (the parent's space; one already open is reused), as the chat menu's Open as a chat tab.
export function openChatPeek(addr, asTab = false) {
  const t = terminals().find((x) => x.address === addr);
  const chat = t?.labels?.["herdr-chat.chat"];
  if (!chat) return false;
  run("overlay.close", { id: "terminal-peek" });
  if (shown) closeOverlay(shown);
  const provider = t.labels["herdr-chat.provider"];
  shown = openOverlay({ mod: "shepherdr-chat", kind: "dialog", width: 0.8, height: 0.8, props: { chat, peek: addr, ...(provider ? { provider } : {}), ...(asTab ? { then: "tab" } : {}) } });
  return true;
}

const popup = () => props()?.harness || props()?.archive || props()?.rowMenu || props()?.moveMenu;

// A tab mod's background job, for every agent whether its panel is open or not, here as this copy is always shown:
// the Repairs tab's Auto fix (github-pr's autoFixAll) and the Booklet tab's auto update (build-booklet's
// autoUpdateAll). A mod's code only runs once a copy of it is shown, so until it has registered (no panel opened
// yet), it's opened in a 2px frameless window (1 would be the whole window) and closed again, as the context panel
// loads its tab mods.
const tabLoading = new Set();
function tabJob(mod, job, cx) {
  const m = globalThis.contextPanel?.[mod];
  if (m?.[job]) return m[job](cx);
  if (tabLoading.has(mod)) return;
  tabLoading.add(mod);
  const id = openOverlay({ mod, kind: "window", frame: "none", width: 2, height: 2, at: { x: 0, y: 0 }, props: { "context-panel": "load" } });
  cx.timer.after(500, () => { closeOverlay(id); tabLoading.delete(mod); });
}
const autoFix = (cx) => tabJob("github-pr", "autoFixAll", cx);
const autoBooklet = (cx) => tabJob("build-booklet", "autoUpdateAll", cx);

// A row's right-click menu: { address, name, from } in props().rowMenu. Each item runs as a row: command (above).
const ROW_ITEMS = (a) => [
  ["rename", "Rename", "square-pen"],
  ["archive", "Archive", "archive"],
  ["pin", a?.pinned ? "Unpin" : "Pin to the top", a?.pinned ? "pin-off" : "pin"],
  ...(a && moveTargets(a).length ? [["move", "Move to", "folder"]] : []),
  ...(a && canSpinOut(a) ? [["spin", "Create space", "folder-plus"]] : []),
];
// at: the press's window position ("pointer" can be where an earlier click was).
export const openRowMenu = (a, name, from, at) => openOverlay({ mod: "agents-sidebar-agents", kind: "popup", at: at ? { x: at.x, y: at.y } : "pointer", width: 200,
  height: 10 + ROW_ITEMS(a).length * 31, props: { rowMenu: { address: a.address, name, from } } });
// Move to's submenu (props().moveMenu, the row menu's props plus parent: its overlay): the other spaces, opened to the
// right of the row on hover. One row menu is open at a time, so its submenu's id is kept here.
let moveSub = null;
const closeMoveSub = () => { if (moveSub) closeOverlay(moveSub); moveSub = null; };
const menuRow = (t, id, label, icon, click) => h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
  .cursor_pointer().text_color(t.foreground).hover((s) => s.bg(t.hover)).on_click(click).child(icon).child(div().flex_1().min_w(0).truncate().child(label));
function rowMenu(t) {
  const m = props().rowMenu;
  const a = agents().find((x) => x.address === m.address);
  const act = (action) => { closeMoveSub(); closeOverlay(props().overlay); run(`agents-sidebar-agents.row:${JSON.stringify({ ...m, action })}`); };
  return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
    .children(ROW_ITEMS(a).map(([action, label, icon]) => menuRow(t, `row-${action}`, label, svg(icon.includes("/") ? icon : `mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(t.muted),
      () => action !== "move" && act(action))
      .when(action === "spin", (el) => el.tooltip("Move it into a new space of its own, with this space's settings and its task's board"))
      .when(action === "move", (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.muted)))
      .on_mouse_move((e) => {
        if (action !== "move") return closeMoveSub();
        if (moveSub || !a) return;
        const list = moveTargets(a);
        moveSub = openOverlay({ mod: "agents-sidebar-agents", kind: "popup", at: { x: e.bounds.x + e.bounds.width + 5, y: e.bounds.y - 5 }, width: 200,
          height: 10 + list.length * 31, props: { moveMenu: { ...m, parent: props().overlay } } });
      })));
}
// A space's avatar, as agents-sidebar-spaces draws it (same colours, its name's first letter).
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
function avatar(s, t) {
  const color = shared("space.colors")?.[s.id] ?? "ansi6";
  return h_flex().size(18).flex_none().rounded(5).bg(color.startsWith("#") ? color : (MARK[color] ?? t[color])).items_center().justify_center()
    .text_size(10.5).font_bold().text_color("#ffffff").child([...(s.name ?? "")][0]?.toUpperCase() ?? "?");
}
function moveMenu(t) {
  const m = props().moveMenu;
  const a = agents().find((x) => x.address === m.address);
  return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
    .children((a ? moveTargets(a) : []).map((s) => menuRow(t, `move-${s.id}`, s.name, avatar(s, t), () => {
      closeOverlay(props().overlay);
      closeOverlay(m.parent);
      moveSub = null;
      const { parent, ...row } = m;
      run(`agents-sidebar-agents.row:${JSON.stringify({ ...row, action: "move", space: s.id })}`);
    })));
}

export default class SideAgents extends Agents {
  init(p, cx) {
    // The Archived agents tab (archived.js): none of the list's own work.
    if (props()?.archivedList) return initArchiveList(this, cx);
    super.init(p, cx);
    if (props()?.archive) initArchive(this, cx);
    if (props()?.rowMenu) moveSub = null; // one left by a menu closed with a click outside
    if (popup()) return;
    // props(), not init's argument: a layout block's init doesn't get its props.
    const inDrawer = Boolean(props()?.peek);
    if (!inDrawer && !checking()) {
      setShared("agents-sidebar.dragging", false); // drags a reload cut short
      setShared("agents-sidebar.split-drag", false);
      closeStrayDrawers();
    }
    if (!checking()) {
      const refresh = (cx) => cx.spawn(async (cx) => { await loadItems(); cx.notify(); });
      refresh(cx);
      cx.timer.every(30000, refresh);
      cx.timer.every(1000, (cx) => revs() !== itemsRev && refresh(cx)); // a needs file was saved
      if (!inDrawer) cx.timer.every(10000, autoFix);
      if (!inDrawer) cx.timer.every(30000, autoBooklet);
      if (!inDrawer) cx.timer.every(3000, () => stopStrayPreview(panes()));
      const machine = spaces().find((s) => s.active)?.machine;
      cx.spawn(async (cx) => {
        try { setShared(KNOWN, { ...shared(KNOWN), [machine ?? ""]: await knownAgents({ on: machine }) }); } catch {}
        cx.notify();
      });
    }
    // agents-sidebar-agents.collapse: rail <-> expanded (the rail's copy; it also closes the drawer).
    // peek:<address>: open a sub-agent as its row would. menu:<address>: its right-click menu.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "collapse") { if (!inDrawer) { if (this.drawerId) closeOverlay(this.drawerId); this.drawerId = null; toggleSidebar(); } }
        // open: open the drawer (a key can bind agents-sidebar-agents.open).
        else if (c === "open") { if (!inDrawer) this.openDrawerNow(); }
        // next/prev: agent.next/prev, but wrapping within the listed agents. Herdr appends unlisted
        // ones (archived, other spaces) after the published order, so agent.next runs into them.
        else if (c === "next" || c === "prev") { if (!inDrawer) this.step(c === "next" ? 1 : -1); }
        else if (c === "orchestrated") { if (!inDrawer) startOrchestrated(); }
        else if (c === "undo") { if (!inDrawer) undoArchive(); }
        // archive: the selected row's agent, as its archive button (step's pick: the focused agent, else the tab's row).
        else if (c === "archive") {
          const f = focused();
          const a = this.order?.find((x) => f?.terminal && x.address === f.agent) ?? this.order?.find((x) => x.tab === f?.tab);
          if (!inDrawer && a && !a.pending) openArchive(a);
        }
        else if (c.startsWith("peek:")) this.peek(c.slice(5));
        // row:<json>: an item of a row's right-click menu (rowMenu): rename in the copy the menu was opened from,
        // the rest in the sidebar's own copy, which outlives the menu and any drawer.
        else if (c.startsWith("row:")) {
          const { action, address, name, from, space } = JSON.parse(c.slice(4));
          const a = agents().find((x) => x.address === address);
          if (!a) continue;
          if (action === "rename") { if (from === (inDrawer ? "drawer" : "main")) this.startRename(a, name, cx); }
          else if (inDrawer) continue;
          else if (action === "archive") openArchive(a);
          else if (action === "pin") run("terminal.pin", { terminal: a.address, pinned: !a.pinned });
          else if (action === "spin") spinOut(a, name);
          else if (action === "move") moveToSpace(a, space);
        }
        else if (c.startsWith("menu:")) openOverlay({ mod: menuMod(), kind: "popup", width: 240, props: { tab: "pane", target: { terminal: c.slice(5) } } });
      }
    });
  }

  // A row's right-click (agents-base.js).
  rowMenu(a, name, at) {
    openRowMenu(a, name, props()?.peek ? "drawer" : "main", at);
  }

  // Visiting a done agent makes it idle and re-sorts the list, so presses in quick succession
  // keep the order they started with; otherwise next could bounce back to one already seen.
  step(d) {
    const now = Date.now();
    // focused().agent stays on the last terminal agent while a chat (mod) pane has focus, and a
    // nested sub-agent isn't a row: then use the focused tab's row, as the row highlight does.
    const f = focused();
    // Tab items (the project board) come first, as they sit above the agents; keyed by item. New agent last.
    const space = spaces().find((s) => s.active);
    const tabItems = shownItems().filter((it) => it.tab);
    const onItem = tabItems.find((it) => itemTab(it, space)?.id === f?.tab)?.key;
    const byTab = onItem ?? this.order?.find((a) => a.tab === f?.tab)?.address;
    const onNew = !onItem && unsentTab(f?.tab);
    const here = onNew ? NEW : !onItem && f?.terminal && this.order?.some((a) => a.address === f.agent) ? f.agent : byTab;
    // A press still landing (focus on the agent it left or the one it went to) keeps the held order;
    // focus anywhere else (a click since) starts over from there.
    const held = this.nav && now - this.nav.at < 2000 && (here === this.nav.addr || here === this.nav.from) ? this.nav : null;
    const order = held?.order ?? [...tabItems.map((it) => it.key), ...(this.order ?? []).map((a) => a.address), NEW];
    const n = order.length;
    if (!n) return;
    const cur = held?.addr ?? here;
    const i = order.indexOf(cur);
    const addr = order[i < 0 ? (d > 0 ? 0 : n - 1) : (i + d + n) % n];
    this.nav = { order, addr, from: cur, at: now };
    // As a row click does: a chat agent's terminal is a hidden host pane, so focus its chat.
    const item = tabItems.find((it) => it.key === addr);
    if (item) return openItem(item);
    // New agent: back to the unsent chat a lap left, so stepping past it doesn't start one each time.
    if (addr === NEW) return toNewAgent();
    const row = this.order?.find((a) => a.address === addr);
    if (row) focusAgent(row);
  }

  peek(addr, asTab = false) {
    if (!openChatPeek(addr, asTab)) super.peek(addr);
  }

  // The drawer follows the pointer anywhere in the window (the rail's copy sees every move): it opens
  // as soon as the pointer is on the rail and closes once it's past the drawer's width. Not near the rail's
  // dividers or with a button held, so the spaces/agents split and the sidebar's edge stay draggable.
  pointer(e, cx) {
    const zoom = settings().zoom ?? 1;
    const x = e.position.x / zoom, y = e.position.y / zoom;
    this.cursorLayer(e.pressed_button === "left" ? dragCursor() : null);
    if (shared("agents-sidebar.split-drag")) {
      if (e.pressed_button === "left") this.splitTo(y, cx);
      else this.endSplit(y, cx); // released outside the window
      return;
    }
    if (shared("agents-sidebar.dragging")) {
      if (e.pressed_button === "left") this.drag(x);
      else this.endDrag(); // released outside the window
      return;
    }
    if (this.drawerId) {
      const inside = x <= (shared("agents-sidebar.width") ?? 268);
      const closing = shared("agents-sidebar.drawer.closing") === this.drawerId;
      if (inside && closing) setShared("agents-sidebar.drawer.closing", null);
      else if (!inside && !closing) this.closeDrawer(this.drawerId, cx);
      return;
    }
    const split = e.bounds.y / zoom; // this block's top: the spaces/agents divider
    const bar = findNode(layout(), "titlebar")?.size?.px ?? 42;
    if (!railed() || e.pressed_button || x > RAIL - 6 || y < bar || Math.abs(y - split) < 6) return;
    this.openDrawerNow();
  }

  openDrawerNow() {
    if (this.drawerId || !railed()) return;
    setShared("agents-sidebar.drawer.instant", false);
    this.drawerKey = "sidebar-drawer";
    this.drawerId = openDrawer(this.drawerKey);
  }

  // Dragging the sidebar's edge (drawer.js's handle): the width follows the pointer but snaps between
  // the rail and EXPANDED_MIN as it goes.
  drag(x) {
    const w = sidebarWidth();
    const wide = Math.round(Math.min(MAX_WIDTH, Math.max(EXPANDED_MIN, x)));
    const target = w < EXPANDED_MIN ? (x > RAIL + EXPAND_PAST ? wide : RAIL) : (x < RAIL + COLLAPSE_WITHIN ? RAIL : wide);
    if (target === Math.round(w)) return;
    if (this.drawerId) { closeOverlay(this.drawerId); this.drawerId = null; }
    run("layout.resize", { id: "sidebar", px: target });
  }

  // Dragging the drawer's split (drawer.js's handle): the real spaces block follows the pointer, and the
  // drawer is redrawn at the new size, at most every SPLIT_FRAME ms. Each redraw is a new window, opened
  // on top under the other of two redraw keys; the previous redraw closes once the new one has painted
  // (SPLIT_OVERLAP, under SPLIT_FRAME), so there's never a frame without a drawer. The window the press
  // started in stays open underneath until the drag ends: closing it ends the drag's pointer events.
  splitTo(y, cx, force = false) {
    const bar = findNode(layout(), "titlebar")?.size?.px ?? 42;
    const h = Math.max(SPLIT_MIN, Math.round(y - bar));
    const now = Date.now();
    if (!force && (h === this.splitH || now - (this.splitAt ?? 0) < SPLIT_FRAME)) return;
    this.splitH = h;
    this.splitAt = now;

    run("layout.resize", { id: "spaces", px: h });
    if (this.drawerId) {
      setShared("agents-sidebar.drawer.instant", true);
      const old = this.drawerId;
      this.pressWindow ??= old;
      this.drawerKey = this.drawerKey === "sidebar-drawer-b" ? "sidebar-drawer-c" : "sidebar-drawer-b";
      this.drawerId = openDrawer(this.drawerKey) ?? old;
      if (this.drawerId !== old && old !== this.pressWindow) cx.timer.after(SPLIT_OVERLAP, () => closeOverlay(old));
    }
  }

  // A transparent full-window layer holding the drag's cursor while the pointer is off the sidebar (over
  // the chat). Drawer redraws open above it and hold the cursor themselves (drawer.js).
  cursorLayer(kind) {
    if (kind === this.cursorKind) return;
    if (this.cursorId) closeOverlay(this.cursorId);
    this.cursorId = kind ? openOverlay({ mod: "agents-sidebar-titlebar", kind: "window", key: "sidebar-drag-cursor", frame: "none",
      at: { x: 0, y: 0 }, width: 1, height: 1, props: { cursor: kind } }) : null;
    this.cursorKind = kind;
  }

  endSplit(y, cx) {
    if (!shared("agents-sidebar.split-drag")) return;
    if (y != null) this.splitTo(y, cx, true);
    setShared("agents-sidebar.split-drag", false);
    const press = this.pressWindow;
    this.pressWindow = null;
    if (press && press !== this.drawerId) cx.timer.after(SPLIT_OVERLAP, () => closeOverlay(press));
    this.splitH = null;
  }

  endDrag(e, cx) {
    this.cursorLayer(null);
    if (shared("agents-sidebar.split-drag")) return this.endSplit(e ? e.position.y / (settings().zoom ?? 1) : null, cx);
    if (!shared("agents-sidebar.dragging")) return;
    setShared("agents-sidebar.dragging", false);
    const w = sidebarWidth();
    if (w >= EXPANDED_MIN) setShared("agents-sidebar.width", w);
  }

  closeDrawer(id, cx) {
    setShared("agents-sidebar.drawer.closing", id);
    // The 160 ms shrink (drawer.js CLOSE) starts only once every mod has re-rendered with `closing`, which can
    // take a while: closing at 180 ms cut it short and the drawer jumped shut. Shrunk, it sits exactly over the
    // rail, so waiting longer doesn't show.
    cx.timer.after(400, () => {
      if (shared("agents-sidebar.drawer.closing") !== id) return;
      closeOverlay(id);
      setShared("agents-sidebar.drawer.closing", null);
      setShared("agents-sidebar.drawer.instant", false);
      if (this.drawerId === id) this.drawerId = null;
    });
  }

  harnessMenu(t) {
    const list = installed();
    const space = spaces().find((s) => s.active);
    return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
      .when(!list.length, (el) => el.child(div().px(9).py(6).text_color(t.dim).child("Checking installed agents…")))
      .children(list.map((a) => h_flex().id(`harness-${a.key}`).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
        .text_color(t.foreground).hover((s) => (sidebarIdle() ? s.bg(t.hover) : s))
        .on_click(() => { closeOverlay(props().overlay); startAgent(a, space); })
        .child(a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14))
        .child(div().flex_1().child(a.name))));
  }

  // The item slot and New agent, above the list. Rail: icon cells.
  top(t, collapsed) {
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs.find((tab) => tab.active)?.id;
    return v_flex().flex_none().py(6).gap(2).px(8).text_size(13)
      .children(shownItems().map((it) => this.itemRow(t, collapsed, `item-${it.key}`, it.icon, it.title,
        Boolean(activeTab) && itemTab(it, space)?.id === activeTab, () => openItem(it))));
  }

  // An item row (the slot above the list, and Archived agents below it). The rail is the expanded row with its
  // label hidden: same margin, padding and height.
  itemRow(t, collapsed, id, icon, label, on, click) {
    return h_flex().id(id).h(30).px(8).gap(9).rounded(8).items_center().flex_none().cursor_pointer()
      .text_color(t.foreground)
      .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => (sidebarIdle() ? s.bg(t.hover) : s)))
      .when(collapsed, (el) => el.tooltip(label))
      .overflow_hidden()
      .on_click(click).child(icon ? svg(icon).size(15).flex_none().text_color(t.muted) : div().w(15))
      .child(drawerFade(div().flex_1().min_w(0).truncate().child(label), true));
  }

  // The rule between the item slot and the list: only when the slot has items.
  listBorder() {
    return shownItems().length > 0;
  }

  // After the agent rows (agents-base.js): New agent, selected while the shown tab is an unsent chat, then New discovery
  // agent (with shepherdr-chat installed: a board-free one is its chat).
  extraRows(t, collapsed) {
    return [this.navRow(t, collapsed, "new-agent", "plus", "New agent", unsentTab(focused()?.tab), () => newAgent()).mt(4),
      ...(boardItem() || hasMod("shepherdr-chat") ? [this.navRow(t, collapsed, "new-discovery", "mods/agents-sidebar-agents/compass.svg", "New discovery agent", unsentTab(focused()?.tab, true), newDiscovery)] : [])];
  }

  // Archived agents (its tab: archived.js), held at the bottom of the list's box whatever its scroll.
  archivedRow(t, collapsed) {
    const f = focused()?.tab;
    const on = Boolean(f) && archiveTab(spaces().find((s) => s.active), panes())?.id === f;
    return v_flex().flex_none().py(6).px(8).text_size(13).bg(t.chrome).border_t(1).border_color(t.border)
      .child(this.itemRow(t, collapsed, "archived-agents", "mods/workspace-chrome/archive.svg", TAB_NAME, on, () => openArchiveTab(panes()))
        .text_color(on ? t.foreground : t.muted));
  }

  navRow(t, collapsed, id, icon, label, on, click) {
    return h_flex().id(id).h(30).px(8).gap(9).rounded(8).items_center().flex_none().cursor_pointer()
      .when(on, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(!on, (el) => el.text_color(t.muted).hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s)))
      .when(collapsed, (el) => el.tooltip(label))
      .on_click(click).child(h_flex().w(14).flex_none().justify_center().child(svg(icon.includes("/") ? icon : `mods/workspace-chrome/${icon}.svg`).size(14).flex_none()))
      .overflow_hidden()
      .child(drawerFade(div().child(label)));
  }

  // The panel's base: the shipped sidebar footer's Settings and Add machine.
  footer(t, collapsed) {
    const row = (id, icon, label, dim, action) => h_flex().id(id).h(28).px(8).gap(9).items_center().rounded(8)
      .relative()
      .when(collapsed, (el) => el.tooltip(label))
      .text_color(dim ? t.dim : t.muted).hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s)).cursor_pointer()
      .on_click(action).child(svg(icon.includes("/") ? icon : `mods/workspace-chrome/${icon}.svg`).size(14).flex_none())
      .overflow_hidden()
      .child(drawerFade(div().child(label)));
    const ready = div().size(6).rounded_full().bg(t.accent);
    return v_flex().flex_none().border_t(1).border_color(t.border).px(8).pt(4).pb(8).text_size(13)
      .child(row("settings", "settings", "Settings", false, () => run("app.settings"))
        .when(Boolean(updates()?.app?.ready), (el) => el.child(collapsed ? ready.absolute().top(5).right(6) : ready)))
      .child(row("machine", "plus", "Add machine", true, () => run("mod.open", { name: "machine-add" })));
  }

  render(cx) {
    const t = theme();
    if (props()?.harness) return this.harnessMenu(t);
    if (props()?.rowMenu) return rowMenu(t);
    if (props()?.moveMenu) return moveMenu(t);
    if (props()?.archive) return archiveDialog(this, t);
    if (props()?.archivedList) return archiveList(this, cx);
    if (!props()?.peek) { focusNewChat(); watchOrchestrated(); }
    if (!props()?.peek && !checking()) takeCleanUps(cx, toNewAgent);
    const el = super.render(cx);
    // The rail draws the full panel under drawer.js's veil.
    const collapsed = false;
    return drawerHover(v_flex().id("agents-sidebar-agents-root").size_full().min_h(0).bg(t.chrome)
      .when(!props()?.peek, (el) => el.on_window_mouse_move((e, cx) => this.pointer(e, cx))
        .on_window_mouse_up("left", (e, cx) => this.endDrag(e, cx)))
      .when(shownItems().length > 0, (el) => el.child(this.top(t, collapsed)))
      .child(v_flex().flex_1().min_h(0).child(el))
      .child(this.archivedRow(t, collapsed))
      .child(this.footer(t, collapsed)), { split: "agents" });
  }
}
