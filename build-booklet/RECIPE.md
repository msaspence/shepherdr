# build-booklet

A mod that draws a **Build Booklet**: an explanation of a change an agent made, laid out like LEGO building
instructions, so a person can catch up on agent-written code fast. Made for readers who struggle with walls of
text: pictures first, short lines, bold key words, colour paired with icons.

An agent writes the booklet as JSON (a Claude Code skill does this; the format is below). The mod reads it and
redraws whenever the file changes.

## Opening it

- `tab.new {mod: "build-booklet", name, props: {file}}`, for example from an agent:
  `herdr-app do tab.new '{"mod":"build-booklet","name":"Booklet: Login fix","props":{"file":"/Users/me/build-booklets/x.json"}}'`.
- With no `file`: the newest `.json` in `~/build-booklets`. The palette's **Build Booklet: open the newest**
  does this.
- In the context panel: a **Booklet** tab shows the selected agent's newest booklet (its `terminal` is the
  agent's; one with no `terminal` goes by `cwd`: the agent's folder or one above it), with a fold listing the others (the tab's badge counts them when there's more
  than one). It scans `~/build-booklets` at most every 4s, rereading only changed files.
  It's a `fill` tab: it pads and scrolls itself, so a wide panel gives it the whole width, not a list
  beside a blank detail column. Diagrams scale down (to 0.55 at most) to fit it.

## Comments

Any part of the page (the lid, a parts group, a diagram, a card, a gear, a build step, a brick, a quiz
question, and each box in a diagram) has a comment button floating left of it, in the page's margin, shown
on hover (and always, in the accent, once it has threads). It opens the project board's line-comment form
and cards (changes-shepherdr's `comments.js`): **Send to chat** or **Fix**, then edit or delete until the
chat sends it, **Reply** and **Resolve** after. A comment is queued in the booklet's agent's chat as a
`booklet-comment` (that agent is the booklet's `terminal` while it's open; in the panel, else the panel's
agent), quoting the part, and kept in shared `build-booklet.local`. The agent answers in
`<comment-reply id="booklet-<id>">`, which shepherdr-chat adds to the thread. With no agent to send to,
there are no bubbles.

- **A selection**: select text in a part and a **Comment** pill shows under where the selection ended. Its comment
  quotes just that text, and the text stays highlighted (fainter once resolved).
- **A diagram's box**: its button floats left of the box. Its form and threads go under the diagram,
  headed by the box's label, and a box with threads wears a comment count.

## Links to the Changes tab

With changes-shepherdr installed, a file chip in the parts list, a build step's parts and its code excerpt
open the file in the agent's Changes tab (its `revealComment`): a step part's `:line` scrolls there.
Paths are relative to the booklet's `cwd`. A booklet with a `commit` shows that commit's diff, even one
already on the base branch (Changes reads a commit it doesn't list on its own); without one, the tab's
current scope.

## The page

One scrolling column (900px at most), the theme's colours. Headings, labels, chips and diagram boxes are in
Atkinson Hyperlegible (bundled in `fonts/`); body text is in the app's UI font (see below).
Icons are lucide's (in `icons/`), as across shepherdr, not emoji. A colour key (plus: new, pencil: changed,
minus: removed, dashed circle: untouched, cog: flow) heads it; each section has a rule and a heading with
its icon:

1. **Box lid** (package): the one-sentence result, a red BEFORE and green AFTER card, three bullets.
2. **Parts list** (blocks): the files as chips by group, `+adds −dels`, the key ones larger.
3. **Sub-assemblies** (puzzle): a diagram of the modules, then a card each: is, studs, sockets, changed.
4. **Gear train** (cog): a diagram of the runtime flow, then numbered blue gears, one line each.
5. **Build steps** (hammer): a numbered circle (as the gear train's), a title, a Parts bar, a diff excerpt (added lines green, removed red),
   a why line (lightbulb), and a **More** fold.
6. **Loose bricks** (triangle-alert): tagged lines: decision (blue), risk (red), untested (amber), todo (grey);
   a brick with a `more` opens it (the brick in plain words) when clicked; a chevron says it can.
7. **Evolution** (history): how the session got there, a row per turn that changed direction, badged by who:
   You (user), Sub-agent (bot), or another agent (plug, named by `who`); `more` opens on click, as a brick's.
   The other sections describe the end state only.
8. **Check your build** (circle-check): question cards with an **Answer** fold.

Body text is Markdown (`**bold**`, `` `code` ``, blank-line paragraphs) in a selectable `TextView`, the only
text that reports a selection. A TextView takes no `font_family`, so it's in the UI font; it does draw bold.
Each one's id is `<part key>~<field>`, so a selection knows which part it's in.

Diagrams: rows of 210×60 boxes, each row centred, coloured by kind (a removed one dashed). Edges are
painted paths (`PathBuilder` + `window.paint_path`): a curve to the next row or sideways within one;
an edge going up or skipping a row leaves through the gap beside its row, runs round the right of the
diagram in its own lane, and comes in through the gap beside its target's, so it never crosses a box.
`cut` edges are dashed red and end in an ×; `dashed` ones are dashed. Labels sit on the line, drawn last. A curve runs straight for its last few px, so its open chevron head sits square on it.

## The format

```json
{
  "title": "…", "cwd": "/abs/path/the/agent/worked/in", "terminal": "$HC_TERMINAL_ID", "commit": "abc123", "meta": "commit abc123 · 4 files · +42 −36", "minutes": 4,
  "lid": { "sentence": "…", "before": ["…"], "after": ["…"], "bullets": [{ "k": "You can now", "v": "…" }] },
  "parts": [{ "group": "…", "files": [{ "name": "main.js", "path": "src/main.js", "kind": "chg", "add": 26, "del": 25, "key": true }] }],
  "subs": { "diagram": D, "cards": [{ "name": "…", "kind": "chg", "is": "…", "studs": "…", "sockets": "…", "changed": "…" }] },
  "gears": { "diagram": D, "steps": ["…"] },
  "steps": [{ "title": "…", "parts": ["src/main.js:120"], "code": ["+added", "-removed", " same"], "why": "…", "more": "…" }],
  "bricks": [{ "tag": "decision|risk|untested|todo", "text": "…", "more": "…" }],
  "evolution": [{ "from": "human|subagent|agent", "who": "CodeRabbit", "text": "…", "more": "…" }],
  "quiz": [{ "q": "…", "a": "…" }]
}
```

`D` is `{ "rows": [["a"], ["b", "c"]], "nodes": { "a": { "label": "…", "sub": "…", "kind": "new|chg|del|old|gear" } },
"edges": [{ "from": "a", "to": "b", "label": "…", "dashed": true, "cut": true }] }`. Any section can be left out.

Line counts (`+adds`, `−dels`) are green and red wherever they show: the meta line and the file chips.

## Herdr quirks it works around

- `line_height(n)` with a bare number is a multiplier, not pixels: `line_height(38)` hides everything.
- Herdr's Geist UI font has no bold face, so `font_bold` changes nothing; and in Atkinson Hyperlegible
  `font_bold` (700) picks Regular. Bold is `font_black` (900).
- A scrolling `v_flex` squeezes its children to its height unless they're `flex_none`.
- A NaN size or text size (here a `k` shadowed by a node's kind, so `210 * "chg"`) passes `herdr-app check`
  but quits the whole app when drawn. Check scale maths in the real window.
- A failed import (`TextView` from `gpui-kit` rather than `gpui-base`) leaves the old module running, with
  no error in `herdr-app status`. Run `herdr-app check` after every edit.
- A hover handler that re-renders (`on_hover` + `cx.notify()`) on every part makes scrolling stick: each part
  the content slides under the pointer re-renders the page. The comment button shows by colour instead: the
  part's row has a `.hover()` text colour, which reaches the button's icon, and the part keeps its own. The button
  sits outside the part, so its own `.hover()` keeps it shown while the pointer is on it.
