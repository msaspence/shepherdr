// Archived agents: what archiving put away (archive.js), per space, and the tab the list's "Archived agents" row opens.
// The tab is split: on the left the space's archived chats, newest first, with a search box; on the right the picked
// one's conversation in shepherdr-chat (embedded, its composer swapped for Restore by its `preview` prop).
// Showing one starts its host again (`hc run`, paneless, as subagents-shepherdr reopens an ended sub-agent) so the chat
// can load its history; one preview host runs at a time, and it's stopped when another is picked, on Restore, and once
// the tab has gone (stopStrayPreview, from the sidebar's own copy). Restore opens the chat as a tab again, as Cmd-Z does.
// Store: data/agents-sidebar-agents/archived.json, { [space]: [{ chat, session, provider, cwd, name, at }] }.
// Local spaces only: a remote space's session isn't on this machine.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, h_resizable, resizable_panel, Input, InputState } from "gpui-base";
import { appHome, exec, hc, home, notify, panes, readTextFile, run, setShared, shared, spaces, terminals, theme, writeTextFile } from "herdr";

const MOD = "agents-sidebar-agents";
export const TAB_NAME = "Archived agents";
const PATH = () => `${appHome()}/data/${MOD}/archived.json`;
const PREVIEW_LABEL = "agents-sidebar.preview"; // on each preview host's terminal, so every one can be found and stopped
const previewHosts = () => terminals().filter((t) => t.state === "live" && t.labels?.[PREVIEW_LABEL]);
const REV = "agents-sidebar.archived-rev"; // bumped on each write, so every copy rereads

// ---- The store ----

let store = null, text = null, readRev = null;
async function read() {
  text = await readTextFile(PATH()).catch(() => null);
  try { store = JSON.parse(text ?? "{}") ?? {}; } catch { store = {}; }
}
// Rewrites the store with f(store); redone on a stale write (another copy's).
async function change(f) {
  for (let i = 0; i < 3; i++) {
    if (!store) await read();
    const next = JSON.stringify(f(store), null, 1);
    try {
      if (text == null) await exec("mkdir", ["-p", PATH().replace(/\/[^/]+$/, "")]);
      await writeTextFile(PATH(), next, text);
      store = JSON.parse(next); text = next;
      setShared(REV, Date.now());
      return;
    } catch { store = null; }
  }
}
// Archiving a chat (archive.js's archived): kept for its space. Not one without a session (nothing was sent).
export const keepArchived = (rec) => rec?.session && rec.space && change((s) => ({
  ...s, [rec.space]: [{ chat: rec.chat ?? null, session: rec.session, provider: rec.provider, cwd: rec.cwd, name: rec.name, at: Date.now() },
    ...(s[rec.space] ?? []).filter((e) => e.session !== rec.session)].slice(0, 200),
}));
// Brought back (Restore, or Cmd-Z): off every space's list.
export const forgetArchived = (session) => change((s) => Object.fromEntries(Object.entries(s).map(([k, l]) => [k, l.filter((e) => e.session !== session)])));

// ---- The sidebar row's tab ----

const isArchiveTab = (tab, allPanes) => tab?.named && tab.name === TAB_NAME && allPanes.some((p) => p.tab === tab.id && p.mod === MOD);
export const archiveTab = (space, allPanes) => space?.tabs.find((tab) => isArchiveTab(tab, allPanes));
export function openArchiveTab(allPanes) {
  const space = spaces().find((s) => s.active);
  const tab = archiveTab(space, allPanes);
  if (tab) run("tab.select", { id: tab.id });
  else run("tab.new", { name: TAB_NAME, space: space?.id, mod: MOD, props: { archivedList: true } });
}

// Preview hosts outliving every Archived agents tab (closed, or the app reloaded the view): stopped. The sidebar's
// copy calls it. By label, not a remembered address: a reload forgets addresses, and a left-over host holds its chat,
// so the next preview of it would exit at once ("chat taken") and the preview would show a dead host.
export function stopStrayPreview(allPanes) {
  const hosts = previewHosts();
  if (!hosts.length || spaces().some((s) => archiveTab(s, allPanes))) return;
  for (const t of hosts) hc(["kill", t.address]).catch(() => {});
}

// ---- The embedded chat ----

// shepherdr-chat's view, copied into this mod's folder (a mod imports only its own files) under a checksum-named
// folder (chat-<sum>/, git-ignored), as subagents-shepherdr does: a changed chat needs a new path to load. Again on
// each pick, so a preview runs the current chat, not the one the tab opened with.
let Chat = null, chatError = null, chatLoad = null;
function loadChat() {
  return (chatLoad ??= (async () => {
    const src = `${appHome()}/mods/shepherdr-chat`, here = `${appHome()}/mods/${MOD}`;
    const sum = await exec("sh", ["-c", 'cat "$1"/*.js | cksum | cut -d" " -f1', "sh", src]);
    if (sum.code !== 0 || !sum.stdout.trim()) throw new Error(`reading shepherdr-chat: ${sum.stderr.trim()}`);
    const dir = `chat-${sum.stdout.trim()}`;
    const r = await exec("sh", ["-c", 'mkdir -p "$2/$3" && rsync -a --delete --include="*.js" --exclude="*" "$1/" "$2/$3/" && for d in "$2"/chat-*; do [ "$d" = "$2/$3" ] || rm -rf "$d"; done',
      "sh", src, here, dir]);
    if (r.code !== 0) throw new Error(`copying shepherdr-chat: ${r.stderr.trim()}`);
    return (await import(`./${dir}/main.js`)).default;
  })().then((C) => { Chat = C; chatError = null; }, (e) => { chatError = String(e?.message ?? e); }).finally(() => { chatLoad = null; }));
}

// e's host (paneless, no parent) on its session: its terminal's address. One already running for the chat is used.
async function startPreview(e) {
  const live = terminals().find((t) => t.state === "live" && t.labels?.["herdr-chat.chat"] === e.chat && !dying.has(t.address));
  if (live) return live.address;
  const cfg = JSON.parse((await readTextFile(`${appHome()}/mods/shepherdr-chat/config.json`)) ?? "{}");
  if (!cfg.host) throw new Error("shepherdr-chat's config.json names no host");
  const there = async (flag, path) => (await exec("test", [flag, path]).catch(() => null))?.code === 0;
  if (!(await there("-f", e.session))) throw new Error("Its session is gone.");
  const cwd = e.cwd && (await there("-d", e.cwd)) ? e.cwd : appHome();
  const labels = [`herdr-chat.chat=${e.chat}`, "herdr-chat.role=subagent", `herdr-chat.provider=${e.provider}`, `${PREVIEW_LABEL}=1`];
  const cmd = ["env", ...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), ...(cfg.hc ? [`HERDR_CHAT_HC=${cfg.hc}`] : []), cfg.host,
    "serve", "--chat", e.chat, "--cwd", cwd, "--state-dir", `${appHome()}/data/herdr-chat`, "--provider", e.provider,
    "--session", e.session, ...(cfg[e.provider] ? [`--${e.provider}`, cfg[e.provider]] : [])];
  const r = await hc(["run", "--bg", "--json", "--no-notify", "--no-parent", "--cwd", cwd, ...labels.flatMap((l) => ["--label", l]), "--", ...cmd]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  return JSON.parse(r.stdout).address;
}
// Stops preview hosts (all of them, or all but the chat `keep`'s). With `wait`, until they're gone: a session's lock is
// released as its host exits, and a restored chat takes the session. A pick doesn't wait (about a second): another
// chat's host doesn't hold its session. `dying`: killed and maybe still listed, so not reused for the same chat.
const dying = new Set();
async function stopPreviews(keep = null, wait = true) {
  const addrs = previewHosts().filter((t) => t.labels["herdr-chat.chat"] !== keep).map((t) => t.address);
  for (const a of addrs) dying.add(a);
  const killed = Promise.all(addrs.map((a) => hc(["kill", a]).catch(() => {})));
  if (!wait) return;
  await killed;
  for (let i = 0; i < 30 && terminals().some((t) => addrs.includes(t.address) && t.state === "live"); i++) await exec("sleep", ["0.1"]).catch(() => {});
}

// ---- The tab's view (SideAgents with props.archivedList) ----

export function initArchiveList(view, cx) {
  view.query = InputState.new({ placeholder: "Search archived agents" });
  view.query.on("change", (_e, cx) => cx.notify());
  view.sel = null; // the picked entry's session
  view.preview = null; // { session, addr, entity, error }
  view.restoring = false;
  loadChat();
  cx.spawn(async (cx) => { await read(); readRev = shared(REV); cx.notify(); });
  // Another copy wrote (an agent archived meanwhile).
  cx.timer.every(1000, (cx) => {
    if (shared(REV) === readRev) return;
    readRev = shared(REV);
    cx.spawn(async (cx) => { await read(); cx.notify(); });
  });
}

function pick(view, e, cx) {
  if (view.sel === e.session) return;
  view.sel = e.session;
  const pv = (view.preview = { session: e.session, addr: null, entity: null, error: null });
  cx.notify();
  cx.spawn(async (cx) => {
    const chat = e.chat ?? `c-${Math.random().toString(16).slice(2, 10)}`;
    const loading = loadChat();
    stopPreviews(chat, false);
    // This chat's own host, killed by a pick just before (back to it at once): gone first, or the new one can't take the chat.
    const mine = () => terminals().some((t) => dying.has(t.address) && t.state === "live" && t.labels?.["herdr-chat.chat"] === chat);
    for (let i = 0; i < 30 && mine(); i++) await exec("sleep", ["0.1"]).catch(() => {});
    try {
      pv.addr = await startPreview({ ...e, chat });
      // Another was picked meanwhile, and its pick may have looked before this one started.
      if (view.preview !== pv) return void (view.preview?.session !== e.session && hc(["kill", pv.addr]).catch(() => {}));
      await loading;
      const make = (cx) => {
        if (view.preview !== pv) return;
        if (!Chat && !chatError) return void cx.timer.after(100, make); // still copying in
        try {
          if (chatError) throw new Error(chatError);
          pv.entity = cx.new(Chat, { embedded: true, chat, subagent: pv.addr, provider: e.provider, ...(e.cwd ? { cwd: e.cwd } : {}),
            preview: { label: "Restore", title: `Archived ${ago(e.at)}`, detail: tilde(e.cwd), restore: () => restore(view, e) } });
        } catch (err) { pv.error = String(err?.message ?? err); }
        cx.notify();
      };
      cx.timer.after(0, make);
    } catch (err) {
      pv.error = String(err?.message ?? err);
    }
    cx.notify();
  });
}

// As Cmd-Z: the chat as a tab in `spaceId` (default: the active space), from its saved session; then off the list.
async function restoreArchived(e, spaceId) {
  await stopPreviews();
  const space = spaces().find((s) => s.id === spaceId) ?? spaces().find((s) => s.active);
  run("tab.new", {
    name: e.name ?? undefined, space: space?.id, mod: "shepherdr-chat",
    props: { chat: `c-${Math.random().toString(16).slice(2, 10)}`, provider: e.provider, ...(e.cwd ? { cwd: e.cwd } : {}), session: e.session },
  });
  await forgetArchived(e.session);
}
// agents-sidebar-search's, which restores into the space it was archived from (mods can't import each other).
globalThis.agentsSidebar = { ...globalThis.agentsSidebar, restoreArchived };

function restore(view, e) {
  if (view.restoring) return;
  view.restoring = true;
  (async () => {
    try {
      await restoreArchived(e);
      view.sel = null;
      view.preview = null;
    } catch (err) {
      notify({ title: "Couldn't restore it", body: String(err?.message ?? err), level: "error" });
    } finally {
      view.restoring = false;
    }
  })();
}

const tilde = (p) => (p && p.startsWith(home()) ? `~${p.slice(home().length)}` : p ?? "");
const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

export function archiveList(view, cx) {
  const t = theme();
  const space = spaces().find((s) => s.active);
  const q = view.query.value().trim().toLowerCase();
  const all = store?.[space?.id] ?? [];
  const list = q ? all.filter((e) => (e.name ?? "").toLowerCase().includes(q)) : all;
  const note = (s) => div().px(18).py(16).text_size(12.5).text_color(t.muted).child(s);
  const row = (e) => {
    const on = view.sel === e.session;
    return v_flex().id(`arch-${e.session}`).px(10).py(7).gap(2).rounded(7).flex_none().cursor_pointer()
      .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => pick(view, e, cx))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(e.name || "Agent"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(e.at))));
  };
  const left = v_flex().size_full().min_h(0).bg(t.chrome)
    .child(h_flex().flex_none().p(10).gap(8).items_center()
      .child(Input.new(view.query).flex_1().min_w(0).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12.5)))
    .child(v_flex().id("arch-list").flex_1().min_h(0).px(6).pb(8).gap(1).overflow_y_scrollbar()
      .when(!store, (el) => el.child(note("Loading…")))
      .when(Boolean(store) && !all.length, (el) => el.child(note("No archived agents in this space")))
      .when(Boolean(store) && all.length > 0 && !list.length, (el) => el.child(note("No matches")))
      .children(list.map(row)));
  const pv = view.preview;
  // As shepherdr-chat's preview draws it until its history is in, so the hand-over doesn't show.
  const loading = v_flex().size_full().items_center().justify_center().gap(10)
    .child(svg("mods/shepherdr-chat/icons/spinner.svg").size(16).flex_none().text_color(t.muted).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 }))
    .child(div().text_size(12.5).text_color(t.muted).child("Opening the conversation…"));
  const right = v_flex().flex_1().min_w(0).h_full().min_h(0).bg(t.background)
    .child(!pv ? note(all.length ? "Pick an archived agent to see its conversation" : "")
      : pv.error ? note(pv.error)
      : view.restoring ? note("Restoring…")
      : pv.entity ? div().size_full().min_h(0).child(pv.entity)
      : loading);
  // The split's width is the window's (kept under the group's id), so a drag survives repaints.
  return h_resizable("archived-agents").size_full().min_h(0).text_color(t.foreground)
    .child(resizable_panel().size(300).size_range(200, 600).child(left))
    .child(resizable_panel().child(right));
}
