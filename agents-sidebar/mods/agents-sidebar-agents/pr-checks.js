// PRs' states by task ID, as the sidebar's and the project board's agent rings show them: "failed" (has problems: a
// failed check, or changes requested not yet answered), "pending" (checks running), "passed" (ready to merge);
// "merged" for a recently merged PR with no open one.
// The one PR poller: agents-sidebar-agents runs it for every local space (the shown one first) and publishes its
// answers in shared state, where the project board (PR_KEY) and the PR tab (REVS_KEY, to know when to fetch a PR's
// details again) read them.
// Change detection is REST with ETags: a 304 Not Modified doesn't count against GitHub's rate limit, so an unchanged
// PR costs nothing. GraphQL (5,000 points an hour, shared with every agent's `gh`) is left to the PR tab, which
// fetches a PR's details only when its revision here changes.

import { appHome, exec, readTextFile, setShared, shared, writeTextFile } from "herdr";

export const PR_KEY = "agents-sidebar.pr-checks"; // space id -> { tasks, cwds, prs } (loadChecks)
export const REVS_KEY = "agents-sidebar.pr-revs"; // PR url -> a hash of its REST answers: changes when the PR does
export const LIMIT_KEY = "agents-sidebar.github-limit"; // ms when GitHub's rate limit resets, while it's hit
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

// ---- GitHub calls: logged, rate-limit aware. github-pr's data.js has a copy (mods can't import each other's files).

const LOG = () => `${appHome()}/data/github-calls.log`;
// One line per call: time, what, HTTP status, which budget, what's left of it. Rolled over past 5 MB.
export function logCall(what, status, resource, remaining) {
  const line = `${new Date().toISOString()} ${what} ${status} ${resource ?? "-"} ${remaining ?? "-"}`;
  exec("sh", ["-c", 'f="$2"; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 5000000 ] && mv "$f" "$f.1"; printf "%s\\n" "$1" >> "$f"', "_", line, LOG()]).catch(() => {});
}
export const limitedUntil = () => (shared(LIMIT_KEY) > Date.now() ? shared(LIMIT_KEY) : 0);
// A rate-limit answer (403/429 with none left, or a secondary limit's retry-after) stops every call until it resets.
function noteLimit(status, h, text = "") {
  const hit = ((status === 403 || status === 429) && (h["x-ratelimit-remaining"] === "0" || h["retry-after"])) || /RATE_LIMIT/.test(text);
  if (!hit) return false;
  const until = h["retry-after"] ? Date.now() + Number(h["retry-after"]) * 1000 : Number(h["x-ratelimit-reset"] || 0) * 1000 || Date.now() + 60000;
  if (shared(LIMIT_KEY) !== until) setShared(LIMIT_KEY, until);
  return true;
}

// `gh api -i <path>`, sending etag as If-None-Match: { status, headers, body } (status 0: gh couldn't run or reach
// GitHub). gh exits nonzero on a 304, so the status comes from the printed headers, not the exit code.
export async function ghApi(path, etag) {
  if (limitedUntil()) return { status: 0, headers: {}, body: "" };
  const r = await exec("gh", ["api", "-i", ...(etag ? ["-H", `If-None-Match: ${etag}`] : []), path], { timeout: 30000 }).catch(() => null);
  const out = r?.stdout ?? "";
  const cut = out.search(/\r?\n\r?\n/);
  const [head, body] = cut < 0 ? [out, ""] : [out.slice(0, cut), out.slice(cut).replace(/^\r?\n\r?\n/, "")];
  const status = Number(/^HTTP\/[\d.]+ (\d+)/.exec(head)?.[1] ?? 0);
  const headers = {};
  for (const l of head.split(/\r?\n/).slice(1)) { const i = l.indexOf(":"); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
  logCall(`GET ${path.split("?")[0]}`, status || `exit ${r?.code ?? "?"}`, headers["x-ratelimit-resource"], headers["x-ratelimit-remaining"]);
  noteLimit(status, headers, body);
  return { status, headers, body };
}

// ETag'd answers: path -> { etag, data }, data being pick(the JSON), so a 304 reuses it. Kept on disk next to
// github-pr's cache, so a restart sends the stored ETags rather than fetching everything again.
const etags = new Map();
const touched = new Map(); // path -> when last asked for: a path not asked for in a day (an old head's checks) goes
const DISK = () => `${appHome()}/mods/github-pr/.cache/etags.json`;
let diskText = null, loaded = false;
async function loadDisk() {
  if (loaded) return;
  loaded = true;
  diskText = await readTextFile(DISK()).catch(() => null);
  try { for (const [k, v] of Object.entries(JSON.parse(diskText ?? "{}"))) if (!etags.has(k)) { etags.set(k, v); touched.set(k, Date.now()); } } catch {}
}
async function saveDisk() {
  for (const [k, at] of touched) if (Date.now() - at > 86400000) { etags.delete(k); touched.delete(k); }
  const text = JSON.stringify(Object.fromEntries(etags));
  if (text === diskText) return;
  await writeTextFile(DISK(), text, diskText).catch(async () => {
    await exec("mkdir", ["-p", DISK().replace(/\/[^/]+$/, "")]);
    await writeTextFile(DISK(), text, await readTextFile(DISK()).catch(() => null));
  }).then(() => { diskText = text; }, () => {});
}

// Thrown by conditional when ctx.abort() says stop (the shown space is due): loadChecks gives null for it.
const ABORTED = new Error("aborted");
// A conditional GET: { data, next } (next: the next page's path, from Link), or null when it failed (keep the last
// known). ctx (optional): memo, a Map of this poll cycle's answers by path, so spaces sharing a repo or a PR ask
// once a cycle; abort, checked before each request.
export async function conditional(path, pick, ctx) {
  if (ctx?.memo?.has(path)) return ctx.memo.get(path);
  if (ctx?.abort?.()) throw ABORTED;
  const r = settle(path, await ghApi(path, etags.get(path)?.etag), pick);
  ctx?.memo?.set(path, r);
  return r;
}
// Takes a conditional GET's answer r: a 304 gives the stored answer back; a 200 is picked and stored with its ETag.
export function settle(path, r, pick) {
  const old = etags.get(path);
  touched.set(path, Date.now());
  const next = /<https:\/\/api\.github\.com\/([^>]+)>;\s*rel="next"/.exec(r.headers?.link ?? "")?.[1] ?? null;
  if (r.status === 304 && old) return { data: old.data, next: old.next ?? null, same: true };
  if (r.status !== 200) return null;
  let data;
  try { data = pick(JSON.parse(r.body)); } catch { return null; }
  etags.set(path, { etag: r.headers.etag ?? null, data, next });
  return { data, next };
}
// Every page of a list (100 a page), each ETag'd; null if any failed.
async function pages(path, pick, ctx) {
  const all = [];
  for (let p = path, n = 0; p && n < 10; n++) {
    const r = await conditional(p, pick, ctx);
    if (!r) return null;
    all.push(...r.data);
    p = r.next;
  }
  return all;
}

const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
const up = (s) => (s ?? "").toUpperCase();

// The repo a folder is a checkout of, "owner/name" from its origin remote (git, so free), cached per folder.
const repos = new Map();
async function repoOf(cwd) {
  if (!repos.has(cwd)) {
    const url = (await exec("git", ["remote", "get-url", "origin"], { cwd }).catch(() => null))?.stdout?.trim() ?? "";
    repos.set(cwd, /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1] ?? null);
  }
  return repos.get(cwd);
}

// One open PR's REST answers (its detail, reviews, check runs and commit statuses, each ETag'd) in the GraphQL
// shape prState reads, plus rev: a hash of them all. null if any failed.
async function prDetail(repo, number, sha, ctx) {
  const pull = await conditional(`repos/${repo}/pulls/${number}`, (p) => ({ mergeable: p.mergeable, ms: p.mergeable_state, comments: p.comments,
    review_comments: p.review_comments, updated: p.updated_at, sha: p.head?.sha, state: p.state, merged: Boolean(p.merged_at), base: p.base?.ref }), ctx);
  sha = pull?.data.sha ?? sha;
  // A new review updates the PR, so an unchanged PR (a 304) keeps its stored reviews without asking.
  const rpath = `repos/${repo}/pulls/${number}/reviews?per_page=100`;
  if (pull?.same && etags.has(rpath)) touched.set(rpath, Date.now());
  const reviews = pull?.same && etags.has(rpath) ? { data: etags.get(rpath).data }
    : await conditional(rpath, (l) => l.map((v) => ({ id: v.id, state: v.state, login: v.user?.login, oid: v.commit_id })), ctx);
  const runs = await conditional(`repos/${repo}/commits/${sha}/check-runs?per_page=100`, (r) => r.check_runs.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion })), ctx);
  const status = await conditional(`repos/${repo}/commits/${sha}/status?per_page=100`, (r) => r.statuses.map((s) => ({ context: s.context, state: s.state })), ctx);
  if (!pull || !reviews || !runs || !status) return null;
  return {
    rev: hash(JSON.stringify([pull.data, reviews.data, runs.data, status.data])),
    open: pull.data.state === "open", merged: pull.data.merged, base: pull.data.base,
    mergeable: pull.data.mergeable === false ? "CONFLICTING" : pull.data.mergeable ? "MERGEABLE" : "UNKNOWN",
    headRefOid: sha,
    reviews: reviews.data.map((v) => ({ state: v.state, author: { login: v.login }, commit: { oid: v.oid } })),
    statusCheckRollup: [
      ...runs.data.map((c) => ({ __typename: "CheckRun", status: up(c.status), conclusion: up(c.conclusion) })),
      ...status.data.map((s) => ({ __typename: "StatusContext", state: up(s.state) })),
    ],
  };
}

// { tasks: { [task key]: state }, cwds: { [dir]: state of the PR on dir's branch }, prs: { [dir]: its branch's open
// and recently merged PR urls }, pending: any check running } from the first of `dirs` that's a GitHub checkout, plus
// revs (url -> rev) for its PRs and for `extra` (PR urls attached to agents, any repo); null when none can be read
// (keep the last known). Requests run one at a time.
// Only the open PRs something shows are watched (3-4 requests each): those on a dir's branch, or with a task ID in
// `wanted` (the space's agents' and board's). A shared repo can have hundreds open, and watching them all made a
// cycle take minutes; the rest go unwatched, as nothing shows them.
// ctx: { memo, abort } (see conditional); null when aborted.
export async function loadChecks(dirs, extra = [], wanted = new Set(), ctx) {
  try { return await load(dirs, extra, wanted, ctx); } catch (e) { if (e === ABORTED) return null; throw e; }
}

// Recently closed PRs, under any open one (a task can have both: an open PR beats a merged one). A merged one
// counts for its branch and task; one closed unmerged only gets its "closed" rev, so a watcher knows it's gone.
export function addClosed(list, { byBranch, urls, revs, checks }) {
  for (const pr of list) {
    // merged is absent in answers cached before closed-unmerged PRs were kept, which held merged ones only
    if (pr.merged === false) { revs[pr.url] = "closed"; continue; }
    byBranch[pr.head] ??= "merged";
    (urls[pr.head] ??= []).push(pr.url);
    revs[pr.url] = "merged";
    const m = TASK_ID.exec(pr.head) ?? TASK_ID.exec(pr.title);
    if (m) checks[m[1].toUpperCase()] ??= "merged";
  }
}

async function load(dirs, extra, wanted, ctx) {
  dirs = [...new Set(dirs.filter(Boolean))];
  if (limitedUntil()) return null;
  await loadDisk();
  let repo = null;
  for (const cwd of dirs) if ((repo = await repoOf(cwd))) break;
  if (!repo) return null;
  const open = await pages(`repos/${repo}/pulls?state=open&per_page=100`, (l) => l.map((p) => ({ number: p.number, url: p.html_url, title: p.title, head: p.head?.ref, sha: p.head?.sha, base: p.base?.ref })), ctx);
  if (!open) return null;
  const closed = await conditional(`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=50`,
    (l) => l.map((p) => ({ url: p.html_url, title: p.title, head: p.head?.ref, merged: Boolean(p.merged_at), base: p.base?.ref })), ctx);
  // Each folder's branch (a worktree each, often), so a PR with no task ID still finds its agent.
  const branches = {};
  for (const cwd of dirs) {
    const b = (await exec("git", ["branch", "--show-current"], { cwd }).catch(() => null))?.stdout?.trim();
    if (b) branches[cwd] = b;
  }
  const shown = new Set(Object.values(branches));
  const rank = { failed: 3, pending: 2, passed: 1 };
  const checks = {}, byBranch = {}, urls = {}, revs = {}, bases = {};
  let pending = false;
  addClosed(closed?.data ?? [], { byBranch, urls, revs, checks });
  for (const p of [...(closed?.data ?? []), ...open]) if (p.base) bases[p.url] = p.base;
  for (const p of open) {
    (urls[p.head] ??= []).push(p.url);
    const m = TASK_ID.exec(p.head) ?? TASK_ID.exec(p.title);
    if (!shown.has(p.head) && !(m && wanted.has(m[1].toUpperCase()))) continue;
    const d = await prDetail(repo, p.number, p.sha, ctx);
    if (!d) { if (limitedUntil()) return null; continue; } // rate-limited mid-cycle: keep the old answers
    revs[p.url] = d.rev;
    const state = prState(d);
    pending ||= prChecks(d.statusCheckRollup) === "pending";
    if (!state) continue;
    if (byBranch[p.head] === "merged") delete byBranch[p.head]; // reopened branch: the open PR
    byBranch[p.head] ??= state;
    if (!m) continue;
    const key = m[1].toUpperCase();
    if ((rank[state] ?? 0) > (rank[checks[key]] ?? 0)) checks[key] = state; // merged ranks 0: any open state wins
  }
  // Attached PRs this repo's lists didn't cover (another repo, or closed): their own revs.
  for (const url of extra) {
    if (url in revs) continue;
    const [, r, n] = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url) ?? [];
    if (!r) continue;
    const d = await prDetail(r, n, null, ctx);
    if (d) revs[url] = d.open ? d.rev : d.merged ? "merged" : "closed";
    if (d?.base) bases[url] = d.base;
    if (d?.open) pending ||= prChecks(d.statusCheckRollup) === "pending";
  }
  const cwds = {}, prs = {};
  for (const [cwd, b] of Object.entries(branches)) {
    if (byBranch[b]) cwds[cwd] = byBranch[b];
    prs[cwd] = urls[b] ?? [];
  }
  saveDisk();
  return { tasks: checks, cwds, prs, pending, revs, bases };
}

// An orchestrator's merge and close notes. seen: url -> "open", "merged" or "closed", as it last knew each of its
// space's agents' PRs (kept across restarts); urls: those agents' PRs now; revs, bases: this poll's (url -> base
// branch). A PR seen open that's now merged or closed gets one note; one first seen merged or closed gets none.
// Every seen PR is looked at, not just urls: a PR closed unmerged drops off its branch's list. { seen, notes }.
export function prNotes(seen, urls, revs, bases = {}) {
  const next = { ...seen }, notes = [];
  for (const url of new Set([...urls, ...Object.keys(seen)])) {
    if (revs[url] === undefined) continue; // not in this poll: keep what it knew
    const now = revs[url] === "merged" || revs[url] === "closed" ? revs[url] : "open";
    if (seen[url] === "open" && now === "merged") notes.push(`[PR ${url} merged into ${bases[url] ?? "an unknown base: check it with gh pr view"}]`);
    if (seen[url] === "open" && now === "closed") notes.push(`[PR ${url} closed without merging]`);
    next[url] = now;
  }
  return { seen: next, notes };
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
  // The ETag cache: a 200 stores the answer and its ETag (sent next time); a 304 gives the stored answer back.
  const path = "check/etag";
  settle(path, { status: 200, headers: { etag: '"e1"' }, body: '[{"n":1}]' }, (l) => l.map((x) => x.n));
  const r = settle(path, { status: 304, headers: {} }, () => { throw new Error("parsed a 304"); });
  const sent = etags.get(path)?.etag;
  etags.delete(path); touched.delete(path);
  if (sent !== '"e1"' || JSON.stringify(r?.data) !== "[1]") throw new Error("the ETag cache doesn't reuse its answer on a 304");
  // Closed PRs: an unmerged one gets only its "closed" rev; a merged one (or one cached without the flag) its branch and task.
  const out = { byBranch: {}, urls: {}, revs: {}, checks: {} };
  addClosed([{ url: "u1", head: "ab-1-x", title: "", merged: false }, { url: "u2", head: "ab-2-y", title: "" }], out);
  if (out.revs.u1 !== "closed" || out.byBranch["ab-1-x"] || out.urls["ab-1-x"] || out.checks["AB-1"]
    || out.revs.u2 !== "merged" || out.byBranch["ab-2-y"] !== "merged" || out.checks["AB-2"] !== "merged") throw new Error("addClosed is wrong");
  // Orchestrator notes: open -> merged (with its base) and open -> closed note once; first seen merged, none.
  let n = prNotes({}, ["a", "b", "c"], { a: "r1", b: "r2", c: "merged" });
  if (n.notes.length || n.seen.a !== "open" || n.seen.c !== "merged") throw new Error("prNotes notes a baseline");
  n = prNotes(n.seen, ["a"], { a: "merged", b: "closed", c: "merged" }, { a: "main" }); // b closed: off its branch's list
  if (n.notes.join("|") !== "[PR a merged into main]|[PR b closed without merging]") throw new Error(`prNotes is wrong: ${n.notes}`);
  if (prNotes(n.seen, ["a"], { a: "merged", b: "closed" }).notes.length) throw new Error("prNotes notes twice");
  if (prNotes({ a: "open" }, [], {}).seen.a !== "open") throw new Error("prNotes forgets a PR missing from a poll");
}
