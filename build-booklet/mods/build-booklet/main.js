// build-booklet: a Build Booklet drawn natively. A booklet explains a change an agent made the way LEGO instructions
// explain a model: box lid, parts list, sub-assemblies, gear train, build steps, loose bricks, a quick check. The
// build-booklet skill writes it as JSON (see RECIPE.md for the format).
// props.file: the booklet's JSON; none: the newest booklet (BOOKLETS). Redraws when the file changes.
import { View, div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, Popup, ScrollHandle, TextView } from "gpui-base";
import { agents, checking, exec, home, panes, props, readTextFile, settings, setShared, shared, spaces, terminals, theme, watchFolder } from "herdr";

// Each agent's booklet, kept with its other state: <agent terminal>.json (the build-booklet skill writes it).
const BOOKLETS = () => `${home()}/.config/herdr-app/data/build-booklet/booklets`;

// Atkinson Hyperlegible (Braille Institute, OFL, in fonts/): easy-to-tell-apart letters, and a real bold, which
// Herdr's Geist UI font draws at the normal weight here.
const FONT = "Atkinson Hyperlegible"; // its Bold face is what font_black (900) gets: font_bold (700) gets Regular
const BOX_W = 210, BOX_H = 60, COL_GAP = 32, ROW_GAP = 66; // diagram boxes and the room between them (arrows, labels)
const ICON = { new: "plus", chg: "pencil", del: "minus", old: "circle-dashed", gear: "cog" }; // lucide, in icons/
const ico = (name, size = 14) => svg(`mods/build-booklet/icons/${name}.svg`).size(size).flex_none();
const KEY = [["new", "new"], ["chg", "changed"], ["del", "removed"], ["old", "untouched"], ["gear", "flow"]];
// An evolution entry's `from` → its icon, label and colour.
const FROM = { human: ["user", "You", "gear"], subagent: ["bot", "Sub-agent", "new"], agent: ["plug", "Other agent", "chg"] };
const TAG = { decision: "gear", risk: "del", untested: "chg", todo: "old" }; // a loose brick's tag → its colour
const SECTIONS = [["lid", "package", "Box lid"], ["parts", "blocks", "Parts list"], ["subs", "puzzle", "Sub-assemblies"],
  ["gears", "cog", "Gear train"], ["steps", "hammer", "Build steps"], ["bricks", "triangle-alert", "Loose bricks"],
  ["evolution", "history", "Evolution"], ["quiz", "circle-check", "Check your build"]];

const colors = (t) => ({ new: t.ansi2, chg: t.ansi3, del: t.ansi1, old: t.muted, gear: t.ansi4 });
const tint = (c, a) => (/^#[0-9a-f]{6}/i.test(c ?? "") ? c.slice(0, 7) + a : c);
// Text with its +adds green and −dels red, wherever line counts appear (the meta line, the file chips).
function counts(t, text, size) {
  return h_flex().flex_wrap().items_baseline().gap_x(size * 0.3).text_size(size).text_color(t.muted)
    .children(String(text ?? "").split(/\s+/).filter(Boolean).map((w) => div().child(w)
      .when(/^\+\d/.test(w), (e) => e.font_family(mono()).text_color(t.ansi2)).when(/^[−-]\d/.test(w), (e) => e.font_family(mono()).text_color(t.ansi1))));
}
// A booklet's inline text (Markdown: **bold**, `code`, paragraphs), selectable. A TextView, the only text that reports
// a selection: it draws **bold** (in the app's UI font: it takes no font_family). `id` is "<part key>~<field>": a
// selection in it can be commented on as that part's (Pages.commentable), and the selections commented on stay
// highlighted (sel.highlights).
const sel = { onSelect: null, highlights: () => [] }; // set by the Pages drawing (Pages.draw)
function md(id, text, size = 16) {
  let tv = TextView.markdown(id, String(text ?? "")).selectable().w_full().text_size(size)
    .on_selection_change((s, cx) => sel.onSelect?.(id, s, cx));
  for (const [a, b, color] of sel.highlights(id)) tv = tv.highlight_range(a, b, color);
  return tv;
}

// A diagram as text for the agent: its boxes, then its arrows.
const diagramText = (d) => [
  ...Object.entries(d.nodes ?? {}).map(([id, n]) => `[${n.label ?? id}]${n.sub ? ` ${n.sub}` : ""}`),
  ...(d.edges ?? []).map((e) => `${d.nodes?.[e.from]?.label ?? e.from} → ${d.nodes?.[e.to]?.label ?? e.to}${e.label ? ` (${e.label})` : ""}${e.cut ? " (cut)" : ""}`),
].join("\n");

// Rows of boxes, each row centred; a box's top-left, by node id.
function layout(d, k = 1) {
  // Each box's comment button (not scaled) sits in the gap left of it: the gap gets its room on top, so the button
  // stays well clear of the box to its left and close to its own.
  const [BW, BH, CG, RG] = [BOX_W * k, BOX_H * k, COL_GAP * k + GUTTER, ROW_GAP * k];
  const span = (n) => n * (BW + CG) - CG;
  const width = span(Math.max(1, ...d.rows.map((r) => r.length)));
  const pos = {};
  d.rows.forEach((row, ri) => row.forEach((id, ci) => {
    pos[id] = { x: (width - span(row.length)) / 2 + ci * (BW + CG), y: ri * (BH + RG), row: ri };
  }));
  return { pos, width, height: d.rows.length * (BH + RG) - RG };
}

// An edge's line: a curve down to the next row or sideways within one. One that goes up, or skips a row, would cut
// through the boxes between, so it leaves its box through the gap beside its row (above if it goes up), runs round
// the right of the diagram in its own lane (`lane` x), and comes in through the gap beside the target's row.
// `path(stroke)`: the line on a PathBuilder; its end and direction there (for the arrowhead); its middle (the label).
function route(a, b, lane, k = 1) {
  const [bw, bh] = [BOX_W * k, BOX_H * k];
  if (a.row !== b.row && b.row - a.row !== 1) {
    const up = b.row < a.row, gap = 18 * k, x0 = a.x + bw * 0.8, x1 = b.x + bw * 0.8;
    const sy = up ? a.y : a.y + bh, gy0 = up ? a.y - gap : a.y + bh + gap;
    const ey = up ? b.y + bh : b.y, gy1 = up ? b.y + bh + gap : b.y - gap;
    return { e: { x: x1, y: ey }, dir: { x: 0, y: up ? -1 : 1 }, mid: { x: lane, y: (gy0 + gy1) / 2 }, side: true,
      path: (pb) => pb.move_to(x0, sy).line_to(x0, gy0).line_to(lane, gy0).line_to(lane, gy1).line_to(x1, gy1).line_to(x1, ey) };
  }
  let s, e;
  const horiz = a.row === b.row;
  if (horiz) {
    const ltr = a.x < b.x;
    s = { x: ltr ? a.x + bw : a.x, y: a.y + bh / 2 };
    e = { x: ltr ? b.x : b.x + bw, y: b.y + bh / 2 };
  } else {
    s = { x: a.x + bw / 2, y: a.y + bh };
    e = { x: b.x + bw / 2, y: b.y };
  }
  const dir = horiz ? { x: Math.sign(e.x - s.x), y: 0 } : { x: 0, y: 1 };
  // The curve ends a little short and runs straight in, so the arrowhead sits square on the line.
  const run = 12 * k, f = { x: e.x - dir.x * run, y: e.y - dir.y * run };
  const c1 = horiz ? { x: (s.x + f.x) / 2, y: s.y } : { x: s.x, y: (s.y + f.y) / 2 };
  const c2 = horiz ? { x: (s.x + f.x) / 2, y: f.y } : { x: f.x, y: (s.y + f.y) / 2 };
  const mid = { x: (s.x + 3 * c1.x + 3 * c2.x + f.x) / 8, y: (s.y + 3 * c1.y + 3 * c2.y + f.y) / 8 };
  return { e, dir, mid, path: (pb) => pb.move_to(s.x, s.y).cubic_bezier_to(f.x, f.y, c1.x, c1.y, c2.x, c2.y).line_to(e.x, e.y) };
}

// ---- Comments on a booklet's parts, for the agent that wrote it ----
// The project board's local line comments, on a booklet: a bubble in a part's left gutter (on hover, or while it has
// threads) opens the Changes tab's comment form (changes-shepherdr's comments.js, lent on globalThis.contextPanel).
// Send to chat or Fix, then edit or delete until the chat sends it, Reply and Resolve after. Queued in the agent's chat
// (shepherdr-chat's chat.comments, tab -> [item]) as a booklet-comment and kept in shared BOOKLET_LOCAL (id -> { file,
// el (the part's key), where, text (the part, quoted), resolved, replies: [{ id, key, text, at, mine }] }, the first
// reply the comment itself). The agent answers in <comment-reply id="booklet-<id>">, which shepherdr-chat's syncReplies
// adds to `replies`. The card's and form's buttons are drawn, not wired, so a press is placed by x (actionHit, formHit).
const BOOKLET_LOCAL = "build-booklet.local";
const CHAT_QUEUE = "chat.comments";
const SEND = "Send to chat";
const BUBBLE = 26, GUTTER = BUBBLE + 6; // the floating comment button's size; it sits this far (and a gap) left of its part
const changes = () => globalThis.contextPanel?.["changes-shepherdr"]; // null while that mod isn't loaded
const threadsAll = () => shared(BOOKLET_LOCAL) ?? {};
const setThread = (id, th) => { const { [id]: _old, ...rest } = threadsAll(); setShared(BOOKLET_LOCAL, th ? { ...rest, [id]: th } : rest); };
const threadsOf = (file, el) => Object.entries(threadsAll()).filter(([, th]) => th.file === file && th.el === el);
const queued = (tab, rid) => (shared(CHAT_QUEUE)?.[tab] ?? []).some((q) => q.id === `booklet-local:${rid}`);
const unqueue = (rids) => {
  const ids = new Set(rids.map((r) => `booklet-local:${r}`));
  setShared(CHAT_QUEUE, Object.fromEntries(Object.entries(shared(CHAT_QUEUE) ?? {}).map(([k, l]) => [k, l.filter((q) => !ids.has(q.id))])));
};
// The chat tab of the agent that wrote the booklet (its `terminal`, while that's open), else `fallback` (the panel's agent).
export const agentTabOf = (b, fallback = null) => (b?.terminal && panes().find((p) => p.terminal === b.terminal)?.tab) || fallback;

// A thread as comments.js draws a comment: the first reply its text, sent once the chat took it from the queue.
function asComment(id, th, tab) {
  const [first, ...rest] = th.replies;
  return { id, label: th.where, text: first?.text ?? "", at: first?.at, sent: !queued(tab, first?.id), resolved: Boolean(th.resolved),
    replies: rest.map((r) => ({ ...r, sent: !r.mine || !queued(tab, r.id) })) };
}

const prompt = (talk, th, id, text, reply) => [
  `${reply ? "A reply in our thread on" : "A comment on"} the build booklet of your work, "${talk.title}" (${talk.file}), on ${th.where}:`,
  th.text.split("\n").map((l) => `> ${l}`).join("\n"),
  // A booklet builder (a side chat) may have written it, so the agent may not have it in context yet.
  "If you haven't read that booklet in this conversation, read the whole file first: it explains your work, and the comment is about it.",
  "Change the code or the booklet only if it asks you to (rewrite the booklet's file following the build-booklet skill; it redraws).",
  `Answer in your reply as <comment-reply id="booklet-${id}">your answer</comment-reply>. My ${reply ? "reply" : "comment"}:`,
  text,
].join("\n");

export default class BuildBooklet extends View {
  init(_props, cx) {
    // The context panel's loader copy (props["context-panel"]): its module code has registered the tab; it draws nothing.
    if (props()?.["context-panel"]) return (this.loader = true);
    this.booklet = null;
    this.error = null;
    this.pages = new Pages();
    if (checking() && !props()?.file) { this.booklet = SAMPLE; return; }
    cx.spawn(async (cx) => {
      this.file = props()?.file ?? await newest();
      if (!this.file) { this.error = "No booklets yet. Ask an agent for a build booklet."; cx.notify(); return; }
      const dir = this.file.replace(/\/[^/]*$/, "");
      for (;;) {
        // The builder rewrites the file as each section is done, so a read can land mid-write: keep the last good
        // booklet (no error flash) and read again shortly; the error shows only after a few failures, or with none.
        let tries = 0;
        for (;;) {
          try { this.booklet = JSON.parse(await readTextFile(this.file)); this.error = null; break; } catch (e) {
            if (++tries < 4) { await cx.sleep(250); continue; }
            this.error = `Can't read ${this.file}: ${e?.message ?? e}`;
            break;
          }
        }
        cx.notify();
        // Any change in the folder rereads this one file: cheap, and the agent may rewrite it while you read.
        // [] is a cancelled watch (the copy closed).
        if (!(await watchFolder(dir)).length) return;
      }
    });
  }

  render(cx) {
    if (this.loader) return div();
    const t = theme();
    const page = v_flex().id("root").size_full().font_family(FONT).line_height(1.55).bg(t.background).text_color(t.foreground).overflow_y_scrollbar();
    const b = this.booklet;
    if (!b) return page.child(div().p(32).text_size(16).text_color(this.error ? t.ansi1 : t.muted).child(this.error ?? "Loading…"));
    // flex_none: its full height, scrolled, rather than squeezed into the pane's.
    const tab = agentTabOf(b);
    const talk = tab && this.file ? { tab, file: this.file, title: b.title ?? "Build booklet" } : null;
    return page.child(this.pages.draw(b, t, cx, { error: this.error, talk }).flex_none().max_w(900).mx_auto().px(32).pt(28).pb(96));
  }
}

// A booklet's page, drawn for the tab (wide) or the context panel (`narrow`: its sections stacked, diagrams scaled to
// `fit` px). One per view that shows booklets: it keeps which folds are open.
class Pages {
  constructor() {
    this.open = new Set();
    this.draft = null; // the open form: { el, replying (thread id), editing (thread id), state, send }
    this.widths = new Map(); // a part's key -> its threads' width, measured (the card and its hits need it)
    this.pressX = -1; // the last press on a card or form, from its left
    this.selection = null; // the settled selection: { md (its TextView's id), el (its part), text, range }
  }

  // `on`: a selection to comment on ({ md, text, range }), quoted instead of the whole part.
  openDraft(el, cx, { replying = null, editing = null, text = "", on = null } = {}) {
    const ch = changes();
    if (!ch) return;
    if (!this.draft?.state) this.draft = { state: ch.commentDraft("Comment for the agent", (text, cx) => this.draft?.send?.(text, cx), (cx) => cx.notify()) };
    Object.assign(this.draft, { el, replying, editing, on });
    this.draft.state.set_value(text);
    this.draft.state.focus();
    if (!this.floating(el)) this.reveal?.(this.pressBounds); // a floating form opens where it's looked at
    cx.notify();
  }

  // A new comment on a selection or a diagram's box: its form floats by that, not under the whole part.
  floating(el) {
    const d = this.draft;
    return Boolean(d?.el === el && !d.replying && !d.editing && (d.on ? this.floatAt?.el === el : el.includes(":")));
  }

  // The floating form, in a Popup at `x`/`y` (place it in a relative parent) under its anchor.
  floatForm(t, ch, el, where, quote, x, y) {
    const W = Math.min(420, Math.max(260, (this.fit ?? 460) - 40));
    return Popup.new(`cm-float-${el}`, div().size(1)).absolute().left(x).top(y).anchor("top_center")
      // The form's frame is its outermost edge: the form sits FORM_PAD inside its row (10 a side, 6 above and below,
      // changes-shepherdr's comments.js), so it's clipped to that frame, which this backs and shadows.
      .content(v_flex().w(W - 20).rounded(8).overflow_hidden().bg(t.chrome).shadow_lg().line_height(1.3)
        .child(v_flex().w(W).ml(-10).mt(-6).mb(-6).children(this.form(t, ch, el, where, quote, W, false))));
  }

  closeDraft(cx) {
    if (!this.draft) return;
    this.draft.state.set_value("");
    Object.assign(this.draft, { el: null, replying: null, editing: null, on: null });
    cx?.notify();
  }

  // A file (and line) the booklet names, shown in the Changes tab of the agent's panel: `ref` is "path" or
  // "path:line", relative to the booklet's `cwd`. Null when the Changes mod isn't installed or there's no agent.
  revealer(ref) {
    const reveal = changes()?.revealComment, tab = this.talk?.tab;
    const m = /^(.*?)(?::(\d+))?$/.exec(ref ?? "");
    if (!reveal || !tab || !m?.[1] || (!this.cwd && !m[1].startsWith("/"))) return null;
    const abs = m[1].startsWith("/") ? m[1] : `${this.cwd}/${m[1]}`;
    return (_e, cx) => { cx.stop_propagation?.(); reveal(tab, { path: abs, end: m[2] ? Number(m[2]) : null, old: false, ...(this.commit ? { scope: `commit:${this.commit}` } : {}) }); };
  }

  // The form's text: a new thread on the part, a reply on one (both queued in the agent's chat; `submit`: Fix, sent at
  // once), or an unsent comment's new text.
  sendDraft(el, where, quote, text, cx, submit = false) {
    const talk = this.talk, { replying, editing } = this.draft, all = threadsAll();
    if (editing && all[editing]) {
      const th = all[editing], first = th.replies[0];
      setThread(editing, { ...th, replies: [{ ...first, text }, ...th.replies.slice(1)] });
      const p = prompt(talk, th, editing, text, false);
      setShared(CHAT_QUEUE, Object.fromEntries(Object.entries(shared(CHAT_QUEUE) ?? {}).map(([k, l]) => [k,
        l.map((q) => (q.id === `booklet-local:${first.id}` ? { ...q, prompt: p } : q))])));
      return this.closeDraft(cx);
    }
    const reply = Boolean(replying && all[replying]);
    const id = reply ? replying : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const on = this.draft.on;
    const th = all[id] ?? { file: talk.file, el, where: on ? `${where} (the selected text)` : where, text: on ? on.text : quote,
      ...(on?.range ? { md: on.md, range: [on.range.start, on.range.end] } : {}), replies: [] };
    const rid = `${id}-${th.replies.length}`;
    setThread(id, { ...th, replies: [...th.replies, { id: rid, key: rid, text, at: Date.now(), mine: true }] });
    const q = shared(CHAT_QUEUE) ?? {};
    setShared(CHAT_QUEUE, { ...q, [talk.tab]: [...(q[talk.tab] ?? []), { id: `booklet-local:${rid}`, kind: "booklet-comment",
      label: `${where}: ${th.text.replace(/\s+/g, " ").slice(0, 60)}`, prompt: prompt(talk, th, id, text, reply), ...(submit ? { submit: true } : {}) }] });
    this.closeDraft(cx);
  }

  // A part of the page with a comment bubble in its left gutter, and its threads (and the form) under it. `el`: the
  // part's key; `where`: how the agent is told which part ("build step 2"); `quote`: its text, quoted to the agent.
  // Without an agent to send to (`this.talk` null) or the Changes mod, the part as it is.
  commentable(t, el, where, quote, content) {
    const talk = this.talk, ch = changes();
    if (!talk || !ch) return content;
    const threads = threadsOf(talk.file, el), mine = this.draft?.el === el, s = this.selection;
    const bubble = this.bubble(t, el, threads.length, (cx) => this.openDraft(el, cx)).left(-GUTTER).top(0);
    // The selection button sits under where the selection ended (its window position, less the part's, from the press).
    const at = s?.el === el && !mine && s.position && this.origin?.el === el
      // centred between where the press began and where the selection ended
      ? { x: Math.max(60, (((this.origin.px ?? s.position.x) + s.position.x) / 2 - this.origin.x) / this.zoom()) - GUTTER,
        y: (s.position.y - this.origin.y) / this.zoom() + 14 } : null;
    return v_flex().id(`cm-block-${el}`).w_full().gap(4).on_mouse_down("left", (ev) => { this.pressBounds = ev.bounds ?? null; })
      .child(v_flex().relative().w_full()
        // Under the curtain until a thread shows it for good.
        .child(this.curtain(t, el, `cm-${el}`, (cx) => this.openDraft(el, cx), (ev) => { this.origin = { el, ...ev }; })
          .ml(-GUTTER).pl(GUTTER).child(content))
        .when(threads.length > 0 || this.hoverEl === el, (e) => e.child(bubble))
        // In a Popup: drawn in a layer above the whole window, as a plain absolute child was under the parts after it.
        .when(Boolean(at), (e) => e.child(Popup.new(`cm-sel-pop-${el}`, div().size(1)).absolute().left(at.x).top(at.y)
          .anchor("top_center").content(this.selectionPill(t, el, at))))
        .when(this.floating(el), (e) => e.child(this.floatForm(t, ch, el, where, quote, this.floatAt.x, this.floatAt.y))))
      .when(s?.el === el && !mine && !at, (e) => e.child(h_flex().child(this.selectionPill(t, el))))
      .when(threads.length > 0 || (mine && !this.floating(el)), (e) => e.child(this.threads(t, ch, el, where, quote, threads, mine)));
  }

  // The comment button floating left of a part (place it with left/top): drawn while the pointer last moved over the
  // part (its curtain's hoverEl), or always, in the accent, once it has threads. Unlike the rest of the scrolling page
  // it has a hover background and a pointer cursor: each hover change redraws the whole window, but while a scroll
  // runs the ScrollShield is over the page (the pointer reaches nothing under it), so a scroll doesn't slide one
  // button after another under a still pointer, and there are few of them.
  bubble(t, el, threads, open) {
    return div().id(`cm-bubble-${el}`).absolute().size(BUBBLE).flex().items_center().justify_center().rounded(6)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); open(cx); })
      .child(ico("message-square", 14).text_color(threads > 0 ? t.accent : t.muted));
  }

  // A part's hover area, reaching over the GUTTER left of it where its comment button goes: the pointer moving over it
  // shows the button (hoverEl; the innermost part's, a diagram box's over its diagram's), and a press in the gutter
  // opens the comment form. `press` gets each press's window origin of the area.
  curtain(t, el, id, open, press) {
    return div().id(id)
      .on_mouse_move((_ev, cx) => { cx.stop_propagation(); if (this.hoverEl !== el) { this.hoverEl = el; cx.notify(); } })
      .on_mouse_down("left", (ev) => {
        const lx = ev.local_position?.x ?? -1, ly = ev.local_position?.y ?? 0;
        this.pressX = lx / this.zoom();
        if (ev.position) press?.({ x: ev.position.x - lx, y: ev.position.y - ly, px: ev.position.x });
      })
      .on_click((_e, cx) => { if (this.pressX >= 0 && this.pressX < GUTTER) { cx.stop_propagation(); open(cx); } });
  }

  zoom() { return Number(settings()?.zoom) || 1; }

  // Under a part with text selected in it: comments on just that text.
  // at: where it's drawn, where the form then floats (none: the form goes under the part).
  selectionPill(t, el, at = null) {
    const s = this.selection;
    // On an opaque backing: the tint alone let the text under it show through.
    return h_flex().rounded(999).bg(t.chrome).shadow_md().child(h_flex().id(`cm-sel-${el}`).gap(6).items_center().px(10).py(4).rounded(999).border_1().border_color(t.accent)
      .bg(tint(t.accent, "1a")).cursor_pointer().text_size(13).text_color(t.foreground).hover((x) => x.bg(tint(t.accent, "33")))
      .on_mouse_down("left", (_e, cx) => { this.selection = null; this.floatAt = at && { el, ...at }; this.openDraft(el, cx, { on: s }); })
      .child(ico("message-square", 13).text_color(t.accent))
      .child(div().font_black().child("Comment")));
  }

  // The threads on a diagram's boxes (and a box's open form), under the diagram: a box's are headed by its label.
  nodeThreads(t, d, id, name) {
    const talk = this.talk, ch = changes();
    if (!talk || !ch) return div();
    return v_flex().w_full().gap(6).children(Object.entries(d.nodes ?? {}).flatMap(([key, n]) => {
      const el = `${id}:${key}`, threads = threadsOf(talk.file, el), mine = this.draft?.el === el;
      if (!threads.length && !(mine && !this.floating(el))) return [];
      const label = n.label ?? key;
      return [v_flex().w_full().gap(2)
        .child(h_flex().gap(6).items_center().text_size(13).font_black().text_color(t.muted).child(ico("message-square", 13)).child(label))
        .child(this.threads(t, ch, el, `the "${label}" box in the ${name}`, [label, n.sub].filter(Boolean).join(": "), threads, mine))];
    }));
  }

  // The comment form (W wide): a new thread's, a reply's (`joined` under its card) or an edit's.
  form(t, ch, el, where, quote, W, joined) {
    const zoom = this.zoom();
    const sendLabel = this.draft?.editing ? "Save" : this.draft?.replying ? "Reply" : SEND;
    this.draft.send = (text, cx) => this.sendDraft(el, where, quote, text, cx);
    return [
      ch.commentForm(t, { input: this.draft.state, w: W, joined }),
      div().id(`cm-form-${el}`).on_mouse_down("left", (ev) => { this.pressX = (ev.local_position?.x ?? -1) / zoom; }).on_click((_e, cx) => {
        const hit = ch.formHit(this.pressX, W, sendLabel), text = this.draft.state.value().trim();
        if (hit === "cancel") this.closeDraft(cx);
        else if ((hit === "send" || hit === "fix") && text) this.sendDraft(el, where, quote, text, cx, hit === "fix");
      }).child(ch.commentFormButtons(t, { where: joined ? "" : this.draft.on ? `On “${this.draft.on.text.replace(/\s+/g, " ")}”` : `On ${where}`, input: this.draft.state, w: W, send: sendLabel, joined })),
    ];
  }

  threads(t, ch, el, where, quote, threads, mine) {
    const tab = this.talk.tab, W = this.widths.get(el) ?? 320;
    const zoom = Number(settings()?.zoom) || 1;
    const pressed = (e, id, onClick) => e.id(id).on_mouse_down("left", (ev) => { this.pressX = (ev.local_position?.x ?? -1) / zoom; })
      .on_click((_e, cx) => onClick(cx));
    const form = (joined) => this.form(t, ch, el, where, quote, W, joined);
    const items = threads.filter(([id]) => !(mine && this.draft.editing === id)).flatMap(([id, th]) => {
      const c = asComment(id, th, tab), open = mine && this.draft.replying === id;
      const card = pressed(div(), `cm-card-${id}`, (cx) => {
        const which = ch.actionHit(c, this.pressX, W);
        if (which === "edit") this.openDraft(el, cx, { editing: id, text: c.text });
        else if (which === "reply") this.openDraft(el, cx, { replying: id });
        else if (which === "remove") { unqueue(th.replies.map((r) => r.id)); setThread(id, null); cx.notify(); }
        else if (which === "resolve") { setThread(id, { ...th, resolved: !th.resolved }); cx.notify(); }
        else if (which === "toggle") { ch.cardAction(null, c, "toggle"); cx.notify(); }
      }).child(ch.commentCard(t, c, { w: W, open }));
      return open ? [card, ...form(true)] : [card];
    });
    if (mine && !this.draft.replying && !this.floating(el)) items.push(...form(false));
    // The cards' text is the app's font, as in Changes.
    return v_flex().w_full().line_height(1.3).on_size_change((sz, cx) => {
      const w = Math.floor(sz.width / zoom);
      if (w !== this.widths.get(el)) { this.widths.set(el, w); cx.notify(); }
    }).children(items);
  }

  draw(b, t, cx, { error = null, narrow = false, fit = null, talk = null } = {}) {
    this.narrow = narrow;
    this.cwd = b.cwd ?? null; // the agent's folder: file paths are relative to it
    this.commit = b.commit ?? null; // the commit the booklet explains: links show its diff (else the current scope)
    this.talk = talk; // { tab, file, title }: the agent's chat to send comments to; null: no comments
    sel.onSelect = talk ? (md, s, cx) => {
      const el = md.split("~")[0];
      if (s?.text && md.includes("~") && el !== "other") { this.selection = { md, el, text: s.text, range: s.range ?? null, position: s.position ?? null, at: Date.now() }; cx.notify(); return; }
      // Cleared: the pill goes at once. A press on the pill that cleared it still lands (the redraw comes after the
      // press, and the pill holds its own copy of the selection).
      if (this.selection) { this.selection = null; cx.notify(); }
    } : null;
    // The selections commented on, highlighted: the open ones in the accent's tint, resolved ones fainter.
    sel.highlights = talk ? (md) => Object.values(threadsAll()).filter((th) => th.file === talk.file && th.md === md && th.range)
      .map((th) => [th.range[0], th.range[1], tint(t.accent, th.resolved ? "18" : "40")])
      // and the one the open form is about
      .concat(this.draft?.on?.md === md && this.draft.on.range ? [[this.draft.on.range.start, this.draft.on.range.end, tint(t.accent, "40")]] : []) : () => [];
    this.fit = fit;
    const c = colors(t);
    const body = v_flex().w_full().font_family(FONT).line_height(1.55).gap(6)
      // items_start: a wrapped title keeps the icon on its first line, centred on it ((line − icon) / 2 down).
      .child(h_flex().gap(10).items_start().child(ico("book-image", narrow ? 20 : 26).mt(3).text_color(t.muted))
        .child(div().flex_1().min_w(0).text_size(narrow ? 22 : 28).font_black().line_height(1.15).child(b.title ?? "Build booklet")))
      .child(counts(t, [b.meta, b.minutes && `~${b.minutes} min read`].filter(Boolean).join(" · "), 14).mt(-4))
      .child(h_flex().flex_wrap().gap(6).mt(8).children(KEY.map(([k, label]) => this.chip(t, c, k, label, { small: true }))));
    if (error) body.child(div().text_size(14).text_color(t.ansi1).child(error));
    const parts = {
      lid: b.lid && (() => this.lid(t, c, b.lid)),
      parts: b.parts?.length && (() => this.parts(t, c, b.parts)),
      subs: b.subs && (() => this.subs(t, c, b.subs)),
      gears: b.gears && (() => this.gears(t, c, b.gears)),
      steps: b.steps?.length && (() => this.steps(t, c, b.steps, cx)),
      bricks: b.bricks?.length && (() => this.bricks(t, c, b.bricks, cx)),
      evolution: b.evolution?.length && (() => this.evolution(t, c, b.evolution, cx)),
      quiz: b.quiz?.length && (() => this.quiz(t, c, b.quiz, cx)),
    };
    let first = true; // the first section's rule sits closer to the header
    for (const [key, icon, title] of SECTIONS) {
      if (!parts[key]) continue;
      body.child(h_flex().mt(first ? 14 : narrow ? 28 : 40).pt(14).gap(10).items_center().border_t_1().border_color(t.border)
        .child(ico(icon, narrow ? 18 : 20).text_color(t.muted)).child(div().text_size(narrow ? 19 : 22).font_black().child(title)));
      first = false;
      // A section that throws shows its error in its place: Herdr reports none and drops the rest.
      try { body.child(parts[key]()); } catch (e) {
        if (checking()) throw e; // herdr-app check fails on it
        body.child(div().text_size(14).text_color(t.ansi1).child(`${key}: ${e?.stack ?? e}`));
      }
    }
    return body;
  }

  // `small`: the header's colour key.
  chip(t, c, kind, label, { big = false, small = false, extra = null } = {}) {
    return h_flex().gap(small ? 4 : 6).items_center().px(small ? 7 : 10).py(big ? 5 : small ? 1 : 3).rounded(999).border_1().border_color(tint(c[kind], "88"))
      .bg(tint(c[kind], "1f")).text_color(c[kind]).text_size(big ? 15 : small ? 11 : 13).font_black()
      .child(ico(ICON[kind] ?? "circle-dashed", big ? 14 : small ? 10 : 12)).child(label)
      .when(Boolean(extra), (e) => e.child(counts(t, extra, 12)));
  }

  card(t, color) {
    return v_flex().gap(6).p(16).rounded(10).border_1().border_color(color ?? t.border).bg(t.surface);
  }

  lid(t, c, lid) {
    const side = (kind, label, lines, id) => this.card(t, c[kind]).flex_1().min_w(0)
      .child(div().text_size(12).font_black().text_color(t.muted).child(label))
      .children((lines ?? []).map((l, i) => md(`lid-ba~${id}-${i}`, l)));
    return v_flex().gap(14).mt(10)
      .child(this.commentable(t, "lid", "the box lid", lid.sentence ?? "", h_flex().pl(18).pr(16).py(14).rounded(10).border_l(3).border_color(c.gear).bg(t.surface)
        .child(div().flex_1().min_w(0).line_height(1.4).child(md("lid~", `**${lid.sentence ?? ""}**`, this.narrow ? 18 : 22)))))
      .when(Boolean(lid.before || lid.after), (e) => e.child(this.commentable(t, "lid-ba", "the box lid's before and after",
        `BEFORE: ${(lid.before ?? []).join(" ")}\nAFTER: ${(lid.after ?? []).join(" ")}`,
        (this.narrow ? v_flex().items_stretch() : h_flex().items_center()).gap(this.narrow ? 6 : 14)
        .child(side("del", "BEFORE", lid.before, "before"))
        .child(div().text_size(28).text_color(t.muted).text_center().child(this.narrow ? "↓" : "→"))
        .child(side("new", "AFTER", lid.after, "after")))))
      .children((lid.bullets ?? []).map((x, i) => this.commentable(t, `lid-b${i}`, `the box lid's "${x.k}" bullet`, `${x.k}: ${x.v}`, h_flex().gap(8).items_start()
        .child(div().text_size(16).text_color(t.muted).child("•"))
        .child(div().flex_1().min_w(0).child(md(`lid-b${i}~`, `**${x.k}:** ${x.v}`))))));
  }

  parts(t, c, groups) {
    return v_flex().gap(14).mt(10).children(groups.map((g, i) => this.commentable(t, `parts-${i}`, `the parts list's "${g.group}" group`,
      `${g.group}: ${(g.files ?? []).map((f) => f.name).join(", ")}`, v_flex().gap(8)
      .child(div().text_size(17).font_black().child(g.group))
      .child(h_flex().flex_wrap().gap(10).children((g.files ?? []).map((f, j) => {
        const chip = this.chip(t, c, f.kind ?? "chg", f.name, { big: f.key, extra: f.add || f.del ? `${f.add ? `+${f.add}` : ""} ${f.del ? `−${f.del}` : ""}`.trim() : null });
        const go = f.kind !== "del" && this.revealer(f.path);
        return go ? chip.id(`part-${i}-${j}`).on_click(go) : chip;
      }))))));
  }

  diagram(t, c, d, id) {
    const name = id === "gears-diagram" ? "gear train diagram" : "sub-assemblies diagram"; // as nodeThreads names it
    // Lanes right of the boxes for the edges routed round them: one each, 22px apart (150: room for a side label).
    const rows = Object.fromEntries(d.rows.flatMap((r, ri) => r.map((n) => [n, ri])));
    const sides = (d.edges ?? []).filter((e) => e.from in rows && e.to in rows && rows[e.from] !== rows[e.to] && rows[e.to] - rows[e.from] !== 1).length;
    const extra = (k) => (sides ? (30 + sides * 22) * k + 150 : 0);
    // Scaled down (not below 0.35) to fit the panel; past that it is cut off (no sideways scroll: see the return).
    const k = this.fit ? Math.max(0.35, Math.min(1, (this.fit - 40 - BUBBLE - extra(0)) / (layout(d).width + extra(1) - extra(0)))) : 1;
    const { pos, width, height } = layout(d, k);
    const layer = div().relative().w(width + extra(k)).h(height).flex_none();
    let lane = 0;
    const labels = []; // drawn over the boxes
    for (const edge of d.edges ?? []) {
      const a = pos[edge.from], b = pos[edge.to];
      if (!a || !b) continue;
      const side = a.row !== b.row && b.row - a.row !== 1;
      const r = route(a, b, width + (30 + (side ? lane++ : 0) * 22) * k, k);
      const color = edge.cut ? c.del : t.muted;
      let line = r.path(PathBuilder.stroke(1.5));
      if (edge.dashed || edge.cut) line = line.dash_array([6, 5]);
      layer.child(div().absolute().inset_0().child(window.paint_path(line.build(), color)));
      if (edge.cut) {
        layer.child(div().absolute().left(r.e.x - 7).top(r.e.y - 7 - r.dir.y * 8).child(ico("x", 14).text_color(c.del)));
      } else {
        // An open chevron (lucide's arrows), stroked as the line is: its tip where the line ends.
        const { x, y } = r.e, { x: dx, y: dy } = r.dir, L = 7, W = 5;
        const head = PathBuilder.stroke(1.5).move_to(x - dx * L - dy * W, y - dy * L + dx * W).line_to(x, y)
          .line_to(x - dx * L + dy * W, y - dy * L - dx * W).build();
        layer.child(div().absolute().inset_0().child(window.paint_path(head, color)));
      }
      if (edge.label) labels.push(h_flex().absolute().left(r.side ? r.mid.x + 6 : r.mid.x - 80).top(r.mid.y - 12).w(160)
        .when(!r.side, (e) => e.justify_center())
        .child(div().px(8).py(1).rounded(6).bg(t.surface).text_size(12.5).text_color(t.muted).whitespace_nowrap().child(edge.label)));
    }
    for (const [key, n] of Object.entries(d.nodes ?? {})) {
      const p = pos[key];
      if (!p) continue;
      const kind = n.kind ?? "old";
      // Over a plain surface, so the tint is opaque: lines behind a box don't show through it.
      layer.child(div().absolute().left(p.x).top(p.y).w(BOX_W * k).h(BOX_H * k).rounded(10).bg(t.surface));
      // Its comment button floats left of it on hover, as a part's does (its threads go under the diagram, nodeThreads).
      const el = `${id}:${key}`, count = this.talk ? threadsOf(this.talk.file, el).length : 0;
      const box = v_flex().absolute().left(BUBBLE + 4).top(0).w(BOX_W * k).h(BOX_H * k).justify_center().px(12 * k).rounded(10)
        .border_1().border_color(c[kind]).bg(tint(c[kind], "1f")).when(kind === "del", (e) => e.border_dashed())
        .child(div().w_full().truncate().text_center().text_size(Math.max(11, 15 * k)).font_black().text_color(kind === "old" ? t.muted : t.foreground).child(n.label ?? key))
        .when(Boolean(n.sub), (e) => e.child(div().w_full().truncate().text_center().text_size(Math.max(10, 12.5 * k)).text_color(t.muted).child(n.sub)));
      // Its comment button, under the box's curtain (as a part's is) until the box has threads.
      const talks = Boolean(this.talk && changes()), button = () => this.bubble(t, el, count, (cx) => this.openDraft(el, cx))
        .left(p.x - BUBBLE - 4).top(p.y + (BOX_H * k - BUBBLE) / 2);
      layer.child((talks ? this.curtain(t, el, `node-${el}`, (cx) => this.openDraft(el, cx)) : div().id(`node-${el}`))
        .absolute().left(p.x - BUBBLE - 4).top(p.y).w(BOX_W * k + BUBBLE + 4).h(BOX_H * k).child(box));
      if (talks && (count || this.hoverEl === el)) layer.child(button());
      // A new comment's form floats under the box (its threads stay under the diagram).
      if (talks && this.floating(el)) layer.child(this.floatForm(t, changes(), el, `the "${n.label ?? key}" box in the ${name}`,
        [n.label ?? key, n.sub].filter(Boolean).join(": "), p.x + BOX_W * k / 2, p.y + BOX_H * k + 8));
      if (count) layer.child(h_flex().absolute().left(p.x + BOX_W * k - 22).top(p.y - 10).gap(3).items_center().px(6).rounded(999).bg(t.accent)
        .text_size(11).font_black().text_color(t.background).child(ico("message-square", 11)).child(String(count)));
    }
    layer.children(labels);
    return h_flex().id(id).w_full().justify_center().p(this.narrow ? 10 : 20).pl(BUBBLE + 10).rounded(14).border_1().border_color(t.border).bg(t.surface)
      .overflow_hidden().child(layer); // not a sideways scroller: it took the page's scroll momentum
  }

  subs(t, c, subs) {
    const row = (k, v, id) => h_flex().gap(12).items_start()
      .child(div().w(72).flex_none().pt(2).text_size(13).font_black().text_color(t.muted).child(k))
      .child(div().flex_1().min_w(0).child(md(id, v, 15)));
    return v_flex().gap(14).mt(10)
      .when(Boolean(subs.diagram), (e) => e.child(this.commentable(t, "subs-diagram", "the sub-assemblies diagram", diagramText(subs.diagram),
        this.diagram(t, c, subs.diagram, "subs-diagram"))))
      .when(Boolean(subs.diagram), (e) => e.child(this.nodeThreads(t, subs.diagram, "subs-diagram", "sub-assemblies diagram")))
      .children((subs.cards ?? []).map((m, i) => this.commentable(t, `card-${i}`, `the "${m.name}" sub-assembly card`,
        [["is", m.is], ["studs", m.studs], ["sockets", m.sockets], ["changed", m.changed]].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n"),
        this.card(t, c[m.kind ?? "chg"])
        .child(h_flex().gap(8).items_center().child(ico(ICON[m.kind ?? "chg"], 16).text_color(c[m.kind ?? "chg"]))
          .child(div().text_size(17).font_black().child(m.name)))
        .children([["is", m.is], ["studs", m.studs], ["sockets", m.sockets], ["changed", m.changed]]
          .filter(([, v]) => v).map(([k, v]) => row(k, v, `card-${i}~${k}`))))));
  }

  gears(t, c, g) {
    return v_flex().gap(12).mt(10)
      .when(Boolean(g.diagram), (e) => e.child(this.commentable(t, "gears-diagram", "the gear train diagram", diagramText(g.diagram),
        this.diagram(t, c, g.diagram, "gears-diagram"))))
      .when(Boolean(g.diagram), (e) => e.child(this.nodeThreads(t, g.diagram, "gears-diagram", "gear train diagram")))
      .children((g.steps ?? []).map((s, i) => this.commentable(t, `gear-${i}`, `gear ${i + 1}`, s, h_flex().gap(12).items_start()
        .child(div().size(30).flex_none().rounded(15).bg(c.gear).text_color(t.background).flex().items_center().justify_center()
          .text_size(15).font_black().child(String(i + 1)))
        .child(div().flex_1().min_w(0).pt(3).child(md(`gear-${i}~`, s))))));
  }

  fold(t, key, label, content, cx) {
    const shown = this.open.has(key);
    return v_flex().gap(6)
      .child(div().id(`fold-${key}`).text_size(15).font_black().text_color(t.ansi4)
        .on_click((_e, cx) => { shown ? this.open.delete(key) : this.open.add(key); cx.notify(); })
        .child(`${shown ? "▾" : "▸"} ${label}`))
      .when(shown, (e) => e.child(content()));
  }

  steps(t, c, steps, cx) {
    const font = mono();
    return v_flex().gap(30).mt(10).children(steps.map((s, i) => this.commentable(t, `step-${i}`, `build step ${i + 1}`,
      [s.title, s.why].filter(Boolean).join("\n"), h_flex().gap(this.narrow ? 10 : 18).items_start()
      // Numbered as the gear train's gears are.
      .child(div().size(30).flex_none().rounded(15).bg(c.gear).text_color(t.background).flex().items_center().justify_center()
        .text_size(15).font_black().child(String(i + 1)))
      .child(v_flex().flex_1().min_w(0).gap(10)
        .child(md(`step-${i}~title`, `**${s.title ?? ""}**`, 19))
        .when(Boolean(s.parts?.length), (e) => e.child(h_flex().flex_wrap().gap(8).items_center().px(12).py(6).rounded(10).bg(t.raised)
          .child(h_flex().gap(6).items_center().child(ico("blocks", 14).text_color(t.muted)).child(div().text_size(14).font_black().child("Parts")))
          .children(s.parts.map((p, j) => {
            const go = this.revealer(p), el = div().text_size(13).font_family(font).child(p);
            return go ? el.id(`step-${i}-part-${j}`).text_color(t.accent).on_click(go) : el;
          }))))
        .when(Boolean(s.code?.length), (e) => e.child(v_flex().id(`code-${i}`).w_full().p(14).rounded(10).bg(t.chrome).overflow_hidden()
          // Lines wrap rather than scroll sideways: a sideways scroller under the pointer took the page's scroll
          // momentum, so scrolling stuck on every excerpt. The excerpt opens its file (the step's first part) in Changes.
          .map((x) => { const go = this.revealer(s.parts?.[0]); return go ? x.on_click(go) : x; })
          .children(s.code.map((l) => {
            const k = l[0] === "+" ? "new" : l[0] === "-" ? "del" : null;
            return div().px(6).rounded(3).text_size(13.5).line_height(1.6).font_family(font)
              .when(Boolean(k), (e) => e.bg(tint(c[k], "33")))
              .text_color(k === "del" ? c.del : t.foreground)
              .child(`${k === "new" ? "+" : k === "del" ? "−" : " "} ${l.slice(1) || " "}`);
          }))))
        .when(Boolean(s.why), (e) => e.child(h_flex().gap(8).items_start().child(ico("lightbulb", 16).mt(4).text_color(c.chg))
          .child(div().flex_1().min_w(0).child(md(`step-${i}~why`, s.why)))))
        .when(Boolean(s.more), (e) => e.child(this.fold(t, `more-${i}`, "More", () => md(`step-${i}~more`, s.more), cx)))))));
  }

  bricks(t, c, bricks, cx) {
    return this.rows(t, "brick", bricks.map((x) => ({ ...x, kind: TAG[x.tag] ?? "old", label: x.tag ?? "", what: `the ${x.tag ?? ""} loose brick` })), c);
  }

  // How the session got here: one row per turn it took (`from`: human, subagent or agent; `who` names it).
  evolution(t, c, list, cx) {
    return this.rows(t, "evo", list.map((x) => {
      const [icon, label, kind] = FROM[x.from] ?? FROM.agent;
      return { ...x, kind, icon, label: x.who ?? label, what: `the evolution entry from ${x.who ?? label}` };
    }), c);
  }

  // Rows of a badge and a line; `more` (the line in plain words) is shown by clicking the row.
  rows(t, id, items, c) {
    return v_flex().gap(12).mt(10).children(items.map((x, i) => {
      const k = x.kind;
      const key = `${id}-${i}`, open = this.open.has(key);
      return this.commentable(t, key, x.what, x.text ?? "", v_flex().id(`${id}-row-${i}`).gap(8).px(8).py(6).rounded(8)
        .when(Boolean(x.more), (e) => e // no hover style or pointer cursor: see bubble
          // A press that selected text (a drag, a double click) isn't a toggle. The selection settles as the press
          // ends, maybe after the click, so the toggle waits a moment to see whether one did.
          .on_mouse_down("left", () => { this.downAt = Date.now(); })
          .on_click((_e, cx) => cx.timer.after(80, (cx) => {
            if (this.selection?.el === key && this.selection.at >= this.downAt) return;
            this.open.has(key) ? this.open.delete(key) : this.open.add(key); cx.notify();
          })))
        .child(h_flex().gap(12).items_start()
          .child(h_flex().w(92).flex_none().py(2).gap(4).justify_center().items_center().rounded(6).bg(tint(c[k], "33")).text_color(c[k]).text_size(13).font_black()
            .when(Boolean(x.icon), (e) => e.child(ico(x.icon, 12))).child(div().truncate().child(x.label)))
          .child(div().flex_1().min_w(0).child(md(`${key}~`, x.text)))
          .when(Boolean(x.more), (e) => e.child(ico(open ? "chevron-down" : "chevron-right", 16).mt(4).text_color(t.muted))))
        .when(open && Boolean(x.more), (e) => e.child(div().pl(104).child(md(`${key}~more`, x.more, 15)))));
    }));
  }

  quiz(t, c, quiz, cx) {
    return v_flex().gap(12).mt(10).children(quiz.map((x, i) => this.commentable(t, `quiz-${i}`, `quiz question ${i + 1}`, `Q: ${x.q}\nA: ${x.a}`,
      this.card(t, null)
      .child(md(`quiz-${i}~q`, `**${i + 1}.** ${x.q}`))
      .child(this.fold(t, `a-${i}`, "Answer", () => md(`quiz-${i}~a`, x.a), cx)))));
  }
}

// ---- The context panel's Booklet tab (agents-sidebar-context-panel) ----
// The agent's booklets (by its terminal; an older one without, by folder), newest first: the newest
// drawn, the others listed to pick from, and Open in tab. Every booklet's JSON is read once and again when its
// file changes (by mtime), at most every POLL; shared by every panel.
const POLL = 4000;
const cache = { at: 0, busy: false, files: new Map() }; // file -> { m, b } (b null: unreadable)
function refresh(cx) {
  if (!cache.busy && !checking() && Date.now() - cache.at > POLL) {
    cache.busy = true;
    cx.spawn(async (cx) => {
      let changed = true;
      try {
        const r = await exec("/bin/sh", ["-c", 'cd "$1" 2>/dev/null && stat -f "%m	%N" *.json 2>/dev/null', "_", BOOKLETS()]);
        const seen = new Map();
        for (const line of (r.stdout ?? "").split("\n").filter(Boolean)) {
          const [m, name] = line.split("\t");
          const file = `${BOOKLETS()}/${name}`;
          const old = cache.files.get(file);
          if (old?.m === m) { seen.set(file, old); continue; }
          const b = await readTextFile(file).then(JSON.parse).catch(() => null);
          // Unreadable (likely mid-write): keep the last good copy under its old mtime, so the next poll reads it again.
          seen.set(file, b || !old?.b ? { m, b } : old);
        }
        changed = seen.size !== cache.files.size || [...seen].some(([f, e]) => cache.files.get(f) !== e);
        cache.files = seen;
      } finally {
        cache.at = Date.now();
        cache.busy = false;
        if (changed) cx.notify(); // else a redraw every POLL for nothing
      }
    });
  }
}
function booklets(ctx) {
  refresh(ctx.cx);
  const cwd = ctx.cwd ?? "";
  // The agent's own (its terminal wrote them); one with no terminal (older) goes by folder.
  const term = ctx.agent?.terminal;
  return [...cache.files].filter(([, e]) => e.b?.terminal ? e.b.terminal === term
    : e.b?.cwd && (cwd === e.b.cwd || cwd.startsWith(`${e.b.cwd}/`)))
    .sort((x, y) => y[1].m - x[1].m).map(([file, e]) => ({ file, b: e.b }));
}

// The booklet tab's body, a retained child of the panel: the panel redraws whenever any shared value changes (about
// once a second while an agent works), and rebuilding the whole booklet then made scrolling stutter. It gets new
// props only when what it shows changes (the panel's render), and owns the scroll, so opening a comment form can
// scroll the form into view.
const FORM_H = 190; // about a comment form's height, for scrolling it into view
// Its props travel by id: set_props refuses native handles (the comment draft's textarea, a child view), so the real
// props wait here and set_props carries only { pid, key }.
const VIEW_PROPS = new Map(); // pid -> body's props
let pids = 0;
const VIEWS = new WeakMap(); // panel -> { of, view, key, making, pid }: the Booklet tab's child, per panel
const logError = (m) => exec("/bin/sh", ["-c", 'echo "$1" >> "$2"', "_", `${new Date().toISOString()} ${m}`, `${home()}/.config/herdr-app/data/build-booklet/errors.log`]).catch(() => {});
class BookletView extends View {
  init({ pid }, cx) { this.pid = pid; this.scroll = ScrollHandle.new(); this.mark = null; this.shield = cx.new(ScrollShield); }
  get p() { return VIEW_PROPS.get(this.pid); }
  update() {} // set_props' { key } changing is the redraw
  render(cx) { return v_flex().relative().size_full().min_h(0).child(body(this.p, cx, this)).child(this.shield); }
}

// A see-through layer over the booklet that, while a scroll runs and until it has been still for SETTLE ms, keeps the
// pointer from reaching the page: an arrow cursor over the text's I-beam, and no mouse moves (no comment buttons
// appearing). Scrolls, clicks and presses go through. Its own view, so turning it on and off redraws only it.
const SETTLE = 150;
class ScrollShield extends View {
  init() { this.on = false; this.last = 0; }
  settle(cx) {
    cx.timer.after(SETTLE, (cx) => {
      if (Date.now() - this.last < SETTLE) return this.settle(cx);
      this.on = false; cx.notify();
    });
  }
  render() {
    return div().id("scroll-shield").absolute().left(0).top(0).size_full()
      .when(this.on, (e) => e.cursor_default().on_mouse_move((_ev, cx) => cx.stop_propagation()))
      .on_scroll_wheel((_ev, cx) => {
        this.last = Date.now();
        if (!this.on) { this.on = true; cx.notify(); this.settle(cx); }
      });
  }
}

// view: the BookletView drawing it (its scroll and mark); none in herdr-app check.
function body({ pages, list, state, t, fallback, width, term, prefs }, cx, view = null) {
  const shown = list.find((x) => x.file === state.file) ?? list[0];
  const tab = agentTabOf(shown.b, fallback);
  const talk = tab ? { tab, file: shown.file, title: shown.b.title ?? "Build booklet" } : null;
  const kids = 2 + (list.length > 1 ? 1 : 0); // the scroll's children before the mark: the reveal's target
  // A comment form opening under a part (its block's window bounds, from the press) is scrolled into view: an
  // invisible mark over where it will be, as the scroll's last child, which scroll_to_item reveals.
  pages.reveal = view && ((bounds) => {
    if (!bounds || view.top == null) return;
    // view.top is the content's top (its bounds move with the scroll), so this is already a content position.
    const top = (bounds.y + bounds.height - view.top) / pages.zoom();
    view.mark = { top: Math.max(0, top - 40), h: FORM_H + 40 };
    view.scroll.scroll_to_item(kids);
  });
  return v_flex().id("booklet-panel").size_full().min_h(0).overflow_y_scrollbar().pl(BUBBLE + 14).pr(16).pt(12).pb(48).gap(10).font_family(FONT).line_height(1.55)
    .when(Boolean(view), (e) => e.track_scroll(view.scroll)
      // The content's top in the window (it moves with the scroll), from each press (seen after the pressed part's own handler); a press drops the mark.
      .on_mouse_down("left", (ev) => { view.mark = null; if (ev.bounds) view.top = ev.bounds.y; })
      .on_hover((over, cx) => { if (!over && pages.hoverEl) { pages.hoverEl = null; cx.notify(); } }))
    // The agent's booklet: its state (and Builder, Update); else (herdr-app check) its file's name.
    .child(term ? statusRow(t, term, cx, prefs) : div().w_full().truncate().text_size(13).text_color(t.muted).child(shown.file.split("/").pop().replace(/\.json$/, "")))
    .when(list.length > 1, (e) => e.child(pages.fold(t, "others", `Other booklets (${list.length - 1})`, () => v_flex().gap(4)
      .children(list.filter((x) => x !== shown).map((x, i) => div().id(`booklet-${i}`).px(8).py(4).rounded(6)
        .on_click((_e, cx) => { state.file = x.file; cx.notify(); })
        .child(md(`other~${i}`, `**${x.b.title ?? "Booklet"}** · ${x.b.meta ?? ""}`, 13)))), cx)))
    .child(pages.draw(shown.b, t, cx, { narrow: width < 700, fit: width - 32, talk }).flex_none())
    .when(Boolean(view?.mark), (e) => e.child(div().absolute().left(0).w(1).top(view.mark.top).h(view.mark.h)));
}

// ---- The booklet card: the booklet builder's progress and the way to the booklet ----
// Drawn in the agent's chat (shepherdr-chat, under /build-booklet), condensed in Summary, and over the Booklet tab
// while it builds. The builder is subagents-shepherdr's (side.js, through globalThis.shepherdr).

// The agent's newest booklet ({ file, b }), or null.
function bookletOf(term, cx) {
  refresh(cx);
  return [...cache.files].filter(([, e]) => e.b?.terminal === term).sort((x, y) => y[1].m - x[1].m)
    .map(([file, e]) => ({ file, b: e.b, at: Number(e.m) * 1000 }))[0] ?? null;
}
const ago = (ms) => {
  const m = Math.floor((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
};
// The agent's panel on its Booklet tab (opened if it's shut).
function showBookletTab(term) {
  setShared("agents-sidebar.changes-goto", { agent: term, tab: "build-booklet", at: Date.now() });
  globalThis.contextPanelShow?.(panes().find((p) => p.terminal === term)?.tab);
}
// When the agent last wrote its conversation (its chat's session file's mtime, ms; 0 unknown), read again every POLL.
const talks = new Map(); // terminal -> { at, ms, busy }
function talkAt(term, cx) {
  const e = talks.get(term) ?? talks.set(term, { at: 0, ms: 0, busy: false }).get(term);
  if (!e.busy && !checking() && Date.now() - e.at > POLL) {
    e.busy = true;
    cx.spawn(async (cx) => {
      try {
        const chat = terminals().find((x) => x.address === term)?.labels?.["herdr-chat.chat"];
        const reg = chat && await readTextFile(`${home()}/.config/herdr-app/data/herdr-chat/chats/${chat}.json`).then(JSON.parse).catch(() => null);
        const st = reg?.sessionFile && await exec("stat", ["-f", "%m", reg.sessionFile]);
        const ms = st?.code === 0 ? Number(st.stdout.trim()) * 1000 : 0;
        if (ms !== e.ms) { e.ms = ms; cx.notify(); }
      } finally { e.at = Date.now(); e.busy = false; }
    });
  }
  return e.ms;
}
function cardState(term, cx) {
  const builder = globalThis.shepherdr?.bookletBuilder?.(term) ?? null, mine = bookletOf(term, cx);
  const building = Boolean(builder?.working);
  // Behind: the agent's conversation was written to after the booklet was.
  const behind = Boolean(mine && talkAt(term, cx) > mine.at + 5000);
  return { builder, mine, building, title: mine?.b?.title ?? "Build booklet",
    // Up to date: a check; behind the conversation: history (time has moved on); none yet: the booklet.
    icon: mine ? (behind ? "history" : "circle-check") : "book-image",
    // A first build's header-only file says "building": true until its content is in (booklet.js's two phases).
    status: building ? (mine && !mine.b?.building ? "Updating the booklet…" : "Building the booklet…")
      : mine ? (behind ? `Booklet generated ${ago(mine.at)}` : "Booklet up to date") : "No booklet yet" };
}
// The subtle way to the builder's chat.
const builderLink = (t, id, term) => h_flex().id(id).gap(4).px(6).py(2).rounded(6).flex_none().cursor_pointer()
  .text_size(12).text_color(t.muted) // no hover style: it may sit in a scroller (the chat)
  .on_click((_e, cx) => { cx.stop_propagation?.(); globalThis.shepherdr?.openBookletBuilder?.(term); })
  .child(ico("bot", 12)).child("Builder");
const stateIcon = (t, st, size) => (st.building
  // The loop (an opacity change too small to see) keeps it redrawing every frame, as shepherdr-chat's spinner does:
  // spin alone only moves when something else redraws.
  ? svg("mods/build-booklet/icons/spinner.svg").size(size).flex_none().spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 }).text_color(t.muted)
  : ico(st.icon, size).text_color(st.icon === "history" ? t.muted : t.foreground));

// The chat's card (shepherdr-chat, under /build-booklet): the booklet's title and state, Builder, Open booklet.
// `key`: unique per place it's drawn.
export function bookletCard(t, term, key, cx) {
  const st = cardState(term, cx);
  return h_flex().id(`booklet-card-${key}`).gap(10).px(12).py(10).rounded(10).border_1().border_color(t.border).items_center()
    .child(stateIcon(t, st, 18))
    .child(v_flex().flex_1().min_w(0).line_height(1.25)
      .child(div().truncate().text_size(13.5).text_color(t.foreground).child(st.title))
      .child(div().truncate().text_size(12).text_color(t.muted).child(st.status)))
    .when(Boolean(st.builder?.address), (e) => e.child(builderLink(t, `booklet-card-builder-${key}`, term)))
    .child(h_flex().id(`booklet-card-open-${key}`).gap(6).px(10).py(4).rounded(6).flex_none().cursor_pointer()
      .border_1().border_color(t.border).text_size(12.5).text_color(t.foreground)
      .on_click((_e, cx) => { cx.stop_propagation?.(); showBookletTab(term); })
      .child("Open booklet"));
}
// ---- Auto update: Update runs by itself when the agent stops working ----
// Per agent, in the context panel's per-agent prefs (ctx.prefs.auto, as github-pr's Auto fix): the panel keeps them with
// the agent's other UI state, and a new agent takes the last one changed.
// One whose panel hasn't opened yet has no entry of its own: read what its panel would show it inheriting (the
// panel's uiOf: last-changed defaults, else its space's last active agent's), as github-pr's autoOn does.
function autoOf(term) {
  const ui = shared("agents-sidebar.context-panel-ui") ?? {}, M = "build-booklet";
  if (ui[term]) return Boolean(ui[term].mods?.[M]?.auto);
  const d = shared("agents-sidebar.context-panel-defaults")?.[M];
  if (d && "auto" in d) return Boolean(d.auto);
  const tab = panes().find((p) => p.terminal === term)?.tab;
  const space = spaces().find((s) => s.tabs.some((x) => x.id === tab))?.id;
  return Boolean(ui[(shared("agents-sidebar.context-panel-last-agent") ?? {})[space]]?.mods?.[M]?.auto);
}

// Every 30s, from agents-sidebar-agents (always shown; its tabJob, as github-pr's Auto fix): each agent with it on that
// isn't working and has talked since its booklet was written (or has none yet) gets it
// updated: once per conversation write (`asked`), so a failed update isn't retried until the agent talks again.
// A state check, not a working → idle edge: a turn shorter than the interval would slip between two ticks.
const asked = new Map(); // terminal -> the conversation's mtime (ms) an update was last asked for
function autoUpdateAll(cx) {
  for (const a of agents()) {
    const term = a.address ?? a.terminal;
    const s = typeof a.status === "object" ? a.status?.state : a.status;
    if (!term || s === "working" || !autoOf(term)) continue;
    const st = cardState(term, cx), talk = talkAt(term, cx);
    // No booklet yet: build one only when Auto-update was ticked on this agent itself (its empty tab), not inherited,
    // so a default of on doesn't start a builder for every idle agent.
    const own = shared("agents-sidebar.context-panel-ui")?.[term]?.mods?.["build-booklet"]?.auto === true;
    if (st.building || !talk || (st.mine ? talk <= st.mine.at + 5000 : !own) || asked.get(term) === talk) continue;
    asked.set(term, talk);
    const cwd = terminals().find((x) => x.address === term)?.cwd;
    globalThis.shepherdr?.buildBooklet?.(term, cwd)?.catch?.(() => {}); // its errors: its toast
  }
}

// The Auto-update checkbox, as github-pr's Auto fix draws it: outlined in the input colour, a tick in the foreground.
const autoBox = (t, id, on, toggle) => h_flex().id(id).gap(6).items_center().flex_none().cursor_pointer()
  .text_size(12.5).text_color(t.foreground)
  .on_click((_e, cx) => { cx.stop_propagation?.(); toggle(cx); })
  .child(div().size(14).flex_none().flex().items_center().justify_center().rounded(3).border_1().border_color(t.input)
    .child(on ? ico("check", 11).text_color(t.foreground) : div()))
  .child("Auto-update");

// The Booklet tab's header line, over the booklet's title: its state, Builder, and Update (Build with none yet).
// `prefs`: the panel's prefs for this tab, for Auto-update.
function statusRow(t, term, cx, prefs = null) {
  const st = cardState(term, cx);
  return h_flex().w_full().gap(8).items_center().text_size(13).text_color(t.muted)
    .child(stateIcon(t, st, 14))
    .child(div().flex_1().min_w(0).truncate().child(st.status))
    .when(Boolean(st.builder?.address), (e) => e.child(builderLink(t, "booklet-header-builder", term)))
    // Auto update: this agent's (autoOf), toggled here. No hover style: it's in the booklet's scroller.
    .when(Boolean(st.mine && prefs && globalThis.shepherdr?.buildBooklet), (e) => {
      const on = Boolean(prefs.auto);
      // prefs is the panel's own object (as shepherdr-files' tree): set it here; the panel saves it as it redraws.
      return e.child(autoBox(t, "booklet-header-auto", on, (cx) => { prefs.auto = !on; cx.notify(); }));
    })
    // While the builder works: there, dimmed (as github-pr's disabled Fix), and does nothing.
    .when(Boolean(globalThis.shepherdr?.buildBooklet), (e) => e.child(h_flex().id("booklet-header-update")
      .px(8).py(2).rounded(6).flex_none().border_1().border_color(t.border).text_size(12).text_color(st.building ? t.dim : t.foreground)
      .when(!st.building, (b) => b.cursor_pointer()
        .on_click((_e, cx) => { cx.stop_propagation?.(); cx.spawn(async () => { try { await globalThis.shepherdr.buildBooklet(term); } catch {} }); cx.notify(); }))
      .child(st.mine ? "Update" : "Build")));
}
(globalThis.shepherdr ??= {}).bookletCard = bookletCard;

// fill: the whole tab body, laid out (padded, scrolled) by the booklet's view, so a wide panel doesn't keep a blank
// detail column.
(globalThis.contextPanel ??= {})["build-booklet"] = {
  fill: true,
  autoUpdateAll, // agents-sidebar-agents runs it on a timer
  header: "Booklet",
  // One line: the booklet (or its builder at work), to the Booklet tab; the builder's chat on the right.
  summary(ctx) {
    const { t, cx } = ctx, term = ctx.agent?.terminal;
    if (!term) return null;
    const st = cardState(term, cx);
    if (!st.building && !st.mine) return null;
    return h_flex().id("booklet-summary").h(30).px(4).gap(8).items_center().flex_none().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(() => ctx.show("build-booklet"))
      .child(stateIcon(t, st, 14))
      .child(div().flex_1().min_w(0).truncate().child(st.status))
      // Just its icon, styled as the folder row's Open In (the Summary isn't a scroller, so a hover style is fine).
      .when(Boolean(st.builder?.address), (e) => e.child(div().id("booklet-summary-builder").size(24).flex().flex_none()
        .items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Builder")
        .on_click((_e, cx) => { cx.stop_propagation(); globalThis.shepherdr?.openBookletBuilder?.(term); })
        .child(ico("bot", 14))));
  },
  render(ctx) {
    const { t, cx } = ctx;
    const list = booklets(ctx);
    const term = ctx.agent?.terminal, start = globalThis.shepherdr?.buildBooklet;
    const building = Boolean(term && globalThis.shepherdr?.bookletBuilder?.(term)?.working);
    if (!list.length) {
      if (building) return v_flex().px(16).pt(12).font_family(FONT).child(statusRow(t, term, cx));
      return v_flex().p(16).gap(12).items_start().text_size(14).text_color(t.muted).font_family(FONT).line_height(1.5)
        .child(cache.at ? "No booklet for this agent yet." : "Loading…")
        .when(Boolean(cache.at && term && start), (e) => e.child(h_flex().gap(12).items_center()
          .child(h_flex().id("build-booklet-ask").gap(6).px(10).py(5).rounded(6)
            .border_1().border_color(t.border).text_color(t.foreground).cursor_pointer()
            .on_click((_e, cx) => { cx.spawn(async () => { try { await start(term, ctx.cwd); } catch {} }); cx.notify(); }) // errors: its toast
            .child(ico("book-image")).child("Build booklet"))
          // Not in the booklet's scroller: set here directly, as the panel's prefs (it saves them as it redraws).
          .when(Boolean(ctx.prefs), (e) => e.child(autoBox(t, "build-booklet-auto", Boolean(ctx.prefs.auto), (cx) => { ctx.prefs.auto = !ctx.prefs.auto; cx.notify(); })))));
    }
    // instanceof: a reload of this mod leaves the panel holding the old class's object.
    if (!(ctx.state.pages instanceof Pages)) ctx.state.pages = new Pages();
    const st = ctx.state, fallback = ctx.agent?.tab ?? ctx.tab ?? null;
    const p = { pages: st.pages, list, state: st, t, fallback, width: ctx.width, term, prefs: ctx.prefs ?? null };
    const status = term ? cardState(term, cx) : null; // the header line redraws when it changes
    const key = JSON.stringify([list.map((x) => [x.file, cache.files.get(x.file)?.m]), ctx.width, fallback, term,
      status && [status.status, status.icon, status.building, status.builder?.address ?? null, Boolean(ctx.prefs?.auto)], t.bg, t.text, t.accent,
      threadsAll(), Object.values(shared(CHAT_QUEUE) ?? {}).map((q) => q.length)]);
    if (checking()) return body(p, cx);
    // The child belongs to the panel that made it, but ctx.state is shared by the panel's instances, so keep one per
    // panel (as subagents-shepherdr's chats): mounting another panel's child failed as released, over and over (blank).
    // A reload of this mod makes a new one (BookletView's class differs).
    let v = VIEWS.get(ctx.panel);
    if (!v || v.of !== BookletView) VIEWS.set(ctx.panel, (v = { of: BookletView, view: null, key: null, making: false, pid: `booklet-${++pids}` }));
    VIEW_PROPS.set(v.pid, p);
    // set_props can't run during a render: from a timer right after it. The view reads its props from VIEW_PROPS, so
    // it goes straight from the old booklet to the new one.
    if (v.view && v.key !== key) {
      v.key = key;
      const view = v.view;
      cx.timer.after(0, (cx) => {
        try { view.set_props({ pid: v.pid, key }); } catch (err) {
          logError(`set_props: ${err?.message}`);
          if (v.view === view) { v.view = null; cx.notify(); }
        }
      });
    }
    if (!v.view && !v.making) {
      v.making = true;
      // Not during the render (cx.new throws there): a timer, as subagents-shepherdr makes its chats.
      cx.timer.after(0, (cx) => {
        try { v.view = cx.new(BookletView, { pid: v.pid, key }); v.key = key; cx.notify(); } finally { v.making = false; }
      });
    }
    if (!v.view) return div();
    // The host can still release it (the tab hidden): make it again.
    try { return v_flex().size_full().min_h(0).child(v.view); } catch (err) {
      if (!/released/.test(err?.message ?? "")) throw err;
      logError(`mount: ${err?.message}`);
      v.view = null;
      cx.timer.after(0, (cx) => cx.notify());
      return div();
    }
  },
};

const mono = () => { const s = settings() ?? {}; return s.font_family ?? s.font ?? "JetBrains Mono"; };

async function newest() {
  const dir = BOOKLETS();
  const r = await exec("/bin/sh", ["-c", `ls -t "${dir}"/*.json 2>/dev/null | head -1`]).catch(() => null);
  return r?.stdout?.trim() || null;
}

// What `herdr-app check` draws: one of everything.
const SAMPLE = {
  title: "Sample", meta: "commit abc123 · 2 files", minutes: 1,
  lid: { sentence: "It does a thing now.", before: ["**Before**"], after: ["**After**"], bullets: [{ k: "You can now", v: "do `x`." }] },
  parts: [{ group: "mod", files: [{ name: "a.js", kind: "new", add: 3, key: true }, { name: "b.js", kind: "del", del: 2 }] }],
  subs: {
    diagram: { rows: [["a"], ["b", "c"]], nodes: { a: { label: "A", sub: "a", kind: "new" }, b: { label: "B", kind: "chg" }, c: { label: "C", kind: "del" } },
      edges: [{ from: "a", to: "b", label: "uses" }, { from: "a", to: "c", cut: true }, { from: "b", to: "c", dashed: true }, { from: "b", to: "a" }] },
    cards: [{ name: "A", kind: "new", is: "a module", studs: "`f()`", sockets: "B", changed: "new" }],
  },
  gears: { diagram: { rows: [["t"], ["m"]], nodes: { t: { label: "click", kind: "gear" }, m: { label: "moves", kind: "gear" } }, edges: [{ from: "t", to: "m" }] }, steps: ["**Trigger**", "**Movement**"] },
  steps: [{ title: "Step", parts: ["a.js"], code: ["+added", "-removed", " same"], why: "because", more: "detail" }],
  bricks: [{ tag: "decision", text: "**Chose** x" }, { tag: "risk", text: "y" }],
  evolution: [{ from: "human", text: "**Asked** for y", more: "z" }, { from: "subagent", text: "a" }, { from: "agent", who: "Codex", text: "b" }],
  quiz: [{ q: "Why?", a: "Because." }],
};
