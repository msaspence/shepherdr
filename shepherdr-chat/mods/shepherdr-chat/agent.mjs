#!/usr/bin/env node
// agent.mjs: start a first-class agent, a shepherdr-chat chat tab of its own in a space, working on its first message.
//   agent.mjs [--space <id|name>] [--cwd <dir>] [--title <tab name>] [--session <id|file>] [--provider claude|codex|pi] [--focus] "<first message>"
// Not a sub-agent: no parent, no report back. The tab opens in the background (--focus shows it), the host starts at
// once (as connection.js's ensureHost starts it, so the tab's chat finds it running), and the message goes in with
// `herdr-chat-host send`. --space: default the caller's (its terminal's, or a parent's, herdr.space label). --cwd:
// default here. --session: resume that session (the message is then sent as is, without the brief's preamble).
// Talks to hc and the app's socket: from Claude Code, run it with the sandbox off.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const PREAMBLE = `You're an agent of your own in the person's Herdr space, not a sub-agent: another agent started you for the task below, and the person follows you here in your chat. Nothing you write goes back to that agent and nobody is waiting on a report. Work it through to done (its ticket, its branch, its PR) as you would a task the person gave you directly, and ask them here (AskUserQuestion) when a decision is theirs.`;

const die = (m) => { process.stderr.write(`agent.mjs: ${m}\n`); process.exit(2); };
const argv = process.argv.slice(2), flags = {}, rest = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--focus") flags.focus = true;
  else if (/^--(space|cwd|title|session|provider)$/.test(a)) flags[a.slice(2)] = argv[++i] ?? die(`${a} needs a value`);
  else if (a.startsWith("--")) die(`unknown option ${a}`);
  else rest.push(a);
}
const message = rest.join(" ").trim();
if (!message) die('usage: agent.mjs [--space <id|name>] [--cwd <dir>] [--title <name>] [--session <id|file>] [--provider claude] [--focus] "<first message>"');

const appHome = process.env.HERDR_APP_HOME || `${homedir()}/.config/herdr-app`;
const json = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return {}; } };
const cfg = json(`${appHome}/mods/shepherdr-chat/config.json`);
if (!cfg.host) die("mods/shepherdr-chat/config.json names no host");
const mine = json(`${appHome}/data/herdr-chat/settings.json`); // the person's settings (connection.js readConfig)
const hcBin = cfg.hc || "hc";
const run = (cmd, args, input) => execFileSync(cmd, args, { encoding: "utf8", input, stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"] });
const hc = (...args) => run(hcBin, args);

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
  "--timeout", "90", flags.session ? message : `${PREAMBLE}\n\n${message}`]);
process.stdout.write(JSON.stringify({ chat, space: space.id, spaceName: space.name, cwd, host: started.address }) + "\n");
