#!/usr/bin/env node
// agent.mjs: start a first-class agent, a shepherdr-chat chat tab of its own in a space, working on its first message.
//   agent.mjs [--space <id|name>] [--cwd <dir>] [--title <tab name>] [--session <id|file>] [--provider claude|codex|pi] [--focus] [--report-to <terminal>] "<first message>"
//   agent.mjs --report <chat|terminal> [--title <its name>] "<report>"
//   agent.mjs --watch <chat|terminal> [--title <its name>]
// Not a sub-agent: no parent, no report back. The tab opens in the background (--focus shows it), the host starts at
// once (as connection.js's ensureHost starts it, so the tab's chat finds it running), and the message goes in with
// `herdr-chat-host send`. --space: default the caller's (its terminal's, or a parent's, herdr.space label). --cwd:
// default here. --session: resume that session (the message is then sent as is, without the brief's preamble).
// --watch: the caller subscribes to another agent: each time that agent's turn ends (done, blocked, error) the caller
// is sent a note with its transcript, to read for what it's waiting on, and how to ask it if that isn't clear. A
// watcher terminal (watch-<its chat>) follows `hc events` on the chat's host label, so it outlives a restarted host;
// it ends with `hc kill`, or with the caller (it's the caller's child). --report-to <terminal>: that agent watches the
// new one, rather than the brief asking for a report it may forget. --report sends a message, headed, to a chat's
// host as it runs now (the registry's terminal: a restarted host has a new address); a question to a watched agent.
// Talks to hc and the app's socket: from Claude Code, run it with the sandbox off.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const PREAMBLE = (watched) => `You're an agent of your own in the person's Herdr space, not a sub-agent: another agent started you for the task below, and the person follows you here in your chat. ${watched ? "That agent is waiting on your work: it's told whenever your turn ends and reads your conversation, so say plainly where you are (your PR's link once it's up, what's left, what you're stuck on); it may ask you questions here." : "Nothing you write here goes back to that agent and nobody is waiting on a report."} Work it through to done (its ticket, its branch, its PR) as you would a task the person gave you directly, and ask them here (AskUserQuestion) when a decision is theirs.`;
const die = (m) => { process.stderr.write(`agent.mjs: ${m}\n`); process.exit(2); };
const argv = process.argv.slice(2), flags = {}, rest = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--focus") flags.focus = true;
  else if (a === "--watch-loop") flags.loop = argv.slice(++i, (i += 2) + 1);
  else if (/^--(space|cwd|title|session|provider|report-to|report|watch)$/.test(a)) flags[a.slice(2)] = argv[++i] ?? die(`${a} needs a value`);
  else if (a.startsWith("--")) die(`unknown option ${a}`);
  else rest.push(a);
}
const message = rest.join(" ").trim();
if (!message && !flags.watch && !flags.loop) die('usage: agent.mjs [--space <id|name>] [--cwd <dir>] [--title <name>] [--session <id|file>] [--provider claude] [--focus] "<first message>"');

const appHome = process.env.HERDR_APP_HOME || `${homedir()}/.config/herdr-app`;
const json = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return {}; } };
const cfg = json(`${appHome}/mods/shepherdr-chat/config.json`);
if (!cfg.host) die("mods/shepherdr-chat/config.json names no host");
const mine = json(`${appHome}/data/herdr-chat/settings.json`); // the person's settings (connection.js readConfig)
const hcBin = cfg.hc || "hc";
const run = (cmd, args, input) => execFileSync(cmd, args, { encoding: "utf8", input, stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"] });
const hc = (...args) => run(hcBin, args);

// --report: the chat's live host (else the terminal as given), sent the report.
if (flags.report) {
  const to = /^c-/.test(flags.report) ? json(`${appHome}/data/herdr-chat/chats/${flags.report}.json`).terminal ?? die(`chat ${flags.report} has no host running`) : flags.report;
  hc("send", to, `[Report from agent ${flags.title ? JSON.stringify(flags.title) : process.env.HC_TERMINAL_ID ?? ""}]\n\n${message}`);
  process.stdout.write(`reported to ${to}\n`);
  process.exit(0);
}
// A terminal's chat (its id outlives a restarted host's terminal), else the terminal itself; and back again.
const chatOf = (t) => (/^c-/.test(t) ? t : JSON.parse(hc("get", t, "--json")).labels?.["herdr-chat.chat"] ?? t);
const hostOf = (c) => (/^c-/.test(c) ? json(`${appHome}/data/herdr-chat/chats/${c}.json`).terminal : c);

// --watch: start the watcher, the caller's child, quiet when it's killed.
function watch(target, title, by = process.env.HC_TERMINAL_ID ?? die("--watch needs HC_TERMINAL_ID (run it from an agent)")) {
  const [it, me] = [chatOf(target), chatOf(by)];
  const nameIt = `watch-${it}-${me}`.replace(/[^\w-]/g, "");
  try { hc("kill", nameIt); } catch {} // one watcher per pair
  hc("run", "--bg", "--no-notify", "--name", nameIt, "--", process.execPath, import.meta.filename, "--watch-loop", it, me, title ?? "");
  return nameIt;
}
if (flags.watch) {
  process.stdout.write(`${watch(flags.watch, flags.title)}: you'll be told each time its turn ends (hc kill it to stop)\n`);
  process.exit(0);
}
// The watcher: follows the watched chat's host, and on a turn's end (from working) tells the subscriber.
// ponytail: an event whose shape it doesn't know is skipped; a missed status leaves the next one to tell.
if (flags.loop) {
  const [it, me, title] = flags.loop, name = title || it;
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const args = ["events", "--json", ...(/^c-/.test(it) ? ["--label", `herdr-chat.chat=${it}`] : ["--terminal", it])];
  const ev = spawn(hcBin, args, { stdio: ["ignore", "pipe", "inherit"] });
  ev.on("exit", (code) => process.exit(code ?? 1));
  const last = {};
  const stateOf = (s) => (typeof s === "string" ? s : s?.state ?? s?.status?.state ?? null);
  for await (const line of createInterface({ input: ev.stdout })) {
    let m; try { m = JSON.parse(line); } catch { continue; }
    for (const t of m.terminals ?? []) last[t.address] = stateOf(t.status); // the snapshot: no note for what's already so
    const p = m.params ?? m, d = p.data ?? {};
    if (!p.terminal) continue;
    if (p.type === "finished") { last[p.terminal] = null; continue; }
    const state = p.type === "status" ? stateOf(d) : p.type === "created" ? stateOf(d.status) : null;
    if (!state) continue;
    const was = last[p.terminal]; last[p.terminal] = state;
    if (was !== "working" || !["done", "idle", "blocked", "error"].includes(state)) continue;
    const reg = /^c-/.test(it) ? json(`${appHome}/data/herdr-chat/chats/${it}.json`) : {};
    const to = hostOf(me);
    if (!to) process.exit(0); // the subscriber's gone
    const why = { blocked: "is blocked, waiting on the person (a permission or a question)", error: "hit an error" }[state] ?? "finished a turn and is idle";
    try {
      hc("send", to, `[Agent ${JSON.stringify(name)} (${it}) ${why}]\n\n` +
        `If you're waiting on it, check whether it's done what you need: ${reg.sessionFile ? `read the end of its transcript, ${reg.sessionFile}` : `\`hc read ${p.terminal}\``}. ` +
        `If that's unclear, ask it (outside the sandbox): \`${import.meta.filename} --report ${it} --title "<your name>" "<question>"\`. ` +
        `Done waiting on it: \`hc kill watch-${it}-${me}\`.`);
    } catch { if (!hostOf(me)) process.exit(0); }
  }
  process.exit(0);
}
// --report-to: that agent watches the new one (below, once it's started).
const reportTo = flags["report-to"] ?? null;

// The layout document's spaces, over `hc connect`.
function spaces() {
  const req = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const out = run(hcBin, ["connect"], `${req(1, "hello", { generation: 1 })}\n${req(2, "doc.get", { name: "herdr-app" })}\n`);
  const doc = out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.id === 2);
  return doc?.result?.value?.spaces ?? die("couldn't read the layout document");
}
function callerSpace() {
  for (let t = process.env.HC_TERMINAL_ID, i = 0; t && i < 20; i++) {
    const info = JSON.parse(hc("get", t, "--json"));
    if (info.labels?.["herdr.space"]) return info.labels["herdr.space"];
    t = info.parent;
  }
  return null;
}
const all = spaces();
const want = flags.space ?? callerSpace() ?? die("not in a space: pass --space <id|name>");
const space = all.find((s) => s.id === want) ?? all.find((s) => s.name === want)
  ?? (() => { const m = all.filter((s) => s.name?.toLowerCase().includes(want.toLowerCase())); return m.length === 1 ? m[0] : die(`no single space matches ${JSON.stringify(want)} (${all.map((s) => s.name).join(", ")})`); })();

const provider = flags.provider ?? "claude";
const cwd = resolve(flags.cwd ?? process.cwd());
const chat = `c-${randomBytes(4).toString("hex")}`;
const stateDir = `${appHome}/data/herdr-chat`;
const agentCfg = mine[provider] && typeof mine[provider] === "object" ? mine[provider] : {};
const env = { ...(mine.env ?? {}), ...(agentCfg.env ?? {}), ...(cfg.node ? { HERDR_CHAT_NODE: cfg.node } : {}) };
const command = agentCfg.command || cfg[provider] || null;
const agentArgs = Array.isArray(agentCfg.args) ? agentCfg.args.map(String) : typeof agentCfg.args === "string" ? [agentCfg.args] : [];
const name = flags.title ?? provider;

// 1. The tab first: the chat's pane in the layout keeps the host from being swept as an orphan.
run("herdr-app", ["do", "tab.new", JSON.stringify({ name: name.length > 32 ? name.slice(0, 31) + "…" : name, space: space.id,
  mod: "shepherdr-chat", focus: Boolean(flags.focus), props: { chat, provider, cwd, ...(flags.session ? { session: flags.session } : {}) } })]);
// 2. Its host, as the chat would start it on its first message.
const started = JSON.parse(hc("run", "--bg", "--json", "--keep", "--no-parent", "--cwd", cwd,
  "--label", `herdr-chat.chat=${chat}`, "--label", "herdr-chat.role=host",
  "--", "/usr/bin/env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
  cfg.host, "serve", "--chat", chat, "--cwd", cwd, "--state-dir", stateDir, "--app-home", appHome, "--provider", provider,
  ...(flags.session ? ["--session", flags.session] : []), ...(command ? [`--${provider}`, command] : []),
  ...(agentArgs.length ? ["--", ...agentArgs] : [])));
// 3. Its first message (send waits for the starting host).
run("/usr/bin/env", [...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), cfg.host, "send", "--chat", chat, "--state-dir", stateDir,
  "--timeout", "90", flags.session ? message : `${PREAMBLE(reportTo)}\n\n${message}`]);
const watcher = reportTo ? watch(chat, name, reportTo) : null;
process.stdout.write(JSON.stringify({ chat, space: space.id, spaceName: space.name, cwd, host: started.address, watcher }) + "\n");
