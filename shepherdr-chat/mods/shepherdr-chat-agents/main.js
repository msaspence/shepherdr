// shepherdr-chat-agents: Herdr's agents list with one change. A sub-agent that is a chat
// host (bin/herdr-chat-subagent labels its terminal herdr-chat.chat) opens as the chat,
// in a dialog where and as large as the peek opens (0.8 × 0.8, dimmed, a click
// beside it closes it), instead of its TUI peek. Every other row, and every
// other sub-agent, is the shipped list's.
//
// agents-base.js is the shipped mods/agents/main.js, copied at install time
// (a mod may import only files in its own folder): install/mods.ts checks that
// it still defines peek() and that a sub-agent row's click goes through it,
// else it installs nothing. The layout's agents slot points here (install.sh).

import Agents from "./agents-base.js";
import { closeOverlay, layout, nextCommand, openOverlay, props, run, setShared, shared, terminals } from "herdr";
import { drawerHover } from "./drawer.js";

let shown = null; // the chat dialog this list opened last

// Local edit: the sidebar drawer. The layout's sidebar, copied with props.peek on each block, in a
// frameless window over the work area, as wide as the sidebar was before it folded.
function findNode(n, id) {
  if (n?.id === id) return n;
  for (const c of n?.children ?? []) { const f = findNode(c, id); if (f) return f; }
  return null;
}
const railed = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const peekCopy = (n) => ({
  ...n, id: `peek-${n.id}`,
  ...(n.content?.mod ? { content: { ...n.content, props: { ...n.content.props, peek: true } } } : {}),
  ...(n.children ? { children: n.children.map(peekCopy) } : {}),
});
function openDrawer() {
  const side = findNode(layout(), "sidebar");
  if (!side || side.hidden || !railed()) return null;
  // No background: each block draws its own as it slides in (drawer.js).
  const { size, min, max, background, ...tree } = peekCopy(side);
  return openOverlay({ kind: "window", key: "sidebar-drawer", frame: "none", at: { x: 0, y: 0 },
    width: shared("sidebar.width") ?? 268, height: 1, layout: tree });
}

export function openChatPeek(addr) {
  const t = terminals().find((x) => x.address === addr);
  const chat = t?.labels?.["herdr-chat.chat"];
  if (!chat) return false;
  run("overlay.close", { id: "terminal-peek" }); // a Rust peek open meanwhile
  if (shown) closeOverlay(shown);
  const provider = t.labels["herdr-chat.provider"];
  shown = openOverlay({ mod: "shepherdr-chat", kind: "dialog", width: 0.8, height: 0.8, props: { chat, peek: addr, ...(provider ? { provider } : {}) } });
  return true;
}

export default class ChatAgents extends Agents {
  init(p, cx) {
    super.init(p, cx);
    if (props()?.sortMenu) return;
    const inDrawer = Boolean(p?.peek);
    // `shepherdr-chat-agents.peek:<address>`: what a sub-agent row's click runs (this.peek), for E2E and keys.
    // `shepherdr-chat-agents.menu:<address>`: the right-click menu (shepherdr-chat-menu) for that terminal, as a right-click opens it.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c.startsWith("drawer:")) { if (!inDrawer) this.drawer(c.slice(7), cx); }
        else if (c.startsWith("peek:")) this.peek(c.slice(5));
        else if (c.startsWith("menu:")) openOverlay({ mod: "shepherdr-chat-menu", kind: "popup", width: 240, props: { tab: "pane", target: { terminal: c.slice(5) } } });
      }
    });
  }

  peek(addr) {
    if (!openChatPeek(addr)) super.peek(addr);
  }

  // Local edit: `shepherdr-chat-agents.drawer:<rail|in|out>` (drawer.js), handled by the rail's copy.
  // rail: open it; in/out: count the drawer blocks under the pointer, close 200 ms after none is.
  drawer(what, cx) {
    if (what === "rail") {
      this.over = 0;
      const id = (this.drawerId = openDrawer() ?? this.drawerId);
      // The pointer may be gone before it slides in (no in, so no out): close it then.
      cx.timer.after(500, () => { if (!this.over && this.drawerId === id) this.closeDrawer(id, cx); });
      return;
    }
    this.over = Math.max(0, (this.over ?? 0) + (what === "in" ? 1 : -1));
    // Back in while it slides out: slide back in.
    if (this.over && shared("sidebar.drawer.closing") === this.drawerId) setShared("sidebar.drawer.closing", null);
    if (!this.over) cx.timer.after(200, () => { if (!this.over && this.drawerId) this.closeDrawer(this.drawerId, cx); });
  }

  // Slides the drawer out (drawer.js watches sidebar.drawer.closing), then closes it, unless the
  // pointer came back meanwhile (closing cleared).
  closeDrawer(id, cx) {
    setShared("sidebar.drawer.closing", id);
    cx.timer.after(180, () => {
      if (shared("sidebar.drawer.closing") !== id) return;
      closeOverlay(id);
      setShared("sidebar.drawer.closing", null);
      if (this.drawerId === id) this.drawerId = null;
    });
  }

  render(cx) {
    const el = super.render(cx);
    return props()?.sortMenu ? el : drawerHover(el, railed, cx);
  }
}
