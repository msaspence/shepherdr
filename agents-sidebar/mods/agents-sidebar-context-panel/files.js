// Herdr's Files panel (the herdr-files.js copy), with comments inline. A file that has some is drawn as its lines, each
// followed by what's on it: the agent's PR review threads (github-pr's cards; a click opens a reply under one) and the
// comments kept on the file (changes-shepherdr's comments.js, through its registry: cards with Resolve, resolved ones
// hidden unless the header's switch shows them). Every other file keeps Herdr's own editor preview.
// Commenting: select lines in the editor and click Comment, or click a line number in the lines view (Shift+click
// stretches the pick); the form opens under the lines. Thread lines are the PR head's, so uncommitted edits above a
// thread can shift it; a kept comment's lines follow the file's edits (comments.js reanchor).
import { div, list } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { panes, settings, theme } from "herdr";
import Files from "./herdr-files.js";

const SYNTAX = (t) => ({ keyword: t.ansi5, string: t.ansi3, number: t.ansi6, comment: t.dim, type: t.ansi6, function: t.ansi4, tag: t.ansi4 });
const comments = () => globalThis.contextPanel?.["changes-shepherdr"]; // its comments.js, when it's loaded

export default class FilesWithComments extends Files {
  init(p, cx) {
    this.tab = p?.tab; // the panel's tab, for its agent
    super.init(p, cx);
  }

  agent() {
    return panes().find((p) => p.tab === this.tab && p.terminal);
  }

  // The shown file's threads, [{ pr, th }]. Their paths are the repo's; the file's is under the pane's folder, so
  // it's matched by its longest suffix with threads, no shorter than its path under the agent's folder.
  threads() {
    const gh = globalThis.contextPanel?.["github-pr"];
    const agent = this.agent();
    if (!gh?.threadsOn || !agent?.cwd || !this.file || !this.code) return [];
    const full = `${this.root}/${this.file}`;
    const min = full.startsWith(`${agent.cwd}/`) ? full.length - agent.cwd.length - 1 : 0;
    const parts = full.split("/");
    for (let k = 1; k < parts.length; k++) {
      const path = parts.slice(k).join("/");
      if (path.length < min) break;
      const found = gh.threadsOn(agent.cwd, agent.branch, agent.terminal, path);
      if (found.length) return found;
    }
    return [];
  }

  // The file's lines (syntax colored when changes-shepherdr's tokenizer is loaded), each followed by its threads.
  items(text, found) {
    const key = `${this.file}\n${found.map((f) => `${f.th.id}:${f.th.line}:${f.th.comments.length}`).join()}`;
    if (this.cached?.text === text && this.cached.key === key) return this.cached.items;
    const ch = comments(), lang = ch?.langOf?.(this.file);
    const items = [];
    let open = false;
    text.split("\n").slice(0, 5000).forEach((line, i) => {
      const row = { key: `l${i}`, n: i + 1, text: line.replace(/\t/g, "    ") || " " };
      if (lang) ({ tokens: row.tokens, open } = ch.tokenize(row.text, lang, open));
      items.push(row);
      for (const f of found) if ((f.th.side ?? "RIGHT") === "RIGHT" && f.th.line === i + 1) items.push({ key: `t${f.th.id}`, ...f });
    });
    this.cached = { text, key, items };
    return items;
  }

  // Lines picked to comment on: the form opens under them, its field focused.
  pick(a, b, extend, cx) {
    const ch = comments();
    if (!ch?.submitComment) return;
    const p = this.picked;
    this.picked = extend && p?.file === this.file ? { ...p, b } : { file: this.file, a, b };
    if (this.editing) { this.editing = null; this.draft?.set_value(""); } // a new pick leaves the comment being edited
    this.replying = null; // and the thread being replied to
    this.draft ??= ch.commentDraft("Comment on these lines", (text, cx) => this.send(text, cx), (cx) => cx.notify());
    this.draft.focus();
    cx.notify();
  }

  // An unsent comment's pencil: the form on its lines, holding its text; Save puts the new text in its place.
  edit(c, cx) {
    this.pick(c.start, c.end, false, cx);
    this.editing = c.id;
    this.draft.set_value(c.text);
  }

  // A sent comment's Reply: the form on its lines, under it; Reply adds to its thread.
  reply(c, cx) {
    this.pick(c.start, c.end, false, cx);
    this.replying = c.id;
  }

  sendLabel() {
    return this.editing ? "Save" : this.replying ? "Reply" : "Send to chat";
  }

  send(text, cx, submit = false) {
    const { file, a, b } = this.picked;
    if (this.editing) { comments().updateComment(`${this.root}/${file}`, this.editing, text); this.endPick(cx); return; }
    if (this.replying) {
      const abs = `${this.root}/${file}`, c = comments().fileComments(abs).find((x) => x.id === this.replying);
      if (c) comments().replyComment(this.tab, abs, this.agent()?.cwd, c, text);
      this.endPick(cx);
      return;
    }
    comments().submitComment(this.tab, `${this.root}/${file}`, this.agent()?.cwd, { start: Math.min(a, b), end: Math.max(a, b), old: false, text }, submit);
    this.endPick(cx);
  }

  endPick(cx) {
    this.picked = null; this.editing = null; this.replying = null;
    this.draft?.set_value("");
    cx.notify();
  }

  // The editor's selection as lines (a selection ending at a line's start leaves that line out).
  pickSelection(cx) {
    const v = this.code.value(), { start, end } = this.code.selected_range();
    const line = (at) => v.slice(0, at).split("\n").length;
    const last = end > start && v[end - 1] === "\n" ? end - 1 : end;
    this.pick(line(start), line(last), false, cx);
  }

  render(cx) {
    const base = super.render(cx); // Herdr's: it also keeps the folder and file loaded
    const ch = comments();
    if (!this.file || !this.code) return base;
    const abs = `${this.root}/${this.file}`, found = this.threads();
    const pk = this.picked?.file === this.file ? this.picked : null;
    ch?.reanchor?.(abs, this.code.value()); // comments follow the file's edits
    const kept = ch?.fileComments?.(abs) ?? [];
    if (found.length || kept.length || pk) return this.lines(abs, found, pk);
    if (!ch?.submitComment) return base;
    const t = theme();
    return base.relative().child(div().id("files-comment").absolute().bottom(12).right(16).px(10).py(5).rounded(8).cursor_pointer()
      .bg(t.raised).border_1().border_color(t.border).text_size(12).text_color(t.muted).shadow_sm()
      .hover((s) => s.text_color(t.foreground)).tooltip("Comment on the selected lines")
      .on_click((_e, cx) => this.pickSelection(cx)).child("Comment"));
  }

  // The file as its lines, each followed by its threads, kept comments and (under the picked lines) the form.
  lines(abs, found, pk) {
    const t = theme(), size = Number(settings().font_size) || 12, height = Math.ceil(size * 1.8);
    const ch = comments(), gh = globalThis.contextPanel?.["github-pr"], store = (this.replies ??= {});
    const W = this.bodyW || 320;
    const shown = ch?.fileComments?.(abs) ?? []; // resolved ones too: drawn collapsed
    const end = pk && Math.max(pk.a, pk.b);
    const where = pk && `${this.file.split("/").pop()}:${ch.lineSpan(Math.min(pk.a, pk.b), end)}`;
    const pressX = () => (this.press?.x ?? -1) / (Number(settings().zoom) || 1);
    const formClick = (cx) => {
      const hit = ch.formHit(pressX(), W, this.sendLabel());
      if (hit === "send" || hit === "fix") { const text = this.draft.value().trim(); if (text) this.send(text, cx, hit === "fix"); }
      else if (hit === "cancel") this.endPick(cx);
    };
    const items = this.items(this.code.value(), found).flatMap((it) => {
      if (it.th) return gh ? ch.prThreadItems(gh, store, it.pr, it.th, { w: W, agent: this.agent()?.terminal }) : [];
      // A reply's form closes its comment's card (comments.js `joined`), right under it.
      const joined = Boolean(pk && this.replying);
      const after = shown.filter((c) => !c.old && c.end === it.n && !(pk && c.id === this.editing)).map((c) => ({ key: `c${c.id}`, id: c.id,
        el: () => ch.commentCard(t, c, { w: W, open: joined && c.id === this.replying }),
        click: (cx) => {
          const which = ch.actionHit(c, pressX(), W);
          if (which === "edit") this.edit(c, cx);
          else if (which === "reply") this.reply(c, cx);
          else if (which) { ch.cardAction(abs, c, which); cx.notify(); }
        } }));
      if (it.n === end && this.draft) {
        const at = joined ? after.findIndex((x) => x.id === this.replying) : -1;
        after.splice(at < 0 ? after.length : at + 1, 0, { key: "form", el: () => ch.commentForm(t, { where, input: this.draft, w: W, joined: at >= 0 }) },
          { key: "form-btns", el: () => ch.commentFormButtons(t, { where: at >= 0 ? "" : where, input: this.draft, w: W, send: this.sendLabel(), joined: at >= 0 }), click: formClick });
      }
      return [it, ...after];
    });
    const byKey = new Map(items.map((it) => [it.key, it]));
    const gutter = Math.ceil(String(items.length).length * size * 0.64) + 8;
    const code = (r) => !r.tokens ? div().flex_1().min_w(0).truncate().child(r.text)
      : h_flex().flex_1().min_w(0).overflow_hidden().children(r.tokens.map(([s, kind]) => div().flex_none().whitespace_nowrap()
        .when(Boolean(kind), (e) => e.text_color(SYNTAX(t)[kind])).child(s)));
    const id = `files-lines-${this.file}`;
    const inPick = (n) => Boolean(pk) && n >= Math.min(pk.a, pk.b) && n <= Math.max(pk.a, pk.b);
    const toggle = ch?.resolvedToggle?.(t, abs, "files-resolved", found.filter(({ th }) => th.resolved).length);
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←"))
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(this.file))
        .children(toggle ? [toggle] : []))
      .child(div().id("files-lines").flex_1().min_h(0).relative()
        .on_mouse_down("left", (e) => { this.press = { x: e.local_position?.x, shift: e.modifiers.shift }; })
        .on_mouse_move((_e, cx) => cx.notify()) // the measured list restyles a hovered button only when drawn again
        .on_size_change((sz, cx) => { const w = sz.width / (Number(settings().zoom) || 1); if (w !== this.bodyW) { this.bodyW = w; cx.notify(); } })
        .on_key_down((e, cx) => { if (e.key === "escape" && this.picked) { this.endPick(cx); cx.stop_propagation(); } })
        .font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(list(id, items.length, (i) => items[i].key, (i) => items[i].el ? items[i].el(t)
          : h_flex().w_full().h(height).gap(10).pl(4).when(inPick(items[i].n), (e) => e.bg(t.accent + "26"))
            .child(div().w(gutter).h_full().flex().flex_none().items_center().justify_end().pr(2).cursor_pointer().rounded(3)
              .text_color(inPick(items[i].n) ? t.background : t.dim).when(inPick(items[i].n), (e) => e.bg(t.accent)).child(String(items[i].n)))
            .child(code(items[i])))
          .size_full().on_item_click((key, cx) => {
            const it = byKey.get(key), { shift } = this.press ?? {};
            if (it?.click) it.click(cx, pressX());
            else if (it?.n && pressX() <= gutter + 14) this.pick(it.n, it.n, shift, cx); // the line number (rows take no handlers)
          }))
        .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0()));
  }
}
