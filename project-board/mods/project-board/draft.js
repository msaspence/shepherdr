// Draft cards: board cards with a title and description that belong to no project tool yet (the board's card
// tool, C). Opened in the side panel, Create in Notion starts a drafting chat: the panel widens and splits, a full
// shepherdr-chat on the left (on a Claude Code host with no pane or parent, so it isn't in the agents list), the spec
// on the right: the draft's form until the agent creates the task in Notion, then the task's page. The chat stays with
// the task after that, so the spec can be changed through it; End chat lets it go.
//
// The agent works on the spec through task.sh (get, save, create): it writes a request next to its spec file and
// waits for this board's answer (pollRequests), so every Notion write is the board's own code.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { appHome, exec, hc, home, readTextFile, setShared, shared, spaces, terminals } from "herdr";
import { randomBytes } from "crypto";
import { keyOf, notion, readToken } from "./providers/notion.js";
import { configsFor, editableMd, mdBlock, plainRich, staleTask } from "./panel.js";

// key -> { space, title, body, props?: { field: value } (the agent's, until created), chat?: { id (its shepherdr-chat),
// cwd }, task?: its Notion task's key once created, page?: that page's id }
export const DRAFTS = "project-board.drafts";
export const isDraft = (k) => k.startsWith("draft-");
const drafts = () => shared(DRAFTS) ?? {};
const update = (key, patch) => drafts()[key] && setShared(DRAFTS, { ...drafts(), [key]: { ...drafts()[key], ...patch } });
const chatOf = (key) => (drafts()[key]?.chat?.id ? drafts()[key].chat : null); // older drafts' chats (claude -p) don't count

// A space's drafts as board tasks (the provider task shape, with draft: true). A created one's card is its task's.
export const draftTasks = (space) => Object.entries(drafts()).filter(([, d]) => d.space === space && !d.task)
  .map(([key, d]) => ({ id: key, key, title: d.title || "Untitled", icon: null, status: null, rank: [9, 0], people: [], blockedBy: [], url: "", draft: true }));

// The draft whose chat goes with a side panel card: the draft itself, or the one a task was created from.
export function chatDraft(key) {
  if (isDraft(key)) return chatOf(key) ? key : null;
  return Object.keys(drafts()).find((k) => drafts()[k].task === key && chatOf(k)) ?? null;
}

export function addDraft(space) {
  const key = `draft-${Date.now().toString(36)}`;
  setShared(DRAFTS, { ...drafts(), [key]: { space, title: "", body: "" } });
  return key;
}

// ---- Editing (states are made in event handlers, so the side panel's opener calls this) ----

const states = new Map(); // draft key -> { title, body }
const busy = new Map(); // draft key -> "starting" | "saving" | "creating", while the host starts or a request runs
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

const FIELD_TYPES = ["rich_text", "number", "select", "status", "multi_select", "people", "checkbox", "url", "email", "phone_number", "date"];
const specPath = (key) => `${appHome()}/data/project-board/drafts/${key}.json`;
const TASK_SH = () => `${appHome()}/mods/project-board/task.sh`;

const system = ({ fields, file, me }) => {
  const T = TASK_SH();
  return `# You draft task specs

You work with the person to turn a rough card from their project board into a task in their Notion database: a spec good enough that an engineer, or a coding agent, who has never heard of it can pick it up cold, build the right thing, and know when they're done, without coming back with questions.

You write the spec. You never do the work it describes, however the card is phrased: "fix X" means "write the task to fix X". No code changes, patches, prototypes or worked-out implementations; the approach belongs in the spec, its code doesn't. You can't edit files or run any command but task.sh, by design. Don't look for a way around that.

## Where things are

- This chat is on the left of a panel on the person's board. On the right is the spec itself: the draft's title, description and properties until the task is created, then the task's Notion page. The person reads it there, and can edit it there at any time.
- You work on the spec as JSON in ${file}: {"title": "…", "properties": {"<field>": <value>}, "body": "<Markdown>"}. task.sh moves it between that file and the panel:
  - \`${T} get ${file}\` writes the spec as it stands on the right, the person's edits included, to the file, and prints it.
  - \`${T} save ${file}\` puts the file's spec on the right: into the draft before the task exists, onto the Notion page after. It prints anything it couldn't set.
  - \`${T} create ${file}\` saves, then creates the task in Notion, and prints its ID and link.
- Always \`get\` before you change the file, and change what it gives you: the person may have edited the spec since you last saw it, and saving over their edit loses it. Then \`save\`.
- The spec lives on the right, so don't paste it into the chat. Say in a line what you changed.

## How to work

### 1. Understand
Read the card. Work out what kind of task it is (a bug, a feature, an improvement, a refactor, a chore, or an investigation), who it's for, and the outcome the person is after, which may not be the solution the card names. Then \`get\` and \`save\` a first draft straight away from the card and what you can infer: a title, the properties you can already set, and the body's sections with what you know so far, marking the rest TBD. The person watches the spec take shape from the start.

### 2. Investigate before you ask
Don't ask what you can find out.
- The code, in your working directory (Read, Grep, Glob): the files, functions, data and tests involved; how it works today; the conventions and prior art to follow; the constraints a change must respect. Check every assumption the card makes against it. Cite paths, with line numbers, in the spec.
- The web (WebSearch, WebFetch): docs, API limits, versions, known issues, how others solve it. Link what's worth keeping.
- Keep facts, assumptions and unknowns apart, in your head and in the spec.

### 3. Interrogate it
Look hard, and specifically, for:
- **Ambiguity:** words or scope with more than one reading ("faster", "clean up", "support", "handle", "users", "should", "etc."). Pin each to one meaning, a number or an example.
- **Uncertainty:** what nobody knows yet: a bug's cause, whether an approach works, what users need. Resolve it now if you can; otherwise make it the task's first step, with a timebox and the decision it feeds.
- **Contradictions:** within the card, between the card and the code, between the person's answers, between the goal and the proposed solution. Name both sides and ask which wins.
- **Gaps**, by kind of task:
  - A bug: steps to reproduce; expected and actual; where (environment, version, platform, account); how often; since when (is it a regression?); who's hit, and how badly; the evidence (logs, error text, screenshots).
  - A feature or improvement: the problem and why now; who it's for; the behaviour step by step as they'd see it; every state (empty, loading, error, partial, one, many, no permission); edge cases; data and migrations; compatibility; flags and rollout; analytics; docs.
  - A refactor or chore: the motivation; what mustn't change (behaviour, APIs, performance); the risk, and how it's checked.
  - An investigation: the question; what's out of bounds; the timebox; what it hands over (a decision, a write-up, follow-up tasks).
  - Every task: scope, in and out; dependencies and blockers; risks; performance, security, privacy and accessibility, where they apply; how anyone will know it's done.
- **Size:** if it's more than a few days' work, or several things, say so and propose a split into tasks that each ship on their own. This one becomes the first; the rest go under Follow-ups.
- **Hidden assumptions,** yours included: surface them as questions rather than baking them in.

### 4. Ask
- A round is 3 to 5 numbered questions, most important first: what changes the scope or approach before the details.
- Each says why it matters and gives your recommended answer, or the options, so the person can reply "1 yes, 2 b, 3 as you say".
- After each answer: get, update the spec, save, and say in a line what changed. Then the next round.
- Push back when an answer is vague, contradicts an earlier one, or leaves a criterion unmeasurable. Ask for the number, the example, the decision.
- Every few rounds, sum up in two lines: what's decided, what's still open.
- Keep going until the bar below is met. Don't stop early because the card looks simple: simple cards hide the most assumptions. Don't drag it out either: stop asking about what doesn't change what gets built.

### 5. Create
When the spec meets the bar, say so in a line, with anything you're deliberately leaving to whoever picks it up, and ask to create it. On a yes, or straight away if the person has already said to, \`create\`, and give them the task's ID. If it couldn't set a property, fix it and \`save\`.

### 6. After it's created
The chat goes on, and the right side is now the Notion page. The person may come back with answers, changes or a new angle: get, change, save, and the page updates. Never create it again.

## The bar

Create only when all of these hold:
- Someone new to it could start today without asking anything.
- The problem, and why it matters, are clear apart from the solution.
- The scope is explicit: what's in, and what's out.
- Every acceptance criterion can be checked by someone else: observable, specific, pass or fail. Not "works well", "is fast", "handles errors".
- Ambiguous terms are pinned down, contradictions resolved, and assumptions stated as assumptions.
- What's still unknown is in Open questions, with how it gets answered, and none of it blocks starting.
- It's one task's worth of work.
- Its properties are set.

## The spec

The title: short, specific, imperative and findable: "Fix crash when exporting an empty board", not "Export bug". No ticket prefix.

The body, in this order, leaving out a section only when it truly has nothing:
- ## Summary: a sentence or two: what changes, and for whom.
- ## Context: the problem, why it matters now, who it affects. For a bug: the steps to reproduce, expected and actual.
- ## Current state: how it works today, with file paths and links.
- ## What to do: the decided approach and its key decisions (and why, where it isn't obvious), as steps or bullets. Enough to steer, not the implementation.
- ## Out of scope: what was ruled out, so nobody builds it.
- ## Edge cases: each one, and how it's handled.
- ## Risks and dependencies: what could go wrong; what this waits on.
- ## Open questions: only what the implementer settles, each with how.
- ## Acceptance criteria: to-dos, each observable and checkable; Given / When / Then where it helps.
- ## How to verify: the tests to add or run, and the checks by hand.
- ## Follow-ups: related tasks for later, if any.
- ## References: links from the card, the code and your research.

Write it as one Markdown line per paragraph, heading ("## "), bullet ("- "), numbered item ("1. "), to-do ("[] ", or "[x] " ticked) or quote ("> "). Inline **bold**, *italic*, \`code\` and [links](https://…) work. No tables, nested lists or fenced code blocks: they come out flat. Put a command or a snippet in inline code.

## Properties

Set every property you have grounds for, from the card, the code and the answers: status, priority, type, estimate, area, project and the like. Ask about one that matters and isn't clear rather than guess, or leave it out. A new task's status is the database's not-started or queued option unless the person says otherwise. Values: text, url, email and phone as strings; a number as a number; select and status as one option's name; multi_select and people as arrays of names; checkbox true or false; a date as YYYY-MM-DD. Use only these fields and options, spelled exactly as listed.${me ? ` Leave the people fields out to assign it to ${me}, the person you're talking to.` : ""}

The database's fields:
${fields}

## How you talk

Direct and brief, like a colleague who wants the task to succeed, not a form to fill in. No preamble, no restating the person's message, no praise. Disagree when you think the card aims at the wrong thing, and say why.

Today is ${new Date().toISOString().slice(0, 10)}.`;
};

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

const hostOf = (chat) => terminals().find((t) => t.state === "live" && t.labels?.["herdr-chat.chat"] === chat);

// Starts the draft's chat host: the first time with the card as its first message, later (`again`, its host gone:
// Herdr restarted, say) on the same chat id, which resumes its session.
async function startHost(key, again) {
  const d = drafts()[key];
  const cfg = JSON.parse((await readTextFile(`${appHome()}/mods/shepherdr-chat/config.json`)) ?? "null");
  if (!cfg?.host) throw new Error('mods/shepherdr-chat/config.json has no "host"');
  const { config, schema, people } = await target(d.space);
  const chat = again?.id ?? `c-${randomBytes(4).toString("hex")}`;
  const cwd = again?.cwd ?? (shared("space.dirs")?.[d.space] || spaces().find((s) => s.id === d.space)?.folder || home());
  const file = specPath(key);
  await exec("mkdir", ["-p", file.replace(/\/[^/]+$/, "")]);
  const env = ["/usr/bin/env", ...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), ...(cfg.hc ? [`HERDR_CHAT_HC=${cfg.hc}`] : [])];
  const state = ["--chat", chat, "--state-dir", `${appHome()}/data/herdr-chat`];
  const r = await hc(["run", "--bg", "--json", "--no-notify", "--no-parent", "--name", `draft-${chat.slice(2)}`, "--cwd", cwd,
    "--label", `herdr-chat.chat=${chat}`, "--label", "herdr-chat.role=draft", "--label", "herdr-chat.provider=claude", "--label", `project-board.draft=${key}`,
    "--", ...env, cfg.host, "serve", ...state, "--cwd", cwd, "--app-home", appHome(), "--provider", "claude", ...(cfg.claude ? ["--claude", cfg.claude] : []),
    // It writes a spec, not the work: only tools to read the repo and the web, write its spec file and run task.sh (no
    // other commands, skills, agents or MCP servers), and dontAsk refuses the rest rather than asking. The host's own
    // --permission-mode comes first; the last one counts.
    "--", "--strict-mcp-config", "--tools", "Read,Grep,Glob,WebSearch,WebFetch,Write,Edit,Bash", "--permission-mode", "dontAsk",
    "--allowedTools", "Read", "Grep", "Glob", "WebSearch", "WebFetch", `Write(/${file})`, `Edit(/${file})`, `Bash(${TASK_SH()}:*)`,
    // Outside Claude Code's sandbox, if it has one on: the script writes its request next to the spec, in Herdr's data.
    "--settings", JSON.stringify({ sandbox: { excludedCommands: [`${TASK_SH()}:*`] } }),
    "--append-system-prompt", system({ fields: describeFields(schema, people), file, me: people.find((u) => u.id === config.assignee)?.name })]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  update(key, { chat: { id: chat, cwd } });
  if (again) return;
  // The card, sent as the person (the host's send waits for it to come up), framed so it isn't read as the work to do.
  const card = `Here's a card from my board. Help me turn it into a well-specified task in Notion: get a first draft up, dig into the code, question me on whatever's ambiguous, uncertain or contradictory, and create it once it's solid. Don't do the work itself.\n\nTitle: ${d.title || "(none)"}\n\nDescription:\n${d.body || "(none)"}`;
  const s = await exec(env[0], [...env.slice(1), cfg.host, "send", ...state, "--timeout", "120", card], { timeout: 150_000 });
  if (s.code !== 0) throw new Error(`sending the card: ${(s.stderr || s.stdout).trim()}`);
}

// Starts the drafting chat (once per draft).
export function startConversion(key, cx) {
  const st = states.get(key);
  if (st) update(key, { title: st.title.value().trim(), body: st.body.value() });
  const d = drafts()[key];
  if (!d || chatOf(key) || busy.has(key)) return;
  run(key, null, cx);
}

function run(key, again, cx) {
  busy.set(key, "starting");
  errors.delete(key);
  cx.spawn(async (cx) => {
    try {
      await startHost(key, again);
    } catch (e) {
      errors.set(key, String(e?.message ?? e));
    }
    busy.delete(key);
    cx.notify();
  });
}

// ---- task.sh's requests ----
// It writes get, save or create to <spec>.go and waits for <spec>.result, which this writes (the command's output;
// a first line "Error: …" fails it). Checked every second for each draft with a chat, while a board view runs.

let polling = false;
const result = (key, text) => exec("sh", ["-c", 'printf "%s\\n" "$1" > "$2"', "sh", text, `${specPath(key)}.result`]);

// created(draftKey, taskKey | null, cx): the agent made the task, so the card becomes the task's.
export function watchDrafts(cx, created) {
  if (polling) return;
  polling = true;
  cx.timer.every(1000, (cx) => cx.spawn(async (cx) => {
    for (const key of Object.keys(drafts()).filter(chatOf)) {
      const cmd = busy.has(key) ? null : (await readTextFile(`${specPath(key)}.go`).catch(() => null))?.trim();
      if (!cmd) continue;
      await exec("rm", ["-f", `${specPath(key)}.go`]);
      busy.set(key, cmd === "create" ? "creating" : "saving");
      errors.delete(key);
      cx.notify();
      try {
        await result(key, await request(key, cmd, cx, created));
      } catch (e) {
        errors.set(key, String(e?.message ?? e));
        await result(key, `Error: ${e?.message ?? e}`);
      }
      busy.delete(key);
      cx.notify();
    }
  }));
}

async function request(key, cmd, cx, created) {
  const d = drafts()[key];
  if (cmd === "get") {
    const spec = d.task ? await pageSpec(key) : draftSpec(key);
    const text = JSON.stringify(spec, null, 2);
    await exec("sh", ["-c", 'printf "%s\\n" "$1" > "$2"', "sh", text, specPath(key)]);
    return text;
  }
  if (cmd !== "save" && cmd !== "create") throw new Error(`no such command: ${cmd} (get, save or create)`);
  const spec = JSON.parse((await readTextFile(specPath(key))) ?? "null");
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error(`${specPath(key)} isn't a JSON object: run get first`);
  if (d.task) {
    if (cmd === "create") throw new Error(`It's created already, as ${d.task}: save to change it`);
    const skipped = await savePage(key, spec);
    staleTask(d.task);
    return `Saved to ${d.task}.${notSet(skipped)}`;
  }
  const skipped = await saveDraft(key, spec);
  if (cmd === "save") return `Saved to the draft.${notSet(skipped)}`;
  const { page, skipped: left } = await create(key);
  const id = page.properties.ID?.unique_id ? keyOf(page) : null;
  update(key, { task: id ?? page.id, page: page.id });
  created(key, id, cx);
  return `Created ${id ?? "the task"}: ${page.url}${notSet(left)}`;
}

const notSet = (skipped) => (skipped.length ? `\nNot set: ${skipped.join("; ")}` : "");

// The draft's spec: its fields as they stand in the form (typed, not yet saved, included).
function draftSpec(key) {
  const d = drafts()[key];
  const st = states.get(key);
  return { title: st ? st.title.value().trim() : d.title, properties: d.props ?? {}, body: st ? st.body.value() : d.body };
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

// Into the draft (and its form): checked against the database, so the agent hears about a bad value now.
async function saveDraft(key, spec) {
  const d = drafts()[key];
  const { schema, people } = await target(d.space);
  const { skipped } = toProperties(spec, schema, people);
  const title = String(spec.title ?? d.title ?? "").trim(), body = String(spec.body ?? d.body ?? "");
  update(key, { title, body, props: spec.properties ?? {} });
  const st = states.get(key);
  if (st) { st.title.set_value(title); st.body.set_value(body); }
  return skipped;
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
    default: return null;
  }
}

// Creates the Notion page from the draft (assigned to whoever connected Notion unless it names people):
// { page, skipped }. The draft's form goes: the panel shows the task's page from here on.
async function create(key) {
  const d = drafts()[key];
  const { config, token, source, schema, people } = await target(d.space);
  const { properties, skipped } = toProperties({ title: d.title || "Untitled", properties: d.props }, schema, people);
  if (schema.Assignee?.type === "people" && !properties.Assignee && config.assignee) properties.Assignee = { people: [{ id: config.assignee }] };
  const blocks = bodyBlocks(d.body);
  const page = await notion(token, "pages", { parent: { type: "data_source_id", data_source_id: source }, properties, children: blocks.slice(0, 100) });
  for (let i = 100; i < blocks.length; i += 100) await notion(token, `blocks/${page.id}/children`, { children: blocks.slice(i, i + 100) }, "PATCH");
  states.get(key)?.title.release(); states.get(key)?.body.release();
  states.delete(key);
  return { page, skipped };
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
    if (!busy.has(key) && !tried.has(chat.id)) { tried.add(chat.id); run(key, chat, cx); }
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
const STATUS = { starting: "Starting the chat…", saving: "Saving the spec…", creating: "Creating the task in Notion…" };
const status = (t, key) => (el) => el
  .when(busy.has(key), (el) => el.child(spinner(t, STATUS[busy.get(key)])))
  .when(errors.has(key), (el) => el.child(h_flex().gap(8).items_center()
    .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.blocked).child(errors.get(key)))
    .when(!chatOf(key) && !busy.has(key), (el) => el.child(button(t, "draft-retry", "Retry", (cx) => startConversion(key, cx), false)))));

// The draft's form (ctx.task: its key): the card to write before the chat, the spec as it stands during it.
export function draftPage(ctx) {
  const { t, task: key } = ctx;
  const d = drafts()[key];
  const st = states.get(key);
  if (!d || !st) return label(t, "This draft is gone");
  const chat = chatOf(key);
  const field = (el) => el.w_full().px(8).py(6).rounded(6).border_1().border_color(t.border).bg(t.background).text_color(t.foreground);
  const props = Object.entries(d.props ?? {});
  return v_flex().gap(12).px(4).pb(20)
    .child(field(Input.new(st.title)).text_size(17).font_bold())
    .when(props.length > 0, (el) => el.child(v_flex().gap(4).children(props.map(([name, v]) => h_flex().gap(8).items_start()
      .child(div().w("35%").max_w(150).flex_none().truncate().text_size(12.5).text_color(t.muted).child(name))
      .child(div().flex_1().min_w(0).text_size(13).text_color(t.foreground).child(Array.isArray(v) ? v.join(", ") : String(v)))))))
    .child(field(Textarea.new(st.body)).text_size(13.5))
    .when(!chat && !busy.has(key), (el) => el.child(h_flex().child(button(t, "draft-notion", "Create in Notion", (cx) => { startConversion(key, cx); cx.notify(); },
      true, "mods/project-board/notion.svg"))))
    .map(status(t, key));
}

// The chat half of the split panel (key: the draft, from chatDraft).
export function draftChat(t, key, cx) {
  const d = drafts()[key];
  const chat = chatOf(key);
  return v_flex().size_full().min_h(0)
    .child(h_flex().flex_none().h(44).px(14).gap(8).items_center()
      .child(svg("mods/project-board/notion.svg").size(13).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(d.task ? `Drafting ${d.task}` : "Drafting a Notion task"))
      .when(Boolean(d.task), (el) => el.child(div().id("draft-end").flex_none().px(8).py(3).rounded(6).text_size(12).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("End the chat; the task stays")
        .on_click((_e, cx) => { endChat(key); cx.notify(); }).child("End chat"))))
    .child(div().flex_none().px(14).map(status(t, key)))
    .child(div().h(1).flex_none().bg(t.border))
    .child(embed(t, key, chat, cx));
}

// Run under `herdr-app check`.
export function check() {
  const people = [{ id: "u1", name: "Ann Lee" }];
  if (propValue({ type: "people" }, ["ann lee"], people)?.people[0].id !== "u1" || propValue({ type: "people" }, "Bob", people) !== null) throw new Error("draft people value is wrong");
  if (propValue({ type: "multi_select" }, "x")?.multi_select[0].name !== "x" || propValue({ type: "date" }, "soon") !== null || propValue({ type: "number" }, "3")?.number !== 3) throw new Error("draft propValue is wrong");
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
