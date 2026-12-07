// build-booklet: a Build Booklet drawn natively. A booklet explains a change an agent made the way LEGO instructions
// explain a model: box lid, parts list, sub-assemblies, gear train, build steps, loose bricks, a quick check. The
// build-booklet skill writes it as JSON (see RECIPE.md for the format).
// props.file: the booklet's JSON; none: the newest in ~/build-booklets. Redraws when the file changes.
import { View, div, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, home, props, readTextFile, settings, theme, watchFolder } from "herdr";

// Atkinson Hyperlegible (Braille Institute, OFL, in fonts/): easy-to-tell-apart letters, and a real bold, which
// Herdr's Geist UI font draws at the normal weight here.
const FONT = "Atkinson Hyperlegible"; // its Bold face is what font_black (900) gets: font_bold (700) gets Regular
const BOX_W = 210, BOX_H = 60, COL_GAP = 32, ROW_GAP = 66; // diagram boxes and the room between them (arrows, labels)
const ICON = { new: "➕", chg: "✏️", del: "➖", old: "▫️", gear: "⚙️" };
const KEY = [["new", "new"], ["chg", "changed"], ["del", "removed"], ["old", "untouched"], ["gear", "flow"]];
const TAG = { decision: "gear", risk: "del", untested: "chg", todo: "old" }; // a loose brick's tag → its colour
const SECTIONS = [["lid", "📦", "Box lid"], ["parts", "🧰", "Parts list"], ["subs", "🧩", "Sub-assemblies"],
  ["gears", "⚙️", "Gear train"], ["steps", "🔨", "Build steps"], ["bricks", "⚠️", "Loose bricks"], ["quiz", "✅", "Check your build"]];

const colors = (t) => ({ new: t.ansi2, chg: t.ansi3, del: t.ansi1, old: t.muted, gear: t.ansi4 });
const tint = (c, a) => (/^#[0-9a-f]{6}/i.test(c ?? "") ? c.slice(0, 7) + a : c);
// A booklet's inline text: **bold** and `code`, paragraphs split by blank lines. Its own, not TextView.markdown, which
// draws **bold** at the normal weight, and bold is what the page is skimmed by. Laid out word by word so it wraps;
// pieces with no space between them (`code`.) stay one word. `_id` is unused: kept so calls read like TextView's.
function md(_id, text, size = 16) {
  const t = theme();
  const para = (p) => {
    const words = [[]];
    // Bold first, then code inside or outside it: "**calls `x`**" is bold text with bold code.
    p.split(/(\*\*[^*]+\*\*)/).forEach((chunk) => {
      const bold = /^\*\*[^*]+\*\*$/.test(chunk);
      (bold ? chunk.slice(2, -2) : chunk).split(/(`[^`]+`)/).forEach((seg) => {
        if (!seg) return;
        if (/^`[^`]+`$/.test(seg)) { words.at(-1).push([bold ? "bc" : "c", seg.slice(1, -1)]); return; } // code keeps its spaces
        seg.split(/(\s+)/).forEach((w) => {
          if (/^\s+$/.test(w)) { if (words.at(-1).length) words.push([]); }
          else if (w) words.at(-1).push([bold ? "b" : "", w]);
        });
      });
    });
    return h_flex().flex_wrap().items_baseline().gap_x(size * 0.3).children(words.filter((w) => w.length).map((w) =>
      h_flex().items_baseline().children(w.map(([s, x]) => s.includes("c")
        ? div().px(5).rounded(4).bg(t.raised).font_family(mono()).text_size(size * 0.86).when(s === "bc", (e) => e.font_black()).child(x)
        : div().when(s === "b", (e) => e.font_black()).child(x)))));
  };
  return v_flex().gap(size * 0.6).text_size(size).children(String(text ?? "").split(/\n\s*\n/).map(para));
}

// Rows of boxes, each row centred; a box's top-left, by node id.
function layout(d) {
  const span = (n) => n * (BOX_W + COL_GAP) - COL_GAP;
  const width = span(Math.max(1, ...d.rows.map((r) => r.length)));
  const pos = {};
  d.rows.forEach((row, ri) => row.forEach((id, ci) => {
    pos[id] = { x: (width - span(row.length)) / 2 + ci * (BOX_W + COL_GAP), y: ri * (BOX_H + ROW_GAP), row: ri };
  }));
  return { pos, width, height: d.rows.length * (BOX_H + ROW_GAP) - ROW_GAP };
}

// An edge's line: a curve down to the next row or sideways within one. One that goes up, or skips a row, would cut
// through the boxes between, so it leaves its box through the gap beside its row (above if it goes up), runs round
// the right of the diagram in its own lane (`lane` x), and comes in through the gap beside the target's row.
// `path(stroke)`: the line on a PathBuilder; its end and direction there (for the arrowhead); its middle (the label).
function route(a, b, lane) {
  if (a.row !== b.row && b.row - a.row !== 1) {
    const up = b.row < a.row, gap = 18, x0 = a.x + BOX_W * 0.8, x1 = b.x + BOX_W * 0.8;
    const sy = up ? a.y : a.y + BOX_H, gy0 = up ? a.y - gap : a.y + BOX_H + gap;
    const ey = up ? b.y + BOX_H : b.y, gy1 = up ? b.y + BOX_H + gap : b.y - gap;
    return { e: { x: x1, y: ey }, dir: { x: 0, y: up ? -1 : 1 }, mid: { x: lane, y: (gy0 + gy1) / 2 }, side: true,
      path: (pb) => pb.move_to(x0, sy).line_to(x0, gy0).line_to(lane, gy0).line_to(lane, gy1).line_to(x1, gy1).line_to(x1, ey) };
  }
  let s, e;
  const horiz = a.row === b.row;
  if (horiz) {
    const ltr = a.x < b.x;
    s = { x: ltr ? a.x + BOX_W : a.x, y: a.y + BOX_H / 2 };
    e = { x: ltr ? b.x : b.x + BOX_W, y: b.y + BOX_H / 2 };
  } else {
    s = { x: a.x + BOX_W / 2, y: a.y + BOX_H };
    e = { x: b.x + BOX_W / 2, y: b.y };
  }
  const c1 = horiz ? { x: (s.x + e.x) / 2, y: s.y } : { x: s.x, y: (s.y + e.y) / 2 };
  const c2 = horiz ? { x: (s.x + e.x) / 2, y: e.y } : { x: e.x, y: (s.y + e.y) / 2 };
  const mid = { x: (s.x + 3 * c1.x + 3 * c2.x + e.x) / 8, y: (s.y + 3 * c1.y + 3 * c2.y + e.y) / 8 };
  const dir = horiz ? { x: Math.sign(e.x - s.x), y: 0 } : { x: 0, y: 1 };
  return { e, dir, mid, path: (pb) => pb.move_to(s.x, s.y).cubic_bezier_to(e.x, e.y, c1.x, c1.y, c2.x, c2.y) };
}

export default class BuildBooklet extends View {
  init(_props, cx) {
    this.booklet = null;
    this.error = null;
    this.open = new Set(); // the More and Answer folds opened
    if (checking() && !props()?.file) { this.booklet = SAMPLE; return; }
    cx.spawn(async (cx) => {
      this.file = props()?.file ?? await newest();
      if (!this.file) { this.error = "No booklets in ~/build-booklets yet. Ask an agent for a build booklet."; cx.notify(); return; }
      const dir = this.file.replace(/\/[^/]*$/, "");
      for (;;) {
        try {
          this.booklet = JSON.parse(await readTextFile(this.file));
          this.error = null;
        } catch (e) {
          this.error = `Can't read ${this.file}: ${e?.message ?? e}`; // a half-written file: the next change fixes it
        }
        cx.notify();
        // Any change in the folder rereads this one file: cheap, and the agent may rewrite it while you read.
        // [] is a cancelled watch (the copy closed).
        if (!(await watchFolder(dir)).length) return;
      }
    });
  }

  render(cx) {
    const t = theme();
    const page = v_flex().id("root").size_full().font_family(FONT).line_height(1.55).bg(t.background).text_color(t.foreground).overflow_y_scrollbar();
    const b = this.booklet;
    if (!b) return page.child(div().p(32).text_size(16).text_color(this.error ? t.ansi1 : t.muted).child(this.error ?? "Loading…"));
    const c = colors(t);
    // flex_none: its full height, scrolled, rather than squeezed into the pane's.
    const body = v_flex().flex_none().w_full().max_w(900).mx_auto().px(32).pt(28).pb(96).gap(6)
      .child(div().text_size(30).font_black().line_height(1.25).child(`📦 ${b.title ?? "Build booklet"}`))
      .child(div().text_size(14).text_color(t.muted).child([b.meta, b.minutes && `~${b.minutes} min read`].filter(Boolean).join(" · ")))
      .child(h_flex().flex_wrap().gap(8).mt(12).children(KEY.map(([k, label]) => this.chip(t, c, k, label))));
    if (this.error) body.child(div().text_size(14).text_color(t.ansi1).child(this.error));
    const parts = {
      lid: b.lid && (() => this.lid(t, c, b.lid)),
      parts: b.parts?.length && (() => this.parts(t, c, b.parts)),
      subs: b.subs && (() => this.subs(t, c, b.subs)),
      gears: b.gears && (() => this.gears(t, c, b.gears)),
      steps: b.steps?.length && (() => this.steps(t, c, b.steps, cx)),
      bricks: b.bricks?.length && (() => this.bricks(t, c, b.bricks)),
      quiz: b.quiz?.length && (() => this.quiz(t, c, b.quiz, cx)),
    };
    for (const [key, icon, title] of SECTIONS) {
      if (!parts[key]) continue;
      body.child(div().mt(44).pt(14).border_t_2().border_color(t.border).text_size(24).font_black().child(`${icon}  ${title}`));
      // A section that throws shows its error in its place: Herdr reports none and drops the rest.
      try { body.child(parts[key]()); } catch (e) { body.child(div().text_size(14).text_color(t.ansi1).child(`${key}: ${e?.stack ?? e}`)); }
    }
    return page.child(body);
  }

  chip(t, c, kind, label, { big = false, extra = null } = {}) {
    return h_flex().gap(6).items_center().px(12).py(big ? 6 : 3).rounded(999).border_2().border_color(c[kind])
      .bg(tint(c[kind], "26")).text_color(c[kind]).text_size(big ? 16 : 14).font_black()
      .child(`${ICON[kind] ?? ""} ${label}`)
      .when(Boolean(extra), (e) => e.child(div().text_size(13).font_family(mono()).opacity(0.85).child(extra)));
  }

  card(t, color) {
    return v_flex().gap(6).p(18).rounded(14).border_2().border_color(color ?? t.border).bg(t.surface);
  }

  lid(t, c, lid) {
    const side = (kind, label, lines, id) => this.card(t, c[kind]).flex_1().min_w(0)
      .child(div().text_size(12).font_black().text_color(t.muted).child(label))
      .children((lines ?? []).map((l, i) => md(`${id}-${i}`, l)));
    return v_flex().gap(14).mt(10)
      .child(h_flex().pl(20).pr(18).py(16).rounded(12).border_l(6).border_color(c.gear).bg(t.surface)
        .child(div().flex_1().min_w(0).text_size(22).font_black().line_height(1.4).child(lid.sentence ?? "")))
      .when(Boolean(lid.before || lid.after), (e) => e.child(h_flex().gap(14).items_center()
        .child(side("del", "BEFORE", lid.before, "before"))
        .child(div().text_size(28).text_color(t.muted).child("→"))
        .child(side("new", "AFTER", lid.after, "after"))))
      .children((lid.bullets ?? []).map((x, i) => h_flex().gap(8).items_start()
        .child(div().text_size(16).text_color(t.muted).child("•"))
        .child(div().flex_1().min_w(0).child(md(`lid-b${i}`, `**${x.k}:** ${x.v}`)))));
  }

  parts(t, c, groups) {
    return v_flex().gap(14).mt(10).children(groups.map((g) => v_flex().gap(8)
      .child(div().text_size(17).font_black().child(g.group))
      .child(h_flex().flex_wrap().gap(10).children((g.files ?? []).map((f) => this.chip(t, c, f.kind ?? "chg", f.name,
        { big: f.key, extra: [f.add && `+${f.add}`, f.del && `−${f.del}`].filter(Boolean).join(" ") || null }))))));
  }

  diagram(t, c, d, id) {
    const { pos, width, height } = layout(d);
    // Lanes right of the boxes for the edges routed round them: one each, 22px apart.
    const sides = (d.edges ?? []).filter((e) => pos[e.from] && pos[e.to] && pos[e.from].row !== pos[e.to].row && pos[e.to].row - pos[e.from].row !== 1).length;
    const layer = div().relative().w(width + (sides ? 30 + sides * 22 + 150 : 0)).h(height).flex_none(); // 150: a side label
    let lane = 0;
    const labels = []; // drawn over the boxes
    for (const edge of d.edges ?? []) {
      const a = pos[edge.from], b = pos[edge.to];
      if (!a || !b) continue;
      const side = a.row !== b.row && b.row - a.row !== 1;
      const r = route(a, b, width + 30 + (side ? lane++ : 0) * 22);
      const color = edge.cut ? c.del : t.muted;
      let line = r.path(PathBuilder.stroke(2));
      if (edge.dashed || edge.cut) line = line.dash_array([6, 5]);
      layer.child(div().absolute().inset_0().child(window.paint_path(line.build(), color)));
      if (edge.cut) {
        layer.child(div().absolute().left(r.e.x - 9).top(r.e.y - (r.dir.y > 0 ? 20 : 0)).text_size(15).font_black().text_color(c.del).child("✕"));
      } else {
        const { x, y } = r.e, { x: dx, y: dy } = r.dir;
        const bx = x - dx * 10, by = y - dy * 10;
        const head = PathBuilder.fill().add_polygon([[x, y], [bx - dy * 6, by + dx * 6], [bx + dy * 6, by - dx * 6]], true).build();
        layer.child(div().absolute().inset_0().child(window.paint_path(head, color)));
      }
      if (edge.label) labels.push(h_flex().absolute().left(r.side ? r.mid.x + 6 : r.mid.x - 80).top(r.mid.y - 12).w(160)
        .when(!r.side, (e) => e.justify_center())
        .child(div().px(8).py(1).rounded(6).bg(t.surface).text_size(12.5).text_color(t.muted).whitespace_nowrap().child(edge.label)));
    }
    for (const [key, n] of Object.entries(d.nodes ?? {})) {
      const p = pos[key];
      if (!p) continue;
      const k = n.kind ?? "old";
      // Over a plain surface, so the tint is opaque: lines behind a box don't show through it.
      layer.child(div().absolute().left(p.x).top(p.y).w(BOX_W).h(BOX_H).rounded(10).bg(t.surface));
      layer.child(v_flex().absolute().left(p.x).top(p.y).w(BOX_W).h(BOX_H).justify_center().px(12).rounded(10)
        .border_2().border_color(c[k]).bg(tint(c[k], "22")).when(k === "del", (e) => e.border_dashed())
        .child(div().w_full().truncate().text_center().text_size(15).font_black().text_color(k === "old" ? t.muted : t.foreground).child(n.label ?? key))
        .when(Boolean(n.sub), (e) => e.child(div().w_full().truncate().text_center().text_size(12.5).text_color(t.muted).child(n.sub))));
    }
    layer.children(labels);
    return h_flex().id(id).w_full().justify_center().p(20).rounded(14).border_1().border_color(t.border).bg(t.surface)
      .overflow_x_scrollbar().child(layer);
  }

  subs(t, c, subs) {
    const row = (k, v, id) => h_flex().gap(12).items_start()
      .child(div().w(72).flex_none().pt(2).text_size(13).font_black().text_color(t.muted).child(k))
      .child(div().flex_1().min_w(0).child(md(id, v, 15)));
    return v_flex().gap(14).mt(10)
      .when(Boolean(subs.diagram), (e) => e.child(this.diagram(t, c, subs.diagram, "subs-diagram")))
      .children((subs.cards ?? []).map((m, i) => this.card(t, c[m.kind ?? "chg"])
        .child(div().text_size(18).font_black().child(`${ICON[m.kind ?? "chg"]} ${m.name}`))
        .children([["is", m.is], ["studs", m.studs], ["sockets", m.sockets], ["changed", m.changed]]
          .filter(([, v]) => v).map(([k, v]) => row(k, v, `card${i}-${k}`)))));
  }

  gears(t, c, g) {
    return v_flex().gap(12).mt(10)
      .when(Boolean(g.diagram), (e) => e.child(this.diagram(t, c, g.diagram, "gears-diagram")))
      .children((g.steps ?? []).map((s, i) => h_flex().gap(12).items_start()
        .child(div().size(30).flex_none().rounded(15).bg(c.gear).text_color(t.background).flex().items_center().justify_center()
          .text_size(15).font_black().child(String(i + 1)))
        .child(div().flex_1().min_w(0).pt(3).child(md(`gear-${i}`, s)))));
  }

  fold(t, key, label, content, cx) {
    const shown = this.open.has(key);
    return v_flex().gap(6)
      .child(div().id(`fold-${key}`).cursor_pointer().text_size(15).font_black().text_color(t.ansi4)
        .on_click((_e, cx) => { shown ? this.open.delete(key) : this.open.add(key); cx.notify(); })
        .child(`${shown ? "▾" : "▸"} ${label}`))
      .when(shown, (e) => e.child(content()));
  }

  steps(t, c, steps, cx) {
    const font = mono();
    return v_flex().gap(30).mt(10).children(steps.map((s, i) => h_flex().gap(18).items_start()
      .child(div().w(48).flex_none().text_size(40).font_black().text_color(c.gear).line_height(1.1).child(String(i + 1)))
      .child(v_flex().flex_1().min_w(0).gap(10)
        .child(div().text_size(19).font_black().child(s.title ?? ""))
        .when(Boolean(s.parts?.length), (e) => e.child(h_flex().flex_wrap().gap(8).items_center().px(12).py(6).rounded(10).bg(t.raised)
          .child(div().text_size(14).font_black().child("🧰 Parts:"))
          .children(s.parts.map((p) => div().text_size(13).font_family(font).child(p)))))
        .when(Boolean(s.code?.length), (e) => e.child(v_flex().id(`code-${i}`).w_full().p(14).rounded(10).bg(t.chrome).overflow_x_scrollbar()
          .children(s.code.map((l) => {
            const k = l[0] === "+" ? "new" : l[0] === "-" ? "del" : null;
            return div().px(6).rounded(3).text_size(13.5).line_height(1.6).font_family(font).whitespace_nowrap()
              .when(Boolean(k), (e) => e.bg(tint(c[k], "33")))
              .text_color(k === "del" ? c.del : t.foreground)
              .child(`${k === "new" ? "+" : k === "del" ? "−" : " "} ${l.slice(1) || " "}`);
          }))))
        .when(Boolean(s.why), (e) => e.child(md(`why-${i}`, `💡 ${s.why}`)))
        .when(Boolean(s.more), (e) => e.child(this.fold(t, `more-${i}`, "More", () => md(`more-${i}`, s.more), cx))))));
  }

  bricks(t, c, bricks) {
    return v_flex().gap(12).mt(10).children(bricks.map((x, i) => {
      const k = TAG[x.tag] ?? "old";
      return h_flex().gap(12).items_start()
        .child(div().w(92).flex_none().py(2).rounded(6).bg(tint(c[k], "33")).text_color(c[k]).text_center().text_size(13).font_black().child(x.tag ?? ""))
        .child(div().flex_1().min_w(0).child(md(`brick-${i}`, x.text)));
    }));
  }

  quiz(t, c, quiz, cx) {
    return v_flex().gap(12).mt(10).children(quiz.map((x, i) => this.card(t, null)
      .child(md(`q-${i}`, `**${i + 1}.** ${x.q}`))
      .child(this.fold(t, `a-${i}`, "Answer", () => md(`a-${i}`, x.a), cx))));
  }
}

const mono = () => { const s = settings() ?? {}; return s.font_family ?? s.font ?? "JetBrains Mono"; };

async function newest() {
  const dir = `${home()}/build-booklets`;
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
  gears: { diagram: { rows: [["t"], ["m"]], nodes: { t: { label: "👆 click", kind: "gear" }, m: { label: "✨ moves", kind: "gear" } }, edges: [{ from: "t", to: "m" }] }, steps: ["**Trigger**", "**Movement**"] },
  steps: [{ title: "Step", parts: ["a.js"], code: ["+added", "-removed", " same"], why: "because", more: "detail" }],
  bricks: [{ tag: "decision", text: "**Chose** x" }, { tag: "risk", text: "y" }],
  quiz: [{ q: "Why?", a: "Because." }],
};
