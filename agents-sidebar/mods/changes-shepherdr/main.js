// changes-shepherdr: the agent's changes as a Changes tab in the context panel (agents-sidebar-context-panel), in
// place of Herdr's own. A search box filters the changed files; picking one shows its diff, unified or side by side.
// Wide, the files are a column beside the diff; narrow, they sit above it, as tall as they need up to half the tab
// (then they scroll), and fold away to the search box, which shows them over the diff while it has the keyboard.
// Scopes: unstaged, staged, against the default branch, against the branch this one was made from, one commit, or
// the agent's last turn. Each is two trees for `git diff A B`; the working tree side is a snapshot of it (untracked
// files included), written with a copy of the index outside .git, so unchanged files aren't hashed again.
// The last turn: the badge hook (the panel calls it on every render) snapshots the working tree when the agent starts
// working, so turns are only seen while the agent's panel is open. Until a turn changes something, it shows the
// last turn that did.
// A Markdown file can be previewed: its unified diff with each line drawn as Markdown, wrapping.
// Copies: the panel's 1px loader window; the tab itself is drawn in the panel's render.
import { View, div, list, svg } from "gpui-kit";
import { h_flex, v_flex, h_resizable, v_resizable, resizable_panel, Input, InputState, Popover, Scrollbar, TextView, v_virtual_list, ScrollHandle, VirtualListScrollHandle } from "gpui-base";
import { langOf, markChanges, tokenize } from "./syntax.js";
import { actionHit, cardAction, updateComment, checkComments, commentCard, commentDraft, commentForm, commentFormButtons, fileComments, reanchor, reanchorUnder,
  formHeights, formHit, formTextProbe, lineSpan, prThreadItems, replyComment, resolvedToggle, showResolved, submitComment, threadComment, toggleShowResolved } from "./comments.js";
import { checking, exec, home, panes, settings, setShared, shared, spaces, theme } from "herdr";

const MOD = "changes-shepherdr";
const TURNS = "agents-sidebar.changes-turns"; // agent terminal -> { root, tree, at }: the working tree when its turn began
const POLL = 3000;
const WIDE = 560; // from this tab width, the files are a column beside the diff
const ROW = 28;
const LIST_W = 260;
const NAV_H = 36; // the comments panel's bar: the panel's least height
const EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // git's empty tree
const MAX_LINES = 5000;
// Reads write nothing under .git that a folder watch would chase (no index refresh, lock or fsmonitor cookie).
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const ICON = (name) => `mods/${MOD}/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;

// ---- git ----

const git = async (cwd, args) => {
  const r = await exec("git", [...READ, ...args], { cwd });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `git ${args[0]} failed`);
  return r.stdout;
};
const tryGit = (cwd, args) => git(cwd, args).then((s) => s.trim(), () => null);

const SNAPSHOT = `i=$(mktemp) || exit 1; trap 'rm -f "$i"' EXIT
cp "$(git rev-parse --git-path index)" "$i" 2>/dev/null || rm -f "$i"
GIT_INDEX_FILE=$i git add -A && GIT_INDEX_FILE=$i git write-tree`;
async function snapshot(root) {
  const r = await exec("sh", ["-c", SNAPSHOT], { cwd: root });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Couldn't read the working tree");
  return r.stdout.trim();
}

// origin's default branch, else main or master.
async function defaultBranch(root) {
  const o = await tryGit(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  if (o) return o;
  for (const b of ["main", "master"]) if (await tryGit(root, ["rev-parse", "-q", "--verify", b])) return b;
  return null;
}

// The branch this one was made from: its reflog's "Created from <branch>", else the recent local branch whose
// merge-base is fewest commits behind HEAD (not one that contains HEAD: a branch made from this one).
async function baseBranch(root, branch, def) {
  // The default branch is its own base (else a branch made from it would look like one).
  if (!branch || branch === def || def?.endsWith(`/${branch}`)) return def;
  const log = await tryGit(root, ["reflog", "show", "--format=%gs", `refs/heads/${branch}`]);
  const made = /^branch: Created from (.+)$/.exec(log?.split("\n").pop() ?? "")?.[1];
  if (made && made !== "HEAD" && !/^[0-9a-f]{7,40}$/.test(made)) return made;
  const [head, defBase, refList] = await Promise.all([
    tryGit(root, ["rev-parse", "HEAD"]),
    def && tryGit(root, ["merge-base", "HEAD", def]),
    tryGit(root, ["for-each-ref", "--sort=-committerdate", "--count=30", "--format=%(refname:short)", "refs/heads"]),
  ]);
  // No commits of its own yet (the default branch contains HEAD): its base is the default branch, not
  // whichever other branch happens to sit nearest.
  if (def && defBase === head) return def;
  const refs = refList?.split("\n").filter((b) => b && b !== branch && b !== def) ?? [];
  // Each candidate's distance at once (one after another, 30 branches took over a second).
  const counts = await Promise.all((def ? [def, ...refs] : refs).map(async (b) => {
    const mb = await tryGit(root, ["merge-base", "HEAD", b]);
    return !mb || mb === head ? Infinity : Number(await tryGit(root, ["rev-list", "--count", `${mb}..HEAD`]));
  }));
  let best = null, bestN = Infinity;
  (def ? [def, ...refs] : refs).forEach((b, i) => { if (counts[i] < bestN) { best = b; bestN = counts[i]; } });
  return best ?? def;
}

// The commits between the base branch and HEAD.
async function commitsOf(root, base) {
  const parse = (out) => (out ?? "").split("\n").filter(Boolean).map((l) => {
    const [hash, parents, short, subject] = l.split("\x1f");
    return { hash, parent: parents.split(" ")[0] || EMPTY, short, subject };
  });
  const fmt = "--format=%H%x1f%P%x1f%h%x1f%s";
  return base ? parse(await tryGit(root, ["log", fmt, "-n", "100", `${base}..HEAD`])) : [];
}

// `--name-status -z` and `--numstat -z` of the same diff -> [{ path, status, add, del, binary }].
export function parseChanged(names, nums) {
  const stats = {};
  for (const rec of nums.split("\0")) {
    const [a, d, ...p] = rec.split("\t");
    if (p.length) stats[p.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
  const parts = names.split("\0"), files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i][0], path = parts[i + 1];
    files.push({ path, status: status === "U" ? "U" : status === "D" ? "D" : status === "A" ? "A" : "M", ...(stats[path] ?? { add: 0, del: 0 }) });
  }
  return files;
}

// A unified patch (`gh pr diff`) -> [{ path, status, add, del, binary, lines }], lines from the first hunk on.
export function parsePatch(text) {
  const files = [];
  let f = null;
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (m) { files.push((f = { path: m[2], status: "M", add: 0, del: 0, binary: false, lines: [] })); continue; }
    if (!f) continue;
    if (!f.lines.length && !line.startsWith("@@")) { // the file's header
      if (line.startsWith("new file mode")) f.status = "A";
      else if (line.startsWith("deleted file mode")) f.status = "D";
      else if (line.startsWith("Binary files")) f.binary = true;
      else if (line.startsWith("rename to ")) f.path = line.slice(10);
      continue;
    }
    f.lines.push(line);
    if (line[0] === "+") f.add++;
    else if (line[0] === "-") f.del++;
  }
  return files;
}

const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; };

// A pull request's files, from GitHub (so a PR from another repo works too), fetched again after PR_POLL.
const PR_POLL = 30000;
const patches = new Map(); // PR url -> { at, files }
async function prPatch(url) {
  const hit = patches.get(url);
  if (hit && Date.now() - hit.at < PR_POLL) return hit;
  const r = await exec("gh", ["pr", "diff", url, "--color", "never"], { cwd: home(), timeout: 60000 });
  if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "Couldn't load the pull request's diff");
  // sig: the patch's text, hashed, so fetching an unchanged PR again keeps its diff (and its scroll) as it was.
  const next = { at: Date.now(), sig: hash(r.stdout), files: parsePatch(r.stdout) };
  patches.set(url, next);
  return next;
}

// ---- diff rows ----

const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Numbers each diff line once: old for removed and context lines, number (new) for added and context lines.
export function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (m) { old = +m[1]; next = +m[2]; return { kind: "@", text: line }; }
    const kind = line[0], text = untab(line.slice(1)) || " ";
    if (kind === "-") return { kind, old: old++, text };
    if (kind === "+") return { kind, number: next++, text };
    if (kind === " ") return { kind, old: old++, number: next++, text };
    return { kind: "", text: line };
  });
}

// The lines between hunks, from the file after the change (`text`, its lines; null: not loaded, rows as they are).
// `shown`: [[from, to]] new line numbers revealed. Each hidden run left is one "@" row with `gap: { s, e, up, down }`
// (its expand buttons: down reveals its top, under the hunk above; up its bottom, over the hunk below), carrying the
// header of the hunk under it. A run revealed in full is just context lines, so its hunks join.
export function expandRows(rows, text, shown) {
  if (!text || rows[0]?.kind !== "@") return rows;
  const isShown = (n) => shown.some(([a, b]) => n >= a && n <= b);
  const out = [];
  // New lines s..e, old numbers offset by delta; `header`: the hunk's row under them (null at the end of the file).
  const gap = (s, e, delta, header) => {
    for (let n = s; n <= e;) {
      if (isShown(n)) { out.push({ kind: " ", old: n + delta, number: n, text: untab(text[n - 1] ?? "") || " " }); n++; continue; }
      let m = n;
      while (m < e && !isShown(m + 1)) m++;
      out.push({ kind: "@", text: m === e && header ? header.text : "", gap: { s: n, e: m, down: n > 1, up: m < text.length } });
      n = m + 1;
    }
  };
  let end = 0, delta = 0; // the last hunk's last new line, and old minus new after it
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], m = r.kind === "@" && /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))?/.exec(r.text);
    if (!m) { out.push(r); continue; }
    const oc = m[2] == null ? 1 : +m[2], nc = m[4] == null ? 1 : +m[4];
    const ob = oc ? +m[1] : +m[1] + 1, nb = nc ? +m[3] : +m[3] + 1; // an empty side's number is the line before
    gap(end + 1, nb - 1, ob - nb, r);
    // At the file's start, nothing is hidden above it: its header stays as it is.
    if (nb === 1) out.push(r);
    end = nb + nc - 1; delta = ob + oc - (nb + nc);
  }
  gap(end + 1, text.length, delta, null);
  return out;
}

// Side by side: each run of removed lines beside the added lines after it.
export function splitRows(rows) {
  const out = [];
  let dels = [], adds = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ kind: "pair", left: dels[i], right: adds[i] });
    dels = []; adds = [];
  };
  for (const r of rows) {
    if (r.kind === "-") dels.push(r);
    else if (r.kind === "+") adds.push(r);
    else { flush(); out.push(r.kind === " " ? { kind: "pair", left: r, right: r } : r); }
  }
  flush();
  return out;
}

// Each code row's tokens. Old and new lines are two streams, so each keeps its own open block comment; a hunk
// starts both closed (a comment opened above the hunk isn't seen).
export function highlight(rows, lang) {
  if (!lang) return rows;
  let old = false, next = false;
  for (const r of rows) {
    if (r.kind === "@") { old = next = false; continue; }
    if (!r.kind) continue;
    const out = tokenize(r.text, lang, r.kind === "-" ? old : next);
    r.tokens = out.tokens;
    if (r.kind !== "+") old = out.open;
    if (r.kind !== "-") next = out.open;
  }
  return rows;
}

export const isMarkdown = (path) => /\.(md|markdown)$/i.test(path ?? "");
// A fence's language names that aren't file extensions (syntax.js's langOf goes by extension).
const FENCE_LANGS = { javascript: "js", typescript: "ts", python: "py", shell: "sh", console: "sh", ruby: "rb", rust: "rs", golang: "go" };

// The preview's front matter: a --- line that's the file's first, to the next --- or ... line. r.meta is "open",
// "close", or "field" between, with r.metaKey (a top-level `key:`, else null) and r.metaValue (the rest, or the whole
// line). r.metaKeyChars: the longest key's length, old and new alike, so the values line up. Old and new lines are two
// streams; a hunk starts both outside it.
export function markMeta(rows) {
  let old = false, next = false; // each stream: inside it
  for (const r of rows) {
    if (r.kind === "@") { old = next = false; continue; }
    if (!r.kind) continue;
    const inside = r.kind === "-" ? old : next, t = r.text.trim();
    r.meta = inside ? (t === "---" || t === "..." ? "close" : "field") : (r.kind === "-" ? r.old : r.number) === 1 && t === "---" ? "open" : null;
    if (r.meta === "field") {
      const m = /^([\w.-]+):(?:\s+(.*))?$/.exec(r.text.trimEnd());
      r.metaKey = m?.[1] ?? null; r.metaValue = m ? m[2] ?? "" : r.text;
    }
    const now = r.meta === "open" || r.meta === "field";
    if (r.kind !== "+") old = now;
    if (r.kind !== "-") next = now;
  }
  const w = Math.max(0, ...rows.map((r) => r.metaKey?.length ?? 0));
  for (const r of rows) if (r.meta) r.metaKeyChars = w;
  return rows;
}

// The preview's code fences: r.fence is "open" or "close" on a ``` or ~~~ line that opens or closes one, "code" between,
// and r.lang the fence's language (its info string's first word). Old and new lines are two streams, as in highlight;
// a hunk starts both closed.
export function markFences(rows) {
  let old = null, next = null; // each stream's open fence: { mark, lang }
  for (const r of rows) {
    if (r.kind === "@") { old = next = null; continue; }
    if (!r.kind) continue;
    const open = r.kind === "-" ? old : next, m = !r.meta && /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(r.text);
    const closes = open && m && m[1][0] === open.mark[0] && m[1].length >= open.mark.length && r.text.trim() === m[1];
    r.fence = closes ? "close" : open ? "code" : m ? "open" : null;
    if (r.fence) r.lang = open ? open.lang : m[2];
    const now = closes ? null : open ?? (m ? { mark: m[1], lang: m[2] } : null);
    if (r.kind !== "+") old = now;
    if (r.kind !== "-") next = now;
  }
  return rows;
}

// The preview's tables: each run of lines starting with | (outside fences, in the order shown, removed and added lines
// alike) gets r.table, its cells padded to their column's widest so the pipes line up in monospace. A separator
// row's cells are dashes, keeping their colons.
export function markTables(rows) {
  const cells = (s) => s.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
  const sep = (c) => /^:?-+:?$/.test(c);
  const isRow = (r) => r.kind && r.kind !== "@" && !r.fence && !r.meta && /^\s*\|/.test(r.text);
  for (let i = 0; i < rows.length;) {
    if (!isRow(rows[i])) { i++; continue; }
    let j = i;
    while (j < rows.length && isRow(rows[j])) j++;
    const run = rows.slice(i, j).map((r) => cells(r.text)), w = [];
    for (const cs of run) cs.forEach((c, k) => { if (!sep(c)) w[k] = Math.max(w[k] ?? 3, c.length); });
    run.forEach((cs, n) => {
      rows[i + n].table = `| ${cs.map((c, k) => !sep(c) ? c.padEnd(w[k] ?? 3)
        : (c[0] === ":" ? ":" : "-") + "-".repeat(Math.max(1, (w[k] ?? 3) - 2)) + (c.endsWith(":") ? ":" : "-")).join(" | ")} |`;
    });
    i = j;
  }
  return rows;
}

// The diff rows ({ key, row, i }) with each thread ({ key, th, pr }) after the line it's on: RIGHT threads on new
// line numbers (added or context lines), LEFT ones on old (removed lines).
export function threadItems(rows, found) {
  const on = (side, n) => n != null && found.filter(({ th }) => (th.side ?? "RIGHT") === side && th.line === n);
  const out = [], seen = new Set();
  rows.forEach((r, i) => {
    out.push({ key: `r${i}`, row: r, i });
    const left = r.kind === "pair" ? r.left : r, right = r.kind === "pair" ? r.right : r;
    const hits = [...(left?.kind === "-" && on("LEFT", left.old) || []), ...(right && right.kind !== "-" && on("RIGHT", right.number) || [])];
    for (const f of hits) if (!seen.has(f.th.id)) { seen.add(f.th.id); out.push({ key: `t${f.th.id}`, ...f }); }
  });
  return out;
}

// The files as a tree: [{ dir, path, name, depth, open } | { file, depth }], folders first, each folder's files in
// the order given. A folder holding only one folder is one row ("src/lib"). Closed folders' contents are left out.
export function treeRows(files, closed) {
  const top = { dirs: new Map(), files: [] };
  for (const f of files) {
    let n = top;
    for (const p of f.path.split("/").slice(0, -1)) {
      if (!n.dirs.has(p)) n.dirs.set(p, { dirs: new Map(), files: [] });
      n = n.dirs.get(p);
    }
    n.files.push(f);
  }
  const out = [];
  const walk = (n, prefix, depth) => {
    for (let [name, d] of [...n.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      while (!d.files.length && d.dirs.size === 1) { const [[k, c]] = d.dirs; name += "/" + k; d = c; }
      const path = prefix + name, open = !closed.has(path);
      out.push({ dir: true, path, name, depth, open });
      if (open) walk(d, path + "/", depth + 1);
    }
    for (const file of n.files) out.push({ file, depth });
  };
  walk(top, "", 0);
  return out;
}

// ---- the last agent turn ----

function trackTurn(ctx) {
  const agent = ctx.agent, term = agent?.terminal;
  if (!term || agent.status !== "working" || ctx.state.snapping || checking() || !agent.cwd) return;
  const since = spaces().flatMap((s) => s.tabs).find((x) => x.id === ctx.tab)?.working_since ?? 0;
  const saved = shared(TURNS)?.[term];
  if (saved && saved.at >= since) return;
  ctx.state.snapping = true;
  ctx.cx.spawn(async () => {
    try {
      const root = await tryGit(agent.cwd, ["rev-parse", "--show-toplevel"]);
      if (!root) return;
      const tree = await snapshot(root);
      // prev: where the last turn that changed something began, shown while this one hasn't changed anything.
      const prev = saved?.root !== root ? null : tree === saved.tree ? saved.prev ?? null : saved.tree;
      setShared(TURNS, { ...(shared(TURNS) ?? {}), [term]: { root, tree, prev, at: Date.now() } });
    } catch {} finally { ctx.state.snapping = false; }
  });
}

// ---- the view ----

// At most MAX_LINES lines of at most 4000 characters, so one huge file can't stall the panel.
const clip = (lines) => lines.slice(0, MAX_LINES).map((l) => (l.length > 4000 ? l.slice(0, 4000) + "… (line truncated)" : l));
const SYNTAX = (t) => ({ keyword: t.ansi5, string: t.ansi3, number: t.ansi6, comment: t.dim, type: t.ansi6, function: t.ansi4, tag: t.ansi4 });
const STATUS_COLOR = (t, s) => (s === "A" ? t.ansi2 : s === "D" || s === "U" ? t.ansi1 : t.blocked);
// A diff row's line number on one side ("old": the file before, "new": after), or null. Unified: a context line
// counts as "new" (its number there), a removed line as "old".
export function lineOf(r, side, mode) {
  if (!r) return null;
  if (mode === "split") return r.kind !== "pair" ? null : side === "old" ? r.left?.old ?? null : r.right?.number ?? null;
  if (r.kind === "@" || r.kind === "") return null;
  return (r.number != null ? "new" : "old") === side ? r.number ?? r.old : null;
}

// A hidden run's expand buttons, left to right: [icon, from, to] (the lines each reveals). A run of at most a step
// is one button for all of it.
const EXPAND = 20, EXPAND_W = 32;
export function expandButtons({ s, e, up, down }) {
  if (e - s + 1 <= EXPAND) return [[ICON("chevrons-up-down"), s, e]];
  return [
    ...(down ? [[CHROME("chevron-down"), s, s + EXPAND - 1]] : []),
    ...(up ? [[ICON("chevron-up"), e - EXPAND + 1, e]] : []),
  ];
}

// An absolute path with its . and .. parts worked out.
export const resolvePath = (p) => "/" + p.split("/").reduce((out, s) => (s === ".." ? out.slice(0, -1) : !s || s === "." ? out : [...out, s]), []).join("/");
// A link's file, absolute: relative to the shown file at `path`, or from the repo `root` with a leading /; null for a web
// address or an anchor in the same file. Its #anchor is dropped.
export function docPath(href, root, path) {
  const h = (href ?? "").replace(/^<|>$/g, ""), raw = h.replace(/[#?].*$/, "");
  if (!raw || !root || !path || /^[a-z][\w+.-]*:/i.test(h)) return null;
  let p = raw;
  try { p = decodeURIComponent(raw); } catch {} // a stray %
  return resolvePath(p.startsWith("/") ? root + p : `${root}/${path.replace(/[^/]*$/, "")}${p}`);
}

// A preview line as TextView draws it, near enough to place its links: its block ("list", "quote" or null; a heading:
// null, not placed) and its text as runs { s, mono, bold, href } with the Markdown marks taken out.
export function mdRuns(text) {
  let s = text, block = null, m;
  if (/^#{1,6}\s/.test(s)) return null;
  if ((m = /^(>\s?)+/.exec(s))) { block = "quote"; s = s.slice(m[0].length); }
  if ((m = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/.exec(s))) { block = "list"; s = s.slice(m[0].length); }
  const runs = [];
  let bold = false, at = 0;
  const push = (str, o = {}) => { if (str) runs.push({ s: str, bold, ...o }); };
  const plain = (str) => push(str.replace(/\*/g, "")); // single emphasis marks
  for (const x of s.matchAll(/(`+)([\s\S]*?)\1|(!?)\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\s*\)|<(https?:[^>\s]+)>|\*\*|__|\\(.)/g)) {
    plain(s.slice(at, x.index));
    if (x[1]) push(x[2], { mono: true });
    else if (x[4] != null) { if (!x[3]) push(x[4].replace(/\*\*|__|`/g, ""), { href: x[5] }); }
    else if (x[6] || x[7]) push(x[6] || x[7]);
    else bold = !bold;
    at = x.index + x[0].length;
  }
  plain(s.slice(at));
  return { block, runs };
}

// Where a line's links fall when it wraps at `width` (greedy, between words, as text wraps): [{ href, line, x0, x1 }].
// `w(ch, run)`: a character's width.
export function linkBoxes(runs, width, w) {
  const chars = runs.flatMap((r) => [...r.s].map((ch) => ({ ch, w: w(ch, r), href: r.href })));
  const out = [];
  let x = 0, line = 0;
  for (let i = 0; i < chars.length;) {
    let j = i, k;
    while (j < chars.length && chars[j].ch !== " ") j++;
    for (k = j; k < chars.length && chars[k].ch === " ";) k++;
    const word = chars.slice(i, j).reduce((n, c) => n + c.w, 0);
    if (x > 0 && x + word > width) { line++; x = 0; }
    for (let n = i; n < k; n++) {
      const c = chars[n], last = out[out.length - 1];
      if (c.href && last?.href === c.href && last.line === line && last.x1 === x) last.x1 = x + c.w;
      else if (c.href) out.push({ href: c.href, line, x0: x, x1: x + c.w });
      x += c.w;
    }
    i = k;
  }
  return out;
}
// The preview font's character widths (measured: diffBody's probe), by font: { [ch]: px }.
const CHAR_W = {};
const PROBE = Array.from({ length: 95 }, (_, k) => String.fromCharCode(32 + k));

// A text selection's ends, first to last: [{ i, c }, { i, c }].
const WORD = /[\w$]/;
const ordered = ({ a, b }) => (a.i < b.i || (a.i === b.i && a.c <= b.c) ? [a, b] : [b, a]);

const rowHeight = (size) => Math.ceil(size * 1.8), charWidth = (size) => size * 0.64;

// One per panel (kept in its ctx.state), drawn straight into the panel's render: a View nested from a tab mod is
// released when the panel's loader window closes, and so are timers started from a render. Handles made in event
// handlers last, so the search box's input is made on its first click.
class Changes {
  // sizes: measured sizes, kept in the panel's state for this mod (an element reports only when its size changes,
  // so a reloaded module wouldn't hear them again). prefs: this agent's choices (ctx.prefs): scope, mode, tree, nav.
  constructor(tab, sizes, prefs) {
    this.tab = tab; this.sz = sizes; this.prefs = prefs;
    this.closed = new Set(); // the tree's closed folders (prefs.tree: the list is a tree)
    this.files = []; this.options = []; this.query = ""; this.at = 0;
    this.setDiff(null, []);
  }

  // The picked scope, else against the base branch; one not on offer (yet) falls back without being saved, so a
  // refresh before the base branch is known doesn't stick this agent on Unstaged.
  get scope() {
    // `wanted`: a scope a jump asked for (revealComment's `scope`), kept while it's being resolved.
    const has = (id) => this.options.some((o) => o.id === id) || id === this.wanted, s = this.prefs.scopePick ?? "base";
    return !this.options.length || has(s) ? s : has("base") ? "base" : this.options[0].id;
  }
  set scope(v) { this.prefs.scopePick = v; }
  // md: a Markdown file while prefs.preview is on, its lines drawn as Markdown. mode: "unified" or "split"; "preview"
  // for md unified (md side by side stays "split", so it pairs and picks lines as split does).
  get md() { return Boolean(this.prefs.preview) && isMarkdown(this.diffPath); }
  get mode() { const m = this.prefs.mode ?? "unified"; return this.md && m !== "split" ? "preview" : m; }
  set mode(v) { this.prefs.mode = v; }

  // Puts the keyboard in the search box; its input is made the first time (in an event handler or a key command).
  find(cx) {
    if (this.input) { this.input.focus(); this.typing = true; cx.notify(); return; }
    const input = (this.input = InputState.new({ placeholder: "Filter files" }));
    input.on("change", (_e, cx) => { this.query = input.value(); cx.notify(); });
    input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    input.on("submit", (_e, cx) => { const f = this.shown()[0]; if (f) this.pick(f.path, cx); });
    input.focus();
    this.typing = true;
    cx.notify();
  }

  agent() {
    return panes().find((p) => p.tab === this.tab && p.terminal);
  }

  // What the scope compares: { a, b } for `git diff a b`.
  async range(root, opt, worktree) {
    const index = () => git(root, ["write-tree"]).then((s) => s.trim());
    const head = async () => (await tryGit(root, ["rev-parse", "-q", "--verify", "HEAD"])) || EMPTY;
    switch (opt.id) {
      case "unstaged": return { a: await index(), b: await worktree() };
      case "staged": return { a: await head(), b: await index() };
      case "default": case "base": return { a: await git(root, ["merge-base", "HEAD", opt.ref]).then((s) => s.trim()), b: await worktree() };
      case "turn": {
        const turn = shared(TURNS)?.[this.agent()?.terminal];
        if (!turn || turn.root !== root) throw new Error("No agent turn seen yet: one is recorded when the agent starts working with this panel open");
        const b = await worktree();
        return { a: b === turn.tree && turn.prev ? turn.prev : turn.tree, b };
      }
      default: return { a: opt.a, b: opt.b };
    }
  }

  // Whether a refresh is running. busy is when it started: it runs on the panel's cx, so a panel closed or
  // reloaded mid-refresh drops it and it never finishes (this view outlives the panel): after a minute it's dead.
  running() { return Boolean(this.busy) && Date.now() - this.busy < 60000; }

  refresh(cx) {
    if (this.running()) { this.again = true; return; }
    const mine = (this.busy = Date.now());
    cx.spawn(async (cx) => {
      try {
        const agent = this.agent();
        const root = agent?.cwd && (await tryGit(agent.cwd, ["rev-parse", "--show-toplevel"]));
        if (!root) { this.root = null; this.files = []; this.setDiff(null, []); this.error = agent?.cwd ? "Not a git repository" : "No folder"; return; }
        const branch = agent.branch;
        if (this.root !== root || this.branch !== branch) {
          this.root = root; this.branch = branch; this.files = []; this.key = null; this.last = null; this.setDiff(null, []);
          this.refs = null;
        }
        // Read again while there's no base: a git read that failed once (a fresh worktree, say) mustn't stick.
        if (!this.refs?.base) {
          const def = await defaultBranch(root);
          this.refs = { def, base: await baseBranch(root, branch, def) };
        }
        const { def, base } = this.refs;
        // The commits (for the scope menu) are read alongside the scope's files; awaited first only for a commit's scope.
        const commitsP = commitsOf(root, base);
        const commitOpts = (cs) => cs.map((c) => ({ id: `commit:${c.hash}`, group: "commits", a: c.parent, b: c.hash, short: c.short, label: c.subject }));
        const fixed = [
          { id: "unstaged", label: "Unstaged" },
          { id: "staged", label: "Staged" },
          ...(def && def !== base ? [{ id: "default", ref: def, label: `Against default (${def})` }] : []),
          ...(base ? [{ id: "base", ref: base, label: `Against base (${base})` }] : []),
          { id: "turn", label: "Last agent turn" },
          // The agent's PRs, as github-pr last fetched them: its branch's and ones attached to it.
          ...(globalThis.contextPanel?.["github-pr"]?.cachedPrs?.(agent.cwd, branch, agent.terminal) ?? []).map((pr) => ({
            id: `pr:${pr.url}`, group: "prs", pr, short: `#${pr.number}`,
            label: pr.state === "OPEN" ? pr.title : `${pr.title} (${pr.state.toLowerCase()})` })),
        ];
        // A commit off the branch's own (a jump's, from build-booklet: one already on the base, say) is read on its own.
        const listed = (cs) => commitOpts(cs).find((o) => o.id === this.scope);
        if (this.scope.startsWith("commit:") && this.extra?.id !== this.scope && !listed(await commitsP)) {
          const line = await tryGit(root, ["log", "-1", "--format=%H%x1f%P%x1f%h%x1f%s", this.scope.slice(7)]);
          const [hash, parents, short, subject] = (line ?? "").trim().split("\x1f");
          this.extra = hash ? { id: this.scope, group: "commits", a: parents?.split(" ")[0] || EMPTY, b: hash, short, label: subject } : null;
        }
        let opt = fixed.find((o) => o.id === this.scope) ?? listed(await commitsP) ?? (this.extra?.id === this.scope ? this.extra : null);
        // A scope not on offer (no base branch, a commit rebased away) shows Unstaged, unsaved, as the scope getter does.
        if (!opt) opt = fixed.find((o) => o.id === "base") ?? fixed[0];
        // A PR's files come from its patch; every other scope is `git diff a b`.
        let tree, a, b, key, patch;
        if (opt.pr) {
          patch = await prPatch(opt.pr.url);
          key = `pr ${opt.pr.url} ${patch.sig}`;
          if (key !== this.key) { this.files = patch.files.map(({ lines, ...f }) => f); this.key = key; }
        } else {
          ({ a, b } = await this.range(root, opt, async () => (tree ??= await snapshot(root))));
          key = `${a} ${b}`;
          if (key !== this.key) {
            const flags = ["diff", "--no-renames", "-z"];
            const [names, nums] = await Promise.all([git(root, [...flags, "--name-status", a, b]), git(root, [...flags, "--numstat", a, b])]);
            this.files = parseChanged(names, nums);
            this.key = key;
          }
        }
        await reanchorUnder(root); // comments follow their files' edits before they're placed
        const commits = commitOpts(await commitsP);
        this.options = [...fixed, ...commits, ...(this.extra && !commits.some((o) => o.id === this.extra.id) ? [this.extra] : [])];
        this.error = null;
        if (!this.files.some((f) => f.path === this.sel)) this.sel = this.shown()[0]?.path ?? null;
        const diffKey = `${key} ${this.sel}`;
        // The range just read: a pick (below) diffs one file against it, without reading the scope again.
        this.last = { root, a, b, key, patch };
        if (this.sel && this.diffKey !== diffKey) { cx.notify(); await this.showFile(this.last, this.sel); } // the files show while the diff loads
        if (!this.sel) this.setDiff(null, []);
      } catch (e) {
        this.error = String(e?.message ?? e); this.files = []; this.key = null; this.last = null; this.setDiff(null, []);
      } finally {
        if (this.busy !== mine) return; // taken for dead and refreshed again meanwhile
        this.busy = 0; this.at = Date.now();
        if (this.again) { this.again = false; this.refresh(cx); }
        cx.notify();
      }
    });
  }

  async showFile({ root, a, b, key, patch }, path) {
    const diffKey = `${key} ${path}`;
    if (!patch) return this.loadDiff(root, a, b, path, diffKey);
    const f = patch.files.find((x) => x.path === path);
    this.setDiff(diffKey, clip(f?.lines.length ? f.lines : [f?.binary ? "Binary file changed" : "No text changes"]), path);
  }

  async loadDiff(root, a, b, path, key) {
    const file = this.files.find((f) => f.path === path);
    // The file after the change, for the lines between hunks (none to show in an added or deleted file).
    const whole = file && file.status === "M" && !file.binary
      ? git(root, ["cat-file", "-p", `${b}:${path}`]).then((s) => clip(s.replace(/\n$/, "").split("\n")), () => null) : null;
    const out = await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", a, b, "--", path]).catch((e) => `!${e.message}`);
    const all = out.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
    const lines = out.startsWith("!") ? ["Cannot show this diff: " + out.slice(1)]
      : first < 0 ? [file?.binary ? "Binary file changed" : "No text changes"] : all.slice(first);
    const text = await whole;
    if (this.sel !== path) return; // picked another file meanwhile: its own load shows it
    this.setDiff(key, clip(lines), path, text);
  }

  // text: the file after the change, as lines, for expanding the context (null: none, as for a PR's patch).
  setDiff(key, lines, path, text = null) {
    if (key !== this.diffKey) { this.sx = 0; this.tsel = null; } // a new diff starts at its left, unselected
    this.diffKey = key;
    this.diffPath = path ?? null; // the diff pane shows this file, not this.sel, until the picked one's diff is in
    this.diffLines = lines; this.diffText = text;
    // The context revealed is the file's: kept while it changes under the agent, dropped for another file.
    if (this.revealed?.path !== this.diffPath) this.revealed = { path: this.diffPath, ranges: [] };
    this.buildRows();
  }

  // Reveals new lines from..to of the diff's file (an expand button).
  reveal(from, to, cx) {
    this.revealed.ranges.push([from, to]);
    this.tsel = null; // its rows' indices move
    this.buildRows();
    cx.notify();
  }

  buildRows() {
    const path = this.diffPath;
    this.rows = markChanges(highlight(expandRows(diffRows(this.diffLines), this.diffText, this.revealed.ranges), path && langOf(path)));
    if (isMarkdown(path)) {
      markTables(markFences(markMeta(this.rows)));
      // Fenced code in its language's colors, each line on its own (a block comment over lines isn't followed).
      for (const r of this.rows) {
        const lang = r.fence === "code" && r.lang && langOf(`x.${FENCE_LANGS[r.lang.toLowerCase()] ?? r.lang.toLowerCase()}`);
        if (lang) r.tokens = tokenize(r.text, lang).tokens;
      }
    }
    this.pairs = null;
    this.longest = Math.max(0, ...this.rows.map((r) => r.text.length));
    this.gutterChars = Math.max(3, String(Math.max(0, ...this.rows.map((r) => r.number ?? r.old ?? 0))).length);
  }

  shown() {
    const q = this.query.trim().toLowerCase();
    return q ? this.files.filter((f) => f.path.toLowerCase().includes(q)) : this.files;
  }

  // The list's rows: the shown files, flat or as a tree (all open while searching).
  listRows() {
    const files = this.shown();
    return this.prefs.tree ? treeRows(files, this.query.trim() ? new Set() : this.closed) : files.map((file) => ({ file, depth: 0 }));
  }

  pick(path, cx) {
    this.sel = path;
    if (this.typing) this.input?.blur();
    this.overList = false;
    // The last refresh's range: just this file's diff. The poll catches the scope changing since.
    const last = this.last;
    if (last && !this.running() && this.files.some((f) => f.path === path)) {
      cx.spawn(async (cx) => { try { await this.showFile(last, path); } finally { cx.notify(); } });
    } else this.refresh(cx);
    cx.notify();
  }

  setScope(id, cx) {
    this.scope = id; this.scopeOpen = false; this.key = null; this.files = []; this.setDiff(null, []);
    this.refresh(cx);
    cx.notify();
  }

  // Scroll handles go with the mod whose handler made them: a jump's (goto, revealComment) are made in github-pr's or
  // the chat's click, so reloading that mod releases them. A released one is dropped; the next pointer move over the
  // diff (mouseMove) makes new ones. The text fields (the filter, the comment draft) go the same way when the mod that
  // made them reloads; they're made again on next use (a draft's unsent text is lost).
  dropReleased() {
    for (const [k, probe] of [["scroll", "offset"], ["xscroll", "offset"], ["input", "value"], ["draft", "value"]]) {
      try { this[k]?.[probe](); } catch (e) { if (/releas/i.test(String(e?.message ?? e))) this[k] = null; else throw e; }
    }
    if (!this.input) this.typing = false;
  }

  render(cx, width) {
    this.renderCx = cx; // for a jump's next pass (diff), during this render only
    this.dropReleased();
    // A jump from the PR tab (goto, below): its scope and file, then its line once the diff is drawn.
    // A comment's jump (revealComment) has an absolute path: it waits for the repo's root, and keeps the scope unless
    // the file isn't in it (then: against the base branch, which has the working tree's changes).
    const g = gotos.get(this.agent()?.terminal);
    if (g && !(g.abs && !this.root)) {
      gotos.delete(this.agent()?.terminal);
      this.scroll ??= g.scroll; this.xscroll ??= g.xscroll;
      const path = g.abs ? (g.abs.startsWith(`${this.root}/`) ? g.abs.slice(this.root.length + 1) : null) : g.path;
      this.sel = path ?? this.sel; this.gotoLine = g.line ?? null; this.gotoSide = g.side ?? "new";
      if (g.scope?.startsWith("commit:")) this.wanted = g.scope;
      const scope = g.scope ?? (path && !this.files.some((f) => f.path === path) ? "base" : this.scope);
      if (scope !== this.scope) this.setScope(scope, cx); else this.refresh(cx);
    }
    if (!this.running() && Date.now() - this.at > POLL && !checking()) this.refresh(cx);
    const t = theme();
    const zoom = Number(settings().zoom) || 1;
    this.w = width;
    const wide = width >= WIDE;
    const root = v_flex().size_full().min_h(0).text_size(13).text_color(t.foreground)
      .on_size_change((size, cx) => {
        const h = size.height / zoom;
        if (h !== this.h) { this.h = h; cx.notify(); }
      });
    if (wide) {
      return root.child(h_resizable(`changes-split-${this.tab}`).flex_1().min_h(0)
        .on_resize((sizes, cx) => { if (sizes[0] !== this.sz.listW) { this.sz.listW = sizes[0]; cx?.notify(); } })
        .child(resizable_panel().size(this.sz.listW ?? LIST_W).size_range(160, Math.max(160, this.w - 240))
          .child(this.listColumn(t)))
        .child(resizable_panel().child(v_flex().size_full().min_h(0).child(this.diff(t)))));
    }
    // Narrow: the files above the diff, as tall as they need up to half the tab; folded, they show over the diff
    // while the search box has the keyboard.
    const height = Math.min(this.listRows().length * ROW + 8, this.h ? this.h / 2 : Infinity);
    const listEl = this.list(t, Math.max(height, 36));
    return root.child(this.toolbar(t, true))
      .when(!this.collapsed, (el) => el.child(listEl.border_b_1().border_color(t.border)))
      .child(v_flex().flex_1().min_h(0).relative().child(this.diff(t))
        // Held open while the pointer is over it, so a click on a file lands though the search box lost focus.
        .when(Boolean(this.collapsed && (this.typing || this.overList)), (el) => el.child(div().id("changes-over").absolute().top(0).left(0).right(0)
          .bg(t.chrome).border_b_1().border_color(t.border).shadow_lg()
          .on_hover((over, cx) => { if (over !== this.overList) { this.overList = over; cx.notify(); } })
          .child(listEl))));
  }

  // The scope menu, the search box, the list / tree switch and, narrow, the fold button. Focused, the search box slides over the
  // scope menu to the column's full width (less the fold button).
  toolbar(t, narrow) {
    const opt = this.options.find((o) => o.id === this.scope);
    const label = opt ? (opt.short ? `${opt.short} ${opt.label}` : opt.label) : "Against base";
    const item = (o) => h_flex().id(`scope-${o.id}`).h(28).px(8).gap(8).rounded(6).items_center().cursor_pointer()
      .when(o.id === this.scope, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.setScope(o.id, cx))
      .when(Boolean(o.short), (el) => el.child(div().flex_none().text_color(t.dim).font_family(settings().font_family ?? "JetBrains Mono").text_size(11).child(o.short)))
      .child(div().flex_1().min_w(0).truncate().child(o.label));
    // The scopes, then each group under a line and its heading.
    const groups = [["prs", "Pull requests"], ["commits", "Commits"]].map(([id, title]) => [title, this.options.filter((o) => o.group === id)]);
    // The search: an icon button at the bar's end (before the fold button) that, focused, widens leftwards over
    // the scope menu to the column's start. The column's width is the list column's (wide) or the tab's.
    const pad = 8, gap = 6, right = pad + (narrow ? 2 : 1) * (26 + gap);
    const colW = narrow ? this.w - 1 : (this.sz.listW ?? LIST_W);
    const open = Boolean(this.typing);
    return h_flex().id("changes-bar").h(40).flex_none().px(pad).gap(gap).items_center().relative().border_b_1().border_color(t.border)
      .child(Popover.new("changes-scope").anchor("top_left").open(Boolean(this.scopeOpen))
        .on_open_change((open, cx) => { this.scopeOpen = open; cx.notify(); })
        .trigger(h_flex().id("changes-scope-trigger").flex_none().h(28).max_w(Math.max(80, colW - right - 28 - gap - pad)).px(8).gap(4).rounded(7).items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover)).tooltip("What to compare")
          .child(div().min_w(0).truncate().text_size(12).child(label))
          .child(svg(CHROME("chevron-down")).size(12).flex_none().text_color(t.muted)))
        .content(div().pt(4).child(v_flex().id("changes-scope-menu").w(300).max_h(420).overflow_y_scroll().p(4).gap(2).rounded(8).bg(t.popover)
          .border_1().border_color(t.border).shadow_lg()
          .children(this.options.filter((o) => !o.group).map(item))
          .children(groups.filter(([, list]) => list.length).flatMap(([title, list]) => [
            div().h(1).my(4).flex_none().bg(t.border),
            div().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child(title),
            ...list.map(item),
          ])))))
      .child(div().flex_1())
      .child(div().id("changes-tree").size(26).flex_none().flex().items_center().justify_center().rounded(6)
        .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        // Shows the current layout; hovered, the one a click changes to.
        .tooltip(this.prefs.tree ? "Change to list" : "Change to tree")
        .on_hover((over, cx) => { if (over !== this.overTree) { this.overTree = over; cx.notify(); } })
        .on_click((_e, cx) => { this.prefs.tree = !this.prefs.tree; cx.notify(); })
        .child(svg(ICON(Boolean(this.prefs.tree) !== Boolean(this.overTree) ? "list-tree" : "list")).size(15)))
      .when(narrow, (el) => el.child(div().id("changes-fold").size(26).flex_none().flex().items_center().justify_center().rounded(6)
        .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(this.collapsed ? "Show files" : "Hide files")
        .on_click((_e, cx) => { this.collapsed = !this.collapsed; cx.notify(); })
        .child(svg(ICON(this.collapsed ? "panel-top-open" : "panel-top-close")).size(15))))
      .child(h_flex().id("changes-search").absolute().top(6).h(28).right(right)
        .w(open ? Math.max(28, colW - pad - right) : 28).transition("width", { duration: 160, easing: "ease-out" })
        .overflow_hidden().px(7).gap(6).items_center().rounded(7).border_1()
        .border_color(open ? t.accent : "#00000000").when(open, (el) => el.bg(t.chrome).cursor_text())
        .when(!open, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Filter files (⌘F)"))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.find(cx); })
        .on_key_down((e, cx) => { if (e.key === "escape") { this.input?.blur(); cx.stop_propagation(); } })
        .child(svg(CHROME("search")).size(13).flex_none().text_color(this.query.trim() && !open ? t.accent : open ? t.muted : t.foreground))
        .when(Boolean(this.input), (el) => el.child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12))));
  }

  // The changed files that match the search; height: fixed (narrow), else it fills its column.
  list(t, height) {
    const files = this.shown();
    const indent = (depth) => 8 + depth * 8;
    // this.key is the scope's last answer: until there is one, it's loading (not empty).
    const empty = this.error || (this.key == null ? "Loading changes…" : this.files.length ? "No files match" : "No changes");
    const rows = this.listRows().map(({ dir, path, name, open, file: f, depth }) => {
      if (dir) return h_flex().id(`change-dir-${path}`).h(ROW).flex_none().pl(indent(depth)).pr(8).gap(6).items_center().rounded(7)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.closed[open ? "add" : "delete"](path); cx.notify(); })
        .child(svg(CHROME(open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim))
        .child(svg(CHROME("folder")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(name));
      const parts = f.path.split("/"), fname = parts.pop();
      return h_flex().id(`change-${f.path}`).h(ROW).flex_none().pl(this.prefs.tree ? indent(depth) + 18 : 8).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
        .when(this.sel === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.pick(f.path, cx))
        .child(div().w(12).flex_none().text_size(11).text_color(STATUS_COLOR(t, f.status)).child(f.status))
        // A tree row is just the name; a flat one, its folder (dim, cut first) before it.
        .child(this.prefs.tree ? div().flex_1().min_w(0).truncate().child(fname)
          : h_flex().flex_1().min_w(0).child(div().flex_1().min_w(0).max_w_full().truncate().text_color(t.dim).child(parts.length ? parts.join("/") + "/" : ""))
            .child(div().flex_shrink(1).min_w(0).max_w(260).truncate().child(fname)))
        .when(f.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
        .when(f.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
    });
    return div().relative().min_h(0).when(height == null, (e) => e.flex_1()).when(height != null, (e) => e.h(height).flex_none())
      .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(4)
        .children(rows).when(!files.length, (e) => e.child(h_flex().p(8).gap(6).items_center().text_size(12).text_color(t.dim)
          // Loading gets the agents list's spinner (its opacity loop keeps the frames coming).
          .when(!this.error && this.key == null, (el) => el.child(svg(CHROME("spinner")).size(12).flex_none().spin(900)
            .loop("opacity", { from: 0.97, to: 1, period: 1000 })))
          .child(empty))))
      .child(Scrollbar.vertical("changes-list").absolute().inset_0());
  }

  // The shown files' comments, in the list's order, each file's by line (whole-file ones first): this tab's own and
  // the PR's review threads (github-pr's, as the diff shows them), resolved ones only while resolved ones are shown.
  // Each as [{ path, c: { id, start, end, old, text, resolved, who } }]; `who`: a thread's author.
  navComments() {
    if (!this.root) return [];
    const all = showResolved();
    return this.listRows().filter((r) => r.file).flatMap(({ file: { path } }) => [
      ...fileComments(`${this.root}/${path}`, { shown: true }),
      ...this.prThreads(path).filter(({ th }) => all || !th.resolved).map(({ th }) => ({ ...threadComment(th), who: th.comments[0]?.login })),
    ].map((c) => ({ path, c })).sort((a, b) => (a.c.end ?? -1) - (b.c.end ?? -1)));
  }

  // The PR's review threads on a file, [{ pr, th }] (github-pr's): a PR scope's, else the agent's branch PRs'.
  prThreads(path) {
    const gh = globalThis.contextPanel?.["github-pr"], agent = this.agent();
    return (agent && gh?.threadsOn?.(agent.cwd, agent.branch, agent.terminal, path, this.options.find((o) => o.id === this.scope)?.pr?.url)) || [];
  }

  // The next (dir 1) or previous (-1) comment's file, at its last line; from the one last jumped to, else the ends.
  jumpComment(dir, cx) {
    const list = this.navComments();
    if (!list.length) return;
    const i = list.findIndex((it) => it.c.id === this.navAt);
    this.jumpTo(list[i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length], cx);
  }

  jumpTo({ path, c }, cx) {
    this.navAt = c.id;
    if (!this.scroll) { this.scroll = VirtualListScrollHandle.new(); this.xscroll = ScrollHandle.new(); } // made in a handler, so they last
    this.gotoLine = c.end ?? null; this.gotoSide = c.old ? "old" : "new";
    if (path !== this.sel) this.pick(path, cx);
    else { if (c.end == null) this.scroll.scroll_to_item(0); cx.notify(); } // a whole-file comment sits above the first row
  }

  // The wide layout's left column: the toolbar and files, and under them (with any comments) the comments panel,
  // dragged up from its bar to list them.
  listColumn(t) {
    const files = v_flex().size_full().min_h(0).child(this.toolbar(t, false)).child(this.list(t, null));
    const list = this.navComments();
    // The panel's height in prefs.nav, so a new agent starts with it as the last one left it.
    return v_resizable(`changes-comments-split-${this.tab}`).size_full()
      .on_resize((sizes, cx) => { const h = Math.round(sizes[1]); if (h !== this.prefs.nav) { this.prefs.nav = h; cx.notify(); } })
      .child(resizable_panel().size_range(100).child(files))
      .child(resizable_panel().size(this.prefs.nav ?? NAV_H).size_range(NAV_H).child(this.commentPanel(t, list)));
  }

  // The comments' count (or which one was last jumped to) with previous / next, then the comments, a click on one
  // jumping to it.
  commentPanel(t, list) {
    const i = list.findIndex((it) => it.c.id === this.navAt);
    const btn = (id, icon, tip, dir) => div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(6)
      .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => this.jumpComment(dir, cx)).child(svg(icon).size(14));
    const bar = h_flex().h(NAV_H).flex_none().px(10).gap(6).items_center().border_t_1().border_color(t.border)
      .child(svg(ICON("message")).size(13).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted)
        .child(!list.length ? "No comments" : i < 0 ? `${list.length} comment${list.length === 1 ? "" : "s"}` : `Comment ${i + 1} of ${list.length}`))
      // Resolved comments, here and in the diffs (the same switch as the diff header's Show resolved).
      .child(div().id("changes-comment-resolved").size(22).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
        .when(showResolved(), (e) => e.bg(t.selected).text_color(t.foreground)).when(!showResolved(), (e) => e.text_color(t.muted))
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(showResolved() ? "Hide resolved comments" : "Show resolved comments")
        .on_click((_e, cx) => { toggleShowResolved(); cx.notify(); }).child(svg(CHROME("circle-check")).size(14)))
      .child(h_flex().flex_none().gap(1)
        .child(btn("changes-comment-prev", ICON("chevron-up"), "Previous comment", -1))
        .child(btn("changes-comment-next", CHROME("chevron-down"), "Next comment", 1)));
    // One line: where (file and lines, dim, kept whole up to a cap) then the text's first line, cut to fit.
    const item = (it, k) => h_flex().id(`changes-comment-${it.c.id}`).h(ROW).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .when(k === i, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.jumpTo(it, cx))
      .child(div().flex_shrink(1).min_w(0).max_w(140).truncate().text_size(11).text_color(t.dim)
        .child(`${it.path.split("/").pop()}${it.c.start == null ? "" : `:${it.c.old ? "old " : ""}${lineSpan(it.c.start, it.c.end)}`}`))
      .when(Boolean(it.c.who), (e) => e.child(div().flex_none().text_size(11).text_color(t.muted).child(`@${it.c.who}`)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(it.c.resolved ? t.dim : t.foreground).child(it.c.text.split("\n")[0]));
    return v_flex().size_full().min_h(0).child(bar)
      .child(div().relative().flex_1().min_h(0)
        .child(v_flex().id("changes-comments").absolute().inset_0().overflow_y_scroll().p(4).children(list.map(item)))
        .child(Scrollbar.vertical("changes-comments").absolute().inset_0()));
  }

  // The selected file's diff, under a bar with its name, counts and the unified / side by side switch.
  diff(t) {
    const size = Number(settings().font_size) || 12, height = rowHeight(size);
    const file = this.files.find((f) => f.path === this.diffPath);
    const gutter = Math.ceil(this.gutterChars * charWidth(size)) + 4;
    // One button: shows the layout it switches to.
    const sideBySide = this.mode === "split";
    const modeBtn = div().id("changes-mode").size(24).flex_none().flex().items_center().justify_center()
      .rounded(6).cursor_pointer().tooltip(sideBySide ? "Unified" : "Side by side").text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { this.mode = sideBySide ? "unified" : "split"; cx.notify(); })
      .child(svg(ICON(sideBySide ? "rows" : "columns")).size(14));
    const preview = this.md;
    const previewBtn = div().id("changes-preview").size(24).flex_none().flex().items_center().justify_center()
      .rounded(6).cursor_pointer().tooltip(preview ? "Show the source" : "Preview the Markdown")
      .when(preview, (e) => e.bg(t.selected).text_color(t.foreground)).when(!preview, (e) => e.text_color(t.muted))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { this.prefs.preview = !preview; this.tsel = null; cx.notify(); })
      .child(svg(ICON("eye")).size(14));
    const bar = h_flex().h(40).flex_none().px(10).gap(8).items_center().border_b_1().border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(file?.path ?? ""))
      .when(Boolean(file?.add), (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${file.add}`)))
      .when(Boolean(file?.del), (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${file.del}`)))
      .children([file && this.root ? resolvedToggle(t, `${this.root}/${file.path}`, "changes-resolved", this.prThreads(file.path).filter(({ th }) => th.resolved).length) : null].filter(Boolean))
      // A comment on the whole file, not its lines: the form opens above the diff.
      .when(Boolean(file && this.root), (el) => el.child(div().id("changes-file-comment").size(24).flex_none().flex().items_center()
        .justify_center().rounded(6).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Comment on this file")
        .on_click((_e, cx) => { this.picked = { path: file.path, file: true }; this.openForm(cx); }).child(svg(ICON("message")).size(14))))
      .when(Boolean(file && this.root && file.status !== "D"), (el) => el.child(div().id("changes-vscode").size(24).flex_none().flex().items_center()
        .justify_center().rounded(6).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open in VS Code at the first change")
        .on_click(() => this.openInVSCode(file.path)).child(svg(ICON("vscode")).size(14))))
      .when(isMarkdown(file?.path), (el) => el.child(previewBtn))
      .child(modeBtn);
    if (!file) return v_flex().flex_1().min_h(0).child(bar)
      .child(div().p(12).text_size(12).text_color(t.dim).child(this.files.length ? "Select a file to see its changes" : ""));

    // Comments for the chat: press a line number and drag (or Shift+press) for a range; the comment form opens under
    // it. Rows can't have handlers (virtual lists), so the body's mouse handlers find the row from the pointer (hitAt).
    const pk = this.picked?.path === file.path ? this.picked : null;
    const inPick = (side, n) => pk && n != null && pk.side === side && n >= Math.min(pk.a, pk.b) && n <= Math.max(pk.a, pk.b);
    const hv = this.hover;
    // Picked numbers are one block (rounded only at its ends); a hovered one shows the comment icon, until a drag.
    // `line`: centred in that much of the row's top (a wrapped preview row's first line), not in the whole row.
    const num = (n, side, i, line = null) => {
      const picked = Boolean(inPick(side, n)), hovered = n != null && !this.dragging && hv?.i === i && hv.side === side;
      const up = picked && inPick(side, lineOf(rows[i - 1], side, this.mode)), down = picked && inPick(side, lineOf(rows[i + 1], side, this.mode));
      const label = hovered ? svg(ICON("message")).size(12).text_color(t.background) : n == null ? "" : String(n);
      return div().w(gutter).h_full().flex().flex_none().items_center().justify_end().pr(2).cursor_pointer()
        .text_color(picked || hovered ? t.background : t.dim).when(picked || hovered, (e) => e.bg(t.accent))
        .when(!up, (e) => e.rounded_t(3)).when(!down, (e) => e.rounded_b(3))
        .when(line != null, (e) => e.items_start())
        .child(line != null ? div().h(line).flex().items_center().child(label) : label);
    };
    // A changed line: a faint wash, and a bar in the full color at its left end (a context line keeps the room). The
    // bars of a run of same-kind lines join into one, inset and rounded only at the run's ends.
    const tint = (el, kind, prev, next) => {
      const color = kind === "+" ? t.ansi2 : kind === "-" ? t.ansi1 : null;
      const first = prev !== kind, last = next !== kind;
      return el.when(Boolean(color), (e) => e.bg(color + "18"))
        .child(v_flex().w(3).h_full().flex_none().when(first, (e) => e.pt(2)).when(last, (e) => e.pb(2))
          .when(Boolean(color), (e) => e.child(div().w_full().flex_1().bg(color)
            .when(first, (e) => e.rounded_t(2)).when(last, (e) => e.rounded_b(2)))));
    };
    // A line's text, in its syntax colors when it has them. Unified scrolls sideways by moving only the text (this.sx,
    // from the wheel: see diffBody), so the change bar, the numbers and the comments stay put; side by side truncates.
    const sx = this.mode === "split" ? 0 : this.sx ?? 0;
    // Selected text (textAt): the columns of a row's text under the selection, washed behind it. Monospace, so a
    // column is cw wide (measured: see diffBody).
    const cw = this.cw ?? charWidth(size);
    const ts = this.tsel?.mode === this.mode ? this.tsel : null, [s0, e0] = ts ? ordered(ts) : [];
    const mark = (r, i, side) => {
      if (!ts || ts.side !== side || i < s0.i || i > e0.i) return null;
      const c0 = i === s0.i ? s0.c : 0, c1 = Math.min(r.text.length, i === e0.i ? e0.c : Infinity);
      return c1 > c0 ? div().absolute().top(0).bottom(0).left(c0 * cw - sx).w((c1 - c0) * cw).bg(t.accent + "40") : null;
    };
    // The words that changed within a changed line (markChanges), a stronger wash of the line's own color.
    const spans = (r) => (r.spans ?? []).map(([c0, c1]) => div().absolute().top(0).bottom(0).left(c0 * cw - sx).w((c1 - c0) * cw)
      .bg((r.kind === "+" ? t.ansi2 : t.ansi1) + "50"));
    const code = (r, i, side = null) => {
      const m = mark(r, i, side); // first, so the text draws over it
      return (!r.tokens ? div() : h_flex()).flex_1().min_w(0).relative().overflow_hidden().cursor_text().children([...spans(r), ...(m ? [m] : [])])
        .child(!r.tokens ? div().ml(-sx).whitespace_nowrap().child(r.text)
          : h_flex().flex_none().ml(-sx).children(r.tokens.map(([s, kind]) => div().flex_none().whitespace_nowrap()
            .when(Boolean(kind), (e) => e.text_color(SYNTAX(t)[kind])).child(s))));
    };
    // A hunk's header; over hidden lines, their expand buttons first (EXPAND_W each: expandAt finds them by x).
    const hunk = (r) => !r.gap ? div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.dim).child(r.text)
      : h_flex().w_full().h(height).flex_none().items_center().bg(t.raised).text_color(t.dim)
        .children(expandButtons(r.gap).map(([icon]) => div().w(EXPAND_W).h_full().flex_none().flex().items_center().justify_center()
          .cursor_pointer().text_color(t.accent).child(svg(icon).size(14))))
        .child(div().flex_1().min_w(0).px(8).truncate().child(r.text || `${r.gap.e - r.gap.s + 1} hidden lines`));
    const unified = (r, i) => r.kind === "@" || r.kind === "" ? hunk(r)
      : tint(h_flex().w_full().h(height).flex_none().gap(7).pl(2), r.kind, rows[i - 1]?.kind, rows[i + 1]?.kind).child(num(r.number ?? r.old, r.number != null ? "new" : "old", i)).child(code(r, i))
        .when(Boolean(inPick(r.number != null ? "new" : "old", r.number ?? r.old)), (e) => e.bg(t.accent + "26"));
    // The left half is exactly half, so the divider (and the right half's bars) sit still whatever either side holds.
    const sized = (el, side) => side === "left" ? el.w_1_2().flex_none() : el.flex_1();
    const half = (r, side, i) => !r ? sized(div().min_w(0).h_full().bg(t.raised), side)
      : tint(sized(h_flex().min_w(0).h_full().overflow_hidden().gap(6).pl(2), side), r.kind, rows[i - 1]?.[side]?.kind, rows[i + 1]?.[side]?.kind)
        .child(num(side === "left" ? r.old : r.number, side === "left" ? "old" : "new", i)).child(code(r, i, side))
        .when(Boolean(inPick(side === "left" ? "old" : "new", side === "left" ? r.old : r.number)), (e) => e.bg(t.accent + "26"));
    const split = (r, i) => r.kind !== "pair" ? hunk(r)
      : h_flex().w_full().h(height).flex_none().child(half(r.left, "left", i)).child(div().w(1).h_full().flex_none().bg(t.border)).child(half(r.right, "right", i));

    // Preview: each line as Markdown on its own, in the app's font, wrapping (so its height is measured: mdKey). A table's
    // rows are monospace, padded (markTables) and unwrapped so their pipes line up; a line's indent becomes padding (four
    // spaces would make it a code block).
    const mono = settings().font_family ?? "JetBrains Mono";
    // A fence's lines are one block: its opening line the top (the language, dim), its closing line the bottom, the code
    // between in its language's colors (buildRows), wrapping between words (colored runs can't wrap mid-run).
    const codeLine = (r) => {
      const syn = SYNTAX(t);
      const parts = (r.tokens ?? [[r.text, null]]).flatMap(([s, kind]) => (s.match(/\S+\s*|\s+/g) ?? []).map((p) => [p, kind]));
      return v_flex().flex_1().min_w(0).mr(12).px(10).justify_center().overflow_hidden().bg(t.raised).font_family(mono).text_size(size)
        .when(r.fence === "open", (e) => e.rounded_t(6).text_size(11).text_color(t.dim).child(r.lang ?? ""))
        .when(r.fence === "close", (e) => e.rounded_b(6))
        .when(r.fence === "code", (e) => e.child(h_flex().flex_wrap().children(parts.map(([p, kind]) => div().flex_none().whitespace_nowrap()
          .when(Boolean(kind), (d) => d.text_color(syn[kind])).child(p)))));
    };
    // The front matter (markMeta) as a card: its opening line the top, labelled; a field a row, its key dim in a column
    // as wide as the longest (about 7px a letter), its value wrapping beside it; its closing line the bottom.
    const metaLine = (r) => {
      const card = v_flex().flex_1().min_w(0).mr(12).px(12).justify_center().overflow_hidden().bg(t.raised)
        .border_l_1().border_r_1().border_color(t.border).font_family(settings().ui_font ?? "Geist").text_size(12.5);
      // 4px off the hunk header above it (the row grows by that: the card keeps a line's height).
      if (r.meta === "open") return card.mt(4).min_h(height).rounded_t(8).border_t_1().text_size(11).text_color(t.dim).child("Front matter");
      if (r.meta === "close") return card.rounded_b(8).border_b_1();
      return card.py(3).child(h_flex().items_start().gap(12)
        .child(div().w(r.metaKeyChars * 7 + 4).flex_none().text_color(t.muted).child(r.metaKey ?? ""))
        .child(div().flex_1().min_w(0).text_color(t.foreground).child(r.metaValue)));
    };
    const mdText = (r, i, idp) => {
      if (r.table != null) return div().w_full().overflow_hidden().whitespace_nowrap().font_family(mono).text_size(size)
        .text_color(/^\|[\s:|-]+\|$/.test(r.table) ? t.dim : t.foreground).child(r.table);
      const text = r.text.trimStart();
      return !text ? div() : div().pl((r.text.length - text.length) * 6).child(TextView.markdown(`${idp}-${i}`, text).text_size(13));
    };
    // `h`: its measured height, in the list. The change bar and the number's box fill the row (h_full), which needs a
    // definite height; the measured copy (h null) takes its text's. The number sits on the first line (lineKey), so a
    // one-line row's is centred.
    // `side`: side by side, its "left" or "right" half (numbered as split's are).
    const previewRow = (r, i, h = null, idp = "changes-md", side = null) => {
      if (r.kind === "@" || r.kind === "") return hunk(r);
      const line = h != null && lineKey(r) && (this.measured?.h[lineKey(r)] ?? this.measured?.was?.[lineKey(r)]);
      const [n, ns] = side === "left" ? [r.old, "old"] : side === "right" ? [r.number, "new"] : [r.number ?? r.old, r.number != null ? "new" : "old"];
      const kind = (row) => (side ? row?.[side]?.kind : row?.kind);
      const el = h_flex().min_h(height).when(h != null, (e) => e.h(h).overflow_hidden()).items_stretch().gap(side ? 6 : 7).pl(2);
      return tint(side ? sized(el.min_w(0), side) : el.w_full(), r.kind, kind(rows[i - 1]), kind(rows[i + 1]))
        .child(num(n, ns, i, line ? Math.min(line, h) : null))
        // A rule: drawn here, in the middle of its row (TextView's sits off centre).
        .child(r.meta ? metaLine(r) : r.fence ? codeLine(r) : isRule(r) ? v_flex().flex_1().min_w(0).pr(12).justify_center().child(div().h(1).w_full().bg(t.border))
          : div().flex_1().min_w(0).py(3).pr(12).font_family(settings().ui_font ?? "Geist").child(mdText(r, i, idp)))
        .when(Boolean(inPick(ns, n)), (e) => e.bg(t.accent + "26"));
    };
    // Side by side preview: a pair's halves as preview rows, the row as tall as the taller (measured whole: mdKey).
    const splitPreview = (r, i, h = null, idp = "changes-md") => r.kind !== "pair" ? hunk(r)
      : h_flex().w_full().min_h(height).when(h != null, (e) => e.h(h)).items_stretch()
        .child(!r.left ? sized(div().min_w(0).bg(t.raised), "left") : previewRow(r.left, i, h, `${idp}-l`, "left"))
        .child(div().w(1).flex_none().bg(t.border))
        .child(!r.right ? sized(div().min_w(0).bg(t.raised), "right") : previewRow(r.right, i, h, `${idp}-r`, "right"));
    const isRule = (r) => !r.fence && !r.meta && r.table == null && /^\s*([-*_])(\s*\1){2,}\s*$/.test(r.text);
    // A preview row's height, by what's drawn (blank lines, rules and hunks are one line high): null for those.
    // A pair's, by both halves'.
    const mdKey = (r) => {
      if (!this.md || !r) return null;
      if (r.kind === "pair") { const a = mdKey(r.left), b = mdKey(r.right); return a || b ? `md2:${hash(`${a}|${b}`)}` : null; }
      return r.kind && r.kind !== "@" && r.text.trim() && !isRule(r)
        ? `md:${hash(`${r.fence}|${r.meta}|${r.metaKeyChars}|${r.table ?? r.text}`)}` : null;
    };
    // Its first line: the row with only its block's marker and a letter, one line high. Few of them (a heading level,
    // a list item, code...), so few to measure. A table row is one line already.
    const firstLine = (r) => ({ ...r, tokens: null, metaValue: "x", text: r.fence ? "x" : `${/^\s*(#{1,6}\s+|>[>\s]*|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/.exec(r.text)[0].trimStart()}x` });
    const lineKey = (r) => mdKey(r) && r.table == null ? `md1:${hash(`${r.fence}|${firstLine(r).text}`)}` : null;

    const rows = this.mode === "split" ? (this.pairs ??= splitRows(this.rows)) : this.rows;
    const mdRow = this.mode === "split" ? splitPreview : previewRow;
    const draw = this.md ? mdRow : this.mode === "split" ? split : unified;
    const id = `changes-diff-${this.mode}${this.md ? "-md" : ""}-${this.diffKey}`; // a new file starts at its top
    // The PR's review threads on this file, each under the line it's on (github-pr's cards; a click opens a reply
    // under one). A PR scope shows that PR's; the others, the agent's branch PRs'. With any, rows are measured (list).
    // The comment form, under the last line of the range it was opened for: a new pick's drag leaves it there until
    // the release, so the lines don't jump mid-drag.
    const fp = this.formPk?.path === file.path && this.draft ? this.formPk : null;
    const inForm = (n) => n != null && n >= Math.min(fp.a, fp.b) && n <= Math.max(fp.a, fp.b);
    // -1: above the first row (a whole-file comment's place).
    const formAt = !fp ? null : fp.file ? -1 : rows.findLastIndex((r) => inForm(lineOf(r, fp.side, this.mode)));
    const where = fp && (fp.file ? `${fp.path.split("/").pop()} (whole file)`
      : `${fp.path.split("/").pop()}:${lineSpan(Math.min(fp.a, fp.b), Math.max(fp.a, fp.b))}${fp.side === "old" ? " (before the change)" : ""}`);
    // Unified scrolls sideways: the form and cards keep to what's on screen (the body's width, from its left edge).
    const ml = 0, W = this.bodyW || 320; // the diff no longer scrolls as a whole: only its text moves sideways
    // A reply's form closes its comment's card (comments.js `joined`): no "where", the card says it.
    const joined = Boolean(fp && this.replying);
    // The form's text, measured off the list (measurer; rows can't take handlers), by its text: it sizes the textarea
    // and the row. New text keeps the last measured height until it's measured (a frame), else the height would jump
    // to the guess from its length and back; before the first, that guess.
    const formKey = fp && `form-text:${this.draft.value()}`;
    if (formKey && this.measured?.h?.[formKey] != null) this.formTextH = this.measured.h[formKey];
    const textH = formKey ? this.formTextH ?? null : null;
    const form = () => commentForm(t, { where, input: this.draft, w: W, ml, bar: true, joined, textH });
    const formBtns = () => commentFormButtons(t, { where: joined ? "" : where, input: this.draft, w: W, ml, bar: true, send: this.sendLabel(), joined });
    // The file's kept comments (comments.js), each under its last line: a removed line's number for one on the file
    // before the change, else the new one (unified also finds an old-side one on a context line).
    const abs = `${this.root}/${file.path}`;
    const cardsAt = new Map();
    for (const c of fileComments(abs)) {
      if (c.id === this.editing && fp) continue; // the form stands in for it
      const at = c.start == null ? -1 : rows.findIndex((r) => lineOf(r, c.old ? "old" : "new", this.mode) === c.end || (this.mode !== "split" && c.old && r.kind === " " && r.old === c.end));
      if (c.start == null || at >= 0) cardsAt.set(at, [...(cardsAt.get(at) ?? []), c]);
    }
    // The form: under the comment it replies to, else after the line's comments.
    const after = (i) => {
      const cards = cardsAt.get(i) ?? [], into = i === formAt && joined && cards.some((c) => c.id === this.replying);
      return [...cards.flatMap((c) => [`c:${c.id}`, ...(into && c.id === this.replying ? ["form", "form-btns"] : [])]),
        ...(i === formAt && !into ? ["form", "form-btns"] : [])];
    };
    const byId = new Map(fileComments(abs).map((c) => [c.id, c]));
    const extra = (key) => key === "form" ? form() : key === "form-btns" ? formBtns() : commentCard(t, byId.get(key.slice(2)), { w: W, ml, bar: true, open: joined && key === `c:${this.replying}` });
    const extraClick = (key, cx, y) => {
      const x = (this.press?.x ?? -1) / (Number(settings().zoom) || 1);
      if (key === "form-btns") return this.formClick(x, W, cx);
      const c = key.startsWith("c:") && byId.get(key.slice(2));
      const which = c && actionHit(c, x, W, y, this.measured?.h[key] ?? this.measured?.was?.[key]);
      if (which === "edit") this.editComment(file.path, c, cx);
      else if (which === "reply") this.replyTo(file.path, c, cx);
      else if (which) { cardAction(abs, c, which); cx.notify(); }
    };
    // The PR's review threads on this file, each under the line it's on (github-pr's cards; a click opens a reply
    // under one). A PR scope shows that PR's; the others, the agent's branch PRs'. Their heights aren't known before
    // they're drawn, so they're measured in a hidden copy (measurer, in diffBody), all the time: a reply or a card's
    // text laying out later changes a height. With every height known the diff is one virtual list whatever it holds,
    // so hover, dragging and jumps to a line work with threads too.
    const gh = globalThis.contextPanel?.["github-pr"], agent = this.agent();
    const found = this.prThreads(file.path);
    const store = (this.replies ??= {});
    // A PR thread's rows carry the blue comment bar too (as comments.js's rows do): the bar's 5px come off the card's
    // width, and off the x its clicks are placed by.
    const barred = (it) => ({ ...it, click: it.click && ((cx, x, y) => it.click(cx, x - 5, y)),
      el: (t, at) => h_flex().w_full().items_stretch().child(div().w(3).ml(2).flex_none().bg(t.accent))
        .child(div().flex_1().min_w(0).child(it.el(t, at && { x: at.x - 5, y: at.y }))) });
    const fh = formHeights(this.draft, W, joined, textH);
    // A comment's card has no set height: it's measured, like a PR thread.
    const extraH = (key) => (key === "form" ? fh.top : key === "form-btns" ? fh.buttons : undefined);
    const seq = found.length ? threadItems(rows, found) : rows.map((row, i) => ({ row, i }));
    const extraItem = (key) => ({ key, el: () => extra(key), click: (cx, _x, y) => extraClick(key, cx, y), h: extraH(key) });
    const items = [...after(-1).map(extraItem), ...seq.flatMap((it) => (it.th ? prThreadItems(gh, store, it.pr, it.th, { w: W - 5, ml, agent: agent?.terminal }).map(barred)
      : [{ key: String(it.i), i: it.i, mk: mdKey(rows[it.i]), el: () => mdRow(rows[it.i], it.i, null, "changes-md-measure"),
        click: rows[it.i].gap && ((cx, x) => this.expandAt(rows[it.i].gap, x, cx)) }, ...after(it.i).map(extraItem)]))];
    // Measured heights, by key, for this width (a new width measures again). Until a row is measured at the new width
    // it keeps its last height (was), so a resize doesn't collapse every row for a frame.
    if (this.measured?.w !== W) this.measured = { w: W, h: {}, was: { ...this.measured?.was, ...this.measured?.h } };
    const measured = this.measured.h, was = this.measured.was;
    // A reply's field (github-pr's "w" row) is measured once: drawn twice, its text box would have two places to type.
    // A preview line is measured once per text (mk), however many lines share it.
    const mks = new Set();
    this.unmeasured = items.filter((it) => it.mk ? measured[it.mk] == null && !mks.has(it.mk) && mks.add(it.mk)
      : it.i == null && it.h == null && (!it.key.startsWith("w") || measured[it.key] == null));
    if (formKey && measured[formKey] == null) this.unmeasured.push({ mk: formKey, el: () => formTextProbe(this.draft, W, true) });
    for (const it of items) { // and each preview row's first line (lineKey), each half's side by side
      const row = it.mk && rows[it.i];
      for (const [r, sd] of !row ? [] : row.kind === "pair" ? [[row.left, "l"], [row.right, "r"]] : [[row, ""]]) {
        const lk = r && lineKey(r);
        if (lk && measured[lk] == null && !mks.has(lk)) {
          mks.add(lk);
          this.unmeasured.push({ mk: lk, el: () => previewRow(firstLine(r), it.i, null, `changes-md-line${sd}`) });
        }
      }
    }
    const sizes = items.map((it) => (it.mk ? measured[it.mk] ?? was[it.mk] ?? height : it.i != null ? height : it.h ?? measured[it.key] ?? was[it.key] ?? height));
    // The line at the list's top stays there when the rows change under it (preview, side by side, the file's diff read
    // again): the old offset could sit past the new rows' end, a blank list. A new file starts at its top.
    const view = `${this.mode}|${this.md}|${this.diffKey}`, L0 = this.layout;
    if (this.scroll && this.scrolledPath !== file.path) { this.scrolledPath = file.path; this.scroll.scroll_to_item(0); }
    else if (this.scroll && L0 && L0.path === file.path && L0.view !== view) {
      let y = this.scroll.offset().y, k = 0;
      while (k < L0.items.length - 1 && y >= L0.sizes[k]) y -= L0.sizes[k++];
      while (k < L0.items.length - 1 && L0.items[k].i == null) k++; // a comment or thread: the line after it
      const r0 = L0.items[k]?.i != null ? L0.rows[L0.items[k].i] : null;
      const side = lineOf(r0, "new", L0.mode) != null ? "new" : "old", n = lineOf(r0, side, L0.mode);
      const at = n == null ? -1 : items.findIndex((it) => it.i != null && lineOf(rows[it.i], side, this.mode) === n);
      this.scroll.scroll_to_item(Math.max(0, at));
    }
    this.layout = { items, sizes, rows, path: file.path, gutter, cw, threads: found.length > 0, view, mode: this.mode, lineKey, font: settings().ui_font ?? "Geist" };
    // A jump: what's under its line (the comment) a third of the way down. The handle only scrolls to an item, so the
    // item a third of the view above that goes to the top.
    if (this.scroll && this.gotoLine != null && rows.length && this.diffKey?.endsWith(` ${this.sel}`)) {
      let at = items.findIndex((it) => it.i != null && lineOf(rows[it.i], this.gotoSide ?? "new", this.mode) === this.gotoLine);
      const lineAt = at, H = this.scroll.viewport_size().height || (this.h ?? 0) - 40;
      if (at >= 0) at = Math.min(at + 1, items.length - 1);
      for (let above = H / 3; at > 0 && above >= sizes[at - 1]; ) above -= sizes[--at];
      // "top" brings an item to the near edge only: one below the view lands at its bottom, the line out of sight.
      // So a jump down first centers an item a little past where the view should end up (it overshoots), and the
      // next render brings `at`, now above the view's top, to the top. At the list's end it goes no further.
      let aligned = true;
      if (at >= 0) {
        const top = sizes.slice(0, at).reduce((a, b) => a + b, 0), y = this.scroll.offset().y;
        const atEnd = y >= this.scroll.content_size().height - H - 1;
        aligned = Math.abs(y - top) < 1 || (atEnd && y < top);
        if (y < top - 1 && !atEnd) {
          let k = at, pos = top;
          while (k < items.length - 1 && pos + sizes[k] / 2 < top + H / 2) pos += sizes[k++];
          this.scroll.scroll_to_item(k, "center");
        } else this.scroll.scroll_to_item(at);
      }
      // Cards and threads not yet measured (a new file's) stand at a row's height; measured a frame later they grow and
      // push the line down out of view. So the jump is made again each render until every height above it is known
      // (a few renders at most: one that never settles gives up rather than holding the list).
      const guessed = lineAt >= 0 && items.slice(0, lineAt + 1).some((it) => it.i == null && it.h == null && (it.mk ? measured[it.mk] : measured[it.key]) == null);
      this.gotoTries = (this.gotoTries ?? 0) + 1;
      if ((!guessed && aligned) || this.gotoTries > 8) { this.gotoLine = null; this.gotoTries = 0; }
      // The next pass, after this frame: a scroll alone doesn't render again (and a render can't notify itself).
      else this.renderCx?.timer.after(0, (cx) => cx.notify());
    }
    const byKey = new Map(items.map((it) => [it.key, it]));
    const listEl = v_virtual_list(id, items.length, sizes, (i) => items[i].key, (range) => items.slice(range.start, range.end)
      .map((it, k) => (it.i != null ? draw(rows[it.i], it.i, sizes[range.start + k]) : it.el(t, this.pointer?.key === it.key ? this.pointer : null)))).size_full()
      .on_item_click((key, cx) => this.itemClick(byKey.get(key), cx))
      .when(Boolean(this.scroll), (e) => e.track_scroll(this.scroll));
    return this.diffBody(t, bar, listEl, id, size, gutter);
  }

  // The file in the person's own VS Code (its extensions too), at the diff's first added line (else its first line).
  openInVSCode(path) {
    const line = this.rows.find((r) => r.kind === "+")?.number ?? this.rows.find((r) => r.number != null)?.number ?? 1;
    exec("code", ["-g", `${this.root}/${path}:${line}`, this.root]).catch(() => {});
  }

  // The link to a file under the pointer in a preview row, as an absolute path, or null. Rows can't take handlers (a
  // virtual list's), so the line is laid out again here (mdRuns, linkBoxes) with the font's measured widths, from where
  // previewRow puts its text: after the change bar, the number and the gaps (as textAt), its indent and its block's.
  // Web links are left to TextView, which opens them itself.
  linkAt(e) {
    const L = this.layout, p = e.local_position, cw = CHAR_W[L?.font];
    if (!L || !p || !cw) return null;
    const zoom = Number(settings().zoom) || 1, x = p.x / zoom, w = (e.bounds?.width ?? 0) / zoom, split = this.mode === "split";
    let y = p.y / zoom + (this.scroll?.offset().y ?? 0), k = 0;
    while (k < L.items.length && y >= L.sizes[k]) y -= L.sizes[k++];
    const row = L.items[k]?.i != null ? L.rows[L.items[k].i] : null, sd = split ? (x < w / 2 ? "left" : "right") : null;
    const r = split ? (row?.kind === "pair" ? row[sd] : null) : row;
    if (!r || !r.kind || r.kind === "@" || r.fence || r.meta || r.table != null || !/\]\(/.test(r.text)) return null;
    const text = r.text.trimStart(), md = mdRuns(text);
    if (!md) return null;
    const left = (sd === "right" ? Math.floor(w / 2) + 1 : 0) + L.gutter + (split ? 17 : 19) + (r.text.length - text.length) * 6 + (md.block ? 14 : 0);
    const right = sd === "left" ? Math.floor(w / 2) : w;
    const avg = cw.x ?? 7, mono = (this.cw ?? 7) * 13 / (Number(settings().font_size) || 12) * 0.9;
    const boxes = linkBoxes(md.runs, right - 12 - left, (ch, run) => (run.mono ? mono : (cw[ch] ?? avg) * (run.bold ? 1.05 : 1)));
    // Its lines' height: its first line's measured row, less the text's 3px above and below (previewRow).
    const lk = L.lineKey(r), lineH = Math.max(14, (this.measured?.h[lk] ?? this.measured?.was?.[lk] ?? 26) - 6);
    const line = Math.floor((y - 3) / lineH), at = x - left;
    const hit = boxes.find((b) => b.line === line && at >= b.x0 - 3 && at <= b.x1 + 3);
    return hit ? docPath(hit.href, this.root, this.diffPath) : null;
  }

  // A preview link's file: shown here if it's one of the changed files (as a preview), else opened in VS Code.
  openDoc(abs, cx) {
    const rel = this.root && abs.startsWith(`${this.root}/`) ? abs.slice(this.root.length + 1) : null;
    if (rel && this.files.some((f) => f.path === rel)) this.pick(rel, cx);
    else exec("code", ["-g", abs, ...(this.root ? [this.root] : [])]).catch(() => {});
  }

  // A press on a hidden run's row: the expand button under x, if any.
  expandAt(gap, x, cx) {
    const b = expandButtons(gap)[Math.floor(x / EXPAND_W)];
    if (b) this.reveal(b[1], b[2], cx);
  }

  // A list row clicked (a comment, a PR thread, the form): its click with where the press was in it, x from the
  // list's left and y from the row's top (every row's height is known, so its top is too).
  itemClick(it, cx) {
    if (!it?.click) return;
    const L = this.layout, zoom = Number(settings().zoom) || 1, k = L?.items.indexOf(it) ?? -1;
    let top = -(this.scroll?.offset().y ?? 0);
    for (let j = 0; j < k; j++) top += L.sizes[j];
    const p = this.press ?? {};
    it.click(cx, (p.x ?? -1) / zoom, k >= 0 && p.y != null ? p.y / zoom - top : undefined);
  }

  // The row under the pointer and where in it, { key, x, y } (x from the list's left, y from the row's top), for rows
  // that style their own hover (a PR comment's time): rows can't hover by themselves.
  pointerAt(e) {
    const L = this.layout, p = e.local_position;
    if (!L || !p) return null;
    const zoom = Number(settings().zoom) || 1;
    let y = p.y / zoom + (this.scroll?.offset().y ?? 0), k = 0;
    while (k < L.items.length && y >= L.sizes[k]) y -= L.sizes[k++];
    const it = L.items[k];
    return it && it.i == null ? { key: it.key, x: p.x / zoom, y } : null;
  }

  // The line number under the pointer: { i (row), side, n }, or null. Positions are window px (÷ zoom).
  hitAt(e) {
    const L = this.layout, p = e.local_position;
    if (!L || !p) return null;
    const zoom = Number(settings().zoom) || 1, x = p.x / zoom, w = (e.bounds?.width ?? 0) / zoom;
    let y = p.y / zoom + (this.scroll?.offset().y ?? 0), k = 0;
    while (k < L.items.length && y >= L.sizes[k]) y -= L.sizes[k++];
    const i = L.items[k]?.i;
    if (i == null) return null; // not a diff line: a comment, a thread or the form
    const r = L.rows[i], zone = L.gutter + 14; // the change bar, the number and the gap after it
    const side = this.mode === "split" ? (x <= zone ? "old" : x >= w / 2 && x <= w / 2 + zone ? "new" : null)
      : x <= zone ? (r.number != null ? "new" : "old") : null;
    const n = side && lineOf(r, side, this.mode);
    return n != null && side ? { i, side, n } : null;
  }

  // The text column under the pointer: { i (row), c (column), side ("left"/"right" side by side, else null) }, or null
  // off a line. Dragging (side given) keeps to that side and to the nearest line above, past the ends too.
  textAt(e, side) {
    const L = this.layout, p = e.local_position;
    if (!L || !p) return null;
    const zoom = Number(settings().zoom) || 1, x = p.x / zoom, w = (e.bounds?.width ?? 0) / zoom, split = this.mode === "split";
    let y = p.y / zoom + (this.scroll?.offset().y ?? 0), k = 0;
    while (k < L.items.length - 1 && y >= L.sizes[k]) y -= L.sizes[k++];
    if (side !== undefined) while (k > 0 && L.items[k].i == null) k--;
    const i = L.items[k]?.i;
    if (i == null) return null;
    const sd = side !== undefined ? side : split ? (x < w / 2 ? "left" : "right") : null;
    const r = split ? (L.rows[i].kind === "pair" ? L.rows[i][sd] : null) : L.rows[i];
    if (side === undefined && (!r || r.kind === "@" || r.kind === "")) return null;
    // Where the text starts: the row's padding, change bar, number and the gaps between (see unified and half).
    const x0 = (split && sd === "right" ? w / 2 + 1 : 0) + L.gutter + (split ? 17 : 19);
    return { i, c: Math.max(0, Math.round((x - x0 + (split ? 0 : this.sx ?? 0)) / L.cw)), side: sd };
  }

  // The selected text, its lines joined (hunk headers and empty halves left out).
  selText() {
    const L = this.layout, ts = this.tsel;
    if (!L || !ts || ts.mode !== this.mode) return "";
    const [a, b] = ordered(ts), out = [];
    for (let i = a.i; i <= b.i; i++) {
      const row = L.rows[i], r = ts.side ? (row?.kind === "pair" ? row[ts.side] : null) : row?.kind === "@" || row?.kind === "" ? null : row;
      if (r) out.push(r.text.slice(i === a.i ? a.c : 0, i === b.i ? b.c : undefined));
    }
    return out.join("\n");
  }

  // The body's pointer: hovering a line number marks it; pressing one starts a pick, dragging stretches it (same side,
  // whatever the column), and letting go opens the comment form. Shift+press stretches the current pick.
  mouseMove(e, cx) {
    // PR threads' buttons (github-pr's rows) restyle on hover only when drawn again: draw them as the pointer moves,
    // or their hover shows late.
    if (this.layout?.threads && !this.dragging) { this.pointer = this.pointerAt(e); cx.notify(); }
    if (!this.scroll) { this.scroll = VirtualListScrollHandle.new(); this.xscroll = ScrollHandle.new(); cx.notify(); } // made in a handler, so they last
    if (this.selecting && this.tsel) {
      const p = this.textAt(e, this.tsel.side), b = this.tsel.b;
      if (p && (p.i !== b.i || p.c !== b.c)) { this.tsel = { ...this.tsel, b: p }; cx.notify(); }
      return;
    }
    if (this.dragging && this.picked) {
      const L = this.layout, h = this.hitAt({ ...e, local_position: { x: 0, y: e.local_position.y }, bounds: e.bounds });
      const row = h && L.rows[h.i];
      const n = row ? lineOf(row, this.picked.side, this.mode) : null;
      if (n != null && n !== this.picked.b) { this.picked = { ...this.picked, b: n }; cx.notify(); }
      return;
    }
    const h = this.hitAt(e), was = this.hover;
    if (h?.i !== was?.i || h?.side !== was?.side) { this.hover = h; cx.notify(); }
  }

  mouseDown(e, cx) {
    this.press = { x: e.local_position?.x, y: e.local_position?.y, w: e.bounds?.width ?? 0, shift: e.modifiers.shift }; // for itemClick
    const h = this.hitAt(e), path = this.layout?.path;
    if (!h) { // on a line's text: a selection starts (Shift+press stretches the current one)
      if (this.md) { const doc = this.linkAt(e); if (doc) this.openDoc(doc, cx); return; } // proportional text: no selection
      const p = this.textAt(e), ts = this.tsel;
      const keep = p && e.modifiers.shift && ts?.mode === this.mode && ts.side === p.side;
      this.tsel = keep ? { ...ts, b: p } : p && { mode: this.mode, side: p.side, a: p, b: p };
      // Double-click selects the word under the pointer, triple-click the line.
      const n = e.click_count ?? 1, row = p && this.layout.rows[p.i], s = (p?.side ? row?.[p.side] : row)?.text ?? "";
      if (p && n >= 2) {
        let a = n >= 3 ? 0 : Math.min(p.c, s.length), b = n >= 3 ? s.length : a;
        if (n === 2) { while (a > 0 && WORD.test(s[a - 1])) a--; while (b < s.length && WORD.test(s[b])) b++; }
        this.tsel = { mode: this.mode, side: p.side, a: { i: p.i, c: a }, b: { i: p.i, c: b } };
      }
      this.selecting = Boolean(p) && n < 2;
      if (p) (this.focus ??= cx.focus_handle()).focus(); // for Cmd+C; only here, so a press in a comment's field keeps it
      cx.notify();
      return;
    }
    this.tsel = null;
    const p = this.picked;
    if (e.modifiers.shift && p?.path === path && p.side === h.side) { this.picked = { ...p, b: h.n }; this.openForm(cx); return; }
    this.picked = { path, side: h.side, a: h.n, b: h.n };
    this.dragging = true;
    cx.notify();
  }

  mouseUp(cx) {
    this.selecting = false;
    if (!this.dragging) return;
    this.dragging = false;
    this.openForm(cx);
  }

  pickLine(path, side, n, extend, cx) {
    const p = this.picked;
    this.picked = extend && p?.path === path && p.side === side ? { ...p, b: n } : { path, side, a: n, b: n };
    this.openForm(cx);
  }

  // The comment form for the picked lines, its field focused (made on first use, in a handler).
  openForm(cx) {
    this.formPk = { ...this.picked };
    if (this.editing) { this.editing = null; this.draft?.set_value(""); } // a new pick leaves the comment being edited
    this.replying = null; // and the thread being replied to
    this.draft ??= commentDraft("Leave a comment", (text, cx) => this.sendForm(text, cx), (cx) => cx.notify());
    this.draft.focus();
    cx.notify();
  }

  // An unsent comment's pencil: the form on its lines, holding its text; Save puts the new text in its place.
  editComment(path, c, cx) {
    this.picked = c.start == null ? { path, file: true } : { path, side: c.old ? "old" : "new", a: c.start, b: c.end };
    this.openForm(cx);
    this.editing = c.id;
    this.draft.set_value(c.text);
  }

  // A sent comment's Reply: the form on its lines, under it; Reply adds to its thread (comments.js replyComment).
  replyTo(path, c, cx) {
    this.picked = c.start == null ? { path, file: true } : { path, side: c.old ? "old" : "new", a: c.start, b: c.end };
    this.openForm(cx);
    this.replying = c.id;
  }

  sendLabel() {
    return this.editing ? "Save" : this.replying ? "Reply" : "Send to chat";
  }

  // `submit`: Fix, the chat sends it now.
  sendForm(text, cx, submit = false) {
    const { path, side, a, b, file } = this.formPk;
    if (this.editing) { updateComment(`${this.root}/${path}`, this.editing, text); this.endPick(cx); return; }
    if (this.replying) {
      const abs = `${this.root}/${path}`, c = fileComments(abs).find((x) => x.id === this.replying);
      if (c) replyComment(this.tab, abs, this.agent()?.cwd, c, text);
      this.endPick(cx);
      return;
    }
    submitComment(this.tab, `${this.root}/${path}`, this.agent()?.cwd,
      file ? { start: null, end: null, old: false, text } : { start: Math.min(a, b), end: Math.max(a, b), old: side === "old", text }, submit);
    this.endPick(cx);
  }

  // A press on the form's row: Send to chat, Fix or Cancel, found by x (comments.js formHit).
  formClick(x, w, cx) {
    const hit = formHit(x, w, this.sendLabel());
    if (hit === "send" || hit === "fix") { const text = this.draft?.value().trim(); if (text && this.formPk) this.sendForm(text, cx, hit === "fix"); }
    else if (hit === "cancel") this.endPick(cx);
  }

  endPick(cx) {
    this.picked = null; this.dragging = false; this.formPk = null; this.editing = null; this.replying = null; this.formTextH = null;
    this.draft?.set_value("");
    cx.notify();
  }

  diffBody(t, bar, listEl, id, size, gutter) {
    const body = listEl;
    // Unified: a sideways wheel (or Shift+wheel) moves the lines' text, as far as the longest line needs.
    const sideways = (e, cx) => {
      if (this.mode !== "unified") return; // side by side truncates, the preview wraps
      const dx = e.delta?.x || (e.modifiers?.shift ? e.delta?.y : 0) || 0;
      const max = Math.max(0, this.longest * charWidth(size) + gutter + 24 - (this.bodyW || 0));
      const next = Math.min(max, Math.max(0, (this.sx ?? 0) - dx));
      if (next !== (this.sx ?? 0)) { this.sx = next; cx.notify(); }
    };
    return v_flex().flex_1().min_h(0).child(bar)
      .child(div().id("changes-diff-body").flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .on_mouse_down("left", (e, cx) => this.mouseDown(e, cx))
        .on_mouse_move((e, cx) => this.mouseMove(e, cx))
        .on_size_change((sz, cx) => { const w = sz.width / (Number(settings().zoom) || 1); if (w !== this.bodyW) { this.bodyW = w; cx.notify(); } })
        .on_scroll_wheel((e, cx) => sideways(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.mouseUp(cx))
        .on_hover((over, cx) => { if (!over && (this.hover || this.pointer)) { this.hover = null; this.pointer = null; cx.notify(); } })
        .when(Boolean(this.focus), (e) => e.track_focus(this.focus))
        .on_key_down((e, cx) => {
          if (e.key === "c" && e.modifiers.platform && this.tsel) { const s = this.selText(); if (s) cx.write_to_clipboard(s); cx.stop_propagation(); }
          else if (e.key === "escape" && this.picked) { this.endPick(cx); cx.stop_propagation(); }
          else if (e.key === "escape" && this.tsel) { this.tsel = null; cx.notify(); cx.stop_propagation(); }
        })
        // A column's width, from 100 of them in the diff's font (cw: textAt and the selection's wash).
        .child(div().id("changes-cw").absolute().top(0).left(0).flex_none().whitespace_nowrap().opacity(0).child("0".repeat(100))
          .on_size_change((sz, cx) => { const cw = sz.width / (Number(settings().zoom) || 1) / 100; if (cw && cw !== this.cw) { this.cw = cw; cx.notify(); } }))
        .children(this.unmeasured?.length ? [this.measurer()] : []) // under the list, which covers it
        .children(this.md && !CHAR_W[settings().ui_font ?? "Geist"] ? [this.charProbe()] : [])
        .child(body).child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0()));
  }

  // The preview font's character widths (linkAt): each printable character 20 times, out of sight. A space is measured
  // between two x's (it'd be trimmed at an end).
  charProbe() {
    const font = settings().ui_font ?? "Geist", zoom = Number(settings().zoom) || 1, got = (this.charsGot ??= {});
    return v_flex().absolute().top(0).left(0).items_start().opacity(0).font_family(font).text_size(13)
      .children(PROBE.map((ch, k) => div().id(`changes-chw-${k}`).flex_none().whitespace_nowrap().child(ch === " " ? `x${" ".repeat(20)}x` : ch.repeat(20))
        .on_size_change((sz, cx) => {
          got[ch] = sz.width / zoom;
          if (PROBE.every((c) => got[c] != null)) {
            const w = Object.fromEntries(PROBE.map((c) => [c, got[c] / 20]));
            w[" "] = (got[" "] - 2 * w.x) / 20;
            CHAR_W[font] = w; this.charsGot = null; cx.notify();
          }
        })));
  }

  // The PR threads' rows, drawn out of sight at the list's width: each reports its height when it changes, and the list
  // (which needs every row's height before it draws) takes it from the next render.
  measurer() {
    const t = theme(), zoom = Number(settings().zoom) || 1, m = this.measured;
    return v_flex().absolute().top(0).left(0).w(this.bodyW || 320).opacity(0)
      .children(this.unmeasured.map((it) => {
        const k = it.mk ?? it.key; // a preview line's by its text
        return div().id(`measure-${k}`).w_full()
          .on_size_change((sz, cx) => { const h = sz.height / zoom; if (m && m.h[k] !== h) { m.h[k] = h; cx.notify(); } })
          .child(it.el(t));
      }));
  }
}

// Shows a PR's files here, at a file and line (path and line may be null; side: GitHub's LEFT or RIGHT), for the
// agent with this terminal: its panel switches to this tab (on GOTO), and its view takes the jump on its next render.
// Called from a click (the scroll handles are made here: a render can't make them).
const GOTO = "agents-sidebar.changes-goto";
const gotos = new Map(); // terminal -> { scope, path, line, side, scroll, xscroll }
function goto(terminal, prUrl, path, line, side = null) {
  if (!terminal) return;
  gotos.set(terminal, { scope: `pr:${prUrl}`, path, line, side: side === "LEFT" ? "old" : "new", scroll: VirtualListScrollHandle.new(), xscroll: ScrollHandle.new() });
  setShared(GOTO, { agent: terminal, tab: MOD, at: Date.now() });
  globalThis.contextPanelShow?.(panes().find((p) => p.terminal === terminal)?.tab); // a chat's button: open a shut panel
}

// A chat's comment chip clicked (shepherdr-chat): this tab in the chat's panel (opened if it's shut), at the comment's
// file and last line. `c`: the chat's copy ({ path, end, old }), its path under the agent's folder or absolute.
function revealComment(tab, c) {
  const agent = panes().find((p) => p.tab === tab && p.terminal);
  if (!agent || !c?.path) return;
  const abs = c.path.startsWith("/") ? c.path : `${agent.cwd}/${c.path}`;
  // c.scope: a scope to show it in (build-booklet's "commit:<hash>"), else the current one.
  gotos.set(agent.terminal, { abs, line: c.end, side: c.old ? "old" : "new", scope: c.scope ?? null, scroll: VirtualListScrollHandle.new(), xscroll: ScrollHandle.new() });
  setShared(GOTO, { agent: agent.terminal, tab: MOD, at: Date.now() });
  globalThis.contextPanelShow?.(tab);
}

(globalThis.contextPanel ??= {})[MOD] = {
  // Lays itself out: the panel gives it the whole tab body, unscrolled.
  fill: true,
  langOf, tokenize, // the Files tab's (files.js) syntax colors for a file with PR comments
  actionHit, cardAction, updateComment, replyComment, commentCard, commentDraft, commentForm, commentFormButtons, fileComments, formHit, lineSpan,
  resolvedToggle, submitComment, reanchor, prThreadItems, // the Files tab's comments (files.js)
  badge: (ctx) => { trackTurn(ctx); return null; },
  // The panel's key commands: "find" (⌘F) shows this tab with the keyboard in its search box.
  command: (name, ctx) => {
    if (name !== "find") return false;
    if (!(ctx.state.view instanceof Changes)) ctx.state.view = new Changes(ctx.tab, (ctx.state.sizes ??= {}), ctx.prefs);
    ctx.state.view.prefs = ctx.prefs;
    ctx.state.view.find(ctx.cx);
    return true;
  },
  goto, // github-pr's jumps here
  revealComment, // shepherdr-chat's comment chips
  render: (ctx) => {
    // A reloaded module starts over with its new code.
    if (!(ctx.state.view instanceof Changes)) ctx.state.view = new Changes(ctx.tab, (ctx.state.sizes ??= {}), ctx.prefs);
    // The view outlives a panel (kept state), but each panel has its own prefs object: point it at this one's.
    ctx.state.view.prefs = ctx.prefs;
    return ctx.state.view.render(ctx.cx, ctx.width);
  },
};

export default class Loader extends View {
  render() { return div(); } // the panel's loader window
}

// Run under `herdr-app check`.
export function check() {
  if (docPath("../b.md#x", "/r", "docs/n.md") !== "/r/b.md" || docPath("/t.md", "/r", "docs/n.md") !== "/r/t.md"
    || docPath("https://x.y", "/r", "a.md") !== null || docPath("#top", "/r", "a.md") !== null) throw new Error("docPath");
  const mr = mdRuns("- see **the [Doc](d.md)** and `x` [w](https://x)");
  if (mr.block !== "list" || mr.runs.map((r) => r.s).join("") !== "see the Doc and x w" || mr.runs.find((r) => r.href === "d.md")?.s !== "Doc")
    throw new Error(`mdRuns ${JSON.stringify(mr)}`);
  const lb = linkBoxes([{ s: "aa bb " }, { s: "cc", href: "h" }], 5, () => 1);
  if (JSON.stringify(lb) !== '[{"href":"h","line":1,"x0":0,"x1":2}]') throw new Error(`linkBoxes ${JSON.stringify(lb)}`);
  checkComments();
  const files = parseChanged("M\0a.js\0A\0dir/b c.txt\0D\0img.png\0", "3\t1\ta.js\x0010\t0\tdir/b c.txt\0-\t-\timg.png\0");
  const want = [{ path: "a.js", status: "M", add: 3, del: 1, binary: false }, { path: "dir/b c.txt", status: "A", add: 10, del: 0, binary: false },
    { path: "img.png", status: "D", add: 0, del: 0, binary: true }];
  if (JSON.stringify(files) !== JSON.stringify(want)) throw new Error(`parseChanged: ${JSON.stringify(files)}`);
  const rows = diffRows(["@@ -10,3 +10,4 @@ fn", " a", "-b", "+B", "+C", " d"]);
  if (rows[1].old !== 10 || rows[1].number !== 10 || rows[2].old !== 11 || rows[4].number !== 12 || rows[5].old !== 12 || rows[5].number !== 13)
    throw new Error(`diffRows: ${JSON.stringify(rows)}`);
  const js = langOf("a/b.ts");
  const tk = tokenize(`const x = foo("a // b", 42); // done`, js).tokens;
  const kinds = tk.filter(([, k]) => k).map(([s, k]) => `${k}:${s}`).join("|");
  if (kinds !== "keyword:const|function:foo|string:\"a // b\"|number:42|comment:// done") throw new Error(`tokenize: ${kinds}`);
  const blk = tokenize("a /* b", js);
  if (!blk.open || tokenize("c */ d", js, true).tokens[0][0] !== "c */") throw new Error("tokenize: block comments");
  if (langOf("README") !== null || !langOf("x/Component.tsx").tags) throw new Error("langOf");
  const pf = parsePatch("diff --git a/x.js b/x.js\nindex 1..2 100644\n--- a/x.js\n+++ b/x.js\n@@ -1 +1,2 @@\n-a\n+b\n+c\ndiff --git a/n.txt b/n.txt\nnew file mode 100644\n@@ -0,0 +1 @@\n+n\n");
  if (pf.length !== 2 || pf[0].add !== 2 || pf[0].del !== 1 || pf[0].lines[0] !== "@@ -1 +1,2 @@" || pf[1].status !== "A" || pf[1].lines.length !== 2)
    throw new Error(`parsePatch: ${JSON.stringify(pf)}`);
  const ti = threadItems(rows, [{ th: { id: "a", line: 12 }, pr: {} }, { th: { id: "b", side: "LEFT", line: 11 }, pr: {} }]);
  if (ti.map((x) => x.key).join() !== "r0,r1,r2,tb,r3,r4,ta,r5") throw new Error(`threadItems: ${ti.map((x) => x.key)}`);
  const tr = treeRows([{ path: "src/lib/a.js" }, { path: "src/lib/b.js" }, { path: "src/c.js" }, { path: "top.md" }, { path: "x/y/z.js" }], new Set(["x/y"]));
  const trs = tr.map((r) => `${r.depth}${r.dir ? r.name + "/" : r.file.path}`).join();
  if (trs !== "0src/,1lib/,2src/lib/a.js,2src/lib/b.js,1src/c.js,0x/y/,0top.md") throw new Error(`treeRows: ${trs}`);
  if (lineOf(rows[2], "old") !== 11 || lineOf(rows[2], "new") !== null || lineOf(rows[1], "new") !== 10 || lineOf(rows[0], "new") !== null)
    throw new Error("lineOf: unified");
  // A 3-line hunk at 10-13 of a 40-line file: hidden 1-9 (up only), then 14-40 (down only) after.
  const text = Array.from({ length: 40 }, (_, i) => `l${i + 1}`);
  const ex = expandRows(diffRows(["@@ -10,3 +10,4 @@ fn", " a", "-b", "+B", "+C", " d"]), text, []);
  const gaps = ex.filter((r) => r.gap).map((r) => `${r.gap.s}-${r.gap.e}${r.gap.down ? "d" : ""}${r.gap.up ? "u" : ""}${r.text ? "h" : ""}`).join();
  if (gaps !== "1-9uh,14-40d" || ex.length !== 7) throw new Error(`expandRows: ${gaps}`);
  const ex2 = expandRows(diffRows(["@@ -10,3 +10,4 @@ fn", " a", "-b", "+B", "+C", " d"]), text, [[1, 9], [14, 15]]);
  if (ex2[0].number !== 1 || ex2[0].old !== 1 || ex2[9].text !== "a" || ex2[14].old !== 13 || ex2[14].number !== 14 || ex2[16].gap?.s !== 16 || ex2.length !== 17)
    throw new Error(`expandRows: revealed ${JSON.stringify(ex2.map((r) => [r.kind, r.old, r.number]))}`);
  if (expandButtons({ s: 16, e: 40, down: true, up: false }).map((b) => b.slice(1).join("-")).join() !== "16-35") throw new Error("expandButtons");
  const pairs = splitRows(rows);
  if (pairs.length !== 5 || pairs[2].left?.text !== "b" || pairs[2].right?.text !== "B" || pairs[3].left || pairs[3].right?.text !== "C")
    throw new Error(`splitRows: ${JSON.stringify(pairs)}`);
  if (lineOf(pairs[2], "old", "split") !== 11 || lineOf(pairs[3], "old", "split") !== null || lineOf(pairs[3], "new", "split") !== 12)
    throw new Error("lineOf: split");
  // A fence opened on the new side only: the old side's next line isn't code; ~~~ doesn't close ```.
  const fr = markFences(diffRows(["@@ -1,4 +1,6 @@", " # T", "+```js", "+x", "-y", "+~~~", "+```", " z"]));
  if (fr.map((r) => r.fence ?? "-").join() !== "-,-,open,code,-,code,close,-" || fr[3].lang !== "js" || !isMarkdown("a/README.md") || isMarkdown("a.mdx"))
    throw new Error(`markFences: ${fr.map((r) => r.fence)}`);
  // Front matter from line 1 to its closing ---; a --- further down is a rule, not front matter.
  const mm = markMeta(diffRows(["@@ -1,4 +1,5 @@", " ---", "-title: Old", "+title: New one", "+  - nested", " ---", " text", "+---"]));
  if (mm.map((r) => r.meta ?? "-").join() !== "-,open,field,field,field,close,-,-" || mm[3].metaKey !== "title" || mm[3].metaValue !== "New one"
    || mm[4].metaKey !== null || mm[4].metaValue !== "  - nested" || mm[1].metaKeyChars !== 5) throw new Error(`markMeta: ${mm.map((r) => r.meta)}`);
  // A changed cell widens its column on every row, the removed one too; a separator keeps its colons.
  const tb = markTables(diffRows(["@@ -1,4 +1,4 @@", " | A | Bee |", " |:-|:-:|", "-| x | y |", "+| longer | y \\| z |", " text"]));
  const tbs = tb.map((r) => r.table ?? "-").join("\n");
  if (tbs !== "-\n| A      | Bee    |\n| :----- | :----: |\n| x      | y      |\n| longer | y \\| z |\n-") throw new Error(`markTables:\n${tbs}`);
  // rows: @@, a, b(-), B(+), C(+), d. From "a" col 0 back to "B" col 1 skips nothing; split's right side skips "b".
  const sel = (mode, side, a, b, rs) => Changes.prototype.selText.call({ mode, layout: { rows: rs }, tsel: { mode, side, a, b } });
  if (sel("unified", null, { i: 3, c: 1 }, { i: 0, c: 0 }, rows) !== "a\nb\nB") throw new Error("selText: unified");
  if (sel("split", "right", { i: 1, c: 0 }, { i: 3, c: 9 }, pairs) !== "a\nB\nC") throw new Error(`selText: split ${sel("split", "right", { i: 1, c: 0 }, { i: 3, c: 9 }, pairs)}`);
}
