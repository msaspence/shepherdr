// The agent's task in the context panel (agents-sidebar-context-panel): a card in Summary drawn like the board's,
// and a Task tab with the whole Notion page, editable: title, properties and the page's text.
// The task is the ID (OI-42) in the agent's tab, pane, branch or space name, looked up in a project board's
// databases (the agent's space's first, then any other space's), unless one was attached to the agent (or
// detached) in the Task tab: kept per agent terminal in shared ATTACHED. Create New makes a page in the space's
// first database (titled after the agent's terminal) and attaches it; Attach Existing picks one of your open
// tasks, or any by ID. Registered when main.js loads, which the panel's 1px loader window is enough for. Notion
// only, as that's the only provider.
//
// Editing: click text to edit it, click away to save. Text is edited as Markdown (**bold**, *italic*, ~~strike~~,
// `code`, [link](url)); text Markdown can't hold without losing something (a mention, a color) is shown but
// left to Notion. A block edited to empty is deleted. Relations, files and rollups are read-only. Page comments are
// listed under the text, oldest first, with one box under them: a comment continues the latest thread (or starts
// one) and is posted under the name of whoever connected Notion. Comments on blocks aren't shown.
import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, CalendarState, Input, InputState, Popover, Textarea, TextareaState, TextView } from "gpui-base";
import { appHome, checking, closeOverlay, exec, notify, openOverlay, panes, props, settings, setShared, shared, spaces, theme } from "herdr";
import provider, { ICON_COLORS, keyOf, notion, readToken, toTask } from "./providers/notion.js";
import { REV_KEY, readConfig } from "./setup.js";

const MOD = "project-board";
const TASK_ID = /\b([A-Z]{2}-\d+)\b/i;
export const ATTACHED = "project-board.attached"; // agent terminal -> task key attached to it, or "" for none
const POLL = 60_000;
const CACHE = "mods/project-board/.cache"; // the board's, so icons and avatars it downloaded are reused
// Status pill colors, [dot, fill], by the status's stage.
export const STAGE_COLORS = { queued: ["#D0A548", "#836A35"], progress: ["#4481D8", "#45699B"], done: ["#5F9F75", "#486A52"] };
const TEXT_BLOCKS = ["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item", "to_do", "quote", "callout", "toggle", "code"];
// Typed at the start of a new block, its type (as Notion does).
const SHORTCUTS = [["### ", "heading_3"], ["## ", "heading_2"], ["# ", "heading_1"], ["- ", "bulleted_list_item"], ["* ", "bulleted_list_item"],
  ["1. ", "numbered_list_item"], ["[] ", "to_do"], ["> ", "quote"]];

// The task's status: a dot and white text on a fill, colored by stage. u scales (the board's zoom).
export function statusPill(t, u, status) {
  const [dot, fill] = STAGE_COLORS[status.stage] ?? STAGE_COLORS.progress;
  return h_flex().gap(u(5)).items_center().px(u(6)).rounded_full().bg(fill)
    .child(div().size(u(6)).rounded_full().bg(dot))
    .child(div().text_size(u(12)).text_color("#ffffff").child(status.name));
}

// ---- Rich text <-> Markdown ----
// A run: { text, bold, italic, strike, code, link }. Adjacent runs with the same formatting are merged.

const same = (a, b) => a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.code === b.code && a.link === b.link;
const pushRun = (runs, run) => {
  if (!run.text) return;
  const last = runs.at(-1);
  if (last && same(last, run)) last.text += run.text;
  else runs.push(run);
};

// Notion rich text as runs, or null when it has what runs can't hold (a mention, an equation, a color, underline).
export function runsOf(rich = []) {
  const runs = [];
  for (const r of rich) {
    const a = r.annotations ?? {};
    if (r.type !== "text" || a.underline || (a.color && a.color !== "default")) return null;
    pushRun(runs, { text: r.plain_text, bold: !!a.bold, italic: !!a.italic, strike: !!a.strikethrough, code: !!a.code, link: r.text.link?.url ?? null });
  }
  return runs;
}

export const toMd = (runs) => runs.map((r) => {
  let s = r.code ? `\`${r.text}\`` : r.text;
  if (r.link) s = `[${s}](${r.link})`;
  if (r.strike) s = `~~${s}~~`;
  if (r.italic) s = `*${s}*`;
  if (r.bold) s = `**${s}**`;
  return s;
}).join("");

const MD = /\*\*|~~|\*|`([^`]*)`|\[([^\]]*)\]\(([^)\s]+)\)/g;
// A marker left open (a lone *) makes the whole text plain, so it isn't swallowed.
export function fromMd(md) {
  const runs = [];
  const f = { bold: false, italic: false, strike: false };
  const push = (text, extra) => pushRun(runs, { text, ...f, code: false, link: null, ...extra });
  let i = 0;
  for (const m of md.matchAll(MD)) {
    push(md.slice(i, m.index));
    i = m.index + m[0].length;
    if (m[0] === "**") f.bold = !f.bold;
    else if (m[0] === "*") f.italic = !f.italic;
    else if (m[0] === "~~") f.strike = !f.strike;
    else if (m[1] !== undefined) push(m[1], { code: true });
    else push(m[2], { link: m[3] });
  }
  push(md.slice(i));
  return f.bold || f.italic || f.strike ? (md ? [{ text: md, bold: false, italic: false, strike: false, code: false, link: null }] : []) : runs;
}

// The Markdown to edit rich text as, or null when saving it back would lose something.
export function editableMd(rich) {
  const runs = runsOf(rich);
  if (!runs) return null;
  const md = toMd(runs);
  return JSON.stringify(fromMd(md)) === JSON.stringify(runs) ? md : null;
}

// Runs as Notion rich text, split into Notion's 2000-character pieces.
const toRich = (runs) => runs.flatMap((r) => (r.text.match(/[\s\S]{1,2000}/g) ?? []).map((content) => ({
  type: "text", text: { content, link: r.link ? { url: r.link } : null },
  annotations: { bold: r.bold, italic: r.italic, strikethrough: r.strike, code: r.code, underline: false, color: "default" },
})));
const plain = (rich = []) => rich.map((r) => r.plain_text).join("");
export const plainRich = (text) => toRich(text ? [{ text, bold: false, italic: false, strike: false, code: false, link: null }] : []);

// ---- Loading ----

const entries = new Map(); // task key -> { key, at, busy, error, missing, token, page, task, schema, blocks, saving }
const related = new Map(); // page id -> { key, title } | "loading"
let users = null; // the workspace's people, once listed: [{ id, name, avatar }]
let usersAsked = false;
let editing = null; // the one open editor: { id, state }; nothing refetches while it's open
let composer = null; // the comment box, while open: { key, state }; nor while this is

// Attaches key to the agent's terminal ("" detaches, so a name's ID doesn't come back).
const attach = (terminal, key) => setShared(ATTACHED, { ...(shared(ATTACHED) ?? {}), [terminal]: key });

// The task this view shows: the last sub-task opened in it (ctx.state.nav, kept while its base task stays the
// same), else the base task. sub false: the base task.
function found(ctx, sub = true) {
  const base = baseFound(ctx);
  const nav = ctx.state?.nav;
  return sub && base && nav?.base === base.key && nav.stack.length ? { key: nav.stack.at(-1), space: base.space } : base;
}

const navStack = (ctx, base) => (ctx.state.nav?.base === base ? ctx.state.nav.stack : []);
// Opens key in this view, over the task it shows; depth instead goes back to that level (0: the base task).
function navigate(ctx, key, cx, depth) {
  if (editing) editing.state.blur(); // saves it first
  const base = baseFound(ctx)?.key;
  const stack = navStack(ctx, base);
  ctx.state.nav = { base, stack: key ? [...stack, key] : stack.slice(0, depth) };
  ctx.state.open = null;
  ctx.state.added = null;
  ctx.scrollToTop?.();
  cx.notify();
}

// The task ID for ctx's agent, and its space.
function baseFound(ctx) {
  if (ctx.task) return { key: ctx.task, space: ctx.space }; // the board's side panel names its task
  const tab = ctx.tab ?? ctx.agent?.tab;
  const space = spaces().find((s) => s.tabs.some((tb) => tb.id === tab));
  const attached = shared(ATTACHED)?.[ctx.agent?.terminal];
  if (attached != null) return attached ? { key: attached, space: space?.id } : null;
  const names = [space?.tabs.find((tb) => tb.id === tab)?.name, ...panes().filter((p) => p.tab === tab).flatMap((p) => [p.name, p.title, p.branch]),
    ctx.branch, space?.branch, space?.name];
  const m = names.map((s) => TASK_ID.exec(s ?? "")).find(Boolean);
  return m ? { key: m[1].toUpperCase(), space: space?.id } : null;
}

// The cached task for ctx's agent (null before the first answer), fetched again when stale. Called from render.
function load(ctx, sub = true) {
  const f = found(ctx, sub);
  if (!f) return null;
  let e = entries.get(f.key);
  if (!e) entries.set(f.key, (e = { key: f.key, at: 0, saving: 0 }));
  // Refetching waits while this task is being written to; its first fetch only waits for its own comment box
  // (the editor and comment box are module-wide, so one left open on another task kept this one loading forever).
  // A fetch that never answered gives up holding busy after 90s.
  const held = e.at ? editing || composer || e.comments?.some((c) => c.pending) : composer?.key === f.key;
  if ((!e.busy || Date.now() - e.busy > 90_000) && !e.saving && !held && !checking() && Date.now() - e.at > POLL) {
    const busy = (e.busy = Date.now());
    ctx.cx.spawn(async (cx) => {
      try {
        Object.assign(e, await fetchTask(f), { error: null });
      } catch (err) {
        e.error = String(err?.message ?? err);
      }
      e.at = Date.now();
      if (e.busy === busy) e.busy = false; // a newer fetch took over
      cx.notify();
    });
  }
  return e.at ? e : null;
}

// The Notion configs to look in: space's first, then every other space's.
export async function configsFor(space) {
  const { all } = await readConfig();
  return [all[space], ...Object.values(all)].filter((c, i, a) => c?.provider === "notion" && a.indexOf(c) === i);
}

async function fetchTask({ key, space }) {
  for (const config of await configsFor(space)) {
    const page = await provider.find(config, key);
    if (page) return pageEntry(config, page);
  }
  return { missing: true, page: null };
}

async function pageEntry(config, page) {
  const token = await readToken(config);
  const source = page.parent?.data_source_id;
  const [schema, blocks, comments] = await Promise.all([source ? notion(token, `data_sources/${source}`) : null, children(token, page.id, 0),
    // Needs the connection's comment capability: without it, say so rather than fail the page.
    allComments(token, page.id).catch((err) => ({ error: String(err?.message ?? err) }))]);
  return { missing: false, token, me: config.assignee, page, task: toTask(page), schema: schema?.properties ?? {}, blocks,
    comments: Array.isArray(comments) ? comments : [], commentsError: comments.error ?? null };
}

// A new page in the space's first database, titled after the agent's terminal and assigned to whoever connected
// Notion; attached to the agent, and cached so the tab shows it before Notion's query would find it.
async function createTask(terminal, space, title) {
  const config = (await configsFor(space)).find((c) => c.projects?.length);
  if (!config) throw new Error("No project board set up with a Notion database");
  const token = await readToken(config);
  const source = config.projects[0];
  const { properties: schema } = await notion(token, `data_sources/${source}`);
  const titleName = Object.keys(schema).find((k) => schema[k].type === "title");
  const page = await notion(token, "pages", { parent: { type: "data_source_id", data_source_id: source }, properties: {
    [titleName]: { title: plainRich(title) },
    ...(config.assignee && schema.Assignee?.type === "people" ? { Assignee: { people: [{ id: config.assignee }] } } : {}),
  } });
  if (!page.properties.ID?.unique_id) throw new Error("Created, but its database has no ID property to find it by");
  const key = keyOf(page);
  entries.set(key, { key, at: Date.now(), saving: 0, error: null, ...(await pageEntry(config, page)) });
  attach(terminal, key);
}

async function allComments(token, id) {
  const out = [];
  for (let cursor; ;) {
    const json = await notion(token, `comments?block_id=${id}&page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    out.push(...json.results);
    if (!json.has_more) return out;
    cursor = json.next_cursor;
  }
}

// The workspace's people, listed once (for the people dropdown and comment authors).
function loadUsers(cx, token) {
  if (usersAsked || checking()) return;
  usersAsked = true;
  cx.spawn(async (cx) => {
    const json = await notion(token, "users?page_size=100").catch(() => ({ results: [] }));
    users = json.results.filter((u) => u.type === "person").map((u) => ({ id: u.id, name: u.name, avatar: u.avatar_url }));
    cx.notify();
  });
}

// A block's children, nested ones included (to a depth of 3).
async function children(token, id, depth) {
  const out = [];
  for (let cursor; ;) {
    const json = await notion(token, `blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    out.push(...json.results);
    if (!json.has_more) break;
    cursor = json.next_cursor;
  }
  await Promise.all(out.filter((b) => b.has_children && depth < 3 && !["child_page", "child_database"].includes(b.type))
    .map(async (b) => { b.children = await children(token, b.id, depth + 1); }));
  return out;
}

// Runs work (a Notion write) with the task marked saving; a failure shows, and the task is fetched again.
function save(e, cx, work) {
  e.saving++;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      await work();
      e.error = null;
    } catch (err) {
      e.error = `Couldn't save: ${err?.message ?? err}`;
      e.at = 1;
    }
    e.saving--;
    cx.notify();
  });
}

const setProp = (e, cx, name, value) => save(e, cx, async () => {
  e.page = await notion(e.token, `pages/${e.page.id}`, { properties: { [name]: value } }, "PATCH");
  e.task = toTask(e.page);
});

// Opens a text editor in place of the text with id; it saves (if changed) when it loses focus. oneLine: a
// wrapping editor where Enter finishes (a newline typed or pasted is dropped).
function edit(id, value, multi, onSave, cx, oneLine = false) {
  if (editing) editing.state.blur();
  const state = multi ? TextareaState.new({ value }) : InputState.new({ value });
  if (multi) state.set_auto_grow(1, 30);
  if (oneLine) state.on("change", () => {
    const v = state.value();
    if (v.includes("\n")) { state.set_value(v.replace(/\s*\n+\s*/g, " ").trim()); state.blur(); }
  });
  state.on("blur", (_e, cx) => {
    if (editing?.state !== state) return;
    editing = null;
    const next = state.value();
    Promise.resolve().then(() => state.release());
    if (next !== value) onSave(next, cx);
    cx.notify();
  });
  if (!multi) state.on("submit", () => state.blur());
  // The text's height: the editor's first frame is a single row until auto-grow measures it, which made the
  // content below jump up and back. Held at least this tall, it stays put.
  editing = { id, state, h: heights.get(id) };
  state.focus();
  cx.notify();
}

// Text and its editor share one box (padding, font, line height) and the editor draws no frame of its own, so the
// text stays put when editing starts. look: { size, bold, mono, bg } for the text inside.
const lineHeight = (size) => `${Math.round(size * 1.5)}px`;
const textBox = (t, el, multi, look = {}) => el.w_full().px(look.mono ? 8 : 4).py(look.mono ? 8 : multi ? 3 : 0)
  .when(!multi, (el) => el.min_h(28)).rounded(look.mono ? 6 : 4)
  .text_size(look.size ?? 13).line_height(lineHeight(look.size ?? 13)).when(Boolean(look.bold), (el) => el.font_semibold())
  .when(Boolean(look.mono), (el) => el.font_family(String(settings().font_family ?? "Menlo")))
  .when(Boolean(look.bg), (el) => el.bg(look.bg));
const editor = (t, multi, look) => textBox(t, multi ? Textarea.new(editing.state) : Input.new(editing.state), multi, look)
  .when(!multi, (el) => el.h(28)).when(multi && Boolean(editing.h), (el) => el.min_h(editing.h)).bg(look?.bg ?? t.hover);

// ---- Pieces ----

// Downloads into the board's cache once; the path once it's there.
const files = new Map(); // name -> true | false | "busy"
function cached(cx, url, name) {
  if (!url) return null;
  if (!files.has(name) && !checking()) {
    files.set(name, "busy");
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", 'test -s "$1" || curl -sfL --create-dirs -o "$1" "$2"', "_", `${appHome()}/${CACHE}/${name}`, url]).catch(() => null);
      files.set(name, r?.code === 0);
      cx.notify();
    });
  }
  return files.get(name) === true ? `${CACHE}/${name}` : null;
}

function pageIcon(ctx, icon, size = 16) {
  if (icon?.emoji) return div().text_size(size - 2).child(icon.emoji);
  const file = icon?.svg && cached(ctx.cx, icon.svg, `icons/${icon.svg.split("/").pop()}`);
  return svg(file ?? "mods/project-board/page.svg").size(size).text_color(ctx.t[icon?.color] ?? ctx.t.muted);
}

function person(ctx, p, size = 20) {
  const pic = cached(ctx.cx, p.avatar ?? p.avatar_url, `avatars/${p.id}${(p.avatar ?? p.avatar_url)?.match(/\.\w+$/)?.[0] ?? ""}`);
  return h_flex().gap(6).items_center().min_w(0)
    .child(pic ? image(pic).size(size).flex_none().rounded_full()
      : div().size(size).flex_none().rounded_full().bg(ctx.t.raised).flex().items_center().justify_center().text_size(size / 2).child((p.name ?? "?")[0]))
    .child(div().min_w(0).truncate().text_size(13).text_color(ctx.t.foreground).child(p.name ?? "Unknown"));
}

const colorOf = (t, color) => t[ICON_COLORS[color]] ?? t.muted;
export const pill = (t, name, color) => h_flex().gap(5).items_center().px(6).rounded_full().bg(t.raised).min_w(0)
  .child(div().size(6).flex_none().rounded_full().bg(colorOf(t, color)))
  .child(div().min_w(0).truncate().text_size(12).text_color(t.foreground).child(name));
const muted = (t, text) => div().text_size(13).text_color(t.dim).child(text);
const msg = (t, text, color = t.muted) => div().px(4).py(6).text_size(12.5).text_color(color).child(text);
// A turning ring beside the text. The near-invisible opacity loop keeps it repainting smoothly (as github-pr's does).
const spinning = (t, text) => h_flex().px(4).py(6).gap(8).items_center().text_size(12.5).text_color(t.muted)
  .child(svg("mods/workspace-chrome/spinner.svg").size(14).flex_none().text_color(t.muted).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 }))
  .child(text);

// The board's card: icon and title, ID and status, assignees.
function card(ctx, e) {
  const { t } = ctx;
  const task = e.task;
  return v_flex().id("task-card").relative().mt(4).p(14).gap(10).rounded(10).bg(t.background).border(1).border_color(t.border)
    .cursor_pointer().hover((s) => s.border_color(t.input))
    .on_hover((hovered, cx) => { ctx.state.cardHover = hovered; cx.notify(); })
    .on_click((_e, cx) => { ctx.show(MOD); cx.notify(); })
    .child(h_flex().gap(8).items_start()
      .child(div().pt(2).flex_none().child(pageIcon(ctx, task.icon)))
      .child(div().flex_1().min_w(0).text_size(14).font_medium().text_color(t.foreground).child(task.title)))
    .child(h_flex().gap(8).items_center()
      .child(div().text_size(12).text_color(t.dim).child(task.key))
      .when(Boolean(task.status), (el) => el.child(statusPill(t, (n) => n, task.status))))
    .when(task.people.length > 0, (el) => el.child(h_flex().gap(8).flex_wrap().children(task.people.map((p) => person(ctx, p)))))
    // Last, so it paints over the title, as on the board.
    .when(Boolean(ctx.state.cardHover), (el) => el.child(div().absolute().top(8).right(8).child(openButton(t, e, "card-open"))));
}

// Opens the task in Notion. The card-colored base keeps text behind from showing through a translucent hover.
const openButton = (t, e, id) => div().id(id).size(26).rounded(6).bg(t.background).cursor_pointer()
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
  .on_click((_e, cx) => { cx.stop_propagation(); provider.open(e.task); })
  .when(Boolean(e.task.url), (el) => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openTaskMenu(e.task); }))
  .child(div().id(`${id}-face`).size_full().flex().items_center().justify_center().rounded(6).bg(t.raised).border(1).border_color(t.border)
    .hover((s) => s.bg(t.input)).tooltip("Open in Notion").child(svg(provider.icon).size(14).text_color(t.foreground)));

// The Open in Notion button's right-click menu, as github-pr's PR button has.
const openTaskMenu = (task) => openOverlay({ mod: MOD, kind: "popup", at: "pointer", width: 220, height: 104,
  props: { variant: "task-menu", url: task.url, label: `${task.key} ${task.title}` } });
// Puts an HTML link on the clipboard beside its plain text, so Slack (and docs) paste it as a link named label.
// macOS only: osascript sets the pasteboard's HTML type, which write_to_clipboard can't. Copied from github-pr.
const COPY_HTML = `ObjC.import('AppKit');
function run(argv) {
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  pb.setStringForType($(argv[0]), $.NSPasteboardTypeHTML);
  pb.setStringForType($(argv[1]), $.NSPasteboardTypeString);
}`;
const escHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
async function copyLink(label, url) {
  const r = await exec("osascript", ["-l", "JavaScript", "-e", COPY_HTML, `<a href="${escHtml(url)}">${escHtml(label)}</a>`, `${label} ${url}`])
    .catch((e) => ({ code: 1, stderr: String(e.message ?? e) }));
  if (r.code !== 0) notify({ title: "Couldn't copy the link", body: r.stderr.trim(), level: "error" });
}
export function taskMenu(t) {
  const p = props() ?? {};
  const item = (id, label, act) => h_flex().id(id).h(30).px(10).rounded(6).items_center().flex_none().cursor_pointer()
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { closeOverlay(p.overlay); act(cx); }).child(label);
  return v_flex().size_full().p(4).gap(2).text_size(13).bg(t.popover).text_color(t.foreground)
    .child(item("task-open-browser", "Open in default browser", (cx) => cx.open_url(p.url)))
    .child(item("task-link", "Copy link", () => copyLink(p.label, p.url)))
    .child(item("task-url", "Copy URL", (cx) => cx.write_to_clipboard(p.url)));
}

// ---- The page ----

// Each editable text's last laid-out height, for its editor's first frame.
const heights = new Map();

// Text that turns into an editor when clicked. md null: shown, not editable. oneLine: wraps, but Enter finishes.
function editableText(ctx, e, id, md, shown, multi, onSave, look, oneLine = false) {
  const { t } = ctx;
  if (editing?.id === id) return editor(t, multi, look);
  const el = textBox(t, (multi ? div() : h_flex().items_center()).id(id).flex_1().min_w(0), multi, look).child(shown);
  if (md == null) return el;
  return el.cursor_text().hover((s) => s.bg(t.hover))
    .when(multi, (el) => el.on_size_change((size) => heights.set(id, size.height)))
    .on_click((_e, cx) => edit(id, md, multi, (v, cx) => onSave(v, cx), cx, oneLine));
}

function title(ctx, e) {
  const { t } = ctx;
  const [name, prop] = Object.entries(e.page.properties).find(([, p]) => p.type === "title") ?? [];
  const md = name ? editableMd(prop.title) : null;
  return h_flex().gap(8).items_start()
    .child(div().pt(5).flex_none().child(pageIcon(ctx, e.task.icon, 18)))
    .child(editableText(ctx, e, "task-title", md, div().text_color(t.foreground).child(e.task.title || "Untitled"), true,
      (v, cx) => setProp(e, cx, name, { title: toRich(fromMd(v)) }), { size: 17, bold: true }, true))
    // The board's side panel has it in its heading (headerOpen).
    .when(!ctx.flat, (el) => el.child(div().flex_none().child(openButton(t, e, "task-open"))));
}

// The Open in Notion button for the task ctx shows, once it's loaded.
export const headerOpen = (ctx) => { const e = load(ctx); return e?.task ? openButton(ctx.t, e, "task-open") : null; };

// A dropdown of options (list() gives them, or null while they load); pick(option, cx). multi keeps it
// open to pick more. The list is only built while it's open: every render (each scroll frame) pays for it.
export function picker(ctx, id, trigger, list, pick, multi = false) {
  const { t, state } = ctx;
  const open = state.open === id;
  const options = open ? list() : null;
  return Popover.new(id).anchor("top_left").open(open)
    .on_open_change((open, cx) => { state.open = open ? id : null; cx.notify(); })
    .trigger(trigger)
    .content(!open ? div() : div().pt(4).child(v_flex().id(`${id}-list`).w(220).max_h(320).overflow_y_scrollbar().p(4).gap(2).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_lg()
      .when(!options?.length, (el) => el.child(options ? msg(t, "No options") : spinning(t, "Loading…")))
      .children((options ?? []).map((o, i) => h_flex().id(`${id}-${i}`).h(28).px(8).gap(8).rounded(6).items_center().cursor_pointer()
        .when(Boolean(o.on), (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { if (!multi) state.open = null; pick(o, cx); cx.notify(); })
        .child(o.view)))));
}

// One line: what doesn't fit is cut off with an ellipsis.
const valueBox = (t, id) => h_flex().id(id).flex_1().min_w(0).min_h(28).px(4).gap(6).overflow_hidden().items_center().rounded(4).cursor_pointer().hover((s) => s.bg(t.hover));

// A value's first line is the key's 28px row, so the two line up at the top.
const line = (el) => h_flex().min_h(28).px(4).items_center().min_w(0).child(el.min_w(0).truncate());

// One property's value, editable where Notion's API allows.
function propValue(ctx, e, name, p) {
  const { t } = ctx;
  const id = `prop-${p.id}`;
  const v = p[p.type];
  const set = (value, cx) => setProp(e, cx, name, { [p.type]: value });
  const options = () => e.schema[name]?.[p.type]?.options ?? [];
  const textProp = (shown, md, toValue) => editableText(ctx, e, id, md, div().flex_1().min_w(0).truncate()
    .child(shown || muted(t, "Empty")), false, (s, cx) => {
    try { set(toValue(s.trim()), cx); } catch (err) { e.error = String(err?.message ?? err); }
  });
  switch (p.type) {
    case "status":
    case "select":
      return picker(ctx, id, valueBox(t, `${id}-box`).child(v ? pill(t, v.name, v.color) : muted(t, "Empty")),
        () => [...(p.type === "select" && v ? [{ view: muted(t, "Clear"), clear: true }] : []),
          ...options().map((o) => ({ ...o, on: o.name === v?.name, view: pill(t, o.name, o.color) }))],
        (o, cx) => { p[p.type] = o.clear ? null : o; set(o.clear ? null : { name: o.name }, cx); });
    case "multi_select":
      return picker(ctx, id, valueBox(t, `${id}-box`).children(v.length ? v.map((o) => pill(t, o.name, o.color)) : [muted(t, "Empty")]),
        () => options().map((o) => ({ ...o, on: v.some((x) => x.name === o.name), view: pill(t, o.name, o.color) })),
        (o, cx) => {
          p.multi_select = o.on ? v.filter((x) => x.name !== o.name) : [...v, o];
          set(p.multi_select.map((x) => ({ name: x.name })), cx);
        }, true);
    case "people": {
      if (ctx.state.open === id) loadUsers(ctx.cx, e.token);
      return picker(ctx, id, valueBox(t, `${id}-box`).children(v.length ? v.map((u) => person(ctx, u, 18)) : [muted(t, "Empty")]),
        () => users && users.map((u) => ({ ...u, on: v.some((x) => x.id === u.id), view: person(ctx, u, 18) })),
        (u, cx) => {
          p.people = u.on ? v.filter((x) => x.id !== u.id) : [...v, u];
          set(p.people.map((x) => ({ id: x.id })), cx);
        }, true);
    }
    case "checkbox":
      return valueBox(t, id).on_click((_e, cx) => { p.checkbox = !v; set(!v, cx); }).child(checkbox(t, v));
    case "rich_text": {
      const md = editableMd(v);
      return textProp(md ?? plain(v), md, (s) => toRich(fromMd(s)));
    }
    case "number":
      return textProp(v == null ? "" : String(v), v == null ? "" : String(v), (s) => {
        if (s && !Number.isFinite(Number(s))) throw new Error(`${s} isn't a number`);
        return s ? Number(s) : null;
      });
    case "url":
    case "email":
    case "phone_number":
      return textProp(v ?? "", v ?? "", (s) => s || null);
    case "date":
      return datePicker(ctx, id, v, (date, cx) => { p.date = date; set(date && { start: date.start, end: date.end }, cx); });
    case "relation":
      return h_flex().flex_1().min_w(0).min_h(28).px(4).gap(6).overflow_hidden().items_center()
        .children(v.length ? v.map((r) => relatedPage(ctx, e, r.id)) : [muted(t, "Empty")]);
    case "unique_id":
      return line(muted(t, `${v.prefix ? `${v.prefix}-` : ""}${v.number}`));
    default:
      return line(muted(t, readOnly(p)));
  }
}

// Written out by hand: the runtime ignores toLocale*'s options. Times are the stored wall time in its own offset.
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const clock = (s) => {
  const h = Number(s.slice(11, 13));
  return `${h % 12 || 12}:${s.slice(14, 16)} ${h < 12 ? "AM" : "PM"}`;
};
// "Nov 25, 2026", with "9:23 AM" when it has a time; a range as "start → end".
function dateText(v) {
  const one = (s) => {
    const [y, m, d] = s.slice(0, 10).split("-").map(Number);
    return `${MONTHS[m - 1].slice(0, 3)} ${d}, ${y}${s.length > 10 ? ` ${clock(s)}` : ""}`;
  };
  return v.end ? `${one(v.start)} → ${one(v.end)}` : one(v.start);
}
// "9:23 AM", "9:23am" or "21:23" as "HH:MM", or null.
function parseTime(text) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*(am|pm)?\s*$/i.exec(text);
  if (!m || Number(m[2]) > 59) return null;
  let h = Number(m[1]);
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  } else if (h > 23) return null;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

// A date as a month calendar in a dropdown, with a time field when it has a time. Picking a day keeps the time
// and a range's end (when still after it). Its states are made when it opens (not in render), freed when it closes.
function datePicker(ctx, id, v, set) {
  const { t, state } = ctx;
  const cal = state.cal?.id === id ? state.cal : null;
  const timed = (v?.start?.length ?? 0) > 10;
  // The value with day (default: the current one) and the time field's time.
  const commit = (day, cx) => {
    let start = day + (v?.start?.slice(10) ?? "");
    if (timed && cal?.time) {
      const hhmm = parseTime(cal.time.value());
      if (!hhmm) { state.timeError = true; return cx.notify(); }
      start = `${day}T${hhmm}:00.000${v.start.slice(19).replace(/^\.\d+/, "")}`;
    }
    state.timeError = false;
    if (start !== v?.start) set({ start, end: v?.end && v.end.slice(0, 10) >= day ? v.end : null }, cx);
    cx.notify();
  };
  const close = () => {
    const c = state.cal;
    state.cal = null;
    state.open = null;
    state.timeError = false;
    if (c) Promise.resolve().then(() => { c.state.release(); c.time?.release(); });
  };
  return Popover.new(id).anchor("top_left").open(state.open === id && Boolean(cal))
    .on_open_change((open, cx) => {
      if (!open) {
        if (cal?.time && v) commit(v.start.slice(0, 10), cx); // a time typed but not entered still counts
        close();
      } else {
        if (state.cal) close();
        const c = CalendarState.new();
        const day = v?.start?.slice(0, 10);
        if (day) {
          c.set_value(day);
          const at = Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));
          for (let i = 0; i < 1200 && c.year() * 12 + c.month() !== at; i++) c.year() * 12 + c.month() < at ? c.next_month() : c.prev_month();
        }
        const time = timed ? InputState.new({ value: clock(v.start), placeholder: "9:00 AM" }) : null;
        time?.on("submit", (_e, cx) => commit(v.start.slice(0, 10), cx));
        state.cal = { id, state: c, time };
        state.open = id;
      }
      cx.notify();
    })
    .trigger(valueBox(t, `${id}-box`).child(v ? div().min_w(0).truncate().text_size(13).text_color(t.foreground).child(dateText(v)) : muted(t, "Empty")))
    .content(cal ? div().pt(4).child(calendar(t, id, cal, v, state.timeError,
      (day, cx) => { commit(day, cx); if (!state.timeError) close(); cx.notify(); },
      (cx) => { close(); set(null, cx); cx.notify(); })) : div());
}

function calendar(t, id, { state: cal, time }, v, timeError, pick, clear) {
  const grid = cal.month_days()[0] ?? [];
  const chosen = v?.start?.slice(0, 10);
  const today = cal.today();
  const month = `${cal.year()}-${String(cal.month()).padStart(2, "0")}`;
  const weekday = (day) => "SMTWTFS"[new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))).getDay()];
  const step = (key, glyph, go) => div().id(`${id}-${key}`).size(26).flex().items_center().justify_center().rounded(6).cursor_pointer()
    .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => { go(); cx.notify(); }).child(glyph);
  const cell = (day) => div().id(`${id}-${day}`).size(28).flex().items_center().justify_center().rounded(6).cursor_pointer().text_size(12.5)
    .text_color(day === chosen ? t.accent_foreground : day.startsWith(month) ? t.foreground : t.dim)
    .when(day === chosen, (el) => el.bg(t.accent))
    .when(day !== chosen, (el) => el.hover((s) => s.bg(t.hover)))
    .when(day === today && day !== chosen, (el) => el.border_1().border_color(t.input))
    .on_click((_e, cx) => pick(day, cx))
    .child(String(Number(day.slice(8))));
  return v_flex().w(212).p(8).gap(2).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_lg().text_color(t.foreground)
    .child(h_flex().pb(4).items_center()
      .child(step("prev", "‹", () => cal.prev_month()))
      .child(div().flex_1().text_center().text_size(13).font_medium().child(`${MONTHS[cal.month() - 1]} ${cal.year()}`))
      .child(step("next", "›", () => cal.next_month())))
    .child(h_flex().children((grid[0] ?? []).map((day) => div().size(28).flex().flex_none().items_center().justify_center().text_size(11).text_color(t.dim)
      .child(weekday(day)))))
    .children(grid.map((week) => h_flex().children(week.map(cell))))
    .child(h_flex().pt(6).gap(6).items_center()
      .when(Boolean(time), (el) => el
        .child(div().text_size(12.5).text_color(t.muted).child("Time"))
        .child(Input.new(time).w(90).h(26).px(6).rounded(6).border_1().border_color(timeError ? t.blocked : t.input).bg(t.background).text_size(12.5)))
      .child(div().flex_1())
      .when(Boolean(v), (el) => el.child(div().id(`${id}-clear`).h(26).px(8).flex().items_center().rounded(6).cursor_pointer().text_size(12.5)
        .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => clear(cx)).child("Clear"))));
}

// Read-only dates and times, as dateText writes them (in this computer's time zone).
const isoLocal = (s) => {
  const d = new Date(s);
  const n = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${n(d.getMonth() + 1)}-${n(d.getDate())}T${n(d.getHours())}:${n(d.getMinutes())}`;
};

// What a read-only property shows.
function readOnly(p) {
  const v = p[p.type];
  if (v == null) return "";
  switch (p.type) {
    case "formula": return String(v[v.type]?.start ?? v[v.type] ?? "");
    case "rollup": return v.type === "array" ? `${v.array.length} items` : String(v[v.type]?.start ?? v[v.type] ?? "");
    case "created_by": case "last_edited_by": return v.name ?? "";
    case "files": return v.map((f) => f.name).join(", ");
    case "created_time": case "last_edited_time": return dateText({ start: isoLocal(v) });
    default: return typeof v === "string" ? v : "";
  }
}

// A related page's { key, title, task }, fetched once: "loading" or undefined until then.
function relatedInfo(ctx, e, id) {
  const r = related.get(id);
  if (!r && !checking()) {
    related.set(id, "loading");
    ctx.cx.spawn(async (cx) => {
      try {
        const page = await notion(e.token, `pages/${id}`);
        const task = toTask(page);
        related.set(id, { key: keyOf(page), title: task.title, task });
      } catch {
        related.set(id, { key: "?", title: "Can't see this page" });
      }
      cx.notify();
    });
  }
  return r;
}

// A related page as its ID and title.
function relatedPage(ctx, e, id) {
  const r = relatedInfo(ctx, e, id);
  const { t } = ctx;
  const known = r && r !== "loading";
  return h_flex().id(`rel-${id}`).gap(6).px(6).rounded(6).bg(t.raised).items_center().min_w(0).max_w(260)
    .when(Boolean(known?.task), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => provider.open(r.task)))
    .child(div().text_size(12).text_color(t.dim).flex_none().child(known ? r.key : "…"))
    .when(Boolean(known), (el) => el.child(div().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(r.title)));
}

// Task relations shown as lists under the properties (in this order), not as property chips.
const LISTED = [/^sub-?tasks$/i, /^blocked by$/i, /^(is )?blocking$/i];
const listedRank = (name, p) => (p.type === "relation" ? LISTED.findIndex((re) => re.test(name)) : -1);

// Each listed relation that has pages, as a list; Sub-tasks always, so one can be added.
function relationLists(ctx, e) {
  const lists = Object.entries(e.page.properties).filter(([name, p]) => listedRank(name, p) >= 0 && (p.relation.length || listedRank(name, p) === 0))
    .sort((a, b) => listedRank(...a) - listedRank(...b));
  return v_flex().gap(12).children(lists.map(([name, p]) => relationList(ctx, e, name, p.relation.map((r) => r.id))));
}

// A relation as a list, each row opening its task in this view. Only the 25 a page object lists (has_more past
// that): page the property's endpoint, as providers/notion.js does, if a task ever has more.
function relationList(ctx, e, name, ids) {
  const { t } = ctx;
  const row = (id) => {
    const r = relatedInfo(ctx, e, id);
    const known = r && r !== "loading" ? r : null;
    return h_flex().id(`rel-${name}-${id}`).h(30).px(6).gap(8).items_center().rounded(6).min_w(0)
      .when(Boolean(known?.task), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => navigate(ctx, known.key, cx)))
      .child(div().flex_none().child(pageIcon(ctx, known?.task?.icon, 14)))
      .child(div().flex_none().text_size(12).text_color(t.dim).child(known?.key ?? "…"))
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(known?.title ?? ""))
      .when(Boolean(known?.task?.status), (el) => el.child(div().flex_none().child(statusPill(t, (n) => n, known.task.status))));
  };
  return v_flex().gap(2)
    .child(h_flex().px(4).pb(2).gap(6).items_center().text_size(12.5).text_color(t.muted).child(name)
      .child(div().px(6).rounded_full().bg(t.raised).text_size(11.5).text_color(t.foreground).child(String(ids.length)))
      .when(listedRank(name, e.page.properties[name]) === 0, (el) => el.child(div().flex_1()).child(subtaskAdder(ctx, e, name))))
    .children(ids.map(row));
}

// Every page id in a relation: a page object lists only 25 (has_more past that), the rest are paged from its endpoint.
async function relationIds(e, p) {
  if (!p.has_more) return p.relation.map((r) => r.id);
  const ids = [];
  for (let cursor; ;) {
    const json = await notion(e.token, `pages/${e.page.id}/properties/${p.id}?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    ids.push(...json.results.map((r) => r.relation.id));
    if (!json.has_more) return ids;
    cursor = json.next_cursor;
  }
}

// "+" by Sub-tasks: a search of all tasks (as the attach dialog's); the one picked becomes a sub-task.
function subtaskAdder(ctx, e, name) {
  const { t, state } = ctx;
  const id = "add-subtask";
  const open = state.open === id;
  const s = open ? state.subAdd : null;
  const close = () => {
    const q = state.subAdd?.query;
    state.subAdd = null;
    if (q) Promise.resolve().then(() => q.release());
  };
  const search = (cx, delay) => {
    const me = state.subAdd;
    const seq = ++me.seq;
    cx.spawn(async (cx) => {
      if (delay) await cx.sleep(delay);
      if (seq !== me.seq) return;
      let tasks;
      try {
        const config = (await configsFor(found(ctx).space))[0];
        tasks = config ? await provider.search(config, me.query.value().trim()) : [];
      } catch (err) { tasks = []; me.error = String(err?.message ?? err); }
      if (seq !== me.seq) return;
      me.tasks = tasks;
      cx.notify();
    });
  };
  const pick = (task, cx) => {
    const p = e.page.properties[name];
    state.open = null;
    close();
    related.set(task.id, { key: task.key, title: task.title, task });
    save(e, cx, async () => {
      const ids = await relationIds(e, p);
      if (ids.includes(task.id)) return;
      e.page = await notion(e.token, `pages/${e.page.id}`, { properties: { [name]: { relation: [...ids, task.id].map((id) => ({ id })) } } }, "PATCH");
      e.task = toTask(e.page);
      setShared(REV_KEY, Date.now()); // a root board shows the new sub-task
    });
    p.relation = [...p.relation, { id: task.id }]; // shown until Notion answers
  };
  const have = new Set([e.page.id, ...e.page.properties[name].relation.map((r) => r.id)]);
  const tasks = (s?.tasks ?? []).filter((task) => !have.has(task.id));
  return Popover.new(id).anchor("top_right").open(open)
    .on_open_change((open, cx) => {
      close();
      state.open = open ? id : null;
      if (open) {
        const query = InputState.new({ placeholder: "Search tasks, or an ID (OI-42)" });
        state.subAdd = { query, tasks: null, error: null, seq: 0 };
        query.on("change", (_e, cx) => search(cx, 250));
        query.focus();
        search(cx, 0);
      }
      cx.notify();
    })
    .trigger(div().id(`${id}-button`).size(20).flex().items_center().justify_center().rounded(4).cursor_pointer().hover((st) => st.bg(t.hover))
      .child(svg("mods/project-board/icons/plus.svg").size(13).text_color(t.muted)))
    .content(!s ? div() : div().pt(4).child(v_flex().w(320).p(6).gap(4).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_lg()
      .child(Input.new(s.query).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12.5))
      .child(v_flex().id(`${id}-list`).max_h(280).gap(1).overflow_y_scrollbar()
        .when(!s.tasks, (el) => el.child(spinning(t, "Loading tasks…")))
        .when(Boolean(s.error), (el) => el.child(msg(t, s.error, t.blocked)))
        .when(Boolean(s.tasks) && !tasks.length && !s.error, (el) => el.child(msg(t, "No tasks match")))
        .children(tasks.map((task, i) => h_flex().id(`${id}-${i}`).h(30).px(6).gap(8).items_center().rounded(6).cursor_pointer()
          .hover((st) => st.bg(t.hover)).on_click((_e, cx) => { pick(task, cx); cx.notify(); })
          .child(div().flex_none().child(pageIcon(ctx, task.icon, 14)))
          .child(div().flex_none().text_size(12).text_color(t.dim).child(task.key))
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(task.title)))))));
}

// The view's path, "OI-1 › OI-2 › OI-3": each task before the last goes back to it. size: the text's.
export function crumbs(ctx, size = 12.5) {
  const { t } = ctx;
  const base = baseFound(ctx)?.key;
  if (!base) return div();
  const path = [base, ...navStack(ctx, base)];
  return h_flex().gap(6).items_center().min_w(0).text_size(size).children(path.flatMap((key, i) => {
    const last = i === path.length - 1;
    const crumb = div().id(`crumb-${i}`).flex_none().text_color(last ? t.dim : t.muted)
      .when(!last, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => navigate(ctx, null, cx, i)))
      .child(key);
    return i ? [div().flex_none().text_color(t.dim).child("›"), crumb] : [crumb];
  }));
}

function checkbox(t, on) {
  return div().size(16).flex().flex_none().items_center().justify_center().rounded(4).border_1()
    .border_color(on ? t.accent : t.input).when(on, (el) => el.bg(t.accent))
    .when(on, (el) => el.child(div().text_size(11).text_color(t.accent_foreground).child("✓")));
}

// Types this panel can give a value (the rest are read-only), so an empty one can be added.
const EDITABLE = ["status", "select", "multi_select", "people", "checkbox", "rich_text", "number", "url", "email", "phone_number", "date"];
function isEmpty(p) {
  const v = p[p.type];
  if (p.type === "formula") return v?.[v.type] == null || v[v.type] === "";
  if (p.type === "rollup") return v?.type === "array" ? !v.array.length : v?.[v?.type] == null;
  return v == null || v === "" || v === false || (Array.isArray(v) && !v.length);
}

// Properties with a value, and empty ones added this time (state.added); the rest behind Add property.
function properties(ctx, e) {
  const { t, state } = ctx;
  state.added ??= new Set();
  const all = Object.entries(e.page.properties).filter(([name, p]) => p.type !== "title" && listedRank(name, p) < 0);
  // One being edited stays if it's emptied (its last option removed, say), while this panel is open.
  for (const [name, p] of all) if (state.open === `prop-${p.id}` || editing?.id === `prop-${p.id}`) state.added.add(name);
  const shown = all.filter(([name, p]) => !isEmpty(p) || state.added.has(name));
  const addable = all.filter(([name, p]) => isEmpty(p) && !state.added.has(name) && EDITABLE.includes(p.type));
  const add = ([name, p], cx) => {
    state.added.add(name);
    // Its own dropdown opens at once; text waits for a click on Empty.
    if (["status", "select", "multi_select", "people"].includes(p.type)) ctx.cx.timer.after(50, (cx) => { state.open = `prop-${p.id}`; cx.notify(); });
  };
  return v_flex().gap(2)
    .children(shown.map(([name, p]) => h_flex().gap(8).items_start()
      // A share of the column, so labels get room when it's wide and values keep theirs when it's narrow.
      .child(h_flex().w("35%").min_w(64).max_w(150).h(28).flex_none().items_center().child(div().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(name)))
      .child(div().flex_1().min_w(0).child(propValue(ctx, e, name, p)))))
    .when(addable.length > 0, (el) => el.child(h_flex().pt(6).child(picker(ctx, "add-property",
      h_flex().id("add-property-button").h(28).px(10).gap(6).items_center().rounded(6).border_1().border_color(t.input)
        .cursor_pointer().text_size(12.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).child("+ Add property"),
      () => addable.map(([name, p]) => ({ name, p, view: div().text_size(13).child(name) })),
      (o, cx) => add([o.name, o.p], cx)))));
}

// ---- Blocks ----

function findBlock(list, id) {
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return [list, i];
    const inner = list[i].children && findBlock(list[i].children, id);
    if (inner) return inner;
  }
  return null;
}

function saveBlockText(e, b, md, cx) {
  const body = b[b.type];
  const rich = b.type === "code" ? plainRich(md) : toRich(fromMd(md));
  if (!md.trim() && !b.children?.length) {
    const at = findBlock(e.blocks, b.id);
    if (at) at[0].splice(at[1], 1);
    return save(e, cx, () => notion(e.token, `blocks/${b.id}`, null, "DELETE"));
  }
  body.rich_text = rich.map((r) => ({ ...r, plain_text: r.text.content })); // shown until Notion answers
  save(e, cx, async () => {
    const next = await notion(e.token, `blocks/${b.id}`, { [b.type]: { rich_text: rich } }, "PATCH");
    Object.assign(b, next, { children: b.children });
  });
}

// One line of Markdown as a Notion block, its type from a leading shortcut ("# ", "- ", "[] " and so on).
export function mdBlock(md) {
  const [prefix, type] = SHORTCUTS.find(([p]) => md.startsWith(p)) ?? ["", "paragraph"];
  return { object: "block", type, [type]: { rich_text: toRich(fromMd(md.slice(prefix.length))) } };
}

function addBlock(e, md, cx) {
  if (!md.trim()) return;
  const block = mdBlock(md);
  const type = block.type;
  const placeholder = { ...block, id: `new-${Date.now()}` };
  placeholder[type].rich_text = placeholder[type].rich_text.map((r) => ({ ...r, plain_text: r.text.content }));
  e.blocks.push(placeholder);
  save(e, cx, async () => {
    const json = await notion(e.token, `blocks/${e.page.id}/children`, { children: [block] }, "PATCH");
    e.blocks.splice(e.blocks.indexOf(placeholder), 1, ...json.results);
  });
}

// A Notion file object's URL (uploaded files' URLs expire after an hour; the page's poll fetches fresh ones).
const fileUrl = (f) => f?.file?.url ?? f?.external?.url;
// image() only reads local files, so it's downloaded first. Keyed by the URL's path: signed URLs change on
// every fetch, but the path is stable for one uploaded file.
function picture(cx, url) {
  let path = url;
  try { path = new URL(url).host + new URL(url).pathname; } catch {}
  const file = cached(cx, url, `images/${path.replace(/[^\w.-]+/g, "_").slice(-150)}`);
  return file ? image(file).max_w_full().rounded(6) : null;
}

// The marker column, including a 4px inset that matches the text boxes' padding so a bullet lines up with paragraph text.
const MARKER_W = 16;
const GUTTER_W = 28; // the comment bubble's column, left of the line, and its gap
const HEADING = { heading_1: 18, heading_2: 16, heading_3: 14.5 };
// Markdown that renders differently from its own text.
const MARKUP = /[*_`~[\]<>\\]|https?:\/\//;

// ---- Local comments on lines ----
// A comment on a line of the task's text for the agent working on it, never posted to Notion: queued in its chat
// (shepherdr-chat's chat.comments, key -> [item]) as a task-comment, and kept in shared TASK_LOCAL (id -> { task,
// block, text (the line), resolved, replies: [{ id, key, text, at, mine }] }, the first reply the comment itself).
// The agent answers in <comment-reply id="task-<id>">, which shepherdr-chat's syncReplies adds to `replies`.
// Drawn with the Changes tab's own comment card and form (changes-shepherdr's comments.js, which it lends on
// globalThis.contextPanel): their buttons are drawn, not wired, so a press is placed by x (actionHit, formHit).
const TASK_LOCAL = "project-board.task-local";
const CHAT_QUEUE = "chat.comments";
const SEND = "Send to chat";
const changes = () => globalThis.contextPanel?.["changes-shepherdr"]; // null while that mod isn't loaded
let lineDraft = null; // the open form: { block, replying (thread id), editing (thread id), state }
const lineW = new Map(); // block id -> its comments' width, measured (the card and its hits need it)
let pressX = -1; // the last press on a card or form, from its left

// The chat queue key of the agent working on task `key`: the context panel's own agent; on the board's side panel,
// a live agent attached to it, else one in the board's space with the ID in its tab, pane or branch name (its
// drafting agent's tab included). Null: none.
function agentTab(ctx, key) {
  if (!ctx.task) return ctx.agent?.tab ?? ctx.tab ?? null;
  const all = spaces(), attached = shared(ATTACHED) ?? {};
  const settled = new Set(all.flatMap((s) => s.tabs).filter((tb) => tb.settled).map((tb) => tb.id));
  const tabs = all.find((s) => s.id === ctx.space)?.tabs ?? [];
  const live = panes().filter((p) => !settled.has(p.tab));
  const named = (p) => [tabs.find((tb) => tb.id === p.tab)?.name, p.name, p.title, p.branch].some((n) => TASK_ID.exec(n ?? "")?.[1].toUpperCase() === key);
  return (live.find((p) => attached[p.terminal] === key) ?? live.find((p) => attached[p.terminal] == null && named(p)))?.tab ?? null;
}

const threadsAll = () => shared(TASK_LOCAL) ?? {};
const setThread = (id, th) => { const { [id]: _old, ...rest } = threadsAll(); setShared(TASK_LOCAL, th ? { ...rest, [id]: th } : rest); };
const lineThreadsOf = (key, block) => Object.entries(threadsAll()).filter(([, th]) => th.task === key && th.block === block);
const queued = (tab, rid) => (shared(CHAT_QUEUE)?.[tab] ?? []).some((q) => q.id === `task-local:${rid}`);
const unqueue = (rids) => {
  const ids = new Set(rids.map((r) => `task-local:${r}`));
  setShared(CHAT_QUEUE, Object.fromEntries(Object.entries(shared(CHAT_QUEUE) ?? {}).map(([k, l]) => [k, l.filter((q) => !ids.has(q.id))])));
};

// A thread as comments.js draws a comment: the first reply its text, sent once the chat took it from the queue.
function asComment(id, th, tab) {
  const [first, ...rest] = th.replies;
  return { id, label: "Local comment", text: first?.text ?? "", at: first?.at, sent: !queued(tab, first?.id), resolved: Boolean(th.resolved),
    replies: rest.map((r) => ({ ...r, sent: !r.mine || !queued(tab, r.id) })) };
}

function openLineDraft(block, cx, { replying = null, editing = null, text = "" } = {}) {
  const ch = changes();
  if (!ch) return;
  const send = (text, cx) => lineDraft?.send?.(text, cx);
  if (!lineDraft?.state) lineDraft = { state: ch.commentDraft("Comment for the agent (stays out of Notion)", send, (cx) => cx.notify()) };
  Object.assign(lineDraft, { block, replying, editing });
  lineDraft.state.set_value(text);
  lineDraft.state.focus();
  cx.notify();
}
function closeLineDraft(cx) {
  if (!lineDraft) return;
  lineDraft.state.set_value("");
  Object.assign(lineDraft, { block: null, replying: null, editing: null });
  cx?.notify();
}

const linePrompt = (e, th, id, text, reply) => [
  `${reply ? "A reply in our local thread on" : "A local comment on"} a line of task ${e.key} (${e.task.url}):`,
  th.text.split("\n").map((l) => `> ${l}`).join("\n"),
  "This is only between us: don't post it to Notion. Change the task only if it asks you to.",
  `Answer in your reply as <comment-reply id="task-${id}">your answer</comment-reply>. My ${reply ? "reply" : "comment"}:`,
  text,
].join("\n");

// The form's text: a new thread on the line, a reply on one (both queued in the agent's chat; `submit`: Fix, sent
// at once), or an unsent comment's new text.
function sendLine(e, b, tab, text, cx, submit = false) {
  const { replying, editing } = lineDraft;
  const all = threadsAll();
  if (editing && all[editing]) {
    const th = all[editing], first = th.replies[0];
    setThread(editing, { ...th, replies: [{ ...first, text }, ...th.replies.slice(1)] });
    const prompt = linePrompt(e, th, editing, text, false);
    setShared(CHAT_QUEUE, Object.fromEntries(Object.entries(shared(CHAT_QUEUE) ?? {}).map(([k, l]) => [k,
      l.map((q) => (q.id === `task-local:${first.id}` ? { ...q, prompt } : q))])));
    return closeLineDraft(cx);
  }
  const reply = Boolean(replying && all[replying]);
  const id = reply ? replying : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const th = all[id] ?? { task: e.key, block: b.id, text: plain(b[b.type]?.rich_text), replies: [] };
  const rid = `${id}-${th.replies.length}`;
  setThread(id, { ...th, replies: [...th.replies, { id: rid, key: rid, text, at: Date.now(), mine: true }] });
  const q = shared(CHAT_QUEUE) ?? {};
  setShared(CHAT_QUEUE, { ...q, [tab]: [...(q[tab] ?? []), { id: `task-local:${rid}`, kind: "task-comment",
    label: `${e.key}: ${th.text.replace(/\s+/g, " ").slice(0, 60)}`, url: e.task.url, prompt: linePrompt(e, th, id, text, reply),
    ...(submit ? { submit: true } : {}) }] });
  closeLineDraft(cx);
}

// A line's threads as Changes draws comments, and the form (a reply's joined under its card).
function lineThreads(ctx, e, b, tab) {
  const { t } = ctx, ch = changes();
  if (!ch) return null;
  const threads = lineThreadsOf(e.key, b.id);
  const mine = lineDraft?.block === b.id;
  if (!threads.length && !mine) return null;
  const W = lineW.get(b.id) ?? 320;
  const zoom = Number(settings()?.zoom) || 1;
  const pressed = (el, id, onClick) => el.id(id).on_mouse_down("left", (ev) => { pressX = (ev.local_position?.x ?? -1) / zoom; })
    .on_click((_e, cx) => onClick(cx));
  const sendLabel = lineDraft?.editing ? "Save" : lineDraft?.replying ? "Reply" : SEND;
  if (mine) lineDraft.send = (text, cx) => sendLine(e, b, tab, text, cx);
  const form = (joined) => [
    ch.commentForm(t, { input: lineDraft.state, w: W, joined }),
    pressed(div(), `line-form-${b.id}`, (cx) => {
      const hit = ch.formHit(pressX, W, sendLabel), text = lineDraft.state.value().trim();
      if (hit === "cancel") closeLineDraft(cx);
      else if ((hit === "send" || hit === "fix") && text) sendLine(e, b, tab, text, cx, hit === "fix");
    }).child(ch.commentFormButtons(t, { where: joined ? "" : "Local: not posted to Notion", input: lineDraft.state, w: W, send: sendLabel, joined })),
  ];
  const items = threads.filter(([id]) => !(mine && lineDraft.editing === id)).flatMap(([id, th]) => {
    const c = asComment(id, th, tab), open = mine && lineDraft.replying === id;
    const card = pressed(div(), `line-card-${id}`, (cx) => {
      const which = ch.actionHit(c, pressX, W);
      if (which === "edit") openLineDraft(b.id, cx, { editing: id, text: c.text });
      else if (which === "reply") openLineDraft(b.id, cx, { replying: id });
      else if (which === "remove") { unqueue(th.replies.map((r) => r.id)); setThread(id, null); cx.notify(); }
      else if (which === "resolve") { setThread(id, { ...th, resolved: !th.resolved }); cx.notify(); }
      else if (which === "toggle") { ch.cardAction(null, c, "toggle"); cx.notify(); }
    }).child(ch.commentCard(t, c, { w: W, open }));
    return open ? [card, ...form(true)] : [card];
  });
  if (mine && !lineDraft.replying) items.push(...form(false));
  return v_flex().w_full().on_size_change((sz, cx) => {
    const w = Math.floor(sz.width / zoom);
    if (w !== lineW.get(b.id)) { lineW.set(b.id, w); cx.notify(); }
  }).children(items);
}

function blockView(ctx, e, b, number) {
  const { t, state } = ctx;
  const body = b[b.type] ?? {};
  let content;
  if (TEXT_BLOCKS.includes(b.type)) {
    const code = b.type === "code";
    const md = code ? plain(body.rich_text) : editableMd(body.rich_text);
    const text = md ?? plain(body.rich_text);
    const size = HEADING[b.type] ?? 13;
    // Plain text is a plain div: a markdown view costs far more to lay out and paint on every scroll frame,
    // so it's kept for text that has formatting or links.
    const shown = code || md == null || !MARKUP.test(text) ? div().text_color(t.foreground).child(text || " ")
      // A line starting "1. " or "- " is the block's own text, not a nested markdown list (which would indent it).
      : TextView.markdown(`md-${b.id}`, text.replace(/^(\s*)(\d+)([.)]) /gm, "$1$2\\$3 ").replace(/^(\s*)([-*+>#]) /gm, "$1\\$2 "))
        .text_size(size).line_height(lineHeight(size));
    content = editableText(ctx, e, `block-${b.id}`, b.id.startsWith("new-") ? null : md, shown, true,
      (v, cx) => saveBlockText(e, b, v, cx), code ? { size: 12, mono: true, bg: t.raised } : { size, bold: Boolean(HEADING[b.type]) });
  } else if (b.type === "divider") {
    content = div().flex_1().h(1).my(8).bg(t.border);
  } else if (b.type === "image" && fileUrl(body)) {
    content = picture(ctx.cx, fileUrl(body)) ?? muted(ctx.t, "Image").italic();
  } else if (b.type === "table_row") {
    content = h_flex().flex_1().gap(8).children(body.cells.map((c) => div().flex_1().min_w(0).text_size(12.5).child(plain(c))));
  } else {
    const label = { child_page: body.title, child_database: body.title, bookmark: body.url, embed: body.url, link_preview: body.url,
      image: "Image", file: body.name ?? "File", pdf: "PDF", video: "Video", equation: body.expression }[b.type];
    content = muted(t, label || b.type.replace(/_/g, " ")).italic();
  }
  // Bullets, numbers and checkboxes share one column width, so their text lines up, and nested items indent by
  // that column plus the gap, so a child's marker sits under its parent's text.
  const marker = b.type === "bulleted_list_item" ? div().w(MARKER_W).flex_none().pl(4).pt(4).text_color(t.muted).child("•")
    : b.type === "numbered_list_item" ? div().w(MARKER_W).flex_none().pl(4).pt(4).text_color(t.muted).child(`${number}.`)
    : b.type === "to_do" ? div().id(`check-${b.id}`).w(MARKER_W).pl(4).pt(5).flex_none().cursor_pointer()
      .on_click((_e, cx) => {
        body.checked = !body.checked;
        save(e, cx, () => notion(e.token, `blocks/${b.id}`, { to_do: { checked: body.checked } }, "PATCH"));
      }).child(checkbox(t, body.checked))
    : b.type === "callout" && body.icon?.emoji ? div().flex_none().pt(4).child(body.icon.emoji)
    : null;
  // A local comment for the task's agent: a bubble in the line's left gutter while it's hovered (or it has comments).
  // Looked up once per render: spaces() and panes() per block made a long task's render overrun its time limit.
  if (ctx.agentTabFor !== e.key) { ctx.agentTabFor = e.key; ctx.agentTab = changes() ? agentTab(ctx, e.key) : null; }
  const tab = TEXT_BLOCKS.includes(b.type) && !b.id.startsWith("new-") ? ctx.agentTab : null;
  const threads = tab ? lineThreadsOf(e.key, b.id).length : 0;
  const bubble = tab && div().id(`line-comment-${b.id}`).size(GUTTER_W - 6).mt(3).flex_none().flex().items_center().justify_center().rounded(5)
    .when(state.hoverLine === b.id || threads > 0, (el) => el.cursor_pointer().text_color(threads ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Comment for the agent (not posted to Notion)")
      .on_click((_e, cx) => { cx.stop_propagation(); openLineDraft(b.id, cx); })
      .child(svg(`mods/${MOD}/icons/message.svg`).size(13)));
  return v_flex().gap(2)
    .child(h_flex().gap(6).items_start()
      .when(Boolean(tab), (el) => el.id(`line-${b.id}`).on_hover((h, cx) => {
        if (h) state.hoverLine = b.id; else if (state.hoverLine === b.id) state.hoverLine = null;
        cx.notify();
      }))
      .when(Boolean(tab), (el) => el.child(bubble))
      // The line itself, beside the gutter (so a quote's border and a checked to-do's dimming leave the bubble be).
      .child(h_flex().flex_1().min_w(0).gap(6).items_start()
        .when(b.type === "quote", (el) => el.border_l(2).border_color(t.input).pl(8))
        .when(b.type === "callout", (el) => el.p(8).rounded(6).bg(t.raised))
        .when(Boolean(marker), (el) => el.child(marker))
        .when(b.type === "to_do" && body.checked, (el) => el.opacity(0.6))
        .child(content)))
    .when(Boolean(tab), (el) => el.child(div().pl(GUTTER_W).child(lineThreads(ctx, e, b, tab) ?? div())))
    .when(Boolean(b.children?.length), (el) => el.child(div().pl(MARKER_W + 6).child(blocksView(ctx, e, b.children))));
}

function blockViews(ctx, e, list) {
  let n = 0;
  return list.map((b) => {
    n = b.type === "numbered_list_item" ? n + 1 : 0;
    return blockView(ctx, e, b, n);
  });
}
const blocksView = (ctx, e, list) => v_flex().gap(4).children(blockViews(ctx, e, list));

// Narrow, one column; split, the title and properties on the left, the description and comments on the right.
function page(ctx, e) {
  const { t } = ctx;
  const body = () => v_flex().gap(14).px(4).pb(20)
    .child(blocksView(ctx, e, e.blocks))
    .child(editableText(ctx, e, "block-new", "", div().text_color(t.dim).child("Add text (# heading, - list, [] to-do)"), true,
      (v, cx) => addBlock(e, v, cx)))
    .child(comments(ctx, e));
  // ctx.flat (the board's side panel): a list of parts, each top-level block its own, for its scroll area to reveal
  // one (scroll_to_item only reaches its direct children): the head, the blocks, then the rest.
  if (ctx.flat) return [
    v_flex().gap(14).px(4).pb(14).child(title(ctx, e))
      .when(Boolean(e.error), (el) => el.child(msg(t, e.error, t.blocked)))
      .child(properties(ctx, e)).child(relationLists(ctx, e)).child(div().h(1).bg(t.border)),
    ...blockViews(ctx, e, e.blocks).map((el) => div().px(4).pb(4).child(el)),
    v_flex().gap(14).px(4).pt(10).pb(20)
      .child(editableText(ctx, e, "block-new", "", div().text_color(t.dim).child("Add text (# heading, - list, [] to-do)"), true,
        (v, cx) => addBlock(e, v, cx)))
      .child(comments(ctx, e))
      .when(e.saving > 0 || e.busy, (el) => el.child(spinning(t, e.saving ? "Saving…" : "Refreshing…"))),
  ];
  const split = ctx.split && ctx.detail("page", body);
  return v_flex().gap(14).px(4).pb(20)
    .child(title(ctx, e))
    .when(Boolean(e.error), (el) => el.child(msg(t, e.error, t.blocked)))
    .child(properties(ctx, e))
    .child(relationLists(ctx, e))
    .when(!split, (el) => el.child(div().h(1).bg(t.border)).child(body().px(0).pb(0)))
    .when(e.saving > 0 || e.busy, (el) => el.child(spinning(t, e.saving ? "Saving…" : "Refreshing…")));
}

// ---- Comments ----

const commentTime = (s) => dateText({ start: isoLocal(s) });

// Opens the comment box (an event handler's job: its state can't be made in render).
function openComposer(ctx, e, cx) {
  if (editing) editing.state.blur();
  const state = TextareaState.new({ placeholder: "Add a comment…" });
  state.set_auto_grow(2, 12);
  // Clicking away closes an empty box; one with text stays open until it's posted.
  state.on("blur", (_e, cx) => {
    if (composer?.state !== state || state.value().trim()) return;
    closeComposer();
    cx.notify();
  });
  // "@name" being typed (not inside a mention already made) opens the people menu.
  state.on("change", (_e, cx) => {
    if (composer?.state !== state) return;
    const at = state.selected_range().end;
    const m = /(^|\s)@([^\s@]*)$/.exec(state.value().slice(0, at));
    const start = m && at - m[2].length - 1;
    const inToken = m && state.tokens().some((t) => t.range.start <= start && t.range.end > start);
    composer.mention = m && !inToken ? { start, end: at, query: m[2].toLowerCase(), sel: 0 } : null;
    cx.notify();
  });
  loadUsers(cx, e.token);
  // Cmd+Enter posts and Esc cancels, as bindings in a key context around the box (the Textarea keeps Enter).
  // With the people menu open, ↑ ↓ move, Enter or Tab picks and Esc closes it (bound later, so they win).
  if (!keysBound) keysBound = cx.bind_keys([
    { keystroke: "cmd-enter", action: "project_board_comment_post", context: "ProjectBoardComment > Input" },
    { keystroke: "ctrl-enter", action: "project_board_comment_post", context: "ProjectBoardComment > Input" },
    { keystroke: "escape", action: "project_board_comment_cancel", context: "ProjectBoardComment > Input" },
    { keystroke: "up", action: "project_board_mention_up", context: "ProjectBoardMention > Input" },
    { keystroke: "down", action: "project_board_mention_down", context: "ProjectBoardMention > Input" },
    { keystroke: "enter", action: "project_board_mention_pick", context: "ProjectBoardMention > Input" },
    { keystroke: "tab", action: "project_board_mention_pick", context: "ProjectBoardMention > Input" },
    { keystroke: "escape", action: "project_board_mention_close", context: "ProjectBoardMention > Input" },
  ]) > 0;
  composer = { key: e.key, state, mention: null };
  state.focus();
  ctx.scrollToEnd?.(); // the opened box is taller; bring all of it into view
  cx.notify();
}

let keysBound = false;

function closeComposer() {
  const state = composer?.state;
  composer = null;
  if (state) Promise.resolve().then(() => state.release());
}

// Posts the box's text as a reply to the latest thread, or a new comment, under the name of whoever connected
// Notion (display_name "user"; without it Notion shows the connection's name). The comment shows at once, with a
// spinner for an avatar until Notion has it; a failed one stays, marked, with Retry and Discard.
function postComment(e, cx) {
  if (!composer?.state.value().trim()) return;
  const rich = commentRich(composer.state.content());
  closeComposer();
  const pending = { id: `pending-${Date.now()}`, pending: true, created_time: new Date().toISOString(), created_by: { id: e.me }, rich_text: rich };
  e.comments.push(pending);
  send(e, pending, rich.map(({ plain_text, ...r }) => r), cx);
}

// The box's content as Notion rich text (with plain_text, for showing it pending): its text as Markdown, and its
// people pills as user mentions.
export function commentRich({ text, tokens }) {
  const parts = [];
  let at = 0;
  for (const { range, token } of [...tokens].sort((a, b) => a.range.start - b.range.start)) {
    parts.push(text.slice(at, range.start), token);
    at = range.end;
  }
  parts.push(text.slice(at));
  parts[0] = parts[0].trimStart();
  parts[parts.length - 1] = parts.at(-1).trimEnd();
  return parts.flatMap((p) => typeof p === "string" ? toRich(fromMd(p)).map((r) => ({ ...r, plain_text: r.text.content }))
    : p.id.startsWith("user:") ? [{ type: "mention", mention: { type: "user", user: { id: p.id.slice(5) } }, plain_text: p.text }]
    : toRich(fromMd(p.text)).map((r) => ({ ...r, plain_text: r.text.content })));
}

// The people matching the "@query" being typed.
const mentionMatches = (m) => (users ?? []).filter((u) => !m.query || u.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(m.query))
  || u.name.toLowerCase().startsWith(m.query)).slice(0, 6);

// Replaces the "@query" with a pill for the person, then a space.
function pickMention(u, cx) {
  const { state, mention: m } = composer;
  state.set_selected_range({ start: m.start, end: m.end });
  state.replace_with_token({ id: `user:${u.id}`, text: `@${u.name}`, label: u.name });
  state.replace(" ");
  composer.mention = null;
  cx.notify();
}

function send(e, pending, rich, cx) {
  pending.error = null;
  cx.notify();
  const last = e.comments.filter((c) => !c.pending).at(-1);
  cx.spawn(async (cx) => {
    try {
      const posted = await notion(e.token, "comments", {
        ...(last ? { discussion_id: last.discussion_id } : { parent: { page_id: e.page.id } }),
        rich_text: rich,
        display_name: { type: "user" },
      });
      e.comments.splice(e.comments.indexOf(pending), 1, posted);
    } catch (err) {
      pending.error = String(err?.message ?? err);
    }
    cx.notify();
  });
}

// The page's comments, oldest first, then the comment box.
function comments(ctx, e) {
  const { t } = ctx;
  if (e.comments.length) loadUsers(ctx.cx, e.token);
  const author = (c) => {
    const name = c.display_name?.resolved_name;
    return users?.find((u) => (name ? u.name === name : u.id === c.created_by?.id)) ?? { id: c.created_by?.id, name: name ?? "Someone" };
  };
  const link = (id, label, action) => div().id(id).cursor_pointer().text_color(t.foreground).hover((s) => s.opacity(0.8)).on_click(action).child(label);
  const comment = (c) => {
    const who = c.pending ? users?.find((u) => u.id === e.me) ?? { id: e.me, name: "You" } : author(c);
    const head = !c.pending ? person(ctx, who, 18)
      : h_flex().gap(6).items_center().flex_none()
        .child(c.error ? div().size(18).flex().items_center().justify_center().rounded_full().bg(t.blocked).text_size(11).text_color(t.background).child("!")
          : svg("mods/workspace-chrome/spinner.svg").size(18).text_color(t.muted).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 }))
        .child(div().text_size(13).text_color(t.foreground).child(who.name));
    return v_flex().gap(2)
      .child(h_flex().gap(8).items_center().child(head)
        .child(div().text_size(12).text_color(t.dim).child(c.pending && !c.error ? "Posting…" : commentTime(c.created_time))))
      .child(div().pl(24).when(c.pending, (el) => el.opacity(0.6))
        .child(TextView.markdown(`comment-${c.id}`, editableMd(c.rich_text) ?? plain(c.rich_text)).text_size(13))
        .children((c.attachments ?? []).filter((a) => a.category === "image" && fileUrl(a)).map((a) => picture(ctx.cx, fileUrl(a))).filter(Boolean).map((p) => div().pt(4).child(p))))
      .when(Boolean(c.error), (el) => el.child(h_flex().pl(24).gap(10).text_size(12).text_color(t.blocked)
        .child(div().flex_1().min_w(0).child(`Couldn't post: ${c.error}`))
        .child(link(`retry-${c.id}`, "Retry", (_e, cx) => send(e, c, c.rich_text.map(({ plain_text, ...r }) => r), cx)))
        .child(link(`discard-${c.id}`, "Discard", (_e, cx) => { e.comments.splice(e.comments.indexOf(c), 1); cx.notify(); }))));
  };
  const c = composer?.key === e.key ? composer : null;
  const button = (id, primary, action) => h_flex().id(id).h(28).px(10).gap(6).items_center().rounded(6).text_size(12.5)
    .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
    .when(!primary, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .cursor_pointer().on_click(action);
  const m = c?.mention;
  const found = m ? mentionMatches(m) : [];
  if (m) m.sel = Math.min(m.sel, Math.max(0, found.length - 1));
  const move = (d) => (_e, cx) => { m.sel = (m.sel + d + found.length) % found.length; cx.notify(); };
  const field = c && Textarea.new(c.state).w_full().text_size(13).line_height(lineHeight(13))
    .token((tok) => !tok.token.id.startsWith("user:") ? null
      : div().px(3).rounded(4).text_size(13).font_medium().text_color(t.accent).bg(tok.selected ? t.raised : t.hover)
        .child(tok.token.text));
  const box = c
    ? v_flex().gap(6).p(8).rounded(8).border_1().border_color(t.input).bg(t.background)
      .child(div().key_context("ProjectBoardComment")
        .on_action("project_board_comment_post", (_e, cx) => postComment(e, cx))
        .on_action("project_board_comment_cancel", (_e, cx) => { closeComposer(); cx.notify(); })
        .child(!found.length ? field : div().key_context("ProjectBoardMention")
          .on_action("project_board_mention_up", move(-1))
          .on_action("project_board_mention_down", move(1))
          .on_action("project_board_mention_pick", (_e, cx) => pickMention(found[m.sel], cx))
          .on_action("project_board_mention_close", (_e, cx) => { c.mention = null; cx.notify(); })
          .child(field)))
      .when(found.length > 0, (el) => el.child(v_flex().py(2).border_t_1().border_color(t.border)
        .children(found.map((u, i) => h_flex().id(`mention-${u.id}`).px(6).py(4).rounded(6).cursor_pointer()
          .when(i === m.sel, (r) => r.bg(t.hover)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => pickMention(u, cx)).child(person(ctx, u, 18))))))
      .child(h_flex().gap(6).items_center().justify_end()
        .child(button("comment-cancel", false, (_e, cx) => { closeComposer(); cx.notify(); }).child("Cancel"))
        .child(div().text_size(11.5).text_color(t.dim).child("⌘↩"))
        .child(button("comment-post", true, (_e, cx) => postComment(e, cx)).child("Comment")))
    : h_flex().id("comment-open").h(36).px(10).items_center().rounded(8).border_1().border_color(t.border).cursor_text()
      .text_size(13).text_color(t.dim).hover((s) => s.border_color(t.input))
      .on_click((_e, cx) => openComposer(ctx, e, cx)).child("Add a comment…");
  return v_flex().gap(12)
    .child(div().h(1).bg(t.border))
    .child(div().text_size(13).font_semibold().text_color(t.dim).child(e.comments.length ? `Comments (${e.comments.length})` : "Comments"))
    .when(Boolean(e.commentsError), (el) => el.child(msg(t, `Couldn't load comments: ${e.commentsError}`, t.blocked)))
    .children(e.comments.map(comment))
    .when(!e.commentsError, (el) => el.child(box));
}

// ---- Create and attach ----

// As github-pr's: an icon (icons/<name>.svg) and a label.
const smallButton = (t, id, icon, label, onClick) => h_flex().id(id).h(26).px(8).gap(6).flex_none().items_center().rounded(6).border_1().border_color(t.border)
  .text_size(12).when(Boolean(onClick), (el) => el.cursor_pointer().text_color(t.foreground).hover((s) => s.bg(t.hover)).on_click(onClick))
  .when(!onClick, (el) => el.text_color(t.dim)).child(svg(`mods/${MOD}/icons/${icon}.svg`).size(13).flex_none()).child(label);

// Create New (with no task), Attach Existing, and Detach (with one), as the PR tab has them.
function actions(ctx, has) {
  const { t, state } = ctx;
  const terminal = ctx.agent?.terminal;
  if (!terminal) return div();
  const tab = ctx.tab ?? ctx.agent?.tab;
  const space = spaces().find((s) => s.tabs.some((tb) => tb.id === tab))?.id;
  return v_flex().gap(4).px(4).pt(has ? 0 : 12)
    .child(h_flex().gap(6).items_center()
      .when(!has, (el) => el.child(smallButton(t, "task-create", "plus", state.creating ? "Creating…" : "Create New", state.creating ? null : (_e, cx) => {
        const pane = panes().find((p) => p.terminal === terminal);
        const title = pane?.title || spaces().flatMap((s) => s.tabs).find((tb) => tb.id === tab)?.name || "Untitled";
        state.creating = true;
        state.taskError = null;
        cx.spawn(async (cx) => {
          try { await createTask(terminal, space, title); } catch (err) { state.taskError = String(err?.message ?? err); }
          state.creating = false;
          cx.notify();
        });
        cx.notify();
      })))
      .child(smallButton(t, "task-attach", "link", "Attach Existing", (_e, cx) => {
        openOverlay({ mod: MOD, kind: "dialog", width: 480, height: 520, props: { variant: "attach", terminal, space } });
        cx.notify();
      }))
      .when(has, (el) => el.child(smallButton(t, "task-detach", "unlink", "Detach from agent", (_e, cx) => { attach(terminal, ""); cx.notify(); }))))
    .when(Boolean(state.taskError), (el) => el.child(msg(t, state.taskError, t.blocked)));
}

export const ADDED_KEY = "project-board.added"; // space -> [task key]: added by hand, shown whatever their status or assignee
// .<space>: [{ task, at, by: "hand" | "filter" }], newest first: cards taken off the board, for the add panel's list.
export const HISTORY_KEY = "project-board.history";
export const historyOf = (space) => shared(`${HISTORY_KEY}.${space}`) ?? [];
export function rememberRemoved(space, tasks, by) {
  if (!tasks.length) return;
  const keys = new Set(tasks.map((task) => task.key));
  setShared(`${HISTORY_KEY}.${space}`, [...tasks.map((task) => ({ task, at: Date.now(), by })),
    ...historyOf(space).filter((e) => !keys.has(e.task.key))].slice(0, 100));
}
// Puts a task on space's board (taking it off the removed list and the history) and reloads the board.
export function addToBoard(space, key) {
  const added = shared(ADDED_KEY) ?? {};
  if (!(added[space] ?? []).includes(key)) setShared(ADDED_KEY, { ...added, [space]: [...(added[space] ?? []), key] });
  const { [key]: wasRemoved, ...removed } = shared(`project-board.removed.${space}`) ?? {}; // main.js's REMOVED_KEY, per space
  if (wasRemoved) setShared(`project-board.removed.${space}`, removed);
  if (historyOf(space).some((e) => e.task.key === key)) setShared(`${HISTORY_KEY}.${space}`, historyOf(space).filter((e) => e.task.key !== key));
  setShared(REV_KEY, Date.now());
}

// The attach dialog (props { variant: "attach", terminal, space }): your Queued tasks, or as you type, every task
// whose title matches (searched in Notion); an ID typed in full (OI-42) can be attached even when it isn't listed.
export class AttachDialog {
  init(cx) {
    this.tasks = null;
    this.error = null;
    this.seq = 0;
    this.filter = InputState.new({ placeholder: "Search all tasks, or type a task ID (OI-42)" });
    this.filter.on("change", (_e, cx) => this.search(cx, 250));
    this.filter.focus();
    if (!checking()) this.search(cx, 0);
  }

  // Loads the list for the filter's text after a pause; a newer keystroke drops an older search.
  search(cx, delay) {
    const seq = ++this.seq;
    const text = this.filter.value().trim();
    cx.notify();
    cx.spawn(async (cx) => {
      if (delay) await cx.sleep(delay);
      if (seq !== this.seq) return;
      let tasks, error = null;
      try {
        const config = (await configsFor(props().space))[0];
        tasks = config ? await provider.search(config, text) : [];
      } catch (err) { tasks = []; error = String(err?.message ?? err); }
      if (seq !== this.seq) return;
      this.tasks = tasks;
      this.error = error;
      cx.notify();
    });
  }

  render() {
    const t = theme();
    const p = props();
    const f = this.filter.value().trim();
    const pick = (key) => () => { attach(p.terminal, key); closeOverlay(p.overlay); };
    const tasks = this.tasks ?? [];
    const typed = TASK_ID.exec(f)?.[1]?.toUpperCase();
    const row = (id, key, title, onClick) => h_flex().id(id).h(32).px(8).gap(8).items_center().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(onClick)
      .child(div().flex_none().w(60).text_size(12).text_color(t.dim).child(key))
      .child(div().flex_1().min_w(0).truncate().child(title));
    return v_flex().id("attach").size_full().bg(t.popover).text_color(t.foreground).text_size(13)
      .child(v_flex().px(18).pt(16).pb(10).gap(3).flex_none()
        .child(div().text_size(15).child("Attach a task"))
        .child(div().text_size(12).text_color(t.muted).child("It shows in this agent's panel, whatever its names.")))
      .child(div().px(14).flex_none().child(Input.new(this.filter).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12.5)))
      .child(v_flex().id("attach-tasks").flex_1().min_h(0).mx(10).mt(6).gap(1).overflow_y_scrollbar()
        .when(Boolean(typed) && !tasks.some((task) => task.key === typed), (el) => el.child(row("attach-typed", typed, `Attach ${typed}`, pick(typed))))
        .when(!this.tasks, (el) => el.child(spinning(t, "Loading tasks…")))
        .when(Boolean(this.tasks) && !tasks.length && !typed, (el) => el.child(msg(t, f ? "No tasks match" : "No queued tasks")))
        .children(tasks.map((task, i) => row(`attach-${i}`, task.key, task.title, pick(task.key)))))
      .when(Boolean(this.error), (el) => el.child(div().px(18).pt(6).text_size(12).text_color(t.blocked).child(this.error)))
      .child(h_flex().px(18).py(12).flex_none().justify_end().border_t_1().border_color(t.border)
        .child(div().id("attach-cancel").h(28).px(12).flex().items_center().rounded(7).text_size(12.8).cursor_pointer()
          .border_1().border_color(t.border).hover((s) => s.bg(t.hover)).on_click(() => closeOverlay(p.overlay)).child("Cancel")));
  }
}

// ---- Registration ----

const register = {
  title: (ctx) => found(ctx, false)?.key ?? null,
  // While the first answer is coming, a spinner where the card will be.
  header: (ctx) => (found(ctx, false) && (!load(ctx, false) || load(ctx, false).task) ? "Task" : null),
  summary: (ctx) => {
    const f = found(ctx, false);
    const e = load(ctx, false);
    return e?.task ? card(ctx, e) : f && !e ? spinning(ctx.t, `Loading ${f.key}…`) : null;
  },
  render: (ctx) => {
    const { t } = ctx;
    const f = found(ctx);
    if (!f) return v_flex().child(msg(t, "No task: create one, attach one, or name the tab or branch after one (OI-42, say)")).child(actions(ctx, false));
    // A sub-task opened in this view: a way back instead of the agent's attach buttons.
    const sub = f.key !== found(ctx, false).key;
    const below = sub ? div() : actions(ctx, true);
    // The board's side panel shows crumbs in its own heading.
    const back = sub && !ctx.flat ? div().px(4).pb(10).child(crumbs(ctx)) : div();
    const e = load(ctx);
    if (!e) return v_flex().child(back).child(spinning(t, `Loading ${f.key}…`));
    if (e.missing) return v_flex().child(back).child(msg(t, `${f.key} isn't in any project board's databases`)).child(below);
    if (!e.page) return v_flex().child(back).child(msg(t, e.error ?? "Couldn't load the task", t.blocked)).child(below);
    return ctx.flat ? [back, ...page(ctx, e), below] : v_flex().child(back).child(page(ctx, e)).child(below);
  },
};
(globalThis.contextPanel ??= {})[MOD] = register;
// The task's page is fetched again on its next render (a draft's agent changed it).
export const staleTask = (key) => { const e = entries.get(key); if (e) e.at = 0; };
export const taskPage = register.render;
// The key a view with state shows, base unless a sub-task was opened in it.
export const shownKey = (state, base) => (state.nav?.base === base && state.nav.stack.at(-1)) || base;
// What the side panel's page shows of task key, and whether it's due a refetch: re-rendered when this changes.
export const taskSig = (key) => {
  const e = entries.get(key);
  return JSON.stringify([e?.at, Boolean(e?.busy), e?.saving, e?.error, e && Date.now() - e.at > POLL, shared(TASK_LOCAL), shared(CHAT_QUEUE), shared(ATTACHED)]);
}; // the board's side panel: ctx with task (key) and space

// Run under `herdr-app check`.
export function check() {
  const rich = (text, a = {}, link = null) => ({ type: "text", plain_text: text, text: { content: text, link: link && { url: link } }, annotations: { color: "default", ...a } });
  const md = editableMd([rich("a "), rich("b", { bold: true }), rich(" c", { italic: true }), rich("d", { code: true }), rich("e", {}, "https://x")]);
  if (md !== "a **b*** c*`d`[e](https://x)") throw new Error(`panel toMd is wrong: ${md}`);
  if (editableMd([rich("x", { color: "red" })]) !== null || editableMd([{ type: "mention", plain_text: "@x", annotations: {} }]) !== null) throw new Error("panel editableMd should refuse");
  const cr = commentRich({ text: " hi @Ann **x** ", tokens: [{ range: { start: 4, end: 8 }, token: { id: "user:u1", text: "@Ann" } }] });
  if (JSON.stringify(cr.map((r) => r.type === "mention" ? r.mention.user.id : r.plain_text)) !== '["hi ","u1"," ","x"]') throw new Error("panel commentRich is wrong");
  if (editableMd([rich("2 * 3")]) !== "2 * 3") throw new Error("a lone * should edit as itself");
  if (JSON.stringify(fromMd("a * b").map((r) => r.text)) !== '["a * b"]') throw new Error("panel fromMd swallowed a lone *");
  if (toRich(fromMd("x".repeat(4500))).length !== 3) throw new Error("panel toRich doesn't split");
  if (dateText({ start: "2026-08-09T21:05:00.000+01:00" }) !== "Aug 9, 2026 9:05 PM" || dateText({ start: "2026-01-02" }) !== "Jan 2, 2026") throw new Error("panel dateText is wrong");
  if (parseTime("9:23 am") !== "09:23" || parseTime("12:00 AM") !== "00:00" || parseTime("21:05") !== "21:05" || parseTime("25:00") !== null) throw new Error("panel parseTime is wrong");
}
