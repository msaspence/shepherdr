// shepherdr-files: the agent's folder as a Files tab in the context panel (agents-sidebar-context-panel), beside
// Herdr's own (turn that one off in the panel's tab settings). Built on changes-shepherdr's layout: a search box
// filters the files, listed flat or as a tree; picking one opens it in Herdr's native editor, editable.
// Wide, the files are a column beside the editor; narrow, they sit above it (up to half the tab) and fold away.
// Editing: ⌘S saves (refused if the file changed on disk since it was read: Reload or keep editing). A file the
// agent changes reloads by itself while it has no unsaved edits. ⌘-click a name to go to its definition; the
// VS Code button opens the file at the cursor in the person's own VS Code, with its extensions.
// Copies: the panel's 1px loader window; the tab itself is drawn in the panel's render.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, h_resizable, resizable_panel, Editor, EditorState, Input, InputState, Scrollbar, v_virtual_list } from "gpui-base";
import { checking, exec, panes, readTextFile, settings, theme, writeTextFile } from "herdr";

const MOD = "shepherdr-files";
const POLL = 3000;
const WIDE = 560; // from this tab width, the files are a column beside the editor
const ROW = 28;
const GAP = 2; // between list rows
const LIST_W = 260;
const MAX_FILES = 50000;
const PLAIN_ROWS = 1500; // up to this many list rows are plain elements (instant hover); more, a virtual list
const ICON = (name) => `mods/changes-shepherdr/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
// Herdr's editor languages by extension (as Herdr's Files has them).
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const langOf = (path) => { const ext = path.includes(".") ? path.split(".").pop() : "txt"; return LANG[ext] ?? ext; };

// ---- files ----

// The folder's files, relative to it: git's tracked and untracked-but-not-ignored; outside a repo, rg's.
async function listFiles(cwd) {
  const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files", "-co", "--exclude-standard", "-z"], { cwd });
  if (r.code === 0) return [...new Set(r.stdout.split("\0").filter(Boolean))].slice(0, MAX_FILES);
  const g = await exec("rg", ["--files", "--hidden", "-g", "!.git"], { cwd });
  if (g.code === 0 || g.code === 1) return g.stdout.split("\n").filter(Boolean).sort().slice(0, MAX_FILES);
  throw new Error("Couldn't list this folder");
}

// The paths as a tree: { dirs: Map(name -> node), files: [path] }.
export function buildTree(paths) {
  const top = { dirs: new Map(), files: [] };
  for (const path of paths) {
    let n = top;
    for (const p of path.split("/").slice(0, -1)) {
      if (!n.dirs.has(p)) n.dirs.set(p, { dirs: new Map(), files: [] });
      n = n.dirs.get(p);
    }
    n.files.push(path);
  }
  return top;
}

// The tree's rows: [{ dir, path, name, depth, open } | { path, depth }], folders first. Folders start closed (open
// holds the opened ones; all: everything open, while searching). A folder holding only one folder is one row.
export function treeRows(top, open, all) {
  const out = [];
  const walk = (n, prefix, depth) => {
    for (let [name, d] of [...n.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      while (!d.files.length && d.dirs.size === 1) { const [[k, c]] = d.dirs; name += "/" + k; d = c; }
      const path = prefix + name, isOpen = all || open.has(path);
      out.push({ dir: true, path, name, depth, open: isOpen });
      if (isOpen) walk(d, path + "/", depth + 1);
    }
    for (const path of [...n.files].sort()) out.push({ path, depth });
  };
  walk(top, "", 0);
  return out;
}

// ---- go to definition ----

// The identifier at offset in text, or null.
export function wordAt(text, at) {
  const isW = (c) => c != null && /[\w$]/.test(c);
  let a = at, b = at;
  while (isW(text[a - 1])) a--;
  while (isW(text[b])) b++;
  const w = text.slice(a, b);
  return /^[A-Za-z_$][\w$]*$/.test(w) ? w : null;
}

// A line that declares word, in most languages' usual spellings.
// ponytail: a regex search, not a language server: finds declarations by shape, so it misses re-exports and picks
// the first of same-named ones. A real LSP needs a long-lived process to talk to (exec is one-shot): run one as a
// sidecar with `hc run` and talk to it over a socket, if this falls short.
const DEF = (w) => [
  `\\b(function\\*?|class|interface|type|enum|struct|trait|impl|def|fn|func|module|namespace|const|let|var|alias)\\s+${w}\\b`,
  `^\\s*(export\\s+)?(default\\s+)?(static\\s+)?(async\\s+)?(get\\s+|set\\s+)?${w}\\s*\\([^)]*\\)\\s*\\{`, // a method
  `^\\s*${w}\\s*[:=]\\s*(async\\s+)?(function|\\(|[\\w$]+\\s*=>)`, // name: function / name = (…) =>
];

// [{ path, line, col }] where word is declared under root, the open file's first.
async function findDefinition(root, word, current) {
  const args = ["--no-heading", "--line-number", "--column", "--max-count", "3", "--max-columns", "300", "-g", "!*.min.*"];
  const r = await exec("rg", [...args, ...DEF(word).flatMap((p) => ["-e", p]), "."], { cwd: root, timeout: 10000 });
  const hits = r.stdout.split("\n").filter(Boolean).map((l) => {
    const m = /^(?:\.\/)?(.+?):(\d+):(\d+):/.exec(l);
    return m && { path: m[1], line: Number(m[2]), col: Number(m[3]) };
  }).filter(Boolean);
  return hits.sort((a, b) => Number(b.path === current) - Number(a.path === current));
}

// UTF-16 offset of a 1-based line in text.
const offsetOf = (text, line) => { let at = 0; for (let i = 1; i < line && at >= 0; i++) at = text.indexOf("\n", at) + 1 || -1; return Math.max(0, at); };
const lineAt = (text, at) => text.slice(0, at).split("\n").length;

// ---- the view ----

// One per panel (kept in its ctx.state), drawn straight into the panel's render, like changes-shepherdr's.
class Files {
  constructor(tab, sizes, prefs) {
    this.tab = tab; this.sz = sizes; this.prefs = prefs; // prefs: this agent's choices (ctx.prefs): tree
    this.prefs.tree ??= true;
    this.opened = new Set(); // the tree's opened folders
    this.paths = []; this.query = ""; this.at = 0;
    this.sel = null; // the open file, relative to root
    this.code = null; // its EditorState
    this.disk = null; // its text as last read or saved
  }

  agent() {
    return panes().find((p) => p.tab === this.tab && p.terminal);
  }

  find(cx) {
    if (this.input) { this.input.focus(); this.typing = true; cx.notify(); return; }
    const input = (this.input = InputState.new({ placeholder: "Filter files" }));
    input.on("change", (_e, cx) => { this.query = input.value(); cx.notify(); });
    input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    input.on("submit", (_e, cx) => { const f = this.listRows().find((r) => !r.dir); if (f) this.pick(f.path, cx); });
    input.focus();
    this.typing = true;
    cx.notify();
  }

  // Whether a refresh is running. busy is when it started: it runs on the panel's cx, so a panel closed or
  // reloaded mid-refresh drops it and it never finishes (this view outlives the panel): after a minute it's dead.
  running() { return Boolean(this.busy) && Date.now() - this.busy < 60000; }

  refresh(cx) {
    if (this.running()) return;
    const mine = (this.busy = Date.now());
    cx.spawn(async (cx) => {
      try {
        const cwd = this.agent()?.cwd;
        if (!cwd) { this.root = null; this.paths = []; this.error = "No folder"; return; }
        if (cwd !== this.root) { this.root = cwd; this.paths = []; this.tree = null; this.opened = new Set(); this.close(); }
        const paths = await listFiles(cwd);
        if (paths.join("\0") !== this.paths.join("\0")) { this.paths = paths; this.tree = buildTree(paths); }
        this.error = null;
        if (this.sel) await this.sync(cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        if (this.busy !== mine) return; // taken for dead and refreshed again meanwhile
        this.busy = 0; this.at = Date.now();
        cx.notify();
      }
    });
  }

  // The open file changed on disk: reload it while it has no unsaved edits, else mark the conflict.
  async sync() {
    const path = this.sel, text = await readTextFile(`${this.root}/${path}`).catch(() => undefined);
    if (path !== this.sel || !this.code || text === undefined || text === this.disk) return;
    if (text === null) { this.gone = true; return; }
    if (this.code.value() !== this.disk) { this.stale = text; return; }
    const { start } = this.code.selected_range();
    this.code.set_value(text);
    this.code.set_selected_range({ start: Math.min(start, text.length), end: Math.min(start, text.length) });
    this.disk = text; this.stale = null;
  }

  close() {
    this.code?.release();
    this.code = null; this.sel = null; this.disk = null; this.stale = null; this.gone = false; this.fileError = null; this.dirty = false;
  }

  // Opens path (relative to root); line: put the cursor there.
  pick(path, cx, line) {
    if (this.typing) this.input?.blur();
    this.overList = false;
    if (path === this.sel && this.code) { if (line) this.goLine(line); cx.notify(); return; }
    if (this.dirty && !this.confirmDrop) { this.confirmDrop = { path, line }; cx.notify(); return; }
    this.confirmDrop = null;
    this.close();
    this.sel = path;
    const root = this.root;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(`${root}/${path}`);
        if (this.sel !== path) return;
        if (text === null) this.fileError = "This file is no longer available";
        else if (text.includes("\0")) this.fileError = "Binary file";
        else {
          const t = theme();
          const code = (this.code = EditorState.new({ language: langOf(path), value: text, font_family: settings().font_family,
            syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } }));
          this.disk = text;
          code.on("change", (_e, cx) => { const d = code.value() !== this.disk; if (d !== this.dirty) { this.dirty = d; cx.notify(); } });
          if (line) this.goLine(line);
          code.focus();
        }
      } catch {
        if (this.sel === path) this.fileError = "Can't open this file (binary, over 1 MiB, or unreadable)";
      } finally { cx.notify(); }
    });
    cx.notify();
  }

  goLine(line, col = 1) {
    const at = offsetOf(this.code.value(), line) + col - 1;
    this.code.set_selected_range({ start: at, end: at });
    this.code.focus();
  }

  save(cx) {
    const code = this.code, path = this.sel;
    if (!code || !this.dirty) return;
    const text = code.value();
    cx.spawn(async (cx) => {
      try {
        await writeTextFile(`${this.root}/${path}`, text, this.disk);
        if (this.sel === path) { this.disk = text; this.dirty = code.value() !== text; this.stale = null; this.saveError = null; }
      } catch (e) {
        if (this.sel !== path) return;
        // Changed on disk since it was read: offer Reload (dropping these edits) or Overwrite.
        this.stale = (await readTextFile(`${this.root}/${path}`).catch(() => null)) ?? this.stale;
        this.saveError = this.stale != null && this.stale !== this.disk ? null : String(e?.message ?? e);
      } finally { cx.notify(); }
    });
  }

  overwrite(cx) {
    if (this.stale == null) return;
    this.disk = this.stale; this.stale = null;
    this.dirty = true;
    this.save(cx);
  }

  reload(cx) {
    if (this.stale == null) return;
    this.code.set_value(this.stale);
    this.disk = this.stale; this.stale = null; this.dirty = false;
    cx.notify();
  }

  // ⌘-click: the name under the cursor's definition, in this file or another.
  goToDefinition(cx) {
    const code = this.code, root = this.root, current = this.sel;
    if (!code) return;
    const text = code.value(), { start } = code.selected_range(), word = wordAt(text, start);
    if (!word) return;
    const here = lineAt(text, start);
    this.status = `Looking for ${word}…`;
    cx.spawn(async (cx) => {
      try {
        const hits = (await findDefinition(root, word, current)).filter((h) => !(h.path === current && h.line === here));
        const hit = hits[0];
        this.status = hit ? null : `No definition found for ${word}`;
        if (hit) this.pick(hit.path, cx, hit.line);
      } catch (e) {
        this.status = `Go to definition: ${e?.message ?? e}`;
      }
      cx.notify();
      const shown = this.status;
      await cx.sleep(4000);
      if (this.status === shown) { this.status = null; cx.notify(); }
    });
    cx.notify();
  }

  openInVSCode(cx) {
    if (!this.sel) return;
    const at = this.code ? this.code.selected_range().start : 0, text = this.code?.value() ?? "";
    const line = lineAt(text, at), col = at - offsetOf(text, line) + 1;
    cx.spawn(async (cx) => {
      const r = await exec("code", ["-g", `${this.root}/${this.sel}:${line}:${col}`, this.root]).catch((e) => ({ code: 1, stderr: String(e) }));
      this.status = r.code === 0 ? null : `VS Code: ${r.stderr.trim() || "the code command isn't installed (VS Code: Shell Command: Install 'code')"}`;
      cx.notify();
    });
  }

  listRows() {
    const q = this.query.trim().toLowerCase();
    const paths = q ? this.paths.filter((p) => p.toLowerCase().includes(q)) : this.paths;
    if (!this.prefs.tree) return paths.map((path) => ({ path, depth: 0 }));
    return treeRows(q ? buildTree(paths) : (this.tree ?? buildTree([])), this.opened, Boolean(q));
  }

  render(cx, width) {
    if (!this.running() && Date.now() - this.at > POLL && !checking()) this.refresh(cx);
    const t = theme();
    const zoom = Number(settings().zoom) || 1;
    this.w = width;
    const root = v_flex().size_full().min_h(0).text_size(13).text_color(t.foreground)
      .on_size_change((size, cx) => { const h = size.height / zoom; if (h !== this.h) { this.h = h; cx.notify(); } });
    const rows = this.listRows();
    if (width >= WIDE) {
      return root.child(h_resizable(`files-split-${this.tab}`).flex_1().min_h(0)
        .on_resize((sizes, cx) => { if (sizes[0] !== this.sz.listW) { this.sz.listW = sizes[0]; cx?.notify(); } })
        .child(resizable_panel().size(this.sz.listW ?? LIST_W).size_range(160, Math.max(160, this.w - 240))
          .child(v_flex().size_full().min_h(0).child(this.toolbar(t, false)).child(this.list(t, rows, null))))
        .child(resizable_panel().child(v_flex().size_full().min_h(0).border_l_1().border_color(t.border).child(this.editor(t)))));
    }
    // Narrow: the files above the editor, up to half the tab; folded, they show over it while searching.
    const listEl = this.list(t, rows, Math.max(Math.min(rows.length * (ROW + GAP) + 8, this.h ? this.h / 2 : Infinity), 36));
    return root.child(this.toolbar(t, true))
      .when(!this.collapsed, (el) => el.child(listEl.border_b_1().border_color(t.border)))
      .child(v_flex().flex_1().min_h(0).relative().child(this.editor(t))
        .when(Boolean(this.collapsed && (this.typing || this.overList)), (el) => el.child(div().id("files-over").absolute().top(0).left(0).right(0)
          .bg(t.chrome).border_b_1().border_color(t.border).shadow_lg()
          .on_hover((over, cx) => { if (over !== this.overList) { this.overList = over; cx.notify(); } })
          .child(listEl))));
  }

  // The folder's name, the search, the list / tree switch and, narrow, the fold button.
  toolbar(t, narrow) {
    const pad = 8, gap = 6, right = pad + (narrow ? 2 : 1) * (26 + gap);
    const colW = narrow ? this.w - 1 : (this.sz.listW ?? LIST_W);
    const open = Boolean(this.typing);
    const btn = (id, tip, icon, click) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6)
      .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(click).child(svg(icon).size(15));
    return h_flex().id("files-bar").h(40).flex_none().px(pad).gap(gap).items_center().relative().border_b_1().border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().px(4).text_size(12).text_color(t.dim).child(this.root?.split("/").pop() ?? ""))
      .child(btn("files-tree", this.prefs.tree ? "Change to list" : "Change to tree", ICON(this.prefs.tree ? "list-tree" : "list"),
        (_e, cx) => { this.prefs.tree = !this.prefs.tree; cx.notify(); }))
      .when(narrow, (el) => el.child(btn("files-fold", this.collapsed ? "Show files" : "Hide files", ICON(this.collapsed ? "panel-top-open" : "panel-top-close"),
        (_e, cx) => { this.collapsed = !this.collapsed; cx.notify(); })))
      .child(h_flex().id("files-search").absolute().top(6).h(28).right(right)
        .w(open ? Math.max(28, colW - pad - right) : 28).transition("width", { duration: 160, easing: "ease-out" })
        .overflow_hidden().px(7).gap(6).items_center().rounded(7).border_1()
        .border_color(open ? t.accent : "#00000000").when(open, (el) => el.bg(t.chrome).cursor_text())
        .when(!open, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Filter files"))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.find(cx); })
        .on_key_down((e, cx) => { if (e.key === "escape") { this.input?.blur(); cx.stop_propagation(); } })
        .child(svg(CHROME("search")).size(13).flex_none().text_color(this.query.trim() && !open ? t.accent : open ? t.muted : t.foreground))
        .when(Boolean(this.input), (el) => el.child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12))));
  }

  // The files; height: fixed (narrow), else it fills its column.
  list(t, rows, height) {
    const indent = (depth) => 8 + depth * 14;
    const empty = this.error || (!this.at ? "Loading files…" : this.paths.length ? "No files match" : "No files");
    const row = (r) => {
      if (r.dir) return h_flex().w_full().h(ROW).pl(indent(r.depth)).pr(8).gap(6).items_center().rounded(7).hover((s) => s.bg(t.hover))
        .child(svg(CHROME(r.open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim))
        .child(svg(CHROME("folder")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(r.name));
      const parts = r.path.split("/"), fname = parts.pop();
      return h_flex().w_full().h(ROW).pl(this.prefs.tree ? indent(r.depth) + 18 : 8).pr(8).gap(8).items_center().rounded(7)
        .when(this.sel === r.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .child(this.prefs.tree ? div().flex_1().min_w(0).truncate().child(fname)
          : h_flex().flex_1().min_w(0).child(div().flex_1().min_w(0).max_w_full().truncate().text_color(t.dim).child(parts.length ? parts.join("/") + "/" : ""))
            .child(div().flex_none().max_w(260).truncate().child(fname)))
        .when(this.sel === r.path && this.dirty, (e) => e.child(div().size(7).flex_none().rounded_full().bg(t.foreground)));
    };
    const keyOf = (r) => (r.dir ? "d:" : "f:") + r.path;
    const click = (r, cx) => {
      if (r.dir) { this.opened[r.open ? "delete" : "add"](r.path); cx.notify(); }
      else this.pick(r.path, cx);
    };
    const byKey = new Map(rows.map((r) => [keyOf(r), r]));
    // Plain rows hover at once; a virtual list's rows are drawn during layout, so their hover lags a frame
    // behind. Only a long list (a flat or searched big repo) is virtual.
    const body = !rows.length ? div().p(12).text_size(12).text_color(t.dim).child(empty)
      : rows.length <= PLAIN_ROWS ? v_flex().id("files-list").absolute().inset_0().overflow_y_scroll().px(4).gap(GAP)
        .children(rows.map((r) => row(r).id(keyOf(r)).flex_none().on_click((_e, cx) => click(r, cx))))
      : v_virtual_list("files-list", rows.length, ROW + GAP, (i) => keyOf(rows[i]), (range) => rows.slice(range.start, range.end).map((r) => div().pb(GAP).child(row(r))))
        .absolute().inset_0().px(4).on_item_click((key, cx) => { const r = byKey.get(key); if (r) click(r, cx); });
    return div().relative().min_h(0).when(height == null, (e) => e.flex_1()).when(height != null, (e) => e.h(height).flex_none())
      .child(body)
      .child(Scrollbar.vertical("files-list").absolute().inset_0());
  }

  // The open file in Herdr's editor, under a bar with its path, the unsaved dot, Save and Open in VS Code.
  editor(t) {
    const size = Number(settings().font_size) || 12;
    const btn = (id, label, tip, click, strong) => div().id(id).h(24).px(8).flex().flex_none().items_center().rounded(6).cursor_pointer()
      .text_size(12).text_color(strong ? t.foreground : t.muted).when(Boolean(strong), (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(click).child(label);
    const bar = h_flex().h(40).flex_none().px(10).gap(6).items_center().border_b_1().border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(this.sel ?? ""))
      .when(this.dirty, (e) => e.child(btn("files-save", "Save", "Save (⌘S)", (_e, cx) => this.save(cx), true)))
      .when(Boolean(this.sel), (e) => e.child(div().id("files-vscode").size(24).flex().flex_none().items_center().justify_center().rounded(6)
        .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open in VS Code at the cursor")
        .on_click((_e, cx) => this.openInVSCode(cx))
        .child(svg(`mods/${MOD}/vscode.svg`).size(14))));
    // A notice under the bar: unsaved edits in the way of another file, a disk change, or a status line.
    const notice = (text, actions = []) => h_flex().flex_none().px(10).py(6).gap(6).items_center().bg(t.raised).border_b_1().border_color(t.border)
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child(text)).children(actions);
    const cd = this.confirmDrop;
    const notices = [
      cd && notice(`Unsaved changes to ${this.sel?.split("/").pop()}`, [
        btn("files-drop", "Discard", "Discard the changes and open the other file", (_e, cx) => { this.dirty = false; this.pick(cd.path, cx, cd.line); }),
        btn("files-keep", "Keep editing", "", (_e, cx) => { this.confirmDrop = null; cx.notify(); }, true)]),
      this.stale != null && this.stale !== this.disk && notice("Changed on disk since it was opened", [
        btn("files-reload", "Reload", "Drop your edits and load the file from disk", (_e, cx) => this.reload(cx)),
        btn("files-overwrite", "Overwrite", "Save your version over it", (_e, cx) => this.overwrite(cx))]),
      this.gone && notice("This file was deleted on disk; saving writes it again"),
      this.saveError && notice(`Couldn't save: ${this.saveError}`),
      this.status && notice(this.status),
    ].filter(Boolean);
    const body = this.code
      ? div().id("files-editor").flex_1().min_h(0).flex().flex_col()
        .on_key_down((e, cx) => { if (e.keystroke === "cmd-s") { this.save(cx); cx.stop_propagation(); } })
        .on_mouse_up("left", (e, cx) => { if (e.modifiers.platform) this.goToDefinition(cx); })
        .child(Editor.new(this.code).font_family(settings().font_family ?? "JetBrains Mono").text_size(size).flex_1().min_h(0))
      : div().p(12).text_size(12).text_color(t.dim).child(this.fileError || (this.sel ? "Loading…" : this.paths.length ? "Select a file to edit it" : ""));
    return v_flex().flex_1().min_h(0).child(bar).children(notices).child(body);
  }
}

(globalThis.contextPanel ??= {})[MOD] = {
  // Lays itself out: the panel gives it the whole tab body, unscrolled.
  fill: true,
  render: (ctx) => {
    // A reloaded module starts over with its new code.
    if (!(ctx.state.view instanceof Files)) ctx.state.view = new Files(ctx.tab, (ctx.state.sizes ??= {}), ctx.prefs);
    // The view outlives a panel (kept state), but each panel has its own prefs object: point it at this one's.
    ctx.state.view.prefs = ctx.prefs; ctx.prefs.tree ??= true;
    return ctx.state.view.render(ctx.cx, ctx.width);
  },
};

export default class Loader extends View {
  render() { return div(); } // the panel's loader window
}

// Run under `herdr-app check`.
export function check() {
  const tree = buildTree(["src/lib/a.js", "src/lib/b.js", "src/c.js", "top.md", "x/y/z.js"]);
  const s = (rows) => rows.map((r) => `${r.depth}${r.dir ? r.name + "/" : r.path}`).join();
  if (s(treeRows(tree, new Set())) !== "0src/,0x/y/,0top.md") throw new Error(`treeRows closed: ${s(treeRows(tree, new Set()))}`);
  const all = s(treeRows(tree, new Set(), true));
  if (all !== "0src/,1lib/,2src/lib/a.js,2src/lib/b.js,1src/c.js,0x/y/,1x/y/z.js,0top.md") throw new Error(`treeRows all: ${all}`);
  if (wordAt("foo(barBaz, 1)", 6) !== "barBaz" || wordAt("a + b", 2) !== null || wordAt("$el.x", 1) !== "$el") throw new Error("wordAt");
  const text = "a\nbb\nccc";
  if (offsetOf(text, 1) !== 0 || offsetOf(text, 3) !== 5 || lineAt(text, 5) !== 3) throw new Error("offsetOf / lineAt");
  const re = DEF("render").map((p) => new RegExp(p));
  const hit = (l) => re.some((r) => r.test(l));
  if (!hit("  render(cx, width) {") || !hit("export function render(x) {") || !hit("const render = (x) => 1") || hit("this.render(cx);"))
    throw new Error("DEF");
}
