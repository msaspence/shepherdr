// Comments on a file's lines, written in the Changes diff or the Files tab (files.js, through the registry).
// Each is kept on its file (FILE_COMMENTS, by absolute path) and drawn under its last line in both views until it's
// resolved; it's also queued for the tab's chat (COMMENTS), which sends it with the next prompt.
// On its file: { id, start, end, old, text, at, sent, resolved }; `start` and `end` null: on the whole file. `sent`: the chat has sent it in a prompt (marked by
// shepherdr-chat). `old` marks the file's lines before the change (a diff's
// removed side). Line numbers are kept as written, so later edits above a comment can shift it.
// For the chat: { id, path, start, end, old, text }, `path` under the agent's folder when it's inside it.
// Rows of the views' virtual lists can't have handlers, so the form's and cards' buttons sit at fixed places from
// their right end and a click is matched by where it was (formHit, actionHit).
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextareaState } from "gpui-base";
import { panes, settings, setShared, shared } from "herdr";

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

export const showResolved = () => Boolean(shared(SHOW_RESOLVED));
export const toggleShowResolved = () => setShared(SHOW_RESOLVED, !showResolved());

// The file's comments: all of them, or (shown: true) the ones to draw.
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

// The comment's field, kept by the view: a textarea, one row to start, growing with its text (formHeights). Enter
// with text calls `done(text, cx)`; Shift+Enter is the textarea's own newline. `changed(cx)`: its text changed (the rows re-measure).
export function commentDraft(placeholder, done, changed) {
  const ta = TextareaState.new({ placeholder, rows: 1 });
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
// The form's buttons, left to right: [hit, label, icon]. Fix (send and submit in one click) only for a new comment.
const formBtnList = (send) => [["cancel", "Cancel"], ...(send === "Save" ? [] : [["fix", "Fix", "wrench"]]),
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
// `inner`: the row's padded box, holding the card.
const row = (t, h, w, ml, bar, inner) => h_flex().h(h).w_full().flex_none().items_start()
  .when(bar, (e) => e.child(div().w(3).h_full().ml(2).flex_none().bg(t.accent)))
  .child(inner.h_full().w(bar ? w - 5 : w).flex_none().ml(ml).px(PAD));

// Its text's lines at width `w`, roughly (a row's height must be known before it's drawn).
const textLines = (text, w) => text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil((l.length * 6.8) / Math.max(80, w - 2 * (PAD + INNER) - 16))), 0);

// The form's two rows (drawn as one card; a list row's click says which): the textarea, then where and the buttons.
export function formHeights(input, w) {
  const rows = Math.min(TA_MAX, textLines(input?.value() ?? "", w));
  return { top: 6 + 1 + 10 + rows * TA_LINE + 2 * TA_PAD, buttons: 8 + BTN_H + 10 + 1 + 6 };
}

// The form under picked lines. `w`: the rows' width on screen; `ml`: their left offset; `bar`: see `row`.
export function commentForm(t, { input, w, ml = 0, bar = false }) {
  const h = formHeights(input, w), taH = h.top - (6 + 1 + 10);
  return row(t, h.top, w, ml, bar, div().pt(6).child(font(v_flex().size_full().px(INNER).pt(10).rounded_t(8)
    .border_t_1().border_l_1().border_r_1().border_color(t.accent).bg(t.chrome))
    .child(Textarea.new(input).w_full().h(taH).flex_none().px(8).py(TA_PAD).rounded(6).border_1().border_color(t.input).bg(t.background))));
}

// `send`: the primary button's label (Save while editing a comment).
export function commentFormButtons(t, { where, input, w, ml = 0, bar = false, send = "Send to chat" }) {
  return row(t, formHeights(input, w).buttons, w, ml, bar, div().pb(6).child(font(h_flex().size_full().px(INNER).pt(8).pb(10).gap(GAP)
    .items_start().rounded_b(8).border_b_1().border_l_1().border_r_1().border_color(t.accent).bg(t.chrome))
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
const ago = (at) => {
  const s = (Date.now() - at) / 1000;
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
export const cardHeight = (c, w) => 8 + 8 + 12 + 2 + HEAD_H + 4 + textLines(c.text, w) * LINE_H;
const ICON = (name) => `mods/changes-shepherdr/${name}.svg`;

// A kept comment, under its last line: its lines, when, its text, and its actions: a pencil (edit) and a trash can
// (remove) until the chat has sent it, then Resolve / Unresolve.
const iconBtn = (t, name) => div().w(HEAD_H).h(HEAD_H).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
  .bg(t.raised).text_color(t.muted).child(svg(ICON(name)).size(13));
export function commentCard(t, c, { w, ml = 0, bar = false }) {
  const action = !c.sent
    ? h_flex().w(ICONS_W).flex_none().gap(ICON_GAP).justify_end().child(iconBtn(t, "pencil")).child(iconBtn(t, "trash"))
    : div().w(btnW(resolveLabel(c))).h(HEAD_H).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .bg(t.raised).text_size(12).text_color(t.foreground).child(resolveLabel(c));
  return row(t, cardHeight(c, w), w, ml, bar, div().py(4)
    .child(font(v_flex().size_full().overflow_hidden().px(INNER).pt(8).pb(12).gap(4).rounded(8).border_1().border_color(t.border).bg(t.chrome))
      .child(h_flex().h(HEAD_H).flex_none().gap(8).items_center().text_size(11.5)
        .child(svg(ICON("message")).size(12).flex_none().text_color(c.resolved ? t.dim : t.accent))
        .child(div().flex_none().text_color(t.muted).child(c.start == null ? "Whole file"
          : `${c.end !== c.start ? "Lines" : "Line"} ${lineSpan(c.start, c.end)}${c.old ? " (before the change)" : ""}`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`${c.at ? ago(c.at) : ""}${!c.sent ? " · not sent yet" : c.resolved ? " · Resolved" : ""}`))
        .child(action))
      .child(div().w_full().flex_none().whitespace_normal().line_height(`${LINE_H}px`).text_color(c.resolved ? t.dim : t.foreground).child(c.text))));
}

// Which of a card's actions `x` is on (at its header's right end): "edit", "remove", "resolve" or null.
export function actionHit(c, x, w) {
  const right = w - PAD - INNER;
  if (c.sent) return x >= right - btnW(resolveLabel(c)) && x <= right ? "resolve" : null;
  if (x >= right - HEAD_H && x <= right) return "remove";
  if (x >= right - 2 * HEAD_H - ICON_GAP && x < right - HEAD_H - ICON_GAP) return "edit";
  return null;
}

// A card's action clicked, but "edit" (the view opens the form on it): remove it, or flip its resolved state.
export function cardAction(abs, c, which) {
  if (which === "resolve") toggleResolved(abs, c.id);
  else if (which === "remove") removeComment(abs, c.id);
}

// An unsent comment's new text: on its file and in the chat's queue.
export function updateComment(abs, id, text) {
  const all = shared(FILE_COMMENTS) ?? {}, queued = shared(COMMENTS) ?? {};
  setShared(FILE_COMMENTS, { ...all, [abs]: (all[abs] ?? []).map((c) => (c.id === id ? { ...c, text } : c)) });
  setShared(COMMENTS, Object.fromEntries(Object.entries(queued).map(([tab, list]) => [tab, list.map((c) => (c.id === id ? { ...c, text } : c))])));
}

// The views' header switch: "Show resolved (n)" / "Hide resolved", or null when the file has none resolved.
export function resolvedToggle(t, abs, id) {
  const n = fileComments(abs).filter((c) => c.resolved).length;
  if (!n) return null;
  return div().id(id).flex_none().px(8).h(24).flex().items_center().rounded(6).cursor_pointer().text_size(11.5).text_color(t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => { toggleShowResolved(); cx.notify(); })
    .child(showResolved() ? "Hide resolved" : `Show resolved (${n})`);
}

// Assertions for `herdr-app check` (main.js calls this).
export function checkComments() {
  const sw = btnW("Send to chat") + BTN_ICON + BTN_ICON_GAP;
  if (formHit(400 - 22 - 10, 400) !== "send" || formHit(400 - 22 - sw - GAP - 10, 400) !== "fix"
    || formHit(400 - 22 - sw - GAP - btnW("Fix") - BTN_ICON - BTN_ICON_GAP - GAP - 10, 400) !== "cancel" || formHit(100, 400) !== null
    || formHit(400 - 22 - btnW("Save") - GAP - 4, 400, "Save") !== "cancel" || formHit(400 - 22 - 4, 400, "Save") !== "send")
    throw new Error("formHit");
  if (actionHit({ sent: true }, 400 - 30, 400) !== "resolve" || actionHit({ sent: true }, 100, 400) || actionHit({}, 400 - 30, 400) !== "remove"
    || actionHit({}, 400 - 22 - 24 - 4 - 10, 400) !== "edit" || actionHit({}, 400 - 22 - 26, 400)) throw new Error("actionHit");
  if (textLines("a\nb", 400) !== 2 || textLines("x".repeat(200), 400) < 3) throw new Error("textLines");
}
