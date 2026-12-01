// Archiving an agent (its row's archive button): a dialog asks what to clean up, then the tab settles and the
// clean-up runs in this order, stopping at the first failure and saying so, so nothing unpushed goes:
//   commit what's left as "Clean up commit" (or, unticked, let the worktree's removal discard it), push the branch, close the agent's PRs, delete the branch on
//   origin, remove the worktree, delete the local branch.
// The PRs come from github-pr, which registers agentPrs/closePr on globalThis.contextPanel (mods can't import each other).

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, focused, notify, openOverlay, panes, props, run, setShared, shared, spaces } from "herdr";

const MOD = "agents-sidebar-agents";
const prMod = () => globalThis.contextPanel?.["github-pr"];

const DEFAULTS = { local: true, commit: true, push: true, remote: false, prs: true, worktree: true };

async function findPrs(info) {
  const reg = prMod();
  if (!info || !reg?.agentPrs) return [];
  return reg.agentPrs(info.cwd, info.rawBranch, info.terminal);
}

// Looks first: with nothing to clean up, the tab just settles and no dialog opens. The git checks are quick;
// PRs are only looked for here when git has nothing to offer (usually the PR panel's cached answer).
// The row hides at the click (agents-sidebar.archiving, filtered out by the list) and stays hidden through the
// look and the dialog; once settled, the settled tab keeps it out. Cancel or Esc brings it back (main.js close()).
const opening = new Set();
export const hiding = (tab, on) => {
  const now = (shared("agents-sidebar.archiving") ?? []).filter((t) => t !== tab);
  setShared("agents-sidebar.archiving", on ? [...now, tab] : now);
};
// Not archived after all: the row comes back, and the agent's chat if archiving put it away.
export function restore(arch) {
  hiding(arch.tab, false);
  if (arch.shown) run("tab.select", { id: arch.tab }); // showing a settled tab unsettles it
}
// Cmd-Z (agents-sidebar-agents.undo): the last archived agent comes back. Only the tab: clean-up already done stays done.
const UNDO = "agents-sidebar.archived";
const archived = (arch) => setShared(UNDO, [...(shared(UNDO) ?? []).slice(-19), { tab: arch.tab, shown: arch.shown }]);
export function undoArchive() {
  const stack = [...(shared(UNDO) ?? [])];
  const settled = new Set(spaces().flatMap((x) => x.tabs).filter((tab) => tab.settled).map((tab) => tab.id));
  let last;
  while ((last = stack.pop()) && !settled.has(last.tab)); // closed or back already: try the one before
  setShared(UNDO, stack);
  if (last) run(last.shown ? "tab.select" : "tab.unsettle", { id: last.tab });
}
export async function openArchive(a) {
  if (opening.has(a.tab)) return;
  opening.add(a.tab);
  hiding(a.tab, true);
  // Shown: settle it now so its chat goes at the click too; Cancel or Esc shows it again (restore).
  const shown = focused()?.tab === a.tab;
  if (shown) run("tab.settle", { id: a.tab });
  try {
    const arch = { tab: a.tab, pane: a.pane, space: a.space, name: a.name ?? null, shown };
    const info = await inspect(arch);
    const git = info && Object.entries(available(info, [], DEFAULTS)).some(([k, v]) => k !== "prs" && v);
    const prs = git ? undefined : await findPrs(info).catch(() => []);
    if (!git && !prs.length) {
      run("tab.settle", { id: a.tab });
      archived(arch);
      return hiding(a.tab, false);
    }
    openOverlay({ mod: MOD, kind: "dialog", width: 400, height: 410, props: { archive: { ...arch, info, prs } } });
  } catch (e) {
    restore({ tab: a.tab, shown });
    throw e;
  } finally {
    opening.delete(a.tab);
  }
}

function gitIn(on) {
  return async (dir, ...args) => {
    const r = await exec("git", args, { cwd: dir, on, timeout: 120_000 });
    if (r.code !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout.trim();
  };
}

// What there is to clean up: null when the agent isn't in a git checkout.
async function inspect(arch) {
  const pane = panes().find((p) => p.pane === arch.pane);
  const cwd = pane?.cwd;
  if (!cwd) return null;
  const on = spaces().find((s) => s.id === arch.space)?.machine ?? null;
  const git = gitIn(on);
  let top, gitDir, common;
  try {
    [top, gitDir, common] = (await git(cwd, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir")).split("\n");
  } catch { return null; }
  // Each exec is a process (an ssh round trip on a remote machine): ask at once, not one after another.
  const [branch, baseRef, status] = await Promise.all([
    git(top, "symbolic-ref", "--short", "HEAD").catch(() => null), // null: detached
    git(top, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => ""),
    git(top, "status", "--porcelain").catch(() => ""),
  ]);
  const base = baseRef.replace(/^origin\//, "");
  const inside = (p) => p.cwd === top || p.cwd?.startsWith(`${top}/`);
  return {
    on, cwd, top, terminal: pane.terminal, rawBranch: branch,
    main: common.replace(/\/\.git$/, ""),
    worktree: gitDir !== common,
    // The base branch is never offered: deleting main on origin is never a clean-up.
    branch: branch && branch !== base && !["main", "master"].includes(branch) ? branch : null,
    dirty: Boolean(status),
    sharedWith: panes().some((p) => p.tab !== arch.tab && p.terminal && inside(p)),
  };
}

export function initArchive(view, cx) {
  view.opts = { ...DEFAULTS };
  const arch = props().archive;
  view.info = arch.info; // openArchive looked already
  view.prs = arch.prs ?? undefined; // undefined while looking
  if (checking() || view.prs) return;
  cx.spawn(async (cx) => {
    view.prs = await findPrs(view.info).catch(() => []);
    cx.notify();
  });
}

// Which options apply here, and so whether each one counts.
function available(info, prs, o) {
  return {
    worktree: Boolean(info?.worktree && !info.sharedWith),
    // A branch can't be deleted while a checkout has it: only with its worktree going too.
    local: Boolean(info?.branch && info.worktree && !info.sharedWith && o.worktree),
    commit: Boolean(info?.dirty && info.branch && info.worktree && !info.sharedWith && o.worktree && o.local),
    push: Boolean(info?.branch && info.worktree && !info.sharedWith && o.worktree && o.local),
    remote: Boolean(info?.branch),
    prs: Boolean(prs?.length),
  };
}

async function cleanUp(info, prs, o) {
  const git = gitIn(info.on);
  const done = [];
  try {
    if (o.commit) {
      await git(info.top, "add", "-A");
      await git(info.top, "commit", "-m", "Clean up commit");
      done.push("committed what was left");
    }
    if (o.push) {
      await git(info.top, "push", "-u", "origin", info.branch);
      done.push(`pushed ${info.branch}`);
    }
    if (o.prs) {
      for (const pr of prs) await prMod().closePr(pr);
      done.push(`closed ${prs.map((pr) => `#${pr.number}`).join(", ")}`);
    }
    if (o.remote) {
      await git(info.top, "push", "origin", "--delete", info.branch);
      done.push(`deleted origin/${info.branch}`);
    }
    if (o.worktree) {
      // Refuses uncommitted changes, unless the branch is going and including them was unticked: then they're discarded.
      const discard = o.local && info.dirty && !o.commit;
      await git(info.main, "worktree", "remove", ...(discard ? ["--force"] : []), info.top);
      done.push(`removed ${info.top}`);
    }
    if (o.local) {
      // Pushed: -d, which refuses if somehow not on origin. Not pushed: deleting it anyway was asked for.
      await git(info.main, "branch", o.push ? "-d" : "-D", info.branch);
      done.push(`deleted ${info.branch}`);
    }
    if (done.length) notify({ title: "Cleaned up", body: cap(done.join("; ")), level: "success" });
  } catch (e) {
    notify({ title: "Clean-up stopped", body: `${done.length ? `${cap(done.join("; "))}, then ` : ""}${String(e?.message ?? e)}`, level: "error" });
  }
}
const cap = (s) => s[0].toUpperCase() + s.slice(1);

// The dialog can't run the clean-up itself: closing it cancels its copy's pending execs, so nothing ran.
// It queues the job here and the sidebar's own copy (main.js render) takes it.
const QUEUE = "agents-sidebar.cleanup";
export function takeCleanUps(cx) {
  const jobs = shared(QUEUE);
  if (!jobs?.length) return;
  setShared(QUEUE, []);
  for (const j of jobs) cx.spawn(async () => cleanUp(j.info, j.prs, j.chosen));
}

export function archiveDialog(view, t) {
  const arch = props().archive;
  const { info, prs, opts: o } = view;
  const can = available(info, prs, o);
  const box = (on) => div().size(14).flex().flex_none().items_center().justify_center().rounded(4).border_1()
    .border_color(on ? t.accent : t.input).when(on, (el) => el.bg(t.accent)
      .child(svg("mods/workspace-chrome/check.svg").size(11).text_color(t.accent_foreground)));
  // Options that don't apply here aren't shown.
  const option = (key, label, indent = false, toggle) => !can[key] ? null
    : h_flex().id(`opt-${key}`).h(30).px(8).gap(10).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .when(indent, (el) => el.ml(24))
      .on_click((_e, cx) => {
        o[key] = !o[key];
        toggle?.(o[key]);
        cx.notify();
      })
      .child(box(o[key]))
      .child(div().flex_1().min_w(0).truncate().child(label));
  const button = (id, label, primary, onClick) => div().id(id).h(28).px(12).flex().items_center().rounded(7).text_size(12.8)
    .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
    .when(!primary, (el) => el.border_1().border_color(t.border).hover((s) => s.bg(t.hover)))
    .cursor_pointer().on_click(onClick).child(label);
  const branch = info?.branch;
  const note = (text) => div().px(8).py(6).text_color(t.dim).child(text);
  const rows = [
    option("local", `Remove local branch ${branch}`),
    option("commit", "Include unstaged changes", true),
    option("push", "Push to origin first", true, (on) => { if (on) o.remote = false; }),
    option("remote", `Remove origin/${branch}`, false, (on) => { if (on) o.push = false; }),
    option("prs", `Close attached PRs (${(prs ?? []).map((pr) => `#${pr.number}`).join(", ")})`),
    option("worktree", "Remove worktree"),
  ].filter(Boolean);
  // openArchive opens this only when there's something to clean up.
  const body = v_flex().gap(1).children(rows).when(prs === undefined, (el) => el.child(note("Looking for PRs…")));
  return v_flex().id("archive").size_full().bg(t.popover).text_color(t.foreground).text_size(13)
    .child(v_flex().px(18).pt(16).pb(8).gap(3).flex_none()
      .child(div().text_size(15).child("Archive agent"))
      .child(div().text_size(12).text_color(t.muted).truncate().child(info?.top ?? arch.name ?? "Clean up after it:")))
    .child(div().id("archive-options").flex_1().min_h(0).px(10).overflow_y_scrollbar().child(body))
    .child(h_flex().px(18).py(12).gap(8).flex_none().justify_end().border_t_1().border_color(t.border)
      .child(button("archive-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
      .child(button("archive-go", "Archive", true, () => {
        // Snapshot what counts now: the dialog's view goes with it.
        const chosen = Object.fromEntries(Object.keys(can).map((k) => [k, can[k] && o[k]]));
        view.archived = true;
        closeOverlay(props().overlay);
        run("tab.settle", { id: arch.tab });
        archived(arch);
        if (info && Object.values(chosen).some(Boolean)) setShared(QUEUE, [...(shared(QUEUE) ?? []), { info, prs: prs ?? [], chosen }]);
      })));
}
