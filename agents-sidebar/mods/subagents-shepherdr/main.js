// subagents-shepherdr: the agent's sub-agents in the context panel (agents-sidebar-context-panel), live and past. A
// Summary section and a Sub-agents tab list them: live ones first (from terminals(): the agent's children that are
// agents or chat hosts), then ended ones, newest first. Ended ones are the chat records (data/herdr-chat/chats) whose
// host.patch fields name this agent as the parent (its terminal, or its chat id, which outlives a restarted host).
// Selecting a chat sub-agent opens its shepherdr-chat: embedded in the detail column when the panel is wide (its
// view nested here, see embed()), else in a dialog as the agents list's peek does. An ended one is started again
// first, as a sub-agent of this agent with its old chat id, so the host resumes its session and the person can carry
// on with it. A sub-agent that isn't a chat (a TUI started with `hc run -- claude`) opens in Herdr's peek.
// Copies: only the panel's 1px loader window (props["context-panel"]).
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { agents, appHome, exec, hc, notify, openOverlay, readTextFile, run, terminals } from "herdr";
import { sideEntries, sideTemplates, startSide } from "./side.js";

const MOD = "subagents-shepherdr";
const POLL = 4000; // how often an agent's ended sub-agents are read again
const SUMMARY_ROWS = 5;
const chatsDir = () => `${appHome()}/data/herdr-chat/chats`;

// ---- The list ----

// Ended sub-agents per parent: parent terminal -> { at, busy, recs: [chat record] }.
const past = new Map();
async function readPast(term, parentChat) {
  const pats = [`"parent": "${term}"`, ...(parentChat ? [`"parentChat": "${parentChat}"`] : [])];
  const r = await exec("grep", ["-rlF", ...pats.flatMap((p) => ["-e", p]), "--include=*.json", chatsDir()]);
  const recs = [];
  for (const f of r.stdout.split("\n").filter(Boolean)) {
    try { recs.push(JSON.parse(await readTextFile(f))); } catch {}
  }
  return recs;
}

const age = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};

// [{ key, title, agent (its .claude/agents type), status (an agent status, "ended" or null), addr (live terminal),
// chat, provider, cwd, rec, ago }]: live first, then ended, each newest first.
function load(ctx) {
  const term = ctx.agent?.terminal;
  if (!term) return [];
  const all = terminals();
  const me = all.find((t) => t.address === term);
  const parentChat = me?.labels?.["herdr-chat.chat"] ?? null;
  const st = past.get(term) ?? past.set(term, { at: 0, busy: false, recs: [] }).get(term);
  if (!st.busy && Date.now() - st.at > POLL) {
    st.busy = true;
    ctx.cx.spawn(async (cx) => {
      try { st.recs = await readPast(term, parentChat); } catch {}
      st.at = Date.now();
      st.busy = false;
      cx.notify();
    });
  }
  const live = all.filter((t) => t.parent === term && t.state === "live")
    .map((t) => ({ t, a: agents().find((a) => (a.address ?? a.terminal) === t.address), chat: t.labels?.["herdr-chat.chat"] ?? null }))
    .filter((x) => x.a || x.chat)
    .map(({ t, a, chat }) => {
      const rec = chat && st.recs.find((r) => r.chat === chat);
      return { key: chat ?? t.address, title: t.name ?? rec?.name ?? chat ?? t.address, agent: t.labels?.agent ?? rec?.agent ?? null,
        status: a?.status ?? t.status ?? "idle", addr: t.address, chat, provider: t.labels?.["herdr-chat.provider"] ?? rec?.provider ?? null,
        cwd: t.cwd ?? rec?.cwd ?? null, rec, since: rec?.startedAt ?? 0 };
    })
    .sort((a, b) => b.since - a.since);
  const ended = st.recs.filter((r) => !live.some((l) => l.chat === r.chat))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .map((r) => ({ key: r.chat, title: r.name ?? r.chat, agent: r.agent ?? null, status: "ended", addr: null, chat: r.chat,
      provider: r.provider, cwd: r.cwd, rec: r, since: r.startedAt ?? 0 }));
  return [...sideEntries(term), ...live, ...ended]; // the person's side chats (side.js) first
}

// ---- Opening one ----

// Starts an ended sub-agent's host again under `parent`, with its chat id (the host resumes the record's session).
// Its terminal's address, or null.
const starting = new Map(); // chat -> Promise<address | null>
function revive(s, parent) {
  if (!starting.has(s.chat)) {
    const p = (async () => {
      const cfg = JSON.parse((await readTextFile(`${appHome()}/mods/shepherdr-chat/config.json`)) ?? "{}");
      if (!cfg.host) throw new Error("shepherdr-chat's config.json names no host");
      const labels = [`herdr-chat.chat=${s.chat}`, "herdr-chat.role=subagent", `herdr-chat.provider=${s.provider}`, ...(s.agent ? [`agent=${s.agent}`] : [])];
      const cmd = ["env", ...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), ...(cfg.hc ? [`HERDR_CHAT_HC=${cfg.hc}`] : []), cfg.host,
        "serve", "--chat", s.chat, "--cwd", s.cwd, "--state-dir", `${appHome()}/data/herdr-chat`, "--provider", s.provider,
        "--sub-parent", parent, ...(cfg[s.provider] ? [`--${s.provider}`, cfg[s.provider]] : [])];
      const go = (name) => hc(["run", "--bg", "--json", "--parent", parent, "--cwd", s.cwd, ...(name ? ["--name", name] : []),
        ...labels.flatMap((l) => ["--label", l]), "--", ...cmd]);
      let r = await go(s.rec?.name);
      if (r.code !== 0 && s.rec?.name) r = await go(null); // its name is taken by a live terminal
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      return JSON.parse(r.stdout).address ?? null;
    })();
    p.catch((e) => notify({ title: `Couldn't start ${s.title} again`, body: String(e?.message ?? e), level: "error" }))
      .finally(() => starting.delete(s.chat));
    starting.set(s.chat, p);
  }
  return starting.get(s.chat);
}

const chatProps = (s, addr, key) => ({ chat: s.chat, [key]: addr, ...(s.side ? { side: true } : {}), ...(s.provider ? { provider: s.provider } : {}), ...(s.cwd ? { cwd: s.cwd } : {}) });
// Narrow: the chat in a dialog (shepherdr-chat-agents' peek); a TUI sub-agent in Herdr's peek.
async function openDialog(s, ctx) {
  const addr = s.addr ?? (s.chat ? await revive(s, ctx.agent.terminal).catch(() => null) : null);
  if (!addr) return;
  if (!s.chat) return run("terminal.peek", { terminal: addr });
  openOverlay({ mod: "shepherdr-chat", kind: "dialog", width: 0.8, height: 0.8, props: chatProps(s, addr, "peek") });
}

// A row's click: select it (wide, its chat shows in the detail column); narrow, open it in a dialog.
function pick(s, ctx, cx) {
  ctx.state.sel = s.key;
  if (ctx.split && s.chat) {
    ctx.select(s.key);
    if (!s.addr) revive(s, ctx.agent.terminal).then(() => cx.notify(), () => {});
  } else openDialog(s, ctx);
  cx.notify();
}

// ---- Start side chat (side.js) ----

// Starts one (`agent`: a .claude/agents name, or null for a blank one) and shows it: selected (its pane) when the
// panel is wide, else in a dialog.
function startPicked(ctx, agent, cx) {
  const st = ctx.state;
  st.sideMenu = null;
  st.sideStarting = (st.sideStarting ?? 0) + 1;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const { address, chat } = await startSide(ctx.agent.terminal, ctx.cwd, agent);
      st.sel = chat;
      if (ctx.split) ctx.select(chat);
      else if (address) openOverlay({ mod: "shepherdr-chat", kind: "dialog", width: 0.8, height: 0.8,
        props: { chat, peek: address, side: true, provider: "claude", ...(ctx.cwd ? { cwd: ctx.cwd } : {}) } });
    } catch {}
    st.sideStarting--;
    cx.notify();
  });
}

// The button, and its dropdown over the list: Blank side chat, then each .claude/agents template.
function sideMenu(ctx) {
  const { t, state: st } = ctx;
  const setOpen = (open, cx) => {
    st.sideMenu = open ? { templates: null } : null;
    const menu = st.sideMenu;
    if (menu) cx.spawn(async (cx) => { menu.templates = await sideTemplates(ctx.cwd ?? ctx.agent.cwd).catch(() => []); cx.notify(); });
    cx.notify();
  };
  const item = (id, title, desc, agent) => v_flex().id(id).px(8).py(5).rounded(6).cursor_pointer().hover((x) => x.bg(t.hover))
    .on_click((_e, cx) => startPicked(ctx, agent, cx))
    .child(div().truncate().text_color(t.foreground).child(title))
    .when(Boolean(desc), (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(desc)));
  const m = st.sideMenu;
  const trigger = h_flex().id("side-start").h(30).px(8).gap(6).items_center().rounded(6).border_1().border_color(t.border)
    .cursor_pointer().text_size(12.5).text_color(t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground))
    .child(st.sideStarting ? spinner(t.dim) : svg("mods/workspace-chrome/plus.svg").size(13).flex_none())
    .child(div().flex_1().child(st.sideStarting ? "Starting side chat…" : "Start side chat"))
    .child(div().text_color(t.dim).child(m ? "▴" : "▾"));
  // As wide as the button: the list column less its padding.
  const list = v_flex().id("side-menu-list").w((ctx.listWidth ?? ctx.width ?? 340) - 28).max_h(420).overflow_y_scroll().gap(1).p(4).rounded(8)
    .bg(t.surface).border_1().border_color(t.border).shadow_lg()
    .child(item("side-blank", "Blank side chat", "Ask about this agent's work. Read-only, with its conversation so far.", null))
    .child(div().px(8).pt(6).pb(2).text_size(11).text_color(t.dim).child(m?.templates == null ? "Reading .claude/agents…" : m.templates.length ? "From .claude/agents (read-only)" : "No .claude/agents templates"))
    .children((m?.templates ?? []).map((a) => item(`side-t-${a.name}`, a.name, a.description, a.name)));
  return div().flex_none().pb(4).child(Popover.new("side-menu").anchor("top_left").open(Boolean(m))
    .on_open_change((open, cx) => setOpen(open, cx))
    .trigger(trigger)
    .content(div().pt(4).child(list)));
}

// ---- Drawing ----

const ring = (c) => div().size(9).flex_none().mx(2.5).rounded(5).border(1.6).border_color(c);
const dot = (c) => div().size(9).flex_none().mx(2.5).rounded(5).bg(c);
function mark(t, s) {
  if (s.status === "ended") return starting.has(s.chat) ? spinner(t.dim) : ring(t.dim + "99");
  if (s.status === "working") return spinner(t.working);
  if (s.status === "blocked") return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold()
    .text_color(t.blocked).flex().items_center().justify_center().child("!");
  if (s.status === "done") return dot(t.done);
  return ring(t.idle ?? t.dim);
}
// The faint opacity loop keeps the window repainting for a smooth spin (as the agents list's).
const spinner = (c) => svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(c).spin(900)
  .loop("opacity", { from: 0.97, to: 1, period: 1000 });

const sub = (s) => [s.agent, s.status === "ended" ? `ended · ${age(s.since)}` : s.status === "blocked" ? "needs you" : s.status,
  !s.chat && "terminal"].filter(Boolean).join(" · ");

function row(t, s, selected, onClick, id) {
  return h_flex().id(id).h(40).px(6).gap(8).items_center().flex_none().rounded(6).cursor_pointer()
    .when(selected, (el) => el.bg(t.selected)).when(!selected, (el) => el.hover((x) => x.bg(t.hover)))
    .on_click(onClick)
    .child(h_flex().w(16).flex_none().justify_center().child(mark(t, s)))
    .child(v_flex().flex_1().min_w(0)
      .child(div().truncate().text_color(s.status === "ended" ? t.muted : t.foreground).child(s.title))
      .child(div().truncate().text_size(11.5).text_color(t.dim).child(sub(s) || " ")));
}

// The detail column while an ended one starts (its chat shows once its host is up).
const note = (t, text) => div().px(18).py(16).text_size(12).text_color(t.muted).child(text);
const waiting = (t, s) => note(t, starting.has(s.chat) ? `Starting ${s.title} again…` : `${s.title} isn't running`);

// ---- The chat, embedded in the detail column ----

// shepherdr-chat's view, nested here (cx.new) as the panel nests Herdr's Files. A mod may import only files in its
// own folder (a symlink out is refused too), so its .js files are copied into chat/ (git-ignored) as this module
// loads, and imported from there: a change to the chat shows here once this mod reloads.
const chatView = (async () => {
  const r = await exec("rsync", ["-a", "--delete", "--include=*.js", "--exclude=*",
    `${appHome()}/mods/shepherdr-chat/`, `${appHome()}/mods/${MOD}/chat/`]);
  if (r.code !== 0) throw new Error(`copying shepherdr-chat: ${r.stderr.trim()}`);
  return (await import("./chat/main.js")).default;
})();
chatView.catch(() => {});

// Each sub-agent's chat view, made the first time it's shown and kept while its panel lives, so switching between
// sub-agents keeps each one's place (a handful at most). Per panel: an entity belongs to the panel that made it, and
// ctx.state outlives the panel (kept through a close). None is released here: the second chat opened stuck on
// "Opening the chat…" while the first was released in the task that made it. Made in a task: not while the panel renders.
const views = new WeakMap(); // panel -> Map(chat:addr -> { entity, error })
function embed(ctx, s) {
  const id = `${s.chat}:${s.addr}`;
  const mine = views.get(ctx.panel) ?? views.set(ctx.panel, new Map()).get(ctx.panel);
  let v = mine.get(id);
  if (!v) {
    mine.set(id, (v = { entity: null, error: null }));
    ctx.cx.spawn(async (cx) => {
      try {
        const Chat = await chatView;
        v.entity = cx.new(Chat, { embedded: true, ...chatProps(s, s.addr, "subagent") });
      } catch (e) {
        v.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }
  if (!v.entity) return note(ctx.t, v.error ?? "Opening the chat…");
  // A released view can't be mounted (this throws as the child is added): drop it and make it again. The panel
  // keeps it while a reload of this mod releases what its old code made, at least.
  try {
    return v_flex().size_full().min_h(0).child(v.entity);
  } catch (e) {
    if (!/released/.test(String(e?.message ?? e))) throw e;
    mine.delete(id);
    ctx.cx.timer.after(0, (cx) => cx.notify());
    return note(ctx.t, "Opening the chat…");
  }
}

(globalThis.contextPanel ??= {})[MOD] = {
  header: (ctx) => (load(ctx).length ? "Sub-agents" : null),
  badge: (ctx) => load(ctx).filter((s) => s.status && s.status !== "ended").length || null,
  summary: (ctx) => {
    const { t } = ctx;
    const list = load(ctx);
    if (!list.length) return null;
    const shown = list.slice(0, SUMMARY_ROWS);
    return v_flex().children(shown.map((s) => row(t, s, false, (_e, cx) => { ctx.show(MOD); pick(s, ctx, cx); }, `sub-sum-${s.key}`)))
      .when(list.length > shown.length, (el) => el.child(h_flex().id("sub-sum-more").h(28).px(6).items_center().rounded(6)
        .cursor_pointer().text_size(12).text_color(t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { ctx.show(MOD); cx.notify(); }).child(`${list.length - shown.length} more`)));
  },
  render: (ctx) => {
    const { t } = ctx;
    const list = load(ctx);
    if (!ctx.agent) return div().px(4).py(6).text_size(12.5).text_color(t.muted).child("No agent");
    const top = sideMenu(ctx);
    if (!list.length) return v_flex().flex_none().gap(6).child(top).child(div().px(4).py(6).text_size(12.5).text_color(t.muted).child("No sub-agents yet"));
    return v_flex().flex_none().gap(2).child(top).children(list.map((s) => {
      const click = (_e, cx) => pick(s, ctx, cx);
      if (!ctx.split || !s.chat) return row(t, s, false, click, `sub-${s.key}`);
      const shown = s.addr
        ? ctx.detail(s.key, () => embed(ctx, s), { fill: true })
        : ctx.state.sel === s.key && ctx.detail(s.key, () => waiting(t, s)); // not a default detail: only once picked
      return row(t, s, shown, click, `sub-${s.key}`);
    }));
  },
};

// Only opened as the panel's 1px loader window, which just needs this module to run.
export default class Subagents extends View {
  render() { return div(); }
}
