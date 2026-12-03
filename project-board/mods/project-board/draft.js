// Draft cards: board cards with a title and description that belong to no project tool yet (the board's card
// tool, C). Opened in the side panel, Create in Notion starts a conversion chat there: a headless Claude Code
// session (`claude -p`, one run per turn, resumed by session id), so it's no agent and isn't in the agents list.
// It grills you about gaps, contradictions and ambiguities, then proposes the task's fields for the space's first
// Notion database as a ```task block; Create task makes the page and the draft card becomes the task's card.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Textarea, TextareaState, TextView } from "gpui-base";
import { exec, setShared, shared, spaces } from "herdr";
import { keyOf, notion, readToken } from "./providers/notion.js";
import { configsFor, mdBlock, plainRich } from "./panel.js";

export const DRAFTS = "project-board.drafts"; // key -> { space, title, body, chat?: { session, cwd, messages: [{ role, text }], proposal? } }
export const isDraft = (k) => k.startsWith("draft-");
const drafts = () => shared(DRAFTS) ?? {};
const update = (key, patch) => drafts()[key] && setShared(DRAFTS, { ...drafts(), [key]: { ...drafts()[key], ...patch } });
const setChat = (key, patch) => update(key, { chat: { ...drafts()[key]?.chat, ...patch } });

// A space's drafts as board tasks (the provider task shape, with draft: true).
export const draftTasks = (space) => Object.entries(drafts()).filter(([, d]) => d.space === space)
  .map(([key, d]) => ({ id: key, key, title: d.title || "Untitled", icon: null, status: null, rank: [9, 0], people: [], blockedBy: [], url: "", draft: true }));

export function addDraft(space) {
  const key = `draft-${Date.now().toString(36)}`;
  setShared(DRAFTS, { ...drafts(), [key]: { space, title: "", body: "" } });
  return key;
}

export function removeDrafts(keys) {
  const all = { ...drafts() };
  for (const k of keys) delete all[k];
  setShared(DRAFTS, all);
}

// ---- Editing (states are made in event handlers, so the side panel's opener calls this) ----

const states = new Map(); // draft key -> { title, body, reply }
const busy = new Map(); // draft key -> "thinking" | "creating", while a turn or the page creation runs
const errors = new Map(); // draft key -> the last turn's or creation's error

export function openDraft(key, cx) {
  // Bound after the Textarea's own keys, so Enter sends; Shift+Enter still makes a new line.
  if (!keysBound) keysBound = cx.bind_keys([
    { keystroke: "enter", action: "project_board_draft_send", context: "ProjectBoardDraft > Input" },
  ]) > 0;
  if (states.has(key)) return;
  const d = drafts()[key] ?? {};
  const title = InputState.new({ value: d.title ?? "", placeholder: "Title" });
  const body = TextareaState.new({ value: d.body ?? "", placeholder: "Description: what, why, anything you know" });
  body.set_auto_grow(4, 20);
  const reply = TextareaState.new({ placeholder: "Answer… (Enter sends, Shift+Enter for a new line)" });
  reply.set_auto_grow(2, 10);
  // Saved when each loses focus, and when conversion starts.
  title.on("blur", () => update(key, { title: title.value().trim() }));
  body.on("blur", () => update(key, { body: body.value() }));
  states.set(key, { title, body, reply });
  cx.timer.after(0, () => title.focus()); // once the field has rendered: focusing it before leaves it dead
}

// ---- The conversion agent ----

const FIELD_TYPES = ["rich_text", "number", "select", "status", "multi_select", "people", "checkbox", "url", "email", "phone_number", "date"];

const SYSTEM = `You turn a rough project board card into a complete task in a Notion database, through a chat in a narrow side panel.
Grill the user: find missing details, contradictions and ambiguities in the title and description, and ask about them, a few focused numbered questions at a time, most important first. Infer what you can (from the description, and the repository in your working directory, which you may read) rather than asking. Keep replies short.
When nothing important is left open, reply with a one-line summary and then a fenced block tagged task:
\`\`\`task
{"title": "...", "properties": {"<field>": <value>}, "body": "<Markdown: context, what to do, acceptance criteria>"}
\`\`\`
Values: text, url, email and phone as strings; number as a number; select and status as one option name; multi_select and people as arrays of names; checkbox true or false; date as YYYY-MM-DD. Use only the fields and options listed; leave a field out rather than guess. The body is one Markdown line per paragraph, heading ("## "), bullet ("- ") or to-do ("[] "). If the user asks for changes afterwards, send the whole block again.`;

// The space's first Notion database: its fields, and the workspace's people.
async function target(space) {
  const config = (await configsFor(space)).find((c) => c.projects?.length);
  if (!config) throw new Error("No project board set up with a Notion database");
  const token = await readToken(config);
  const source = config.projects[0];
  const [{ properties: schema }, users] = await Promise.all([notion(token, `data_sources/${source}`), notion(token, "users?page_size=100")]);
  return { config, token, source, schema, people: users.results.filter((u) => u.type === "person") };
}

export function describeFields(schema, people) {
  return Object.entries(schema).filter(([, p]) => FIELD_TYPES.includes(p.type)).map(([name, p]) => {
    const opts = p[p.type]?.options?.map((o) => JSON.stringify(o.name)) ?? [];
    const pick = p.type === "people" ? `any of ${people.map((u) => JSON.stringify(u.name)).join(", ")}`
      : opts.length ? `${p.type === "multi_select" ? "any" : "one"} of ${opts.join(", ")}` : "";
    return `- ${name} (${p.type})${pick ? `: ${pick}` : ""}`;
  }).join("\n");
}

// The last ```task block in a reply, parsed, and the reply without it.
export function splitProposal(text) {
  const blocks = [...text.matchAll(/```task\s*\n([\s\S]*?)```/g)];
  const last = blocks.at(-1);
  if (!last) return { text, proposal: null };
  try {
    return { text: text.replace(last[0], "").trim(), proposal: JSON.parse(last[1]) };
  } catch {
    return { text, proposal: null };
  }
}

const uuid = () => "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => ((c === "x" ? 0 : 8) + Math.floor(Math.random() * (c === "x" ? 16 : 4))).toString(16));

// Starts the conversion (once per draft): the first turn hands the agent the card and the database's fields.
export function startConversion(key, cx) {
  const st = states.get(key);
  if (st) update(key, { title: st.title.value().trim(), body: st.body.value() });
  const d = drafts()[key];
  if (!d || d.chat || busy.has(key)) return;
  const space = spaces().find((s) => s.id === d.space);
  setChat(key, { session: uuid(), cwd: shared("space.dirs")?.[d.space] || space?.folder, messages: [] });
  busy.set(key, "thinking");
  cx.spawn(async (cx) => {
    try {
      const { schema, people } = await target(d.space);
      const first = `Card title: ${d.title || "(none)"}\n\nCard description:\n${d.body || "(none)"}\n\nThe database's fields:\n${describeFields(schema, people)}\n\nToday is ${new Date().toISOString().slice(0, 10)}.`;
      await turn(key, first, true, cx);
    } catch (e) {
      busy.delete(key);
      errors.set(key, String(e?.message ?? e));
      cx.notify();
    }
  });
}

// One message to the agent and its reply. The first turn's message isn't shown (the card above says it all).
async function turn(key, text, first, cx) {
  const chat = drafts()[key]?.chat;
  if (!chat) return;
  busy.set(key, "thinking");
  errors.delete(key);
  if (!first) setChat(key, { messages: [...chat.messages, { role: "user", text }] });
  cx.notify();
  try {
    const args = ["-p", text, "--tools", "Read,Grep,Glob", "--output-format", "json", "--strict-mcp-config",
      "--append-system-prompt", SYSTEM, ...(first ? ["--session-id", chat.session] : ["--resume", chat.session])];
    // ponytail: claude from its usual install folders; add a setting if it lives elsewhere
    const r = await exec("/bin/sh", ["-c", 'PATH="$HOME/.local/bin:$HOME/.claude/local:/opt/homebrew/bin:/usr/local/bin:$PATH" exec claude "$@"', "claude", ...args],
      { cwd: chat.cwd, timeout: 600_000 });
    const out = JSON.parse(r.stdout || "{}");
    if (r.code !== 0 || out.is_error || out.result == null) throw new Error(out.result || r.stderr.trim().split("\n").pop() || `claude exited ${r.code}`);
    const { text: reply, proposal } = splitProposal(out.result);
    const now = drafts()[key]?.chat;
    if (now) setChat(key, { messages: [...now.messages, { role: "assistant", text: reply }], ...(proposal ? { proposal } : {}) });
  } catch (e) {
    errors.set(key, String(e?.message ?? e));
  }
  busy.delete(key);
  cx.notify();
}

function send(key, cx) {
  const st = states.get(key);
  const text = st?.reply.value().trim();
  if (!text || busy.has(key)) return;
  st.reply.set_value("");
  turn(key, text, false, cx);
}

// A value the agent proposed, as the Notion property value for the field's type; null if it doesn't fit.
export function propValue(p, v, people) {
  const list = (Array.isArray(v) ? v : [v]).map(String);
  switch (p?.type) {
    case "rich_text": return { rich_text: plainRich(String(v)) };
    case "number": return Number.isFinite(Number(v)) ? { number: Number(v) } : null;
    case "select": case "status": return { [p.type]: { name: String(v) } };
    case "multi_select": return { multi_select: list.map((name) => ({ name })) };
    case "people": {
      const ids = list.map((n) => people.find((u) => u.name?.toLowerCase() === n.toLowerCase())?.id).filter(Boolean);
      return ids.length ? { people: ids.map((id) => ({ id })) } : null;
    }
    case "checkbox": return { checkbox: Boolean(v) };
    case "url": case "email": case "phone_number": return { [p.type]: String(v) };
    case "date": return /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? { date: { start: String(v) } } : null;
    default: return null;
  }
}

// Creates the Notion page from the proposal (assigned to whoever connected Notion unless it names people), then
// the draft goes; created(newKey, cx) moves its card over to the task.
function create(key, created, cx) {
  const d = drafts()[key];
  const p = d?.chat?.proposal;
  if (!p || busy.has(key)) return;
  busy.set(key, "creating");
  errors.delete(key);
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const { config, token, source, schema, people } = await target(d.space);
      const titleName = Object.keys(schema).find((k) => schema[k].type === "title");
      const properties = { [titleName]: { title: plainRich(p.title || d.title) } };
      for (const [name, v] of Object.entries(p.properties ?? {})) {
        const value = schema[name] && propValue(schema[name], v, people);
        if (value) properties[name] = value;
      }
      if (schema.Assignee?.type === "people" && !properties.Assignee && config.assignee) properties.Assignee = { people: [{ id: config.assignee }] };
      // ponytail: one block per line; a fenced code block or nested list comes out flat
      const children = String(p.body ?? d.body ?? "").split("\n").filter((l) => l.trim()).slice(0, 100).map(mdBlock);
      const page = await notion(token, "pages", { parent: { type: "data_source_id", data_source_id: source }, properties, children });
      busy.delete(key);
      states.get(key)?.title.release(); states.get(key)?.body.release(); states.get(key)?.reply.release();
      states.delete(key);
      removeDrafts([key]);
      created(page.properties.ID?.unique_id ? keyOf(page) : null, cx);
    } catch (e) {
      busy.delete(key);
      errors.set(key, `Couldn't create: ${e?.message ?? e}`);
    }
    cx.notify();
  });
}

// ---- The side panel ----

let keysBound = false;
const label = (t, text) => div().text_size(12.5).text_color(t.muted).child(text);
// Sized to its label (and icon, if given, before it).
const button = (t, id, text, on, primary = true, icon = null) => h_flex().id(id).flex_none().h(30).px(12).gap(6).items_center().rounded(8).cursor_pointer().text_size(13)
  .map((el) => (primary ? el.bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.9))
    : el.border_1().border_color(t.input).text_color(t.foreground).hover((s) => s.bg(t.hover))))
  .on_click((_e, cx) => on(cx))
  .when(Boolean(icon), (el) => el.child(svg(icon).size(14).flex_none().text_color(primary ? t.solid_foreground : t.foreground)))
  .child(text);
const spinner = (t, text) => h_flex().gap(8).items_center().text_size(12.5).text_color(t.muted)
  .child(svg("mods/workspace-chrome/spinner.svg").size(14).flex_none().text_color(t.muted).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 }))
  .child(text);

// ctx: { t, cx, task (the draft's key), scrollToEnd(), created(newKey, cx) }.
export function draftPage(ctx) {
  const { t, task: key } = ctx;
  const d = drafts()[key];
  const st = states.get(key);
  if (!d || !st) return label(t, "This draft is gone");
  const chat = d.chat;
  const state = busy.get(key);
  const error = errors.get(key);
  const field = (el) => el.w_full().px(8).py(6).rounded(6).border_1().border_color(t.border).bg(t.background).text_color(t.foreground);
  return v_flex().gap(12).px(4).pb(20)
    .child(field(Input.new(st.title)).text_size(17).font_bold())
    .child(field(Textarea.new(st.body)).text_size(13.5))
    .when(!chat, (el) => el.child(h_flex().child(button(t, "draft-notion", "Create in Notion", (cx) => { startConversion(key, cx); ctx.scrollToEnd(); cx.notify(); },
      true, "mods/project-board/notion.svg"))))
    .when(Boolean(chat), (el) => el.child(div().h(1).bg(t.border))
      .child(h_flex().gap(6).items_center().child(svg("mods/project-board/notion.svg").size(13).text_color(t.muted)).child(label(t, "Turning this into a Notion task")))
      .children(chat.messages.map((m, i) => m.role === "user"
        ? h_flex().justify_end().child(div().max_w("85%").px(10).py(6).rounded(10).bg(t.raised).text_size(13).text_color(t.foreground).child(m.text))
        : TextView.markdown(`draft-msg-${key}-${i}`, m.text).text_size(13)))
      .when(Boolean(chat.proposal), (el) => el.child(proposalCard(t, key, chat.proposal, state, ctx))))
    .when(Boolean(state), (el) => el.child(spinner(t, state === "creating" ? "Creating the task in Notion…" : "Thinking…")))
    .when(Boolean(error), (el) => el.child(h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.blocked).child(error))
      .when(Boolean(chat) && !chat.messages.length && !state, (el) => el.child(button(t, "draft-retry", "Retry", (cx) => { update(key, { chat: null }); startConversion(key, cx); }, false)))))
    .when(Boolean(chat?.messages.length), (el) => el.child(div().key_context("ProjectBoardDraft")
      .on_action("project_board_draft_send", (_e, cx) => { send(key, cx); ctx.scrollToEnd(); })
      .child(field(Textarea.new(st.reply)).text_size(13))));
}

function proposalCard(t, key, p, state, ctx) {
  const rows = Object.entries(p.properties ?? {}).map(([name, v]) => h_flex().gap(8).items_start()
    .child(div().w("35%").max_w(150).flex_none().truncate().text_size(12.5).text_color(t.muted).child(name))
    .child(div().flex_1().min_w(0).text_size(13).text_color(t.foreground).child(Array.isArray(v) ? v.join(", ") : String(v))));
  return v_flex().gap(8).p(12).rounded(10).border_1().border_color(t.input).bg(t.background)
    .child(div().text_size(14).font_medium().text_color(t.foreground).child(p.title || "Untitled"))
    .children(rows)
    .when(Boolean(p.body), (el) => el.child(div().h(1).bg(t.border)).child(TextView.markdown(`draft-body-${key}`, p.body).text_size(12.5)))
    .child(h_flex().pt(4).child(button(t, "draft-create", "Create task", (cx) => !state && create(key, ctx.created, cx))
      .when(Boolean(state), (el) => el.opacity(0.5))));
}

// Run under `herdr-app check`.
export function check() {
  const s = splitProposal('Done.\n```task\n{"title":"T","properties":{"Priority":"High"},"body":"- a"}\n```');
  if (s.text !== "Done." || s.proposal?.properties?.Priority !== "High") throw new Error("draft splitProposal is wrong");
  if (splitProposal("```task\nnot json\n```").proposal !== null) throw new Error("draft splitProposal should refuse bad JSON");
  const people = [{ id: "u1", name: "Ann Lee" }];
  if (propValue({ type: "people" }, ["ann lee"], people)?.people[0].id !== "u1" || propValue({ type: "people" }, "Bob", people) !== null) throw new Error("draft people value is wrong");
  if (propValue({ type: "multi_select" }, "x")?.multi_select[0].name !== "x" || propValue({ type: "date" }, "soon") !== null || propValue({ type: "number" }, "3")?.number !== 3) throw new Error("draft propValue is wrong");
  const f = describeFields({ P: { type: "select", select: { options: [{ name: "High" }] } }, F: { type: "formula" } }, []);
  if (f !== '- P (select): one of "High"') throw new Error(`draft describeFields is wrong: ${f}`);
}
