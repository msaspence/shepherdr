// The Manage spaces dialog: the spaces panel's own mod opened with props { manage: true }.
// Every space: drag a row to reorder, edit, close (asked first). New space and Edit open this mod
// again on top, as a form (props { create: true } or { edit: <space id> }): name, project folder,
// and for a new space its machine.
// The project folder is shared "space.dirs": where new agents, chats
// and board drafts in the space start, and what the Files and Changes panels show. Herdr can't change
// a space's own folder after space.new, so the form sets that override and leaves the folder alone.
// Edit also sets the space's agent defaults, shared "space.defaults" ({space id: {model, thinking, permissionMode,
// worktree}}): what a new chat there starts on (shepherdr-chat), each over what the space last used. The choices
// are the ones Claude's chat host last reported (herdr-chat's prefill.json).

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Select, Popup } from "gpui-base";
import { spaces, machines, run, openOverlay, closeOverlay, props, home, shared, setShared, pickFolder, appHome, readTextFile } from "herdr";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const expand = (path) => (path.startsWith("~") ? home() + path.slice(1) : path);
const tildify = (path) => (path && home() && path.startsWith(home()) ? `~${path.slice(home().length)}` : path ?? "");

const button = (t, id, text, primary, action) => h_flex().id(id).h(32).px(14).flex_none().items_center().rounded(8)
  .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
  .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
  .hover((s) => s.opacity(0.88)).on_click(action).child(text);
const title = (t, text) => h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child(text))
  .child(div().text_size(11).text_color(t.dim).child("Esc"));
const escCloses = (el) => el.on_key_down((e, cx) => {
  if (e.key !== "escape") return;
  closeOverlay(props().overlay);
  cx.stop_propagation();
});

// The list.

export function initManage(view, cx) {
  view.pressed = null; // the id of the row being dragged
  view.over = null; // the row it would land on
  view.handle = cx.focus_handle();
  view.handle.focus();
}

// A space's project folder: its "space.dirs" entry, else where it was made.
const projectDir = (w) => shared("space.dirs")?.[w.id] || w.folder || "";

// The New space form takes { create: true, machine } to start on that machine.
export const openForm = (p) => openOverlay({ mod: "agents-sidebar-spaces", kind: "dialog", width: 460,
  height: p.edit ? 540 : p.create && machines().length > 1 ? 330 : 260, props: p });

const confirmClose = (w) => openOverlay({ mod: "confirm", kind: "dialog", width: 380, height: 170,
  props: { title: `Close ${w.name}?`, detail: `Its ${w.tabs.length} tab${w.tabs.length === 1 ? "" : "s"} and everything running in them stop.`,
    command: { name: "space.close", args: { id: w.id } } } });


export function renderManage(view, t) {
  const sp = spaces();
  const icon = (id, name, tip, action, danger) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6)
    .text_color(t.dim).cursor_pointer().tooltip(tip).hover((s) => s.bg(t.hover).text_color(danger ? t.blocked : t.foreground))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation()) // a click on an icon isn't a drag
    .on_click((_e, cx) => { cx.stop_propagation(); action(); }).child(svg(I(name)).size(13));
  const fromIndex = sp.findIndex((s) => s.id === view.pressed);

  const row = (w, i) => {
    const where = [w.machine, tildify(projectDir(w)) || "~"].filter(Boolean).join(" · ");
    const target = view.pressed !== null && view.over === w.id && view.pressed !== w.id;
    return h_flex().id(`manage-${w.id}`).relative().h(44).flex_none().pl(6).pr(8).gap(8).items_center().rounded(8)
      .when(Boolean(view.pressed), (el) => el.cursor_grabbing()).when(!view.pressed, (el) => el.cursor_grab())
      .when(w.active, (el) => el.bg(t.raised))
      .when(!w.active && !view.pressed, (el) => el.hover((s) => s.bg(t.hover)))
      .when(view.pressed === w.id, (el) => el.opacity(0.5))
      .when(target, (el) => el.child(div().absolute().left(0).right(0).h(2).bg(t.accent)
        .when(fromIndex < i, (line) => line.bottom(0)).when(fromIndex > i, (line) => line.top(0))))
      .on_mouse_down("left", (_e, cx) => { view.pressed = w.id; view.over = w.id; cx.notify(); })
      // Spaces move only among their own machine's.
      .on_mouse_move((_e, cx) => {
        if (view.pressed === null) return;
        const source = sp.find((s) => s.id === view.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (view.over !== over) { view.over = over; cx.notify(); }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = view.pressed;
        view.pressed = view.over = null;
        if (from !== null && from !== w.id && (sp.find((s) => s.id === from)?.machine ?? null) === (w.machine ?? null))
          run("space.move", { id: from, index: i + 1 });
        cx.notify();
      })
      .child(svg("mods/agents-sidebar-spaces/grip.svg").size(13).flex_none().text_color(t.dim))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(13).text_color(t.foreground).child(w.name))
        .child(div().truncate().text_size(11).text_color(t.dim).child(where)))
      .when(!view.pressed, (el) => el
        .child(icon(`edit-${w.id}`, "square-pen", "Edit", () => openForm({ edit: w.id })))
        .child(icon(`close-${w.id}`, "x", "Close", () => confirmClose(w), true)));
  };

  return escCloses(v_flex().id("manage-spaces").track_focus(view.handle))
    .size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
    .child(title(t, "Manage spaces"))
    .child(div().pt(4).text_size(11.5).text_color(t.dim).child("Drag a space to reorder it."))
    .child(v_flex().id("manage-list").mt(12).flex_1().min_h(0).gap(2).overflow_y_scrollbar()
      // Released outside a row: no move.
      .on_mouse_up("left", (_e, cx) => { view.pressed = view.over = null; cx.notify(); })
      .children(sp.length ? sp.map(row) : [div().p(8).text_size(12).text_color(t.dim).child("No spaces yet.")]))
    .child(h_flex().pt(16).gap(8)
      .child(button(t, "manage-new", "New space…", false, () => openForm({ create: true })))
      .child(div().flex_1())
      .child(button(t, "manage-done", "Done", true, () => closeOverlay(props().overlay))));
}

// The New space / Edit space form.

function input(view, key, placeholder, value) {
  const s = InputState.new({ placeholder, value });
  s.on("submit", () => save(view));
  s.on("focus", (_e, cx) => { view.focusedInput = key; cx.notify(); });
  s.on("blur", (_e, cx) => { if (view.focusedInput === key) view.focusedInput = null; cx.notify(); });
  return s;
}

const editing = () => spaces().find((s) => s.id === props()?.edit);

export function initCreate(view, cx) {
  const w = editing();
  view.machine = props()?.machine ?? null; // null: this computer
  view.newName = input(view, "name", "Automatic name", w?.named ? w.name : "");
  view.newFolder = input(view, "folder", "~ (home)", w ? tildify(projectDir(w)) : "");
  view.defaults = { ...shared("space.defaults")?.[w?.id] };
  view.choices = null;
  view.open = null; // the open select's key
  // Each select's trigger and list focus handles.
  view.selectFocus = Object.fromEntries(["model", "thinking", "permissionMode"].map((k) => [k, [cx.focus_handle(), cx.focus_handle()]]));
  if (w) cx.spawn(async (cx) => {
    const pre = JSON.parse(await readTextFile(`${appHome()}/data/herdr-chat/prefill.json`).catch(() => null) ?? "{}")?.claude ?? {};
    view.choices = { models: (pre.models ?? []).filter((m) => m.enabled !== false), thinking: pre.caps?.thinkingLevels ?? [],
      modes: pre.caps?.permissionModes ?? [] };
    cx.notify();
  });
  view.newName.focus();
  cx.timer.after(600, () => view.newName.focus());
  view.handle = cx.focus_handle();
}

function save(view) {
  const name = view.newName.value().trim();
  const folder = expand(view.newFolder.value().trim());
  const w = editing();
  closeOverlay(props().overlay);
  if (!props()?.edit) {
    run("space.new", { ...(name && { name }), ...(folder && { folder }), machine: view.machine ?? "" });
    return;
  }
  if (!w) return; // closed meanwhile
  if (name !== (w.named ? w.name : "")) run("space.rename", { id: w.id, name });
  if (folder !== projectDir(w)) {
    // Emptied, or set back to where it was made: drop the override.
    const { [w.id]: _, ...dirs } = shared("space.dirs") ?? {};
    setShared("space.dirs", folder && folder !== w.folder ? { ...dirs, [w.id]: folder } : dirs);
  }
  const d = Object.fromEntries(Object.entries(view.defaults).filter(([, x]) => x != null));
  const all = shared("space.defaults") ?? {};
  if (JSON.stringify(d) !== JSON.stringify(all[w.id] ?? {})) {
    const { [w.id]: _, ...rest } = all;
    setShared("space.defaults", Object.keys(d).length ? { ...rest, [w.id]: d } : rest);
  }
}

async function browse(view) {
  const dir = await pickFolder({ prompt: "Use folder" }).catch(() => null);
  if (dir) view.newFolder.set_value(tildify(dir));
}

export function renderCreate(view, t) {
  const w = editing();
  const edit = Boolean(props()?.edit);
  if (edit && !w) return v_flex().size_full().p(18).bg(t.popover).text_color(t.dim).child("This space was closed.");
  const ms = machines().map((m) => m.name);
  const label = (text) => div().pt(14).pb(6).text_size(11.5).text_color(t.dim).child(text);
  const field = (key, state) => Input.new(state).h(32).px(10).rounded(8).border_1()
    .border_color(view.focusedInput === key ? t.accent : t.input).bg(t.background).text_size(12.5).text_color(t.foreground);
  const machinePicker = !edit && ms.length > 1 ? [label("Machine"), h_flex().gap(6).flex_wrap().children(ms.map((m) =>
    h_flex().id(`machine-${m ?? "local"}`).h(28).px(10).gap(6).items_center().rounded(7).border_1().cursor_pointer()
      .border_color(view.machine === m ? t.accent : t.input).bg(view.machine === m ? t.raised : t.background)
      .text_size(12).text_color(t.foreground)
      .on_click((_e, cx) => { view.machine = m; cx.notify(); })
      .child(svg(I(m ? "server" : "monitor")).size(12)).child(m ?? "This computer")))] : [];
  // Agent defaults: a select each, "Last used" (null) leaving it to what the space last used.
  // ponytail: pointer only; arrow keys don't move through an open list (Select leaves that to the script).
  const select = (key, name, items, same = (a, b) => a === b) => {
    const options = [[null, "Last used"], ...items];
    const current = options.find(([v]) => v != null && view.defaults[key] != null && same(v, view.defaults[key])) ?? options[0];
    const open = view.open === key;
    const trigger = h_flex().id(`${key}-trigger`).h(32).px(10).gap(8).items_center().rounded(8).border_1().cursor_pointer()
      .border_color(open ? t.accent : t.input).bg(t.background).text_size(12.5).text_color(t.foreground)
      .on_click((_e, cx) => { view.open = open ? null : key; cx.notify(); })
      .child(div().flex_1().min_w(0).truncate().text_color(current[0] == null ? t.dim : t.foreground).child(current[1]))
      .child(svg(I("chevron-down")).size(12).flex_none().text_color(t.dim));
    const [triggerFocus, listFocus] = view.selectFocus[key];
    const list = v_flex().id(`${key}-list`).track_focus(listFocus).w(424).max_h(240).overflow_y_scrollbar().p(4).gap(1).rounded(8).border_1()
      .border_color(t.input).bg(t.popover).shadow_md()
      .children(options.map(([v, text], i) => h_flex().id(`${key}-${i}`).h(28).px(8).gap(8).flex_none().items_center().rounded(6)
        .role("list_box_option").cursor_pointer().text_size(12.5).text_color(t.foreground).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { view.defaults[key] = v; view.open = null; cx.notify(); })
        .child(div().flex_1().min_w(0).truncate().child(text))
        .when(options[i] === current, (el) => el.child(svg(I("check")).size(12).text_color(t.accent)))));
    return Select.new(`${key}-select`).accessibility_label(name).open(open).track_focus(triggerFocus).content_focus_handle(listFocus)
      .on_open_change((o, cx) => { view.open = o ? key : null; cx.notify(); })
      .child(Popup.new(`${key}-popup`, trigger).anchor("top_left").when(open, (el) => el.content(list)));
  };
  const box = (on) => div().size(14).flex().flex_none().items_center().justify_center().rounded(4).border_1()
    .border_color(on ? t.accent : t.input).when(on, (el) => el.bg(t.accent)
      .child(svg(I("check")).size(11).text_color(t.accent_foreground)));
  const c = view.choices;
  const defaults = !edit ? [] : !c ? [label("Loading agent defaults…")] : [
    div().pt(18).text_size(13).font_semibold().child("New agents"),
    label("Model"), select("model", "Model", c.models.map((m) => [{ provider: m.provider, id: m.id, name: m.name }, m.name]),
      (a, b) => a.id === b.id && a.provider === b.provider),
    label("Thinking"), select("thinking", "Thinking", c.thinking.map((l) => [l, l])),
    label("Permission mode"), select("permissionMode", "Permission mode", c.modes.map((m) => [m.id, m.label])),
    // Unticked is "no worktree" only once touched or saved that way; left alone it stays with what the space last used.
    h_flex().id("worktree-box").mt(14).h(28).gap(10).items_center().cursor_pointer().text_size(12.5)
      .on_click((_e, cx) => { view.defaults.worktree = !view.defaults.worktree; cx.notify(); })
      .child(box(Boolean(view.defaults.worktree))).child("Start each new agent in a new worktree"),
  ];
  // The picker browses this computer only.
  const local = edit ? !w.machine : !view.machine;
  return escCloses(v_flex().id("space-form").track_focus(view.handle))
    .size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
    .child(title(t, edit ? `Edit ${w.name}` : "New space"))
    .child(v_flex().id("form-body").flex_1().min_h(0).overflow_y_scrollbar().children([
      label("Name"), field("name", view.newName),
      label("Project folder"),
      h_flex().gap(8).child(div().flex_1().min_w(0).child(field("folder", view.newFolder)))
        .when(local, (el) => el.child(button(t, "form-browse", "Browse…", false, () => browse(view)))),
      ...machinePicker, ...defaults,
    ].map((el) => el.flex_none())))
    .child(h_flex().pt(16).gap(8).justify_end()
      .child(button(t, "form-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
      .child(button(t, "form-save", edit ? "Save" : "Create", true, () => save(view))));
}
