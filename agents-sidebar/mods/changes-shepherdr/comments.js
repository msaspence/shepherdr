// Comments on a file's lines, written in the Changes diff or the Files tab (files.js, through the registry).
// Each is kept on its file (FILE_COMMENTS, by absolute path) and drawn under its last line in both views until it's
// resolved; it's also queued for the tab's chat (COMMENTS), which sends it with the next prompt.
// On its file: { id, start, end, old, text, at, sent, resolved, replies }; `replies`: the agent's answers [{ key, text, at }]
// (shepherdr-chat's syncReplies, from <comment-reply> tags in its answers), drawn under the comment as its thread; `start` and `end` null: on the whole file. `sent`: the chat has sent it in a prompt (marked by
// shepherdr-chat). `old` marks the file's lines before the change (a diff's
// removed side). A new-side comment follows its file's edits (anchor.js: `anchor`, `outdated`, moved by reanchor);
// an old-side one keeps its numbers, as the side it's on doesn't change under the agent.
// For the chat: { id, path, start, end, old, text }, `path` under the agent's folder when it's inside it.
// Rows of the views' virtual lists can't have handlers, so the form's and cards' buttons sit at fixed places from
// their right end and a click is matched by where it was (formHit, actionHit).
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextareaState } from "gpui-base";
import { panes, readTextFile, settings, setShared, shared } from "herdr";
import { relocate } from "./anchor.js";

export const COMMENTS = "chat.comments"; // tab -> [comment]
const FILE_COMMENTS = "agents-sidebar.file-comments"; // absolute path -> [comment]
const SHOW_RESOLVED = "agents-sidebar.file-comments-resolved"; // true: resolved comments show too

// `abs` under `cwd` as a relative path, else as it is.
export const relTo = (abs, cwd) => (cwd && abs.startsWith(`${cwd}/`) ? abs.slice(cwd.length + 1) : abs);

export const lineSpan = (start, end) => (start === end ? `${start}` : `${start}-${end}`);

export function addComment(tab, c) {
  const all = shared(COMMENTS) ?? {};
  const live = new Set(panes().map((p) => p.tab));
  const kept = Object.fromEntries(Object.entries(all).filter(([k]) => live.has(k)));
  setShared(COMMENTS, { ...kept, [tab]: [...(all[tab] ?? []), { id: newId(), ...c }] });
}

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

// A new comment on `abs`: kept on the file and queued for the tab's chat. `submit`: the chat sends it straight away
// (the form's Fix), with whatever else is queued or typed.
export function submitComment(tab, abs, cwd, { start, end, old, text }, submit = false) {
  const id = newId(), all = shared(FILE_COMMENTS) ?? {};
  setShared(FILE_COMMENTS, { ...all, [abs]: [...(all[abs] ?? []), { id, start, end, old, text, at: Date.now(), resolved: false }] });
  addComment(tab, { id, path: relTo(abs, cwd), start, end, old, text, ...(submit ? { submit: true } : {}) });
}

// A reply to a sent comment: on its thread (`mine`; `sent` once the chat sends it) and queued for the tab's chat
// with the comment's id (`replyTo`), so the agent answers it in the same thread.
export function replyComment(tab, abs, cwd, c, text) {
  const id = newId(), all = shared(FILE_COMMENTS) ?? {};
  setShared(FILE_COMMENTS, { ...all, [abs]: (all[abs] ?? []).map((x) => (x.id === c.id
    ? { ...x, replies: [...(x.replies ?? []), { id, key: id, text, at: Date.now(), mine: true }] } : x)) });
  addComment(tab, { id, replyTo: c.id, path: relTo(abs, cwd), start: c.start, end: c.end, old: c.old, text });
}

// Moves `abs`'s comments with its edits; `text`: the file now. Unsent copies in the chats' queues move too, so the
// agent is told the lines as they are. Sets shared state only when something moved, so a render may call it.
export function reanchor(abs, text) {
  const all = shared(FILE_COMMENTS) ?? {}, list = all[abs];
  if (!list?.length || text == null) return;
  const lines = text.replace(/\n$/, "").split("\n"), moved = new Map();
  const next = list.map((c) => {
    const r = !c.old && relocate(c, lines);
    if (!r) return c;
    if (r.start != null) moved.set(c.id, r);
    return { ...c, ...r };
  });
  if (next.every((c, i) => c === list[i])) return;
  setShared(FILE_COMMENTS, { ...all, [abs]: next });
  if (!moved.size) return;
  const queued = shared(COMMENTS) ?? {};
  setShared(COMMENTS, Object.fromEntries(Object.entries(queued).map(([tab, l]) => [tab, l.map((q) => {
    const r = moved.get(q.replyTo ?? q.id);
    return r ? { ...q, start: r.start, end: r.end } : q;
  })])));
}

// Every commented file under `root`, read from disk and reanchored (the Changes tab's refresh).
export async function reanchorUnder(root) {
  for (const abs of Object.keys(shared(FILE_COMMENTS) ?? {})) {
    if (abs.startsWith(`${root}/`)) reanchor(abs, await readTextFile(abs).catch(() => null));
  }
}

export const showResolved = () => Boolean(shared(SHOW_RESOLVED));
// Resolved comments show in the diffs as one line (collapsedCard) while the switch is off, in full while it's on; a
// click flips one against the switch (`flipped`, ids, until the switch changes or the app restarts).
const flipped = new Set();
export const collapsed = (c) => Boolean(c.resolved) && showResolved() === flipped.has(c.id);
export const toggleShowResolved = () => { flipped.clear(); setShared(SHOW_RESOLVED, !showResolved()); };

// The file's comments: all of them (the diffs draw resolved ones collapsed), or (shown: true) the ones the comment
// navigator stops at.
export function fileComments(abs, { shown = false } = {}) {
  const list = (shared(FILE_COMMENTS) ?? {})[abs] ?? [];
  return shown && !showResolved() ? list.filter((c) => !c.resolved) : list;
}

export function toggleResolved(abs, id) {
  const all = shared(FILE_COMMENTS) ?? {};
  setShared(FILE_COMMENTS, { ...all, [abs]: (all[abs] ?? []).map((c) => (c.id === id ? { ...c, resolved: !c.resolved } : c)) });
}

// Until the chat sends it (it then marks it `sent`), a comment can only be removed: from its file and the chat's queue.
export function removeComment(abs, id) {
  const all = shared(FILE_COMMENTS) ?? {}, queued = shared(COMMENTS) ?? {};
  setShared(FILE_COMMENTS, { ...all, [abs]: (all[abs] ?? []).filter((c) => c.id !== id) });
  setShared(COMMENTS, Object.fromEntries(Object.entries(queued).map(([tab, list]) => [tab, list.filter((c) => c.id !== id)])));
}

// The comment's field, kept by the view: a textarea, one row to start, growing with its text up to TA_MAX rows. Enter
// with text calls `done(text, cx)`; Shift+Enter is the textarea's own newline. `changed(cx)`: its text changed (the rows re-measure).
export function commentDraft(placeholder, done, changed) {
  const ta = TextareaState.new({ placeholder, rows: 1 });
  ta.set_auto_grow(1, TA_MAX); // a view that sizes rows from what's drawn (Files) takes its height from this
  ta.on("submit", (e, cx) => {
    if (e.shift) return;
    const text = ta.value().trim();
    if (text) done(text, cx);
  });
  ta.on("change", (_e, cx) => changed?.(cx));
  return ta;
}

const PAD = 10, INNER = 12; // a card's margin in its row, and its own padding: buttons end PAD + INNER from the right
const GAP = 6, BTN_H = 26; // sized like github-pr's small buttons (Create New)
// A button's width from its label (12px text, about 6.4px a letter and 3px a space, and 9px padding a side), so a
// click can be placed without layout.
const btnW = (label) => Math.ceil(label.replace(/ /g, "").length * 6.4 + (label.split(" ").length - 1) * 3) + 18;
// The form's buttons, left to right: [hit, label, icon]. Fix (send and submit in one click) only for a new comment
// (`send` "Send to chat"; "Save" while editing one, "Reply" on a comment's thread).
const formBtnList = (send) => [["cancel", "Cancel"], ...(send === "Send to chat" ? [["fix", "Fix", "wrench"]] : []),
  ["send", send, send === "Save" ? null : "message"]];
const BTN_ICON = 12, BTN_ICON_GAP = 5;
// A form button's width: its label's, and its icon's with the gap.
const formBtnW = ([, label, icon]) => btnW(label) + (icon ? BTN_ICON + BTN_ICON_GAP : 0);
const TA_LINE = 22, TA_PAD = 7, TA_MAX = 8; // the textarea: its rows' height, padding, and most rows before it scrolls
const font = (el) => el.font_family(settings().ui_font ?? "Geist").text_size(12.5); // the app's font, not the code's
const button = (t, label, primary, icon = null) => h_flex().w(btnW(label) + (icon ? BTN_ICON + BTN_ICON_GAP : 0)).h(BTN_H).flex_none()
  .gap(BTN_ICON_GAP).items_center().justify_center().rounded(6)
  .cursor_pointer().text_size(12).border_1()
  .when(primary, (e) => e.bg(t.foreground).border_color(t.foreground).text_color(t.background))
  .when(!primary, (e) => e.border_color(t.border).text_color(t.foreground))
  .when(Boolean(icon), (e) => e.child(svg(ICON(icon)).size(BTN_ICON).flex_none())).child(label);
// The Changes diff's comment rows carry its change bar, in the accent color (`bar`); `ml` keeps a sideways-scrolled
// card on screen while the bar stays with the line numbers.
// `inner`: the row's padded box, holding the card. `h` null: as tall as the card (the view measures the row).
const row = (t, h, w, ml, bar, inner) => h_flex().when(h != null, (e) => e.h(h).items_start()).when(h == null, (e) => e.items_stretch())
  .w_full().flex_none()
  .when(bar, (e) => e.child(div().w(3).when(h != null, (e) => e.h_full()).ml(2).flex_none().bg(t.accent)))
  .child(inner.when(h != null, (e) => e.h_full()).w(bar ? w - 5 : w).flex_none().ml(ml).px(PAD));

// Its text's lines at width `w`, roughly (a row's height must be known before it's drawn).
const textLines = (text, w) => text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil((l.length * 6.8) / Math.max(80, w - 2 * (PAD + INNER) - 16))), 0);

// The form's two rows (drawn as one card; a list row's click says which): the textarea, then where and the buttons.
// `joined`: a reply's form, the bottom of the comment's card (commentCard `open`): under a rule (8 above, 8 under),
// in the card's border, and 4 under it as the card has. `textH`: the text's measured height (formTextProbe), else a
// guess from its length.
const JOIN_TOP = 8 + 1 + 8;
export function formHeights(input, w, joined = false, textH = null) {
  const rows = Math.min(TA_MAX, textH != null ? Math.max(1, Math.round(textH / TA_LINE)) : textLines(input?.value() ?? "", w));
  return { top: (joined ? JOIN_TOP : 6 + 1 + 10) + rows * TA_LINE + 2 * TA_PAD, buttons: 8 + BTN_H + 10 + 1 + (joined ? 4 : 6) };
}

// The textarea's text as a plain block at its width, for a view to measure off its list (rows there can't take
// handlers): its height, as formHeights' `textH`, sizes the form. 4px narrower than the textarea's text, so it wraps
// a little early rather than late (the textarea would scroll its first line away). A space keeps a last empty line.
export function formTextProbe(input, w, bar = false) {
  const v = input?.value() ?? "";
  return font(div().w((bar ? w - 5 : w) - 2 * PAD - 2 * INNER - 2 - 2 - 16 - 4).whitespace_normal().line_height(`${TA_LINE}px`))
    .child(v === "" || v.endsWith("\n") ? `${v} ` : v);
}

// The form under picked lines. `w`: the rows' width on screen; `ml`: their left offset; `bar`: see `row`. `textH`: see
// formHeights; without it the textarea grows by itself, for a view that sizes rows from what's drawn.
export function commentForm(t, { input, w, ml = 0, bar = false, joined = false, textH = null }) {
  const taH = textH == null ? null : formHeights(input, w, joined, textH).top - (joined ? JOIN_TOP : 6 + 1 + 10);
  const field = Textarea.new(input).w_full().flex_none().when(taH != null, (e) => e.h(taH)).px(8).py(TA_PAD).rounded(6)
    .border_1().border_color(t.input).bg(t.background);
  return joined
    ? row(t, null, w, ml, bar, div().child(font(v_flex().w_full().px(INNER).border_l_1().border_r_1().border_color(t.border).bg(t.chrome))
      .child(v_flex().w_full().mt(8).pt(8).border_t_1().border_color(t.border).child(field))))
    : row(t, null, w, ml, bar, div().pt(6).child(font(v_flex().w_full().px(INNER).pt(10).rounded_t(8)
      .border_t_1().border_l_1().border_r_1().border_color(t.accent).bg(t.chrome)).child(field)));
}

// `send`: the primary button's label (Save while editing a comment, Reply on a thread).
export function commentFormButtons(t, { where, input, w, ml = 0, bar = false, send = "Send to chat", joined = false }) {
  return row(t, formHeights(input, w, joined).buttons, w, ml, bar, div().pb(joined ? 4 : 6).child(font(h_flex().size_full().px(INNER).pt(8).pb(10).gap(GAP)
    .items_start().rounded_b(8).border_b_1().border_l_1().border_r_1().border_color(joined ? t.border : t.accent).bg(t.chrome))
    // pl: the textarea's border and padding, so this starts where its text does.
    .child(div().flex_1().min_w(0).h(BTN_H).pl(9).flex().items_center().truncate().text_size(11.5).text_color(t.muted).child(where))
    .children(formBtnList(send).map(([hit, label, icon]) => button(t, label, hit === "send", icon)))));
}

// Which of the form's buttons `x` (from the row's left) is on: "send", "fix", "cancel" or null. `send`: its label, as drawn.
export function formHit(x, w, send = "Send to chat") {
  let right = w - PAD - INNER;
  for (const b of formBtnList(send).reverse()) {
    if (x >= right - formBtnW(b) && x <= right) return b[0];
    right -= formBtnW(b) + GAP;
  }
  return null;
}

const HEAD_H = 24, LINE_H = 20, ICON_GAP = 4; // LINE_H: pinned on the text, so the card's height matches it
const ICONS_W = 2 * HEAD_H + ICON_GAP; // an unsent comment's pencil and trash can
const resolveLabel = (c) => (c.resolved ? "Unresolve" : "Resolve");
const canReply = (c) => c.sent && !c.resolved; // a Reply button left of Resolve
const ago = (at) => {
  const s = (Date.now() - at) / 1000;
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
const REPLY_HEAD = 18; // a reply's "You / Agent · when" line
// A reply under the comment: 4 (gap) + 4 (margin: 8 over its rule) + 1 (the rule) + 8 (under it) + its head + 2 + its text.
const replyHeight = (r, w) => 4 + 4 + 1 + 8 + REPLY_HEAD + 2 + textLines(r.text, w) * LINE_H;
// A sent comment's Reply and Resolve, in a row at the card's bottom right: 4 (gap) + 4 (margin) + the buttons.
const FOOT_H = 4 + 4 + HEAD_H;
// The card's height, roughly: cards are drawn at their own height (the views measure them); this places a click
// (actionHit) when the view has no measured height.
export const cardHeight = (c, w) => 8 + 8 + 12 + 2 + HEAD_H + 4 + textLines(c.text, w) * LINE_H
  + (c.replies ?? []).reduce((n, r) => n + replyHeight(r, w), 0) + (c.sent ? FOOT_H : 0);
const ICON = (name) => `mods/changes-shepherdr/${name}.svg`;

// A kept comment, under its last line: its lines, when, its text, and its actions: a pencil (edit) and a trash can
// (remove) in its header until the chat has sent it, then Reply (while unresolved) and Resolve / Unresolve at its
// bottom right. Its thread between: the agent's replies and yours, each under a rule with even space around it.
const iconBtn = (t, name) => div().w(HEAD_H).h(HEAD_H).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
  .bg(t.raised).text_color(t.muted).child(svg(ICON(name)).size(13));
// `open`: a reply's form is under it (commentForm `joined`): no bottom edge or buttons, the form closes the card.
export function commentCard(t, c, { w, ml = 0, bar = false, open = false }) {
  if (collapsed(c) && !open) return collapsedCard(t, c, { w, ml, bar });
  const textBtn = (label) => div().w(btnW(label)).h(HEAD_H).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
    .bg(t.raised).text_size(12).text_color(t.foreground).child(label);
  const icons = h_flex().w(ICONS_W).flex_none().gap(ICON_GAP).justify_end().child(iconBtn(t, "pencil")).child(iconBtn(t, "trash"));
  return row(t, null, w, ml, bar, div().pt(4).when(!open, (e) => e.pb(4))
    .child(font(v_flex().w_full().overflow_hidden().px(INNER).pt(8).gap(4).border_color(t.border).bg(t.chrome)
      .when(open, (e) => e.rounded_t(8).border_t_1().border_l_1().border_r_1())
      .when(!open, (e) => e.pb(12).rounded(8).border_1()))
      .child(h_flex().h(HEAD_H).flex_none().gap(8).items_center().text_size(11.5)
        .child(svg(ICON("message")).size(12).flex_none().text_color(c.resolved ? t.dim : t.accent))
        .child(div().flex_none().text_color(t.muted).child(linesLabel(c)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`${c.at ? ago(c.at) : ""}${!c.sent ? " · not sent yet" : c.resolved ? " · Resolved" : ""}`))
        .when(!c.sent, (e) => e.child(icons)))
      .child(div().w_full().flex_none().whitespace_normal().line_height(`${LINE_H}px`).text_color(c.resolved ? t.dim : t.foreground).child(c.text))
      .children((c.replies ?? []).map((r) => v_flex().w_full().flex_none().mt(4).pt(8).gap(2).border_t_1().border_color(t.border)
        .child(h_flex().h(REPLY_HEAD).flex_none().gap(6).items_center().text_size(11.5).text_color(t.dim)
          .child(svg(ICON("message")).size(11).flex_none())
          .child(`${r.mine ? "You" : "Agent"}${r.at ? ` · ${ago(r.at)}` : ""}${r.mine && !r.sent ? " · not sent yet" : ""}`))
        .child(div().w_full().flex_none().whitespace_normal().line_height(`${LINE_H}px`).text_color(c.resolved ? t.dim : t.foreground).child(r.text))))
      .when(Boolean(c.sent) && !open, (e) => e.child(h_flex().w_full().h(HEAD_H).mt(4).flex_none().gap(ICON_GAP).justify_end()
        .when(canReply(c), (e) => e.child(textBtn("Reply"))).child(textBtn(resolveLabel(c)))))));
}

// `label`: a comment kept off a file says where it is itself (project-board's comments on a task's lines).
const linesLabel = (c) => c.label ? c.label : c.start == null ? "Whole file"
  : `${c.end !== c.start ? "Lines" : "Line"} ${lineSpan(c.start, c.end)}${c.old ? " (before the change)" : ""}${c.outdated ? " (outdated)" : ""}`;

// A resolved comment collapsed: one line, its lines, its first line of text, how many replies; a click opens it.
function collapsedCard(t, c, { w, ml, bar }) {
  const n = c.replies?.length ?? 0;
  return row(t, null, w, ml, bar, div().py(4).child(font(h_flex().w_full().h(HEAD_H + 8).px(INNER).gap(8).items_center()
    .rounded(8).border_1().border_color(t.border).bg(t.chrome).cursor_pointer().text_size(11.5).text_color(t.dim))
    .child(svg(ICON("message")).size(12).flex_none().text_color(t.dim))
    .child(div().flex_none().text_color(t.muted).child(linesLabel(c)))
    .child(div().flex_1().min_w(0).truncate().child(c.text.split("\n")[0]))
    .child(div().flex_none().child(`Resolved${n ? ` · ${n} ${n === 1 ? "reply" : "replies"}` : ""}`))
    .child(svg(ICON("chevrons-up-down")).size(12).flex_none().text_color(t.dim))));
}

// A PR review thread (github-pr's) as a comment, for collapsed, collapsedCard and cardAction.
export const threadComment = (th) => ({ id: `gh:${th.id}`, start: th.start ?? th.line, end: th.line, old: th.side === "LEFT",
  resolved: th.resolved, text: th.comments[0]?.snippet ?? "", replies: th.comments.slice(1) });
// A PR thread's list rows (github-pr's threadListItems): resolved, it collapses as a resolved comment does: one line
// (a click opens it) while collapsed, and a click on its header collapses it again.
export function prThreadItems(gh, store, pr, th, opts) {
  const c = threadComment(th), toggle = (cx) => { cardAction(null, c, "toggle"); cx.notify(); };
  if (collapsed(c)) return [{ key: `g${th.id}`, el: (t) => collapsedCard(t, c, { w: opts.w, ml: opts.ml ?? 0, bar: false }), click: toggle }];
  return gh.threadListItems(store, pr, th, { ...opts, onHead: th.resolved ? toggle : null });
}

// Which of a card's actions `x` is on: "edit", "remove" (its header's right end), "reply", "resolve" (its bottom right),
// "toggle" (a resolved one: collapsed, anywhere; open, its header) or null. `y` (from the row's top, when the view
// knows it) must be on that row of buttons too; `h`: the row's measured height. Without `y`, a click on an open
// resolved one off its buttons collapses it.
export function actionHit(c, x, w, y, h = cardHeight(c, w)) {
  if (collapsed(c)) return "toggle";
  const right = w - PAD - INNER, toggle = c.resolved ? "toggle" : null, head = 4 + 1 + 8;
  // The buttons' top: the header's (row padding 4, border 1, card padding 8), or the footer's (from the bottom: 4, 1, 12).
  const top = c.sent ? h - 4 - 1 - 12 - HEAD_H : head;
  if (y != null && (y < top || y > top + HEAD_H)) return y >= head && y <= head + HEAD_H ? toggle : null;
  if (c.sent) {
    const rw = btnW(resolveLabel(c)), replyRight = right - rw - ICON_GAP;
    if (x >= right - rw && x <= right) return "resolve";
    return canReply(c) && x >= replyRight - btnW("Reply") && x < replyRight ? "reply" : y == null ? toggle : null;
  }
  if (x >= right - HEAD_H && x <= right) return "remove";
  if (x >= right - 2 * HEAD_H - ICON_GAP && x < right - HEAD_H - ICON_GAP) return "edit";
  return null;
}

// A card's action clicked, but "edit" and "reply" (the view opens the form on it): remove it, flip its resolved state,
// or open / collapse a resolved one.
export function cardAction(abs, c, which) {
  if (which === "toggle") { if (!flipped.delete(c.id)) flipped.add(c.id); }
  else if (which === "resolve") toggleResolved(abs, c.id);
  else if (which === "remove") removeComment(abs, c.id);
}

// An unsent comment's new text: on its file and in the chat's queue.
export function updateComment(abs, id, text) {
  const all = shared(FILE_COMMENTS) ?? {}, queued = shared(COMMENTS) ?? {};
  setShared(FILE_COMMENTS, { ...all, [abs]: (all[abs] ?? []).map((c) => (c.id === id ? { ...c, text } : c)) });
  setShared(COMMENTS, Object.fromEntries(Object.entries(queued).map(([tab, list]) => [tab, list.map((c) => (c.id === id ? { ...c, text } : c))])));
}

// The views' header switch: "Expand resolved (n)" / "Collapse resolved" (showResolved), or null when the file has none resolved.
// `more`: the file's resolved PR threads.
export function resolvedToggle(t, abs, id, more = 0) {
  const n = fileComments(abs).filter((c) => c.resolved).length + more;
  if (!n) return null;
  return div().id(id).flex_none().px(8).h(24).flex().items_center().rounded(6).cursor_pointer().text_size(11.5).text_color(t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => { toggleShowResolved(); cx.notify(); })
    .child(showResolved() ? "Collapse resolved" : `Expand resolved (${n})`);
}

// Assertions for `herdr-app check` (main.js calls this).
export function checkComments() {
  const sw = btnW("Send to chat") + BTN_ICON + BTN_ICON_GAP;
  if (formHit(400 - 22 - 10, 400) !== "send" || formHit(400 - 22 - sw - GAP - 10, 400) !== "fix"
    || formHit(400 - 22 - sw - GAP - btnW("Fix") - BTN_ICON - BTN_ICON_GAP - GAP - 10, 400) !== "cancel" || formHit(100, 400) !== null
    || formHit(400 - 22 - btnW("Save") - GAP - 4, 400, "Save") !== "cancel" || formHit(400 - 22 - 4, 400, "Save") !== "send"
    || formHit(400 - 22 - 4, 400, "Reply") !== "send" || formHit(400 - 22 - btnW("Reply") - BTN_ICON - BTN_ICON_GAP - GAP - 4, 400, "Reply") !== "cancel")
    throw new Error("formHit");
  if (actionHit({ sent: true, text: "x" }, 400 - 30, 400) !== "resolve" || actionHit({ sent: true, text: "x" }, 100, 400) || actionHit({ text: "x" }, 400 - 30, 400) !== "remove"
    || actionHit({ text: "x" }, 400 - 22 - 24 - 4 - 10, 400) !== "edit" || actionHit({ text: "x" }, 400 - 22 - 26, 400)
    || actionHit({ sent: true, text: "x" }, 290, 400) !== "reply" || actionHit({ sent: true, resolved: true, text: "x" }, 290, 400) !== "toggle"
    || actionHit({ sent: true, text: "x" }, 400 - 30, 400, 20) || actionHit({ sent: true, text: "x" }, 400 - 30, 400, cardHeight({ sent: true, text: "x" }, 400) - 25) !== "resolve"
    || actionHit({ text: "x" }, 400 - 30, 400, 20) !== "remove") throw new Error("actionHit");
  if (textLines("a\nb", 400) !== 2 || textLines("x".repeat(200), 400) < 3) throw new Error("textLines");
  // A resolved PR thread: one collapsed row while the switch is off (else github-pr's rows, its header collapsing it).
  const gh = { threadListItems: (_s, _p, _th, o) => [{ key: "x", onHead: o.onHead }] };
  const th = (resolved) => ({ id: "chk", resolved, line: 3, comments: [{ snippet: "a" }, { snippet: "b" }] });
  const [r] = prThreadItems(gh, {}, {}, th(true), { w: 400 }), [u] = prThreadItems(gh, {}, {}, th(false), { w: 400 });
  if (r.key !== (showResolved() ? "x" : "gchk") || (r.key === "x" && !r.onHead) || u.key !== "x" || u.onHead) throw new Error("prThreadItems");
}
