// The agents list (started from Herdr's shipped agents mod): the active space's agents by priority, each
// parent at its most urgent sub-agent's place. main.js extends it with the item slot, New agent and footer.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { drawerFade, sidebarIdle } from "./drawer.js";
import { openArchive } from "./archive.js";
import { labelOf } from "./labels.js";
import { PR_KEY, PR_LOOK, REVS_KEY, TASK_ID, check as checkPr, loadChecks, prNotes } from "./pr-checks.js";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, props, window, layout, home, checking, appHome, readTextFile, exec, hc } from "herdr";

// A static status mark (idle ring, done dot) the size of the 12px spinner's ring: 11px across, 1.6px stroke.
const mark11 = () => div().size(11).rounded_full();

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}


// The rail's width: the expanded list's 16px inset (8 list + 8 row) either side of its 14px icon column,
// so rail icons sit where the expanded ones do. Rail cells center themselves in it.
export const RAIL = 46;

// To the rail, or back to the width it had.
export function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px ?? Infinity;
  const railed = width < 160;
  if (!railed) setShared("agents-sidebar.width", width);
  run("layout.resize", { id: "sidebar", px: railed ? (shared("agents-sidebar.width") ?? 268) : RAIL });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
// A shepherdr-chat agent's pane is the chat's hidden host: focusing it leaves the chat to notice on its 400 ms tick,
// move focus over and take the keyboard 150 ms later. Focus the chat and put the keyboard in its composer now.
export function focusAgent(a) {
  const chat = panes().find((p) => p.tab === a.tab && p.mod === "shepherdr-chat");
  run("pane.focus", { pane: chat?.pane ?? a.pane });
  if (chat) run("shepherdr-chat.focus"); // every chat copy gets it; only the shown tab's takes the keyboard
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A terminal that's an agent, not a process it started: an agent program, a template (claude-chat …), a herdr-chat
// role or a status report. Same as processes-shepherdr's isAgent.
const isAgent = (k) => Boolean(k.program?.agent || k.template || k.labels?.["herdr-chat.role"] || k.report);

// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
// A space's state, most pressing first: an agent needing you, then finished ones (done before idle) whose PR
// fails, finished without a PR, finished with a PR ready to merge, then working, then waiting on a PR's checks.
const SPACE_STATUS_KEY = "agents-sidebar.space-status";
const SPACE_PRECEDENCE = ["blocked", "done:failed", "idle:failed", "done", "idle", "done:passed", "idle:passed", "working", "checks"];
// A merged PR counts as none: the agent is simply done or idle.
const spaceStatus = (status, pr) => {
  if (status !== "idle" && status !== "done") return status;
  if (pr === "pending") return "checks";
  return pr === "failed" || pr === "passed" ? `${status}:${pr}` : status;
};
const SECTION = { 4:"Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    // folds live in shared state, so the rail, the drawer and the full list fold alike.
    this.folded = {
      has: (k) => (shared("agents-sidebar.folded") ?? []).includes(k),
      add: (k) => setShared("agents-sidebar.folded", [...(shared("agents-sidebar.folded") ?? []), k]),
      delete: (k) => setShared("agents-sidebar.folded", (shared("agents-sidebar.folded") ?? []).filter((x) => x !== k)),
    };
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    if (checking()) checkPr();
    // Open PRs' states, as the project board shows them, for every local space (remote machines' folders aren't
    // here), so a background space's agents (Auto fix, the rings) see their PRs change too. One copy loads (the
    // drawer's peek copies read it). Requests run one at a time, the shown space first.
    // The shown space: every 30s while one of its checks is running, else 120s, and 300s once the window's been in
    // the background 10 minutes; at once on switching to it or a push, then every 15s for 3 minutes after the push.
    // Background spaces: every 300s, whatever their checks are doing.
    else if (!props()?.peek) {
      // Per space id: when its last poll started (last) and finished (done), and whether its checks were running.
      const last = {}, done = {}, pend = {};
      let busy = false, active = Date.now(), polled = null, refs = null, pushed = 0;
      // A space one of whose agents just ended a turn (it may have opened a PR): polled at once, shown or not.
      const kicked = {}, working = new Set();
      const shownSpace = () => spaces().find((s) => s.active && !s.machine);
      const shownDue = () => {
        const s = shownSpace(), now = Date.now();
        if (!s) return false;
        if (s.id !== polled) {
          if (now - (done[s.id] ?? 0) >= 5000) return true; // switched to: at once, unless a poll just finished
          polled = s.id;
        }
        const every = now - pushed < 180000 ? 15000 : now - active > 600000 ? 300000 : pend[s.id] ? 30000 : 120000;
        return now - (last[s.id] ?? 0) >= every || pushed > (last[s.id] ?? 0) || kicked[s.id] > (last[s.id] ?? 0);
      };
      // The next space to poll: the shown one if due, else the background one longest unpolled, if 300s or more.
      const next = () => {
        if (shownDue()) return shownSpace();
        const now = Date.now(), shown = shownSpace()?.id;
        return spaces().filter((s) => !s.machine && s.id !== shown && (now - (last[s.id] ?? 0) >= 300000 || kicked[s.id] > (last[s.id] ?? 0)))
          .sort((x, y) => (last[x.id] ?? 0) - (last[y.id] ?? 0))[0];
      };
      // What each orchestrator (a terminal labeled shepherdr.orchestrator) last knew of its space's agents' PRs, by
      // its terminal (prNotes), kept across restarts so a merge is noted once. Never pruned: a few urls an orchestrator.
      let seenPrs = {};
      try { seenPrs = JSON.parse(localStorage.getItem("orchestrator-prs") ?? "{}") ?? {}; } catch {}
      // Tells the space's orchestrators when one of its agents' PRs (on their folders' branches, or attached) is
      // merged or closed, as nothing else wakes them for it. Not their own PRs.
      const noteOrchestrators = (mine, links, checks) => {
        const orch = new Set(terminals().filter((t) => t.labels?.["shepherdr.orchestrator"]).map((t) => t.address));
        const leads = mine.filter((p) => orch.has(p.terminal));
        if (!leads.length) return;
        const prsOf = (ps) => ps.flatMap((p) => [...(checks.prs?.[p.cwd] ?? []), ...(links[p.terminal]?.add ?? [])]);
        const own = new Set(prsOf(leads));
        const urls = prsOf(mine.filter((p) => !orch.has(p.terminal))).filter((u) => !own.has(u));
        let dirty = false;
        for (const lead of new Set(leads.map((p) => p.terminal))) {
          const { seen, notes } = prNotes(seenPrs[lead] ?? {}, urls, checks.revs, checks.bases);
          if (JSON.stringify(seen) !== JSON.stringify(seenPrs[lead] ?? {})) { seenPrs[lead] = seen; dirty = true; }
          for (const note of notes) hc(["send", lead, note]).catch(() => {}); // waits out a working turn: not awaited
        }
        if (dirty) localStorage.setItem("orchestrator-prs", JSON.stringify(seenPrs));
      };
      const pollSpace = async (space, ctx) => {
        const tabs = new Set(space.tabs.map((tab) => tab.id));
        const mine = panes().filter((p) => tabs.has(p.tab));
        // PRs attached to the space's agents in the PR tab, from any repo, so it knows when they change too.
        let links = {};
        try { links = JSON.parse((await readTextFile(`${appHome()}/mods/github-pr/.links.json`).catch(() => null)) ?? "{}") ?? {}; } catch {}
        const extra = mine.flatMap((p) => links[p.terminal]?.add ?? []);
        // The task IDs something here can show a PR for: as prOf matches agents, and the board's cards.
        const names = agents().filter((a) => a.space === space.id).flatMap((a) => [a.pane_name, a.tab_name, a.title, a.space_name]);
        const wanted = new Set([
          ...names.map((s) => TASK_ID.exec(s ?? "")?.[1]?.toUpperCase()).filter(Boolean),
          ...Object.values(shared("project-board.attached") ?? {}).map((k) => String(k).toUpperCase()),
          ...(globalThis.projectBoardKept?.spaces?.[space.id]?.tasks ?? []).map((task) => String(task.key).toUpperCase()),
        ]);
        const checks = await loadChecks([...mine.map((p) => p.cwd), space.folder], extra, wanted, ctx);
        if (checks) noteOrchestrators(mine, links, checks);
        return checks;
      };
      const load = () => cx.spawn(async () => {
        if (busy) return;
        busy = true;
        try {
          // A cycle's memo: spaces sharing a repo or a PR ask GitHub once. The shown space starts a fresh one, so
          // it never reads a background space's older answers.
          let memo = new Map();
          for (let space; (space = next()); ) {
            const shown = space.id === shownSpace()?.id;
            if (shown) { memo = new Map(); polled = space.id; }
            const before = last[space.id];
            last[space.id] = Date.now();
            // A background poll stops before its next request once the shown space is due, which goes next.
            let aborted = false;
            const abort = () => (aborted = !shown && space.id !== shownSpace()?.id && shownDue());
            const checks = await pollSpace(space, { memo, abort });
            done[space.id] = Date.now();
            if (aborted) { last[space.id] = before; delete done[space.id]; continue; } // retried after the shown one
            if (!checks) continue; // no repo, offline or rate-limited: keep the last known
            const { revs, bases, pending: running, ...states } = checks;
            pend[space.id] = running;
            const ids = new Set(spaces().map((s) => s.id)); // a closed space's go, and one closed mid-poll isn't written
            if (!ids.has(space.id)) continue;
            const old = shared(PR_KEY) ?? {};
            const fresh = { ...Object.fromEntries(Object.entries(old).filter(([id]) => ids.has(id))), [space.id]: states };
            if (JSON.stringify(fresh) !== JSON.stringify(old)) setShared(PR_KEY, fresh);
            const oldRevs = shared(REVS_KEY) ?? {};
            if (Object.entries(revs).some(([u, r]) => oldRevs[u] !== r)) setShared(REVS_KEY, { ...oldRevs, ...revs });
          }
        } finally {
          busy = false;
        }
      });
      load();
      // A push from the shown space (a folder's upstream ref moved, read with git, so free): look at once, then every
      // 15s for 3 minutes, as GitHub takes a while to start the new commit's checks (till then it looks unchanged).
      const upstreams = async () => {
        const space = shownSpace();
        if (!space) return null;
        const tabs = new Set(space.tabs.map((tab) => tab.id));
        const dirs = [...new Set([...panes().filter((p) => tabs.has(p.tab)).map((p) => p.cwd), space.folder].filter(Boolean))];
        const r = await exec("sh", ["-c", 'for d; do git -C "$d" rev-parse @{u} 2>/dev/null; done', "_", ...dirs]).catch(() => null);
        return `${space.id} ${r?.stdout ?? ""}`;
      };
      cx.timer.every(5000, () => cx.spawn(async () => {
        if (window()?.active) active = Date.now();
        const now = await upstreams();
        if (refs !== null && now !== null && now !== refs) {
          // Another space's push burst doesn't carry over to the one switched to.
          if (now.split(" ")[0] === refs.split(" ")[0]) pushed = Date.now(); else pushed = 0;
        }
        if (now !== null) refs = now;
        for (const a of agents()) {
          if (a.status === "working") working.add(a.address);
          else if (working.delete(a.address) && a.space) kicked[a.space] = Date.now();
        }
        load();
      }));
    }
  }

  // An idle or done agent's open PR state (see pr-checks.js): the PR on its folder's branch, else as the board matches: the task attached
  // in the board's Task tab, else a task ID in its pane, tab, title, branch or space name.
  // The PR on the agent's folder's branch comes first.
  prOf(a, branch, paneOf) {
    const { tasks: checks, cwds } = shared(PR_KEY)?.[a.space] ?? {};
    if (!checks || a.pending) return null;
    const pane = paneOf.get(a.pane);
    if (cwds?.[pane?.cwd]) return cwds[pane.cwd];
    const key = shared("project-board.attached")?.[pane?.terminal];
    if (key != null) return checks[key] ?? null;
    const m = [a.pane_name, a.tab_name, a.title, branch, a.space_name].map((s) => TASK_ID.exec(s ?? "")).find(Boolean);
    return m ? checks[m[1].toUpperCase()] ?? null : null;
  }

  // Each space's most pressing agent state, for the spaces list's rows (agents-sidebar-spaces draws it):
  // shared SPACE_STATUS_KEY, space id -> a SPACE_PRECEDENCE word. Sub-agents without a pane aren't counted.
  publishSpaceStatus(all, allSpaces, settled, paneOf) {
    const branch = new Map(allSpaces.map((s) => [s.id, s.branch ?? ""]));
    const out = {};
    for (const a of all) {
      if (!a.space || settled.has(a.tab)) continue;
      const k = spaceStatus(a.status, this.prOf(a, branch.get(a.space), paneOf));
      const rank = SPACE_PRECEDENCE.indexOf(k);
      if (rank >= 0 && (out[a.space] == null || rank < SPACE_PRECEDENCE.indexOf(out[a.space]))) out[a.space] = k;
    }
    if (JSON.stringify(out) !== JSON.stringify(shared(SPACE_STATUS_KEY) ?? {})) setShared(SPACE_STATUS_KEY, out);
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  // Only the main copy stamps; the drawer's peek copies read its stamps, else each copy stamps a change
  // when it happens to render and the rail and drawer sort differently.
  track(list, now) {
    if (props()?.peek) {
      this.changed = shared("agents-sidebar.changed") ?? this.changed;
      return;
    }
    let dirty = !shared("agents-sidebar.changed");
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
    setShared("agents-sidebar.changed", { ...this.changed });
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // A sub-agent opens full screen as its parent does: its own pane if it has one, else its chat as a tab.
  openSub(addr) {
    const a = this.agentsByAddr.get(addr);
    a ? focusAgent(a) : this.peek(addr, true);
  }

  // Rename a row in place: Enter, leaving the field or clicking outside it saves, Escape cancels; "" goes back to its automatic name.
  startRename(a, current, cx) {
    this.endRename(false, cx);
    this.renaming = a.address;
    this.renamePane = a.pane;
    const input = (this.renameInput = InputState.new({}));
    input.set_value(current ?? "");
    // Focus once the Input has rendered; select after focusing, which would otherwise move the cursor.
    const grab = () => {
      if (this.renameInput !== input) return;
      input.focus();
      input.set_selected_range({ start: 0, end: input.value().length });
    };
    // A double click's first click focused the row's pane, and that lands after the field has taken the
    // keyboard; a chat (mods/chat refocus) then pulls it into its composer again at 150 and 500 ms. Take it
    // back for a moment rather than treating those blurs as leaving the field. A click outside still saves.
    const settleUntil = Date.now() + 800;
    input.on("submit", (_e, cx) => this.endRename(true, cx));
    input.on("blur", (_e, cx) => (Date.now() < settleUntil ? cx.timer.after(0, grab) : this.endRename(true, cx)));
    cx.notify();
    cx.timer.after(0, grab);
  }

  endRename(save, cx) {
    const input = this.renameInput;
    if (!input) return;
    this.renameInput = null;
    this.renaming = null;
    if (save) run("pane.rename", { pane: this.renamePane, name: input.value().trim() });
    input.release();
    cx.notify();
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it. Other terminals it started
  // (`hc run` dev servers) aren't agents: processes-shepherdr lists those.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live" && isAgent(k));
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = this.oneKind ? null : icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => (sidebarIdle() ? s.bg(t.hover) : s))
      .on_click(() => this.openSub(k.address))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    // An idle or done agent with an open PR: its state's color (spinning while checks run), done still a dot.
    const pr = (a.status === "idle" || a.status === "done") && PR_LOOK[a.pr];
    if (pr) {
      const c = t[pr.color];
      const mark = a.pr === "pending"
        ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(c).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 })
        : a.status === "done" ? mark11().bg(c) : mark11().border(1.6).border_color(c);
      return div().id(`pr-${a.address}`).flex_none().mx(a.pr === "pending" ? 1 : 1.5).tooltip(pr.tip).child(mark);
    }
    // The faint opacity loop keeps the window repainting fast enough for a smooth spin (see chat/util.js spinner).
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 });
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return mark11().mx(1.5).flex_none().border(1.6).border_color(t.idle ?? t.dim);
    return mark11().mx(1.5).flex_none().bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    // The rail draws the full list under drawer.js's veil, so switching fades instead of swapping rows.
    const collapsed = false;
    // Only the active space's agents.
    // Read each host list once: every read copies the whole list into JS, and the host stops a slow render.
    const allSpaces = spaces();
    const activeSpace = allSpaces.find((x) => x.active)?.id;
    // Archived agents are their settled tab's; one needing you unsettles it and comes back.
    const settled = new Set(allSpaces.flatMap((x) => x.tabs).filter((tab) => tab.settled).map((tab) => tab.id));
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const allPanes = panes();
    // A new chat with nothing sent yet (shared "chat.unsent") has no row, though its host may be up already.
    const unsentPanes = shared("chat.unsent") ?? {};
    const unsent = new Set(allPanes.filter((p) => unsentPanes[p.pane]).map((p) => p.tab));
    const allAgents = agents().filter((a) => !unsent.has(a.tab));
    let list = allAgents.filter((a) => a.space === activeSpace && !settled.has(a.tab));
    // A new shepherdr-chat starts its host terminal (the agent) on its first message, and that only joins agents()
    // once it's placed, seconds later. Until the first message (shared "chat.started") the chat gets no row; after
    // it, list the chat pane itself as a working row until the agent's arrives. `pending` rows have a pane id for an address.
    const hosted = new Set(allAgents.map((a) => a.tab));
    const started = shared("chat.started") ?? {};
    const activeSpaceInfo = allSpaces.find((x) => x.id === activeSpace);
    const activeTabs = new Map((activeSpaceInfo?.tabs ?? []).map((tab) => [tab.id, tab]));
    const known = shared("new-menu.agents")?.[""] ?? [];
    for (const p of allPanes) {
      const tab = activeTabs.get(p.tab);
      if (p.mod !== "shepherdr-chat" || !tab || tab.settled || hosted.has(p.tab) || unsent.has(p.tab) || !started[p.pane]) continue;
      hosted.add(p.tab);
      list.push({
        address: p.pane, pane: p.pane, tab: p.tab, space: activeSpace, space_name: activeSpaceInfo.name,
        status: "working", program: known.find((k) => k.key === started[p.pane]) ?? null, title: tab.name,
        pane_name: p.name, seq: 0, pinned: false, focused: p.focused, pending: true,
      });
    }
    const paneOf = new Map(allPanes.map((p) => [p.pane, p]));
    list = list.map((a) => ({ ...a, pr: this.prOf(a, activeSpaceInfo?.branch ?? "", paneOf) }));
    if (!props()?.peek) this.publishSpaceStatus(allAgents, allSpaces, settled, paneOf);
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.agentsByAddr = new Map(list.map((a) => [a.address, a]));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    // the rail keeps the full list's rows (sub-agents too), so the two line up.
    const trees = new Map();
    const subsOf = (addr) => trees.get(addr) ?? trees.set(addr, this.tree(all, addr)).get(addr);
    const nested = new Set(list.flatMap((a) => subsOf(a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    // The list is one space's, so grouping by space says nothing: always by priority.
    const byPriority = true;
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...subsOf(a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    // A spun-out agent (spinout.js) runs its space: listed first, under its own header.
    const orchs = new Set(all.filter((x) => x.labels?.["shepherdr.orchestrator"]).map((x) => x.address));
    const orchestrators = list.filter((a) => orchs.has(a.address));
    const pinned = list.filter((a) => a.pinned && !orchs.has(a.address));
    const rest = list.filter((a) => !a.pinned && !orchs.has(a.address));
    list = [...orchestrators, ...pinned, ...rest];
    this.order = list;
    setAgentOrder(list.filter((a) => !a.pending).map((a) => a.address));
    // with a mod pane focused (a chat), the shown tab's agents count as selected.
    const ft = focused()?.tab;
    const tabFocused = list.some((a) => a.tab === ft && a.focused);
    const selected = (a) => a.focused || (a.tab === ft && !tabFocused);
    // every agent the same kind: no kind icon on each row.
    // Sub-agents count too: they follow the same rule.
    const kinds = list.flatMap((a) => [a, ...subsOf(a.address).map((s) => s.t)]);
    const oneKind = (this.oneKind = new Set(kinds.map((a) => a.program?.key ?? a.program?.name)).size <= 1);

    // Sub-agents aren't listed: they're in the context panel's Sub-agents tab (subagents-shepherdr). They still count
    // toward their parent's place (urgency).
    const withKids = (a, i) => [row(a, i)];

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    const leads = leadPanes(allPanes);
    const tabs = new Map(allSpaces.flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const termOf = new Map(all.map((x) => [x.address, x]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      const own = tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "");
      // A chat's agent gets the sub-agents' Haiku title (labels.js), redone after each turn. Its tab name is only
      // the first prompt (shepherdr-chat's renameTab); a rename is the pane name.
      const term = termOf.get(a.address);
      const chat = term?.labels?.["herdr-chat.chat"];
      // A tab the person or an agent renamed (shepherdr-chat's "chat.named-tabs") keeps that name: no Haiku title.
      const terse = chat && !(shared("chat.named-tabs") ?? {})[a.tab] ? labelOf(chat, { turn: term.turn, working: a.status === "working", given: term.labels?.title || own || null, fixed: Boolean(term.labels?.title), agent: term.labels?.agent }, cx) : null;
      // a pane name (pane.rename, double/right-click a row) wins.
      return [a.address, a.pane_name || terse || own];
    }));
    const label = (a) => labels.get(a.address);
    // A /fork's agent (shepherdr-chat): its host's label names the agent it came from.
    const forkedFrom = new Map(all.filter((x) => x.labels?.["shepherdr.forked-from"]).map((x) => [x.address, x.labels["shepherdr.forked-from"]]));
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }
    // The selected row's name, for the title bar.
    const current = list.find(selected);
    const activeTitle = current ? (/^\d+$/.test(label(current)) ? current.program?.name || label(current) : label(current)) : null;
    if (shared("agents-sidebar.active-title") !== activeTitle) setShared("agents-sidebar.active-title", activeTitle);
    // Its live folder, for opens-in; with no agent selected, the space's (its first terminal's live folder, else
    // where it was made, as the spaces list shows it). Null on another machine, where this computer's apps can't open it.
    const space = allSpaces.find((x) => x.id === (current?.space ?? activeSpace));
    const spaceTabs = new Set((space?.tabs ?? []).map((tab) => tab.id));
    const activeCwd = !space || space.machine ? null
      : (current && !current.pending ? allPanes.find((p) => p.pane === current.pane)?.cwd
        : allPanes.find((p) => spaceTabs.has(p.tab) && p.cwd)?.cwd || space.folder || home()) || null;
    if (shared("agents-sidebar.active-cwd") !== activeCwd) setShared("agents-sidebar.active-cwd", activeCwd);

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        // The expanded row with only its status: same margin, padding and height.
        return h_flex()
          .id(`ag-${a.address}`)
          .px(8)
          .h(30)
          .flex_none()
          .rounded(8)
          .items_center()
          .cursor_pointer()
          .when(selected(a), (el) => el.bg(t.selected))
          .when(!selected(a), (el) => el.hover((s) => (sidebarIdle() ? s.bg(t.hover) : s)))
          .on_hover((on) => on ? setShared("agents-sidebar.hovered-agent", a.address)
            : shared("agents-sidebar.hovered-agent") === a.address && setShared("agents-sidebar.hovered-agent", null))
          .on_click(() => focusAgent(a))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !selected(a);
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      // The list is one space's: rows never need to name it.
      const full = false;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .overflow_hidden()
        .when(selected(a), (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => (sidebarIdle() ? s.bg(t.hover) : s))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          // The project board lights this agent's task card.
          if (on) setShared("agents-sidebar.hovered-agent", a.address);
          else if (shared("agents-sidebar.hovered-agent") === a.address) setShared("agents-sidebar.hovered-agent", null);
          cx.notify();
        })
        .on_click((e, cx) => {
          if (this.renaming === a.address) return;
          if (e.click_count === 2) this.startRename(a, name, cx);
          // Already active: refocusing would only make a chat pull the keyboard into its composer.
          else if (!selected(a)) focusAgent(a);
        })
        .on_mouse_down("right", (e) => this.rowMenu?.(a, name, e.position))
        .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)))
        // Everything the rail hides, as one group that fades with it (drawer.js).
        .child(drawerFade(h_flex().flex_1().min_w(0).gap(9).items_center()
        .when(Boolean(pic) && !oneKind, el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(this.renaming === a.address
          ? div().id(`rename-${a.address}`).flex_1().min_w(0)
            .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.endRename(false, cx); } })
            // Clicking somewhere that takes no focus never blurs the field, so a press outside saves too.
            .on_mouse_down_out((_e, cx) => this.endRename(true, cx))
            .child(Input.new(this.renameInput).w_full().h(22).px(4).rounded(4).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground))
          : div().flex_1().min_w(0).truncate().text_color(idle ? t.muted : t.foreground).child(name))
        .when(forkedFrom.has(a.address) && this.renaming !== a.address, (el) => el.child(div().id(`forked-${a.address}`).flex_none()
          .tooltip(`Forked from ${labels.get(forkedFrom.get(a.address)) ?? "another agent"}`)
          .child(svg("mods/agents-sidebar-agents/git-fork.svg").size(12).text_color(t.dim))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(div()
          .id(`archive-${a.address}`)
          .flex_none()
          .p(2)
          .rounded(4)
          .text_color(t.dim)
          .cursor_pointer()
          .hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s))
          .tooltip("Archive")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            openArchive(a); // asks what to clean up, then closes the tab
          })
          .child(svg("mods/workspace-chrome/archive.svg").size(13))), true));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = [
      ...(orchestrators.length ? [{ id: "orchestrator", label: "Orchestrator", status: null, members: orchestrators }] : []),
      ...(pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : []),
    ];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      // in the rail, a header's place is kept (a short rule; click folds, hover names it).
      if (collapsed) return h_flex().id(g.id).h(30).px(8).pt(8).flex_none().items_center().cursor_pointer().tooltip(g.label || "Agents")
        .on_click((_e, cx) => { open ? this.folded.add(g.id) : this.folded.delete(g.id); cx.notify(); })
        .child(div().w(14).h(1).bg(open ? t.border : (t[top] ?? t.dim)));
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .overflow_hidden()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => (sidebarIdle() ? s.text_color(t.foreground) : s))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(drawerFade(h_flex().gap(6).min_w(0)
          .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
          .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    // the rail has the same groups as the full list (was a flat list).
    const rows = [...groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]), ...(this.extraRows?.(t, collapsed) ?? [])];

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      // A subclass's listBorder() can drop the rule above the list (nothing above it to separate).
      .when(this.listBorder?.() !== false, (el) => el.border_t(1).border_color(t.border))
      .text_size(13)
      // the rail keeps the title row's height, so the rows line up.
      .when(collapsed, (el) => el.child(div().h(41).flex_none()))
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(drawerFade(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents")))
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(drawerFade(div().px(16).py(6).text_size(12).text_color(t.dim).child("No agents yet"))),
      )
      // no » under the rail; the drawer (hover the rail) has the sidebar button.
      .child(v_flex().id("ag-list").gap(2).flex_1().min_h(0).px(8).overflow_y_scrollbar().mode("always").children(rows));
  }
}
