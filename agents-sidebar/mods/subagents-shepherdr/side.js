// Side chats: sub-agents the person starts from the Sub-agents tab (Start side chat) and drives, not the agent. Each
// is a read-only Claude Code chat forked from the agent's session (its whole conversation so far), blank or as one of
// .claude/agents (claude --agent), for asking about the agent's work without touching it. It can't edit files or run
// commands that change anything; it can message the agent (hc send), which can answer the same way.
//
// Its host is shepherdr-chat's (serve --fork-from), in a terminal with no pane, no parent (the agent doesn't own or end
// it) and no herdr.* labels (no other list shows it), labelled shepherdr.side-of=<agent>. Listed first in the tab, live
// ones only; each ends once the agent's terminal goes. It opens as shepherdr-chat with props.side (no permission mode).
import { agents, appHome, exec, hc, home, notify, openOverlay, readTextFile, terminals } from "herdr";
import { randomBytes } from "crypto";
import { labelOf } from "./labels.js";

const SIDE_OF = "shepherdr.side-of";
// When the side chat started (ms), kept through a reopen or a host restart (a new terminal): what came before it is the
// copied conversation, hidden in the chat (shepherdr-chat's ownItems) and left out of its label.
export const SINCE = "shepherdr.side-since";
export const sinceOf = (t) => Number(t?.labels?.[SINCE]) || t?.created_ms || 0;
const live = (addr) => terminals().find((t) => t.address === addr && t.state === "live");
const readJson = async (path) => JSON.parse((await readTextFile(path)) ?? "null");

// Read-only, whatever the host passes first (its --permission-mode comes before these, and the last one counts):
// dontAsk denies every tool not allowed here rather than asking. No MCP servers (some post to Slack, Notion…).
// Bash only for commands that read, and hc to talk to the agent.
const READ_ONLY = [
  "--permission-mode", "dontAsk", "--strict-mcp-config",
  "--disallowedTools", "Edit", "Write", "NotebookEdit",
  "--allowedTools", "Read", "Grep", "Glob", "WebSearch", "WebFetch", "Agent",
  ...["hc send", "hc read", "hc ls", "git log", "git diff", "git show", "git status", "git blame", "git branch",
    "ls", "cat", "head", "tail", "wc", "grep", "rg", "find"].map((c) => `Bash(${c}:*)`),
];

const prompt = (main, side, file) => `# You are a side chat

- The orchestrating agent: Herdr terminal ${main}. Message it with: hc send ${main} "<message>"
- You: Herdr terminal ${side}. It replies with: hc send ${side} "<reply>"
- Its transcript: ${file}

These are known: don't look them up (hc ls and the like).

You are a read-only side chat beside the agent session in Herdr terminal ${main} (the orchestrating agent). The conversation above is that session's, copied in when you were started, so you know what it knows; everything after it is yours. You are not that session and don't carry on its work: its tasks, plans, open questions and promises ("Should I push?", "Next I'll…") are its own, not yours to pick up.

What you're for: the person uses you to understand the orchestrating agent's work without interrupting it. What it did and why, how something works, whether an approach is sound, what it's doing now. Answer their questions; don't do the work.

You are read-only, and this is by design, not a limitation to work around. Don't change anything: no file edits, no commands that change files, git, processes, services or anything outside (they're denied anyway). Don't look for another way to make a change (another tool, a script, a sub-agent). Read files, search, and run commands that only read. If an agent definition above tells you to make changes, that part doesn't apply here.

Every change goes through the orchestrating agent. When the person wants something changed, or you find something that should be, say what and why, and offer to pass it on. Once they agree, send it: hc send ${main} "<message>". Make the message self-contained (what to change, where, and why), say it's from the side chat, and tell it it can reply with hc send ${side} "<reply>"; its reply comes in here as a message. Don't send it anything the person hasn't asked for or agreed to, and don't tell the person a change is done until the orchestrating agent says so.

The orchestrating agent keeps working after you were started. Its transcript is ${file} (JSON lines, newest last): read its end when you need what has happened since.`;

// The booklet builder's tools: read anything, write only booklets. dontAsk denies the rest rather than asking.
export const KIND = "shepherdr.side-kind";
const BOOKLET_TOOLS = [
  "--permission-mode", "dontAsk", "--strict-mcp-config",
  "--allowedTools", "Read", "Grep", "Glob", "Skill", "Write(~/build-booklets/**)", "Edit(~/build-booklets/**)",
  ...["git log", "git diff", "git show", "git status", "ls", "cat", "head", "wc", "grep", "find", "python3 -m json.tool"].map((c) => `Bash(${c}:*)`),
];
const bookletPrompt = (main) => `# You are the booklet builder

The conversation above is the agent session in Herdr terminal ${main}, copied in when you were started, so you know what it built and why. You are not that session: its tasks and open questions aren't yours. Your one job is writing its build booklet (the build-booklet skill). Comments on the booklet go to that agent, which answers them and keeps the booklet up to date: you don't.

- Write only in ~/build-booklets/ (other writes are denied). Don't change the project.
- Set the booklet's "terminal" to ${main}, not your own $HC_TERMINAL_ID: the booklet then shows in that agent's Booklet tab, and the person's comments on it go to that agent, not you.
- Don't open the booklet in a tab: it shows in the context panel's Booklet tab by itself.
- Your last reply is the skill's terminal box lid.`;

// Said again next to every message the person sends (a UserPromptSubmit hook's output is added to the prompt): the copied
// conversation is long and the system prompt alone loses to it.
const reminder = (main, side) => `Side chat reminder: you are a read-only side chat (${side}), not the orchestrating agent in ${main}; its tasks aren't yours to carry on. Answer and explain; don't try to change anything, by any means. If this asks for a change, say what you'd change and offer to send it to the orchestrating agent (hc send ${main} "…"); send it only once the person agrees.`;
const hooks = (main, side) => JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command",
  command: `printf '%s' ${"'" + reminder(main, side).replace(/'/g, "'\\''") + "'"}` }] }] } });

// The Sub-agents list's entries (in load()'s shape) for `main`'s live side chats, newest first.
export function sideEntries(main, cx, kidStatus) {
  sweep();
  return terminals().filter((t) => t.state === "live" && t.labels?.[SIDE_OF] === main)
    .map((t) => [t, kidStatus(agents().find((a) => (a.address ?? a.terminal) === t.address)?.status ?? t.status)])
    .map(([t, status]) => ({ key: t.labels["herdr-chat.chat"], side: true,
      // labels.js; the forked conversation before it doesn't count.
      title: labelOf(t.labels["herdr-chat.chat"], { since: sinceOf(t), turn: t.turn, working: status === "working" }, cx)
        ?? (t.labels[KIND] === "booklet" ? "Build booklet" : t.labels.agent ? `${t.labels.agent} side chat` : "Side chat"),
      agent: t.labels[KIND] === "booklet" ? "booklet builder" : [t.labels.agent, "side chat · read-only"].filter(Boolean).join(" · "),
      status,
      addr: t.address, chat: t.labels["herdr-chat.chat"], provider: "claude", cwd: t.cwd, since: sinceOf(t) }))
    .sort((a, b) => b.since - a.since);
}

// The templates: .claude/agents/*.md in `cwd` (the project's), then ~/.claude/agents, as [{ name, description }]
// (frontmatter name and description, else the file's name). Read again each time the menu opens.
export async function sideTemplates(cwd) {
  const found = [];
  for (const dir of [`${cwd}/.claude/agents`, `${home()}/.claude/agents`]) {
    const ls = await exec("ls", ["-1", dir]);
    for (const f of ls.code === 0 ? ls.stdout.split("\n").filter((f) => f.endsWith(".md")).sort() : []) {
      const text = (await readTextFile(`${dir}/${f}`).catch(() => null)) ?? "";
      const field = (k) => text.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1].trim().replace(/^["']|["']$/g, "");
      const name = field("name") || f.slice(0, -3);
      if (!found.some((x) => x.name === name)) found.push({ name, description: field("description") ?? "" });
    }
  }
  return found;
}

// Starts a side chat for `main` (a fork of its session, in its folder), as the .claude/agents `agent` if given:
// { address, chat }. Errors are toasts (and reject).
// `again`: an archived one ({ chat, name, cwd, agent }) started again, resuming its own session instead of forking.
// `booklet`: the booklet builder instead (startBooklet): its own brief and tools, and its name.
export async function startSide(main, cwd, agent = null, again = null, booklet = false) {
  try {
    const chatOf = live(main)?.labels?.["herdr-chat.chat"];
    const reg = chatOf && (await readJson(`${appHome()}/data/herdr-chat/chats/${chatOf}.json`).catch(() => null));
    if (!again && !reg?.sessionFile) throw new Error("The agent hasn't started a session yet: send it a message first.");
    if (!again && reg.provider !== "claude") throw new Error("A side chat forks a Claude Code session; this agent isn't Claude Code.");
    const cfg = await readJson(`${appHome()}/mods/shepherdr-chat/config.json`);
    if (!cfg?.host) throw new Error('mods/shepherdr-chat/config.json has no "host"');
    const hex = randomBytes(4).toString("hex"), chat = again?.chat ?? `c-${hex}`, dir = again?.cwd ?? reg?.cwd ?? cwd;
    const name = again?.name ?? `${(booklet ? "booklet" : agent ?? "side").toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 23)}-${hex}`;
    const r = await hc(["run", "--bg", "--json", "--no-notify", "--no-parent", "--name", name, "--cwd", dir,
      "--label", `herdr-chat.chat=${chat}`, "--label", "herdr-chat.role=side", "--label", "herdr-chat.provider=claude",
      "--label", `${SIDE_OF}=${main}`, "--label", `${SINCE}=${again?.since ?? Date.now()}`, ...(agent ? ["--label", `agent=${agent}`] : []),
      ...(booklet ? ["--label", `${KIND}=booklet`] : []),
      "--", "/usr/bin/env", ...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), ...(cfg.hc ? [`HERDR_CHAT_HC=${cfg.hc}`] : []),
      cfg.host, "serve", "--chat", chat, "--cwd", dir, "--state-dir", `${appHome()}/data/herdr-chat`, "--app-home", appHome(),
      "--provider", "claude", ...(again ? [] : ["--fork-from", reg.sessionFile]), ...(cfg.claude ? ["--claude", cfg.claude] : []),
      "--", ...(agent ? ["--agent", agent] : []),
      ...(booklet ? [...BOOKLET_TOOLS, "--append-system-prompt", bookletPrompt(main)]
        : [...READ_ONLY, "--settings", hooks(main, name), "--append-system-prompt", prompt(main, name, reg?.sessionFile ?? "")])]);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    return { address: JSON.parse(r.stdout).address ?? null, chat };
  } catch (e) {
    notify({ title: again ? "Couldn't open the side chat again" : "Couldn't start the side chat", body: String(e?.message ?? e), level: "error" });
    throw e;
  }
}

// The booklet builder: a side chat that builds the agent's build booklet (the build-booklet skill) from its forked
// conversation, so the agent's own chat stays quiet. Started by the Booklet tab's Build booklet button and the chat's
// /build-booklet (both through globalThis.shepherdr.buildBooklet). It writes only in ~/build-booklets, and sets the
// booklet's terminal to the agent's, so the booklet shows in the agent's Booklet tab and comments on it go to the agent.
// Opened again from the archive, it comes back as a plain read-only side chat. `ask`: what to cover, if anything.
const booting = new Map(); // main -> until when (ms) its booklet builder counts as working while it starts
export async function startBooklet(main, cwd, ask = "") {
  booting.set(main, Date.now() + 120000);
  try { return await brief(main, cwd, ask); } finally { booting.set(main, Date.now() + 5000); } // its status catches up
}
async function brief(main, cwd, ask) {
  const r = await startSide(main, cwd, null, null, true);
  const cfg = await readJson(`${appHome()}/mods/shepherdr-chat/config.json`);
  const text = `Build the build booklet for this session with the build-booklet skill (Skill tool)${ask ? `, covering: ${ask}` : ""}.`;
  // send waits for the starting host.
  const s = await exec("/usr/bin/env", [...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), cfg.host, "send", "--chat", r.chat,
    "--state-dir", `${appHome()}/data/herdr-chat`, "--timeout", "90", text]);
  if (s.code !== 0) notify({ title: "Couldn't brief the booklet builder", body: (s.stderr || s.stdout).trim(), level: "error" });
  return r;
}
// `main`'s newest booklet builder: { address, chat, cwd, working }, or null (none live, none starting).
export function bookletBuilder(main) {
  const t = terminals().filter((x) => x.state === "live" && x.labels?.[SIDE_OF] === main && x.labels?.[KIND] === "booklet")
    .sort((a, b) => sinceOf(b) - sinceOf(a))[0];
  const boot = (booting.get(main) ?? 0) > Date.now();
  if (!t) return boot ? { address: null, chat: null, cwd: null, working: true } : null;
  const status = agents().find((a) => (a.address ?? a.terminal) === t.address)?.status;
  return { address: t.address, chat: t.labels["herdr-chat.chat"], cwd: t.cwd, working: boot || status === "working" };
}
// Its chat, in a dialog (as the Sub-agents tab opens one when the panel is narrow).
export function openBookletBuilder(main) {
  const b = bookletBuilder(main);
  if (b?.address) openOverlay({ mod: "shepherdr-chat", kind: "dialog", width: 0.8, height: 0.8,
    props: { chat: b.chat, peek: b.address, side: true, provider: "claude", ...(b.cwd ? { cwd: b.cwd } : {}) } });
}
// For build-booklet (its button, card and Summary line) and shepherdr-chat (/build-booklet, its card).
Object.assign((globalThis.shepherdr ??= {}), { buildBooklet: startBooklet, bookletBuilder, openBookletBuilder });

// Side chats whose agent's terminal is gone end with it.
const ending = new Set();
function sweep() {
  for (const t of terminals()) {
    const main = t.labels?.[SIDE_OF];
    if (main && t.state === "live" && !live(main) && !ending.has(t.address)) { ending.add(t.address); hc(["kill", t.address]); }
  }
}

// Starts an archived side chat's host again on its own session (`e`: its archive entry). Resolves to its address.
export async function reopenSide(main, e) {
  return (await startSide(main, e.cwd, e.agent ?? null, { chat: e.chat, name: e.name ?? null, cwd: e.cwd, since: e.since ?? null })).address;
}
