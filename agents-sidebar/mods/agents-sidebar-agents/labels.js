// Copy of subagents-shepherdr/labels.js (mods can't import across mods): keep the two the same. Both use one labels.json.
// A sub-agent's or side chat's label for the list, following the conversation: after each turn it finishes, Haiku
// (claude -p) titles the conversation so far, and that title is kept (data/subagents-shepherdr/labels.json) so an
// ended one keeps its last. Until the first is made: the label the agent gave it when starting it
// (hc run --label title="…"), else the first line of its first prompt. Chat sessions run with -p get no Claude
// Code ai-title, which is how the agents sidebar's own rows follow along. A template's own paragraph ("You are a
// sub-agent: …") in front of the task is dropped, and so are tags (<hc from=…>, system reminders). A side chat's
// transcript starts with the agent's conversation it forked: only messages from `since` on count.
import { appHome, checking, exec, home, readTextFile, writeTextFile } from "herdr";

const MAX = 80;
const CONTEXT = 6000; // the conversation's last characters Haiku reads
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

async function save(chat, entry) {
  for (let i = 0; i < 3; i++) {
    if ((saved?.[chat]?.turn ?? 0) >= entry.turn && saved[chat].label) return; // another panel titled this turn: keep its
    const next = JSON.stringify({ ...saved, [chat]: entry }, null, 1);
    try {
      if (savedText == null) await exec("mkdir", ["-p", STORE().replace(/\/[^/]+$/, "")]);
      await writeTextFile(STORE(), next, savedText);
      saved = JSON.parse(next); savedText = next;
      return;
    } catch { await load(true); } // another panel wrote it: read it again and redo
  }
}

async function generate(chat, since) {
  const convo = (await messages(chat, since)).map((m) => `${m.role === "user" ? "Person" : "Agent"}: ${clean(m.text)}`).join("\n\n").slice(-CONTEXT);
  if (!convo) return null;
  const claude = (await exec("test", ["-x", `${home()}/.local/bin/claude`])).code === 0 ? `${home()}/.local/bin/claude` : "claude";
  // No settings (so no plugins or their hooks, which would talk to it as an agent), MCP servers or tools.
  const r = await exec(claude, ["-p", "--model", "haiku", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "",
    "--system-prompt", "You title conversations between a person and an AI coding agent: 2 to 6 words saying what it's about now. Reply with the title only, no quotes or end punctuation.",
    "--tools", "", "--", `The end of the conversation:\n\n${convo}`], { cwd: home(), timeout: 60000 });
  const title = r.code === 0 ? r.stdout.trim().split("\n")[0].replace(/^["'#*\s]+|["'*\s.]+$/g, "") : "";
  return title && title.split(/\s+/).length <= 8 ? cut(title) : null; // anything longer isn't a title
}

// The label, or null while there's none (yet): `cx` redraws once one is read or made. `turn` is the live one's turn
// count (null once it ended), `working` whether that turn is still running, `given` the label it was started with.
export function labelOf(chat, { since = 0, turn = null, working = false, given = null } = {}, cx) {
  if (!chat) return null;
  const f = found.get(chat) ?? found.set(chat, { first: null, firstTurn: undefined, busy: false, genBusy: false }).get(chat);
  if (!saved && !f.busy) {
    f.busy = true;
    cx.spawn(async (cx) => { await load().catch(() => {}); f.busy = false; cx.notify(); });
    return given;
  }
  const s = saved?.[chat];
  // A new title once a turn it hasn't titled is over (not while `herdr-app check` renders this).
  if (saved && turn && !working && (s?.turn ?? 0) < turn && !f.genBusy && !checking()) {
    f.genBusy = true;
    cx.spawn(async (cx) => {
      // The other panel's copy (agents list / sub-agents list) may have titled this turn already: use its.
      await load(true).catch(() => {});
      if ((saved?.[chat]?.turn ?? 0) >= turn) { f.genBusy = false; cx.notify(); return; }
      let label = null;
      try { label = await generate(chat, since); } catch {}
      await save(chat, { label: label ?? s?.label ?? null, turn }).catch(() => {});
      f.genBusy = false;
      cx.notify();
    });
  }
  if (s?.label) return s.label;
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
