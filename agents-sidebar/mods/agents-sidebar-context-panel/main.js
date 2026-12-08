// agents-sidebar-context-panel: a right-hand panel beside an agent, as a mod pane in the agent's own tab, so each agent
// has its own. Tabs across the top (a dropdown when the pane is too narrow for them); Summary shows the agent's
// folder (with an Open In button) and its git branch with the changes from the base branch, then lines other
// mods add. Other tabs come from mods too (tabs.js), chosen and ordered in the settings dialog (settings.js).
// Copies: the pane (props.tab, the tab it was opened in), the title bar button (props.variant "toggle"), and the
// settings dialog (no props: the palette's mod.open).
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, h_resizable, resizable_panel, Popover, ScrollHandle } from "gpui-base";
import { checking, exec, focused, home, nextCommand, openOverlay, panes, props, run, settings, setShared, shared, spaces, terminals, theme } from "herdr";
import { HERDR_TABS, MOD, config, enabledMods, herdrView, loadTabMods, registry, scanTabMods } from "./tabs.js";
import { initSettings, settingsView } from "./settings.js";

const WIDTH = 340; // the pane's width when it first opens for an agent
// Each agent's panel UI, kept through a close and a restart: agent terminal -> { width, list, active, open,
// mods: { [mod]: prefs } } (prefs: what a tab mod keeps in ctx.prefs). Entries for agents that are gone stay (a
// few bytes each). A new agent's starts as a copy of its space's last active agent's (LAST: space -> terminal).
const UI = "agents-sidebar.context-panel-ui";
const OLD_SIZES = "agents-sidebar.context-panel-sizes"; // before UI: terminal -> { width, list }
const LAST = "agents-sidebar.context-panel-last-agent";
// The agent pane's width before the split, learned when a panel opens: lets the toggle resize the new pane in the
// panel's init, before it first paints, so it doesn't paint at half the tab first. Stale after a window resize; sized() fixes the rest.
const HOST = "agents-sidebar.context-panel-host";
const uiAll = () => shared(UI) ?? shared(OLD_SIZES) ?? {};
const spaceOf = (tab) => spaces().find((s) => s.tabs.some((x) => x.id === tab))?.id;
// The tab mods' prefs last changed in any agent: mod -> { key: value }. A new agent takes these over its copy, so
// a choice like Auto fix carries to new agents whichever agent was focused last.
const DEFAULTS = "agents-sidebar.context-panel-defaults";
// An agent's UI: its own, else a copy of the last active agent's in its space with DEFAULTS over its mods' prefs.
const uiOf = (term, tab) => {
  const all = uiAll();
  if (term && all[term]) return JSON.parse(JSON.stringify(all[term]));
  const ui = JSON.parse(JSON.stringify(all[(shared(LAST) ?? {})[spaceOf(tab)]] || {}));
  for (const [mod, prefs] of Object.entries(shared(DEFAULTS) ?? {})) ui.mods = { ...ui.mods, [mod]: { ...ui.mods?.[mod], ...prefs } };
  return ui;
};
function saveUi(term, ui) {
  if (!term) return;
  const all = uiAll();
  const next = { ...all[term], ...ui };
  if (JSON.stringify(next) === JSON.stringify(all[term])) return;
  // Prefs changed in an agent already saved (not its first save, a copy) become the defaults.
  if (all[term] && ui.mods) {
    const defs = shared(DEFAULTS) ?? {};
    let changed = false;
    for (const [mod, prefs] of Object.entries(ui.mods)) for (const [k, v] of Object.entries(prefs ?? {})) {
      if (JSON.stringify(v) === JSON.stringify(all[term].mods?.[mod]?.[k]) || JSON.stringify(v) === JSON.stringify(defs[mod]?.[k])) continue;
      defs[mod] = { ...defs[mod], [k]: v }; changed = true;
    }
    if (changed) setShared(DEFAULTS, { ...defs });
  }
  setShared(UI, { ...uiAll(), [term]: next });
}
// The focused agent becomes its space's last active one. One seen for the first time takes that agent's UI,
// including its panel being open. Every copy calls this as it renders (the title bar toggle re-renders on focus).
function track(cx) {
  const f = focused(), agent = f?.tab && agentIn(f.tab);
  if (!agent || !f.space) return;
  const term = agent.terminal, open = Boolean(panelIn(f.tab));
  if (!uiAll()[term]) {
    const ui = uiOf(term, f.tab);
    saveUi(term, { ...ui, open });
    if (ui.open && !open) cx.timer.after(0, () => { if (focused()?.tab === f.tab && !panelIn(f.tab)) togglePanel(); });
  } else saveUi(term, { open });
  const last = shared(LAST) ?? {};
  if (last[f.space] !== term) setShared(LAST, { ...last, [f.space]: term });
}
const POLL = 5000;
const SPLIT = 560; // from this pane width, a tab whose mod offers details is a list beside a detail column
const LIST_W = 290; // the list column's starting width when split (draggable; the window keeps where it's left)
const MIN_COL = 200; // neither column drags narrower than this

// The enabled tabs in the person's order: Summary (always), Herdr's Files and Changes, and mods that have registered.
const tabs = () => {
  const reg = registry();
  return config().filter((c) => c.id === "summary" || (c.on && (HERDR_TABS.has(c.id) || reg[c.id]?.render)))
    .map((c) => ({ id: c.id, title: c.title, render: reg[c.id]?.render }));
};

// The panel pane in a tab, and the agent pane beside it (the tab's first terminal).
const panelIn = (tab) => panes().find((p) => p.tab === tab && p.mod === MOD);
// A sub-agent's tab (a fork opened as a tab) has only its chat, the host paneless: the agent is the terminal the chat
// names in shared "chat.subs" (pane -> terminal), its folder the terminal's, its branch read by refresh() (subBranch).
const subBranch = new Map(); // cwd -> branch
function subIn(tab) {
  const subs = shared("chat.subs") ?? {};
  const chat = panes().find((p) => p.tab === tab && subs[p.pane]);
  const term = chat && terminals().find((t) => t.address === subs[chat.pane]);
  if (!term) return null;
  const cwd = term.cwd ?? shared("chat.dirs")?.[chat.pane] ?? null; // the chat's own folder when the terminal has none
  return { ...chat, terminal: term.address, cwd, branch: subBranch.get(cwd) ?? null, sub: true };
}
const agentIn = (tab) => panes().find((p) => p.tab === tab && p.terminal) ?? subIn(tab);

export function togglePanel() {
  const tab = focused()?.tab;
  if (!tab) return;
  const open = panelIn(tab);
  if (open) return run("pane.close", { pane: open.pane });
  const agent = agentIn(tab);
  const host = agent && shared(HOST);
  // How far to move the new border right: half the agent pane down to the saved width.
  const pre = host ? Math.round(host / 2 - (uiOf(agent.terminal, tab).width ?? WIDTH)) : 0;
  // The panel's init runs the resize (the split hasn't happened yet here); `at` keeps a restored pane from redoing it.
  run("pane.split", { direction: "right", ...(agent ? { pane: agent.pane } : {}), mod: MOD, props: { tab, pre, at: Date.now() } });
}

// Other mods open the panel (when it's shut) in the focused tab: shepherdr-chat's comment chips, jumping into Changes.
globalThis.contextPanelShow = (tab) => { if (tab && tab === focused()?.tab && !panelIn(tab)) togglePanel(); };

// The base branch (origin's default, else main or master), then the change from where HEAD left it,
// working tree included: "<added> <removed>". Untracked files aren't counted.
const GIT_STAT = `
base=$(git symbolic-ref -q --short refs/remotes/origin/HEAD) || base=
for b in main master; do [ -n "$base" ] && break; git rev-parse -q --verify "$b" >/dev/null && base=$b; done
[ -n "$base" ] || exit 1
mb=$(git merge-base HEAD "$base") || exit 1
git diff --shortstat "$mb" | awk '{a=0;d=0;for(i=1;i<=NF;i++){if($(i+1)~/^insertion/)a=$i;if($(i+1)~/^deletion/)d=$i}} END{print a+0, d+0}'
`;

// shepherdr-chat's per-tab hook (its SESSION_TOUCHED).
const touched = (tab, cx) => globalThis[Symbol.for("shepherdr.sessionTouched")]?.get(tab)?.(cx);
const stop = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation());

export default class Panel extends View {
  init(_props, cx) {
    this.variant = props()?.variant ?? (props()?.tab ? "panel" : "settings");
    if (this.variant === "settings") return checking() || initSettings(cx);
    if (this.variant !== "panel") return;
    // What the panel was showing for this agent, kept through a close (in memory, until the app quits): the
    // selected detail per tab, and the tab mods' state. The rest (shown tab, sizes, mods' prefs) is this.ui.
    const kept = ((globalThis.contextPanelKept ??= {})[this.agent()?.terminal ?? props().tab] ??= { sel: {}, modState: {} });
    this.ui = uiOf(this.agent()?.terminal, props().tab);
    this.active = this.ui.active ?? "summary";
    this.width = 0;
    this.stat = null; // { cwd, add, del }
    this.scroll = ScrollHandle.new(); // the tab body's, so a mod can scroll it to the end (ctx.scrollToEnd)
    this.detailScroll = ScrollHandle.new(); // the detail column's, when split
    this.pressed = null; // the column last pressed in: { scroll, y } (its top, window px), for ctx.reveal
    this.mark = null; // ctx.reveal's area in that column's content: { scroll, top, h }
    this.sel = kept.sel; // panel tab -> the selected detail's key, when split
    this.modState = kept.modState;
    this.keys = {}; // panel tab -> the detail keys its last render offered
    this.views = {}; // Herdr's panels, nested (cx.new) the first time their tab is shown: id -> Entity | { error }
    if (checking()) return;
    const { pre = 0, at = 0 } = props();
    const me = panelIn(props().tab);
    if (me && Math.abs(pre) > 4 && Date.now() - at < 2000) run("pane.resize", { pane: me.pane, direction: pre > 0 ? "right" : "left", px: Math.abs(pre) });
    else this.pre = 0;
    cx.spawn(async (cx) => { await scanTabMods(); await loadTabMods(cx, enabledMods()); });
    this.refresh(cx);
    cx.timer.every(POLL, (cx) => this.refresh(cx));
    cx.spawn(async (cx) => { for (;;) this.command(await nextCommand(), cx); });
  }

  // A key command for the panel (keys.json: "agents-sidebar-context-panel.<name>"): offered to each tab mod's
  // command(name, ctx) in tab order; the first to take it (returns true) becomes the shown tab. Only the panel in
  // the focused tab answers.
  command(name, cx) {
    if (focused()?.tab !== props()?.tab) return;
    for (const x of tabs()) {
      const fn = registry()[x.id]?.command;
      try {
        if (typeof fn === "function" && fn(name, this.ctx(theme(), x.id, cx))) { this.active = x.id; break; }
      } catch {}
    }
    cx.notify();
  }

  agent() {
    return agentIn(props()?.tab);
  }

  refresh(cx) {
    loadTabMods(cx, enabledMods()); // picks up a tab mod that was edited since
    const agent = this.agent(), cwd = agent?.cwd;
    if (!cwd || this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        if (agent.sub) {
          const b = await exec("git", ["branch", "--show-current"], { cwd });
          subBranch.set(cwd, b.code === 0 ? b.stdout.trim() || null : null);
        }
        const r = await exec("sh", ["-c", GIT_STAT], { cwd });
        const [add, del] = r.code === 0 ? r.stdout.trim().split(" ").map(Number) : [];
        this.stat = r.code === 0 ? { cwd, add, del } : null;
      } catch {
        this.stat = null;
      }
      this.busy = false;
      cx.notify();
    });
  }

  // A new split is half the agent pane, less the toggle's resize (props.pre) once that lands: learn the agent
  // pane's width (HOST), then correct what's left to the saved width (else WIDTH) once. After that, a width that
  // holds still for a moment is saved for the agent.
  sized(size, cx) {
    if (size.width !== this.width) {
      // Mid-drag the flex layout follows by itself: render now only when the width crosses the split or the
      // tab picker's threshold, else once it holds still (one render, not one per frame).
      const key = (w) => `${w >= SPLIT}|${Boolean(this.tabsW) && w < this.tabsW + 17}`;
      const jump = !this.width || key(size.width) !== key(this.width);
      this.width = size.width;
      if (jump) cx.notify();
      const at = (this.widthAt = Date.now());
      cx.timer.after(150, (cx) => { if (this.widthAt === at) cx.notify(); });
    }
    const term = this.agent()?.terminal;
    if (this.placed) {
      const at = (this.resizedAt = Date.now());
      cx.timer.after(600, () => { if (this.resizedAt === at) { this.ui.width = Math.round(this.width); saveUi(term, this.ui); } });
      return;
    }
    const want = this.ui.width ?? WIDTH;
    const pre = this.pre ?? props()?.pre ?? 0;
    // The toggle's resize hasn't landed yet: it will.
    if (Math.abs(pre) > 4 && Math.abs(size.width - (want + pre)) <= 4) return;
    this.placed = true;
    const host = Math.round(2 * (size.width + (Math.abs(pre) > 4 ? pre : 0)));
    if (host !== shared(HOST)) setShared(HOST, host);
    const delta = Math.round(size.width - want);
    const me = panelIn(props()?.tab);
    if (me && Math.abs(delta) > 4) run("pane.resize", { pane: me.pane, direction: delta > 0 ? "right" : "left", px: Math.abs(delta) });
  }

  render(cx) {
    const t = theme();
    if (this.variant === "toggle") return this.toggle(t, cx);
    if (this.variant === "settings") return settingsView(this, t);
    // Another mod asked this agent's panel to show a tab (changes-shepherdr's jump from a PR comment), lately.
    const go = shared("agents-sidebar.changes-goto");
    if (go && go.at !== this.goneAt && go.agent === this.agent()?.terminal && Date.now() - go.at < 5000) { this.goneAt = go.at; this.active = go.tab; }
    this.active = this.ui.active = this.shown();
    track(cx);
    // The sidebar's look: its chrome background, and a 1px border line on the edge facing the agent.
    const el = h_flex().id("panel").size_full().bg(t.chrome).text_size(13).text_color(t.foreground)
      .on_size_change((size, cx) => this.sized(size, cx))
      // Using the panel is using the agent's session: its chat marks a finished turn seen (clicks it sees itself).
      .on_key_down((_e, cx) => touched(props()?.tab, cx))
      .on_scroll_wheel((_e, cx) => touched(props()?.tab, cx))
      .child(div().w(1).h_full().flex_none().bg(t.border))
      // A new pane paints at half the tab before its resize lands: blank until it's at its width, so the
      // content doesn't draw twice.
      .when(Boolean(this.placed), (el) => el.child(v_flex().flex_1().min_w(0).h_full()
      .child(this.tabs(t, cx))
      .child(HERDR_TABS.has(this.active)
        ? v_flex().id("panel-body").flex_1().min_h(0).p(4).child(this.herdrTab(t, this.active, cx))
        : this.body(t, cx))));
    // After the tabs drew, so prefs a mod changed (in a click, or as it rendered) are kept.
    saveUi(this.agent()?.terminal, { ...this.ui, open: true });
    return el;
  }

  // A mod's tab, or Summary. Wide, rows that offer a detail (ctx.detail) make it a list beside the selected row's
  // detail, split by a border from the tab bar to the bottom; with none offered, the detail column is blank.
  body(t, cx) {
    const tab = this.active;
    this.split = this.width >= SPLIT;
    this.offers = [];
    this.chosen = null;
    if (registry()[tab]?.fill) return v_flex().id("panel-body").flex_1().min_h(0).child(this.content(t, cx));
    const content = this.content(t, cx);
    this.keys[tab] = new Set(this.offers.map(([k]) => k));
    // The selected row went away: show the first; its row is marked from the next render.
    if (!this.chosen) this.chosen = this.offers[0];
    const column = (id, child, scroll) => v_flex().id(id).h_full().min_h(0).pt(10).px(14).gap(2).overflow_y_scrollbar()
      .track_scroll(scroll)
      // Seen after the pressed row's own handler (bubbling), so its click knows the column for ctx.reveal.
      // The next press drops a reveal's area, so it can't hold the column open past its content.
      .on_mouse_down("left", (e) => { this.mark = null; if (e.bounds) this.pressed = { scroll, y: e.bounds.y }; })
      // The empty last child is what scrollToEnd reveals; it's the bottom padding, so the very bottom is reached.
      .child(child).child(div().h(8).flex_none())
      // ctx.reveal's area, as an invisible third child, which scroll_to_item can bring into view.
      .when(this.mark?.scroll === scroll, (el) => el.child(div().absolute().left(0).w(1).top(this.mark.top).h(this.mark.h)));
    // Wide, the detail column is always there, blank until a row offers one.
    if (!this.split) return column("panel-body", content, this.scroll).flex_1();
    const [key, render, opts] = this.chosen ?? ["none", () => div()];
    // Per agent: the window keeps a group's sizes by its id, and the saved width covers a restart.
    const term = this.agent()?.terminal;
    // fill: the detail lays itself out in the whole column, unpadded and unscrolled (an embedded chat).
    const detail = opts?.fill ? v_flex().id("panel-detail").size_full().min_h(0).child(this.guard(key, render))
      : column("panel-detail", this.guard(key, render), this.detailScroll).size_full();
    return h_resizable(`panel-split-${term}`).flex_1().min_h(0)
      .on_resize((sizes) => { this.ui.list = Math.round(sizes[0]); saveUi(term, this.ui); })
      .child(resizable_panel().size(this.ui.list ?? LIST_W).size_range(MIN_COL, Math.max(MIN_COL, this.width - MIN_COL))
        .child(column("panel-list", content, this.scroll).size_full()))
      .child(resizable_panel().child(detail));
  }

  // ctx.detail: offers a row's detail; true when it's the one shown (the selected one if the last render
  // offered it, else the first offered). opts: { fill } (see body).
  offer(key, render, opts) {
    if (!this.split) return false;
    this.offers.push([key, render]);
    const sel = this.sel[this.active];
    if (!this.chosen && (!this.keys[this.active]?.has(sel) || key === sel)) this.chosen = [key, render, opts];
    return this.chosen?.[0] === key;
  }

  // The active tab, or Summary once it's been turned off or its mod is gone.
  shown() {
    return tabs().some((x) => x.id === this.active) ? this.active : "summary";
  }

  // Herdr's own Files or Changes panel, the same view its layouts show (it follows the focused pane's folder).
  herdrTab(t, id, cx) {
    const v = this.views[id];
    if (!v && !checking()) {
      this.views[id] = { loading: true };
      cx.spawn(async (cx) => {
        try {
          this.views[id] = cx.new(await herdrView(id), { tab: props()?.tab });
        } catch (e) {
          this.views[id] = { error: String(e?.message ?? e) };
        }
        cx.notify();
      });
    }
    if (v?.error) return div().p(14).text_size(12).text_color(t.blocked).child(v.error);
    return v && !v.loading ? v : div();
  }

  content(t, cx) {
    if (this.active === "summary") return this.summary(t, cx);
    const tab = tabs().find((x) => x.id === this.active);
    return tab ? this.guard(tab.id, () => tab.render(this.ctx(t, tab.id, cx))) : this.summary(t, cx);
  }

  // A registered mod's failure shows in its own place, not as the whole panel failing.
  guard(id, fn) {
    try {
      return fn() ?? div();
    } catch (e) {
      return div().px(4).py(6).text_size(12).text_color(theme().blocked).child(`${id}: ${e?.message ?? e}`);
    }
  }

  // go: a tab id to show on click (the row highlights on hover).
  line(t, id, icon, text, right, go) {
    return h_flex().id(id).h(30).px(4).gap(8).items_center().flex_none()
      .when(Boolean(go), (el) => el.rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.active = go; cx.notify(); }))
      .child(svg(icon).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(text))
      .when(Boolean(right), (el) => el.child(right));
  }

  // What a registered mod's render/summary/header gets. tab is the panel's tab, state this panel's own object
  // for that mod (kept while the panel lives), prefs its UI choices for this agent (plain JSON: kept through a
  // restart, and a new agent starts with a copy of the last active one's), width the pane's, show(id) switches the panel to a tab (call
  // cx.notify after), scrollToEnd() scrolls the tab to its end after the next layout, reveal(y, h) scrolls the
  // least that shows h px from window y (from a mouse event's bounds, in a click inside the tab; call cx.notify
  // after). split: the pane is wide
  // enough for a detail column; then detail(key, render) offers a row's detail (true when it's shown) and
  // select(key) picks it (call cx.notify after).
  ctx(t, id, cx) {
    const agent = this.agent();
    this.modState ??= {};
    return { t, cx, agent, tab: props()?.tab, cwd: agent?.cwd ?? null, branch: agent?.branch ?? null, width: this.width,
      state: (this.modState[id] ??= {}), panel: this, prefs: ((this.ui.mods ??= {})[id] ??= {}), show: (tab) => { this.active = tab; },
      // Split with a detail shown, the detail column's end (where a mod's last controls are).
      scrollToEnd: () => (this.split && this.chosen ? this.detailScroll : this.scroll)?.scroll_to_item(1),
      scrollToTop: () => this.scroll?.scroll_to_item(0),
      reveal: (y, h) => {
        const p = this.pressed;
        if (!p) return;
        const top = (y - p.y) / (Number(settings().zoom) || 1) + p.scroll.offset().y;
        this.mark = { scroll: p.scroll, top, h };
        p.scroll.scroll_to_item(2);
      },
      // reveal's, with no click: h px from `top` in the tab's column content (the detail column's when split and one is
      // shown), as a mod measured it. Call cx.notify after.
      revealAt: (top, h) => {
        const scroll = this.split && this.chosen ? this.detailScroll : this.scroll;
        if (!scroll) return;
        this.mark = { scroll, top, h };
        scroll.scroll_to_item(2);
      },
      line: (lid, icon, text, right) => this.line(t, lid, icon, text, right),
      split: this.width >= SPLIT,
      // The column a tab's list is drawn in: the left one when split (clamped as the drag is), else the pane.
      listWidth: this.width >= SPLIT ? Math.min(Math.max(this.ui.list ?? LIST_W, MIN_COL), Math.max(MIN_COL, this.width - MIN_COL)) : this.width,
      detail: (key, render, opts) => this.offer(`${id}:${key}`, render, opts),
      select: (key) => { this.sel[this.active] = `${id}:${key}`; } };
  }

  tabs(t, cx) {
    // A registered mod can name its tab for this agent: title(ctx) (a PR count, say); else its mod.json title.
    // badge(ctx) (a count, say) is drawn as a pill after the title; null for none.
    const call = (x, name) => {
      const fn = registry()[x.id]?.[name];
      try { return typeof fn === "function" ? fn(this.ctx(t, x.id, cx)) : null; } catch { return null; }
    };
    const TABS = tabs().map((x) => ({ ...x, title: call(x, "title") || x.title, badge: call(x, "badge") }));
    // The foreground at low opacity: lighter than the tab under it in a dark theme (darker in a light one).
    const pillBg = /^#[0-9a-f]{6}$/i.test(t.foreground) ? `${t.foreground}2e` : t.hover;
    const label = (x) => h_flex().gap(6).items_center().child(x.title)
      .when(x.badge != null && x.badge !== "", (el) => el.child(div().px(6).h(17).flex().items_center().rounded_full()
        .bg(pillBg).text_size(11).text_color(t.foreground).child(String(x.badge))));
    const current = TABS.find((x) => x.id === this.active) ?? TABS[0];
    const select = (id) => (_e, cx) => { this.active = id; this.menuOpen = false; cx.notify(); };
    const bar = h_flex().h(36).px(8).gap(2).flex_none().items_center().border_b_1().border_color(t.border);
    // The strip's own width is measured while it's shown (it's shown until then); narrower than that, a dropdown.
    if (this.width && this.tabsW && this.width < this.tabsW + 17) {
      const item = (x) => h_flex().id(`pick-${x.id}`).h(28).px(8).rounded(6).items_center().cursor_pointer()
        .when(x.id === this.active, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click(select(x.id)).child(label(x));
      return bar.child(Popover.new("panel-tab-picker").anchor("top_left").open(Boolean(this.menuOpen))
        .on_open_change((open, cx) => { this.menuOpen = open; cx.notify(); })
        .trigger(h_flex().id("panel-tab-trigger").h(26).px(8).gap(6).rounded(6).items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .child(label(current)).child(svg("mods/workspace-chrome/chevron-down.svg").size(12).text_color(t.muted)))
        .content(v_flex().w(160).p(4).gap(2).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_lg()
          .children(TABS.map(item))));
    }
    return bar.child(h_flex().flex_none().gap(2)
      .on_size_change((size, cx) => { if (size.width !== this.tabsW) { this.tabsW = size.width; cx.notify(); } })
      .children(TABS.map((x) => h_flex().id(`tab-${x.id}`).h(26).px(10).rounded(6).items_center().cursor_pointer()
      .text_color(x.id === this.active ? t.foreground : t.muted)
      .when(x.id === this.active, (el) => el.bg(t.selected))
      .when(x.id !== this.active, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click(select(x.id)).child(label(x)))));
  }

  summary(t, cx) {
    const agent = this.agent();
    const cwd = agent?.cwd;
    const stat = this.stat?.cwd === cwd ? this.stat : null;
    const line = (id, icon, text, right, go) => this.line(t, id, `mods/workspace-chrome/${icon}.svg`, text, right, go);
    // The first enabled of these, for the folder and branch rows to open.
    const open = (...ids) => ids.find((id) => tabs().some((x) => x.id === id));
    const extra = enabledMods().map((id) => [id, registry()[id]]).filter(([, r]) => r?.summary);
    const forkOf = agent?.terminal && terminals().find((x) => x.address === agent.terminal)?.labels?.["shepherdr.forked-from"];
    return v_flex()
      .child(line("summary-folder", "folder", cwd ? cwd.replace(home(), "~") : "No folder", cwd ? this.openIn(t, cwd) : null, cwd && open("shepherdr-files", "files")))
      .child(line("summary-branch", "git-branch", agent?.branch ?? "Not a git repository",
        stat ? h_flex().gap(6).flex_none().text_size(12)
          .child(div().text_color(stat.add ? t.ansi2 : t.dim).child(`+${stat.add}`))
          .child(div().text_color(stat.del ? t.ansi1 : t.dim).child(`-${stat.del}`)) : null, agent?.branch && open("changes-shepherdr", "changes")))
      .when(Boolean(forkOf), (el) => el.child(this.forkLine(t, forkOf)))
      .children(extra.map(([id, r]) => this.guard(id, () => {
        const ctx = this.ctx(t, id, cx);
        const lines = r.summary(ctx);
        const header = typeof r.header === "function" ? r.header(ctx) : r.header;
        return lines && header ? v_flex().child(this.header(t, id, header)).child(lines) : lines;
      })));
  }

  // A /fork's agent (shepherdr-chat labels its host): the agent it came from, a link to it (its chat, if it has one,
  // as the agents list opens it). Gone (archived, ended): just its address.
  forkLine(t, addr) {
    const host = panes().find((p) => p.terminal === addr);
    const target = host && (panes().find((p) => p.tab === host.tab && p.mod === "shepherdr-chat") ?? host);
    const name = host ? spaces().flatMap((s) => s.tabs).find((x) => x.id === host.tab)?.name ?? addr : addr;
    return h_flex().id("summary-forked").h(30).px(4).gap(8).items_center().flex_none()
      .when(Boolean(target), (el) => el.rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => {
        run("pane.focus", { pane: target.pane });
        if (target.mod) run("shepherdr-chat.focus");
      }))
      .child(svg("mods/agents-sidebar-agents/git-fork.svg").size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(`Forked from ${name}`));
  }

  // A registered mod's optional label over its Summary lines.
  header(t, id, text) {
    return div().id(`summary-header-${id}`).px(4).pt(14).pb(4).text_size(13).font_semibold().text_color(t.dim).child(text);
  }

  // opens-in's button-icon: its own dropdown ("menu" variant) for this folder.
  openIn(t, path) {
    const n = Math.max(1, ((shared("opens-in.apps") ?? []).filter((a) => a.on)).length);
    return div().id("summary-open-in").size(24).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open In")
      .on_mouse_down("left", (e) => { if (e.bounds) this.bounds = e.bounds; })
      .on_click((_e, cx) => {
        cx.stop_propagation(); // not the folder row's click too
        const b = this.bounds;
        openOverlay({ mod: "opens-in", kind: "popup", props: { variant: "menu", path },
          ...(b ? { at: { x: b.x + b.width - 220, y: b.y + b.height + 4 } } : { at: "pointer" }),
          width: 220, height: Math.min(400, 12 + n * 32) });
      })
      .child(svg("mods/opens-in/external-link.svg").size(14));
  }

  toggle(t, cx) {
    track(cx);
    const tab = focused()?.tab;
    const open = Boolean(tab && panelIn(tab));
    return h_flex().size_full().pr(10).items_center().justify_end()
      .child(stop(div().id("panel-toggle").size(26).flex_none().flex().items_center().justify_center().rounded(6)
        .text_color(open ? t.foreground : t.muted).when(open, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(open ? "Hide panel" : "Show panel")
        .on_click(togglePanel)
        .child(svg("mods/workspace-chrome/panel-right.svg").size(15))));
  }
}
