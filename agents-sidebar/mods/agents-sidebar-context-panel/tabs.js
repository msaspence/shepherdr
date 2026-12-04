// The panel's tabs: the person's chosen list, the mods that offer tabs, and loading those mods' code.
//
// A mod offers a tab (and/or Summary lines) by declaring `"context-panel": { "title": "My tab" }` in its mod.json
// and registering on a global from its main.js. Mods share one JS runtime, though they can't import each other:
//   (globalThis.contextPanel ??= {})["<mod>"] = { render?(ctx), summary?(ctx), header?, title?(ctx), badge?(ctx), fill?, command?(name, ctx) };
// title names the tab for this agent (else mod.json's title); badge, a count say, shows as a pill after it (null: none).
// render gives the tab's content, summary a line (or lines) for the Summary tab, header an optional label over
// those lines (a string, or a function of ctx returning one or null). All get ctx = { t, cx, agent, tab, cwd, branch,
// width, listWidth, state, prefs, show(tab), scrollToEnd(), line(id, icon, text, right?), split, detail(key, render), select(key) }: cx the
// panel's, state an object the panel keeps for this mod, prefs
// one for this agent's UI choices (plain JSON, kept through a restart; a new agent's starts as a copy of its space's
// last active agent's), width the pane's (listWidth the list column's), tab the panel's tab id, show switches the
// panel's tab, scrollToEnd scrolls the tab to its end (after the next layout), line the Summary's own row. split is
// true when the pane is wide enough for a detail column: a row then calls detail(key, render) to offer its content
// (it returns true when that row is the one shown, to mark it) and select(key) on click. The panel lays out the
// list and detail columns (detail(key, render, { fill: true }): the detail lays itself out in the whole column, unpadded
// and unscrolled); a tab or Summary with no detail offered stays one column. fill: true gives render the whole
// tab body, unpadded and unscrolled, to lay out itself (no detail column). command gets the panel's key commands
// (keys.json "agents-sidebar-context-panel.<name>"); returning true takes it and shows the mod's tab.
import { appHome, closeOverlay, exec, openOverlay, readTextFile, setShared, shared, writeTextFile } from "herdr";

// Not fs/promises: without a capabilities grant it rejects in the app (and the catches below hid that).
const readdir = async (dir) => { const r = await exec("ls", ["-1", dir]); if (r.code !== 0) throw new Error(r.stderr); return r.stdout.split("\n").filter(Boolean); };
const readFile = async (path) => { const s = await readTextFile(path); if (s == null) throw new Error(`${path}: not found`); return s; };

export const MOD = "agents-sidebar-context-panel";
// [{ id, title, on }] in the person's order; id is a mod's name, or a built-in tab's.
export const KEY = "agents-sidebar.context-panel-tabs";
const LOADED = "agents-sidebar.context-panel-loaded"; // bumped after mods load, so every panel redraws with them
const LOAD_MS = 500; // how long a mod's loader window stays open
// Built in: Summary (always on) and Herdr's own Files and Changes panels. Herdr's Changes starts off:
// changes-shepherdr's tab takes its place unless it's turned back on. shepherdr-files' tab sits beside Herdr Files.
const BUILTIN = [{ id: "summary", title: "Summary", on: true }, { id: "files", title: "Herdr Files", on: true }, { id: "changes", title: "Herdr Changes", on: false }];
export const isBuiltin = (id) => BUILTIN.some((b) => b.id === id);
export const HERDR_TABS = new Set(["files", "changes"]);

export const registry = () => globalThis.contextPanel ?? {};
// The saved list, with any built-in tab it doesn't have yet added at the end.
export const config = () => {
  const c = shared(KEY) ?? [];
  return [...c, ...BUILTIN.filter((b) => !c.some((x) => x.id === b.id))];
};
export const enabledMods = () => config().filter((c) => c.on && !isBuiltin(c.id)).map((c) => c.id);

// Reads every mod.json for tab mods; keeps the person's order and choices, drops mods that are gone and adds
// new ones, on, at the end.
export async function scanTabMods() {
  const dir = `${appHome()}/mods`;
  const found = [];
  for (const mod of (await readdir(dir).catch(() => [])).sort()) {
    if (mod === MOD) continue;
    try {
      const decl = JSON.parse(await readFile(`${dir}/${mod}/mod.json`))["context-panel"];
      if (decl) found.push({ id: mod, title: decl.title ?? mod });
    } catch {}
  }
  const prev = config();
  const title = (id) => found.find((f) => f.id === id)?.title;
  const next = [
    ...prev.filter((c) => isBuiltin(c.id) || title(c.id)).map((c) => ({ ...c, title: isBuiltin(c.id) ? BUILTIN.find((b) => b.id === c.id).title : title(c.id) })),
    ...found.filter((f) => !prev.some((c) => c.id === f.id)).map((f) => ({ ...f, on: true })),
  ];
  if (JSON.stringify(next) !== JSON.stringify(shared(KEY))) setShared(KEY, next);
}

// A mod's code runs only once a copy of it is shown, so each mod that hasn't registered, or whose .js files
// changed since it was opened (panels check every few seconds), is opened in a 2px frameless window (props["context-panel"] = "load"; it draws
// nothing there) and closed again; its module code registers as it loads. 2px, not 1: a size up to 1 is a share
// of the window, and a full-window one a reload left open (its close timer stopped) swallowed every click.
const loaded = new Map(); // mod -> its .js files' text when it was opened
// Every top-level .js file of a mod, so a change to any module it imports counts.
const sourceOf = async (folder) => {
  const files = (await readdir(folder)).filter((f) => f.endsWith(".js")).sort();
  return (await Promise.all(files.map((f) => readFile(`${folder}/${f}`)))).join("\0");
};
const loading = new Set();
export async function loadTabMods(cx, mods) {
  const dir = `${appHome()}/mods`;
  const opened = [];
  for (const mod of mods) {
    if (loading.has(mod)) continue;
    try {
      const source = await sourceOf(`${dir}/${mod}`);
      if (registry()[mod] && loaded.get(mod) === source) continue;
      loaded.set(mod, source);
      loading.add(mod);
      opened.push([mod, openOverlay({ mod, kind: "window", frame: "none", width: 2, height: 2, at: { x: 0, y: 0 }, props: { "context-panel": "load" } })]);
    } catch {}
  }
  if (!opened.length) return;
  cx.timer.after(LOAD_MS, () => {
    for (const [mod, id] of opened) { closeOverlay(id); loading.delete(mod); }
    setShared(LOADED, Date.now());
  });
}

// Herdr's Files and Changes panels as views to nest (cx.new). A mod can only import its own files, so each one's
// main.js (one file, importing only gpui-kit, gpui-base and herdr) is copied here as herdr-<name>.js (git-ignored)
// and imported; the copy is rewritten when Herdr ships a new version, which loads when this mod next reloads.
// Files comes through files.js, which adds the agent's PR comments to it.
const views = new Map(); // name -> Promise<ViewClass>
export function herdrView(name) {
  if (!views.has(name)) {
    const load = (async () => {
      const src = await readTextFile(`${appHome()}/mods/${name}/main.js`);
      if (src == null) throw new Error(`Herdr's ${name} panel isn't installed`);
      const path = `${appHome()}/mods/${MOD}/herdr-${name}.js`;
      const old = await readTextFile(path);
      if (old !== src) await writeTextFile(path, src, old);
      return (await (name === "files" ? import("./files.js") : import("./herdr-changes.js"))).default;
    })();
    load.catch(() => views.delete(name)); // try again next time
    views.set(name, load);
  }
  return views.get(name);
}
