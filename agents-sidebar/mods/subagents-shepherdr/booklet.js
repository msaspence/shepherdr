// The booklet builder: a sub-agent of the agent that writes its build booklet (the build-booklet skill), so the
// agent's own chat stays quiet. Started by /build-booklet (shepherdr-chat) and the Booklet tab's Build / Update
// (build-booklet), both through globalThis.shepherdr.buildBooklet.
//
// A chat host as the Sub-agents tab starts one (main.js revive): `hc run --parent <agent>`, so it's listed with the
// agent's sub-agents and ends with it. Unlike the others it starts as a fork of the agent's session (serve --fork-from),
// so it knows what was built and why, and it never reports back (HERDR_CHAT_STANDALONE). Its shepherdr.side-since label
// is when it started: its chat shows only what came after the copied conversation (shepherdr-chat's copied()).
// It writes only the agent's booklet (data/build-booklet/booklets/<agent terminal>.json, with the agent's other state),
// and sets the booklet's terminal to the agent's, so the booklet shows in the
// agent's Booklet tab and comments on it go to the agent. One per agent, briefed again for each update.
import { agents, appHome, exec, hc, home, notify, panes, readTextFile, setShared, terminals } from "herdr";
import { randomBytes } from "crypto";
import { SINCE } from "./side.js";

const KIND = "shepherdr.booklet"; // its version: one started with older tools or brief isn't reused
const VERSION = "5";
// Each agent's booklet: one file, named by its terminal (as the context panel keys its per-agent state).
const BOOKLETS = () => `${appHome()}/data/build-booklet/booklets`;
const bookletFile = (main) => `${BOOKLETS()}/${main}.json`;
// A permission rule's path: under home as ~/…, else absolute (//…).
const rulePath = (p) => (p.startsWith(`${home()}/`) ? `~${p.slice(home().length)}` : `/${p}`);
const readJson = async (path) => JSON.parse((await readTextFile(path)) ?? "null");
const chatsDir = () => `${appHome()}/data/herdr-chat`;
const live = (addr) => terminals().find((t) => t.address === addr && t.state === "live");

// Read anything, write only booklets; dontAsk denies the rest rather than asking.
const tools = (main, transcriptDir) => [
  "--permission-mode", "dontAsk", "--strict-mcp-config", "--model", "sonnet", "--effort", "medium", // summarising, not reasoning: Opus is overkill
  // Outside the project: dontAsk would refuse even reading them. The transcript's, to catch up when briefed again.
  "--add-dir", BOOKLETS(), ...(transcriptDir ? ["--add-dir", transcriptDir] : []),
  "--allowedTools", "Read", "Grep", "Glob", "Skill", `Write(${rulePath(bookletFile(main))})`, `Edit(${rulePath(bookletFile(main))})`,
  ...["git log", "git diff", "git show", "git status", "ls", "cat", "head", "wc", "grep", "find", "python3 -m json.tool"].map((c) => `Bash(${c}:*)`),
];
const prompt = (main) => `# You are the booklet builder

The conversation above is the agent session in Herdr terminal ${main}, copied in when you were started, so you know what it built and why. You are not that session: its tasks and open questions aren't yours. Your one job is writing its build booklet (the build-booklet skill). Comments on the booklet go to that agent, which answers them and keeps the booklet up to date: you don't. Nothing you write goes back to that agent.

- Write the booklet to ${bookletFile(main)}, and nothing else (other writes are denied). Don't change the project.
- You're in the project's folder: run git there as it is (git diff, git log…), not with -C, which is denied.
- Set the booklet's "terminal" to ${main}, not your own $HC_TERMINAL_ID: the booklet then shows in that agent's Booklet tab, and the person's comments on it go to that agent, not you.
- Don't open the booklet in a tab: it shows in the context panel's Booklet tab by itself.
- Your last reply is the skill's terminal box lid.`;

// A new builder for `main`, forked from its session: { address, chat }.
async function start(main, cwd, reg) {
  const cfg = await readJson(`${appHome()}/mods/shepherdr-chat/config.json`);
  if (!cfg?.host) throw new Error('mods/shepherdr-chat/config.json has no "host"');
  const hex = randomBytes(4).toString("hex"), chat = `c-${hex}`, name = `booklet-${hex}`, dir = reg.cwd ?? cwd;
  const parentChat = live(main)?.labels?.["herdr-chat.chat"];
  const r = await hc(["run", "--bg", "--json", "--no-notify", "--parent", main, "--name", name, "--cwd", dir,
    "--label", `herdr-chat.chat=${chat}`, "--label", "herdr-chat.role=subagent", "--label", "herdr-chat.provider=claude",
    "--label", "title=Booklet builder", "--label", `${KIND}=${VERSION}`, "--label", `${SINCE}=${Date.now()}`,
    "--", "/usr/bin/env", ...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), ...(cfg.hc ? [`HERDR_CHAT_HC=${cfg.hc}`] : []), "HERDR_CHAT_STANDALONE=1",
    cfg.host, "serve", "--chat", chat, "--cwd", dir, "--state-dir", chatsDir(), "--app-home", appHome(), "--provider", "claude",
    "--fork-from", reg.sessionFile, "--sub-parent", main, ...(parentChat ? ["--sub-parent-chat", parentChat] : []), "--sub-name", name,
    ...(cfg.claude ? ["--claude", cfg.claude] : []),
    "--", ...tools(main, reg.sessionFile.replace(/\/[^/]*$/, "")), "--append-system-prompt", prompt(main)]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  return { address: JSON.parse(r.stdout).address ?? null, chat };
}

// `main`'s live builders, newest first.
const builders = (main) => terminals().filter((t) => t.state === "live" && t.parent === main && t.labels?.[KIND])
  .sort((a, b) => (Number(b.labels[SINCE]) || 0) - (Number(a.labels[SINCE]) || 0));

const booting = new Map(); // main -> until when (ms) its builder counts as working while it's briefed
// `ask`: what to cover, if anything. Errors are toasts.
export async function startBooklet(main, cwd, ask = "") {
  const old = bookletBuilder(main); // before booting: that would make it look busy
  if (old?.working && old.chat) return old; // already at it
  booting.set(main, Date.now() + 120000);
  try { return await brief(main, cwd, ask, old); }
  catch (e) { notify({ title: "Couldn't build the booklet", body: String(e?.message ?? e), level: "error" }); throw e; }
  finally { booting.set(main, Date.now() + 5000); } // its status catches up
}
// A current builder is briefed again (its fork is from when it started, so it's pointed at the agent's transcript for
// what came since), else a new one ends the others. A booklet the agent has is updated, not written again.
async function brief(main, cwd, ask, old) {
  const chatOf = live(main)?.labels?.["herdr-chat.chat"];
  const reg = chatOf ? await readJson(`${chatsDir()}/chats/${chatOf}.json`).catch(() => null) : null;
  if (!reg?.sessionFile) throw new Error("The agent hasn't started a session yet: send it a message first.");
  if (reg.provider !== "claude") throw new Error("The booklet builder forks a Claude Code session; this agent isn't Claude Code.");
  await exec("mkdir", ["-p", BOOKLETS()]); // for --add-dir and the Write
  const reuse = old?.chat && old.current ? old : null;
  const r = reuse ?? await start(main, cwd, reg);
  if (!reuse) for (const t of builders(main)) if (t.address !== r.address) hc(["kill", t.address]); // their sessions stay on disk
  const file = (await exec("test", ["-f", bookletFile(main)])).code === 0 ? bookletFile(main) : null;
  const text = [
    file ? `Update the build booklet at ${file} with the build-booklet skill (Skill tool), so it shows the session as it is now. Don't start over: read it, keep what's still right, and change only what the work since has changed (evolution included), each with the Edit tool: don't Write the whole file again. If nothing since it was written changed the code, a decision or the design, reply \`No change\` and stop: don't read code or touch the file.`
      : [`Build the build booklet for this session with the build-booklet skill (Skill tool), at ${bookletFile(main)}, in two phases, so the person sees it start at once:`,
        `1. Header first, fast: from what you already know (this conversation and \`git diff --stat\`, nothing deeper), write the booklet with only "title", "meta", "lid" and "parts", plus "building": true. Do this within a minute or so, before reading any code.`,
        "2. Then the content: read what you need and add the other sections (subs, gears, steps, bricks, evolution, quiz), adding each to the file with the Edit tool as it's done, not writing the whole file again. Fix the header too if the reading changes it. The last write leaves \"building\" out."].join("\n"),
    ask && `Cover: ${ask}`,
    reuse && `The session has moved on since you were started: read the end of its transcript, ${reg.sessionFile}, for what happened since.`,
  ].filter(Boolean).join("\n\n");
  const cfg = await readJson(`${appHome()}/mods/shepherdr-chat/config.json`);
  // send waits for a starting host.
  const s = await exec("/usr/bin/env", [...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), cfg.host, "send", "--chat", r.chat,
    "--state-dir", chatsDir(), "--timeout", "90", text]);
  if (s.code !== 0) throw new Error(`Couldn't brief the booklet builder: ${(s.stderr || s.stdout).trim()}`);
  return r;
}

// `main`'s builder: { address, chat, working, current }, or null (none live, none starting).
export function bookletBuilder(main) {
  const t = builders(main)[0];
  const boot = (booting.get(main) ?? 0) > Date.now();
  if (!t) return boot ? { address: null, chat: null, working: true, current: false } : null;
  const raw = agents().find((a) => (a.address ?? a.terminal) === t.address)?.status ?? t.status; // a terminal's own: { app, state }
  const status = typeof raw === "object" ? raw?.state : raw;
  return { address: t.address, chat: t.labels["herdr-chat.chat"], working: boot || status === "working", current: t.labels[KIND] === VERSION };
}

// Its row picked in the agent's Sub-agents tab (the panel switched to it, opened if shut): main.js takes PICK.
export const PICK = "agents-sidebar.subagents-pick";
export function openBookletBuilder(main) {
  const b = bookletBuilder(main);
  if (!b?.chat) return;
  setShared(PICK, { agent: main, key: b.chat, at: Date.now() });
  setShared("agents-sidebar.changes-goto", { agent: main, tab: "subagents-shepherdr", at: Date.now() });
  globalThis.contextPanelShow?.(panes().find((p) => p.terminal === main)?.tab);
}

// For build-booklet (its buttons, card and Summary line) and shepherdr-chat (/build-booklet, its card).
Object.assign((globalThis.shepherdr ??= {}), { buildBooklet: startBooklet, bookletBuilder, openBookletBuilder });
