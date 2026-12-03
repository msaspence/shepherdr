// github-pr-repairs: the Repairs tab and Summary section in the context panel. A mod offers one tab, so this is its
// own mod; the rows, prompts and PR data are github-pr's (its register's `repairs`), drawn with this mod's ctx.
import { View, div } from "gpui-kit";

const gp = () => globalThis.contextPanel?.["github-pr"]?.repairs;
const call = (name) => (ctx) => gp()?.[name](ctx) ?? null;
(globalThis.contextPanel ??= {})["github-pr-repairs"] = {
  title: call("title"), badge: call("badge"), header: call("header"), summary: call("summary"), render: call("render"),
};

// Only opened as the panel's 1px loader window, which just needs this module to run.
export default class Repairs extends View {
  render() { return div(); }
}
