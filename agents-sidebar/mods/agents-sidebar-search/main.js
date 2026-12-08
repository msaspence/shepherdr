// ⌘K search (agents-sidebar layout): spaces, open agents, PRs and board tasks from every space, fuzzy ranked
// (rank.js). Empty, it lists the open agents, the active space's first. "Include archived" (⌥A) adds archived and
// settled agents, closed and merged PRs, and Done tasks. Enter or a click goes to the result's agent, or prepares one
// as the board does (a task) or on the PR's own branch (a PR).
// Everything comes from what's on this machine: agents-sidebar-agents' archived.json, pr-checks' etags.json and
// project-board's per-space task cache, read once on open.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, spaces, panes, run, exec, theme, props, closeOverlay, shared, notify, appHome, readTextFile } from "herdr";
import { search } from "./rank.js";

const ICONS = "mods/agents-sidebar-search/icons";
const ROW_H = 34;
const LIST_MAX = 408;
const TASK_ID = /\b([A-Z]{2}-\d+)\b/i; // project-board's
const PR_CHECKS = "agents-sidebar.pr-checks"; // space id -> { prs: { [dir]: its branch's open PR urls } } (pr-checks.js)

// As picker/main.js draws a space: its colour (shared "space.colors", only read here) and leading emoji or letter.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
function spaceColor(t, s) {
  if (!s || s.name === "~") return t.dim;
  const c = shared("space.colors")?.[s.id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
}
const EMOJI = /^(?:[#*0-9]️?⃣|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=️)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))️?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:‍\p{Extended_Pictographic}️?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}‍])/u;
const avatar = (name) => EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");

const ago = (ms) => { // archived.js's
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const cut = (s) => (s.length > 32 ? s.slice(0, 31) + "…" : s);
const newChat = () => `c-${Math.random().toString(16).slice(2, 10)}`;
const dirOf = (s) => shared("space.dirs")?.[s.id] || s.folder;

// Each space folder's GitHub repo ("owner/name", lower case), for a PR's space. Kept for the app's run.
const repoOf = new Map();
async function learnRepos() {
  await Promise.all(spaces().filter((s) => !s.machine && dirOf(s) && !repoOf.has(dirOf(s))).map(async (s) => {
    const r = await exec("git", ["remote", "get-url", "origin"], { cwd: dirOf(s) }).catch(() => null);
    const m = /github\.com[:/](.+?\/.+?)(?:\.git)?\/?$/.exec(r?.stdout?.trim() ?? "");
    repoOf.set(dirOf(s), m ? m[1].toLowerCase() : null);
  }));
}

// What's on disk: archived agents, PRs and tasks, as search items (spaces and open agents are live: liveItems).
async function loadDisk() {
  const home = appHome();
  const json = async (path) => { try { return JSON.parse(await readTextFile(path)); } catch { return null; } };
  const [archived, etags, ls] = await Promise.all([
    json(`${home}/data/agents-sidebar-agents/archived.json`),
    // Over readTextFile's 1 MiB limit it fails, and the search has no PRs (see the spec's risks).
    json(`${home}/mods/github-pr/.cache/etags.json`),
    exec("ls", [`${home}/data/project-board/tasks`]).catch(() => null),
  ]);
  const items = [];
  for (const [space, list] of Object.entries(archived ?? {}))
    for (const e of list) items.push({ kind: "agent", archived: true, entry: e, space, title: e.name || "Agent", at: e.at });
  // Open lists first, so a PR in both is its open entry.
  const lists = Object.entries(etags ?? {}).map(([k, v]) => [/^repos\/([^/]+\/[^/]+)\/pulls\?state=(open|closed)/.exec(k), v?.data]).filter(([m, d]) => m && Array.isArray(d));
  lists.sort(([a], [b]) => (a[2] === "open" ? 0 : 1) - (b[2] === "open" ? 0 : 1));
  const seen = new Set();
  let n = 0;
  for (const [[, repo, state], data] of lists)
    for (const p of data) {
      if (!p?.url || seen.has(p.url)) continue;
      seen.add(p.url);
      const number = p.number ?? Number(/\/pull\/(\d+)/.exec(p.url)?.[1]);
      const st = state === "open" ? "open" : p.merged ? "merged" : "closed";
      items.push({ kind: "pr", archived: st !== "open", state: st, repo: repo.toLowerCase(), number, title: `#${number} ${p.title ?? ""}`, head: p.head, url: p.url, at: -n++ });
    }
  const files = (ls?.code === 0 ? ls.stdout.split("\n") : []).filter((f) => f.endsWith(".json"));
  await Promise.all(files.map(async (f) => {
    const space = f.slice(0, -5);
    for (const t of (await json(`${home}/data/project-board/tasks/${f}`))?.tasks ?? [])
      items.push({ kind: "task", archived: t.status === "Done", task: t, space, title: `${t.key} ${t.title}`, at: 0 });
  }));
  return items;
}

// Unsettled (or, with `withSettled`, settled too) agent tabs, one row each: the active space's first, then sidebar order.
function liveAgents(allSpaces, withSettled) {
  const unsentPanes = shared("chat.unsent") ?? {};
  const unsent = new Set(panes().filter((p) => unsentPanes[p.pane]).map((p) => p.tab));
  const tabs = new Map(allSpaces.flatMap((s) => s.tabs.map((tab) => [tab.id, tab])));
  const order = [...allSpaces].sort((a, b) => b.active - a.active).map((s) => s.id);
  const byTab = new Map();
  for (const a of agents()) {
    const tab = tabs.get(a.tab);
    if (!tab || byTab.has(a.tab) || unsent.has(a.tab) || (tab.settled && !withSettled)) continue;
    byTab.set(a.tab, { kind: "agent", archived: Boolean(tab.settled), settled: tab.settled, agent: a, space: a.space, tab: a.tab,
      title: a.pane_name || (tab.named && tab.name) || a.title || tab.name || a.program?.name || "Agent", at: tab.settled ? 1 : 2 });
  }
  return [...byTab.values()].sort((x, y) => order.indexOf(x.space) - order.indexOf(y.space));
}

export default class Search extends View {
  init(_props, cx) {
    this.archived = false;
    this.at = 0;
    this.scroll = 0;
    this.disk = [];
    this.input = InputState.new({ placeholder: "Search spaces, agents, PRs and tasks…" });
    this.input.on("change", (_e, cx) => { this.at = 0; this.scroll = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => {
      const rows = this.rows();
      if (!rows.length && this.input.value().trim() && !this.archived) return this.toggle(cx);
      this.go(rows[this.at]);
    });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      this.disk = await loadDisk();
      cx.notify();
      await learnRepos();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  toggle(cx) {
    this.archived = !this.archived;
    this.at = 0;
    this.scroll = 0;
    this.input.focus();
    cx.notify();
  }

  rows() {
    const q = this.input.value().trim();
    const allSpaces = spaces();
    const known = new Set(allSpaces.map((s) => s.id));
    if (!q) return liveAgents(allSpaces, false).slice(0, 50);
    const items = [
      ...allSpaces.map((s) => ({ kind: "space", space: s.id, title: s.name, at: 0 })),
      ...liveAgents(allSpaces, this.archived),
      // A task cache for a space that's gone is skipped; an archived agent's is shown as "(deleted space)".
      ...this.disk.filter((i) => (this.archived || !i.archived) && (i.kind !== "task" || known.has(i.space))),
    ];
    const name = (id) => allSpaces.find((s) => s.id === id)?.name ?? "";
    for (const i of items)
      i.fields ??= i.kind === "pr" ? [`#${i.number}`, i.title, i.head] : i.kind === "task" ? [i.task.key, i.task.title] : [i.title, i.kind === "agent" ? name(i.space) : ""];
    return search(items, q, 50);
  }

  // Closes, then goes. A row whose agent or space went meanwhile does nothing.
  go(r) {
    this.close();
    if (!r) return;
    const allSpaces = spaces();
    const space = allSpaces.find((s) => s.id === r.space);
    if (r.kind === "space") return void toSpace(space);
    if (r.kind === "agent" && r.entry) {
      toSpace(space);
      const restore = globalThis.agentsSidebar?.restoreArchived;
      if (!restore) return void notify({ title: "Couldn't restore it", body: "The agents sidebar hasn't loaded.", level: "error" });
      return void restore(r.entry, space?.id).catch((e) => notify({ title: "Couldn't restore it", body: String(e?.message ?? e), level: "error" }));
    }
    if (r.kind === "agent") {
      if (!space?.tabs.some((tab) => tab.id === r.tab)) return;
      toSpace(space);
      return void run("tab.select", { id: r.tab });
    }
    if (r.kind === "task") return this.goTask(r, space);
    if (r.kind === "pr") return this.goPr(r, allSpaces);
  }

  // Its agent (the board's rule, in the task's space), else a new chat for it as the board's start button makes.
  goTask(r, space) {
    if (!space) return;
    const board = globalThis.projectBoard;
    const found = board?.agentsForTask ? board.agentsForTask(r.task.key, space.id) : { agents: agentsByTaskId(r.task.key, space), unsent: null };
    const a = found.agents.find((x) => x.pane);
    toSpace(space);
    if (a) return void run("pane.focus", { pane: a.pane });
    if (board?.startAgent) return void board.startAgent(r.task, found.unsent, space.id);
    // No board loaded this run: the same chat, without the branch and agent arguments only project-board can make.
    const name = `${r.task.key} ${r.task.title}`;
    run("tab.new", { name: cut(name), space: space.id, mod: "shepherdr-chat",
      props: { chat: newChat(), provider: "claude", task: r.task.key, cwd: dirOf(space),
        attach: [{ id: `task:${r.task.key}`, kind: "task", label: name, url: r.task.url || null, prompt: name }] } });
  }

  // The agent on its head branch (its space's branch, or its own worktree's), else a new chat in the PR's repo's
  // space with its worktree on that branch (shepherdr-chat's props.checkout).
  goPr(r, allSpaces) {
    const checks = shared(PR_CHECKS) ?? {};
    const dirs = shared("chat.dirs") ?? {};
    const cwd = new Map(panes().map((p) => [p.pane, p.cwd]));
    const branch = new Map(allSpaces.map((s) => [s.id, s.branch]));
    const a = liveAgents(allSpaces, false).find(({ agent }) => branch.get(agent.space) === r.head
      || [dirs[agent.pane], cwd.get(agent.pane)].some((d) => d && checks[agent.space]?.prs?.[d]?.includes?.(r.url)));
    if (a) {
      toSpace(allSpaces.find((s) => s.id === a.space));
      return void run("tab.select", { id: a.tab });
    }
    const space = allSpaces.find((s) => !s.machine && repoOf.get(dirOf(s)) === r.repo) ?? allSpaces.find((s) => s.active);
    toSpace(space);
    run("tab.new", { name: cut(r.title), space: space?.id, mod: "shepherdr-chat",
      props: { chat: newChat(), provider: "claude", text: `${r.title} ${r.url}`, checkout: r.head, ...(space ? { cwd: dirOf(space) } : {}) } });
  }

  row(t, r, on) {
    const allSpaces = spaces();
    const space = allSpaces.find((s) => s.id === r.space);
    const icon = r.kind === "space" ? "layers" : r.kind === "task" ? "list-checks" : r.kind === "pr" ? (r.state === "merged" ? "git-merge" : r.state === "closed" ? "git-pull-request-closed" : "git-pull-request")
      : r.entry ? "archive" : "bot";
    const note = r.entry ? ago(r.at) : r.settled ? "archived" : r.kind === "pr" && r.archived ? r.state : r.kind === "task" && r.archived ? "done" : null;
    const where = r.kind === "pr"
      ? div().flex_none().max_w(160).truncate().text_size(11).text_color(t.dim).child(r.repo.split("/")[1])
      : r.kind === "space" ? null
      : h_flex().flex_none().max_w(160).gap(6).items_center()
        .child(h_flex().size(16).flex_none().rounded(4).bg(spaceColor(t, space)).items_center().justify_center().text_size(9.5).font_bold().text_color("#ffffff").child(space ? avatar(space.name) : "?"))
        .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(space?.name ?? "(deleted space)"));
    return h_flex().id(`s-${r.kind}-${r.tab ?? r.url ?? r.entry?.session ?? r.task?.key ?? ""}-${r.space ?? ""}`)
      .h(ROW_H).flex_none().px(10).gap(10).rounded(7).items_center().cursor_pointer()
      .when(on, (el) => el.bg(t.hover))
      .when(r.archived, (el) => el.opacity(0.55))
      .on_click(() => this.go(r))
      .child(svg(`${ICONS}/${icon}.svg`).size(14).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.title))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(note)))
      .when(Boolean(where), (el) => el.child(where));
  }

  render() {
    const t = theme();
    const q = this.input.value().trim();
    const rows = this.rows();
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    // A strip of fixed-height rows (as the picker's), moved only as far as keeps the selection in view.
    const total = rows.length * ROW_H;
    const height = Math.min(LIST_MAX, total);
    const maxScroll = Math.max(0, total - height);
    const top = this.at * ROW_H;
    if (top < this.scroll) this.scroll = top;
    if (top + ROW_H > this.scroll + height) this.scroll = top + ROW_H - height;
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    const first = Math.floor(this.scroll / ROW_H);
    const shown = rows.slice(first, Math.ceil((this.scroll + height) / ROW_H));

    const empty = !rows.length;
    const prominent = empty && q && !this.archived;
    return v_flex()
      .id("agents-sidebar-search")
      .track_focus(this.handle)
      .w_full().min_h(0).p(14).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        if (e.keystroke === "escape") return this.close();
        if (e.keystroke === "alt-a") this.toggle(cx);
        else if (e.keystroke === "down" && rows.length) this.at = (this.at + 1) % rows.length;
        else if (e.keystroke === "up" && rows.length) this.at = (this.at + rows.length - 1) % rows.length;
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
        .child(svg(`${ICONS}/search.svg`).size(15).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)))
      .when(!empty, (el) => el.child(div().id("s-list").relative().h(height).flex_none().overflow_hidden()
        .on_scroll_wheel((e, cx) => {
          this.scroll = Math.max(0, Math.min(this.scroll - e.delta.y, maxScroll));
          // The selection follows the wheel, so the next frame doesn't scroll back to it.
          this.at = Math.max(Math.ceil(this.scroll / ROW_H), Math.min(this.at, Math.floor((this.scroll + height) / ROW_H) - 1));
          cx.notify();
        })
        .children(shown.map((r, i) => this.row(t, r, first + i === this.at).absolute().left(0).right(0).top((first + i) * ROW_H - this.scroll)))))
      .when(empty, (el) => el.child(v_flex().py(18).gap(12).items_center()
        .child(div().text_size(12.5).text_color(t.muted).child(q ? "No matches" : "No open agents"))
        .when(Boolean(prominent), (el) => el.child(h_flex().id("s-archived-big").h(32).px(14).rounded(7).items_center().cursor_pointer()
          .bg(t.accent).text_color(t.solid_foreground ?? "#ffffff").font_semibold()
          .on_click((_e, cx) => this.toggle(cx))
          .child("Include archived")))))
      .when(!prominent, (el) => el.child(h_flex().flex_none().gap(8).items_center()
        .child(h_flex().id("s-archived").gap(6).items_center().cursor_pointer().text_size(11.5).text_color(this.archived ? t.muted : t.dim)
          .on_click((_e, cx) => this.toggle(cx))
          .child(svg(`${ICONS}/${this.archived ? "square-check" : "square"}.svg`).size(12).text_color(this.archived ? t.muted : t.dim))
          .child("Include archived"))
        .child(div().text_size(11).text_color(t.dim).child("⌥A"))));
  }
}

// Switches to a space before acting in it (a task's or PR's).
function toSpace(s) {
  if (s && !s.active) run("space.select", { id: s.id });
}

// The board's rule when no board has loaded this run: an unsettled agent in the space naming the task.
function agentsByTaskId(key, space) {
  const settled = new Set(space.tabs.filter((tab) => tab.settled).map((tab) => tab.id));
  return agents().filter((a) => a.space === space.id && !settled.has(a.tab)
    && [a.pane_name, a.tab_name, a.title, space.branch, a.space_name].some((s) => TASK_ID.exec(s ?? "")?.[1].toUpperCase() === key.toUpperCase()));
}
