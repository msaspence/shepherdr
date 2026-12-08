// processes-shepherdr: what the agent is running, in the context panel (agents-sidebar-context-panel). Summary rows
// and a Processes tab list each command the agent started (Claude Code's Bash calls, background or not), titled by
// its package's name and script when it runs one (package.json), else its description cut short, with an icon for
// its kind (Storybook, Vite, Express, a JS front end, Node.js); one listening on a port gets
// a globe that opens it in the default browser. Selecting a row in the tab shows its output (the detail column when
// wide, under the row when narrow); a Summary row opens the tab with it selected. Right-click: kill it, or open it in the browser.
// How: Claude Code runs each command as `zsh -c '… eval '<cmd>' …'` with stdout to a task file; those wrappers under
// the agent's terminal are the list, lsof finds their output file and listening ports, and the session transcript
// beside that file (~/.claude/projects/<project>/<session>.jsonl) has the description. Terminals the agent started
// with `hc run` (its parent) that aren't agents are listed too: titled by their name, output from `hc read`, killed
// with `hc kill`. Local machine only; other agents' commands (not wrapped this way) aren't listed.
// The globe opens in the browser chosen in the palette's "Processes: default browser" dialog (no props: mod.open), else
// the system's; right-clicking it lists every installed browser to open it in once.
// Copies: the right-click menu (props.variant "menu"), the globe's browser list ("browsers"), the dialog, and the
// panel's 1px loader window (props["context-panel"]).
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { readFile } from "fs/promises";
import { checking, closeOverlay, exec, hc, home, notify, openOverlay, props, settings, setShared, shared, terminals, theme } from "herdr";

const MOD = "processes-shepherdr";
const POLL = 3000;
const OUT_BYTES = 32000; // the tail of a process's output that's shown
const GLOBE = `mods/${MOD}/globe.svg`;
const TERM = "mods/workspace-chrome/terminal.svg";
// A process's icon: its kind's (icons/, from Simple Icons) in its brand color, else a terminal.
const icon = (t, p) => svg(p.kind ? `mods/${MOD}/icons/${p.kind.icon}.svg` : TERM).size(14).flex_none()
  .text_color(p.kind ? p.kind.color ?? t.foreground : t.muted);

// ---- Reading the process table ----

// The command a Claude Code Bash wrapper runs, or null for any other process.
export function wrapped(cmd) {
  const m = / && eval '((?:[^']|'\\'')*)'/.exec(cmd);
  return m ? m[1].replace(/'\\''/g, "'") : null;
}

// Listening TCP sockets (lsof -Fpn): pid -> ports.
export function listening(text) {
  const ports = new Map();
  let pid = 0;
  for (const l of text.split("\n")) {
    if (l[0] === "p") pid = Number(l.slice(1));
    else if (l[0] === "n") {
      const port = Number(l.slice(l.lastIndexOf(":") + 1));
      if (port) (ports.get(pid) ?? ports.set(pid, new Set()).get(pid)).add(port);
    }
  }
  return ports;
}

const SNAP = "ps -A -o pid=,ppid=,pgid=,etime=,command=; echo ---; lsof -nP -iTCP -sTCP:LISTEN -Fpn 2>/dev/null; true";
// ps's elapsed time ([[dd-]hh:]mm:ss) in seconds.
export const seconds = (e) => e.split(/[-:]/).map(Number).reverse().reduce((s, n, i) => s + n * [1, 60, 3600, 86400][i], 0);

// A task runs in the copy that started it: a panel, the menu, the loader window. When that copy closes or reloads,
// Herdr drops the task mid-await without running its finally, so a busy flag it set would stay set and stop that
// work until this mod reloads (a frozen process table: processes started since never show). So a busy flag holds
// when its task started (0: none), and one older than LOST counts as a lost task and lets the next one start.
const LOST = 20_000;
const busy = (since) => Date.now() - since < LOST;

// One table for every panel: { at, busy, ps: pid -> { pid, ppid, pgid, age, cmd }, kids: pid -> [pid], ports }.
let snap = { at: 0, busy: 0, ps: new Map(), kids: new Map(), ports: new Map() };
const roots = new Map(); // terminal (an agent, or one it started) -> its program's pid
const argvs = new Map(); // terminal -> its argv
const wanted = new Set(); // agent terminals any panel has asked about
const outputs = new Map(); // wrapper pid -> its stdout file, or null when it isn't a file
const cwds = new Map(); // pid (a wrapper or a process under one) -> its folder now (a command's `cd` moves it)
const packages = new Map(); // folder -> { name, deps: Set } from its package.json, null for none, or when its read started
const transcripts = new Map(); // transcript path -> { descs: command -> description, tried: command -> when, busy }
const tails = new Map(); // output file -> { at, text, busy }

async function refresh(terms) {
  const r = await exec("sh", ["-c", SNAP]);
  const [table, socks = ""] = r.stdout.split("\n---\n");
  const ps = new Map(), kids = new Map();
  for (const l of table.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s(.*)$/.exec(l);
    if (!m) continue;
    const p = { pid: +m[1], ppid: +m[2], pgid: +m[3], age: seconds(m[4]), cmd: m[5] };
    ps.set(p.pid, p);
    (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p.pid);
  }
  snap = { ...snap, ps, kids, ports: listening(socks) };
  for (const term of terms) {
    if (roots.has(term) && ps.has(roots.get(term))) continue;
    const g = await hc(["get", term, "--json"]).catch(() => null);
    try {
      const j = JSON.parse(g?.stdout ?? "");
      if (j.state !== "live") { wanted.delete(term); roots.delete(term); argvs.delete(term); continue; }
      roots.set(term, j.pid);
      argvs.set(term, j.argv ?? []);
    } catch {}
  }
  // Each wrapper's stdout file (its fd 1), and its and its processes' folders.
  const under = (pid) => [pid, ...(kids.get(pid) ?? []).flatMap(under)];
  const pids = [...ps.values()].filter((p) => wrapped(p.cmd) != null).flatMap((p) => under(p.pid));
  if (pids.length) {
    const o = await exec("lsof", ["-a", "-p", pids.join(","), "-d", "1,cwd", "-Ftn"]).catch(() => null);
    for (const pid of pids) if (!outputs.has(pid) && wrapped(ps.get(pid).cmd) != null) outputs.set(pid, null);
    let pid = 0, fd = "", reg = false;
    for (const l of o?.stdout.split("\n") ?? []) {
      if (l[0] === "p") pid = +l.slice(1);
      else if (l[0] === "f") fd = l.slice(1);
      else if (l[0] === "t") reg = l === "tREG";
      else if (l[0] === "n" && fd === "cwd") cwds.set(pid, l.slice(1));
      else if (l[0] === "n" && reg) outputs.set(pid, l.slice(1));
    }
  }
  for (const m of [outputs, cwds]) for (const pid of m.keys()) if (!ps.has(pid)) m.delete(pid);
}

// The Bash calls' descriptions in a transcript, read again when a command isn't in it yet (at most every few
// seconds: a command can start before its call is written there).
function describe(transcript, cmd, cx) {
  let e = transcripts.get(transcript);
  if (!e) transcripts.set(transcript, (e = { descs: new Map(), tried: new Map(), busy: 0 }));
  if (e.descs.has(cmd) || Date.now() - (e.tried.get(cmd) ?? 0) < POLL || busy(e.busy) || checking()) return e.descs.get(cmd) ?? null;
  e.busy = Date.now();
  e.tried.set(cmd, Date.now());
  cx.spawn(async (cx) => {
    const r = await exec("grep", ["-F", '"name":"Bash"', transcript]).catch(() => null);
    for (const line of r?.stdout.split("\n") ?? []) {
      try {
        for (const c of JSON.parse(line).message?.content ?? []) {
          if (c.type === "tool_use" && c.name === "Bash" && c.input?.description) e.descs.set(c.input.command, c.input.description);
        }
      } catch {}
    }
    e.busy = 0;
    cx.notify();
  });
  return null;
}

// Without a description: the command, less a leading `cd <dir> &&`.
const plainTitle = (cmd) => cmd.replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim();

// A description cut to its noun: "Run a ticking loop in the background as a test process" -> "ticking loop".
export const terse = (d) => d
  .replace(/^(run|start|launch|execute|serve|spin up|kick off|boot)\s+/i, "")
  .replace(/\s+in the background\b/i, "")
  .replace(/\b(a|an|the)\s+/gi, "")
  .replace(/\s+(as|for|to|so|that|which|in|on|with|from|and|while|until|via|using)\s.*$/i, "")
  .trim() || d;

// The script a package manager runs in a command ("dev", "storybook"), or null: the first word after npm, pnpm,
// yarn or bun that isn't a flag (with --filter's, -w's … value), `run`, `exec` or `workspace <name>`.
const VALUE_FLAGS = /^(--filter|-F|--workspace|-w|-C|--dir|--prefix|--cwd)$/;
export function scriptOf(cmd) {
  for (const seg of cmd.split(/&&|\|\||;|\|/).reverse()) {
    const w = seg.trim().split(/\s+/);
    const i = w.findIndex((x) => /^(npm|pnpm|yarn|bun)$/.test(x));
    for (let j = i < 0 ? w.length : i + 1; j < w.length; j++) {
      if (VALUE_FLAGS.test(w[j]) || w[j] === "workspace") j++;
      else if (!w[j].startsWith("-") && !/^\d?>/.test(w[j]) && !/^(run|run-script|exec|dlx|x)$/.test(w[j])) return w[j];
    }
  }
  return null;
}

// A JS runtime among the processes' commands (their program's name).
const JS_PROGRAM = /^(node|bun|deno|tsx|ts-node)$/;
const isJs = (cmds) => cmds.some((c) => JS_PROGRAM.test(c.split(/\s+/)[0].split("/").pop()));

// What kind of process it is, for its icon: [file in icons/ (from Simple Icons, CC0), brand color (null: too dark to
// show, so the text's), its programs, the JS packages that mark it]. A process is a kind when one of its commands
// runs one of those programs (any word of the command, by file name: `node …/.bin/vite` runs vite), or a JS runtime
// runs in a package that depends on one of those. First match wins, so the specific comes before the general.
// Adding one: its SVG from https://simpleicons.org into icons/, and a row here.
export const KINDS = [
  // Test runners and tools
  ["storybook", "#FF4785", "storybook start-storybook build-storybook", ""],
  ["vitest", "#00FF74", "vitest", ""],
  ["jest", null, "jest", ""],
  ["cypress", "#69D3A7", "cypress", ""],
  ["mocha", "#8D6748", "mocha", ""],
  ["pytest", "#0A9EDC", "pytest py.test", ""],
  ["eslint", "#4B32C3", "eslint", ""],
  ["prettier", "#F7B93E", "prettier", ""],
  ["biome", "#60A5FA", "biome", ""],
  ["typescript", "#3178C6", "tsc", ""],
  ["prisma", null, "prisma", ""],
  ["tailwindcss", "#06B6D4", "tailwindcss", ""],
  // JS frameworks' dev servers and bundlers
  ["nextdotjs", null, "next", "next"],
  ["nuxt", "#00DC82", "nuxt nuxi", "nuxt"],
  ["astro", "#BC52EE", "astro", "astro"],
  ["remix", null, "remix", "@remix-run/react @remix-run/node"],
  ["gatsby", "#663399", "gatsby", "gatsby"],
  ["expo", null, "expo", "expo"],
  ["electron", "#47848F", "electron electron-forge", "electron"],
  ["tauri", "#24C8D8", "tauri", "@tauri-apps/api"],
  ["angular", null, "ng", "@angular/core"],
  ["svelte", "#FF3E00", "svelte-kit", "@sveltejs/kit"],
  ["vite", "#9135FF", "vite", ""],
  ["webpack", "#8DD6F9", "webpack webpack-dev-server", ""],
  ["rollupdotjs", "#EC4A3F", "rollup", ""],
  ["esbuild", "#FFCF00", "esbuild", ""],
  ["turborepo", "#FF1E56", "turbo", ""],
  ["nx", null, "nx", ""],
  ["lerna", "#C084FC", "lerna", ""],
  // JS back ends, then front ends, by the package's dependencies
  ["nestjs", "#E0234E", "nest", "@nestjs/core"],
  ["fastify", null, "", "fastify"],
  ["hono", "#E36002", "", "hono"],
  ["koa", null, "", "koa"],
  ["express", null, "", "express"],
  ["apollographql", null, "", "@apollo/server apollo-server"],
  ["react", "#61DAFB", "react-native react-scripts", "react"],
  ["vuedotjs", "#4FC08D", "vue-cli-service", "vue"],
  ["svelte", "#FF3E00", "", "svelte"],
  ["solid", "#2C4F7C", "", "solid-js"],
  ["preact", "#673AB8", "", "preact"],
  ["lit", "#324FFF", "", "lit"],
  ["javascript", "#F7DF1E", "", "ember-source @builder.io/qwik alpinejs jquery backbone mithril"],
  // JS runtimes and process managers
  ["nodemon", "#76D04B", "nodemon", ""],
  ["pm2", null, "pm2", ""],
  ["bun", null, "bun bunx", ""],
  ["deno", null, "deno", ""],
  ["nodedotjs", "#5FA04E", "node tsx ts-node", ""],
  // Containers, infrastructure and data stores
  ["docker", "#6172FF", "docker docker-compose", ""],
  ["podman", "#892CA0", "podman", ""],
  ["kubernetes", "#326CE5", "kubectl minikube kind k9s helm", ""],
  ["terraform", "#844FBA", "terraform", ""],
  ["ngrok", null, "ngrok", ""],
  ["caddy", "#1F88C0", "caddy", ""],
  ["nginx", "#009639", "nginx", ""],
  ["postgresql", "#4169E1", "postgres psql pg_ctl", ""],
  ["redis", "#FF4438", "redis-server redis-cli", ""],
  ["mongodb", "#47A248", "mongod mongosh", ""],
  ["mysql", "#4479A1", "mysqld mysql", ""],
  ["sqlite", null, "sqlite3", ""],
  ["supabase", "#3FCF8E", "supabase", ""],
  ["ollama", null, "ollama", ""],
  // Other languages: frameworks first
  ["django", null, "django-admin manage", ""],
  ["flask", "#3BABC3", "flask", ""],
  ["fastapi", "#009688", "fastapi uvicorn", ""],
  ["gunicorn", "#499848", "gunicorn", ""],
  ["celery", "#37814A", "celery", ""],
  ["jupyter", "#F37626", "jupyter jupyter-lab jupyter-notebook", ""],
  ["streamlit", "#FF4B4B", "streamlit", ""],
  ["poetry", "#60A5FA", "poetry", ""],
  ["uv", "#DE5FE9", "uv uvx", ""],
  ["python", "#3776AB", "python python3 pip pip3", ""],
  ["rubyonrails", null, "rails", ""],
  ["ruby", "#CC342D", "ruby bundle rake irb rspec", ""],
  ["go", "#00ADD8", "go air", ""],
  ["rust", null, "cargo rustc", ""],
  ["gradle", null, "gradle gradlew", ""],
  ["apachemaven", "#C71A36", "mvn mvnw", ""],
  ["kotlin", "#7F52FF", "kotlin kotlinc", ""],
  ["openjdk", null, "java", ""],
  ["dotnet", null, "dotnet", ""],
  ["laravel", "#FF2D20", "artisan", ""],
  ["symfony", null, "symfony", ""],
  ["composer", "#885630", "composer", ""],
  ["php", "#777BB4", "php", ""],
  ["phoenixframework", "#FD4F00", "phx.server", ""],
  ["elixir", "#8847B9", "mix iex elixir", ""],
  ["swift", "#F05138", "swift", ""],
  ["xcode", "#147EFB", "xcodebuild", ""],
  ["flutter", "#02569B", "flutter", ""],
  ["dart", "#0175C2", "dart", ""],
  ["hugo", "#FF4088", "hugo", ""],
  ["jekyll", null, "jekyll", ""],
  ["git", "#F03C2E", "git", ""],
].map(([icon, color, programs, deps]) => ({ icon, color, programs: programs.split(" ").filter(Boolean), deps: deps.split(" ").filter(Boolean) }));
// A command's words as program names: file names without their folder or a script extension.
const programsOf = (cmds) => new Set(cmds.flatMap((c) => c.split(/\s+/))
  .map((w) => w.split("/").pop().replace(/\.(js|cjs|mjs|ts|py|rb|exe)$/, "").toLowerCase()).filter(Boolean));
export function kindOf(cmds, deps) {
  const programs = programsOf(cmds), js = isJs(cmds);
  return KINDS.find((k) => k.programs.some((x) => programs.has(x)) || (js && k.deps.some((d) => deps.has(d)))) ?? null;
}

// A package's process (a script run, or a JS runtime running, in a package's folder): its name, then the script.
export function packageTitle(cmd, cmds, pkg) {
  const script = scriptOf(cmd);
  return pkg && (script || isJs(cmds)) ? [pkg.name, script].filter(Boolean).join(" ") : null;
}

// A folder's package.json, read once (null until read, or when it has none or it has no name).
function packageIn(dir, cx) {
  if (!dir || checking()) return null;
  const was = packages.get(dir);
  if (was === undefined || (typeof was === "number" && !busy(was))) {
    packages.set(dir, Date.now());
    cx.spawn(async (cx) => {
      try {
        const j = JSON.parse(await readFile(`${dir}/package.json`, "utf8"));
        packages.set(dir, j.name ? { name: j.name, deps: new Set(Object.keys({ ...j.dependencies, ...j.devDependencies })) } : null);
      } catch { packages.set(dir, null); }
      cx.notify();
    });
  }
  const pkg = packages.get(dir);
  return typeof pkg === "number" ? null : pkg;
}

// A terminal that's an agent (a sub-agent, which the agents sidebar shows), not a process: an agent program, a
// template (claude-chat …), a herdr-chat role or a status report.
export const isAgent = (k) => Boolean(k.program?.agent || k.template || k.labels?.["herdr-chat.role"] || k.report);

// The agent's processes, fetched again when stale. Called from render: [{ key, pid, pgid, cmd, title, port, out }].
function load(ctx) {
  const term = ctx.agent?.terminal;
  if (!term) return [];
  wanted.add(term);
  const started = terminals().filter((k) => k.parent === term && k.state === "live" && !isAgent(k));
  for (const k of started) wanted.add(k.address);
  if (!busy(snap.busy) && !checking() && Date.now() - snap.at > POLL) {
    snap.busy = Date.now();
    ctx.cx.spawn(async (cx) => {
      try { await refresh(wanted); } catch {}
      snap.at = Date.now();
      snap.busy = 0;
      cx.notify();
    });
  }
  const list = [];
  const under = (pid) => [pid, ...(snap.kids.get(pid) ?? []).flatMap(under)];
  const portsUnder = (pid, acc = new Set()) => {
    for (const p of snap.ports.get(pid) ?? []) acc.add(p);
    for (const c of snap.kids.get(pid) ?? []) portsUnder(c, acc);
    return acc;
  };
  const walk = (pid) => {
    for (const c of snap.kids.get(pid) ?? []) {
      const p = snap.ps.get(c);
      const cmd = wrapped(p.cmd);
      if (cmd == null) { walk(c); continue; }
      const out = outputs.get(c) ?? null;
      // /tmp/claude-<uid>/<project>/<session>/tasks/<id>.output -> ~/.claude/projects/<project>/<session>.jsonl
      const m = out && /\/([^/]+)\/([^/]+)\/tasks\/[^/]+$/.exec(out);
      const desc = m ? describe(`${home()}/.claude/projects/${m[1]}/${m[2]}.jsonl`, cmd, ctx.cx) : null;
      const port = [...portsUnder(c)].sort((a, b) => a - b)[0] ?? null;
      // The package is the deepest folder with one among the processes' (a script runs in its package's folder,
      // where pnpm --filter or a `cd` took it), else none.
      const tree = under(c);
      const cmds = tree.slice(1).map((k) => snap.ps.get(k).cmd);
      const pkg = [...new Set(tree.map((k) => cwds.get(k)).filter((d) => d && !d.includes("/node_modules/")))].sort((a, b) => b.length - a.length)
        .map((dir) => packageIn(dir, ctx.cx)).find(Boolean) ?? null;
      const title = packageTitle(cmd, cmds, pkg) ?? (desc ? terse(desc) : plainTitle(cmd));
      list.push({ key: String(c), pid: c, pgid: p.pgid, cmd, title, port, out, kind: kindOf([cmd, ...cmds], pkg?.deps ?? new Set()) });
    }
  };
  if (roots.has(term)) walk(roots.get(term));
  for (const k of started) {
    const pid = roots.get(k.address);
    if (!pid || !snap.ps.has(pid)) continue;
    const cmd = (argvs.get(k.address) ?? []).join(" ").replace(/^env(\s+\w+=\S*)+\s+/, "");
    const cmds = under(pid).map((x) => snap.ps.get(x).cmd);
    const pkg = packageIn(k.cwd, ctx.cx);
    const port = [...portsUnder(pid)].sort((a, b) => a - b)[0] ?? null;
    list.push({ key: `hc:${k.address}`, pid, pgid: snap.ps.get(pid).pgid, terminal: k.address, cmd, port, out: null,
      title: packageTitle(cmd, cmds, pkg) ?? k.name ?? plainTitle(cmd), kind: kindOf([cmd, ...cmds], pkg?.deps ?? new Set()) });
  }
  // Services (listening on a port) first, then the newest first.
  return list.sort((a, b) => !a.port - !b.port || snap.ps.get(a.pid).age - snap.ps.get(b.pid).age);
}

// The tail of a process's output, ANSI colors and carriage-return redraws taken out. While it's shown, a long poll
// (GROWS: a shell loop that exits when the file's size changes) reads it again within a moment of each write; a
// folder watch can't, as macOS reports new files there but not appends. The panel's poll is the fallback.
const SHOWN_MS = 10_000; // the long poll stops this long after the output was last shown, or when the process ends
const GROWS = 'n=$(stat -f%z "$1"); while [ "$(stat -f%z "$1")" = "$n" ]; do sleep 0.2; done';
function tail(out, cx) {
  let e = tails.get(out);
  if (!e) tails.set(out, (e = { at: 0, text: null, busy: 0, seen: 0, watching: 0 }));
  e.seen = Date.now();
  if (checking()) return e.text;
  const read = async (cx) => {
    if (busy(e.busy)) return;
    e.busy = Date.now();
    const r = await exec("tail", ["-c", String(OUT_BYTES), out]).catch(() => null);
    e.text = (r?.stdout ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n").map((l) => l.split("\r").pop()).join("\n");
    e.at = Date.now();
    e.busy = 0;
    cx.notify();
  };
  if (Date.now() - e.at > POLL) cx.spawn(read);
  if (!busy(e.watching)) {
    e.watching = Date.now();
    cx.spawn(async (cx) => {
      while (Date.now() - e.seen < SHOWN_MS && [...outputs.values()].includes(out)) {
        e.watching = Date.now(); // each pass waits at most SHOWN_MS, under LOST
        const r = await exec("sh", ["-c", GROWS, "grows", out], { timeout: SHOWN_MS }).catch(() => null);
        if (r?.code === 0) await read(cx);
      }
      e.watching = 0;
    });
  }
  return e.text;
}

// The tail of a terminal's screen and history (`hc read`), read again every POLL while it's shown.
function hcTail(addr, cx) {
  const key = `hc:${addr}`;
  let e = tails.get(key);
  if (!e) tails.set(key, (e = { at: 0, text: null, busy: 0 }));
  if (checking() || busy(e.busy) || Date.now() - e.at < POLL) return e.text;
  e.busy = Date.now();
  cx.spawn(async (cx) => {
    const r = await hc(["read", addr, "--lines", "400"]).catch(() => null);
    e.text = (r?.stdout ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").slice(-OUT_BYTES);
    e.at = Date.now();
    e.busy = 0;
    cx.notify();
  });
  return e.text;
}

// ---- Actions ----

const urlOf = (p) => (p.port ? `http://localhost:${p.port}` : null);
// The whole process group when the wrapper leads it (a dev server's children go too), else just it.
// A terminal the agent started: `hc kill` it.
const kill = (pid, pgid, terminal) => (terminal ? hc(["kill", terminal])
  : exec("kill", ["-TERM", pid === pgid ? `-${pgid}` : String(pid)])).finally(() => { snap.at = 0; });

// ---- Browsers ----

const BROWSER = "agents-sidebar.processes-browser"; // the chosen browser's app path; unset: the system's default
const BROWSERS = "agents-sidebar.processes-browsers"; // the last probe: { def: path, list: [{ path, name }] }
const slug = (p) => p.replace(/[^A-Za-z0-9]+/g, "-");
// Run by osascript: the apps Launch Services opens https links with (the system default first), skipping copies
// in hidden or Library folders (updaters, test builds), repeats by name, and terminals (they claim https too).
const PROBE = `ObjC.import('AppKit');
function run() {
  const fm = $.NSFileManager.defaultManager, ws = $.NSWorkspace.sharedWorkspace;
  const url = $.NSURL.URLWithString('https://localhost');
  const def = ws.URLForApplicationToOpenURL(url).path.js, seen = new Set(), list = [];
  for (const path of ws.URLsForApplicationsToOpenURL(url).js.map((u) => u.path.js)) {
    const name = fm.displayNameAtPath(path).js.replace(/\\.app$/, '');
    if (/\\/\\.|\\/Library\\//.test(path) || /^(iTerm|Terminal|Ghostty|Warp|WezTerm|kitty|Alacritty)$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    list.push({ path, name });
  }
  return JSON.stringify({ def, list });
}`;
const browsers = () => shared(BROWSERS) ?? { def: null, list: [] };
let probing = 0;
// Refreshes the browser list (each copy that shows it does, once), saving it only when it changed.
function probeBrowsers(cx) {
  if (checking() || busy(probing)) return;
  probing = Date.now();
  cx.spawn(async (cx) => {
    const r = await exec("osascript", ["-l", "JavaScript", "-e", PROBE]).catch(() => null);
    probing = 0;
    if (r?.code !== 0) return;
    const next = JSON.parse(r.stdout);
    if (JSON.stringify(next) !== JSON.stringify(shared(BROWSERS))) setShared(BROWSERS, next);
    cx.notify();
  });
}
// The panel probes once per load, so its globes show the default browser's glyph.
let probed = false;
const probeOnce = (cx) => { if (!probed) { probed = true; probeBrowsers(cx); } };
const byName = () => [...browsers().list].sort((a, b) => a.name.localeCompare(b.name));
// Browsers drawn with their Simple Icons glyph (icons/) in its brand color, by app name; others get the globe.
// Edge's is from simple-icons@10, before Microsoft's logos were removed.
const BRANDS = {
  Safari: ["safari", "#006CFF"], "Google Chrome": ["googlechrome", "#4285F4"], Firefox: ["firefoxbrowser", "#FF7139"],
  "Firefox Developer Edition": ["firefoxbrowser", "#FF7139"], "Firefox Nightly": ["firefoxbrowser", "#FF7139"],
  "Microsoft Edge": ["microsoftedge", "#0078D7"], Zen: ["zenbrowser", "#F76F53"], "Zen Browser": ["zenbrowser", "#F76F53"],
  "Brave Browser": ["brave", "#FB542B"], Opera: ["opera", "#FF1B2D"], Arc: ["arc", "#FCBFBD"], Vivaldi: ["vivaldi", "#EF3939"],
  DuckDuckGo: ["duckduckgo", "#DE5833"], "Tor Browser": ["torbrowser", "#7D4698"],
};
const glyph = (b) => (BRANDS[b?.name] ? `mods/${MOD}/icons/${BRANDS[b.name][0]}.svg` : GLOBE);
const browserIcon = (t, b, size) => svg(glyph(b)).size(size).flex_none().text_color(BRANDS[b.name]?.[1] ?? t.muted);
// The browser the globe opens in (the chosen one, else the system's), once the list is known.
const defaultBrowser = () => {
  const { def, list } = browsers();
  return list.find((b) => b.path === (shared(BROWSER) ?? def));
};

// Opens url in app (a path), else the chosen browser, else the system's default.
async function openIn(cx, url, app = shared(BROWSER)) {
  if (!app) return cx.open_url(url);
  const r = await exec("open", ["-a", app, url]).catch((e) => ({ code: 1, stderr: String(e.message ?? e) }));
  if (r.code !== 0) notify({ title: `Couldn't open ${url}`, body: r.stderr.trim(), level: "error" });
}

function browserMenu(url) {
  openOverlay({ mod: MOD, kind: "popup", at: "pointer", width: 220, height: 10 + Math.max(1, browsers().list.length) * 32,
    props: { variant: "browsers", url } });
}

function menu(p) {
  openOverlay({ mod: MOD, kind: "popup", at: "pointer", width: 220, height: 104,
    props: { variant: "menu", pid: p.pid, pgid: p.pgid, terminal: p.terminal ?? null, url: urlOf(p) } });
}

// ---- Drawing ----

const stop = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation());

function globe(t, id, p) {
  return stop(div().id(id).size(24).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
    .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(`Open localhost:${p.port}`)
    .on_click((_e, cx) => { cx.stop_propagation(); openIn(cx, urlOf(p)); })
    .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); browserMenu(urlOf(p)); })
    .child(svg(glyph(defaultBrowser())).size(14)));
}

// The output scrolls itself, as Herdr's chat timeline does: a clipped box whose content, while following, is pinned
// to its bottom (bottom(0)), so new text and "scrolling" to it land in one frame (a scroll request lands a frame
// after the text, which flashes). The wheel moves it: scrolling up stops following at that spot, reaching the
// bottom again follows again. Sizes come in window pt; top() takes layout px (pt / zoom).
const views = new Map(); // output file -> { sticky, top (layout px from the content's top), viewPt, contentPt }
const zoom = () => (Number(settings()?.zoom) > 0 ? Number(settings().zoom) : 1);

// detail: fills the detail column (else a fixed height under its row in the list).
function output(t, p, ctx, detail) {
  if (!p.out && !p.terminal) return div().px(4).py(6).text_size(12).text_color(t.muted).child("Its output isn't written to a file");
  const text = p.terminal ? hcTail(p.terminal, ctx.cx) : tail(p.out, ctx.cx);
  if (text == null) return div().px(4).py(6).text_size(12).text_color(t.muted).child("Loading…");
  const vkey = p.out ?? p.key;
  let v = views.get(vkey);
  if (!v) views.set(vkey, (v = { sticky: true, top: 0, viewPt: 0, contentPt: 0 }));
  const viewH = v.viewPt / zoom(), contentH = v.contentPt / zoom();
  const room = Math.max(0, contentH - viewH); // how far it can scroll
  if (!v.sticky) v.top = Math.min(v.top, room);
  const lines = text ? text.replace(/\n+$/, "").split("\n") : [];
  const body = v_flex().absolute().left(0).right(0).px(4).pb(10)
    .on_size_change((s, cx) => { if (s.height !== v.contentPt) { v.contentPt = s.height; cx.notify(); } })
    .child(div().pb(6).text_color(t.dim).child(`$ ${p.cmd}`))
    .children(lines.length ? lines.map((l) => div().child(l || " ")) : [div().text_color(t.muted).child("No output yet")]);
  const thumbH = room ? Math.max(28, (viewH * viewH) / contentH) : 0;
  return div().id(`proc-out-${p.pid}`).relative().w_full().overflow_hidden()
    .text_size(11.5).font_family(String(settings().font_family ?? "Menlo")).text_color(t.foreground)
    .when(detail, (el) => el.flex_1().min_h(0)).when(!detail, (el) => el.flex_none().h(280))
    .on_size_change((s, cx) => { if (s.height !== v.viewPt) { v.viewPt = s.height; cx.notify(); } })
    .on_scroll_wheel((e, cx) => {
      const before = [v.sticky, v.top];
      const dy = e.delta.y / zoom(); // positive: toward the top
      if (v.sticky && dy > 0 && room) { v.sticky = false; v.top = room; }
      if (!v.sticky) {
        v.top = Math.max(0, v.top - dy);
        if (v.top >= room - 2) v.sticky = true;
      }
      if (before[0] !== v.sticky || before[1] !== v.top) cx.notify();
    })
    .child(!room ? body.top(0) : v.sticky ? body.bottom(0) : body.top(-v.top))
    .when(!v.sticky && room > 0, (el) => el.child(div().absolute().right(2).w(5).h(thumbH).rounded(3).bg(t.border)
      .top(((viewH - thumbH) * v.top) / room)));
}

// A tab row: the title, the command under it, a globe when it listens on a port.
function row(t, p, selected, onClick) {
  // The icon and globe sit in the title's line, so they line up with it rather than the row's middle; the command
  // goes under, indented past the icon (14 + gap 8).
  return v_flex().id(`proc-${p.pid}`).py(5).px(4).flex_none().rounded(6).cursor_pointer()
    .when(selected, (el) => el.bg(t.selected)).when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
    .on_click(onClick).on_mouse_down("right", () => menu(p))
    .child(h_flex().gap(8).items_center()
      .child(icon(t, p))
      .child(div().flex_1().min_w(0).truncate().child(p.title))
      .when(Boolean(p.port), (el) => el.child(globe(t, `proc-globe-${p.pid}`, p).my(-4))))
    .child(div().pl(22).truncate().text_size(11.5).text_color(t.dim).child(p.port ? `:${p.port} · ${p.cmd}` : p.cmd));
}

const register = {
  header: (ctx) => (load(ctx).length ? "Processes" : null),
  badge: (ctx) => load(ctx).length || null,
  summary: (ctx) => {
    const { t } = ctx;
    probeOnce(ctx.cx);
    const list = load(ctx);
    if (!list.length) return null;
    // The panel's own Summary row (ctx.line), with the process's icon in its color.
    return v_flex().children(list.map((p) => h_flex().id(`proc-sum-${p.pid}`).h(30).px(4).gap(8).items_center().flex_none()
      .child(icon(t, p)).child(div().flex_1().min_w(0).truncate().child(p.title))
      .when(Boolean(p.port), (el) => el.child(globe(t, `proc-sum-globe-${p.pid}`, p)))
      .rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { ctx.state.sel = p.key; ctx.show(MOD); ctx.select(p.key); cx.notify(); })
      .on_mouse_down("right", () => menu(p))));
  },
  render: (ctx) => {
    const { t } = ctx;
    probeOnce(ctx.cx);
    const list = load(ctx);
    if (!list.length) return div().px(4).py(6).text_size(12.5).text_color(t.muted).child(ctx.agent ? "Nothing running" : "No agent");
    return v_flex().flex_none().gap(2).children(list.map((p) => {
      const pick = (_e, cx) => { ctx.state.sel = ctx.state.sel === p.key && !ctx.split ? null : p.key; ctx.select(p.key); cx.notify(); };
      if (ctx.split) return row(t, p, ctx.detail(p.key, () => output(t, p, ctx, true)), pick);
      const open = ctx.state.sel === p.key;
      return v_flex().flex_none().gap(4).child(row(t, p, open, pick)).when(open, (el) => el.child(output(t, p, ctx, false)));
    }));
  },
};
(globalThis.contextPanel ??= {})[MOD] = register;

export default class Processes extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.variant !== "menu" && !p["context-panel"]) probeBrowsers(cx);
  }

  render() {
    const p = props() ?? {};
    if (p["context-panel"]) return div(); // the panel's loader window
    const t = theme();
    if (p.variant === "browsers") return this.browsers(t, p);
    if (p.variant !== "menu") return this.dialog(t, p);
    const item = (id, label, enabled, act) => h_flex().id(id).h(30).px(10).rounded(6).items_center()
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { closeOverlay(p.overlay); act(cx); }))
      .child(label);
    return v_flex().size_full().p(4).gap(2).text_size(13).bg(t.popover)
      .child(item("proc-kill", "Kill process", true, () => kill(p.pid, p.pgid, p.terminal)))
      .child(item("proc-open", "Open in default browser", Boolean(p.url), (cx) => openIn(cx, p.url)))
      .child(item("proc-copy", "Copy link", Boolean(p.url), (cx) => cx.write_to_clipboard(p.url)));
  }

  // The globe's right-click: every installed browser, the default (chosen, else the system's) first, the rest A-Z;
  // a click opens the page in it once.
  browsers(t, p) {
    const { def } = browsers();
    const chosen = shared(BROWSER) ?? def;
    const list = byName().sort((a, b) => (b.path === chosen) - (a.path === chosen));
    return v_flex().size_full().p(5).gap(2).text_size(13).bg(t.popover).text_color(t.foreground)
      .when(!list.length, (el) => el.child(div().h(30).px(8).flex().items_center().text_color(t.muted).child("Looking for browsers…")))
      .children(list.map((b) => h_flex().id(`browser-${slug(b.path)}`).h(30).px(8).gap(9).rounded(7).items_center().flex_none()
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { closeOverlay(p.overlay); openIn(cx, p.url, b.path); })
        .child(browserIcon(t, b, 16)).child(div().flex_1().min_w(0).truncate().child(b.name))));
  }

  // The palette's dialog: which browser the globe opens in.
  dialog(t, p) {
    const { def } = browsers(), list = byName();
    const chosen = shared(BROWSER) ?? null;
    const defName = list.find((b) => b.path === def)?.name;
    const radio = (on) => div().size(16).flex_none().rounded(8).border_1().border_color(on ? t.accent : t.border)
      .flex().items_center().justify_center().when(on, (el) => el.child(div().size(8).rounded(4).bg(t.accent)));
    const option = (id, path, label, pic) => h_flex().id(id).h(36).px(8).gap(10).rounded(7).items_center().flex_none()
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click(() => { if (path !== chosen) setShared(BROWSER, path); })
      .child(radio(path === chosen)).child(pic).child(div().flex_1().min_w(0).truncate().child(label));
    return v_flex().size_full().bg(t.popover).text_color(t.foreground).text_size(13)
      .child(v_flex().px(18).pt(16).pb(10).gap(3).flex_none()
        .child(div().text_size(15).child("Default browser"))
        .child(div().text_size(12).text_color(t.muted).child("Where a process's globe opens its page. Right-click the globe to pick another browser once.")))
      .child(v_flex().id("browsers").flex_1().min_h(0).px(10).gap(2).overflow_y_scrollbar()
        .child(option("browser-system", null, defName ? `System default (${defName})` : "System default", svg(GLOBE).size(18).flex_none().text_color(t.muted)))
        .when(!list.length, (el) => el.child(div().px(8).py(8).text_color(t.muted).child("Looking for browsers…")))
        .children(list.map((b) => option(`browser-${slug(b.path)}`, b.path, b.name, browserIcon(t, b, 18)))))
      .child(h_flex().px(18).py(12).flex_none().justify_end().border_t_1().border_color(t.border)
        .child(div().id("done").h(28).px(12).flex().items_center().rounded(7).cursor_pointer().bg(t.solid).text_color(t.solid_foreground)
          .on_click(() => closeOverlay(p.overlay)).child("Done")));
  }
}

// Run under `herdr-app check`.
export function check() {
  const cmd = `/bin/zsh -c source x.sh && \\builtin setopt X && eval 'echo '\\''hi'\\'' && npm run dev' < /dev/null && pwd -P >| /tmp/cwd`;
  if (wrapped(cmd) !== "echo 'hi' && npm run dev") throw new Error(`wrapped is wrong: ${wrapped(cmd)}`);
  if (wrapped("/usr/bin/node server.js") !== null) throw new Error("wrapped should skip other processes");
  const ports = listening("p12\nf19\nn127.0.0.1:5173\nf20\nn[::1]:5173\np40\nf3\nn*:3000");
  if ([...ports.get(12)].join() !== "5173" || [...ports.get(40)].join() !== "3000") throw new Error("listening is wrong");
  if (busy(0) || !busy(Date.now() - 1000) || busy(Date.now() - LOST - 1)) throw new Error("busy is wrong");
  if (seconds("05:03") !== 303 || seconds("1-02:00:01") !== 93601) throw new Error("seconds is wrong");
  if (plainTitle("cd /x/y && npm test") !== "npm test") throw new Error("plainTitle is wrong");
  if (isAgent({ program: { agent: false }, labels: {} }) || !isAgent({ template: "claude-chat" }) || !isAgent({ program: { agent: true } })) throw new Error("isAgent is wrong");
  const sc = [["pnpm --filter @x/mascara storybook 2>&1", "storybook"], ["ls a; cd apps/server && pnpm dev 2>&1", "dev"],
    ["npm run build -- --watch", "build"], ["yarn workspace @x/web test", "test"], ["pnpm exec vite", "vite"], ["make all", null]];
  for (const [c, want] of sc) if (scriptOf(c) !== want) throw new Error(`scriptOf(${c}) = ${scriptOf(c)}`);
  const kc = [[["pnpm --filter @x/m storybook", "node /x/node_modules/.bin/storybook dev"], [], "storybook"],
    [["pnpm dev", "node /x/.bin/vite"], ["react"], "vite"], [["pnpm dev", "node dist/index.js"], ["express"], "express"],
    [["pnpm dev", "node /x/.bin/next dev"], ["react", "next"], "nextdotjs"], [["pnpm dev", "node server.js"], ["vue"], "vuedotjs"],
    [["pnpm dev", "/usr/local/bin/node server.js"], [], "nodedotjs"], [["pnpm test", "node /x/.bin/vitest"], [], "vitest"],
    [["python manage.py runserver"], [], "django"], [["uvicorn app.main:app --reload"], [], "fastapi"], [["python3 script.py"], [], "python"],
    [["bundle exec rails s"], [], "rubyonrails"], [["go run ./cmd/api"], [], "go"], [["cargo watch -x run"], [], "rust"],
    [["docker compose up"], [], "docker"], [["mix phx.server"], [], "phoenixframework"], [["./gradlew bootRun"], [], "gradle"],
    [["git status"], [], "git"], [["ls -la"], ["express"], null], [["make all"], [], null]];
  for (const [cmds, deps, want] of kc) if ((kindOf(cmds, new Set(deps))?.icon ?? null) !== want) throw new Error(`kindOf(${cmds}) = ${kindOf(cmds, new Set(deps))?.icon}`);
  const tc = [["Run a ticking loop in the background as a test process", "ticking loop"], ["Start the Vite dev server on port 5173", "Vite dev server"],
    ["Run the test suite", "test suite"], ["Inspect background task process and its stdout fd", "Inspect background task process"]];
  for (const [d, want] of tc) if (terse(d) !== want) throw new Error(`terse(${d}) = ${terse(d)}`);
  const pkg = { name: "@x/server", deps: new Set() };
  if (packageTitle("cd apps/server && pnpm dev", ["node /bin/pnpm dev"], pkg) !== "@x/server dev") throw new Error("packageTitle with a script");
  if (packageTitle("node server.js", ["node server.js"], pkg) !== "@x/server") throw new Error("packageTitle with a runtime");
  if (packageTitle("ls -la", [], pkg) !== null || packageTitle("pnpm dev", [], null) !== null) throw new Error("packageTitle should be null");
}

