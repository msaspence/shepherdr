// Branch naming for a task's worktree (the palette's "Project board: settings", mod.open with no variant):
// a format with {initials}, {taskID} and {description} (the task's title in kebab case), and the initials.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { appHome, closeOverlay, exec, props, readTextFile, theme, writeTextFile } from "herdr";

const FILE = "data/project-board/settings.json"; // under the app home
export const DEFAULT_FORMAT = "{initials}/{taskID}-{description}";

export async function readSettings() {
  const text = await readTextFile(`${appHome()}/${FILE}`).catch(() => null);
  return { text, all: JSON.parse(text || "{}") };
}

// Initials from git's user.name when none are saved: "Matthew Spence" -> "ms".
async function gitInitials() {
  const r = await exec("git", ["config", "--global", "user.name"]).catch(() => null);
  return (r?.stdout ?? "").trim().split(/\s+/).map((w) => w[0] ?? "").join("").toLowerCase();
}

export const kebab = (s, max = 40) => {
  const k = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return k.length <= max ? k : k.slice(0, max).replace(/-[^-]*$/, "") || k.slice(0, max);
};

// The branch for a task, by the saved format: "ms/OI-87-fix-the-login-page".
export function formatBranch(format, initials, task) {
  return format.replace(/\{initials\}/g, initials).replace(/\{taskID\}/g, task.key).replace(/\{description\}/g, kebab(task.title))
    .replace(/\/{2,}/g, "/").replace(/^[-/]+|[-/]+$/g, ""); // no initials: no leading "/"
}

export async function branchFor(task) {
  const { all } = await readSettings();
  return formatBranch(all.branch || DEFAULT_FORMAT, all.initials ?? (await gitInitials()), task);
}

export function checkBranch() {
  const got = formatBranch(DEFAULT_FORMAT, "ms", { key: "OI-87", title: "Fix the login page's (broken) redirect!" });
  if (got !== "ms/OI-87-fix-the-login-page-s-broken-redirect") throw new Error(`formatBranch is wrong: ${got}`);
  if (formatBranch(DEFAULT_FORMAT, "", { key: "OI-1", title: "x" }) !== "OI-1-x") throw new Error("formatBranch keeps a leading /");
}

export class BranchSettings {
  init(cx) {
    this.format = InputState.new({ placeholder: DEFAULT_FORMAT });
    this.initials = InputState.new({ placeholder: "ms" });
    for (const i of [this.format, this.initials]) i.on("change", (_e, cx) => cx.notify());
    cx.spawn(async (cx) => {
      const { all } = await readSettings();
      this.format.set_value(all.branch || DEFAULT_FORMAT);
      this.initials.set_value(all.initials ?? (await gitInitials()));
      cx.notify();
    });
  }

  async save() {
    await exec("mkdir", ["-p", `${appHome()}/data/project-board`]);
    const { text, all } = await readSettings();
    Object.assign(all, { branch: this.format.value().trim() || DEFAULT_FORMAT, initials: this.initials.value().trim() });
    await writeTextFile(`${appHome()}/${FILE}`, JSON.stringify(all, null, 2) + "\n", text);
    closeOverlay(props().overlay);
  }

  render() {
    const t = theme();
    const field = (label, input, hint) => v_flex().px(18).gap(6)
      .child(div().text_size(12.5).text_color(t.muted).child(label))
      .child(Input.new(input).w_full().h(28).px(8).rounded(6).border_1().border_color(t.border).bg(t.background).text_size(13))
      .when(Boolean(hint), (el) => el.child(div().text_size(12).text_color(t.muted).child(hint)));
    const button = (id, label, onClick, primary) => div().id(id).h(28).px(12).flex().items_center().rounded(7).cursor_pointer()
      .text_size(12.8).on_click(onClick).child(label)
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary, (el) => el.border_1().border_color(t.border).hover((s) => s.bg(t.hover)));
    const example = formatBranch(this.format.value().trim() || DEFAULT_FORMAT, this.initials.value().trim(), { key: "OI-87", title: "Fix the login redirect" });
    return v_flex().id("branch-settings").size_full().bg(t.popover).text_color(t.foreground).text_size(13)
      .child(v_flex().px(18).pt(16).pb(10).gap(3).flex_none()
        .child(div().text_size(15).child("Project board settings"))
        .child(div().text_size(12).text_color(t.muted).child("Worktrees for a task's agent, started from its card")))
      .child(v_flex().flex_1().gap(14)
        .child(field("Worktree and branch name", this.format, "{initials}, {taskID}, {description} (the task's title in kebab case)"))
        .child(field("Initials", this.initials))
        .child(div().px(18).text_size(12).text_color(t.muted).child(`e.g. ${example}`)))
      .child(h_flex().px(18).py(12).gap(8).flex_none().justify_end().border_t_1().border_color(t.border)
        .child(button("cancel", "Cancel", () => closeOverlay(props().overlay)))
        .child(button("save", "Save", (_e, cx) => cx.spawn(async () => this.save()), true)));
  }
}
