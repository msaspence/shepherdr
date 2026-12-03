// Open PRs' states by task ID, as the project board's agent rings show them: "failed" (has problems: a failed
// check, or changes requested not yet answered), "pending" (checks running), "passed" (ready to merge).
// A copy of project-board's loadChecks (main.js): that's a separate entry, so it can't be imported. Keep them alike.

import { exec } from "herdr";

export const TASK_ID = /\b([A-Z]{2}-\d+)\b/i;
export const PR_LOOK = {
  failed: { color: "ansi1", tip: "PR has problems" },
  pending: { color: "ansi4", tip: "PR checks running" },
  passed: { color: "ansi2", tip: "PR ready to merge" },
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

// { tasks: { [task key]: state }, cwds: { [dir]: state of the PR on dir's branch } } from the first of `dirs` gh can
// list PRs in; null when none can (keep the last known).
export async function loadChecks(dirs) {
  dirs = [...new Set(dirs.filter(Boolean))];
  let r = null;
  for (const cwd of dirs) {
    r = await exec("gh", ["pr", "list", "--state", "open", "--limit", "100", "--json", "title,headRefName,statusCheckRollup,reviewDecision,latestReviews"], { cwd }).catch(() => null);
    if (r?.code === 0) break;
  }
  if (r?.code !== 0) return null;
  const rank = { failed: 3, pending: 2, passed: 1 };
  const checks = {};
  const byBranch = {};
  for (const pr of JSON.parse(r.stdout)) {
    const m = TASK_ID.exec(pr.headRefName) ?? TASK_ID.exec(pr.title);
    const ci = prChecks(pr.statusCheckRollup ?? []);
    // Changes requested counts as failed, unless checks are running on a commit pushed after it (answered).
    const asked = (pr.latestReviews ?? []).filter((v) => v.state === "CHANGES_REQUESTED").map((v) => v.submittedAt).sort().at(-1);
    const pushed = (pr.statusCheckRollup ?? []).map((c) => c.startedAt).filter((d) => d && !d.startsWith("0001")).sort()[0];
    const answered = ci === "pending" && asked && pushed > asked;
    const state = pr.reviewDecision === "CHANGES_REQUESTED" && !answered ? "failed" : ci;
    if (!state) continue;
    byBranch[pr.headRefName] = state;
    if (!m) continue;
    const key = m[1].toUpperCase();
    if ((rank[state] ?? 0) > (rank[checks[key]] ?? 0)) checks[key] = state;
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
}
