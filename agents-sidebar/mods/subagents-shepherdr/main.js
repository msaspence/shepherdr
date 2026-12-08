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
import { agents, appHome, exec, hc, notify, openOverlay, readTextFile, run, shared, terminals } from "herdr";
import { reopenSide, sideEntries, sideTemplates, startSide } from "./side.js";
import { PICK } from "./booklet.js";
import { archived, keep, unarchive } from "./archive.js";
import { labelOf } from "./labels.js";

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

// A name the agent gave it, unless it's only an id (c-1a2b3c4d, t16x, side-1a2b3c4d).
const named = (name) => (name && !/^(c-[0-9a-f]+|t[0-9]+[a-z]*|[a-z0-9_-]*-[0-9a-f]{8})$/.test(name) ? name : "Sub-agent");

// A live sub-agent's status as the agents sidebar shows it (agents-base.js kidStatus): agents()'s, else the terminal's
// own word (a paneless one isn't in agents()); error counts as blocked, and done as idle, since it reports to its
// parent and the parent's done is the news.
const kidStatus = (raw) => {
  const s = typeof raw === "object" ? raw?.state : raw; // a terminal's own status is { app, state }
  return s === "error" ? "blocked" : s === "done" || !s ? "idle" : s;
};

// [{ key, title, agent (its .claude/agents type), status (an agent status, "ended" or null), addr (live terminal),
// chat, provider, cwd, rec, since, side, archived }]: side chats, live sub-agents, then ended ones, each newest first;
// then archived ones (archive.js) that aren't any of those.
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
      const status = kidStatus(a?.status ?? t.status);
      const title = labelOf(chat, { turn: t.turn, working: status === "working", given: t.labels?.title, fixed: Boolean(t.labels?.title), agent: t.labels?.agent ?? rec?.agent }, ctx.cx);
      return { key: chat ?? t.address, title: title ?? named(t.name ?? rec?.name), agent: t.labels?.agent ?? rec?.agent ?? null,
        status, addr: t.address, chat, provider: t.labels?.["herdr-chat.provider"] ?? rec?.provider ?? null,
        cwd: t.cwd ?? rec?.cwd ?? null, rec, since: rec?.startedAt ?? 0 };
    })
    .sort((a, b) => b.since - a.since);
  const ended = st.recs.filter((r) => !live.some((l) => l.chat === r.chat))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .map((r) => ({ key: r.chat, title: labelOf(r.chat, { agent: r.agent }, ctx.cx) ?? named(r.name), agent: r.agent ?? null, status: "ended", addr: null, chat: r.chat,
      provider: r.provider, cwd: r.cwd, rec: r, since: r.startedAt ?? 0, archived: true }));
  const list = [...sideEntries(term, ctx.cx, kidStatus), ...live, ...ended];
  // Archive entries: mark theirs archived, follow a restarted host's turn, and unarchive one that took a new message.
  const kept = archived(term, ctx.cx);
  for (const e of kept) {
    const s = list.find((x) => x.chat === e.chat);
    if (!s) {
      list.push({ key: e.chat, side: e.side, title: labelOf(e.chat, { since: e.side ? e.since ?? 0 : 0, agent: e.side ? null : e.agent }, ctx.cx) ?? (e.side ? "Side chat" : named(e.name)),
        agent: e.agent ?? null, status: "ended", addr: null, chat: e.chat, provider: e.provider ?? "claude", cwd: e.cwd, since: e.since ?? 0, archived: true });
      continue;
    }
    s.archived = true;
    const t = s.addr && all.find((x) => x.address === s.addr);
    if (!t) continue;
    if (e.addr !== t.address) keep(term, { ...e, addr: t.address, turn: t.turn ?? 0 }).then(() => ctx.cx.notify(), () => {});
    else if ((t.turn ?? 0) > (e.turn ?? 0)) unarchive(term, e.chat).then(() => ctx.cx.notify(), () => {});
  }
  return list;
}

// ---- Opening one ----

// Starts an ended sub-agent's host again under `parent`, with its chat id (the host resumes the record's session).
// Its terminal's address, or null.
const starting = new Map(); // chat -> Promise<address | null>
const tried = new Set(); // chats started again because they were picked (render's)
function revive(s, parent) {
  if (!starting.has(s.chat)) {
    const p = s.side ? reopenSide(parent, s) : (async () => {
      const cfg = JSON.parse((await readTextFile(`${appHome()}/mods/shepherdr-chat/config.json`)) ?? "{}");
      if (!cfg.host) throw new Error("shepherdr-chat's config.json names no host");
      const labels = [`herdr-chat.chat=${s.chat}`, "herdr-chat.role=subagent", `herdr-chat.provider=${s.provider}`, ...(s.agent ? [`agent=${s.agent}`] : [])];
      const cmd = ["env", ...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), ...(cfg.hc ? [`HERDR_CHAT_HC=${cfg.hc}`] : []), cfg.host,
        "serve", "--chat", s.chat, "--cwd", s.cwd, "--state-dir", `${appHome()}/data/herdr-chat`, "--provider", s.provider,
        "--sub-parent", parent, ...(cfg[s.provider] ? [`--${s.provider}`, cfg[s.provider]] : [])];
      const go = (name) => hc(["run", "--bg", "--json", "--no-notify", "--parent", parent, "--cwd", s.cwd, ...(name ? ["--name", name] : []),
        ...labels.flatMap((l) => ["--label", l]), "--", ...cmd]);
      let r = await go(s.rec?.name ?? s.name);
      if (r.code !== 0 && (s.rec?.name ?? s.name)) r = await go(null); // its name is taken by a live terminal
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      return JSON.parse(r.stdout).address ?? null;
    })();
    p.catch((e) => { if (!s.side) notify({ title: `Couldn't start ${s.title} again`, body: String(e?.message ?? e), level: "error" }); })
      .finally(() => starting.delete(s.chat));
    starting.set(s.chat, p);
  }
  return starting.get(s.chat);
}

const chatProps = (s, addr, key) => ({ chat: s.chat, [key]: addr, ...(s.side ? { side: true } : {}), ...(s.provider ? { provider: s.provider } : {}), ...(s.cwd ? { cwd: s.cwd } : {}) });
// Narrow: the chat in a dialog (shepherdr-chat-agents' peek); a TUI sub-agent in Herdr's peek.
async function openDialog(s, ctx) {
  const addr = s.addr ?? (s.chat ? await reopen(s, ctx).catch(() => null) : null);
  if (!addr) return;
  if (!s.chat) return run("terminal.peek", { terminal: addr });
  openOverlay({ mod: "shepherdr-chat", kind: "dialog", width: 0.8, height: 0.8, props: chatProps(s, addr, "peek") });
}

// A row's click: select it (wide, its chat shows in the detail column); narrow, open it in a dialog.
function pick(s, ctx, cx) {
  ctx.state.sel = s.key;
  if (ctx.split && s.chat) {
    ctx.select(s.key);
    if (!s.addr && !starting.has(s.chat) && !tried.has(s.chat)) { tried.add(s.chat); reopen(s, ctx).then(() => cx.notify(), () => {}); }
  } else openDialog(s, ctx);
  cx.notify();
}

// The archive entry for `s` (archive.js), from its terminal when it has one.
function entryOf(s) {
  const t = s.addr && terminals().find((x) => x.address === s.addr);
  return { chat: s.chat, side: Boolean(s.side), name: t?.name ?? s.rec?.name ?? null, cwd: s.cwd, agent: t ? t.labels?.agent ?? null : s.agent ?? null, // the .claude/agents type (a side row's `agent` is display text)
    provider: s.provider, since: s.since, at: Date.now(), addr: s.addr, turn: t?.turn ?? 0 };
}

// Opens an archived one to look at: its host starts again, and it stays archived until it takes a new message.
async function reopen(s, ctx) {
  const main = ctx.agent.terminal;
  const e = archived(main, ctx.cx).find((x) => x.chat === s.chat) ?? entryOf(s);
  await keep(main, e);
  return revive({ ...s, name: e.name, agent: e.agent }, main);
}

// Archives a live one: kept as archived, its host stopped (opening it starts it again), unless it's the one shown,
// which keeps running so it stays on screen.
function archiveOne(s, ctx, cx, shown) {
  keep(ctx.agent.terminal, entryOf(s)).then(() => shown ? null : hc(["kill", s.addr]))
    .catch((e) => notify({ title: `Couldn't archive ${s.title}`, body: String(e?.message ?? e), level: "error" }));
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
// The .claude/agents templates per folder, read when the tab draws and again after TEMPLATES_MS: with none, Start side
// chat is a plain button (a blank one), not a dropdown.
const TEMPLATES_MS = 30000;
const templates = new Map(); // folder -> { list, at, busy }
function templatesOf(ctx) {
  const cwd = ctx.cwd ?? ctx.agent?.cwd;
  const e = templates.get(cwd) ?? templates.set(cwd, { list: null, at: 0, busy: false }).get(cwd);
  if (!e.busy && Date.now() - e.at > TEMPLATES_MS) {
    e.busy = true;
    ctx.cx.spawn(async (cx) => {
      e.list = await sideTemplates(cwd).catch(() => []);
      e.at = Date.now();
      e.busy = false;
      cx.notify();
    });
  }
  return e.list;
}

function sideMenu(ctx) {
  const { t, state: st } = ctx;
  const found = templatesOf(ctx) ?? [];
  const item = (id, title, desc, agent) => v_flex().id(id).px(8).py(5).rounded(6).cursor_pointer().hover((x) => x.bg(t.hover))
    .on_click((_e, cx) => startPicked(ctx, agent, cx))
    .child(div().truncate().text_color(t.foreground).child(title))
    .when(Boolean(desc), (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(desc)));
  const m = found.length ? st.sideMenu : null;
  const trigger = h_flex().id("side-start").h(30).px(8).gap(6).items_center().rounded(6).border_1().border_color(t.border)
    .cursor_pointer().text_size(12.5).text_color(t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground))
    .child(st.sideStarting ? spinner(t.dim) : svg("mods/workspace-chrome/plus.svg").size(13).flex_none())
    .child(div().flex_1().child(st.sideStarting ? "Starting side chat…" : "Start side chat"))
    .when(found.length > 0, (el) => el.child(div().text_color(t.dim).child(m ? "▴" : "▾")));
  // No templates: a button that starts a blank one.
  if (!found.length) return div().flex_none().pb(4).child(trigger.on_click((_e, cx) => { if (!st.sideStarting) startPicked(ctx, null, cx); }));
  // As wide as the button: the list column less its padding.
  const list = v_flex().id("side-menu-list").w((ctx.listWidth ?? ctx.width ?? 340) - 28).max_h(420).overflow_y_scroll().gap(1).p(4).rounded(8)
    .bg(t.surface).border_1().border_color(t.border).shadow_lg()
    .child(item("side-blank", "Blank side chat", "Ask about this agent's work. Read-only, with its conversation so far.", null))
    .child(div().px(8).pt(6).pb(2).text_size(11).text_color(t.dim).child("From .claude/agents (read-only)"))
    .children(found.map((a) => item(`side-t-${a.name}`, a.name, a.description, a.name)));
  return div().flex_none().pb(4).child(Popover.new("side-menu").anchor("top_left").open(Boolean(m))
    .on_open_change((open, cx) => { st.sideMenu = open || null; cx.notify(); })
    .trigger(trigger)
    .content(div().pt(4).child(list)));
}

// ---- Drawing ----

// The agents sidebar's marks (agents-base.js status()): 11px ring or dot, a spinner, "!" for blocked.
const ring = (c) => div().size(11).flex_none().mx(1.5).rounded_full().border(1.6).border_color(c);
const dot = (c) => div().size(11).flex_none().mx(1.5).rounded_full().bg(c);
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

// `onArchive`: a live one's archive button, at the right end.
function row(t, s, selected, onClick, id, onArchive = null) {
  return h_flex().id(id).h(32).px(6).gap(8).items_center().flex_none().rounded(6).cursor_pointer()
    .when(selected, (el) => el.bg(t.selected)).when(!selected, (el) => el.hover((x) => x.bg(t.hover)))
    .on_click(onClick)
    .child(h_flex().w(16).flex_none().justify_center().child(mark(t, s)))
    .child(div().flex_1().min_w(0).truncate().text_color(s.status === "ended" ? t.muted : t.foreground).child(s.title))
    .when(Boolean(onArchive), (el) => el.child(div().id(`${id}-archive`).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer()
      .hover((x) => x.bg(t.hover).text_color(t.foreground)).tooltip("Archive")
      .on_click((_e, cx) => { cx.stop_propagation(); onArchive(cx); })
      .child(svg("mods/workspace-chrome/archive.svg").size(13))));
}

// The detail column while an ended one starts (its chat shows once its host is up).
const note = (t, text) => div().px(18).py(16).text_size(12).text_color(t.muted).child(text);
const waiting = (t, s) => note(t, starting.has(s.chat) ? `Starting ${s.title} again…` : `${s.title} isn't running`);

// ---- The chat, embedded in the detail column ----

// shepherdr-chat's view, nested here (cx.new) as the panel nests Herdr's Files. A mod may import only files in its
// own folder (a symlink out is refused too), so its .js files are copied in as this module loads, and imported from
// there. The folder is named by their checksum (chat-<sum>/, git-ignored): a module once imported stays cached by its
// path through this mod's reloads, so a changed chat needs a new path to load. Older copies are removed.
const chatView = (async () => {
  const src = `${appHome()}/mods/shepherdr-chat`, here = `${appHome()}/mods/${MOD}`;
  const sum = await exec("sh", ["-c", 'cat "$1"/*.js | cksum | cut -d" " -f1', "sh", src]);
  if (sum.code !== 0 || !sum.stdout.trim()) throw new Error(`reading shepherdr-chat: ${sum.stderr.trim()}`);
  const dir = `chat-${sum.stdout.trim()}`;
  const r = await exec("sh", ["-c", 'mkdir -p "$2/$3" && rsync -a --delete --include="*.js" --exclude="*" "$1/" "$2/$3/" && for d in "$2"/chat*; do [ "$d" = "$2/$3" ] || rm -rf "$d"; done',
    "sh", src, here, dir]);
  if (r.code !== 0) throw new Error(`copying shepherdr-chat: ${r.stderr.trim()}`);
  return (await import(`./${dir}/main.js`)).default;
})();
// Loaded (or failed), for embed(): it makes the view in a timer, since a task resuming after this module's own
// promise had no current view to make it in ("cx.new needs a current script view").
let Chat = null, chatError = null;
chatView.then((C) => { Chat = C; }, (e) => { chatError = String(e?.message ?? e); });

// Each sub-agent's chat view, made the first time it's shown and kept while its panel lives, so switching between
// sub-agents keeps each one's place (a handful at most). Per panel: an entity belongs to the panel that made it, and
// ctx.state outlives the panel (kept through a close). None is released here: the second chat opened stuck on
// "Opening the chat…" while the first was released in the task that made it. Made in a timer: not while the panel renders.
const views = new WeakMap(); // panel -> Map(chat:addr -> { entity, error })
function embed(ctx, s) {
  const id = `${s.chat}:${s.addr}`;
  const mine = views.get(ctx.panel) ?? views.set(ctx.panel, new Map()).get(ctx.panel);
  let v = mine.get(id);
  if (!v) {
    mine.set(id, (v = { entity: null, error: null }));
    const make = (cx) => {
      if (!Chat && !chatError) return void cx.timer.after(100, make); // still copying in
      try {
        if (chatError) throw new Error(chatError);
        v.entity = cx.new(Chat, { embedded: true, ...chatProps(s, s.addr, "subagent") });
      } catch (e) {
        v.error = String(e?.message ?? e);
      }
      cx.notify();
    };
    ctx.cx.timer.after(0, make);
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
  header: (ctx) => (load(ctx).some((s) => !s.archived) ? "Sub-agents" : null),
  badge: (ctx) => load(ctx).filter((s) => !s.archived && s.status).length || null,
  // Archived ones stay on the tab only.
  summary: (ctx) => {
    const { t } = ctx;
    const list = load(ctx).filter((s) => !s.archived);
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
    // A row another mod asked to show, lately (side.js openBookletBuilder): picked as a click would.
    const want = shared(PICK);
    if (want && want.agent === ctx.agent.terminal && want.at !== ctx.state.pickedAt && Date.now() - want.at < 5000) {
      ctx.state.pickedAt = want.at;
      ctx.state.sel = want.key;
      if (ctx.split) ctx.select(want.key);
    }
    const one = (s) => {
      const click = (_e, cx) => pick(s, ctx, cx);
      const archive = (shown) => (s.archived || !s.addr ? null : (cx) => archiveOne(s, ctx, cx, shown));
      if (!ctx.split || !s.chat) return row(t, s, false, click, `sub-${s.key}`, archive(false));
      // A picked one whose host isn't running (archived, ended) starts again to show it.
      // Once until it shows running (its terminal can lag its start): one that won't start leaves the note.
      if (s.addr) tried.delete(s.chat);
      else if (ctx.state.sel === s.key && !starting.has(s.chat) && !tried.has(s.chat)) {
        tried.add(s.chat);
        reopen(s, ctx).then(() => ctx.cx.notify(), () => {});
      }
      const shown = s.addr
        ? ctx.detail(s.key, () => embed(ctx, s), { fill: true })
        : ctx.state.sel === s.key && ctx.detail(s.key, () => waiting(t, s)); // not a default detail: only once picked
      return row(t, s, shown, click, `sub-${s.key}`, archive(shown));
    };
    // Sub-agents (the agent's), side chats (the person's), then archived ones (both kinds, ended).
    const sections = [
      ["subs", "Sub-agents", "mods/shepherdr-chat/icons/bot.svg", list.filter((s) => !s.side && !s.archived)],
      ["sides", "Side chats", "mods/shepherdr-chat/icons/message-square.svg", list.filter((s) => s.side && !s.archived)],
      ["archived", "Archived", "mods/workspace-chrome/archive.svg", list.filter((s) => s.archived)],
    ].filter(([id, , , rows]) => rows.length || id === "sides"); // Side chats always: Start side chat is under it
    return v_flex().flex_none().gap(2).children(sections.flatMap(([id, title, icon, rows], i) => [
      h_flex().id(`sec-${id}`).px(6).pt(i ? 12 : 4).pb(2).gap(6).items_center().text_size(11.5).font_semibold().text_color(t.muted)
        .child(svg(icon).size(13).flex_none().text_color(t.dim)).child(title),
      ...rows.map(one),
      ...(id === "sides" ? [div().pt(rows.length ? 4 : 0).child(sideMenu(ctx))] : []),
    ]));
  },
};

// Only opened as the panel's 1px loader window, which just needs this module to run.
export default class Subagents extends View {
  render() { return div(); }
}
