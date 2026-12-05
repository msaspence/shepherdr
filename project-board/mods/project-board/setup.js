// The setup dialog (the board opens this mod with props { variant: "setup", space, spaceName }):
// pick a provider, connect it (OAuth in the browser), pick what to show, and save it as the space's project.
// With variant "settings" (or none: the palette's mod.open, for the active space), the board's settings: tabs
// Databases (change what it shows; Set up, the setup above, for a space without a board), Filter (property rules
// for what appears on the board by itself; for a provider with filterFields()), Connection (sign in again,
// e.g. to grant new permissions; or forget the connection and the space's settings) and Branches (branch.js).
// Also the spaces.json helpers the board reads with.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, closeOverlay, exec, props, readTextFile, setShared, spaces, theme, writeTextFile } from "herdr";
import { BranchSettings } from "./branch.js";
import { picker, pill } from "./panel.js";
import { providers } from "./providers/index.js";
import { DEFAULT_FILTER } from "./providers/notion.js";

// Each space's project, by space id: { "<space id>": { "provider": "notion", ...that provider's settings } }.
export const CONFIG = "data/project-board/spaces.json"; // under the app home
export const REV_KEY = "project-board.config-rev"; // bumped on save, so open boards reload at once

export async function readConfig() {
  const text = await readTextFile(`${appHome()}/${CONFIG}`).catch(() => null);
  return { text, all: JSON.parse(text || "{}") };
}

// entry null removes the space's project.
async function saveSpace(space, entry) {
  await exec("mkdir", ["-p", `${appHome()}/data/project-board`]);
  const { text, all } = await readConfig();
  if (entry) all[space] = entry;
  else delete all[space];
  await writeTextFile(`${appHome()}/${CONFIG}`, JSON.stringify(all, null, 2) + "\n", text);
  setShared(REV_KEY, Date.now());
}

export class Setup {
  init(cx) {
    this.step = "provider"; // provider -> connecting -> projects; error from any of them
    this.error = null;
    this.provider = null; // [name, provider]
    this.draft = null; // the config connect resolved to (settings: the space's config)
    this.items = [];
    this.picked = new Set(); // item ids
    this.settings = props().variant !== "setup";
    const active = spaces().find((s) => s.active);
    this.space = props().space ?? active?.id;
    this.spaceName = props().spaceName ?? active?.name;
    this.tab = "databases"; // settings: databases | filter | connection | branches
    if (!this.settings) return;
    (this.branch = new BranchSettings()).init(cx);
    this.step = "loading";
    this.attempt(cx, async () => {
      const { provider: name, ...config } = (await readConfig()).all[this.space] ?? {};
      if (!providers[name]) return (this.step = "provider"); // no board yet: set one up here
      this.configured = true;
      Object.assign(this, { provider: [name, providers[name]], draft: config });
      // The filter's rules are in the config; its properties load beside the databases.
      const rules = Array.isArray(config.filter) ? config.filter : DEFAULT_FILTER;
      this.rules = rules.map((r) => ({ property: r.property, values: new Set(r.values) }));
      cx.notify();
      providers[name].filterFields?.(config)
        .then((fields) => { this.fields = fields; }, (e) => { this.fieldsError = String(e.message ?? e); })
        .finally(() => cx.notify());
      this.items = await providers[name].projects(config);
      this.picked = new Set(config.projects ?? []);
      this.step = "projects";
    });
  }

  async disconnect() {
    await this.provider[1].disconnect?.(this.draft);
    await saveSpace(this.space, null);
    closeOverlay(props().overlay);
  }

  // Runs a step, showing what it throws.
  attempt(cx, work) {
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await work();
      } catch (e) {
        Object.assign(this, { step: "error", error: String(e.message ?? e) });
      }
      cx.notify();
    });
  }

  // keep: settings signing in again, so the space's databases stay ticked.
  connect(entry, cx, keep = false) {
    Object.assign(this, { step: "connecting", provider: entry, error: null, tab: "databases" });
    this.attempt(cx, async () => {
      this.draft = await entry[1].connect({ space: this.space });
      this.items = await entry[1].projects(this.draft);
      if (!keep) this.picked = new Set();
      this.step = "projects";
      if (keep) return;
      const usable = this.items.filter((x) => !x.unusable);
      if (usable.length === 1 && this.items.length === 1) await this.save([usable[0].id]); // nothing to choose
    });
  }

  async save(ids) {
    await saveSpace(this.space, { provider: this.provider[0], ...this.draft, projects: ids });
    closeOverlay(props().overlay);
  }

  async saveFilter() {
    const filter = this.rules.filter((r) => r.values.size).map((r) => ({ property: r.property, values: [...r.values] }));
    await saveSpace(this.space, { provider: this.provider[0], ...this.draft, filter });
    closeOverlay(props().overlay);
  }

  render() {
    const t = theme();
    const name = this.provider?.[1].name;
    const button = (id, label, onClick, primary = false) => div().id(id).h(28).px(12).flex().items_center().rounded(7)
      .text_size(12.8)
      .when(primary && Boolean(onClick), (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(primary && !onClick, (el) => el.bg(t.border).text_color(t.dim)) // disabled
      .when(!primary, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .when(Boolean(onClick), (el) => el.cursor_pointer().on_click(onClick))
      .child(label);
    const checkbox = (on) => div().size(16).flex().flex_none().items_center().justify_center().rounded(4)
      .when(on, (el) => el.bg(t.accent).text_color("#ffffff"))
      .when(!on, (el) => el.border_1().border_color(t.muted))
      .when(on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12)));
    // Even padding and tight lines, so the space between title and sub matches the space around them.
    // icon: an svg path, or an element (a checkbox).
    const row = (id, icon, title, sub, onClick) => h_flex().id(id).min_h(36).px(10).py(9).gap(10).rounded(7).items_center()
      .when(Boolean(onClick), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick))
      .when(Boolean(icon), (el) => el.child(typeof icon === "string" ? svg(icon).size(18).flex_none().text_color(t.foreground) : icon))
      .child(v_flex().flex_1().min_w(0).gap(4)
        .child(div().truncate().line_height("16px").child(title))
        .when(Boolean(sub), (el) => el.child(div().line_height("15px").text_size(12).text_color(t.muted).child(sub))));
    const note = (text, color = t.muted) => div().px(10).py(6).text_size(12.5).text_color(color).child(text);

    let body;
    if (this.step === "provider")
      body = v_flex().gap(2).child(note("Where are its tasks?"))
        .children(Object.entries(providers).map((entry) => row(`provider-${entry[0]}`, entry[1].icon, entry[1].name, entry[1].description,
          (_e, cx) => this.connect(entry, cx))));
    else if (this.step === "connecting")
      body = h_flex().px(10).py(12).gap(10).items_center()
        .child(svg("mods/workspace-chrome/spinner.svg").size(16).flex_none().text_color(t.muted).spin(900))
        .child(div().text_color(t.muted).child(`Finish connecting ${name} in your browser…`));
    else if (this.step === "projects")
      body = this.items.length
        ? v_flex().gap(2).child(note(`Which ${name} databases should the board show?`))
          // A saved database that's no longer shared: listed so it can be unticked.
          .children([...this.picked].filter((id) => !this.items.some((x) => x.id === id)).map((id) =>
            row(`gone-${id}`, checkbox(true), "A database no longer shared", id, (_e, cx) => { this.picked.delete(id); cx.notify(); })))
          .children(this.items.map((item, i) => item.unusable
            ? row(`project-${i}`, checkbox(false), item.name, item.unusable, null).opacity(0.5)
            : row(`project-${i}`, checkbox(this.picked.has(item.id)), item.name, null, (_e, cx) => {
              if (!this.picked.delete(item.id)) this.picked.add(item.id);
              cx.notify();
            })))
        : v_flex().gap(8).child(note(`Nothing was shared with the board. Connect again and pick your tasks database when ${name} asks.`))
          .child(h_flex().px(10).child(button("reconnect", "Connect again", (_e, cx) => this.connect(this.provider, cx))));
    else if (this.step === "loading")
      body = h_flex().px(10).py(12).gap(10).items_center()
        .child(svg("mods/workspace-chrome/spinner.svg").size(16).flex_none().text_color(t.muted).spin(900))
        .child(div().text_color(t.muted).child("Loading…"));
    else
      body = v_flex().gap(8).child(note(this.error, t.blocked))
        .when(!this.configured, (el) => el.child(h_flex().px(10).child(button("retry", "Try again", (_e, cx) => { this.step = "provider"; cx.notify(); }))));

    if (this.settings && this.tab === "connection")
      body = v_flex().gap(10)
        .child(note(`Signs in to ${name ?? "the integration"} again, to grant it new permissions or share other databases.`))
        .when(Boolean(this.provider), (el) => el.child(h_flex().px(10)
          .child(button("reauthenticate", "Reauthenticate", (_e, cx) => this.connect(this.provider, cx, true)))))
        .child(div().mx(10).my(4).h(1).bg(t.border))
        .child(note(`Disconnects ${name ?? "the integration"} and forgets this space's board settings. `
        + "The board goes back to its set up screen, and setting it up again signs in again."))
        .child(h_flex().px(10).child(div().id("disconnect").h(28).px(12).flex().items_center().rounded(7).cursor_pointer()
          .text_size(12.8).bg(t.ansi1).text_color("#ffffff").hover((s) => s.opacity(0.9))
          .on_click((_e, cx) => this.attempt(cx, () => this.disconnect())).child(`Disconnect ${name ?? ""}`.trim())));
    if (this.settings && this.tab === "branches") body = this.branch.body(t);
    if (this.settings && this.tab === "filter" && !this.rules)
      body = this.step === "loading" ? note("Loading…") : note("Set up the board first, then pick what appears on it here.");
    else if (this.settings && this.tab === "filter" && !this.provider[1].filterFields)
      body = note(`${name} boards have no filter to set.`);
    else if (this.settings && this.tab === "filter") {
      const chip = (id, label, on, onClick, icon) => h_flex().id(id).h(24).px(9).gap(5).items_center().rounded(12).border_1()
        .cursor_pointer().text_size(12.3).on_click(onClick)
        .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.text_color(t.foreground))
        .when(Boolean(icon), (el) => el.child(svg(`mods/workspace-chrome/${icon}.svg`).size(11))).child(label);
      const state = (this.pickerState ??= { open: null }); // which rule's dropdown is open
      const pickers = { t, state }; // picker()'s ctx
      const rule = (r, i) => {
        const field = this.fields?.find((f) => f.name === r.property);
        // A picked value the databases no longer have: listed so it can be unpicked.
        const options = [...(field?.options ?? []), ...[...r.values].filter((v) => !field?.options.some((o) => o.id === v)).map((id) => ({ id, name: id === "me" ? "Me" : id }))];
        const picked = options.filter((o) => r.values.has(o.id));
        const trigger = h_flex().id(`rule-box-${i}`).min_h(30).px(6).py(3).gap(5).flex_wrap().items_center().rounded(6).border_1()
          .border_color(state.open === `rule-${i}` ? t.accent : t.border).bg(t.background).cursor_pointer()
          .children(picked.length ? picked.map((o) => pill(t, o.name, o.color))
            : [div().text_size(12.5).text_color(t.dim).child("Pick values…")])
          .child(div().flex_1())
          .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(t.muted));
        return v_flex().mx(10).p(10).gap(8).rounded(8).border_1().border_color(t.border)
          .child(h_flex().items_center()
            .child(div().flex_1().text_size(12.8).child(r.property + (field || !this.fields ? "" : " (not in these databases)")))
            .child(div().id(`rule-x-${i}`).size(20).flex().items_center().justify_center().rounded(5).cursor_pointer().text_color(t.muted)
              .tooltip("Remove").hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { this.rules.splice(i, 1); state.open = null; cx.notify(); }).child(svg("mods/workspace-chrome/x.svg").size(12))))
          .child(picker(pickers, `rule-${i}`, trigger, () => options.map((o) => ({ ...o, on: r.values.has(o.id), view: pill(t, o.name, o.color) })),
            (o) => { if (!r.values.delete(o.id)) r.values.add(o.id); }, true))
          .when(!r.values.size, (el) => el.child(div().text_size(11.5).text_color(t.muted).child("Pick a value, or this rule is left out.")));
      };
      const unused = (this.fields ?? []).filter((f) => !this.rules.some((r) => r.property === f.name));
      const root = this.draft?.root;
      body = root ? v_flex().gap(8)
        .child(note(`The board shows ${root} and its sub-tasks (and theirs), since this space was spun out from its agent.`))
        .child(h_flex().px(10).child(chip("by-rules", "Show tasks by rules instead", false, (_e, cx) => { delete this.draft.root; cx.notify(); }, "x")))
      : v_flex().gap(8)
        .child(note("Tasks matching every rule appear on the board by themselves, and leave it when they stop matching; a rule matches any of its values. One added by hand stays until removed, or until it has matched and then stops."))
        .children(this.rules.map(rule))
        .child(this.fields
          ? v_flex().px(10).pt(4).gap(6).child(div().text_size(12).text_color(t.muted).child(this.rules.length ? "Add a property" : "No rules: every task in the databases. Add a property"))
            .child(h_flex().gap(5).flex_wrap().children(unused.map((f) => chip(`add-${f.name}`, f.name, false,
              (_e, cx) => { this.rules.push({ property: f.name, values: new Set() }); state.open = `rule-${this.rules.length - 1}`; cx.notify(); }, "plus"))))
          : note(this.fieldsError ?? "Loading properties…", this.fieldsError ? t.blocked : t.muted));
    }

    const tabs = this.configured ? [["databases", "Databases"], ["filter", "Filter"], ["connection", "Connection"], ["branches", "Branches"]]
      : [["databases", "Set up"], ["filter", "Filter"], ["branches", "Branches"]];
    const tabBar = h_flex().px(14).pb(8).gap(2).flex_none().children(tabs.map(([id, title]) =>
      h_flex().id(`tab-${id}`).h(26).px(10).rounded(6).items_center().cursor_pointer()
        .text_color(id === this.tab ? t.foreground : t.muted)
        .when(id === this.tab, (el) => el.bg(t.selected))
        .when(id !== this.tab, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => { this.tab = id; cx.notify(); }).child(title)));
    const picking = this.step === "projects" && this.items.length + this.picked.size > 0 && this.tab === "databases";
    const ids = () => [...this.picked];

    return v_flex().id("setup").size_full().bg(t.popover).text_color(t.foreground).text_size(13)
      .child(v_flex().px(18).pt(16).pb(10).gap(3).flex_none()
        .child(div().text_size(15).child(this.settings ? "Project board settings" : "Set up a project board"))
        .child(div().text_size(12).text_color(t.muted).child(`For the ${this.spaceName ?? "current"} space`)))
      .when(this.settings, (el) => el.child(tabBar))
      .child(v_flex().id("setup-body").flex_1().min_h(0).px(8).overflow_y_scrollbar().child(body))
      .child(h_flex().px(18).py(12).gap(8).flex_none().justify_end().border_t_1().border_color(t.border)
        .child(button("cancel", "Cancel", () => closeOverlay(props().overlay)))
        .when(picking, (el) => el.child(button("save", this.settings ? "Save" : "Show on board",
          this.picked.size ? (_e, cx) => this.attempt(cx, () => this.save(ids())) : null, true)))
        .when(this.tab === "filter" && Boolean(this.rules && this.provider[1].filterFields), (el) => el.child(button("save", "Save", (_e, cx) => this.attempt(cx, () => this.saveFilter()), true)))
        .when(this.tab === "branches", (el) => el.child(button("save", "Save", (_e, cx) => cx.spawn(async () => this.branch.save()), true))));
  }
}
