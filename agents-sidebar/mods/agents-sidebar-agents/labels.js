// Copy of subagents-shepherdr/labels.js (mods can't import across mods): keep the two the same. Both use one labels.json.
// A sub-agent's or side chat's label for the list, following the conversation: after each turn it finishes, Haiku
// (claude -p) titles the conversation so far, and that title is kept (data/subagents-shepherdr/labels.json) so an
// ended one keeps its last. A label the agent gave it when starting it (hc run --label title="…") is fixed: it
// stays and no Haiku title replaces it. One started as a .claude/agents type (--label agent=style-reviewer) is named
// by that type ("Style reviewer"), over either: a noun for its role, which a title or the brief may not be. One with
// no title yet, ended or idle (a revived sub-agent has no title label), gets a Haiku title once. Until the first is
// made otherwise: the first line of its first prompt. Chat sessions run with -p get no Claude
// Code ai-title, which is how the agents sidebar's own rows follow along. A template's own paragraph ("You are a
// sub-agent: …") in front of the task is dropped, and so are tags (<hc from=…>, system reminders). A side chat's
// transcript starts with the agent's conversation it forked: only messages from `since` on count.
import { appHome, checking, exec, home, readTextFile, writeTextFile } from "herdr";

const MAX = 80;
const found = new Map(); // chat -> { first, firstTurn, busy, genBusy }
const STORE = () => `${appHome()}/data/subagents-shepherdr/labels.json`;
let saved = null; // chat -> { label, turn }, once read
let savedText = null;

const clean = (text) => text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<[^>]+>/g, "").trim();
const cut = (s) => (s.length > MAX ? s.slice(0, MAX - 1).trimEnd() + "…" : s || null);

function firstLine(text) {
  let s = clean(text);
  if (/^You are a sub-agent\b/.test(s) && s.includes("\n\n")) s = s.slice(s.indexOf("\n\n")).trim();
  s = s.replace(/^\[[^\]]*\]\s*/, "").split("\n").find((l) => l.trim())?.trim().replace(/\s+/g, " ") ?? "";
  return cut(s);
}

// [{ role, text }] from the chat's Claude Code transcript, from `since` on.
async function messages(chat, since) {
  const reg = JSON.parse((await readTextFile(`${appHome()}/data/herdr-chat/chats/${chat}.json`)) ?? "null");
  if (!reg?.sessionFile) return [];
  const r = await exec("grep", ["-E", '"type":"(user|assistant)"', reg.sessionFile]);
  const out = [];
  for (const l of r.stdout.split("\n")) {
    try {
      const d = JSON.parse(l);
      if (d.isMeta || (since && Date.parse(d.timestamp) < since)) continue;
      const c = d.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : "";
      if (text.trim()) out.push({ role: d.type, text });
    } catch {}
  }
  return out;
}

// `fresh` reads the file again (another panel's copy may have written it); `saved` keeps the old value meanwhile,
// so a row never drops back to its given label while the read runs.
async function load(fresh = false) {
  if (saved && !fresh) return saved;
  const text = await readTextFile(STORE()).catch(() => null);
  try { saved = JSON.parse(text ?? "{}"); } catch { saved = saved ?? {}; }
  savedText = text;
  return saved;
}

async function save(chat, entry, force = false) {
  for (let i = 0; i < 3; i++) {
    if (!force && ((saved?.[chat]?.turn ?? 0) >= entry.turn && saved?.[chat]?.label || saved?.[chat]?.fixed)) return; // another panel titled this turn: keep its
    const next = JSON.stringify({ ...saved, [chat]: entry }, null, 1);
    try {
      if (savedText == null) await exec("mkdir", ["-p", STORE().replace(/\/[^/]+$/, "")]);
      await writeTextFile(STORE(), next, savedText);
      saved = JSON.parse(next); savedText = next;
      return;
    } catch { await load(true); } // another panel wrote it: read it again and redo
  }
}

// Haiku titles the main thread, not the latest exchange: the opening task in full, the person's later messages cut
// short (follow-ups that iterate on it), the agent's first reply (a terse "OI-94" says little), and the current
// title, which it keeps unless the goal really moved on.
async function generate(chat, since, prev) {
  const ms = (await messages(chat, since)).map((m) => ({ ...m, text: clean(m.text) })).filter((m) => m.text);
  const asks = ms.filter((m) => m.role === "user").map((m) => m.text);
  if (!asks.length) return null;
  const reply = ms.find((m) => m.role === "assistant")?.text.slice(0, 800) ?? "";
  const later = asks.slice(1).map((t) => "- " + (t.length > 300 ? t.slice(0, 300) + "…" : t)).join("\n").slice(-2500);
  const prompt = [`The task it was started with:\n${asks[0].slice(0, 2500)}`, reply && `The agent's first reply:\n${reply}`,
    later && `The person's later messages, oldest first:\n${later}`, prev && `Its current title: ${prev}`].filter(Boolean).join("\n\n");
  const claude = (await exec("test", ["-x", `${home()}/.local/bin/claude`])).code === 0 ? `${home()}/.local/bin/claude` : "claude";
  // No settings (so no plugins or their hooks, which would talk to it as an agent), MCP servers or tools.
  const r = await exec(claude, ["-p", "--model", "haiku", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "",
    "--system-prompt", "You title conversations between a person and an AI coding agent: 2 to 6 words naming the conversation's main thread, the goal it was started for as it has evolved. Make it a noun phrase naming the agent or the work, not a command: 'Booklet builder' or 'Login bug fix', never 'Build booklet' or 'Fix login bug'. Later messages that refine, fix, test or iterate on that same work don't change it; only a clear move to a different goal does. If the current title still fits (and is a noun phrase), reply with it unchanged. Reply with the title only, no quotes or end punctuation.",
    "--tools", "", "--", prompt], { cwd: home(), timeout: 60000 });
  const title = r.code === 0 ? r.stdout.trim().split("\n")[0].replace(/^["'#*\s]+|["'*\s.]+$/g, "") : "";
  return title && title.split(/\s+/).length <= 8 ? cut(title) : null; // anything longer isn't a title
}

// A .claude/agents type as a label: "style-reviewer" (or a plugin's "coderabbit:code-reviewer") → "Style reviewer".
// Not the catch-all types, which say nothing of the role.
function typeLabel(agent) {
  const n = agent?.replace(/^[\w-]+:/, "");
  return n && !/^(general-purpose|claude)$/i.test(n) ? cut(n[0].toUpperCase() + n.slice(1).replace(/[-_]+/g, " ")) : null;
}

// The label, or null while there's none (yet): `cx` redraws once one is read or made. `turn` is the live one's turn
// count (null once it ended), `working` whether that turn is still running, `given` the label it was started with.
// `fixed`: `given` is a title the agent set (hc run --label title=…): it stays, no Haiku title, and is saved so the
// ended row keeps it too. `agent`: its .claude/agents type (hc run --label agent=…), which names it.
export function labelOf(chat, { since = 0, turn = null, working = false, given = null, fixed = false, agent = null } = {}, cx) {
  if (!chat) return null;
  const typed = typeLabel(agent);
  if (typed) return typed;
  const f = found.get(chat) ?? found.set(chat, { first: null, firstTurn: undefined, busy: false, genBusy: false }).get(chat);
  if (!saved && !f.busy) {
    f.busy = true;
    cx.spawn(async (cx) => { await load().catch(() => {}); f.busy = false; cx.notify(); });
    return given;
  }
  const s = saved?.[chat];
  if (fixed && given) {
    if ((s?.label !== cut(given) || !s?.fixed) && !f.genBusy && !checking()) {
      f.genBusy = true;
      cx.spawn(async () => { await load(true).catch(() => {}); await save(chat, { label: cut(given), turn: 0, fixed: true }, true).catch(() => {}); f.genBusy = false; });
    }
    return cut(given);
  }
  // A new title once a turn it hasn't titled is over; one with none yet, ended or idle, once (not while `herdr-app
  // check` renders this).
  const due = turn ? (s?.turn ?? 0) < turn : !s && !f.tried; // `tried`: once, even if it couldn't be saved
  if (saved && due && !working && !s?.fixed && !f.genBusy && !checking()) {
    f.genBusy = true;
    f.tried = true;
    cx.spawn(async (cx) => {
      // The other panel's copy (agents list / sub-agents list) may have titled this turn already: use its.
      await load(true).catch(() => {});
      if (turn ? (saved?.[chat]?.turn ?? 0) >= turn : saved?.[chat]) { f.genBusy = false; cx.notify(); return; }
      let label = null;
      try { label = await generate(chat, since, s?.label); } catch {}
      await save(chat, { label: label ?? s?.label ?? null, turn: turn ?? 0 }).catch(() => {});
      f.genBusy = false;
      cx.notify();
    });
  }
  // A task's agent (started from the project board as "OI-1068 Title") keeps its ID in front of Haiku's title: the
  // board matches agents to cards by it, and the person scans for it.
  const id = given?.match(/^[A-Z][A-Z0-9]*-\d+\b/)?.[0];
  if (s?.label) return id && !s.label.includes(id) ? cut(`${id} ${s.label}`) : s.label;
  if (given) return cut(given);
  if (!f.first && !f.busy && f.firstTurn !== turn) {
    f.busy = true;
    f.firstTurn = turn;
    cx.spawn(async (cx) => {
      try { f.first = firstLine((await messages(chat, since)).find((m) => m.role === "user" && firstLine(m.text))?.text ?? ""); } catch {}
      f.busy = false;
      if (f.first) cx.notify();
    });
  }
  return f.first;
}
