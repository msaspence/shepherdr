// Draft cards: board cards with a title and description that belong to no project tool yet (the board's card
// tool, C). Opened in the side panel, Create in Notion makes the task in Notion from the card (the card becomes the
// task's) and starts a drafting chat with it: the panel widens and splits, a full shepherdr-chat on the left (on a
// Claude Code host with no pane or parent, so it isn't in the agents list), the task's page on the right, as the side
// panel shows any task. The chat stays with the task until End chat.
//
// The agent works on the task's spec through task.sh (get, save): it writes a request next to its spec file and
// waits for this board's answer (watchDrafts), so every Notion write is the board's own code.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Popover, Textarea, TextareaState } from "gpui-base";
import { appHome, exec, hc, home, readTextFile, setShared, shared, spaces, terminals } from "herdr";
import { randomBytes } from "crypto";
import { keyOf, notion, readToken } from "./providers/notion.js";
import { configsFor, editableMd, lineComments, mdBlock, plainRich, staleTask } from "./panel.js";

// key -> { space, title, body, task?: its Notion task's key once created, page?: that page's id, chat?: { id (its
// shepherdr-chat), cwd }, sent?: the card went to the agent }
export const DRAFTS = "project-board.drafts";
export const isDraft = (k) => k.startsWith("draft-");
const drafts = () => shared(DRAFTS) ?? {};
const update = (key, patch) => drafts()[key] && setShared(DRAFTS, { ...drafts(), [key]: { ...drafts()[key], ...patch } });
const chatOf = (key) => (drafts()[key]?.chat?.id ? drafts()[key].chat : null); // older drafts' chats (claude -p) don't count

// A space's drafts as board tasks (the provider task shape, with draft: true). A created one's card is its task's.
export const draftTasks = (space) => Object.entries(drafts()).filter(([, d]) => d.space === space && !d.task)
  .map(([key, d]) => ({ id: key, key, title: d.title || "Untitled", icon: null, status: null, rank: [9, 0], people: [], blockedBy: [], url: "", draft: true }));

// The draft whose chat goes with a side panel task: the one it was made from (End chat forgets it).
export const chatDraft = (key) => (isDraft(key) ? null : Object.keys(drafts()).find((k) => drafts()[k].task === key) ?? null);

// The drafting agent working on task `key`: its draft and its live host terminal (null while it isn't running), or
// null when the task has no drafting chat.
export function draftHost(key) {
  const draft = chatDraft(key);
  const chat = draft && chatOf(draft);
  return chat ? { draft, host: hostOf(chat.id) ?? null } : null;
}

export function addDraft(space) {
  const key = `draft-${Date.now().toString(36)}`;
  setShared(DRAFTS, { ...drafts(), [key]: { space, title: "", body: "" } });
  return key;
}

// ---- Editing (states are made in event handlers, so the side panel's opener calls this) ----

const states = new Map(); // draft key -> { title, body }
const busy = new Map(); // draft key -> "creating" | "starting" | "saving", while the task is made, the host starts or a request runs
const errors = new Map(); // draft key -> the last start's or request's error

export function openDraft(key, cx) {
  if (states.has(key) || drafts()[key]?.task) return;
  const d = drafts()[key] ?? {};
  const title = InputState.new({ value: d.title ?? "", placeholder: "Title" });
  const body = TextareaState.new({ value: d.body ?? "", placeholder: "Description: what, why, anything you know" });
  body.set_auto_grow(4, 40);
  // Saved when each loses focus, and when the chat starts; the agent's get reads them as they stand.
  title.on("blur", () => update(key, { title: title.value().trim() }));
  body.on("blur", () => update(key, { body: body.value() }));
  states.set(key, { title, body });
  cx.timer.after(0, () => title.focus()); // once the field has rendered: focusing it before leaves it dead
}

// ---- The drafting agent ----
// A shepherdr-chat host (as subagents-shepherdr's side chats start theirs: a terminal with no pane and no parent),
// its chat drawn in the side panel. Its role isn't "host", so shepherdr-chat's orphan sweep leaves it alone.

const FIELD_TYPES = ["rich_text", "number", "select", "status", "multi_select", "people", "checkbox", "url", "email", "phone_number", "date", "relation"];
const specPath = (key) => `${appHome()}/data/project-board/drafts/${key}.json`;
const TASK_SH = () => `${appHome()}/mods/project-board/task.sh`;
const BOARD_SH = () => `${appHome()}/mods/project-board/board.sh`; // puts drafts, tasks, notes on the board

// The agent's brief: brief.md, with {{placeholders}} filled in.
async function brief(vars) {
  const text = await readTextFile(`${appHome()}/mods/project-board/brief.md`);
  if (!text) throw new Error("mods/project-board/brief.md is missing");
  return text.replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m);
}

// What the agent may use: reading tools, its spec file, git's and gh's reading commands, task.sh, and every MCP server
// a normal agent has, whole (`claude mcp list`, kept: see servers; each allowed by server, as allow rules take no
// wildcard across servers).
// dontAsk refuses everything else, other writes included. CONNECTORS: the read-only tools allowed when the list fails.
const CONNECTORS = {
  Notion: ["notion-search", "notion-fetch", "notion-query-data-sources", "notion-query-multiple-data-sources", "notion-get-comments",
    "notion-list-page-backlinks", "notion-get-users", "notion-get-teams", "notion-query-meeting-notes", "notion-connector-search"],
  Slack: ["slack_search_public_and_private", "slack_search_public", "slack_read_thread", "slack_read_channel", "slack_search_channels",
    "slack_search_users", "slack_read_user_profile", "slack_read_canvas"],
  Google_Drive: ["search_files", "read_file_content", "get_file_metadata"],
  Meetings: ["list_meetings", "get_meeting", "get_meeting_transcript"],
};
const READS = ["git log", "git show", "git blame", "git grep", "gh pr list", "gh pr view", "gh issue list", "gh issue view"];
const allowed = (file, servers) => ["Read", "Grep", "Glob", "WebSearch", "WebFetch", `Write(/${file})`, `Edit(/${file})`, `Bash(${TASK_SH()}:*)`, `Bash(${BOARD_SH()}:*)`,
  ...READS.map((c) => `Bash(${c}:*)`),
  ...(servers?.length ? servers.map((s) => `mcp__${s}`)
    : Object.entries(CONNECTORS).flatMap(([server, tools]) => tools.map((tool) => `mcp__claude_ai_${server}__${tool}`)))];

// The MCP servers' tool-name prefixes ("claude.ai Notion" -> claude_ai_Notion, "plugin:postman:postman" ->
// plugin_postman_postman), from `claude mcp list` (a few seconds: it checks each). Null when it fails.
export const mcpServers = (out) => [...out.matchAll(/^(.+?): \S.* - [✔!✘]/gm)].map((m) => m[1].replace(/[^\w-]/g, "_"));
async function listServers(claude, cwd) {
  try {
    const r = await exec(claude ?? "claude", ["mcp", "list"], { cwd, timeout: 30_000 });
    return r.code === 0 ? mcpServers(r.stdout) : null;
  } catch { return null; }
}
// The list is kept (by folder: a project can add servers), so a host starts without waiting on those checks: the
// last list now, a fresh one fetched in the background for next time. Only the first start in a folder waits.
const SERVERS_FILE = () => `${appHome()}/data/project-board/mcp-servers.json`;
async function servers(claude, cwd) {
  let kept = {};
  try { kept = JSON.parse((await readTextFile(SERVERS_FILE())) ?? "{}"); } catch {}
  const refresh = listServers(claude, cwd).then(async (list) => {
    if (!list) return null;
    const next = { ...kept, [cwd]: list };
    await exec("sh", ["-c", 'mkdir -p "$(dirname "$2")" && printf "%s" "$1" > "$2"', "sh", JSON.stringify(next), SERVERS_FILE()]).catch(() => {});
    return list;
  });
  return kept[cwd] ?? (await refresh);
}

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
      : p.type === "relation" ? "a list of Notion page IDs or URLs, the whole list (it replaces the field's)"
      : opts.length ? `${p.type === "multi_select" ? "any" : "one"} of ${opts.join(", ")}` : "";
    return `- ${name} (${p.type})${pick ? `: ${pick}` : ""}`;
  }).join("\n");
}

const hostOf = (chat) => terminals().find((t) => t.state === "live" && t.labels?.["herdr-chat.chat"] === chat);

// Starts the draft's chat host on its chat (made now, the first time), and sends it the card unless it has had it.
// A host that's gone (Herdr restarted, say) starts again this way, on the same chat id, which resumes its session.
async function startHost(key) {
  const d = drafts()[key];
  const cfg = JSON.parse((await readTextFile(`${appHome()}/mods/shepherdr-chat/config.json`)) ?? "null");
  if (!cfg?.host) throw new Error('mods/shepherdr-chat/config.json has no "host"');
  const { config, token, schema, people } = await target(d.space);
  const me = people.find((u) => u.id === config.assignee)?.name;
  const page = await notion(token, `pages/${d.page}`);
  const chat = d.chat ?? { id: `c-${randomBytes(4).toString("hex")}`, cwd: shared("space.dirs")?.[d.space] || spaces().find((s) => s.id === d.space)?.folder || home() };
  if (!d.chat) update(key, { chat, sent: false }); // first: the split panel, and its errors, show from here on
  // Running already: terminals() can miss it (a first render, before Herdr's list has come in), so ask the core.
  const name = `draft-${chat.id.slice(2)}`;
  const live = await hc(["get", name, "--json"]).catch(() => null);
  if (live?.code === 0 && JSON.parse(live.stdout || "{}").state === "live") return;
  const file = specPath(key);
  await exec("mkdir", ["-p", file.replace(/\/[^/]+$/, "")]);
  const env = ["/usr/bin/env", ...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), ...(cfg.hc ? [`HERDR_CHAT_HC=${cfg.hc}`] : [])];
  const state = ["--chat", chat.id, "--state-dir", `${appHome()}/data/herdr-chat`];
  const r = await hc(["run", "--bg", "--json", "--no-notify", "--no-parent", "--name", name, "--cwd", chat.cwd,
    "--label", `herdr-chat.chat=${chat.id}`, "--label", "herdr-chat.role=draft", "--label", "herdr-chat.provider=claude", "--label", `project-board.draft=${key}`,
    "--", ...env, cfg.host, "serve", ...state, "--cwd", chat.cwd, "--app-home", appHome(), "--provider", "claude", ...(cfg.claude ? ["--claude", cfg.claude] : []),
    // It writes a spec, not the work: reading tools only (allowed), and dontAsk refuses everything else rather than
    // asking. The host's own --permission-mode comes first; the last one counts.
    "--", "--tools", "Read,Grep,Glob,WebSearch,WebFetch,Write,Edit,Bash", "--permission-mode", "dontAsk", "--allowedTools", ...allowed(file, await servers(cfg.claude, chat.cwd)),
    // Outside Claude Code's sandbox, if it has one on: task.sh writes its request in Herdr's data, gh reaches GitHub.
    "--settings", JSON.stringify({ sandbox: { excludedCommands: [`${TASK_SH()}:*`, `${BOARD_SH()}:*`, "gh pr list:*", "gh pr view:*", "gh issue list:*", "gh issue view:*"] } }),
    "--append-system-prompt", await brief({ task: d.task, url: page.url, file, sh: TASK_SH(), board: BOARD_SH(), source: config.projects[0], cwd: chat.cwd,
      fields: describeFields(schema, people), today: new Date().toISOString().slice(0, 10),
      me: me ? `Leave the people fields out to assign it to ${me}, who is the person you're talking to.` : "" })]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  if (d.chat && d.sent !== false) return; // the card's been sent (an older draft has no flag: it had it too)
  // The card, sent as the person (the host's send waits for it to come up), framed so it isn't read as the work to do.
  const card = `Spec out ${d.task} from this card. Dig through everything you can reach first and draft the whole thing, then take me through what's left.\n\nTitle: ${d.title || "(none)"}\n\n${d.body || "(no description)"}`;
  const s = await exec(env[0], [...env.slice(1), cfg.host, "send", ...state, "--timeout", "120", card], { timeout: 150_000 });
  if (s.code !== 0) throw new Error(`sending the card: ${(s.stderr || s.stdout).trim()}`);
  update(key, { sent: true });
}

// Create in Notion: the task, made from the card (the card becomes the task's), then its drafting chat.
let onCreated = null; // watchDrafts': the board's draftCreated
export function startConversion(key, cx) {
  const st = states.get(key);
  if (st) update(key, { title: st.title.value().trim(), body: st.body.value() });
  const d = drafts()[key];
  if (!d || d.task || busy.has(key)) return;
  busy.set(key, "creating");
  errors.delete(key);
  cx.spawn(async (cx) => {
    try {
      const page = await create(key);
      const id = page.properties.ID?.unique_id ? keyOf(page) : null;
      if (!id) throw new Error("Created, but its database has no ID property to find it by");
      update(key, { task: id, page: page.id });
      busy.delete(key);
      onCreated?.(key, id, cx);
      run(key, cx);
    } catch (e) {
      busy.delete(key);
      errors.set(key, `Couldn't create the task: ${e?.message ?? e}`);
    }
    cx.notify();
  });
}

function run(key, cx) {
  busy.set(key, "starting");
  errors.delete(key);
  cx.spawn(async (cx) => {
    try {
      await startHost(key);
    } catch (e) {
      errors.set(key, String(e?.message ?? e));
    }
    busy.delete(key);
    cx.notify();
  });
}

// ---- task.sh's requests ----
// It writes get or save to <spec>.go and waits for <spec>.result, which this writes (the command's output;
// a first line "Error: …" fails it). Checked every second for each draft with a chat, while a board view runs.

let polling = false;
const result = (key, text) => exec("sh", ["-c", 'printf "%s\\n" "$1" > "$2"', "sh", text, `${specPath(key)}.result`]);

// created(draftKey, taskKey | null, cx): the agent made the task, so the card becomes the task's.
export function watchDrafts(cx, created) {
  onCreated = created;
  if (polling) return;
  polling = true;
  cx.timer.every(1000, (cx) => cx.spawn(async (cx) => {
    for (const key of Object.keys(drafts()).filter(chatOf)) {
      const cmd = busy.has(key) ? null : (await readTextFile(`${specPath(key)}.go`).catch(() => null))?.trim();
      if (!cmd) continue;
      await exec("rm", ["-f", `${specPath(key)}.go`]);
      busy.set(key, "saving");
      errors.delete(key);
      cx.notify();
      try {
        await result(key, await request(key, cmd));
      } catch (e) {
        errors.set(key, String(e?.message ?? e));
        await result(key, `Error: ${e?.message ?? e}`);
      }
      busy.delete(key);
      cx.notify();
    }
  }));
}

async function request(key, cmd) {
  const d = drafts()[key];
  if (!d.page) throw new Error("The task isn't in Notion yet");
  if (cmd === "get") {
    const text = JSON.stringify(await pageSpec(key), null, 2);
    await exec("sh", ["-c", 'printf "%s\\n" "$1" > "$2"', "sh", text, specPath(key)]);
    return text;
  }
  if (cmd !== "save") throw new Error(`no such command: ${cmd} (get or save)`);
  const spec = JSON.parse((await readTextFile(specPath(key))) ?? "null");
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error(`${specPath(key)} isn't a JSON object: run get first`);
  const skipped = await savePage(key, spec);
  staleTask(d.task);
  return `Saved to ${d.task}.${skipped.length ? `\nNot set: ${skipped.join("; ")}` : ""}`;
}

// Notion property values as the spec writes them, for the fields it uses.
function specValue(v) {
  switch (v?.type) {
    case "rich_text": return v.rich_text.map((r) => r.plain_text).join("");
    case "number": return v.number;
    case "select": case "status": return v[v.type]?.name ?? null;
    case "multi_select": return v.multi_select.map((o) => o.name);
    case "people": return v.people.map((u) => u.name ?? u.id);
    case "checkbox": return v.checkbox;
    case "url": case "email": case "phone_number": return v[v.type];
    case "date": return v.date?.start ?? null;
    case "relation": return v.relation.map((r) => r.id); // ponytail: Notion gives at most 25 here (has_more); fetch the property for more
    default: return undefined;
  }
}

const BLOCK_MD = { heading_1: "# ", heading_2: "## ", heading_3: "### ", bulleted_list_item: "- ", numbered_list_item: "1. ", quote: "> ", paragraph: "" };
// A page's blocks as the spec's Markdown lines. ponytail: nested blocks come out as top-level lines, indented by two spaces a level
function blocksMd(blocks, depth = 0) {
  return blocks.flatMap((b) => {
    const rich = b[b.type]?.rich_text;
    const text = rich ? (editableMd(rich) ?? rich.map((r) => r.plain_text).join("")) : null;
    const prefix = b.type === "to_do" ? (b.to_do.checked ? "[x] " : "[] ") : BLOCK_MD[b.type];
    const line = text == null || prefix == null ? (b.type === "divider" ? "---" : `(${b.type.replace(/_/g, " ")})`) : prefix + text;
    return [`${"  ".repeat(depth)}${line}`, ...blocksMd(b.children ?? [], depth + 1)];
  });
}

// A block from a spec line: mdBlock's, with "[x] " a ticked to-do.
const specBlock = (line) => {
  if (!line.startsWith("[x] ")) return mdBlock(line);
  const b = mdBlock(`[] ${line.slice(4)}`);
  b.to_do.checked = true;
  return b;
};
// ponytail: one block per line; a fenced code block, table or nested list comes out flat
const bodyBlocks = (body) => String(body ?? "").split("\n").filter((l) => l.trim() && l.trim() !== "---").map((l) => specBlock(l.trim()));

async function pageBlocks(token, id, depth = 0) {
  const out = [];
  for (let cursor; ;) {
    const json = await notion(token, `blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    out.push(...json.results);
    if (!json.has_more) break;
    cursor = json.next_cursor;
  }
  await Promise.all(out.filter((b) => b.has_children && depth < 2).map(async (b) => { b.children = await pageBlocks(token, b.id, depth + 1); }));
  return out;
}

// The created task's spec, from its Notion page as it stands.
async function pageSpec(key) {
  const d = drafts()[key];
  const { token, schema } = await target(d.space);
  const page = await notion(token, `pages/${d.page}`);
  const titleName = Object.keys(schema).find((k) => schema[k].type === "title");
  const properties = {};
  for (const [name, v] of Object.entries(page.properties)) {
    const value = FIELD_TYPES.includes(v.type) ? specValue(v) : undefined;
    if (value !== undefined && value !== null && !(Array.isArray(value) && !value.length) && value !== "") properties[name] = value;
  }
  return { title: page.properties[titleName]?.title.map((r) => r.plain_text).join("") ?? "", properties, body: blocksMd(await pageBlocks(token, page.id)).join("\n") };
}

// The spec's properties as Notion values: { properties, skipped: the ones it couldn't use, and why }.
function toProperties(spec, schema, people) {
  const titleName = Object.keys(schema).find((k) => schema[k].type === "title");
  const properties = spec.title ? { [titleName]: { title: plainRich(spec.title) } } : {};
  const skipped = [];
  for (const [name, v] of Object.entries(spec.properties ?? {})) {
    if (!schema[name]) { skipped.push(`${name}: no such field`); continue; }
    if (!FIELD_TYPES.includes(schema[name].type)) { skipped.push(`${name}: its ${schema[name].type} can't be set`); continue; }
    const value = propValue(schema[name], v, people);
    if (value) properties[name] = value;
    else skipped.push(`${name}: ${JSON.stringify(v)} doesn't fit its ${schema[name].type}`);
  }
  return { properties, skipped };
}

// Onto the created task's page: its properties, then its body in place of the old one.
async function savePage(key, spec) {
  const d = drafts()[key];
  const { token, schema, people } = await target(d.space);
  const { properties, skipped } = toProperties(spec, schema, people);
  await notion(token, `pages/${d.page}`, { properties }, "PATCH");
  if (spec.body != null) {
    const old = await pageBlocks(token, d.page, 2); // top level only
    for (const b of old) await notion(token, `blocks/${b.id}`, null, "DELETE");
    const blocks = bodyBlocks(spec.body);
    for (let i = 0; i < blocks.length; i += 100) await notion(token, `blocks/${d.page}/children`, { children: blocks.slice(i, i + 100) }, "PATCH");
  }
  return skipped;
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
    case "relation": {
      // A page ID, dashed or not, or a Notion URL ending in one. [] clears it.
      const ids = list.map((s) => s.replace(/-/g, "").match(/[0-9a-f]{32}(?=[^0-9a-f]*$)/i)?.[0]);
      return ids.every(Boolean) ? { relation: ids.map((id) => ({ id })) } : null;
    }
    default: return null;
  }
}

// Creates the Notion page from the card (assigned to whoever connected Notion). The draft's form goes: the panel
// shows the task's page from here on.
async function create(key) {
  const d = drafts()[key];
  const { config, token, source, schema, people } = await target(d.space);
  const { properties } = toProperties({ title: d.title || "Untitled" }, schema, people);
  if (schema.Assignee?.type === "people" && config.assignee) properties.Assignee = { people: [{ id: config.assignee }] };
  const blocks = bodyBlocks(d.body);
  const page = await notion(token, "pages", { parent: { type: "data_source_id", data_source_id: source }, properties, children: blocks.slice(0, 100) });
  for (let i = 100; i < blocks.length; i += 100) await notion(token, `blocks/${page.id}/children`, { children: blocks.slice(i, i + 100) }, "PATCH");
  states.get(key)?.title.release(); states.get(key)?.body.release();
  states.delete(key);
  return page;
}

// Ends a draft's chat: its host and its spec files. A created one's draft goes too (the task stays).
export function endChat(key) {
  const chat = chatOf(key);
  const h = chat && hostOf(chat.id);
  if (h) hc(["kill", h.address]);
  exec("sh", ["-c", 'rm -f "$1" "$1".go "$1".result', "sh", specPath(key)]);
  if (drafts()[key]?.task) { const all = { ...drafts() }; delete all[key]; setShared(DRAFTS, all); }
}

export function removeDrafts(keys) {
  for (const k of keys) endChat(k);
  const all = { ...drafts() };
  for (const k of keys) delete all[k];
  setShared(DRAFTS, all);
}

// ---- The chat, embedded ----

// shepherdr-chat's view, nested here (cx.new) as subagents-shepherdr nests it (see its chatView: a mod imports only
// its own folder, so the chat's .js files are copied into chat-<checksum>/, git-ignored, a new path when they change).
const chatView = (async () => {
  const src = `${appHome()}/mods/shepherdr-chat`, here = `${appHome()}/mods/project-board`;
  const sum = await exec("sh", ["-c", 'cat "$1"/*.js | cksum | cut -d" " -f1', "sh", src]);
  if (sum.code !== 0 || !sum.stdout.trim()) throw new Error(`reading shepherdr-chat: ${sum.stderr.trim()}`);
  const dir = `chat-${sum.stdout.trim()}`;
  const r = await exec("sh", ["-c", 'mkdir -p "$2/$3" && rsync -a --delete --include="*.js" --exclude="*" "$1/" "$2/$3/" && for d in "$2"/chat-*; do [ "$d" = "$2/$3" ] || rm -rf "$d"; done',
    "sh", src, here, dir]);
  if (r.code !== 0) throw new Error(`copying shepherdr-chat: ${r.stderr.trim()}`);
  return (await import(`./${dir}/main.js`)).default;
})();
let Chat = null, chatError = null;
chatView.then((C) => { Chat = C; }, (e) => { chatError = String(e?.message ?? e); });

// Each draft's chat view, by chat id and host (a restarted host is a new view). Made in a timer, not while rendering.
const views = new Map(); // "chat:addr" -> { entity, error }
const tried = new Set(); // chats whose host was started again, once until it shows running
function embed(t, key, chat, cx) {
  const host = hostOf(chat.id);
  if (!host) {
    if (!busy.has(key) && !errors.has(key) && !tried.has(chat.id)) { tried.add(chat.id); run(key, cx); }
    return note(t, busy.has(key) ? "Starting the chat again…" : "The chat isn't running");
  }
  tried.delete(chat.id);
  const id = `${chat.id}:${host.address}`;
  let v = views.get(id);
  if (!v) {
    views.set(id, (v = { entity: null, error: null }));
    const make = (cx) => {
      if (!Chat && !chatError) return void cx.timer.after(100, make); // still copying in
      try {
        if (chatError) throw new Error(chatError);
        v.entity = cx.new(Chat, { embedded: true, chat: chat.id, subagent: host.address, provider: "claude", cwd: chat.cwd });
      } catch (e) {
        v.error = String(e?.message ?? e);
      }
      cx.notify();
    };
    cx.timer.after(0, make);
  }
  if (!v.entity) return note(t, v.error ?? "Opening the chat…");
  try {
    return v_flex().flex_1().min_h(0).child(v.entity);
  } catch (e) {
    if (!/released/.test(String(e?.message ?? e))) throw e;
    views.delete(id);
    cx.timer.after(0, (cx) => cx.notify());
    return note(t, "Opening the chat…");
  }
}

// ---- The side panel ----

const label = (t, text) => div().text_size(12.5).text_color(t.muted).child(text);
const note = (t, text) => div().px(14).py(16).text_size(12.5).text_color(t.muted).child(text);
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
const STATUS = { starting: "Starting the chat…", saving: "Saving to Notion…", creating: "Creating the task in Notion…" };
const status = (t, key) => (el) => el
  .when(busy.has(key), (el) => el.child(spinner(t, STATUS[busy.get(key)])))
  .when(errors.has(key), (el) => el.child(h_flex().gap(8).items_center()
    .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.blocked).child(errors.get(key)))
    .when(!busy.has(key), (el) => el.child(button(t, "draft-retry", "Retry", (cx) => (drafts()[key]?.task ? run(key, cx) : startConversion(key, cx)), false)))));

// The draft's form (ctx.task: its key): the card to write, before it's made in Notion.
export function draftPage(ctx) {
  const { t, task: key } = ctx;
  const d = drafts()[key];
  const st = states.get(key);
  if (!d || !st) return label(t, "This draft is gone");
  const field = (el) => el.w_full().px(8).py(6).rounded(6).border_1().border_color(t.border).bg(t.background).text_color(t.foreground);
  return v_flex().gap(12).px(4).pb(20)
    .child(field(Input.new(st.title)).text_size(17).font_bold())
    .child(field(Textarea.new(st.body)).text_size(13.5))
    .when(!busy.has(key), (el) => el.child(h_flex().child(button(t, "draft-notion", "Create in Notion", (cx) => { startConversion(key, cx); cx.notify(); },
      true, "mods/project-board/notion.svg"))))
    .map(status(t, key));
}

// The task's local comments (panel.js lineComments): their count (or which one was last jumped to), a click on it
// listing them all, and previous / next. Each jumps the page beside the chat to the comment's line (reveal(top), its
// top-level block). `navAt`: task key -> the one last jumped to; `navOpen`: the task whose list is open.
const navAt = new Map();
let navOpen = null;
function commentNav(t, task, reveal) {
  const list = lineComments(task);
  if (!list.length) return div();
  const i = list.findIndex((c) => c.id === navAt.get(task));
  const jump = (c, cx) => { navAt.set(task, c.id); navOpen = null; reveal(c.top); cx.notify(); };
  const go = (dir) => (_e, cx) => jump(list[i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length], cx);
  const btn = (id, icon, tip, dir) => div().id(id).w(18).h(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
    .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(go(dir))
    .child(svg(`mods/project-board/icons/${icon}.svg`).size(14));
  const one = (s) => s.replace(/\s+/g, " ").trim();
  const open = navOpen === task;
  const label = h_flex().id("draft-comments").h(22).px(6).gap(6).items_center().rounded(6).cursor_pointer()
    .text_size(12).text_color(open ? t.foreground : t.muted).when(open, (el) => el.bg(t.hover))
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .child(svg("mods/project-board/icons/message.svg").size(12).flex_none().text_color(t.accent))
    .child(i < 0 ? `${list.length} comment${list.length === 1 ? "" : "s"}` : `Comment ${i + 1} of ${list.length}`);
  return h_flex().flex_none().items_center()
    .child(Popover.new("draft-comments-list").anchor("top_right").open(open)
      .on_open_change((o, cx) => { navOpen = o ? task : null; cx.notify(); })
      .trigger(label)
      .content(!open ? div() : div().pt(4).child(v_flex().id("draft-comments-items").w(320).max_h(360).overflow_y_scrollbar().p(4).gap(2)
        .rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_lg()
        .children(list.map((c, n) => v_flex().id(`draft-comment-${c.id}`).px(8).py(6).gap(2).rounded(6).cursor_pointer()
          .when(n === i, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => jump(c, cx))
          .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
            .child(div().flex_none().child(`${n + 1}`))
            .child(div().flex_1().min_w(0).truncate().child(one(c.line) || "(empty line)"))
            .when(c.resolved, (el) => el.child(div().flex_none().child("Resolved"))))
          .child(div().min_w(0).truncate().text_size(12.5).text_color(c.resolved ? t.dim : t.foreground).child(one(c.text))))))))
    .child(btn("draft-comment-prev", "chevron-up", "Previous comment", -1))
    .child(btn("draft-comment-next", "chevron-down", "Next comment", 1));
}

// The chat half of the split panel (key: the draft, from chatDraft). reveal(top): scroll the page beside it to its
// top-level block `top` (the comment navigator's jumps).
export function draftChat(t, key, cx, reveal = () => {}) {
  const d = drafts()[key];
  const chat = chatOf(key);
  return v_flex().size_full().min_h(0)
    .child(h_flex().flex_none().h(44).px(14).gap(8).items_center()
      .child(svg("mods/project-board/notion.svg").size(13).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(`Drafting ${d.task}`))
      .child(commentNav(t, d.task, reveal))
      .child(div().id("draft-end").flex_none().px(8).py(3).rounded(6).text_size(12).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("End the chat; the task stays")
        .on_click((_e, cx) => { endChat(key); cx.notify(); }).child("End chat")))
    .child(div().flex_none().px(14).map(status(t, key)))
    .child(div().h(1).flex_none().bg(t.border))
    .child(chat ? embed(t, key, chat, cx) : div());
}

// Run under `herdr-app check`.
export function check() {
  const sv = mcpServers("Checking MCP server health…\n\nclaude.ai Google Drive: https://x/mcp - ✔ Connected\nplugin:postman:postman: https://y (HTTP) - ! Needs authentication\nchrome-devtools: /bin/npx -y a@1 - ✘ Failed\n").join("|");
  if (sv !== "claude_ai_Google_Drive|plugin_postman_postman|chrome-devtools") throw new Error(`draft mcpServers is wrong: ${sv}`);
  const people = [{ id: "u1", name: "Ann Lee" }];
  if (propValue({ type: "people" }, ["ann lee"], people)?.people[0].id !== "u1" || propValue({ type: "people" }, "Bob", people) !== null) throw new Error("draft people value is wrong");
  if (propValue({ type: "multi_select" }, "x")?.multi_select[0].name !== "x" || propValue({ type: "date" }, "soon") !== null || propValue({ type: "number" }, "3")?.number !== 3) throw new Error("draft propValue is wrong");
  const rel = propValue({ type: "relation" }, ["https://www.notion.so/Task-0123456789abcdef0123456789abcdef", "01234567-89ab-cdef-0123-456789abcdef"]);
  if (rel?.relation.length !== 2 || rel.relation[1].id !== "0123456789abcdef0123456789abcdef" || propValue({ type: "relation" }, ["OI-87"]) !== null) throw new Error("draft relation value is wrong");
  const f = describeFields({ P: { type: "select", select: { options: [{ name: "High" }] } }, F: { type: "formula" } }, []);
  if (f !== '- P (select): one of "High"') throw new Error(`draft describeFields is wrong: ${f}`);
  const rt = (s) => [{ type: "text", plain_text: s, text: { content: s, link: null }, annotations: {} }];
  const md = blocksMd([{ type: "heading_2", heading_2: { rich_text: rt("A") } }, { type: "to_do", to_do: { rich_text: rt("b"), checked: true },
    children: [{ type: "bulleted_list_item", bulleted_list_item: { rich_text: rt("c") } }] }]).join("|");
  if (md !== "## A|[x] b|  - c") throw new Error(`draft blocksMd is wrong: ${md}`);
  const back = bodyBlocks("## A\n[x] b\n  - c");
  if (back[1].type !== "to_do" || !back[1].to_do.checked || back[2].type !== "bulleted_list_item") throw new Error("draft bodyBlocks is wrong");
  const { properties: p, skipped } = toProperties({ title: "T", properties: { P: "High", Q: 1 } }, { Name: { type: "title" }, P: { type: "select" } }, []);
  if (p.Name.title[0].text.content !== "T" || p.P.select.name !== "High" || skipped[0] !== "Q: no such field") throw new Error("draft toProperties is wrong");
}
