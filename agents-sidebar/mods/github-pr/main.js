// github-pr: the agent's open pull request in the context panel (agents-sidebar-context-panel). Summary lines under
// a "Pull Request" header, and a PR tab with the same rows. Narrow, Summary rows open dropdowns and the tab's expand in
// place (Status still a dropdown); wide (ctx.split), both are a list beside the panel's detail column with the
// selected row's content. A thread or review opens in a popup from a dropdown, in place otherwise.
// Copies: a dropdown thread's or review's popup (props.variant "popup"), and the panel's 1px loader window
// (props["context-panel"] = "load"), which only needs this module to run and register.
import { View, div, svg, image, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Popover, Popup, Textarea, TextareaState, TextView } from "gpui-base";
import { agents, checking, closeOverlay, exec, focused, hc, notify, openOverlay, panes, props, settings, setShared, shared, spaces, terminals, theme } from "herdr";
import { METHOD_KEY, agentPrs, attachingFor, cachedPrs, closePr, editBody, forgetAgent, avatarPath, jobLog, limitNote, listRepos, load, repoFor, merge, mergeMethod, openPrs, repoOf, reply, setAutoMerge, setResolved, setLink, snippet, summarize, terminalPrs, threadsOn, viewer } from "./data.js";

const MOD = "github-pr";
const REOPEN = "agents-sidebar.github-pr-reopen"; // { agent, open, at }: a dropdown for the Summary to reopen
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const METHODS = { squash: "Squash and merge", merge: "Create a merge commit", rebase: "Rebase and merge" };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// A line span as editors take it after a path: ":12" or ":12-20", or "" with no line.
const lineRange = (s, e) => (s && e && s !== e ? `:${s}-${e}` : e || s ? `:${e ?? s}` : "");
const stop = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation());

// Colors: passed/approved, pending, failed/changes, not reporting; checks running in the sidebar's blue.
const C = (t) => ({ green: t.ansi2, gold: t.ansi3, blue: t.ansi4, red: t.ansi1, grey: t.dim });

const icon = (name, color, size = 14) => svg(I(name)).size(size).flex_none().text_color(color);
// A running check: the agents sidebar's blue spinner (its PR-checks-running mark), a little smaller than
// the other check icons as the sidebar draws it. spin() alone repaints at ~8 fps; the near-invisible opacity
// loop keeps the window repainting at ~30 fps, so the ring turns smoothly (as herdr-chat's spinner does).
const running = (t, size = 14) => div().size(size).flex_none().flex().items_center().justify_center()
  .child(svg("mods/workspace-chrome/spinner.svg").size(size - 2).text_color(C(t).blue).spin(900)
    .loop("opacity", { from: 0.97, to: 1, period: 1000 }));

// A person's picture (round), or a check's app logo (radius given); the first letter until it's downloaded.
function avatar(t, url, login, size = 18, radius = null) {
  const file = avatarPath(url);
  const round = (el) => (radius == null ? el.rounded_full() : el.rounded(radius));
  return file ? round(image(file).size(size).flex_none())
    : round(div().size(size).flex().flex_none().items_center().justify_center().bg(t.raised)
      .text_size(size * 0.55).text_color(t.muted).child((login ?? "?")[0].toUpperCase()));
}

// A ring split into arcs, one per [count, color], clockwise from the top; an empty one is a grey ring.
function ring(t, segs, size = 14) {
  const total = segs.reduce((n, [v]) => n + v, 0);
  const box = div().relative().size(size).flex_none();
  if (!total) return box.child(icon("ring", t.dim, size));
  // Lucide's radius (10 on a 24 grid), so it lines up with the circle icons in the other rows; a 2px stroke.
  const w = 2, r = size * 10 / 24, c = size / 2;
  const shown = segs.filter(([v]) => v);
  const gap = shown.length > 1 ? 0.3 : 0; // radians between arcs
  // Every arc gets at least `min` of visible ring, so 1 running check of 20 still shows; the rest is shared by count.
  const min = shown.length > 1 ? gap + 0.4 : 0, spare = 2 * Math.PI - min * shown.length;
  const at = (a, rr) => [c + rr * Math.sin(a), c - rr * Math.cos(a)];
  const ro = r + w / 2, ri = r - w / 2;
  // Points along an arc, every 0.05 rad or closer. Not arc_to: the renderer flattens a short arc to a near-straight
  // line at this size, and finds a long piece's centre from its ends, which drifts.
  const arc = (a, b, rr) => {
    const n = Math.max(2, Math.ceil(Math.abs(b - a) / 0.05));
    return Array.from({ length: n + 1 }, (_, i) => at(a + (b - a) * i / n, rr));
  };
  // The points only depend on size and counts, so they're worked out once: rebuilding them every render was
  // enough to push a busy PR tab past the host's render time limit ("interrupted").
  const key = `${size}|${shown.map(([v]) => v)}`;
  let polys = ringCache.get(key);
  if (!polys) {
    let a = 0;
    polys = shown.map(([v]) => {
      const span = min + (v / total) * spare, from = a + gap / 2, to = a + span - gap / 2;
      a += span;
      // A filled ring sector (outer arc, in along the radius, inner arc back), so each end points at the centre.
      return [...arc(from, to, ro), ...arc(to, from, ri)];
    });
    if (ringCache.size > 200) ringCache.clear();
    ringCache.set(key, polys);
  }
  return box.children(shown.map(([, color], i) =>
    div().absolute().inset_0().child(window.paint_path(PathBuilder.fill().add_polygon(polys[i], true).build(), color))));
}
const ringCache = new Map();

// The status row's indicator, first that applies: conflicts, changes requested, failing checks, ready.
function indicator(t, pr, s) {
  const c = C(t);
  if (!s.open) return pr.state === "MERGED" ? icon("git-merge", t.ansi5) : icon("circle-x", c.grey);
  if (s.conflicting) return ring(t, [[1, c.red]]);
  if (s.changesRequested) return ring(t, [[s.reviews.approved, c.green], [s.reviews.changes, c.red], [s.reviews.pending, c.grey]]);
  if (s.failing) return ring(t, [[s.checks.passed, c.green], [s.checks.running, c.blue], [s.checks.failed, c.red], [s.checks.missing, c.grey]]);
  if (s.ready) return icon("circle-check", c.green);
  if (s.checks.running || s.checks.missing) return ring(t, [[s.checks.passed, c.green], [s.checks.running, c.blue], [s.checks.missing, c.grey]]);
  return ring(t, [[s.reviews.approved, c.green], [s.reviews.pending, c.grey]]);
}

function checksIcon(t, pr, s) {
  const c = C(t);
  if (s.checks.failedRequired) return icon("hexagon-alert", c.red);
  if (s.checks.failed) return icon("triangle-alert", c.red);
  if (s.checks.running) return running(t);
  if (s.checks.missing) return icon("hexagon-alert", c.grey);
  return icon("circle-check", pr.checks.length ? c.green : t.dim);
}

// The Reviews row's icon, the worst outcome first: changes requested (red file +/-), review required (grey),
// approved (green), pending (gold); grey when there's nothing to say.
// CodeRabbit reviewing again: the blue running spinner (rabbitReviewing), ahead of the rest.
const reviewsIcon = (t, pr, s) => {
  const c = C(t);
  return rabbitReviewing(pr) ? running(t) : s.changesRequested ? icon("file-diff", c.red)
    : icon("badge-check", pr.decision === "REVIEW_REQUIRED" ? c.grey : s.reviews.approved ? c.green : s.reviews.pending ? c.gold : c.grey);
};

const reviewIcon = (t, state) => {
  const c = C(t);
  return state === "APPROVED" ? icon("check", c.green) : state === "CHANGES_REQUESTED" ? icon("file-diff", c.red)
    : state === "PENDING" ? icon("dot", c.gold) : state === "DISMISSED" ? icon("circle-x", c.grey) : icon("message", t.dim);
};
const checkIcon = (t, state) => {
  const c = C(t);
  return state === "passed" ? icon("circle-check", c.green) : state === "running" ? running(t)
    : state === "failed" ? icon("circle-x", c.red) : state === "skipped" ? icon("circle-slash", c.grey) : icon("hexagon-alert", c.grey);
};

// A GitHub button: opens url in the browser, without the click reaching the row under it. Given pr, right-click opens
// prMenu.
const ghButton = (t, id, url, pr) => stop(div().id(id).size(22).flex().flex_none().items_center().justify_center().rounded(5)
  .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open on GitHub")
  .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(url); })
  .when(Boolean(pr), (el) => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); prMenu(pr); }))
  .child(svg(I("github")).size(14)));

const prMenu = (pr) => openOverlay({ mod: MOD, kind: "popup", at: "pointer", width: 220, height: 104,
  props: { variant: "pr-menu", url: pr.url, label: `#${pr.number} ${pr.title}` } });
// Puts an HTML link on the clipboard beside its plain text, so Slack (and docs) paste it as a link named label.
// macOS only: osascript sets the pasteboard's HTML type, which write_to_clipboard can't.
const COPY_HTML = `ObjC.import('AppKit');
function run(argv) {
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  pb.setStringForType($(argv[0]), $.NSPasteboardTypeHTML);
  pb.setStringForType($(argv[1]), $.NSPasteboardTypeString);
}`;
const escHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
async function copyLink(label, url) {
  const r = await exec("osascript", ["-l", "JavaScript", "-e", COPY_HTML, `<a href="${escHtml(url)}">${escHtml(label)}</a>`, `${label} ${url}`])
    .catch((e) => ({ code: 1, stderr: String(e.message ?? e) }));
  if (r.code !== 0) notify({ title: "Couldn't copy the link", body: r.stderr.trim(), level: "error" });
}

// The chat's queue of things sent with the agent's next prompt (shepherdr-chat's composer.js COMMENTS): tab -> [item].
const COMMENTS = "chat.comments";
const fixId = (pr, ch) => `check:${pr.url}:${ch.key}`;
// Every repair is on an open PR, so the fix goes up to it (a hold item sent alongside, from Auto fix, delays this).
const pushLine = (pr) => `If you changed code, commit it and push to the PR's branch so PR ${pr.number ? `#${pr.number} ` : ""}(${pr.url}) picks it up, unless this prompt asks you to hold the push.`;
const fixPrompt = (pr, ch) => [
  `The "${ch.name}" check is failing on PR #${pr.number} (${pr.url})${ch.url ? `; its details: ${ch.url}` : ""}.`,
  "Research the failure before changing anything: read the check's output (gh pr checks, gh run view --log-failed) and work out exactly what fails and why.",
  "Understand how our work caused it. If it didn't (a flaky test, a broken base branch, an outage), say so with the evidence instead of changing code to hide it.",
  "Then fix the underlying cause in a way that keeps the system as a whole correct and resilient. The goal is not just a green check: don't skip, disable, loosen or special-case tests, lint rules or the check itself, and don't paper over flakiness with retries or longer timeouts. If the check really is wrong, explain why before changing it.",
  pushLine(pr),
  "Report what failed, the root cause, and what you changed.",
].join("\n");

// Whether the agent is a shepherdr-chat (its host terminal carries the chat's label), its chat (its tab), whether `id`
// is queued for it, and queueing an item: a chip in its composer. Only a chat's composer drains that queue, so an
// agent in a plain terminal has no chat: the chat buttons hide, and Repairs types into it (sendRepairs).
const hasChat = (terminal) => Boolean(terminals().find((x) => x.address === terminal)?.labels?.["herdr-chat.chat"]);
const chatTab = (agent) => (agent && hasChat(agent) ? panes().find((p) => p.terminal === agent)?.tab : null);
const isQueued = (tab, id) => (shared(COMMENTS)?.[tab] ?? []).some((c) => c.id === id);
function queue(tab, item) {
  const all = shared(COMMENTS) ?? {};
  setShared(COMMENTS, { ...all, [tab]: [...(all[tab] ?? []), item] });
}

// Local threads on PR comments: the person and the agent discuss a comment here, never on GitHub. PR_LOCAL: thread
// id -> { path, start, end, text (the root comment's snippet), replies: [{ id, key, text, at, mine }] }. A reply goes
// to the chat as a pr-comment item; the agent answers in <comment-reply id="pr-<thread id>">, which shepherdr-chat's
// syncReplies adds to `replies`.
const PR_LOCAL = "agents-sidebar.pr-local";
const localReplies = (th) => shared(PR_LOCAL)?.[th.id]?.replies ?? [];
const localPrompt = (pr, th, c, text) => [
  `A reply in our local thread on ${c.login}'s comment on PR ${pr.number ? `#${pr.number} ` : ""}(${pr.url})${th.path ? ` on ${where(th)}` : ""}: ${c.url}`,
  "This thread is only between us: don't post anything on GitHub. Fetch the comment if you need it.",
  `Answer in your reply as <comment-reply id="pr-${th.id}">your answer</comment-reply>. My reply:`,
  text,
].join("\n");
// False when the agent has no chat to queue it for.
function replyLocally(agent, pr, th, text) {
  const tab = chatTab(agent), c = threadRoot(th);
  if (!tab || !c) return false;
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, all = shared(PR_LOCAL) ?? {};
  setShared(PR_LOCAL, { ...all, [th.id]: { url: c.url, path: th.path, start: th.start ?? th.line, end: th.line, text: c.snippet,
    replies: [...localReplies(th), { id, key: id, text, at: Date.now(), mine: true }] } });
  queue(tab, { id: `local:${id}`, kind: "pr-comment", label: `Reply · ${c.login}${th.path ? ` on ${where(th)}` : ""}`,
    url: c.url, prompt: localPrompt(pr, th, c, text) });
  return true;
}
// A local reply in a thread, under the PR's comments: You or Agent, marked local.
const localRow = (t, r, key) => v_flex().gap(4)
  .child(h_flex().h(HEAD_H).gap(8).items_center()
    .child(div().size(18).flex_none().flex().items_center().justify_center().child(icon("message", t.accent, 12)))
    .child(div().min_w(0).truncate().font_semibold().child(r.mine ? "You" : "Agent"))
    .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`local${r.at ? ` · ${ago(new Date(r.at).toISOString())}` : ""}`)))
  .child(TextView.markdown(key, r.text || " ").text_size(12.5));

// A button that queues `item` for the agent's chat; accent once it's queued.
function queueButton(t, id, agent, item, name, tip, queuedTip) {
  const tab = chatTab(agent);
  if (!tab) return div();
  const queued = isQueued(tab, item.id);
  return stop(div().id(id).size(22).flex().flex_none().items_center().justify_center().rounded(5)
    .text_color(queued ? t.accent : t.muted).tooltip(queued ? queuedTip : tip)
    .when(!queued, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => {
      cx.stop_propagation();
      queue(tab, item);
      cx.notify();
    }))
    .child(svg(I(name)).size(14)));
}

// A spanner on a failing check: queues a request to fix it.
const fixButton = (t, id, v, pr, ch) => queueButton(t, id, v.agent, { id: fixId(pr, ch), label: ch.name, url: ch.url, prompt: fixPrompt(pr, ch) },
  "wrench", "Ask the agent to fix this check", "Fix queued for the agent's next prompt");

// A PR comment for the chat: only where it is, never its text, so the agent fetches the latest version (it may
// have been edited or replied to since). The API path is worked out from the comment's URL fragment.
function commentApi(url) {
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)#(discussion_r|issuecomment-|pullrequestreview-)(\d+)/.exec(url ?? "");
  if (!m) return null;
  const [, o, r, n, kind, id] = m;
  return kind === "discussion_r" ? `repos/${o}/${r}/pulls/comments/${id}`
    : kind === "issuecomment-" ? `repos/${o}/${r}/issues/comments/${id}` : `repos/${o}/${r}/pulls/${n}/reviews/${id}`;
}
// A thread goes by its first comment; the agent reads the rest.
const commentPrompt = (pr, th, c) => {
  const api = commentApi(c.url);
  return [
    `${c.login} left a comment on PR ${pr.number ? `#${pr.number} ` : ""}(${pr.url})${th.path ? ` on ${where(th)}` : ""}: ${c.url}`,
    `Fetch it before acting${api ? ` (gh api ${api})` : ""}, and read its whole thread with any replies, so you work from the latest version: it may have been edited or answered since.`,
    "Follow the prompt this came with: if it asks a question about the comment or to plan first, do that and don't change code yet.",
    "With no other ask, address it: make the change it asks for, or if you think it's wrong, say why with the evidence.",
    pushLine(pr),
    "Report what you did.",
  ].join("\n");
};
const threadRoot = (th) => th.comments.find((c) => c.url && !c.pending);
// submit: Fix, the chat sends it now (shepherdr-chat sends a prompt holding a `submit` item); else Send to chat.
const chatItem = (pr, th, submit, c = threadRoot(th)) =>
  ({ id: `comment:${c.url}`, kind: "pr-comment", label: `${c.login}${th.path ? ` on ${where(th)}` : ""}`, url: c.url, prompt: commentPrompt(pr, th, c),
    ...(submit ? { submit: true } : {}) });
// The thread's chat buttons' state for `agent`: null (no chat, or nothing sendable), "send" or "queued".
const chatState = (agent, pr, th) => {
  const tab = chatTab(agent), c = pr?.url && threadRoot(th);
  return tab && c ? (isQueued(tab, `comment:${c.url}`) ? "queued" : "send") : null;
};
const sendToChat = (agent, pr, th, cx, submit) => { queue(chatTab(agent), chatItem(pr, th, submit)); cx.notify(); };
// A thread's action (Reply, Resolve, Fix), outlined as the reply form's Cancel; `width` so a list row's click can be
// placed. iconColor: the icon's, when not muted. off: shown but not pressable (dimmed).
const act = (t, name, label, width = null, { iconColor = t.muted, off = false } = {}) => h_flex().when(width != null, (e) => e.w(width)).h(26).px(8).gap(6).flex_none()
  .items_center().justify_center().rounded(6).border_1().border_color(t.border).when(!off, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
  .child(icon(name, off ? t.dim : iconColor, 12)).child(div().text_size(12).text_color(off ? t.dim : t.foreground).child(label));
// The chat buttons, left to right, each [submit, label, icon]: Fix (attach and send) and Send to chat (attach only);
// once queued, one dimmed Queued.
const chatActs = (state) => (state === "queued" ? [[false, "Queued", "wrench"]] : [[true, "Fix", "wrench"], [false, "Send to chat", "message"]]);
const chatAct = (t, state, [, label, name], width = null) => act(t, name, label, width, { iconColor: t.foreground, off: state === "queued" });

// A menu/list row.
const entry = (t, id, onClick) => h_flex().id(id).min_h(28).px(6).gap(8).items_center().rounded(6)
  .when(Boolean(onClick), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick));
const note = (t, text) => div().px(6).py(4).text_size(12).text_color(t.dim).child(text);

// A thread or review is shown two ways. In the PR tab ("inline") it expands in place; in a dropdown ("menu") it
// opens in a popup (openPopup). v = { t, inline, state, agent?, cx } (cx: the render's, for fetches).
function expander(v, key, headFn, bodyFn) {
  const { t, state } = v;
  const open = Boolean(state.exp?.[key]);
  return v_flex()
    .child(headFn(entry(t, `exp-${key}`, (_e, cx) => { (state.exp ??= {})[key] = !open; cx.notify(); }))
      .child(icon(open ? "chevron-down" : "chevron-right", t.dim, 12)))
    // Its body lines up with the row's title and subtitle: past the row's avatar (18) and gap (8).
    .when(open, (el) => el.child(div().pl(26).child(bodyFn())));
}

// "just now", "5m ago", "3h ago", "2d ago", then a date. Worked out at render, which the panel's refresh keeps current.
function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!(s >= 60)) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`;
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() && { year: "numeric" }) });
}

// When a comment was made, opening it on GitHub.
const agoLink = (t, id, c) => stop(div().id(id).flex_none().text_size(11.5).text_color(t.dim).cursor_pointer()
  .hover((s) => s.text_color(t.foreground)).tooltip("Open on GitHub")
  .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(c.url); })
  .child(c.pending ? "Sending…" : c.at ? ago(c.at) : "on GitHub"));

const replies = (n) => `${n} ${n === 1 ? "reply" : "replies"}`;
const where = (th) => `${th.path}${lineRange(th.start, th.line)}`;

// A comment's markdown without the HTML that indents it: bots' icons (<picture>, <img>) leave a gap before the
// text, and <dl>/<dd>/<details> blocks are drawn indented. A <summary> becomes a plain line.
const mdBody = (body) => (body ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/(<picture>[\s\S]*?<\/picture>|<img[^>]*>)[ \t]*/g, "")
  .replace(/<\/?(details|dl|dd|dt)>/g, "").replace(/<summary>([\s\S]*?)<\/summary>/g, "$1\n").trim() || "_No text_";

// A comment's text, its task boxes ticked or cleared with a click and saved to GitHub. TextView's own boxes take no
// clicks, so each task line is drawn here, a checkbox and its text, between TextViews of the rest (a quoted box
// leaves its quote). Boxes are numbered in the raw body. A box in a code block is drawn as one too.
// `clicks` false: a virtual list's row, which can't register a handler (it throws, and the whole list goes blank):
// TextView draws it all, boxes that take no clicks, and links open as TextView opens them.
const TASK = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\]/gm; // also in quotes (> - [ ])
const TASK_LINE = /^((?:[ \t]*>)*)([ \t]*)(?:[-*+]|\d+[.)])[ \t]+\[([ xX])\][ \t]*(.*)$/gm;
// Ticks being saved or just saved, by comment id: { from, to, saving }. A comment shows `to` while GitHub's copy is
// still `from` (until the fetch after saving brings the new text, or someone else's), so a tick shows at once in every
// copy of the comment (some views draw a copy of a review).
const ticks = new Map();
function bodyOf(c) {
  const e = ticks.get(c.id);
  if (e && (c.body ?? "") !== e.from && !e.saving) ticks.delete(c.id);
  return ticks.get(c.id)?.to ?? c.body ?? "";
}
function toggleTask(c, k, cx) {
  if (!c.id || c.pending || ticks.get(c.id)?.saving) return;
  let i = 0;
  const from = c.body ?? "", to = bodyOf(c).replace(TASK, (m, pre, x) => (i++ === k ? `${pre}[${x === " " ? "x" : " "}]` : m));
  ticks.set(c.id, { from, to, saving: true });
  cx.notify();
  cx.spawn(async (cx) => {
    try { await editBody(c.id, to); ticks.get(c.id).saving = false; } catch { ticks.delete(c.id); }
    cx.notify();
  });
}
function commentMd(id, c, md = mdBody, clicks = true) {
  const body = bodyOf(c), text = (key, src) => TextView.markdown(key, src).text_size(12.5);
  if (!clicks || !body.match(TASK_LINE)) return text(id, md(body));
  const t = theme(), blue = C(t).blue, parts = [];
  let last = 0, n = 0;
  for (const m of body.matchAll(TASK_LINE)) {
    const chunk = body.slice(last, m.index), shown = md(chunk);
    if (chunk.trim() && shown !== "_No text_") parts.push(text(`${id}-p${parts.length}`, shown));
    const k = n++, on = m[3] !== " ";
    parts.push(h_flex().gap(8).items_start().ml(Math.floor(m[2].replace(/\t/g, "  ").length / 2) * 16)
      .child(div().id(`${id}-task-${k}`).flex_none().mt(2).size(15).rounded(4).border_1()
        .border_color(on ? blue : t.muted).when(on, (el) => el.bg(blue)).flex().items_center().justify_center()
        .when(!ticks.get(c.id)?.saving, (el) => el.cursor_pointer())
        .on_click((_e, cx) => { cx.stop_propagation(); toggleTask(c, k, cx); })
        .when(on, (el) => el.child(icon("check", t.background, 11))))
      .child(div().flex_1().min_w(0).child(text(`${id}-t${k}`, md(m[4]) === "_No text_" ? " " : md(m[4])))));
    last = m.index + m[0].length;
  }
  const rest = body.slice(last), shown = md(rest);
  if (rest.trim() && shown !== "_No text_") parts.push(text(`${id}-p${parts.length}`, shown));
  return v_flex().gap(6).children(parts);
}

// A review thread's state: Resolved or Unresolved, with its icon (a conversation comment has none).
const resolvedTag = (t, th) => th.threadId && h_flex().flex_none().gap(4).items_center().text_size(11.5).text_color(t.dim)
  .child(icon(th.resolved ? "circle-check" : "circle", th.resolved ? C(t).green : t.dim, 13))
  .child(th.resolved ? "Resolved" : "Unresolved");

// A thread's file and line (text), opening the Changes tab at its comment when there's an agent to show it for
// (close: a popup to shut first).
function whereLink(t, id, th, text, agent, pr, close = null) {
  const jump = th.path && agent && pr && globalThis.contextPanel?.["changes-shepherdr"]?.goto;
  return div().id(id).min_w(0).truncate().child(text)
    .when(Boolean(jump), (el) => stop(el.cursor_pointer().hover((s) => s.text_color(t.foreground)).tooltip("Show in Changes")
      .on_click((_e, cx) => { cx.stop_propagation(); close?.(); jump(agent, pr.url, th.path, th.line, th.side); })));
}

// A thread in full: its file and line, then each comment under its author. With reply ({ store, pr }), a Reply row
// under it that opens a text box in place. tag: its resolved state beside the file (not when its row shows it).
// The file and line, with link.agent (link: reply unless given), open the Changes tab there (link.close: the popup, first).
function threadBody(t, th, id, reply = null, tag = true, link = reply) {
  return v_flex().gap(10).p(6)
    .when(Boolean(th.path), (el) => el.child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
      .child(icon("file", t.dim, 12))
      .child(whereLink(t, `where-${id}`, th, where(th), link?.agent, link?.pr, link?.close))
      .child(div().flex_1())
      .when(tag, (el) => el.child(resolvedTag(t, th) || div()))))
    .children(th.comments.map((c, i) => v_flex().gap(4)
      .child(h_flex().gap(8).items_center()
        .child(avatar(t, c.avatar, c.login)).child(div().min_w(0).truncate().font_semibold().child(c.login))
        .child(agoLink(t, `at-${id}-${i}`, c)))
      .child(div().child(commentMd(`md-${id}-${i}`, c)))))
    .children(localReplies(th).map((r) => localRow(t, r, `local-${id}-${r.key}`)))
    .when(Boolean(reply), (el) => el.child(replyArea(t, reply.store, reply.pr, th, id, reply.reveal, reply.agent)))
    // No reply row (no store to reply from): Fix on its own.
    .when(!reply && Boolean(chatState(link?.agent, link?.pr, th)), (el) => el.child(h_flex().pt(6)
      .children(chatButtons(t, `chat-${id}`, link.agent, link.pr, th))));
}

// A PR's id and address, as a popup needs them to reply.
const prRef = (pr) => ({ id: pr.id, url: pr.url, number: pr.number });

// Replies being written, per thread id: { draft, sending, error }, in a store the caller keeps (the panel's state,
// a popup, another mod's view). The text box is made on the Reply click: a render can't make one.
// local: the agent's terminal, for Reply locally (the local thread, through its chat); null: Reply on PR.
export function startReply(store, pr, th, cx, local = null) {
  viewer(); // fetched now, so a reply sent soon shows under the person's name
  if (!store[th.id]) {
    const draft = TextareaState.new({ placeholder: "Reply…", rows: 2 });
    draft.set_auto_grow(2, 8);
    draft.on("submit", (_e, cx) => sendReply(store, pr, th, cx));
    draft.on("change", (_e, cx) => cx.notify()); // a list row holding it sizes to its text (replyHeight)
    store[th.id] = { draft };
  }
  store[th.id].local = local;
  store[th.id].draft.focus();
  cx.notify();
}
export function cancelReply(store, th, cx) {
  store[th.id]?.draft.release();
  delete store[th.id];
  cx.notify();
}
// Posts it, optimistically: the reply shows in its thread at once (marked sending) and the form closes. GitHub's copy
// then takes its place (and every panel fetches again); a refusal takes it out and reopens the form with its text
// and the error.
export function sendReply(store, pr, th, cx) {
  const r = store[th.id], body = r?.draft.value().trim();
  if (!body) return;
  if (r.local) {
    if (!replyLocally(r.local, pr, th, body)) { r.error = "The agent has no chat to send it to"; cx.notify(); return; }
    r.draft.release();
    delete store[th.id];
    cx.notify();
    return;
  }
  const me = viewer();
  const pending = { id: `pending-${Date.now()}`, body, snippet: snippet(body), at: new Date().toISOString(),
    login: me?.login ?? "You", avatar: me?.avatar ?? null, pending: true };
  th.comments = [...th.comments, pending];
  r.draft.release();
  delete store[th.id];
  cx.spawn(async (cx) => {
    try {
      const c = await reply(pr.id, th, body);
      th.comments = th.comments.map((x) => (x === pending ? c : x));
    } catch (e) {
      th.comments = th.comments.filter((x) => x !== pending);
      startReply(store, pr, th, cx);
      store[th.id].draft.set_value(body);
      store[th.id].error = String(e?.message ?? e);
    }
    cx.notify();
  });
  cx.notify();
}

const replyField = (t, r) => Textarea.new(r.draft).w_full().px(8).py(6).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12.5);
const replyHint = (t, r, th, extra = "") => div().flex_1().min_w(0).text_size(11.5).text_color(r.error ? t.blocked : t.dim)
  .child(r.error ?? (r.local ? `Just you and the agent, not on GitHub · goes with your next message · ⌘↩${extra}`
    : `${th.path ? "Replies in this review thread" : "Comments on the pull request"} · ⌘↩ to send${extra}`));
const button = (t, id, label, primary, onClick) => div().id(id).h(26).px(12).flex().flex_none().items_center().rounded(6).text_size(12.5)
  .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground)).when(!primary, (el) => el.border_1().border_color(t.border))
  .when(Boolean(onClick), (el) => hoverable(t, el, primary).on_click(onClick))
  .when(!onClick, (el) => el.opacity(0.6)).child(label);
// A button's hover: a lighter fill for the primary, the hover background for an outlined one. Also for buttons in
// another mod's list rows, whose click is the list's (onClick null there, so no handler).
const hoverable = (t, el, primary) => el.cursor_pointer().hover((s) => (primary ? s.opacity(0.85) : s.bg(t.hover)));

// Resolving or reopening a review thread on GitHub, shown at once and put back if GitHub refuses: the thread ids
// in flight (a click then waits), and the last failure per thread.
const resolving = new Set(), resolveErrors = new Map();
const resolveLabel = (th) => (th.resolved ? "Unresolve" : "Resolve");
function toggleResolved(th, cx) {
  if (!th.threadId || resolving.has(th.id)) return;
  const was = th.resolved;
  th.resolved = !was;
  resolving.add(th.id);
  resolveErrors.delete(th.id);
  cx.spawn(async (cx) => {
    try { await setResolved(th, !was); } catch (e) { th.resolved = was; resolveErrors.set(th.id, String(e?.message ?? e)); }
    resolving.delete(th.id);
    cx.notify();
  });
  cx.notify();
}

// Reply (and, on a review thread, Resolve or Unresolve), or the open reply: its text box, then Cancel and Reply.
// reveal (the context panel's ctx.reveal): Reply scrolls the form into view from where the Reply row was pressed.
const FORM_H = 100; // the open form, about: its text box at 2 lines, its buttons, the thread's bottom padding
let pressedAt = null; // the window y of the last Reply row pressed
// Fix and Send to chat (outlined): queue the thread for the agent's chat, when it has one.
const chatButtons = (t, id, agent, pr, th) => {
  const state = chatState(agent, pr, th);
  return state ? chatActs(state).map((b, i) => stop(chatAct(t, state, b).id(`${id}-${i}`)
    .when(state === "send", (el) => el.on_click((_e, cx) => { cx.stop_propagation(); sendToChat(agent, pr, th, cx, b[0]); })))) : [];
};
function replyArea(t, store, pr, th, id, reveal, agent = null) {
  const r = store[th.id];
  const err = resolveErrors.get(th.id);
  const replyBtn = (name, label, key, local) => act(t, name, label).id(`${key}-${id}`)
    .on_mouse_down("left", (e) => { pressedAt = e.bounds?.y ?? null; })
    .on_click((_e, cx) => { cx.stop_propagation(); if (reveal && pressedAt != null) reveal(pressedAt, FORM_H); startReply(store, pr, th, cx, local); });
  if (!r) return v_flex().pt(6).gap(4)
    .child(h_flex().gap(6).items_center().flex_wrap()
      .child(replyBtn("github", "Reply on PR", "reply", null))
      .when(Boolean(chatState(agent, pr, th)), (el) => el.child(replyBtn("message", "Reply locally", "reply-local", agent)))
      .when(Boolean(th.threadId), (el) => el.child(act(t, "check", resolveLabel(th)).id(`resolve-${id}`)
        .on_click((_e, cx) => { cx.stop_propagation(); toggleResolved(th, cx); })))
      .children(chatButtons(t, `chat-${id}`, agent, pr, th)))
    .when(Boolean(err), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(err)));
  return stop(v_flex().id(`reply-box-${id}`).pt(6).gap(6)
    .child(replyField(t, r))
    .child(h_flex().gap(6).items_center().child(replyHint(t, r, th))
      .child(button(t, `reply-cancel-${id}`, "Cancel", false, r.sending ? null : (_e, cx) => cancelReply(store, th, cx)))
      .child(button(t, `reply-send-${id}`, sendLabel(r), true, r.sending ? null : (_e, cx) => sendReply(store, pr, th, cx)))));
}

// A thread in another mod's measured list (a diff, a file), whose rows can't have handlers: items { key, el(t),
// click?(cx, x) } for the list to draw and to call from its on_item_click, x being where the press was from the
// list's left. They draw one card, as the PR tab's thread: its comments, then Reply and Resolve at its bottom left;
// replying, the text box and Cancel / Reply at the right. w: the card's row width on screen; ml: its offset, to stay
// on screen in a list scrolled sideways.
// An action button's width in a list row, where a click is placed by x: its padding, icon and gap, and its label at
// about 6.4px a letter and 3px a space (12px Geist, as changes-shepherdr's btnW). Elsewhere buttons hug their label.
const actW = (label) => Math.ceil(16 + 2 + 12 + 6 + label.replace(/ /g, "").length * 6.4 + (label.split(" ").length - 1) * 3);
const CARD_PAD = 10, CARD_INNER = 12;
// The reply form's buttons, as wide as their labels (12px text, 8px a side), like changes-shepherdr's comment form; the
// same widths place their clicks.
const btnW = (label) => Math.ceil(label.length * 6.4) + 18;
const sendLabel = (r) => (r.sending ? "Sending…" : r.local ? "Reply locally" : "Reply on PR");
// The reply box's height in a list row, from its text at the card's width (2 to 8 lines, as its auto-grow): a list
// needs a row's height before drawing it, so the row says it (item.h) and the box takes exactly that.
const REPLY_LINE = 22;
const REPLY_GAP = 8; // under a thread's comments: above its Reply / Resolve buttons, or above the reply box in their place
function replyHeight(r, w) {
  const room = Math.max(80, w - 2 * (CARD_PAD + CARD_INNER) - 16);
  const lines = (r.draft.value() || "").split("\n").reduce((n, l) => n + Math.max(1, Math.ceil((l.length * 6.8) / room)), 0);
  return Math.min(8, Math.max(2, lines)) * REPLY_LINE + 12 + 2; // its py(6) and border
}
// agent: the agent's terminal, for Fix. onHead: called on a click on the first comment's header, off its time (an
// open resolved thread collapses).
export function threadListItems(store, pr, th, { w = 640, ml = 0, agent = null, onHead = null } = {}) {
  const r = store[th.id], ui = settings().ui_font ?? "Geist";
  // One slice of the card: top (rounded, open below), middle, or bottom (rounded, open above).
  const slice = (t, part, inner) => div().w_full().child(div().ml(ml).w(w).px(CARD_PAD).font_family(ui).text_size(12.5)
    .when(part === "top", (e) => e.pt(4)).when(part === "bottom", (e) => e.pb(6))
    .child(v_flex().w_full().px(CARD_INNER).bg(t.chrome).border_color(t.border).border_l_1().border_r_1()
      .when(part === "top", (e) => e.pt(10).rounded_t(8).border_t_1()).when(part === "bottom", (e) => e.pb(10).rounded_b(8).border_b_1())
      .child(inner)));
  const left = CARD_PAD + CARD_INNER;
  // One row per comment (the first opens the card): a click on its time opens it on GitHub (agoAt places it).
  const items = th.comments.map((c, i) => ({ key: `t${th.id}-${c.id}`,
    // `at`: where the pointer is in this row ({ x, y }), when the list says (rows can't hover by themselves).
    el: (t, at) => slice(t, i ? "mid" : "top", div().when(i > 0, (e) => e.pt(10)).child(commentRow(t, c, Boolean(at && agoAt(c, at.x, at.y, i ? 10 : 15))))),
    click: (cx, x, y) => {
      if (agoAt(c, x, y, i ? 10 : 15)) cx.open_url(c.url);
      else if (!i && onHead && y != null && y >= 13 && y <= 15 + HEAD_H + 2) onHead(cx);
    } }));
  // The local thread's replies, after GitHub's comments (drawn only: list rows take no handlers).
  for (const lr of localReplies(th)) items.push({ key: `l${th.id}-${lr.key}`, el: (t) => slice(t, "mid", div().pt(10).child(localRow(t, lr, `card-local-${lr.key}`))) });
  // The buttons, left to right, each [icon, label, onClick (null: dimmed), chat-styled].
  const state = chatState(agent, pr, th);
  const acts = [["github", "Reply on PR", (cx) => startReply(store, pr, th, cx)],
    ...(state ? [["message", "Reply locally", (cx) => startReply(store, pr, th, cx, agent)]] : []),
    ...(th.threadId ? [["check", resolveLabel(th), (cx) => toggleResolved(th, cx)]] : []),
    ...(state ? chatActs(state).map(([submit, label, name]) => [name, label, state === "send" ? (cx) => sendToChat(agent, pr, th, cx, submit) : null, true]) : [])];
  if (!r) items.push({ key: `a${th.id}`,
    el: (t) => slice(t, "bottom", v_flex().pt(REPLY_GAP).gap(4)
      .child(h_flex().gap(6).items_center().children(acts.map(([name, label, go, chat]) =>
        act(t, name, label, actW(label), chat ? { iconColor: t.foreground, off: !go } : {}))))
      .when(resolveErrors.has(th.id), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(resolveErrors.get(th.id))))),
    click: (cx, x) => {
      let x0 = left;
      for (const [, label, go] of acts) {
        if (x >= x0 && x <= x0 + actW(label)) { go?.(cx); break; }
        x0 += actW(label) + 6;
      }
    } });
  else items.push({ key: `w${th.id}`, h: REPLY_GAP + replyHeight(r, w), el: (t) => slice(t, "mid", div().pt(REPLY_GAP).child(replyField(t, r).h(replyHeight(r, w)))) },
    { key: `s${th.id}`,
      el: (t) => slice(t, "bottom", h_flex().pt(8).gap(6).items_center().child(replyHint(t, r, th))
        .child(hoverable(t, button(t, `c${th.id}`, "Cancel", false, null).w(btnW("Cancel")).px(0).text_size(12).justify_center().opacity(1), false))
        .child(button(t, `s${th.id}`, sendLabel(r), true, null).w(btnW(sendLabel(r))).px(0).text_size(12).justify_center()
          .when(!r.sending, (el) => hoverable(t, el.opacity(1), true)))),
      click: (cx, x) => {
        const right = w - left; // the buttons end CARD_PAD + CARD_INNER in from the row's right
        const sw = btnW(sendLabel(r)), cw = btnW("Cancel");
        if (x >= right - sw && x <= right) sendReply(store, pr, th, cx);
        else if (x >= right - sw - 6 - cw && x < right - sw - 6) cancelReply(store, th, cx);
      } });
  return items;
}

// A thread's comments, each under its author (the PR tab's threadBody, without its file line or reply row).
// A comment in a thread card: its author, when (grey, as agoLink; agoAt finds it for a click), and its text.
const HEAD_H = 20;
function commentRow(t, c, hot = false) {
  return v_flex().gap(4)
    .child(h_flex().h(HEAD_H).gap(8).items_center()
      .child(avatar(t, c.avatar, c.login)).child(div().min_w(0).truncate().font_semibold().child(c.login))
      .child(div().flex_none().text_size(11.5).text_color(hot ? t.foreground : t.dim).when(Boolean(c.url && !c.pending), (e) => e.cursor_pointer())
        .child(c.pending ? "Sending…" : c.at ? ago(c.at) : "")))
    .child(commentMd(`card-md-${c.id}`, c, mdBody, false)); // a list's row (threadListItems)
}

// Whether a press at x, y (from its row's left and top) is on a comment row's time: after the card's padding, the
// avatar and the name (its width estimated from its length). `top`: where the row's header starts. A list that can't
// say where in a row the press was passes no y: no link there.
function agoAt(c, x, y, top) {
  if (!c.url || c.pending || !c.at || y == null) return false;
  const start = CARD_PAD + CARD_INNER + 18 + 8 + c.login.length * 7.3 + 8, end = start + ago(c.at).length * 6.3;
  return y >= top - 2 && y <= top + HEAD_H + 2 && x >= start - 4 && x <= end + 4;
}

// In a dropdown, a thread or review opens in a popup: a dropdown can't scroll a long one (in a Popover, a scroll
// area never learns its content's height). The dropdown draws above overlays, so it closes; the popup's back row
// reopens it through REOPEN (see summary). `what` is { kind: "thread" | "review", items, index }: the whole list,
// so the popup can step through it. `lines` guesses the popup's height.
function openPopup(v, what, title, lines, cx) {
  const back = { agent: v.agent, open: v.state.open, title };
  v.state.open = null;
  openOverlay({ mod: MOD, kind: "popup", at: "pointer", width: 380, height: Math.min(520, 40 + lines * 20 + (what.pr ? 30 : 0)),
    props: { variant: "popup", ...what, back } });
  cx.notify();
}
const textLines = (body) => 2 + Math.ceil(body.length / 48);
const threadLines = (th) => th.comments.reduce((n, c) => n + textLines(c.body), th.path ? 1 : 0);

// Comment threads, open ones first: who started each, what they said, where, and how many replies.
function commentList(v, threads, scope, back = "Comments", pr = null) {
  const { t } = v;
  if (!threads.length) return note(t, "No comments");
  const seen = (v.state.seenResolved ??= {});
  return v_flex().gap(2).children(threads.flatMap((th, i) => {
    const id = `${scope}-${th.id}`;
    // A thread that's just been resolved (here or on GitHub) collapses; opening it again afterwards sticks.
    if (th.resolved && seen[id] === false && v.state.exp) delete v.state.exp[id];
    seen[id] = Boolean(th.resolved);
    const [first, ...rest] = th.comments;
    const file = th.path && `${th.path.split("/").pop()}${lineRange(th.start, th.line)}`;
    const head = (el) => el.py(4).items_start()
      .child(div().mt(1).flex_none().child(avatar(t, first.avatar, first.login)))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12.5).text_color(th.resolved ? t.dim : t.foreground).child(first.snippet))
        .child(h_flex().gap(8).items_center()
          .when(Boolean(th.threadId), (el) => el.child(resolvedTag(t, th)))
          .child(h_flex().flex_1().min_w(0).gap(4).text_size(11).text_color(t.dim)
            .child(div().flex_none().child(first.login))
            .when(Boolean(file), (el) => el.child("·").child(whereLink(t, `cw-${id}`, th, file, v.agent, pr)))
            .when(rest.length > 0, (el) => el.child("·").child(div().flex_none().child(replies(rest.length)))))));
    const row = v.inline ? expander(v, id, head, () => threadBody(t, th, id, pr && { store: (v.state.replies ??= {}), pr, agent: v.agent, reveal: v.reveal }, false))
      : head(entry(t, `c-${id}`, (_e, cx) => openPopup(v, { kind: "thread", items: threads, index: i, pr: pr && prRef(pr) }, back, threadLines(th), cx))).child(icon("chevron-right", t.dim, 12));
    return [v.inline ? measured(v.state, `t${id}`, row) : row];
  }));
}

// The rows, each { key, icon, label, right, chevron, body?(v), click? }.
function items(t, pr, s, ctx) {
  const c = C(t);
  const num = (n, color) => div().text_color(color).child(String(n));
  const counted = (name, color, n) => n ? [h_flex().gap(3).items_center().child(icon(name, color, 13)).when(n > 1, (el) => el.child(num(n, t.muted)))] : [];
  const p = `pr${pr.number}`;
  return [
    { key: "title", icon: div().flex_none().text_color(t.dim).child(`#${pr.number}`), label: pr.title,
      right: [ghButton(t, `${p}-gh`, pr.url, pr)],
      click: (_e, cx) => { ctx.show(MOD); cx.notify(); },
      body: () => v_flex().gap(6).p(6)
        .child(div().font_semibold().child(pr.title))
        .child(h_flex().gap(6).text_size(12).text_color(t.dim).child(`${pr.head} → ${pr.base}`).when(pr.draft, (el) => el.child(div().text_color(c.gold).child("Draft")))) },
    // Its repo, only when some PR shown isn't from the space's repo (then for every PR: see showRepo).
    ctx.showRepo && { key: "repo", icon: icon("book-marked", t.muted), label: `${pr.owner}/${pr.repo}`,
      right: [ghButton(t, `${p}-repo-gh`, `https://github.com/${pr.owner}/${pr.repo}`)],
      click: (_e, cx) => cx.open_url(`https://github.com/${pr.owner}/${pr.repo}`) },
    { key: "status", icon: indicator(t, pr, s), label: s.text, right: [], chevron: true,
      body: (v) => statusMenu(v, pr, s) },
    // Opens the Changes tab on this PR's files.
    { key: "changes", icon: icon("file-diff", t.muted), label: "Changes",
      click: ctx.agent?.terminal && globalThis.contextPanel?.["changes-shepherdr"]?.goto
        ? (_e, cx) => { cx.stop_propagation(); globalThis.contextPanel["changes-shepherdr"].goto(ctx.agent.terminal, pr.url, null, null); } : null,
      right: [h_flex().gap(3).items_center().child(icon("file", t.dim, 13)).child(num(pr.files, t.muted)),
        num(`+${pr.additions}`, pr.additions ? c.green : c.grey), num(`-${pr.deletions}`, pr.deletions ? c.red : c.grey)] },
    { key: "reviews", icon: reviewsIcon(t, pr, s), label: "Reviews", chevron: true,
      right: [...counted("file-diff", c.red, s.reviews.changes), ...counted("check", c.green, s.reviews.approved), ...counted("dot", c.gold, s.reviews.pending)],
      body: (v) => reviewsMenu(v, pr) },
    { key: "comments", icon: icon("message", t.muted), label: "Comments", chevron: true,
      right: [num(pr.threads.filter((th) => !th.resolved).length, t.muted), ...counted("check", t.dim, pr.threads.filter((th) => th.resolved).length)],
      body: (v) => commentList(v, pr.threads, `${p}-all`, "Comments", pr) },
    { key: "checks", icon: checksIcon(t, pr, s), label: "Checks", chevron: true,
      right: [[s.checks.passed, c.green], [s.checks.running, c.blue], [s.checks.failed, c.red], [s.checks.missing, c.grey]]
        .filter(([n]) => n).map(([n, color]) => num(n, color)),
      body: (v) => checksMenu(v, pr) },
    // "?" until the files are worked out locally. With none, a plain "No Conflicts" row (the Summary leaves it out).
    s.conflicting
      ? { key: "conflicts", icon: icon("git-conflict", c.red), label: "Conflicts", chevron: true,
          right: [num(pr.conflicts?.length ?? "?", c.red)], body: (v) => conflictsMenu(v, pr) }
      : { key: "conflicts", icon: icon("git-merge", t.muted), label: "No Conflicts" },
  ].filter(Boolean);
}

// Why GitHub won't merge it yet, each [icon, text], in the order they'd need fixing.
function blockers(t, pr, s) {
  const c = C(t);
  const n = (f) => pr.checks.filter((ch) => ch.required && f(ch)).length;
  const failed = n((ch) => ch.state === "failed"), pending = n((ch) => ch.state === "running"), missing = n((ch) => ch.state === "missing");
  const out = [];
  if (pr.draft) out.push([icon("file", t.dim, 12), "This pull request is still a draft"]);
  if (s.conflicting) out.push([icon("git-conflict", c.red, 12), `Conflicts with ${pr.base} must be resolved`]);
  if (s.changesRequested) out.push([icon("file-diff", c.red, 12), s.reviews.changes > 1 ? `${s.reviews.changes} reviewers requested changes` : "Changes were requested"]);
  else if (pr.decision === "REVIEW_REQUIRED") out.push([icon("badge-check", c.grey, 12), "An approving review is required"]);
  if (failed) out.push([icon("hexagon-alert", c.red, 12), `${plural(failed, "required check")} failing`]);
  if (pending) out.push([running(t, 12), `${plural(pending, "required check")} still running`]);
  if (missing) out.push([icon("hexagon-alert", c.grey, 12), `${plural(missing, "required check")} not reported`]);
  if (pr.mergeState === "BEHIND") out.push([icon("git-merge", c.gold, 12), `The branch is out of date with ${pr.base}`]);
  if (pr.mergeState === "UNKNOWN") out.push([icon("dot", c.grey, 12), "GitHub is still checking whether it can merge"]);
  if (!out.length) out.push([icon("hexagon-alert", c.grey, 12), `Blocked by ${pr.base}'s branch rules`]);
  return out;
}

// Modelled on GitHub's merge box: a haloed state icon, a heading and what it means, then a split merge button
// (the caret picks the method) and auto-merge.
// A hex color mixed toward black (amount 0..1); other colors as they are.
const darken = (color, amount) => {
  const m = /^#([0-9a-f]{6})/i.exec(color ?? "");
  if (!m) return color;
  const n = parseInt(m[1], 16), f = (x) => Math.round(x * (1 - amount)).toString(16).padStart(2, "0");
  return `#${f(n >> 16)}${f((n >> 8) & 255)}${f(n & 255)}`;
};

// The status content, modelled on GitHub's merge box: a badge (a pale ring round a solid circle with a white
// icon), the state and why, then the button GitHub would offer: Merge, Enable auto-merge, or Disable auto-merge.
// The arrow on Merge and Enable auto-merge opens a menu of merge methods over the content.
function statusMenu(v, pr, s) {
  const { t, state } = v;
  const c = C(t);
  const badge = (color, name) => div().relative().size(32).flex_none()
    .child(div().absolute().inset_0().rounded_full().bg(color).opacity(0.25))
    .child(div().absolute().inset(4).rounded_full().bg(darken(color, 0.45)).flex().items_center().justify_center()
      .child(icon(name, "#ffffff", 14)));
  const header = (mark, title, sub) => h_flex().gap(10).items_start().p(6)
    .child(mark)
    .child(v_flex().flex_1().min_w(0).gap(2)
      .child(div().h(32).flex().items_center().text_size(15).font_semibold().child(title)) // as tall as the badge: centred on it
      .child(sub));
  const line = (text) => div().text_size(12).text_color(t.muted).child(text);
  if (!s.open) return pr.state === "MERGED"
    ? header(badge(t.ansi5, "git-merge"), "Merged", line("This pull request was merged"))
    : header(badge(c.grey, "x"), "Closed", line("This pull request was closed"));

  const severe = s.conflicting || s.changesRequested || s.failing;
  const mark = s.ready ? badge(c.green, "check") : severe ? badge(c.red, "x") : badge(c.gold, "clock-hands");
  const sub = s.ready ? line("All requirements are met - merge the pull request.")
    : v_flex().gap(2).children(blockers(t, pr, s).map(([m, text]) =>
      h_flex().min_h(20).gap(6).items_center().text_size(12).text_color(t.muted).child(m).child(div().flex_1().min_w(0).child(text))));

  const method = mergeMethod(pr);
  const busy = state.autoBusy === pr.url;
  const closing = busy && state.busyWhat === "close"; // the merge button stays still, just disabled, while Close runs
  const merging = busy && !closing;
  // Runs a GitHub action for this PR, showing it busy until it's done and any error under the buttons.
  const act = (run, what = "merge") => (_e, cx) => {
    state.autoBusy = pr.url;
    state.busyWhat = what;
    state.autoError = null;
    cx.spawn(async (cx) => {
      try { await run(); } catch (e) { state.autoError = String(e?.message ?? e); }
      state.autoBusy = null;
      cx.notify();
    });
    cx.notify();
  };
  // A GitHub button: green when it's the one to press, else grey with a border; dim and inert when disabled.
  const look = (el, green, enabled) => el.h(28).items_center()
    .when(green && enabled, (e) => e.bg(c.green).text_color(t.background))
    .when(!green || !enabled, (e) => e.bg(t.raised).border_1().border_color(t.border).text_color(enabled ? t.foreground : t.dim))
    .when(enabled, (e) => e.cursor_pointer().hover((st) => st.opacity(0.9)));
  // A split button's half: just the fill, since the border goes round the whole button.
  const fill = (el, green, enabled) => el.h_full().items_center()
    .bg(green && enabled ? c.green : t.raised).text_color(green && enabled ? t.background : enabled ? t.foreground : t.dim)
    .when(enabled, (e) => e.cursor_pointer().hover((st) => st.opacity(0.9)));
  // A button with an arrow that picks the merge method: one rounded outline (grey ones) with a 1px divider (the
  // theme's background on green, the border colour on grey).
  const split = (id, label, green, enabled, onClick) => {
    const key = `${id}-${pr.url}`;
    // A bare Popup the arrow toggles: a Popover here would be nested in the row's dropdown and fight it for clicks.
    const open = state.methodsFor === key;
    const arrow = Popup.new(`${id}-methods`, fill(h_flex().id(`${id}-arrow`).px(6).rounded_r(5), green, enabled)
        .border_l_1().border_color(green && enabled ? t.background : t.border).on_click((_e, cx) => {
          // A press on the arrow already closed an open menu (outside it): don't reopen it on the same click.
          if (!open && Date.now() - (state.methodsClosedAt ?? 0) < 400) return;
          state.methodsFor = open ? null : key;
          cx.notify();
        })
        .child(icon("chevron-down", green && enabled ? t.background : t.muted, 12)))
      .anchor("top_right").h_full() // the Popup is a box round the arrow: full height, so the arrow's fill is
      .when(open, (el) => el.content(div().pt(4).child(v_flex().id(`${id}-method-menu`).w(220).p(4).gap(1).rounded(8).bg(t.popover).border_1().border_color(t.border)
        .on_mouse_down_out((_e, cx) => { state.methodsFor = null; state.methodsClosedAt = Date.now(); cx.notify(); }) // a press elsewhere closes it
        .shadow_lg().text_size(13).text_color(t.foreground)
        .children(pr.methods.map((m) => entry(t, `${id}-method-${m}`, (_e, cx) => {
          state.methodsFor = null;
          if (shared(METHOD_KEY) !== m) setShared(METHOD_KEY, m);
          cx.notify();
        }).child(div().size(12).flex_none().child(m === method ? icon("check", t.foreground, 12) : div())).child(METHODS[m]))))));
    const hasArrow = pr.methods.length > 1 && enabled;
    return h_flex().h(28).rounded(6).overflow_hidden().font_semibold()
      .when(!(green && enabled), (el) => el.border_1().border_color(t.border))
      // Each half rounds its own outer corners: the outline's rounding doesn't clip their fill.
      .child(fill(h_flex().id(id).px(10), green, enabled).when(hasArrow, (el) => el.rounded_l(5)).when(!hasArrow, (el) => el.rounded(5))
        .when(enabled, (el) => el.on_click(onClick)).child(label))
      .when(hasArrow, (el) => el.child(arrow));
  };
  const plain = (id, label, onClick) => look(h_flex().id(id).px(10).rounded(6).font_semibold(), false, Boolean(onClick))
    .when(Boolean(onClick), (el) => el.on_click(onClick)).child(label);
  const auto = (on) => act(() => setAutoMerge(pr, on));
  const working = (text) => h_flex().gap(6).items_center().child(spinner(t)).child(text);
  const action = pr.autoMerge ? plain(`auto-off-${pr.number}`, merging ? working("Disabling…") : "Disable auto-merge", busy ? null : auto(false))
    : s.ready ? split(`merge-${pr.number}`, merging ? working("Merging…") : METHODS[method], true, !busy, act(() => merge(pr, method)))
    : pr.canAuto ? split(`auto-on-${pr.number}`, merging ? working("Enabling…") : `Enable auto-merge (${method})`, false, !busy, auto(true))
    : split(`merge-${pr.number}`, METHODS[method], true, false, null);
  return v_flex().gap(4)
    .child(header(mark, s.ready ? "Ready to merge" : "Merging is blocked", sub))
    .child(v_flex().pl(48).pr(6).pb(4).gap(4)
      .when(Boolean(pr.autoMerge), (el) => el.child(h_flex().mb(6).gap(6).items_center().text_size(12).text_color(t.muted)
        .child(icon("git-merge", c.green, 12))
        .child(div().flex_1().min_w(0).child(`Auto-merge enabled: ${METHODS[pr.autoMerge] ?? "merges"} once all requirements are met`))))
      .child(h_flex().child(action))
      // Closing is the quiet, destructive option: a grey button with red text and icon, set apart from the merge button by a rule.
      .child(div().my(10).h(1).bg(t.border)) // 14px each side with the column's 4px gap
      .child(h_flex().child(h_flex().id(`close-${pr.number}`).h(28).px(10).gap(6).items_center().rounded(6).font_semibold()
        .bg(t.raised).border_1().border_color(t.border).text_color(c.red)
        .when(busy, (e) => e.opacity(0.5))
        .when(!busy, (e) => e.cursor_pointer().hover((st) => st.bg(t.hover).border_color(c.red))
          .on_click(act(() => closePr(pr), "close")))
        .child(closing ? working("Closing…") : h_flex().gap(6).items_center()
          .child(icon("circle-x", c.red))
          .child("Close pull request"))))
      .when(Boolean(state.autoError), (el) => el.child(div().text_size(12).text_color(t.blocked).child(state.autoError))));
}

const VERDICT = { APPROVED: "Approved", CHANGES_REQUESTED: "Requested changes", COMMENTED: "Commented",
  DISMISSED: "Dismissed", PENDING: "Review requested" };
const verdictColor = (t, state) => ({ APPROVED: C(t).green, CHANGES_REQUESTED: C(t).red, PENDING: C(t).gold })[state] ?? t.dim;
const RANK = { CHANGES_REQUESTED: 0, PENDING: 1, COMMENTED: 2, DISMISSED: 3, APPROVED: 4 }; // what needs you first
const threadCount = (r) => {
  const open = r.threads.filter((th) => !th.resolved).length;
  return r.threads.length ? `${plural(r.threads.length, "thread")}${open && open < r.threads.length ? ` (${open} open)` : ""}` : null;
};

// A review in full: who and their verdict, what they wrote, then the threads they took part in.
// Expanded in place (`inline`), its row above already says who, the verdict and the threads. link: threadBody's.
// A review's own text, collapsed to a line by default (bots' summaries run long): a chevron row opens it.
// Open ones by id, for this copy of the mod.
const openReviewText = new Set();
function reviewText(t, r, id) {
  const open = openReviewText.has(id);
  return v_flex().gap(4)
    .child(entry(t, `rt-${id}`, (_e, cx) => { cx.stop_propagation(); open ? openReviewText.delete(id) : openReviewText.add(id); cx.notify(); })
      .ml(-6).child(icon(open ? "chevron-down" : "chevron-right", t.dim, 12))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(open ? "Review summary" : snippet(r.body))))
    .when(open, (el) => el.child(commentMd(`md-${id}`, r, (b) => b)));
}

function reviewBody(t, r, id, inline = false, link = null) {
  return v_flex().gap(8).p(6)
    .when(!inline, (el) => el.child(h_flex().gap(8).items_center()
      .child(avatar(t, r.avatar, r.login)).child(div().font_semibold().child(r.login))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(verdictColor(t, r.state)).child(VERDICT[r.state] ?? ""))
      .when(Boolean(r.url), (el) => el.child(ghButton(t, `gh-${id}`, r.url)))))
    .when(Boolean(r.body), (el) => el.child(div().when(!inline, (el) => el.pl(26)).child(reviewText(t, r, id))))
    .when(!inline && r.threads.length > 0, (el) => el.child(div().pt(4).text_size(11.5).text_color(t.dim).child(threadCount(r))))
    .children(r.threads.map((th, i) => div().when(!inline || i > 0 || Boolean(r.body), (el) => el.border_t_1()).border_color(t.border).child(threadBody(t, th, `${id}-${th.id}`, link?.store ? link : null, true, link))));
}

// Reviewers, the ones that need you first: each one's verdict, the start of what they wrote, and their threads.
function reviewsMenu(v, pr) {
  const { t } = v;
  if (!pr.reviews.length) return note(t, "No reviews yet");
  const sorted = [...pr.reviews].sort((a, b) => (RANK[a.state] ?? 5) - (RANK[b.state] ?? 5));
  const openable = sorted.filter((r) => r.body || r.threads.length); // what a popup steps through
  return v_flex().gap(2).children(sorted.map((r) => {
    const id = `pr${pr.number}-rv-${r.login}`;
    const meta = [r.body && snippet(r.body), threadCount(r)].filter(Boolean).join(" · ");
    const head = (el) => el.py(4).items_start()
      .child(div().mt(1).flex_none().child(avatar(t, r.avatar, r.login)))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().gap(6).items_center().text_size(12.5)
          .child(div().flex_none().font_semibold().child(r.login))
          .child(div().min_w(0).truncate().text_size(12).text_color(verdictColor(t, r.state)).child(VERDICT[r.state] ?? "")))
        .when(Boolean(meta), (el) => el.child(div().truncate().text_size(11).text_color(t.dim).child(meta))))
      .child(div().mt(1).flex_none().child(isRabbit(r.login) && rabbitReviewing(pr) ? running(t) : reviewIcon(t, r.state)));
    if (!r.body && !r.threads.length) return head(entry(t, `rv-${id}`, null)).child(div().w(12)); // nothing more to show
    // In place: what they wrote, then its threads as the Comments row's collapsible rows.
    if (v.inline) return expander(v, id, head, () => v_flex()
      .when(Boolean(r.body), (el) => el.child(reviewBody(t, { ...r, threads: [] }, id, true)))
      .when(r.threads.length > 0, (el) => el.child(commentList(v, r.threads, id, "Reviews", pr))));
    const lines = 2 + (r.body ? textLines(r.body) : 0) + r.threads.reduce((n, th) => n + threadLines(th), 0);
    return head(entry(t, `rv-${id}`, (_e, cx) => openPopup(v, { kind: "review", items: openable, index: openable.indexOf(r), prUrl: pr.url }, "Reviews", lines, cx))).child(icon("chevron-right", t.dim, 12));
  }));
}

// A PR's checks as the Checks row lists them, failing first (Repairs' jumps find a check's row by its place here).
const CHECK_ORDER = { failed: 0, missing: 1, running: 2, passed: 3, skipped: 4 };
const sortedChecks = (pr) => [...pr.checks].sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state]);

// Checks, failing first. One with steps (a GitHub Actions job) expands to them, and each step to its output.
function checksMenu(v, pr) {
  const { t } = v;
  if (!pr.checks.length) return note(t, "No checks");
  return v_flex().gap(1).children(sortedChecks(pr).map((ch, i) => {
    const id = `pr${pr.number}-ck-${i}`;
    const head = (el) => el.child(checkIcon(t, ch.state)).child(avatar(t, ch.avatar, ch.name, 16, 4))
      .child(h_flex().flex_1().min_w(0).gap(6).child(div().min_w(0).truncate().text_size(12.5).child(ch.name))
        .when(ch.required, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("Required"))));
    const fixable = ch.state === "failed" && Boolean(v.agent);
    // The spanner, then the GitHub button, 4px apart.
    const buttons = (el) => el.when(fixable || Boolean(ch.url && ch.steps.length), (el) => el.child(h_flex().flex_none().gap(4).items_center()
      .when(fixable, (el) => el.child(fixButton(t, `${id}-fix`, v, pr, ch)))
      .when(Boolean(ch.url && ch.steps.length), (el) => el.child(ghButton(t, `${id}-gh`, ch.url)))));
    if (!ch.steps.length) return buttons(head(entry(t, id, ch.url ? (_e, cx) => cx.open_url(ch.url) : null)));
    return expander(v, id, (el) => buttons(head(el)),
      () => v_flex().gap(1).children(ch.steps.map((st) => {
        const stepHead = (el) => el.child(checkIcon(t, st.state)).child(div().flex_1().min_w(0).truncate().text_size(12.5)
          .text_color(st.state === "skipped" ? t.dim : t.foreground).child(st.name));
        return st.state === "skipped" ? stepHead(entry(t, `${id}-st-${st.number}`, null))
          : expander(v, `${id}-st-${st.number}`, stepHead, () => stepOutput(v, pr, ch, st, `${id}-st-${st.number}`));
      })));
  }));
}

// A step's output: its last lines (fewer in a dropdown, which can't scroll), as a code block.
function stepOutput(v, pr, ch, st, id) {
  const { t } = v;
  if (!ch.job || ch.state === "running") return note(t, ch.job ? "Output shows once the check finishes" : "No output from this check");
  const log = jobLog(pr, ch, v.cx);
  if (!log) return h_flex().gap(6).px(6).py(4).items_center().child(spinner(t)).child(div().text_size(12).text_color(t.dim).child("Loading output…"));
  if (log.error) return note(t, `Couldn't load the output: ${log.error}`);
  const lines = log[st.number] ?? [];
  if (!lines.length) return note(t, "No output");
  const max = v.inline ? 300 : 40;
  return v_flex().pt(4).gap(2)
    .when(lines.length > max, (el) => el.child(note(t, `Last ${max} of ${lines.length} lines`)))
    .child(TextView.markdown(`${id}-log`, `\`\`\`\`\n${lines.slice(-max).join("\n")}\n\`\`\`\``).selectable(true).text_size(11.5));
}

// The conflicts for the chat, all together: Fix (attach and send) or Send to chat (attach only).
const conflictPrompt = (pr) => [
  `PR #${pr.number} (${pr.url}) has merge conflicts with ${pr.base}${pr.conflicts?.length ? ` in ${pr.conflicts.map((f) => f.path).join(", ")}` : ""}.`,
  `Fetch ${pr.base} and merge it into this branch, then resolve each conflict by understanding what both sides meant: keep both changes' intent, don't just take one side.`,
  "Follow the prompt this came with: if it asks a question or to plan first, do that and don't change code yet.",
  "Run the tests or checks that cover the files you touched.",
  pushLine(pr),
  "Report how you resolved each conflict.",
].join("\n");
const conflictItem = (pr, submit) => ({ id: `conflicts:${pr.url}`, label: `Conflicts with ${pr.base}`, url: pr.url,
  prompt: conflictPrompt(pr), ...(submit ? { submit: true } : {}) });
function conflictButtons(v, pr) {
  const { t } = v, tab = chatTab(v.agent);
  if (!tab || !pr.url) return null;
  const state = isQueued(tab, `conflicts:${pr.url}`) ? "queued" : "send";
  return h_flex().pt(6).px(6).gap(6).children(chatActs(state).map((b, i) => stop(chatAct(t, state, b).id(`pr${pr.number}-cf-chat-${i}`)
    .when(state === "send", (el) => el.on_click((_e, cx) => { cx.stop_propagation(); queue(tab, conflictItem(pr, b[0])); cx.notify(); })))));
}

function conflictsMenu(v, pr) {
  const { t } = v;
  const buttons = conflictButtons(v, pr);
  if (!pr.conflicts?.length) return v_flex().child(note(t, `GitHub reports conflicts with ${pr.base}, but they couldn't be worked out from this checkout`))
    .when(Boolean(buttons), (el) => el.child(buttons));
  return v_flex().gap(1).children(pr.conflicts.map((f, i) => entry(t, `pr${pr.number}-cf-${i}`, null)
    .child(icon("file", t.dim, 13))
    .child(v_flex().flex_1().min_w(0).py(3).child(div().truncate().text_size(12.5).child(f.path))
      .when(f.lines.length > 0, (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim)
        .child(`Lines ${f.lines.map(([a, b]) => lineRange(a, b).slice(1)).join(", ")}`))))))
    .when(Boolean(buttons), (el) => el.child(buttons));
}

// A row's head: icon, label, what's on the right, a chevron when it opens something.
const indented = (it) => it.key !== "title"; // rows sit 8px in, under the PR's number and title

function rowHead(t, id, it, { active, open, flush } = {}) {
  return h_flex().id(id).h(30).px(4).gap(8).items_center().flex_none().rounded(6)
    .when(indented(it) && !flush, (el) => el.ml(8))
    .when(Boolean(it.body || it.click), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
    .when(Boolean(active), (el) => el.bg(t.selected))
    .child(it.icon)
    .child(div().flex_1().min_w(0).truncate().child(it.label))
    // Without a chevron, inset to where the chevron's stroke ends, so right edges line up down the list.
    .child(h_flex().gap(6).flex_none().items_center().text_size(12).when(!it.chevron, (el) => el.mr(3)).children(it.right ?? []))
    .when(Boolean(it.chevron), (el) => el.child(icon(open ? "chevron-down" : "chevron-right", t.dim, 12)));
}

// The dropdown under a Summary row. The child mustn't shrink, or nothing overflows to scroll.
function menu(t, it, state, agent, cx) {
  return v_flex().id(`menu-${it.key}`).w(300).max_h(420).p(4).rounded(8).bg(t.popover)
    .border_1().border_color(t.border).shadow_lg().text_size(13).text_color(t.foreground).overflow_y_scrollbar()
    .child(v_flex().flex_none().child(it.body({ t, inline: false, state, agent, cx })));
}

function summaryRows(t, pr, ctx, many) {
  const s = summarize(pr);
  const { state } = ctx;
  return v_flex().gap(2).children(items(t, pr, s, ctx).filter((it) => it.key !== "conflicts" || s.conflicting).map((it) => {
    const id = `ghpr-${pr.number}-${it.key}`;
    if (!it.body || it.click) return rowHead(t, id, it).when(Boolean(it.click), (el) => el.on_click(it.click));
    if (ctx.split) return detailRow(t, id, pr, it, ctx, many);
    return menuRow(t, id, it, state, ctx.agent?.terminal ?? null, ctx.cx);
  }));
}

// Split: a row whose body shows in the panel's detail column (in place, as in the tab), under a heading.
const rowLabel = (it) => (it.key === "status" ? "Status" : typeof it.label === "string" ? it.label : "Pull request");
function detailRow(t, id, pr, it, ctx, many) {
  const v = { t, inline: true, state: ctx.state, agent: ctx.agent?.terminal ?? null, cx: ctx.cx, reveal: ctx.reveal };
  const k = `pr${pr.number}-${it.key}`;
  const active = ctx.detail(k, () => v_flex().gap(4)
    .child(div().h(30).flex().items_center().px(6).text_size(12).font_semibold().text_color(t.dim)
      .child(many ? `#${pr.number} · ${rowLabel(it)}` : rowLabel(it)))
    .child(it.body(v)));
  return rowHead(t, id, { ...it, chevron: true }, { active })
    .on_click((_e, cx) => { ctx.select(k); cx.notify(); });
}

// A row whose body opens as a dropdown under it.
// The indent goes outside the popover, so the dropdown's left edge lines up with the row, not the PR number.
const menuRow = (t, id, it, state, agent, cx) => div().when(indented(it), (el) => el.pl(8))
  .child(Popover.new(`${id}-menu`).anchor("top_left").open(state.open === id)
    .on_open_change((open, cx) => {
      if (!open && state.methodsFor) return; // a method menu is open inside: it closes first
      state.open = open ? id : null;
      cx.notify();
    })
    .trigger(rowHead(t, id, it, { flush: true }))
    .content(div().pt(4).child(menu(t, it, state, agent, cx)))); // 4px clear of the trigger's background

// The PR tab: narrow, each PR's rows expand in place (Status opens a dropdown, as in the Summary); wide, a list
// beside the panel's detail column (detailRow).
function tabView(t, prs, ctx, loading) {
  const { state } = ctx;
  const v = { t, inline: true, state, agent: ctx.agent?.terminal ?? null, cx: ctx.cx, reveal: ctx.reveal };
  const key = (pr, it) => `pr${pr.number}-${it.key}`;
  // The title row is the tab's heading here: nothing to open but its GitHub button. Unlink goes under the PR's rows.
  const groups = prs.map((pr) => ({ pr, list: items(t, pr, summarize(pr), ctx).map((it) => (it.key === "title"
    ? { ...it, body: null, click: null } : it)) }));
  const unlink = (pr) => h_flex().justify_end().child(removeButton(t, pr, ctx)); // 4px below the original snug spot under the last 30px row
  if (state.scrollTo) state.rowKeys = Object.fromEntries(groups.map(({ pr, list }) => [pr.number, list.map((it) => key(pr, it))]));
  const row = (pr, it) => {
    const k = key(pr, it), open = Boolean(state.exp?.[k]);
    if (!it.body) return rowHead(t, `tab-${k}`, it).when(Boolean(it.click), (el) => el.on_click(it.click));
    if (ctx.split) return detailRow(t, `tab-${k}`, pr, it, ctx, prs.length > 1);
    if (it.key === "status") return menuRow(t, `tab-${k}`, it, state, null, ctx.cx); // a dropdown, as in the Summary
    return v_flex()
      .child(measured(state, `h${k}`, rowHead(t, `tab-${k}`, { ...it, chevron: true }, { open })
        .on_click((_e, cx) => { (state.exp ??= {})[k] = !open; cx.notify(); })))
      .when(open, (el) => el.child(div().pl(22).pr(4).pb(6).child(it.body(v))));
  };
  return v_flex().gap(24).children(groups.map(({ pr, list }) => measured(state, `g${pr.number}`, v_flex().gap(2)
    .children(list.map((it) => measured(state, `r${key(pr, it)}`, row(pr, it)))).child(unlink(pr))))).children(loading);
}

// Unlinks the PR from this agent (it stays unlinked, even if it's the agent's branch's).
const removeButton = (t, pr, ctx) => smallButton(t, `rm-${pr.number}`, "unlink", "Unlink PR", (_e, cx) => {
  cx.stop_propagation();
  const term = ctx.agent?.terminal;
  if (!term) return;
  const { state } = ctx;
  cx.spawn(async (cx) => {
    try { await setLink(term, pr.url, false); } catch (e) { state.linkError = String(e?.message ?? e); }
    cx.notify();
  });
});

// A small bordered button with an icon, for the actions row.
const smallButton = (t, id, iconName, label, onClick) => stop(h_flex().id(id).h(26).px(8).gap(6).flex_none().items_center()
  .rounded(6).border_1().border_color(t.border).text_size(12)
  .when(Boolean(onClick), (el) => el.cursor_pointer().text_color(t.foreground).hover((s) => s.bg(t.hover)).on_click(onClick))
  .when(!onClick, (el) => el.text_color(t.dim))
  .child(svg(I(iconName)).size(13).flex_none()).child(label));

// Asks the agent (types into its terminal) to open a PR; once per agent and branch.
function createButton(t, ctx) {
  const { state } = ctx;
  const asked = `${ctx.agent.terminal}\n${ctx.branch}`;
  if (state.askedFor === asked) return smallButton(t, "gh-create-pr", "check", "Asked the agent", null);
  return smallButton(t, "gh-create-pr", "git-pull-request", "Create New", (_e, cx) => {
    state.askedFor = asked;
    state.linkError = null;
    const text = ["main", "master", null].includes(ctx.branch ?? null)
      ? "Open a pull request for your work: create a branch for it, commit and push, then open it with gh pr create."
      : `Open a pull request for this branch (${ctx.branch}): commit and push any outstanding work, then open it with gh pr create.`;
    cx.spawn(async (cx) => {
      const r = await hc(["send", ctx.agent.terminal, text]).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (r.code !== 0) { state.askedFor = null; state.linkError = r.stderr?.trim() || "Couldn't reach the agent"; }
      cx.notify();
    });
    cx.notify();
  });
}

// Create New and Attach Existing, side by side, under the PRs. Attach Existing opens a dialog to pick any repo's open PR.
function actions(t, ctx) {
  const { state } = ctx;
  state.shown = (load(ctx)?.prs ?? []).map((pr) => pr.url);
  return v_flex().gap(4).px(4).pt(20)
    .child(h_flex().gap(6).items_center()
      .when(!state.shown?.length && !attachingFor(ctx.agent?.terminal).length, (el) => el.child(createButton(t, ctx))) // only with no PR
      .child(smallButton(t, "gh-attach-open", "link", "Attach Existing", (_e, cx) => {
        try {
          const folders = spaceFolders(ctx);
          openOverlay({ mod: MOD, kind: "dialog", width: 480, height: 520,
            props: { variant: "attach", terminal: ctx.agent.terminal, folders, shown: state.shown ?? [] } });
        } catch (e) {
          state.linkError = `Couldn't open the dialog: ${e?.message ?? e}`;
        }
        cx.notify();
      })))
    .when(Boolean(state.linkError), (el) => el.child(div().text_size(12).text_color(t.blocked).child(state.linkError)));
}

const spinner = (t) => svg(I("spinner")).size(14).flex_none().text_color(t.muted).spin(900)
  .loop("opacity", { from: 0.97, to: 1, period: 1000 }); // the loop keeps the spin smooth (see running)

// Before the agent's PRs first arrive.
const loadingAll = (t) => h_flex().id("ghpr-loading").h(30).px(4).gap(8).items_center().flex_none()
  .child(spinner(t)).child(div().flex_1().text_size(12.5).text_color(t.dim).child("Loading pull requests…"));

// A PR attached a moment ago, until its details arrive: its repo and number, a spinner and "Loading…".
function loadingRows(t, ctx, prs) {
  const have = new Set((prs ?? []).map((pr) => pr.url));
  return attachingFor(ctx.agent?.terminal).filter((url) => !have.has(url)).map((url, i) => {
    const [, repo, number] = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/) ?? [];
    return h_flex().id(`ghpr-loading-${i}`).h(30).px(4).gap(8).items_center().flex_none()
      .child(spinner(t))
      .child(h_flex().flex_1().min_w(0).gap(6).child(div().min_w(0).truncate().child(repo ?? url))
        .child(div().flex_none().text_color(t.dim).child(number ? `#${number}` : "")))
      .child(div().flex_none().text_size(12).text_color(t.dim).child("Loading…"));
  });
}

// How many PRs the agent shows (loading ones too), for the header and the tab's name.
const prCount = (ctx) => {
  const e = load(ctx);
  return (e?.prs?.length ?? 0) + loadingRows(ctx.t, ctx, e?.prs).length;
};

// Plural unless exactly one is attached (none attached lists the repo's PRs to pick from); singular while loading.
const prLabel = (ctx, n = prCount(ctx)) => (n === 1 || (!n && !load(ctx)) ? "Pull Request" : "Pull Requests");

// Where to look for the space's repo, in order: its first terminal's folder (as Herdr names spaces), the
// agent's, then the space's own folder (which can be home).
function spaceFolders(ctx) {
  const space = spaces().find((sp) => sp.tabs?.some((tb) => tb.id === ctx.agent?.tab));
  const tabs = space?.tabs?.map((tb) => tb.id) ?? [];
  // panes() converts the whole list on every call: read it once, not once per tab (that was ~40ms a render).
  const all = panes();
  const first = tabs.map((id) => all.find((pn) => pn.tab === id && pn.terminal && pn.cwd)).find(Boolean);
  return [...new Set([first?.cwd, ctx.cwd, space?.folder].filter(Boolean))];
}

// Whether PRs show their repo: when any isn't from the space's repo (not while that's still being looked up).
function showRepo(ctx, prs) {
  if (!prs?.length) return false;
  const repo = repoFor(spaceFolders(ctx), ctx.cx);
  return repo !== undefined && prs.some((pr) => `${pr.owner}/${pr.repo}`.toLowerCase() !== repo?.toLowerCase());
}

// Repairs (github-pr-repairs' tab and Summary section): what the agent can fix on its open PRs, each with a
// checkbox, ticked to start: requested changes (their unresolved threads, or a review's own text when it has none),
// merge conflicts, and failing checks. Fix queues the ticked ones in the agent's chat and sends them.
const reviewItem = (pr, r) => ({ id: `comment:${r.url}`, kind: "pr-comment", label: `${r.login}'s review`, url: r.url,
  prompt: commentPrompt(pr, {}, { login: r.login, url: r.url }) });
const changesItem = (pr) => ({ id: `changes:${pr.url}`, label: `Requested changes on #${pr.number}`, url: pr.url,
  prompt: `Changes were requested on PR #${pr.number} (${pr.url}). Read its reviews and unresolved threads (gh pr view ${pr.url} --comments) and address them; if you think one is wrong, say why with the evidence.\n${pushLine(pr)}\nReport what you did.` });
// Each group { key, icon, label, item } or { key, icon, label, children: [{ id, icon, label, sub?, item }] }.
// CodeRabbit is reviewing again (its check is running, or its summary comment has its "review in progress" block):
// its standing review is about to be replaced, so Repairs leaves it out.
const isRabbit = (login) => /^coderabbit/i.test(login ?? "");
const rabbitReviewing = (pr) => pr.checks.some((ch) => /coderabbit/i.test(ch.name) && ch.state === "running")
  || pr.threads.some((th) => !th.path && isRabbit(th.comments[0]?.login) && th.comments[0].body.includes("review in progress by coderabbit.ai"));
// A check sent on an earlier commit and running again on this one: its fix is pushed, so it stays listed (marked
// pushed) until it reports.
const sentBefore = (pr, id, sent) => Object.keys(sent).some((k) => k.startsWith(`${id}@`) && k !== `${id}@${pr.sha}`);
const rerunning = (pr, sent) => pr.checks.filter((ch) => ch.state === "running" && sentBefore(pr, fixId(pr, ch), sent));
function repairList(t, pr, s, sent = {}) {
  const c = C(t), out = [];
  const reviewing = rabbitReviewing(pr);
  const requested = pr.reviews.filter((r) => r.state === "CHANGES_REQUESTED" && !(reviewing && isRabbit(r.login)));
  // Only CodeRabbit asked, and it's reviewing again: nothing to list yet.
  if (s.changesRequested && !(reviewing && !requested.length && pr.reviews.some((r) => r.state === "CHANGES_REQUESTED"))) {
    const seen = new Set();
    const children = requested.flatMap((r) => {
      const open = r.threads.filter((th) => !th.resolved && threadRoot(th));
      if (!open.length) return r.url ? [{ id: `comment:${r.url}`, rabbit: isRabbit(r.login), icon: avatar(t, r.avatar, r.login, 16), label: `${r.login}: ${r.body ? snippet(r.body) : "Requested changes"}`, item: reviewItem(pr, r),
        go: { row: "reviews", exp: [`pr${pr.number}-rv-${r.login}`] } }] : [];
      // Its id (what's marked sent) holds the reviewer's latest review, so a new review lists it afresh: a thread
      // sent before it isn't left showing in progress. A CodeRabbit thread's id also holds CodeRabbit's latest reply,
      // so when it answers the agent the thread is listed afresh (and Auto fix carries the conversation on).
      return open.map((th) => {
        const item = chatItem(pr, th, false), first = th.comments[0], root = threadRoot(th);
        const last = th.comments.filter((c) => c.url && !c.pending && isRabbit(c.login)).at(-1);
        return { id: `${item.id}#${r.url}${last && last !== root ? `#${last.url}` : ""}`, rabbit: isRabbit(root.login), icon: avatar(t, first.avatar, first.login, 16), label: first.snippet, item,
          go: th.path ? { th } : { row: "comments", exp: [`pr${pr.number}-all-${th.id}`] } };
      });
    }).filter((x) => !seen.has(x.item.id) && seen.add(x.item.id));
    out.push(children.length ? { key: "changes", icon: icon("file-diff", c.red), label: "Requested changes", children }
      : { key: "changes", icon: icon("file-diff", c.red), label: "Requested changes", item: changesItem(pr), go: { row: "reviews" } });
  }
  if (s.conflicting) out.push({ key: "conflicts", icon: icon("git-conflict", c.red), label: "Merge conflicts", item: conflictItem(pr, false), go: { row: "conflicts" } });
  const again = rerunning(pr, sent);
  if (s.failing || again.length) out.push({ key: "checks", icon: icon("triangle-alert", c.red), label: "Failing checks",
    children: sortedChecks(pr).map((ch, i) => [ch, i]).filter(([ch]) => ch.state === "failed" || again.includes(ch)).map(([ch, i]) => ({ id: fixId(pr, ch), icon: checkIcon(t, ch.state), label: ch.name,
      item: { id: fixId(pr, ch), label: ch.name, url: ch.url, prompt: fixPrompt(pr, ch) }, go: { row: "checks", exp: [`pr${pr.number}-ck-${i}`] } })) });
  return out;
}
// Clicking a repair shows it: a code comment in the Changes tab at its line; the rest in the PR tab, its row (and
// item) expanded, or selected when the panel's split. The PR tab's state is its own (ctx.state there), so the jump
// waits here for its next render (register.render).
const pendingGo = new Map(); // terminal -> { row, exp }
function goTo(ctx, pr, go, cx) {
  const term = ctx.agent?.terminal;
  if (!term || !go) return;
  if (go.th) return globalThis.contextPanel?.["changes-shepherdr"]?.goto?.(term, pr.url, go.th.path, go.th.line, go.th.side);
  pendingGo.set(term, { pr: pr.number, row: `pr${pr.number}-${go.row}`, exp: go.exp ?? [] });
  ctx.show(MOD);
  cx.notify();
}
// A chat attachment's button (shepherdr-chat): the check, comment or review at `url` in this agent's PR tab (a code
// comment in the Changes tab). False when no fetched PR of the agent's has it.
function reveal(terminal, url) {
  const show = (pr, row, exp = []) => {
    pendingGo.set(terminal, { pr: pr.number, row: `pr${pr.number}-${row}`, exp });
    setShared("agents-sidebar.changes-goto", { agent: terminal, tab: MOD, at: Date.now() });
    globalThis.contextPanelShow?.(panes().find((p) => p.terminal === terminal)?.tab);
    return true;
  };
  for (const pr of terminalPrs(terminal)) {
    const i = sortedChecks(pr).findIndex((ch) => ch.url === url);
    if (i >= 0) return show(pr, "checks", [`pr${pr.number}-ck-${i}`]);
    const th = pr.threads.find((th) => th.comments.some((c) => c.url === url));
    // In Changes only where its diff draws it (threadsOn's test; a resolved one only while shown): else the PR tab.
    if (th?.path && th.line && !th.outdated && !th.resolved && globalThis.contextPanel?.["changes-shepherdr"]?.goto) { globalThis.contextPanel["changes-shepherdr"].goto(terminal, pr.url, th.path, th.line, th.side); return true; }
    if (th) return show(pr, "comments", [`pr${pr.number}-all-${th.id}`]);
    const r = pr.reviews.find((r) => r.url === url);
    if (r) return show(pr, "reviews", [`pr${pr.number}-rv-${r.login}`]);
  }
  return false;
}
function takeGo(ctx) {
  const g = pendingGo.get(ctx.agent?.terminal);
  if (!g) return;
  pendingGo.delete(ctx.agent.terminal);
  const exp = (ctx.state.exp ??= {});
  if (ctx.split) ctx.select(g.row); else exp[g.row] = true;
  for (const k of g.exp) exp[k] = true;
  // Scrolled to once its rows are measured (scrollJump): the item opened, else the row.
  ctx.state.scrollTo = { pr: g.pr, row: g.row, inner: g.exp.at(-1) ?? null, at: Date.now() };
  ctx.state.h = {};
}

// While a jump waits to scroll (state.scrollTo), `el` reports its height as state.h[key]; else it's left as is.
const measured = (state, key, el) => !state?.scrollTo ? el
  : v_flex().id(`m-${key}`).on_size_change((size, cx) => {
    const h = (state.h ??= {}), px = size.height / (Number(settings().zoom) || 1); // window px, as the panel's own
    if (h[key] !== px) { h[key] = px; cx.notify(); }
  }).child(el);

// A jump's scroll (takeGo): once the rows above its target are measured, the panel scrolls the target into view
// (no layout API gives an element's position, so it's the sum of their heights and the gaps between them). The
// target: the opened comment thread in the Comments row, else the row itself.
function scrollJump(ctx, prs, limit) {
  const s = ctx.state.scrollTo;
  if (!s || !ctx.revealAt) return;
  if (Date.now() - s.at > 4000) { ctx.state.scrollTo = null; return; } // never measured (a row gone): give up
  const H = ctx.state.h ?? {}, sum = (keys, gap) => keys.reduce((n, k) => n + H[k] + gap, 0);
  const known = (keys) => keys.every((k) => H[k] != null);
  // The thread, when the target is one: the threads above it in the list, in order.
  const pr = prs.find((p) => p.number === s.pr);
  const scope = `pr${s.pr}-all`, ids = s.inner?.startsWith(`${scope}-`) && pr ? pr.threads.map((th) => `t${scope}-${th.id}`) : null;
  const at = ids ? ids.indexOf(`t${s.inner}`) : -1;
  const above = at >= 0 ? ids.slice(0, at) : [];
  if (at >= 0 && !known([...above, ids[at]])) return;
  let top, h;
  if (ctx.split) {
    if (at < 0) { ctx.state.scrollTo = null; return; } // the row's selected: its detail starts at the top
    top = 10 + 30 + 4 + sum(above, 2); h = H[ids[at]]; // the column's padding, the detail's heading and gap
  } else {
    const groups = prs.map((p) => `g${p.number}`), gi = prs.indexOf(pr);
    const rows = (ctx.state.rowKeys ?? {})[s.pr] ?? [], ri = rows.indexOf(s.row);
    if (gi < 0 || ri < 0) { ctx.state.scrollTo = null; return; }
    const need = [...groups.slice(0, gi), ...rows.slice(0, ri + 1).map((k) => `r${k}`), ...(at >= 0 ? [`h${s.row}`] : []), ...(limit ? ["limit"] : [])];
    if (!known(need)) return;
    top = 10 + (limit ? H.limit + 4 : 0) + sum(groups.slice(0, gi), 24) + sum(rows.slice(0, ri).map((k) => `r${k}`), 2);
    if (at >= 0) { top += H[`h${s.row}`] + sum(above, 2); h = H[ids[at]]; } else h = H[`r${s.row}`];
  }
  ctx.state.scrollTo = null;
  // Called from render: the panel lays out its column after this content, so the mark lands this frame (no notify).
  ctx.revealAt(top, Math.min(h, 240)); // its start, when it's taller than the panel
}

const repairGroups = (t, ctx) => (load(ctx)?.prs ?? []).filter((pr) => pr.state === "OPEN")
  .map((pr) => ({ pr, list: repairList(t, pr, summarize(pr), ctx.agent?.terminal ? sentOf(ctx.agent.terminal) : {}) })).filter((g) => g.list.length);

// A checkbox, outlined in the muted input colour, its tick or dash in the foreground: on, off, or "some" (a group with some of its items ticked).
const checkbox = (t, id, on, onClick) => stop(div().id(id).size(14).flex_none().flex().items_center().justify_center().rounded(3)
  .cursor_pointer().border_1().border_color(t.input)
  .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
  .child(on === "some" ? div().w(8).h(2).rounded(1).bg(t.foreground) : on ? icon("check", t.foreground, 11) : div()));

const leaves = (g) => g.children ?? [{ id: g.item.id, item: g.item }];
// Marks the items sent (pairs: [[key, sha]], as markSent) and sends them: into the chat's queue (replacing any
// already there), the last marked to send them all now. Only a shepherdr-chat view drains that queue, and it renders
// only while its tab is shown, so a chat in another tab (Auto fix in the background), or an agent in a plain terminal
// (a Claude Code TUI started with `hc run -- claude`, say), gets them typed in as one prompt instead (hc send to the
// chat's host, as agent.mjs --report does; it waits out a person's draft); if that fails they're unmarked, so Auto
// fix tries again.
// Auto fix's are always typed in, as a message from "Auto fix" (hc's envelope, which the chat shows as a report card),
// each item in an attachment tag (shepherdr-chat's util.js fixBlock, kept in step) so the card shows it as a chip and
// keeps its instructions out of sight until it's opened.
const attr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const TAGGED = ["pr-comment", "instructions"];
const fixBlock = (f) => TAGGED.includes(f.kind)
  ? `<${f.kind} on="${attr(f.label)}"${f.url ? ` url="${attr(f.url)}"` : ""}>\n${f.prompt}\n</${f.kind}>`
  : `<fix-request check="${attr(f.label)}"${f.url ? ` url="${attr(f.url)}"` : ""}>\n${f.prompt}\n</fix-request>`;
function autoText(items) {
  const n = items.filter((x) => x.kind !== "instructions").length;
  return `<hc from="Auto fix">${n === 1 ? "A new repair" : `${n} new repairs`} on your PR: each attachment below says what to do.\n`
    + "Auto fix is a notice, not an agent: don't reply to it (hc send to it fails, and nobody reads your chat reply). Act by one or more of: "
    + "asking me with the AskUserQuestion tool, pushing to the PR, or replying to the comments on the PR.\n\n" + `${items.map(fixBlock).join("\n\n")}</hc>`;
}
function sendRepairs(terminal, tab, items, pairs, auto = false) {
  markSent(terminal, pairs);
  if (auto || !hasChat(terminal) || focused()?.tab !== tab) {
    hc(["send", terminal, auto ? autoText(items) : items.map((x) => x.prompt).join("\n\n")])
      .then((r) => { if (r.code !== 0) throw new Error(r.stderr.trim() || `hc send exited with ${r.code}`); })
      .catch((e) => {
        unmarkSent(terminal, pairs.map(([k]) => k));
        notify({ title: "Couldn't send the repairs to the agent", body: String(e?.message ?? e), level: "error" });
      });
    return;
  }
  const all = shared(COMMENTS) ?? {}, ids = new Set(items.map((x) => x.id));
  setShared(COMMENTS, { ...all, [tab]: [...(all[tab] ?? []).filter((x) => !ids.has(x.id)),
    ...items.map((x, i) => (i === items.length - 1 ? { ...x, submit: true } : x))] });
}
// What's been sent, per agent terminal, in its own shared key (the panel saves ctx.prefs from its own copy, which
// would undo a write from elsewhere): a check or conflict once per pushed commit (it can fail again on the next),
// a comment or review once.
const SENT = "agents-sidebar.repairs-sent";
const sentKey = (pr, id) => (/^(check|conflicts):/.test(id) ? `${id}@${pr.sha}` : id);
// Per terminal, key -> the PR's head commit when it was sent (to tell a fix pushed since); a list before that was kept.
function sentOf(terminal) {
  const v = (shared(SENT) ?? {})[terminal];
  return Array.isArray(v) ? Object.fromEntries(v.map((k) => [k, null])) : v ?? {};
}
// pairs: [[key, sha]].
function markSent(terminal, pairs) {
  const next = { ...sentOf(terminal) };
  for (const [k, sha] of pairs) { delete next[k]; next[k] = sha; } // re-added last, so the trim drops the oldest
  setShared(SENT, { ...(shared(SENT) ?? {}), [terminal]: Object.fromEntries(Object.entries(next).slice(-300)) });
}
function unmarkSent(terminal, keys) {
  const next = { ...sentOf(terminal) };
  for (const k of keys) delete next[k];
  setShared(SENT, { ...(shared(SENT) ?? {}), [terminal]: next });
}
// Auto fix (the Repairs prefs' `auto`, per agent): sends everything Repairs lists to the agent's chat as soon as
// it shows (ticks are only for Fix), with a hold item asking the agent not to push until every check on the PR's
// pushed commit has reported, so a fix isn't pushed over a run still going (and later failures go in the same push).
// Run for every agent, panel open or not, by agents-sidebar-agents (always shown) on a timer: cx is its, so fetches
// run there (load fetches an agent's PRs again only when the PR poller sees them change).
const holdItem = (pr) => ({ id: `hold:${pr.url}`, kind: "instructions", label: `Hold the push for #${pr.number}'s checks`, url: pr.url,
  prompt: [`Don't push these fixes to PR #${pr.number} (${pr.url}) until every check on its currently pushed commit has reported: commit locally, then wait with \`gh pr checks ${pr.url} --watch --interval 60\` (it returns once none are pending).`,
    "If more checks fail meanwhile, fix those too, then push everything together once.",
    "If anything needs my decision before you can push (a force-push, which history to keep, a request from another session, a product call), don't end your turn with the question in your reply: ask me with the AskUserQuestion tool, then act on my answer."].join("\n") });
// Sent by Auto fix alongside CodeRabbit's comments: the agent answers CodeRabbit on GitHub, fix or not, until it agrees
// (its replies come back here as the thread listed afresh); what needs the person goes to them as a question.
const rabbitItem = (pr) => ({ id: `rabbit:${pr.url}`, kind: "instructions", label: `Answer CodeRabbit on #${pr.number}`, url: pr.url,
  prompt: [`CodeRabbit's comments here are on PR #${pr.number} (${pr.url}). Reply to CodeRabbit in each comment's own thread on GitHub (gh api repos/{owner}/{repo}/pulls/${pr.number}/comments/<comment id>/replies -f body=...), every time:`,
    "- If you fixed it, say what you changed and in which commit.",
    "- If you chose not to fix it, you must still reply: say why, with the evidence, and ask CodeRabbit to confirm. Don't resolve the thread yourself until CodeRabbit agrees.",
    "- If CodeRabbit's latest reply accepts the fix or your reasoning, resolve the thread (gh api graphql, resolveReviewThread) and reply no further.",
    "- If CodeRabbit pushes back, weigh its point again: fix it, or answer with more evidence. Its next reply comes back to you here.",
    "If a comment needs a person's decision (a product or design choice, a trade-off, or a disagreement with CodeRabbit you can't settle), don't guess and don't reply to CodeRabbit on it: ask me with the AskUserQuestion tool, then act on my answer."].join("\n") });
const AUTO_UI = "agents-sidebar.context-panel-ui"; // the context panel's per-agent UI: terminal -> { mods: { [mod]: prefs } }
// An agent's Auto fix as its panel shows it. One whose panel hasn't opened yet has no entry of its own: the panel
// shows it inheriting (its uiOf), last-changed defaults over its space's last active agent's, so read the same here.
// Without this, Auto fix only started for an agent once you viewed it (which saves its entry).
function autoOn(ui, terminal, tab) {
  const R = "github-pr-repairs";
  if (ui[terminal]) return ui[terminal].mods?.[R]?.auto;
  const d = shared("agents-sidebar.context-panel-defaults")?.[R];
  if (d && "auto" in d) return d.auto;
  const space = spaces().find((s) => s.tabs.some((x) => x.id === tab))?.id;
  return ui[(shared("agents-sidebar.context-panel-last-agent") ?? {})[space]]?.mods?.[R]?.auto;
}
function autoFixAll(cx) {
  const ui = shared(AUTO_UI) ?? {}, seen = new Set();
  for (const p of panes()) {
    if (!p.terminal || seen.has(p.tab)) continue;
    seen.add(p.tab); // a tab's agent is its first terminal, as the panel takes it
    if (!autoOn(ui, p.terminal, p.tab) || !p.cwd) continue;
    // hc send won't type into a program that's blocked (on a dialog): wait, rather than fail and notify every tick.
    if (!hasChat(p.terminal) && agents().find((a) => a.address === p.terminal)?.status === "blocked") continue;
    const ctx = { cx, t: theme(), cwd: p.cwd, branch: p.branch ?? null, agent: { terminal: p.terminal, tab: p.tab } };
    const e = load(ctx);
    if (!(e?.at > 1)) continue; // at 1: last run's answer from disk, not fresh
    const sent = sentOf(p.terminal), items = [], keys = [];
    // A conflict sent on this commit that has since cleared (its base moved again: a stacked base rebased, say) is
    // unmarked, so it's sent again if the PR conflicts once more without a push.
    const cleared = (e.prs ?? []).filter((pr) => pr.mergeable === "MERGEABLE" && pr.sha).map((pr) => sentKey(pr, `conflicts:${pr.url}`)).filter((k) => k in sent);
    if (cleared.length) unmarkSent(p.terminal, cleared);
    for (const { pr, list } of repairGroups(ctx.t, ctx)) {
      if (!pr.sha) continue;
      const fresh = list.flatMap(leaves).filter((x) => !sentState(p.terminal, pr, x.id, sent));
      if (!fresh.length) continue;
      items.push(...fresh.map((x) => x.item), ...(fresh.some((x) => x.rabbit) ? [rabbitItem(pr)] : []), holdItem(pr));
      keys.push(...fresh.map((x) => [sentKey(pr, x.id), pr.sha]));
    }
    if (!items.length) continue;
    sendRepairs(p.terminal, p.tab, items, keys, true);
  }
}

// A sent repair's state, from the agent and the PR: "working" (the agent's on it), "pushed" (the PR's head has moved
// since it was sent and its checks are running), "fixed" (the agent's stopped and hasn't pushed); null once a push's
// results are in, or when not sent.
function sentState(terminal, pr, id, sent) {
  const k = sentKey(pr, id);
  if (!(k in sent)) return rerunning(pr, sent).some((ch) => fixId(pr, ch) === id) ? "pushed" : null;
  if (agents().find((a) => a.address === terminal)?.status === "working") return "working";
  if (sent[k] && pr.sha && pr.sha !== sent[k]) return pr.checks.some((ch) => ch.state === "running") || rabbitReviewing(pr) ? "pushed" : null;
  return "fixed";
}
// Its mark, in the checkbox's place: a yellow spinner, the blue running one, or the sidebar's idle ring.
const sentMark = (t, st) => st === "working"
  ? div().size(14).flex_none().flex().items_center().justify_center().child(svg("mods/workspace-chrome/spinner.svg").size(12)
    .text_color(C(t).gold).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 }))
  : st === "pushed" ? running(t)
  : div().size(14).flex_none().flex().items_center().justify_center().child(div().size(11).rounded_full().border(1.6).border_color(t.idle ?? t.dim));
const SENT_TIP = { working: "Sent: the agent is working on it", fixed: "Sent: fixed, not pushed yet", pushed: "Fix pushed: waiting for checks" };

// The footer: Fix, then the Auto fix checkbox.
function repairsFooter(ctx, fix) {
  const { t, prefs } = ctx;
  return h_flex().px(4).pt(8).gap(10).items_center()
    // Disabled (nothing ticked, nothing to repair, or no chat): dimmed, not just faded.
    .child(button(t, "repairs-fix", h_flex().gap(6).items_center().text_color(fix ? t.foreground : t.dim)
      .child(icon("wrench", fix ? t.foreground : t.dim, 12)).child("Fix Selected"), false, fix).when(!fix, (el) => el.opacity(1)))
    .child(h_flex().id("repairs-auto").gap(6).items_center().cursor_pointer().tooltip("Send new repairs to the agent as they come in; it pushes once the current commit's checks have all reported")
      .on_click((_e, cx) => { prefs.auto = !prefs.auto; cx.notify(); })
      .child(checkbox(t, "repairs-auto-cb", Boolean(prefs.auto), (cx) => { prefs.auto = !prefs.auto; cx.notify(); }))
      .child(div().text_size(12.5).child("Auto fix")));
}

function repairsView(ctx, summary) {
  const { t, state } = ctx;
  const groups = repairGroups(t, ctx);
  if (!groups.length) {
    if (summary) return null;
    const e = load(ctx);
    return !ctx.cwd ? msgLine("No folder", t.muted) : !e ? loadingAll(t)
      : v_flex().flex_none().child(msgLine("Nothing to repair", t.muted)).when(Boolean(ctx.agent?.terminal), (el) => el.child(repairsFooter(ctx, null)));
  }
  const off = (state.off ??= new Set()), exp = (state.exp ??= {});
  const toggle = (ids, on) => (cx) => { for (const id of ids) on ? off.delete(id) : off.add(id); cx.notify(); };
  const tab = chatTab(ctx.agent?.terminal), term = ctx.agent?.terminal, sent = term ? sentOf(term) : {};
  // A sent row's mark (a group's when all its items are sent: the busiest of theirs), else its checkbox.
  const RANKS = { working: 3, pushed: 2, fixed: 1 };
  const markOr = (id, pr, xs, box) => {
    const sts = xs.map((x) => sentState(term, pr, x.id, sent));
    const st = sts.every(Boolean) && sts.reduce((a, b) => (RANKS[b] > RANKS[a] ? b : a));
    return st ? div().id(id).flex_none().tooltip(SENT_TIP[st]).child(sentMark(t, st)) : box;
  };
  // Sends these leaves now; sent by hand counts as sent, so Auto fix doesn't send them again.
  const send = (pr, xs) => sendRepairs(term, tab, xs.map((x) => x.item), xs.map((x) => [sentKey(pr, x.id), pr.sha]));
  // A row's spanner (ghost, at its right end): fixes just that row, ticked or not. Disabled (dimmed, no click)
  // while it's in progress: every item sent and the agent working on it or its push's checks running.
  const spanner = (id, pr, xs) => {
    if (!term) return div();
    const busy = xs.every((x) => ["working", "pushed"].includes(sentState(term, pr, x.id, sent)));
    const el = div().id(id).size(22).flex().flex_none().items_center().justify_center().rounded(5).child(svg(I("wrench")).size(14));
    return stop(busy ? el.text_color(t.dim).opacity(0.5).tooltip("In progress")
      : el.cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Fix this")
        .on_click((_e, cx) => { cx.stop_propagation(); send(pr, xs); cx.notify(); }));
  };
  const many = groups.length > 1;
  const rows = groups.map(({ pr, list }) => v_flex().gap(2)
    .when(many, (el) => el.child(div().px(4).pt(4).text_size(12).text_color(t.dim).child(`#${pr.number} ${pr.title}`)))
    .children(list.map((g) => {
      const ids = leaves(g).map((x) => x.id), n = ids.filter((id) => !off.has(id)).length;
      const on = n === ids.length ? true : n ? "some" : false;
      // Expanded to start in the tab, collapsed in the Summary; each remembers its own.
      const k = `${pr.number}-${g.key}`, ek = `${summary ? "summary" : "tab"}:${k}`, open = Boolean(g.children) && (summary ? exp[ek] === true : exp[ek] !== false);
      return v_flex()
        .child(h_flex().id(`repair-${k}`).h(30).px(4).gap(8).items_center().rounded(6)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { if (g.children) { exp[ek] = !open; cx.notify(); } else goTo(ctx, pr, g.go, cx); })
          .child(markOr(`repair-st-${k}`, pr, leaves(g), checkbox(t, `repair-cb-${k}`, on, toggle(ids, on !== true))))
          .child(g.icon).child(div().flex_1().min_w(0).truncate().child(g.label))
          .when(Boolean(g.children), (el) => el.child(div().flex_none().text_size(12).text_color(t.muted).child(String(g.children.length)))
            .child(icon(open ? "chevron-down" : "chevron-right", t.dim, 12)))
          .child(spanner(`repair-fix-${k}`, pr, leaves(g))))
        .when(open, (el) => el.child(v_flex().pl(8).children(g.children.map((x, i) => h_flex().id(`repair-${k}-${i}`).min_h(28).px(4).gap(8).items_center().rounded(6)
          .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => goTo(ctx, pr, x.go, cx))
          .child(markOr(`repair-st-${k}-${i}`, pr, [x], checkbox(t, `repair-cb-${k}-${i}`, !off.has(x.id), toggle([x.id], off.has(x.id)))))
          .child(x.icon)
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(x.label))
          .child(spanner(`repair-fix-${k}-${i}`, pr, [x]))))));
    })));
  const picked = groups.flatMap(({ pr, list }) => list.flatMap(leaves)
    // A sent item shows its mark, not a checkbox, so it isn't selectable.
    .filter((x) => !off.has(x.id) && !sentState(term, pr, x.id, sent)).map((x) => ({ pr, x })));
  const fix = term && picked.length ? (_e, cx) => {
    sendRepairs(term, tab, picked.map(({ x }) => x.item), picked.map(({ pr, x }) => [sentKey(pr, x.id), pr.sha]));
    cx.notify();
  } : null;
  return v_flex().flex_none().gap(2).children(rows).child(repairsFooter(ctx, fix));
}
const repairs = {
  title: () => "Repairs",
  badge: (ctx) => repairGroups(ctx.t, ctx).reduce((n, g) => n + g.list.length, 0) || null,
  header: (ctx) => (repairGroups(ctx.t, ctx).length ? "Repairs" : null),
  summary: (ctx) => repairsView(ctx, true),
  render: (ctx) => repairsView(ctx, false),
};

const msgLine = (text, color) => div().px(4).py(6).text_size(12.5).text_color(color).child(text);
const none = (t, ctx) => msgLine(ctx.branch ? `No open pull request for ${ctx.branch}` : "No pull request", t.muted);

const register = {
  agentPrs, closePr, forgetAgent, // the archive dialog's (agents-sidebar-agents/archive.js)
  cachedPrs, // changes-shepherdr's scope menu
  threadsOn, threadListItems, // inline comments in changes-shepherdr's diffs and the Files tab
  repairs, // github-pr-repairs' tab and Summary section
  autoFixAll, // agents-sidebar-agents runs it on a timer
  reveal, // shepherdr-chat's attachment buttons
  title: (ctx) => prLabel(ctx),
  header: (ctx) => (prCount(ctx) || ctx.agent?.terminal || (ctx.cwd && !load(ctx)) ? prLabel(ctx) : null),
  summary: (ctx) => {
    const { t } = ctx;
    const back = shared(REOPEN); // a popup's back row: reopen its dropdown
    if (back && back.agent === (ctx.agent?.terminal ?? null) && back.at !== ctx.state.reopened
      && Date.now() - back.at < 5000) { // not an old one, in a panel opened since
      ctx.state.reopened = back.at; // once per hand-off
      ctx.state.open = back.open;
    }
    const e = load(ctx);
    if (!e) return ctx.cwd ? loadingAll(t) : null;
    const loading = loadingRows(t, ctx, e?.prs);
    if (!ctx.agent?.terminal && !e?.prs?.length) return null;
    ctx.showRepo = showRepo(ctx, e?.prs);
    return v_flex()
      .when(Boolean(e?.prs?.length), (el) => el.child(v_flex().gap(16).children(e.prs.map((pr) => summaryRows(t, pr, ctx, e.prs.length > 1)))))
      .children(loading)
      .when(Boolean(ctx.agent?.terminal) && !e?.prs?.length && !loading.length, (el) => el.child(none(t, ctx)).child(actions(t, ctx))); // the PR tab always has them
  },
  render: (ctx) => {
    const { t } = ctx;
    takeGo(ctx);
    const e = load(ctx);
    const msg = (text, color = t.muted) => msgLine(text, color);
    if (!ctx.cwd) return msg("No folder");
    if (!e) return loadingAll(t);
    const loading = loadingRows(t, ctx, e.prs);
    ctx.showRepo = showRepo(ctx, e.prs);
    const limit = limitNote(); // the shown answer is stale until GitHub's rate limit resets: say so
    const body = limit && !e.prs?.length ? msg(limit, t.blocked)
      : e.error && !e.prs ? msg(e.error, t.blocked)
      : !e.prs?.length && !loading.length ? none(t, ctx)
      : tabView(t, e.prs ?? [], ctx, loading);
    // flex_none: the panel's scroll body is a flex column, which would squeeze a tall tab to fit instead of scrolling it.
    scrollJump(ctx, e.prs ?? [], Boolean(limit && e.prs?.length));
    return v_flex().flex_none().gap(4).when(Boolean(limit && e.prs?.length), (el) => el.child(measured(ctx.state, "limit", msg(limit, t.blocked)))).child(body).when(Boolean(ctx.agent?.terminal), (el) => el.child(actions(t, ctx)));
  },
};
(globalThis.contextPanel ??= {})[MOD] = register;

export default class GithubPr extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.variant = p.variant ?? null;
    if (this.variant === "attach") this.initAttach(p, cx);
    if (this.variant === "popup") {
      this.index = p.index ?? 0;
      this.items = p.items; // a reply is added to its thread here, before the refetch
      this.replies = {};
    }
  }

  render() {
    const t = theme();
    if (this.variant === "attach") return this.attachDialog(t);
    if (this.variant === "popup") return this.popup(t);
    if (this.variant === "pr-menu") return this.prMenu(t);
    return div();
  }

  // The PR's GitHub button's right-click menu.
  prMenu(t) {
    const p = props() ?? {};
    const item = (id, label, act) => h_flex().id(id).h(30).px(10).rounded(6).items_center().flex_none().cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { closeOverlay(p.overlay); act(cx); }).child(label);
    return v_flex().size_full().p(4).gap(2).text_size(13).bg(t.popover).text_color(t.foreground)
      .child(item("pr-open", "Open in default browser", (cx) => cx.open_url(p.url)))
      .child(item("pr-link", "Copy link", () => copyLink(p.label, p.url)))
      .child(item("pr-url", "Copy URL", (cx) => cx.write_to_clipboard(p.url)));
  }

  // The attach dialog: a repo (the space's to start with), then its open PRs; picking one attaches it to the agent.
  initAttach(p, cx) {
    this.repos = null; // ["owner/name"], once listed
    this.repo = null;
    this.prs = null; // the repo's open PRs, once listed
    this.error = null;
    this.repoFilter = InputState.new({ placeholder: "Filter repositories" });
    this.repoFilter.on("change", (_e, cx) => cx.notify());
    this.prFilter = InputState.new({ placeholder: "Filter pull requests" });
    this.prFilter.on("change", (_e, cx) => cx.notify());
    if (checking()) return;
    cx.spawn(async (cx) => {
      let repo = null;
      for (const folder of p.folders ?? []) if (!repo) repo = await repoOf(folder);
      if (!this.repo) this.pickRepo(repo, cx);
      try { this.repos = await listRepos(); } catch (e) { this.repos = []; this.error ??= String(e?.message ?? e); }
      if (repo && !this.repos.includes(repo)) this.repos.unshift(repo);
      if (!this.repo && this.repos[0]) this.pickRepo(this.repos[0], cx);
      cx.notify();
    });
  }

  pickRepo(repo, cx) {
    if (!repo) return;
    this.repo = repo;
    this.prs = null;
    this.error = null;
    this.repoOpen = false;
    cx.spawn(async (cx) => {
      try {
        const prs = await openPrs(repo);
        if (this.repo === repo) this.prs = prs;
      } catch (e) {
        if (this.repo === repo) { this.prs = []; this.error = String(e?.message ?? e); }
      }
      cx.notify();
    });
    cx.notify();
  }

  attachDialog(t) {
    const p = props();
    const field = (state) => Input.new(state).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12.5);
    const rf = this.repoFilter.value().toLowerCase(), pf = this.prFilter.value().toLowerCase();
    const repos = (this.repos ?? []).filter((r) => r.toLowerCase().includes(rf));
    const prs = (this.prs ?? []).filter((pr) => `#${pr.number} ${pr.title} ${pr.author?.login} ${pr.headRefName}`.toLowerCase().includes(pf));
    const picker = Popover.new("attach-repo").anchor("top_left").open(Boolean(this.repoOpen))
      .on_open_change((open, cx) => { this.repoOpen = open; if (open) this.repoFilter.focus(); cx.notify(); })
      .trigger(h_flex().id("attach-repo-trigger").h(30).px(8).gap(8).items_center().rounded(6).border_1().border_color(t.input)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .child(icon("git-merge", t.muted)).child(div().flex_1().min_w(0).truncate().child(this.repo ?? "Choose a repository"))
        .child(icon("chevron-down", t.dim, 12)))
      .content(div().pt(4).child(v_flex().w(452).p(6).gap(4).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_lg()
        .text_size(13).text_color(t.foreground)
        .child(field(this.repoFilter))
        .child(v_flex().id("attach-repos").max_h(260).overflow_y_scrollbar()
          .when(!this.repos, (el) => el.child(note(t, "Loading repositories…")))
          .children(repos.map((r, i) => entry(t, `repo-${i}`, (_e, cx) => this.pickRepo(r, cx))
            .when(r === this.repo, (el) => el.bg(t.selected)).child(div().flex_1().min_w(0).truncate().child(r)))))));
    const list = !this.repo ? note(t, this.repos ? "Choose a repository" : "Loading…")
      : !this.prs ? note(t, "Loading pull requests…")
      : !prs.length ? note(t, this.prs.length ? "No pull requests match" : `No open pull requests in ${this.repo}`)
      : v_flex().gap(1).children(prs.map((pr) => {
        const shown = (p.shown ?? []).includes(pr.url);
        return entry(t, `pr-${pr.number}`, shown || this.busy ? null : (_e, cx) => {
          this.busy = true;
          cx.spawn(async (cx) => {
            try {
              await setLink(p.terminal, pr.url, true);
              closeOverlay(p.overlay);
            } catch (e) {
              this.error = String(e?.message ?? e);
            }
            this.busy = false;
            cx.notify();
          });
          cx.notify();
        })
          .child(icon("git-pull-request", pr.isDraft ? t.dim : C(t).green))
          .child(v_flex().flex_1().min_w(0).py(4)
            .child(h_flex().gap(6).child(div().flex_none().text_color(t.dim).child(`#${pr.number}`))
              .child(div().min_w(0).truncate().text_color(shown ? t.dim : t.foreground).child(pr.title)))
            .child(div().truncate().text_size(11.5).text_color(t.dim).child(`${pr.author?.login ?? "ghost"} · ${pr.headRefName}`)))
          .when(shown, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child("Shown")));
      }));
    return v_flex().id("attach").size_full().bg(t.popover).text_color(t.foreground).text_size(13)
      .child(v_flex().px(18).pt(16).pb(10).gap(3).flex_none()
        .child(div().text_size(15).child("Attach a pull request"))
        .child(div().text_size(12).text_color(t.muted).child("It shows in this agent's panel, whatever its branch.")))
      .child(v_flex().px(14).gap(8).flex_none().child(picker).child(field(this.prFilter)))
      .child(div().id("attach-prs").flex_1().min_h(0).mx(10).mt(6).overflow_y_scrollbar().child(list))
      .when(Boolean(this.error), (el) => el.child(div().px(18).pt(6).text_size(12).text_color(t.blocked).child(this.error)))
      .child(h_flex().px(18).py(12).flex_none().justify_end().border_t_1().border_color(t.border)
        .child(div().id("attach-cancel").h(28).px(12).flex().items_center().rounded(7).text_size(12.8).cursor_pointer()
          .border_1().border_color(t.border).hover((s) => s.bg(t.hover)).on_click(() => closeOverlay(p.overlay)).child("Cancel")));
  }

  // A thread or review opened from a dropdown: a back row to it, the chevrons to step through its list, then the
  // thread or review. Each one starts scrolled to the top.
  popup(t) {
    const p = props();
    const n = this.items.length, i = this.index;
    const step = (to, name, label) => div().id(`popup-${name}`).size(22).flex().flex_none().items_center().justify_center()
      .rounded(5).tooltip(label).when(to >= 0 && to < n, (el) => el.cursor_pointer().text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { this.index = to; cx.notify(); }))
      .when(!(to >= 0 && to < n), (el) => el.text_color(t.border))
      .child(svg(I(name)).size(13));
    const back = () => { setShared(REOPEN, { ...p.back, at: Date.now() }); closeOverlay(p.overlay); };
    return v_flex().id(`popup-${i}`).size_full().p(4).bg(t.popover).text_color(t.foreground).text_size(13).overflow_y_scrollbar()
      .child(h_flex().gap(2).items_center()
        .child(entry(t, "popup-back", back)
          .flex_1().min_w(0).child(icon("chevron-left", t.dim, 12)).child(div().flex_1().truncate().text_color(t.muted).child(p.back.title ?? "Back")))
        .when(n > 1, (el) => el.child(div().flex_none().px(4).text_size(11.5).text_color(t.dim).child(`${i + 1} of ${n}`))
          .child(step(i - 1, "chevron-left", "Previous")).child(step(i + 1, "chevron-right", "Next"))))
      .child(p.kind === "review" ? reviewBody(t, this.items[i], `pop-${i}`, false, p.prUrl && { agent: p.back?.agent, pr: { url: p.prUrl }, store: this.replies, close: () => closeOverlay(p.overlay) })
        : threadBody(t, this.items[i], `pop-${i}`, p.pr && { store: this.replies, pr: p.pr, agent: p.back?.agent, close: () => closeOverlay(p.overlay) }));
  }
}
