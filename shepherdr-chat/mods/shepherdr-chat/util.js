// Small shared pieces: icons, colors, spans, text helpers.

import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, settings } from "herdr";

export const MOD = "shepherdr-chat"; // the folder: mods/shepherdr-chat (also the pane title)
export const icon = (name, size = 14) => svg(`mods/${MOD}/icons/${name}.svg`).size(size).flex_none();
// Herdr's own spinner (workspace-chrome/spinner.svg, spin(900)). On its own the
// native spin repaints at ~8 fps (a 50° jump every ~120 ms: the "laggy" look); a
// near-invisible native opacity loop on it (~30 fps) makes the window repaint
// often enough for ~25 fps (23° steps). Measured: ~2.5 % app CPU while one shows.
export const spinner = (size = 12, color) => {
  const s = svg(`mods/${MOD}/icons/spinner.svg`).size(size).flex_none().spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 });
  return color ? s.text_color(color) : s;
};
// An agent's mark: Herdr's program icons (copied into icons/providers/).
// Pi's is one color (tinted like text); the others keep their colors.
const FULL_COLOR = new Set(["claude", "codex"]);
// The agents a chat can run (host/providers/index.ts has the same ids): name and icon.
export const PROVIDER_NAMES = { pi: "Pi", claude: "Claude Code", codex: "Codex" }; // until the host says (state.providerName)
export const PROVIDERS = Object.keys(PROVIDER_NAMES);
// A chat opened with no agent named (a layout block `{mod: "shepherdr-chat"}`) and no registry entry.
export const DEFAULT_PROVIDER = "pi";
export function providerIcon(provider, size = 14) {
  if (!PROVIDERS.includes(provider)) return icon("terminal", size).flex_none();
  const path = `mods/${MOD}/icons/providers/${provider}.svg`;
  return (FULL_COLOR.has(provider) ? image(path) : svg(path)).size(size).flex_none();
}

// The app's UI zoom: window pt per layout px. Elements take layout px (w(), h(),
// top()…), but what the window reports back is in window pt: on_size_change
// sizes, and a pointer or wheel event's position, bounds and delta. Every such
// value that goes back into layout is divided by this where it's read (#28).
// settings().zoom is the zoom the app applies (an invalid value in
// settings.json reads 1, as the app falls back to), and it changes before the
// render that lays out at the new zoom, so a size reported later is always in
// the zoom read then. Measured against a 100 px probe at 0.9, 1.1, 1.2, 1.5 and
// on changes at runtime: equal every time.
export function uiScale() {
  const z = Number(settings()?.zoom);
  return z > 0 && Number.isFinite(z) ? z : 1;
}

export function monoFont() {
  const s = settings() ?? {};
  return s.font_family ?? s.font ?? "JetBrains Mono";
}

// "#rrggbb" + alpha (0..1) → "#rrggbbaa".
// A color that already has an alpha keeps it, scaled.
export function alpha(color, a) {
  if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}/.test(color)) return color;
  const base = color.length >= 9 ? parseInt(color.slice(7, 9), 16) / 255 : 1;
  return color.slice(0, 7) + Math.round(Math.max(0, Math.min(1, a * base)) * 255).toString(16).padStart(2, "0");
}

// "#rrggbb" darkened by `amount` (0..1); anything else as given. As github-pr's.
export function darken(color, amount) {
  const m = /^#([0-9a-f]{6})/i.exec(color ?? "");
  if (!m) return color;
  const n = parseInt(m[1], 16), f = (x) => Math.round(x * (1 - amount)).toString(16).padStart(2, "0");
  return `#${f(n >> 16)}${f((n >> 8) & 255)}${f(n & 255)}`;
}

// Syntax tokens (`syn:<token>` span colors from the host) → theme colors
// (visual-v2.md §3). Comments are also italic.
const SYN = {
  keyword: "ansi5", string: "ansi2", regexp: "ansi2", number: "ansi3", literal: "ansi3", symbol: "ansi3", bullet: "ansi3",
  function: "ansi4", title: "ansi4", section: "ansi4", link: "ansi4", type: "ansi6", class: "ansi6", built_in: "ansi6",
  comment: "dim", variable: "foreground", attr: "foreground", property: "foreground", params: "foreground",
  meta: "ansi1", tag: "ansi1", punctuation: "muted", operator: "muted", addition: "ansi2", deletion: "ansi1",
  emphasis: "foreground", strong: "foreground",
};

// A protocol color ("ansi0".."ansi15", "syn:<token>" or "#rrggbb") as a theme color.
export function spanColor(c, t) {
  if (!c) return null;
  if (/^ansi\d+$/.test(c)) return t[c] ?? null;
  if (c.startsWith("syn:")) return t[SYN[c.slice(4)] ?? "foreground"] ?? null;
  return c;
}

function span(s, t, base) {
  let el = div().flex_none().child(s.text ?? "");
  const fg = spanColor(s.fg, t);
  const bg = spanColor(s.bg, t);
  if (fg) el = el.text_color(fg);
  else if (base) el = el.text_color(base);
  if (bg) el = el.bg(bg);
  if (s.bold || s.fg === "syn:strong" || s.fg === "syn:section") el = el.font_semibold();
  if (s.dim) el = el.opacity(0.6);
  if (s.italic || s.fg === "syn:comment" || s.fg === "syn:emphasis") el = el.italic();
  if (s.underline || s.fg === "syn:link") el = el.text_decoration_1();
  return el;
}

// Span[] → one row of styled text (wraps between spans).
export function spans(list, t, base) {
  return h_flex().flex_wrap().min_w(0).children((list ?? []).map((s) => span(s, t, base)));
}

// Adjacent spans that draw the same (same color and style, or blank) as one
// text run: fewer elements to lay out every frame.
function look(s, t, base) {
  return `${spanColor(s.fg, t) ?? base}|${s.bg ?? ""}|${s.bold || s.fg === "syn:strong" || s.fg === "syn:section" ? 1 : 0}|${s.dim ? 1 : 0}|${s.italic || s.fg === "syn:comment" || s.fg === "syn:emphasis" ? 1 : 0}|${s.underline || s.fg === "syn:link" ? 1 : 0}`;
}

export function mergeSpans(list, t, base) {
  const out = [];
  let lastLook = null;
  for (const s of list) {
    const text = s.text ?? "";
    if (!text) continue;
    const blank = !s.bg && !s.underline && /^\s+$/.test(text);
    const l = blank ? lastLook : look(s, t, base);
    if (out.length && (blank || l === lastLook)) out[out.length - 1] = { ...out[out.length - 1], text: out[out.length - 1].text + text };
    else { out.push(blank ? { text } : s); lastLook = l; }
  }
  return out;
}

// Span[] → one line of code: no wrapping, whitespace kept, never empty.
export function codeLine(list, t, base) {
  const m = list?.length ? mergeSpans(list, t, base) : [];
  if (!m.length) return div().h_full().child(" ");
  if (m.length === 1 && !m[0].fg && !m[0].bg) return div().flex_none().whitespace_nowrap().text_color(base).child(m[0].text);
  return h_flex().flex_none().whitespace_nowrap().children(m.map((s) => span(s, t, base)));
}

export const spansText = (list) => (list ?? []).map((s) => s.text ?? "").join("");

export function duration(ms) {
  if (ms == null) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60000);
  return `${m}m${Math.round((ms % 60000) / 1000)}s`;
}

// 1234 → "1.2k", 1234567 → "1.2M".
export function count(n) {
  if (n == null) return "";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

export function money(c) {
  if (c == null) return "";
  return c < 0.995 ? `$${c.toFixed(2)}` : `$${c.toFixed(c < 100 ? 2 : 0)}`;
}

// "2m" under an hour, "14:32" today, else "3 Nov 14:32".
export function relTime(ts, now = Date.now()) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return hm;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hm}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function absTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

// A path under the app home, relative to it (what image() takes), else null.
export function homeRel(p, appHomeDir) {
  const home = appHomeDir.replace(/\/$/, "") + "/";
  return p?.startsWith(home) ? p.slice(home.length) : null;
}

// An image file as a w×h thumbnail that enlarges on click (`c`: the render context), or null when
// image() can't show it: it takes only app-home-relative paths. `size`: its pixel size from the
// host (protocol.md v3.7), for the viewer; null when unknown.
export function thumbnail(id, { path, size }, w, h, c) {
  const rel = homeRel(path, appHome());
  if (!rel) return null;
  c.traceThumb(path, w, h);
  return h_flex().id(id).flex_none().cursor_pointer().rounded(10).overflow_hidden().border_1().border_color(c.t.border)
    .on_click((_e, cx) => c.enlarge(path, size, cx))
    .child(image(rel).w(w).h(h));
}

// Attachments sent after a prompt (composer.js withComments): code comments { path, start, end, old, text } and fix
// requests { label, url, prompt } (github-pr's failing-check spanner); a comment with no `start` is on the whole file.
// A fix goes in a <fix-request> tag, so the chat history can show it as a chip again (splitAttachments).
export const commentWhere = (c) => c.start == null ? `${c.path} (whole file)`
  : `${c.path}:${c.start === c.end ? c.start : `${c.start}-${c.end}`}${c.old ? " (before the change)" : ""}`;
const attr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const unattr = (v) => v.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
// A PR comment (kind "pr-comment", github-pr's send-to-chat) goes in a <pr-comment> tag the same way: its prompt
// points at the comment on GitHub, not its text, so the agent fetches the latest version. A local comment on a
// task's line (kind "task-comment", project-board's Task page) goes in a <task-comment> tag, and one on a part of a
// build booklet (kind "booklet-comment", build-booklet) in a <booklet-comment> tag. Standing instructions sent with
// repairs (kind "instructions", github-pr's Auto fix) go in an <instructions> tag. A project board task (kind "task":
// the board's start button, or # in the composer) goes in a <task> tag, its label "<ID> <title>"; the feed shows it
// as a card (cards.js taskCard).
const LOCAL_KINDS = ["pr-comment", "task-comment", "booklet-comment", "instructions", "task"];
const KIND_LABEL = { "pr-comment": "PR comment", "task-comment": "Task comment", "booklet-comment": "Booklet comment", instructions: "Instructions", task: "Task" };

// A board task (project-board's { key, title, url }) as an attachment. Its prompt is the ID and title: the ID is
// what the implement-notion-task skill picks up.
export const taskAttachment = (task) => {
  const name = `${task.key} ${task.title ?? ""}`.trim();
  return { id: `task:${task.key}`, kind: "task", label: name, url: task.url || null, prompt: name };
};
export const fixBlock = (f) => LOCAL_KINDS.includes(f.kind)
  ? `<${f.kind} on="${attr(f.label)}"${f.url ? ` url="${attr(f.url)}"` : ""}>\n${f.prompt}\n</${f.kind}>`
  : `<fix-request check="${attr(f.label)}"${f.url ? ` url="${attr(f.url)}"` : ""}>\n${f.prompt}\n</fix-request>`;

// A code comment as the agent gets it: where, its id (for its reply), its text. A reply on a comment's thread
// (`replyTo`, changes-shepherdr's replyComment) carries the comment's id and "(reply)".
export const commentLine = (c) => {
  const id = c.replyTo ?? c.id;
  return `- ${commentWhere(c)}${id ? ` {#${id}}` : ""}${c.replyTo ? " (reply)" : ""}: ${c.text}`;
};
// Sent in the comments' header, so the agent answers each on the comment (Changes shows it as the comment's thread).
export const COMMENT_NOTE = 'answer each one on the comment itself: in your reply, <comment-reply id="…">what you did or your answer</comment-reply> per comment';

// An answer's text split around its <comment-reply id="…"> tags: [{ text } | { reply: { id, text } }]. An unclosed
// tag (still streaming) runs to the end. A closing tag with no opening (a reply the host split across blocks, at a
// code fence in it) is dropped.
export function splitReplies(text = "") {
  const out = [], re = /<comment-reply id="([\w-]+)">\n?([\s\S]*?)(?:\n?<\/comment-reply>|$)/g;
  const plain = (s) => out.push({ text: s.replace(/<\/comment-reply>/g, "") });
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > at) plain(text.slice(at, m.index));
    out.push({ reply: { id: m[1], text: m[2].trim() } });
    at = m.index + m[0].length;
  }
  if (at < text.length) plain(text.slice(at));
  return out.filter((p) => p.reply || p.text.trim());
}

// A sent message's own text, and the attachments withComments put after it.
export function splitAttachments(text = "") {
  const fixes = [], comments = [];
  let rest = text.replace(/\n*<(fix-request|pr-comment|task-comment|booklet-comment|instructions|task) (?:check|on)="([^"]*)"(?: url="([^"]*)")?>\n?([\s\S]*?)\n?<\/\1>/g, (_m, tag, label, url, prompt) => {
    fixes.push({ ...(tag !== "fix-request" && { kind: tag }), label: unattr(label), url: url ? unattr(url) : null, prompt });
    return "";
  });
  // The header may carry the reply instruction (COMMENT_NOTE) in brackets; each comment may carry its id ({#id}).
  const m = /(?:^|\n\n)Comments on the code(?: \([^\n]*\))?:\n(- [\s\S]*)$/.exec(rest);
  if (m) {
    rest = rest.slice(0, m.index);
    for (const line of m[1].split("\n")) {
      const c = /^- (.+?):(\d+)(?:-(\d+))?( \(before the change\))?(?: \{#([\w-]+)\})?( \(reply\))?: ([\s\S]*)$/.exec(line);
      const f = !c && /^- (.+?) \(whole file\)(?: \{#([\w-]+)\})?( \(reply\))?: ([\s\S]*)$/.exec(line);
      if (c) comments.push({ id: c[5] ?? null, reply: Boolean(c[6]), path: c[1], start: +c[2], end: +(c[3] ?? c[2]), old: Boolean(c[4]), text: c[7] });
      else if (f) comments.push({ id: f[2] ?? null, reply: Boolean(f[3]), path: f[1], start: null, end: null, old: false, text: f[4] });
      else if (comments.length) comments[comments.length - 1].text += `\n${line}`; // a comment's later lines
    }
  }
  return fixes.length || comments.length ? { text: rest.trim(), fixes, comments } : { text, fixes, comments };
}

// An attachment as a chip: a fix (wrench, "Fix", the check) or a comment (bubble, file:line, its text).
// onClick: opens it; onRemove: a ✕ (the composer's, before it's sent).
// While the chat scrolls, rows drop their hover styles (the content slides under the pointer and they'd flash).
// Set by the chat that's building (main.js hoverOff), per render: copies share this module.
export const scrollHover = { off: false, live: null, frozen: null };

// `style` as the element's hover style. Its hover is recorded (scrollHover.live: one pointer, so one for the
// app) without a render; while a scroll runs only the element hovered when it started (frozen) keeps the look.
export function hov(el, key, style) {
  el = el.on_hover((on) => { if (on) scrollHover.live = key; else if (scrollHover.live === key) scrollHover.live = null; });
  if (!scrollHover.off) return el.hover(style);
  if (key === scrollHover.frozen) style(el);
  return el;
}

// open: true/false shows a chevron (a sent message's chip opens in place); undefined: none.
// joined: a button sits against its right edge (cards.js revealButton): square corners there. The chip keeps the
// shared border, so its hover outline is whole; the button has no left border.
export function attachmentChip(id, t, a, { onClick, onRemove, open, joined } = {}) {
  const fix = Boolean(a.prompt), prc = LOCAL_KINDS.includes(a.kind);
  return h_flex().id(id).flex_none().max_w(320).h(26).pl(8).pr(onRemove ? 6 : 8).gap(6).items_center().border_1().border_color(t.border)
    .map((e) => (joined ? e.rounded_l(6) : e.rounded(6)))
    .bg(t.raised).text_size(11.5).text_color(t.muted).tooltip(fix ? a.prompt : `${commentWhere(a)}\n${a.text}`)
    .when(Boolean(onClick), (el) => el.cursor_pointer().map((h) => hov(h, id, (s) => s.border_color(t.accent))).on_click(onClick))
    // The square bubble: code comments' icon across the mods (Changes, Files, the PR tab).
    .child(icon(a.kind === "instructions" ? "info" : a.kind === "task" ? "list-checks" : fix && !prc ? "wrench" : "message-square", 12))
    .child(div().flex_none().text_color(t.accent).child(prc ? KIND_LABEL[a.kind] : fix ? "Fix" : `${a.reply || a.replyTo ? "Reply · " : ""}${commentWhere(a).split("/").pop()}`))
    .child(div().min_w(0).truncate().child(fix ? a.label : a.text.replace(/\s+/g, " ")))
    .when(open != null, (el) => el.child(icon(open ? "chevron-up" : "chevron-down", 10)))
    .when(Boolean(onRemove), (el) => el.child(div().id(`${id}-x`).flex_none().cursor_pointer().rounded(4).map((h) => hov(h, `${id}-x`, (s) => s.text_color(t.foreground).bg(t.hover)))
      .on_click((_e, cx) => { cx.stop_propagation(); onRemove(cx); }).child(icon("x", 11))));
}

// An image file image() can't show: its icon and name.
export function fileChip(id, label, t) {
  return h_flex().id(id).flex_none().h(26).px(8).gap(6).items_center().rounded(6).border_1().border_color(t.border)
    .text_size(11.5).text_color(t.muted).child(icon("image", 12)).child(div().max_w(220).truncate().child(label));
}

// A folder for a list row: under home as ~/…, a long one as …/its last two parts.
export function tildePath(p, homeDir) {
  const h = homeDir?.replace(/\/$/, "");
  const t = h && (p === h || p.startsWith(h + "/")) ? "~" + p.slice(h.length) : p;
  if (t.length <= 36) return t;
  return "…/" + t.split("/").filter(Boolean).slice(-2).join("/");
}

export function shortPath(p, cwd) {
  if (!p) return "";
  if (cwd && p.startsWith(cwd + "/")) return p.slice(cwd.length + 1);
  return p;
}

// `<hc from="t7 name">text</hc>` → {from, text} (hc send's envelope).
export function unwrapHc(text) {
  const m = /^\s*<(hc|agent-message) from="([^"]*)"[^>]*>([\s\S]*?)<\/\1>\s*$/.exec(text ?? "");
  if (!m) return { from: null, text: text ?? "" };
  // Local edit: Claude Code's hand-back from a background Agent call (from: its agent id): a frame line for the model,
  // then the report with every line indented two spaces.
  if (m[1] === "agent-message") return { from: m[2], text: m[3].replace(/^\s*\[Subagent hand-back\][^\n]*\n/, "").replace(/^ {2}/gm, "") };
  return { from: m[2], text: m[3] };
}

// Local edit: who sent a message another agent typed in ("t7" or "t7 name"), or null for the person's own. The host's
// `from`, or hc's envelope; else the header the host put on its text ("[Message from the agent that started you
// (t7)]", "[Message from t7 name, sent with hc send; …]", "[Report from …]"), all a session read back from its
// transcript keeps (its first message, a sub-agent's brief, would otherwise read as the person's).
export function senderOf(it) {
  const env = unwrapHc(it?.text);
  return it?.from ?? env.from ?? /^\[(?:Message from the agent that started you \(([^)]+)\)\]|Message from ([^,\]]+), sent with hc send|Report from ([^\]:]+))/
    .exec(env.text)?.slice(1).find(Boolean) ?? null;
}

// Local edit: Claude Code's note that a background task (a command, an agent, an MCP call) finished:
// `<task-notification>` with <status>, <summary> and sometimes <result> → {status, summary, result}, or null.
export function taskNote(text) {
  const m = /^\s*<task-notification>([\s\S]*)<\/task-notification>\s*$/.exec(text ?? "");
  if (!m) return null;
  const tag = (k) => new RegExp(`<${k}>([\\s\\S]*?)</${k}>`).exec(m[1])?.[1].trim() ?? "";
  return { status: tag("status"), summary: tag("summary"), result: tag("result") };
}

// A user message shown as a bubble (cards.js user): not an hc report card, an hc exit notice or a task note.
export function isBubble(it) {
  const env = unwrapHc(it?.text);
  if (senderOf(it) || taskNote(it?.text)) return false;
  return !(it?.source === "external" && /^(t\w+(?: \S+)?) exited \(exit (-?\d+|signal \w+)\)/.test(env.text));
}

// The skills a user message ran, in order (a host before v3.8 sends one, as `skill`).
export function skillsOf(it) {
  return it?.skills ?? (it?.skill ? [it.skill] : []);
}

// A user message as the person would type it again: its skills' `/command`s, then the text.
export function typedText(it, text = it?.text ?? "") {
  const lead = skillsOf(it).map((s) => `/${s.command}`).join(" ");
  return lead ? `${lead}${text ? ` ${text}` : ""}` : text;
}

export function message(e) {
  return String(e?.message ?? e ?? "error");
}

// A one-line label button.
export function pill(id, label, t, { onClick, active = false, title } = {}) {
  let el = h_flex().id(id).h(22).px(8).gap(5).items_center().rounded(6).text_size(12)
    .text_color(active ? t.foreground : t.muted).cursor_pointer()
    .hover((s) => s.bg(t.hover).text_color(t.foreground));
  if (active) el = el.bg(t.raised);
  if (onClick) el = el.on_click(onClick);
  if (title) el = el.tooltip(title);
  return el.child(label);
}
