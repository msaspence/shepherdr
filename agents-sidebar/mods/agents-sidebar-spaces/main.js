// The agents-sidebar layout's spaces panel (started from Herdr's shipped spaces mod): stable colored
// avatars and where each space is, worktrees under their checkout, grouped by machine when more than one
// is known. Click to switch, drag to reorder. Squeezed below DROPDOWN_BELOW it
// becomes a dropdown of the active space.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, closeOverlay, exec, hc, theme, shared, setShared, watchFolder, window, props, settings, home } from "herdr";
import { drawerFade, drawerHover, loadMods, sidebarIdle } from "./drawer.js";
import { initManage, renderManage, initCreate, renderCreate, openForm } from "./manage.js";

const openManage = () => openOverlay({ mod: "agents-sidebar-spaces", kind: "dialog", width: 520, height: 560, props: { manage: true } });

const GIT = {}; // the git details every copy shows (see init)

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
// Below this height the block shows the active space as a dropdown instead of the list.
const DROPDOWN_BELOW = 72;
const tildify = (path) => (path && home() && path.startsWith(home()) ? `~${path.slice(home().length)}` : path ?? "");
function avatar(w, t) {
  const color = (shared("space.colors") ?? {})[w.id] ?? "ansi6";
  const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
  // Centered on the 14px column the agents list's icons and status indicators use, so it sits above them.
  return h_flex().w(14).flex_none().justify_center()
    .child(h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?"));
}

// A space's most pressing agent state (shared "agents-sidebar.space-status", from agents-sidebar-agents), drawn
// as the agents list draws it: ring idle, dot done, red a failing PR, green one ready to merge, spinners working
// (blue: waiting on a PR's checks). Its 14px column lines up with the agents list's status column.
const SPACE_TIP = {
  blocked: "An agent needs you", "done:failed": "Done, PR failing", "idle:failed": "PR failing", done: "Done", idle: "Idle",
  "done:passed": "Done, PR ready to merge", "idle:passed": "PR ready to merge", working: "Working", checks: "Waiting for PR checks",
};
function spaceStatus(w, t) {
  const k = (shared("agents-sidebar.space-status") ?? {})[w.id];
  if (!SPACE_TIP[k]) return null;
  const [s, pr] = k.split(":");
  const c = pr === "failed" ? t.ansi1 : pr === "passed" ? t.ansi2 : s === "done" ? t.done : t.idle ?? t.dim;
  const dot = div().size(11).rounded_full();
  const mark = k === "blocked"
    ? div().size(14).rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!")
    : k === "working" || k === "checks"
      ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(k === "checks" ? t.ansi4 : t.working).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 })
      : s === "done" ? dot.bg(c) : dot.border(1.6).border_color(c);
  return h_flex().id(`space-status-${w.id}`).w(14).flex_none().justify_center().tooltip(SPACE_TIP[k]).child(mark);
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  init(_props, cx) {
    if (props()?.manage) return initManage(this, cx);
    if (props()?.create || props()?.edit) return initCreate(this, cx);
    if (props()?.picker) return;
    // shared by every copy (module scope), so the sidebar drawer's fresh copy shows the
    // branch at once instead of after its own git reads. Each copy still refreshes it.
    this.git = GIT; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    loadMods();
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t) {
    const rows = this.ordered();
    const draw = (r) => this.row(r, t);
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(8).items_center().text_size(12).text_color(t.dim).child("Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) return [loadingRow(null)];
      this.activeAt = rows.findIndex(r => r.w.active);
      return rows.map(draw);
    }
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(8).gap(7).items_center().text_size(11).text_color(t.dim)
        .cursor_pointer().hover((s) => (sidebarIdle() ? s.bg(t.hover) : s))
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .child(icon)
        .child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover((s) => (sidebarIdle() ? s.text_color(t.foreground) : s))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s))
            .on_click((_e, cx) => { cx.stop_propagation(); openForm({ create: true, machine: m ?? null }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none());
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s))
        .on_click(() => openForm({ create: true, machine: m ?? null }))
        .child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there");
      if (rebuilt) { before += 1; return [head]; }
      const guidance = login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover((s) => (sidebarIdle() ? s.bg(t.hover) : s))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const items = [head, ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : empty])];
      const first = folded ? -1 : mine.findIndex(r => r.w.active);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .overflow_hidden()
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => (sidebarIdle() ? s.bg(t.hover) : s)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree, el => el.child(avatar(w, t)))
          // The name and where the space is now (not its branch or changes), fading with the rail (drawer.js).
          .child(drawerFade(h_flex().flex_1().min_w(0).gap(9).items_center()
            .child(div().flex_initial().min_w(SIDE_MIN).truncate().text_color(t.foreground).child(w.name))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(tildify(place(w, this.ps ?? panes()))))
            .children([spaceStatus(w, t)].filter(Boolean)), true)),
      );
  }

  // The dropdown's popup: every space, the active one marked, then New orchestrated space (a new chat that becomes
  // its own space's orchestrator once sent: agents-sidebar-agents.orchestrated).
  picker(t) {
    const pick = (id, icon, label, on, action, end = null) => h_flex().id(id).h(30).px(8).gap(9).rounded(7).items_center().flex_none()
      .text_color(t.foreground).when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => (sidebarIdle() ? s.bg(t.hover) : s)))
      .on_click(() => { closeOverlay(props().overlay); action(); })
      .child(icon).child(div().flex_1().truncate().child(label)).children([end].filter(Boolean));
    return v_flex().w_full().p(5).gap(2).bg(t.popover).text_size(12.8).overflow_y_scrollbar()
      .children(spaces().map((w) => pick(`pick-${w.id}`, avatar(w, t), w.name, w.active, () => run("space.select", { id: w.id }), spaceStatus(w, t))))
      .child(div().h(1).mx(4).my(3).flex_none().bg(t.border))
      .child(pick("pick-new", h_flex().size(18).flex_none().items_center().justify_center().text_color(t.muted).child(svg("mods/workspace-chrome/folder-plus.svg").size(14)),
        "New orchestrated space…", false, () => run("agents-sidebar-agents.orchestrated")))
      .child(pick("pick-manage", h_flex().size(18).flex_none().items_center().justify_center().text_color(t.muted).child(svg("mods/workspace-chrome/settings.svg").size(13)),
        "Manage spaces…", false, openManage));
  }

  // Only the picker copy: when it closed, so the dropdown row's click that closed it doesn't reopen it.
  async close() {
    if (props()?.picker) setShared("agents-sidebar.picker-closed", Date.now());
  }

  trackHeight(el) {
    return el.id("spaces-root").on_size_change((size, cx) => {
      const h = size.height / (settings().zoom ?? 1);
      if (h !== this.height) { this.height = h; cx.notify(); }
    });
  }

  render() {
    const t = theme();
    if (props()?.manage) return renderManage(this, t);
    // The error itself, not Herdr's "could not be rendered".
    if (props()?.create || props()?.edit) {
      try { return renderCreate(this, t); } catch (e) { return div().size_full().p(18).bg(t.popover).text_size(12).text_color(t.blocked).child(String(e?.stack ?? e)); }
    }
    if (props()?.picker) return this.picker(t);
    if ((this.height ?? Infinity) < DROPDOWN_BELOW) {
      const sp = spaces();
      const active = sp.find((w) => w.active);
      // Opens just under the dropdown row, as wide as it. A click event has no position, and "pointer"
      // can be where an earlier click was, so the row's bounds come from the press before the click.
      // Height: rows (and New space) at 30px with 2px gaps, the rule's 7px, and 10px of padding.
      const openPicker = () => {
        const b = this.dropdownBounds;
        openOverlay({ mod: "agents-sidebar-spaces", kind: "popup", props: { picker: true },
          ...(b ? { at: { x: b.x, y: b.y + b.height + 4 }, width: Math.max(200, b.width) } : { at: "pointer", width: 260 }),
          height: Math.min(400, 17 + (sp.length + 2) * 32) });
      };
      return this.trackHeight(h_flex().size_full().min_h(0).px(8).items_center().bg(t.chrome).text_size(13)
        .child(h_flex().id("space-dropdown").flex_1().min_w(0).h(30).px(8).gap(9).rounded(8).items_center().cursor_pointer()
          .text_color(t.foreground).hover((s) => (sidebarIdle() ? s.bg(t.hover) : s))
          .on_mouse_down("left", (e) => { this.pressedAt = Date.now(); if (e.bounds) this.dropdownBounds = e.bounds; })
          // A press on the row while the picker is open closes it (outside press); don't reopen it on that click.
          .on_click(() => { if ((shared("agents-sidebar.picker-closed") ?? 0) < this.pressedAt - 100) openPicker(); })
          .overflow_hidden()
          .when(Boolean(active), (el) => el.child(avatar(active, t)))
          .child(drawerFade(h_flex().flex_1().min_w(0).gap(9).items_center()
            .child(div().flex_initial().min_w(SIDE_MIN).truncate().child(active?.name ?? "No space"))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(active ? tildify(place(active, panes())) : ""))
            .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(t.dim)), true))));
    }
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    this.ps = panes(); // read once for every row
    const list = this.grouped(t);
    // Bring the active space into view when it, or its place in the list, changes; a row already in view stays put.
    const active = sp.find(p => p.active)?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return this.trackHeight(v_flex().size_full().min_h(0).bg(t.chrome).text_size(13))
      // The + is pinned 10px from the right, so on the rail it sits over the icon column.
      .child(h_flex().relative().h(31).pl(16).pr(10).items_center().text_size(11.5).text_color(t.dim)
        .child(div().flex_1().min_w(0).child(drawerFade(div().child("Spaces"))))
        .child(drawerFade(div().id("space-manage").size(26).flex().items_center().justify_center().rounded(6).tooltip("Manage spaces")
          .hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s))
          .on_click(() => openManage()).child(svg("mods/workspace-chrome/settings.svg").size(13))).absolute().right(38).top(2))
        .child(div().id("space-new").absolute().right(10).top(2).size(26).flex().items_center().justify_center().rounded(6).hover((s) => (sidebarIdle() ? s.bg(t.hover).text_color(t.foreground) : s))
          .on_click(() => openForm({ create: true })).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().gap(2).flex_1().min_h(0).px(8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(list));
  }
}

// the sidebar drawer (drawer.js).
const baseRender = Spaces.prototype.render;
Spaces.prototype.render = function (cx) { return props()?.picker || props()?.manage || props()?.create || props()?.edit ? baseRender.call(this, cx) : drawerHover(baseRender.call(this, cx), { split: "spaces" }); };
