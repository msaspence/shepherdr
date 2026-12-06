// Archiving an agent (its row's archive button): a dialog asks what to clean up, then the tab closes and the
// clean-up runs in this order, stopping at the first failure and saying so, so nothing unpushed goes:
//   commit what's left as "Clean up commit" (or, unticked, let the worktree's removal discard it), push the branch, close the agent's PRs, delete the branch on
//   origin, remove the worktree, delete the local branch.
// The PRs come from github-pr, which registers agentPrs/closePr on globalThis.contextPanel (mods can't import each other).

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, hc, notify, openOverlay, panes, props, readTextFile, run, setShared, shared, spaces, terminals } from "herdr";

import { focusAgent } from "./agents-base.js";
import { forgetArchived, keepArchived } from "./archived.js";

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
// The row and the agent's chat stay until Archive is submitted: Cancel or Esc leaves everything as it was.
const opening = new Set();
// Archiving closes the agent's tab and stops every process its terminals started (endTab), detached ones too.
// Cmd-Z (agents-sidebar-agents.undo) brings the last archived chat back from its saved session, as the project board
// reopens a task's closed chat. Only the chat: clean-up already done stays done. A terminal agent has no session to keep.
const UNDO = "agents-sidebar.archived";
// job: the dialog's clean-up, run after the tab has gone.
const archived = (arch, job = {}) => {
  prMod()?.forgetAgent?.(arch.terminal); // its cached PRs
  if (arch.session) setShared(UNDO, [...(shared(UNDO) ?? []).filter((r) => r.session).slice(-19), arch.session]);
  keepArchived(arch.session); // the Archived agents tab's list (archived.js)
  // Queued for the sidebar's own copy (takeCleanUps): the dialog's copy would cancel the execs that stop the processes.
  setShared(QUEUE, [...(shared(QUEUE) ?? []), { ...job, close: arch }]);
};

// Every process under the tab's terminals. A dev server or watcher in its own process group misses the hangup a
// closing terminal sends and lives on orphaned, and a settled tab (a space's last) kept even the agent running.
// Local only: hc's pids are this machine's, and a remote space's processes still get the hangup.
async function endTab(arch) {
  const pids = arch.on ? [] : await processTree(arch.terminals ?? []).catch(() => []);
  if (pids.length) await exec("kill", ["-TERM", ...pids]).catch(() => {});
  const tabs = spaces().find((x) => x.id === arch.space)?.tabs ?? [];
  // Closing a space's last tab closes the space: that one is only put away.
  if (tabs.some((t) => t.id !== arch.tab && !t.settled)) run("tab.close", { id: arch.tab, confirmed: true });
  else run("tab.settle", { id: arch.tab });
  if (arch.next && panes().some((p) => p.tab === arch.next.tab)) focusAgent(arch.next);
  if (!pids.length) return;
  await exec("sleep", ["2"]).catch(() => {});
  await exec("kill", ["-KILL", ...pids]).catch(() => {}); // whatever ignored the TERM; the gone ones just error
}
async function processTree(terminals) {
  const roots = await Promise.all(terminals.map((t) => hc(["get", t, "--json"]).then((r) => JSON.parse(r.stdout).pid).catch(() => null)));
  if (!roots.some(Boolean)) return [];
  const r = await exec("ps", ["-A", "-o", "pid=,ppid="]);
  const kids = new Map();
  for (const l of r.stdout.trim().split("\n")) {
    const [pid, ppid] = l.trim().split(/\s+/).map(Number);
    (kids.get(ppid) ?? kids.set(ppid, []).get(ppid)).push(pid);
  }
  const under = (pid) => [pid, ...(kids.get(pid) ?? []).flatMap(under)];
  return roots.filter(Boolean).flatMap(under).map(String);
}
// What reopens the chat: the registry the chat's host keeps (data/herdr-chat/chats/<chat>.json). Null for a terminal
// agent, or a chat whose session was never written (nothing sent).
async function sessionOf(arch) {
  const chat = terminals().find((t) => t.address === arch.terminal)?.labels?.["herdr-chat.chat"];
  if (!chat) return null;
  const entry = JSON.parse((await readTextFile(`${appHome()}/data/herdr-chat/chats/${chat}.json`).catch(() => null)) || "{}");
  if (!entry.sessionFile) return null;
  return { chat, session: entry.sessionFile, provider: entry.provider || "claude", cwd: entry.cwd ?? null, name: arch.name, space: arch.space };
}
export async function undoArchive() {
  const stack = [...(shared(UNDO) ?? [])];
  const rec = stack.pop();
  setShared(UNDO, stack);
  if (!rec?.session) return;
  forgetArchived(rec.session);
  const there = async (flag, path) => (await exec("test", [flag, path]).catch(() => null))?.code === 0;
  if (!(await there("-f", rec.session)) || (rec.cwd && !(await there("-d", rec.cwd)))) {
    return notify({ title: "Can't bring it back", body: `${rec.name ?? "The agent"}'s ${rec.cwd ? "folder or " : ""}session is gone.`, level: "error" });
  }
  run("tab.new", {
    name: rec.name ?? undefined,
    space: spaces().some((x) => x.id === rec.space) ? rec.space : undefined,
    mod: "shepherdr-chat",
    props: { chat: `c-${Math.random().toString(16).slice(2, 10)}`, provider: rec.provider, ...(rec.cwd ? { cwd: rec.cwd } : {}), session: rec.session },
  });
}
// order: the sidebar's rows. The row below (else above) is selected once the tab has gone, not whatever tab herdr picks.
export async function openArchive(a, order = []) {
  if (opening.has(a.tab)) return;
  opening.add(a.tab);
  try {
    // Terminals: looked up now, as a settled tab's panes leave panes() (archived() needs them after the settle).
    const terminal = panes().find((p) => p.pane === a.pane)?.terminal ?? null;
    const terminals = panes().filter((p) => p.tab === a.tab && p.terminal).map((p) => p.terminal);
    const on = spaces().find((s) => s.id === a.space)?.machine ?? null;
    const i = order.findIndex((x) => x.address === a.address);
    const pick = (x) => x.tab !== a.tab && !x.pending;
    const next = order.slice(i + 1).find(pick) ?? order.slice(0, Math.max(i, 0)).reverse().find(pick);
    const arch = { tab: a.tab, pane: a.pane, space: a.space, name: a.name ?? a.tab_name ?? null, terminal, terminals, on, next: next && { tab: next.tab, pane: next.pane } };
    arch.session = await sessionOf(arch).catch(() => null);
    const info = await inspect(arch);
    const git = info && Object.entries(available(info, [], DEFAULTS)).some(([k, v]) => k !== "prs" && v);
    const prs = git ? undefined : await findPrs(info).catch(() => []);
    if (!git && !prs.length) return archived(arch);
    openOverlay({ mod: MOD, kind: "dialog", width: 400, height: 410, props: { archive: { ...arch, info, prs } } });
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
      const stopped = await stopProcessesIn(info);
      if (stopped) done.push(`stopped ${stopped} process${stopped === 1 ? "" : "es"} running there`);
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

// Dev servers and watchers the agent started in the worktree (vite, tsc --watch, nodemon; often orphaned) outlive
// it and write their build output back (.vite, dist), so the folder came straight back after the removal.
// Every process whose working directory is inside the worktree is stopped first, the agent's own included.
async function stopProcessesIn(info) {
  const r = await exec("lsof", ["-w", "-d", "cwd", "-Fpn"], { on: info.on, timeout: 30_000 }).catch(() => null);
  const pids = [];
  let pid = null;
  for (const line of r?.stdout.split("\n") ?? []) {
    if (line[0] === "p") pid = line.slice(1);
    else if (line[0] === "n" && pid && (line.slice(1) === info.top || line.startsWith(`n${info.top}/`))) pids.push(pid);
  }
  if (!pids.length) return 0;
  await exec("kill", pids, { on: info.on }).catch(() => {});
  await exec("sleep", ["1"], { on: info.on }).catch(() => {}); // let them exit before the removal
  return pids.length;
}

// The dialog can't run the clean-up itself: closing it cancels its copy's pending execs, so nothing ran.
// It queues the job here and the sidebar's own copy (main.js render) takes it.
const QUEUE = "agents-sidebar.cleanup";
export function takeCleanUps(cx) {
  const jobs = shared(QUEUE);
  if (!jobs?.length) return;
  setShared(QUEUE, []);
  // owner null: a reload or re-render of this copy mid-way (agents touch the mod while working) would cancel it.
  for (const j of jobs) cx.spawn(async () => {
    if (j.close) await endTab(j.close);
    if (j.chosen) await cleanUp(j.info, j.prs, j.chosen);
  }, { owner: null });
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
        closeOverlay(props().overlay);
        archived(arch, info && Object.values(chosen).some(Boolean) ? { info, prs: prs ?? [], chosen } : {});
      })));
}
