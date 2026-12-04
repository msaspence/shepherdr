// PRs' states by task ID, as the project board's agent rings show them: "failed" (has problems: a failed
// check, or changes requested not yet answered), "pending" (checks running), "passed" (ready to merge); "merged" for a recently merged PR with no open one.
// A copy of project-board's loadChecks (main.js): that's a separate entry, so it can't be imported. Keep them alike.

import { exec } from "herdr";

export const TASK_ID = /\b([A-Z]{2}-\d+)\b/i;
export const PR_LOOK = {
  failed: { color: "ansi1", tip: "PR has problems" },
  pending: { color: "ansi4", tip: "PR checks running" },
  passed: { color: "ansi2", tip: "PR ready to merge" },
  merged: { color: "ansi5", tip: "PR merged" },
};

// One PR's checks: "failed" if any failed, else "pending" if any are still running, else "passed"; null if it has none.
export function prChecks(rollup) {
  const FAILED = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"];
  const states = rollup.map((c) =>
    c.__typename === "StatusContext"
      ? c.state === "PENDING" || c.state === "EXPECTED" ? "pending" : FAILED.includes(c.state) ? "failed" : "passed"
      : c.status !== "COMPLETED" ? "pending" : FAILED.includes(c.conclusion) ? "failed" : "passed"
  );
  return states.includes("failed") ? "failed" : states.includes("pending") ? "pending" : states.length ? "passed" : null;
}

// Every changes-requested review was of an older commit than the head: a commit has been pushed since. By commit,
// not time, as a bot (CodeRabbit) can submit its review of the old commit after the new one is pushed.
export const answeredReviews = (pr) => (pr.reviews ?? []).filter((v) => v.state === "CHANGES_REQUESTED").every((v) => v.commit?.oid && v.commit.oid !== pr.headRefOid);

// Changes requested by anyone: reviewDecision only counts reviewers whose approval is required (not a bot like
// CodeRabbit), so also each reviewer's latest verdict, as the PR tab's summarize does.
export function changesRequested(pr) {
  if (pr.reviewDecision === "CHANGES_REQUESTED") return true;
  const last = {};
  for (const v of pr.reviews ?? []) if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(v.state)) last[v.author?.login] = v.state;
  return Object.values(last).includes("CHANGES_REQUESTED");
}

// An open PR's state: conflicts are always a problem; changes requested is, unless checks are running on a commit
// pushed after it (answered); else its checks'.
export function prState(pr) {
  const ci = prChecks(pr.statusCheckRollup ?? []);
  if (pr.mergeable === "CONFLICTING") return "failed";
  return changesRequested(pr) && !(ci === "pending" && answeredReviews(pr)) ? "failed" : ci;
}

// { tasks: { [task key]: state }, cwds: { [dir]: state of the PR on dir's branch } } from the first of `dirs` gh can
// list PRs in; null when none can (keep the last known).
export async function loadChecks(dirs) {
  dirs = [...new Set(dirs.filter(Boolean))];
  let r = null;
  let repo = null;
  for (const cwd of dirs) {
    repo = cwd;
    r = await exec("gh", ["pr", "list", "--state", "open", "--limit", "100", "--json", "title,headRefName,statusCheckRollup,reviewDecision,headRefOid,reviews,mergeable"], { cwd }).catch(() => null);
    if (r?.code === 0) break;
  }
  if (r?.code !== 0) return null;
  const rank = { failed: 3, pending: 2, passed: 1 };
  const checks = {};
  const byBranch = {};
  // Recently merged PRs, under any open one (a task can have both: an open PR beats a merged one).
  const merged = await exec("gh", ["pr", "list", "--state", "merged", "--limit", "50", "--json", "title,headRefName"], { cwd: repo }).catch(() => null);
  for (const pr of merged?.code === 0 ? JSON.parse(merged.stdout) : []) {
    byBranch[pr.headRefName] ??= "merged";
    const m = TASK_ID.exec(pr.headRefName) ?? TASK_ID.exec(pr.title);
    if (m) checks[m[1].toUpperCase()] ??= "merged";
  }
  for (const pr of JSON.parse(r.stdout)) {
    const m = TASK_ID.exec(pr.headRefName) ?? TASK_ID.exec(pr.title);
    const state = prState(pr);
    if (!state) continue;
    if (byBranch[pr.headRefName] === "merged") delete byBranch[pr.headRefName]; // reopened branch: the open PR
    byBranch[pr.headRefName] ??= state;
    if (!m) continue;
    const key = m[1].toUpperCase();
    if ((rank[state] ?? 0) > (rank[checks[key]] ?? 0)) checks[key] = state; // merged ranks 0: any open state wins
  }
  // Each folder's branch (a worktree each, often), so a PR with no task ID still finds its agent.
  const cwds = {};
  for (const cwd of dirs) {
    const b = (await exec("git", ["branch", "--show-current"], { cwd }).catch(() => null))?.stdout?.trim();
    if (b && byBranch[b]) cwds[cwd] = byBranch[b];
  }
  return { tasks: checks, cwds };
}

export function check() {
  const ok = (c) => ({ __typename: "CheckRun", status: "COMPLETED", conclusion: c });
  if (prChecks([ok("SUCCESS"), ok("FAILURE")]) !== "failed" || prChecks([ok("SUCCESS"), { __typename: "CheckRun", status: "IN_PROGRESS" }]) !== "pending" || prChecks([ok("SUCCESS"), ok("SKIPPED")]) !== "passed" || prChecks([]) !== null) throw new Error("prChecks is wrong");
  const cr = (oid) => ({ state: "CHANGES_REQUESTED", commit: { oid } });
  if (!answeredReviews({ headRefOid: "b", reviews: [cr("a")] }) || answeredReviews({ headRefOid: "b", reviews: [cr("a"), cr("b")] })) throw new Error("answeredReviews is wrong");
  const green = { statusCheckRollup: [ok("SUCCESS")], headRefOid: "b" };
  const rv = (login, state) => ({ author: { login }, state, commit: { oid: "a" } });
  if (prState(green) !== "passed" || prState({ ...green, mergeable: "CONFLICTING" }) !== "failed"
    || prState({ ...green, reviews: [rv("bot", "CHANGES_REQUESTED")] }) !== "failed"
    || prState({ ...green, reviews: [rv("bot", "CHANGES_REQUESTED"), rv("bot", "APPROVED")] }) !== "passed") throw new Error("prState is wrong");
}
