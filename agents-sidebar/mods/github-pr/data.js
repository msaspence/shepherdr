// github-pr's data: an agent's PRs, from `gh` (one GraphQL query per PR), plus the merge conflicts worked out
// locally with `git merge-tree`, since GitHub only says whether there are any.
// An agent's PRs are its branch's open PRs, plus ones attached to it, minus ones removed from it. Attachments and
// removals are made in the PR tab and kept per agent terminal in .links.json:
//   { "<terminal>": { "add": [url], "drop": [url], "seen": [url] } }
// A removed branch PR stays removed, even as the branch's PRs are fetched again. seen: the branch PRs found so
// far, so they stay once the branch is gone (its worktree removed after the merge, say).
// Module scope is shared by every copy of the mod (each panel, the merge dialog), so one cache serves them all.
import { appHome, checking, exec, home, readTextFile, setShared, shared, writeTextFile } from "herdr";

const LINKS = () => `${appHome()}/mods/github-pr/.links.json`;
const CACHE = "mods/github-pr/.cache"; // hidden, so downloads don't hot-reload the mod
export const METHOD_KEY = "agents-sidebar.github-pr-method"; // the last merge method picked

const QUERY = `query($owner:String!,$repo:String!,$number:Int!){
 repository(owner:$owner,name:$repo){
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
  pullRequest(number:$number){
   id number title url state isDraft mergeable mergeStateStatus reviewDecision additions deletions changedFiles
   baseRefName headRefName
   viewerCanEnableAutoMerge viewerCanDisableAutoMerge autoMergeRequest{ mergeMethod }
   baseRef{ branchProtectionRule{ requiredStatusCheckContexts } }
   reviewRequests(first:30){ nodes{ requestedReviewer{ __typename ... on User{ login avatarUrl } ... on Team{ name avatarUrl } } } }
   reviews(first:100){ nodes{ id url state body author{ login avatarUrl } } }
   comments(first:100){ nodes{ id url body createdAt author{ login avatarUrl } } }
   reviewThreads(first:100){ nodes{ id isResolved isOutdated diffSide path line startLine originalLine originalStartLine
    comments(first:50){ nodes{ id url body createdAt author{ login avatarUrl } } } } }
   commits(last:1){ nodes{ commit{ oid statusCheckRollup{ contexts(first:100){ nodes{ __typename
    ... on CheckRun{ name status conclusion detailsUrl databaseId isRequired(pullRequestNumber:$number)
      steps(first:100){ nodes{ number name status conclusion } }
      checkSuite{ app{ name logoUrl } workflowRun{ workflow{ name } } } }
    ... on StatusContext{ context state targetUrl avatarUrl isRequired(pullRequestNumber:$number) } } } } } } }
  }
 }
}`;

// The files `git merge-tree` can't merge, each with its conflict blocks' line ranges ("path\t12-20,40-52").
// $1 the base branch, $2 the head: HEAD for the agent's own branch, else a branch fetched from origin.
const CONFLICTS_SH = `
git fetch -q origin "$1" 2>/dev/null
head=HEAD; if [ "$2" != HEAD ]; then git fetch -q origin "$2" 2>/dev/null; head="origin/$2"; fi
out=$(git merge-tree --write-tree --name-only --no-messages "$head" "origin/$1"); [ $? -eq 1 ] || exit 0
tree=$(printf '%s\\n' "$out" | head -1)
printf '%s\\n' "$out" | tail -n +2 | awk 'NF && !seen[$0]++' | while IFS= read -r f; do
  lines=$(git cat-file -p "$tree:$f" 2>/dev/null | awk '/^<<<<<<< /{s=NR} /^>>>>>>> /{if(s){printf "%s%d-%d", (n++?",":""), s, NR; s=0}}')
  printf '%s\\t%s\\n' "$f" "$lines"
done`;

const entries = new Map(); // "terminal\ncwd\nbranch" -> { at, busy, prs, error }
const avatars = new Set(); // cached avatar files, by name
let links = {}, linksText = null;
let gen = 0; // bumped by invalidate, so a fetch already running when something changed doesn't count as fresh
const attaching = new Map(); // terminal -> Set of PR URLs attached but not fetched yet
const REV = "agents-sidebar.github-pr-rev";
// What this tab fetches again on, from agents-sidebar-agents' PR poller (its pr-checks.js), which watches PRs with
// free REST conditional requests: its space states (prs: each folder's branch PRs) and each PR's revision.
const SIDEBAR = "agents-sidebar.pr-checks";
const REVS = "agents-sidebar.pr-revs";
const LIMIT = "agents-sidebar.github-limit"; // ms when GitHub's rate limit resets, while it's hit

// ---- GitHub calls: logged, rate-limit aware. A copy of agents-sidebar-agents' pr-checks.js (mods can't import
// each other's files): keep them alike.
const LOG = () => `${appHome()}/data/github-calls.log`;
function logCall(what, status, resource, remaining) {
  const line = `${new Date().toISOString()} ${what} ${status} ${resource ?? "-"} ${remaining ?? "-"}`;
  exec("sh", ["-c", 'f="$2"; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 5000000 ] && mv "$f" "$f.1"; printf "%s\\n" "$1" >> "$f"', "_", line, LOG()]).catch(() => {});
}
const limitedUntil = () => (shared(LIMIT) > Date.now() ? shared(LIMIT) : 0);
// "GitHub rate limit reached, resumes at HH:MM" while it's hit, else null.
export function limitNote() {
  const until = limitedUntil();
  return until ? `GitHub rate limit reached, resumes at ${new Date(until).toTimeString().slice(0, 5)}` : null;
}
function noteLimit(status, h, text = "") {
  const hit = ((status === 403 || status === 429) && (h["x-ratelimit-remaining"] === "0" || h["retry-after"])) || /RATE_LIMIT|rate limit exceeded/i.test(text);
  if (!hit) return false;
  const until = h["retry-after"] ? Date.now() + Number(h["retry-after"]) * 1000 : Number(h["x-ratelimit-reset"] || 0) * 1000 || Date.now() + 60000;
  if (shared(LIMIT) !== until) setShared(LIMIT, until);
  return true;
}
// `gh api -i …`: { status, headers, body }, logged; throws while rate-limited.
async function ghApi(args, what) {
  if (limitedUntil()) throw new Error(limitNote());
  const r = await exec("gh", ["api", "-i", ...args], { cwd: home(), timeout: 30000 });
  const out = r.stdout ?? "";
  const cut = out.search(/\r?\n\r?\n/);
  const [head, body] = cut < 0 ? [out, ""] : [out.slice(0, cut), out.slice(cut).replace(/^\r?\n\r?\n/, "")];
  const status = Number(/^HTTP\/[\d.]+ (\d+)/.exec(head)?.[1] ?? 0);
  const headers = {};
  for (const l of head.split(/\r?\n/).slice(1)) { const i = l.indexOf(":"); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
  logCall(what, status || `exit ${r.code}`, headers["x-ratelimit-resource"], headers["x-ratelimit-remaining"]);
  if (noteLimit(status, headers, body + r.stderr)) throw new Error(limitNote());
  return { status, headers, body, stderr: r.stderr };
}

// Reads .links.json; true (and every answer stale) when it changed.
async function readLinks() {
  const text = (await readTextFile(LINKS()).catch(() => null)) ?? null;
  if (text === linksText) return false;
  linksText = text;
  try { links = JSON.parse(text ?? "{}") ?? {}; } catch { links = {}; }
  invalidate();
  return true;
}
const linksFor = (terminal) => ({ add: links[terminal]?.add ?? [], drop: links[terminal]?.drop ?? [], seen: links[terminal]?.seen ?? [] });

// Attaches a PR to an agent (on), or removes it (off, which also keeps its branch's PR from coming back).
// A removed PR goes from the cached answers at once; an attached one shows as loading (attaching) until it's
// fetched, which starts at once: bumping REV redraws every panel, and the redraw finds its answer stale.
export async function setLink(terminal, url, on) {
  await readLinks();
  const l = linksFor(terminal);
  const next = on ? { add: [...new Set([...l.add, url])], drop: l.drop.filter((u) => u !== url) }
    : { add: l.add.filter((u) => u !== url), drop: [...new Set([...l.drop, url])] };
  next.seen = l.seen;
  await writeTextFile(LINKS(), JSON.stringify({ ...links, [terminal]: next }, null, 2) + "\n", linksText);
  if (!attaching.has(terminal)) attaching.set(terminal, new Set());
  if (on) attaching.get(terminal).add(url);
  else {
    attaching.get(terminal).delete(url);
    for (const [key, e] of entries) if (key.startsWith(`${terminal}\n`) && e.prs) saveToDisk(key, (e.prs = e.prs.filter((pr) => pr.url !== url)));
  }
  await readLinks();
  setShared(REV, Date.now());
}

// PRs attached to this agent that haven't been fetched yet.
export const attachingFor = (terminal) => [...(attaching.get(terminal) ?? [])];


// Other gh calls (lists, merges): logged by exit code, as gh doesn't print their headers.
async function gh(args, cwd) {
  if (limitedUntil()) throw new Error(limitNote());
  const r = await exec("gh", args, { cwd: cwd ?? home(), timeout: 30000 });
  logCall(`gh ${args.slice(0, 2).join(" ")}`, r.code === 0 ? "ok" : `exit ${r.code}`);
  if (r.code !== 0) {
    if (noteLimit(0, {}, r.stderr)) throw new Error(limitNote());
    throw new Error(r.stderr.trim().split("\n").pop() || `gh exited with ${r.code}`);
  }
  return r.stdout;
}

// For the attach dialog: the repo a folder is a checkout of ("owner/name", or null), the repos this account can
// see (most recently pushed first; the first 100), and a repo's open PRs.
export async function repoOf(folder) {
  try { return (await gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], folder)).trim() || null; } catch { return null; }
}
// The first repo among folders ("owner/name"), from a cache filled in the background: undefined while still
// looking, null when none is a repo. Redraws the panel (cx) as answers arrive.
const repoCache = new Map(); // folder -> "owner/name" | null, or undefined while looking
export function repoFor(folders, cx) {
  for (const f of folders) {
    if (!repoCache.has(f)) {
      repoCache.set(f, undefined);
      if (!checking()) cx.spawn(async (cx) => { repoCache.set(f, await repoOf(f)); cx.notify(); });
    }
    const r = repoCache.get(f);
    if (r !== null) return r; // a repo, or undefined: still looking at this one
  }
  return null;
}
export async function listRepos() {
  return JSON.parse(await gh(["api", "user/repos?per_page=100&sort=pushed", "--jq", "[.[].full_name]"]));
}
export async function openPrs(repo) {
  return JSON.parse(await gh(["pr", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", "number,title,url,author,headRefName,isDraft"]));
}

// The cached PRs for ctx's agent ({ prs, error, at } or null before the first answer), fetching again when stale.
// Called from render: the fetch runs on the panel's cx and redraws it when done.
const STUCK = 120000;
export function load(ctx) {
  const { cwd, branch, cx } = ctx;
  const terminal = ctx.agent?.terminal ?? null;
  if (!cwd) return null;
  prune();
  const key = `${terminal}\n${cwd}\n${branch}`;
  let e = entries.get(key);
  if (!e) {
    entries.set(key, (e = { at: 0, busy: 0, prs: null, error: null }));
    // Last run's answer from disk, shown (as stale) until the fetch below lands, so a restart or reload doesn't
    // start every panel on a spinner.
    if (!checking()) readTextFile(diskFile(key)).then((text) => {
      if (e.at || !text) return;
      e.prs = JSON.parse(text);
      e.at = 1;
      for (const pr of e.prs) for (const x of [...pr.reviews, ...pr.threads.flatMap((th) => th.comments), ...pr.checks]) cacheAvatar(x.avatar);
      cx.notify();
    }).catch(() => {});
  }
  // Fetched (GraphQL) once a session, after a change made here (invalidate), and when the poller sees one of its PRs
  // change (sig); never on a timer, but a failed one every 2 minutes. busy: when the fetch started. It runs on the
  // panel's cx, so a panel closed or reloaded mid-fetch drops it and it never finishes: past STUCK it's taken for
  // dead and fetched again.
  const sig = signature(cwd, terminal);
  if (e.sig === null && e.at > 1) e.sig = sig; // the poller's first answer since this was fetched: not a change
  if (!(e.busy && Date.now() - e.busy < STUCK) && !checking() && !limitedUntil() && (e.at <= 1 || sig !== e.sig || (e.error && Date.now() - e.at > 120000))) {
    const mine = (e.busy = Date.now());
    e.sig = sig;
    cx.spawn(async (cx) => {
      const started = gen;
      const waiting = attachingFor(terminal);
      try {
        const prs = await fetchPrs(cwd, branch, terminal);
        // One that started before a change (a close or merge, say) is stale: keep what's shown, which already
        // has the change, until the refetch below lands. Only take it when there's nothing to show yet.
        if (started === gen || !e.prs) {
          e.prs = prs;
          e.error = null;
          saveToDisk(key, e.prs);
        }
      } catch (err) {
        e.error = String(err?.message ?? err);
      }
      // Only a fresh answer settles attaching PRs: one that started before the link file was re-read can miss
      // them, and dropping their loading rows then left a gap until the refetch.
      if (started === gen) for (const url of waiting) attaching.get(terminal)?.delete(url);
      if (e.busy !== mine) return; // taken for dead and fetched again meanwhile
      e.at = started === gen ? Date.now() : 1;
      e.busy = 0;
      cx.notify();
    });
  }
  return e.at ? e : null;
}

// The poller's branch PRs for a folder (open and recently merged urls), or undefined when it hasn't polled it
// (another space, or not yet).
function branchPrs(cwd) {
  for (const sp of Object.values(shared(SIDEBAR) ?? {})) if (sp?.prs?.[cwd]) return sp.prs[cwd];
  return undefined;
}
// What an entry's answer depends on, as the poller sees it: its folder's branch PRs and each of its PRs' revisions;
// null while the poller knows none of them.
function signature(cwd, terminal) {
  const revs = shared(REVS) ?? {};
  const l = linksFor(terminal), known = branchPrs(cwd);
  const urls = [...new Set([...(known ?? []), ...l.seen, ...l.add])].sort();
  if (!known && !urls.some((u) => u in revs)) return null;
  return JSON.stringify([known ?? null, urls.map((u) => revs[u] ?? null)]);
}

// Each agent's last answer on disk, one JSON file per entry key in the (git-ignored) .cache folder, so no
// agent's file is ever another's. Written on every fetch, so its age is how long since the agent was last shown.
// Herdr's file calls and exec, not fs/promises: that needs a capabilities.fs grant in mod.json and, without
// one, fails silently in the app. Over readTextFile's 1 MiB limit the read fails and the panel just waits for
// the fetch, as before.
const DISK = () => `${appHome()}/${CACHE}/prs`;
const diskFile = (key) => `${DISK()}/${key.replace(/[^A-Za-z0-9.-]+/g, "_")}.json`;
async function saveToDisk(key, prs) {
  const file = diskFile(key), text = JSON.stringify(prs);
  const old = await readTextFile(file).catch(() => null);
  // writeTextFile doesn't make folders; on the first write, make prs/ and try once more.
  await writeTextFile(file, text, old).catch(async () => {
    await exec("mkdir", ["-p", DISK()]);
    await writeTextFile(file, text, old);
  }).catch(() => {}); // another copy of the mod wrote it meanwhile: theirs is as fresh
}
// An agent's files go when it's archived (agents-sidebar-agents/archive.js); undoing that just fetches again.
export function forgetAgent(terminal) {
  if (!terminal) return;
  for (const key of [...entries.keys()]) if (key.startsWith(`${terminal}\n`)) entries.delete(key);
  const prefix = diskFile(`${terminal}\n`).split("/").pop().replace(/\.json$/, "");
  exec("find", [DISK(), "-name", `${prefix}*`, "-delete"]).catch(() => {});
}
// Files not written for 14 days (agents gone without an archive, or not shown since), checked once a day.
const DAY = 86400000;
let pruned = 0;
function prune() {
  if (Date.now() - pruned < DAY || checking()) return;
  pruned = Date.now();
  exec("find", [DISK(), "-name", "*.json", "-mmin", `+${14 * 24 * 60}`, "-delete"]).catch(() => {});
}

// Every cached answer is fetched again on its panel's next render (after a merge, say).
export function invalidate() {
  gen++;
  for (const e of entries.values()) e.at = 1;
}

async function fetchPrs(cwd, branch, terminal) {
  if (linksText === null) await readLinks();
  const l = linksFor(terminal);
  let mine = [];
  try {
    // Merged ones too (the work landed), but not closed ones (abandoned).
    // The poller's answer when it has one (no call), else gh's.
    const known = branchPrs(cwd);
    if (known) mine = known;
    else if (branch) mine = JSON.parse(await gh(["pr", "list", "--head", branch, "--state", "all", "--json", "url,state"], cwd))
      .filter((p) => p.state !== "CLOSED").map((p) => p.url);
  } catch (e) {
    if (!l.add.length && !l.seen.length) throw e; // not a GitHub repo, say; attached PRs can still show
  }
  if (terminal && mine.some((u) => !l.seen.includes(u))) {
    l.seen = [...new Set([...l.seen, ...mine])];
    const next = { ...links, [terminal]: l }, text = JSON.stringify(next, null, 2) + "\n";
    // Not readLinks() after: its invalidate would fetch everything again for nothing.
    if (await writeTextFile(LINKS(), text, linksText).then(() => true, () => false)) { links = next; linksText = text; }
  }
  mine = [...new Set([...mine, ...l.seen])];
  const urls = [...new Set([...mine.filter((u) => !l.drop.includes(u)), ...l.add])];
  const prs = [];
  for (const url of urls) {
    const [, owner, repo, number] = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/) ?? [];
    if (!owner) continue;
    // A field this account can't read (branch protection, say) comes back null with an error beside the data.
    const r = await ghApi(["graphql", "-f", `query=${QUERY}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`], "graphql PR detail");
    let data;
    try { data = JSON.parse(r.body).data; } catch {}
    if (!data?.repository?.pullRequest) throw new Error(r.stderr.trim().split("\n").pop() || `Couldn't load #${number}`);
    const pr = normalize(owner, repo, data.repository);
    pr.auto = mine.includes(url); // from the agent's branch, not attached
    if (pr.mergeable === "CONFLICTING") pr.conflicts = await conflicts(cwd, pr.base, pr.head === branch ? "HEAD" : pr.head);
    prs.push(pr);
  }
  await Promise.all(prs.flatMap((pr) => [...pr.reviews, ...pr.threads.flatMap((th) => th.comments), ...pr.checks]).map((x) => cacheAvatar(x.avatar)));
  return prs;
}

const PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const OPINION = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

// The start of a comment's text as one plain line: no HTML, markdown marks or line breaks.
export const snippet = (body) => (body ?? "").replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ")
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#>*_`~|]/g, "").replace(/\s+/g, " ").trim().slice(0, 120) || "No text";

export function normalize(owner, repo, r) {
  const p = r.pullRequest;
  const who = (a) => ({ login: a?.login ?? "ghost", avatar: a?.avatarUrl ?? null });
  const comment = (c) => ({ id: c.id, url: c.url, body: c.body ?? "", snippet: snippet(c.body), at: c.createdAt, ...who(c.author) });
  // Threads: a review thread on a file's lines, or one conversation comment (no path). Open ones first.
  const threads = [
    ...p.comments.nodes.map((c) => ({ id: c.id, path: null, resolved: false, comments: [comment(c)] })),
    // threadId: what a reply goes to; side: LEFT (the old lines) or RIGHT; outdated: its lines have changed since.
    ...p.reviewThreads.nodes.filter((th) => th.comments.nodes.length).map((th) => ({
      id: th.comments.nodes[0].id, threadId: th.id, path: th.path, resolved: th.isResolved, side: th.diffSide, outdated: th.isOutdated,
      line: th.line ?? th.originalLine, start: th.startLine ?? th.originalStartLine, comments: th.comments.nodes.map(comment) })),
  ].sort((a, b) => a.resolved - b.resolved);

  // Each reviewer's standing review: their latest approval, change request or dismissal, else their latest comment.
  // Requested reviewers (again, or for the first time) are pending.
  const byAuthor = new Map();
  for (const rv of p.reviews.nodes) {
    if (rv.state === "PENDING") continue;
    const { login, avatar } = who(rv.author);
    const prev = byAuthor.get(login);
    if (!prev || OPINION.has(rv.state) || !OPINION.has(prev.state)) byAuthor.set(login, { id: rv.id, login, avatar, state: rv.state, url: rv.url, body: rv.body ?? "" });
  }
  for (const { requestedReviewer: q } of p.reviewRequests.nodes) {
    if (!q) continue;
    const login = q.login ?? q.name;
    byAuthor.set(login, { ...byAuthor.get(login), login, avatar: q.avatarUrl, state: "PENDING" });
  }
  const reviews = [...byAuthor.values()].map((rv) => ({ ...rv, threads: threads.filter((th) => th.comments.some((c) => c.login === rv.login)) }));

  const nodes = p.commits.nodes[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const runState = (n) => (n.status !== "COMPLETED" ? "running" : n.conclusion === "SKIPPED" ? "skipped" : PASS.has(n.conclusion) ? "passed" : "failed");
  // A check run's steps (GitHub Actions jobs have them; other apps' runs don't), and its job id for the log.
  const checks = nodes.map((n) => n.__typename === "CheckRun"
    ? { key: n.name, name: n.checkSuite?.workflowRun?.workflow?.name ? `${n.checkSuite.workflowRun.workflow.name} / ${n.name}` : n.name,
        state: runState(n),
        required: Boolean(n.isRequired), url: n.detailsUrl, avatar: n.checkSuite?.app?.logoUrl ?? null,
        job: n.checkSuite?.workflowRun ? n.databaseId : null,
        steps: (n.steps?.nodes ?? []).map((st) => ({ number: st.number, name: st.name, state: runState(st) })) }
    : { key: n.context, name: n.context,
        state: n.state === "SUCCESS" ? "passed" : n.state === "PENDING" || n.state === "EXPECTED" ? "running" : "failed",
        required: Boolean(n.isRequired), url: n.targetUrl, avatar: n.avatarUrl ?? null, job: null, steps: [] });
  const present = new Set(checks.map((c) => c.key));
  for (const key of p.baseRef?.branchProtectionRule?.requiredStatusCheckContexts ?? []) {
    if (!present.has(key)) checks.push({ key, name: key, state: "missing", required: true, url: null, avatar: null, job: null, steps: [] });
  }

  return {
    id: p.id, owner, repo, number: p.number, title: p.title, url: p.url, draft: p.isDraft, state: p.state,
    mergeable: p.mergeable, mergeState: p.mergeStateStatus, decision: p.reviewDecision,
    additions: p.additions, deletions: p.deletions, files: p.changedFiles,
    base: p.baseRefName, head: p.headRefName, sha: p.commits.nodes[0]?.commit?.oid ?? null, // the pushed head commit
    methods: [r.squashMergeAllowed && "squash", r.mergeCommitAllowed && "merge", r.rebaseMergeAllowed && "rebase"].filter(Boolean),
    autoMerge: p.autoMergeRequest?.mergeMethod?.toLowerCase() ?? null, // its method, or null when off
    canAuto: p.viewerCanEnableAutoMerge || p.viewerCanDisableAutoMerge,
    reviews, threads, checks, conflicts: null,
  };
}

async function conflicts(cwd, base, head) {
  try {
    const r = await exec("sh", ["-c", CONFLICTS_SH, "_", base, head], { cwd, timeout: 30000 });
    if (r.code !== 0) return null;
    return r.stdout.split("\n").filter(Boolean).map((l) => {
      const [path, ranges = ""] = l.split("\t");
      return { path, lines: ranges ? ranges.split(",").map((x) => x.split("-").map(Number)) : [] };
    });
  } catch {
    return null;
  }
}

// A finished Actions job's output, split into its steps: { [step number]: lines } once fetched, { error } if that
// failed, undefined while fetching. Fetched once per job (a re-run is a new job), on the asking panel's cx.
// GitHub serves a job's log only once it finishes, and as one stream: it's split where the runner starts each
// step, "##[group]Run …" or "Post job cleanup.", and where it completes the job. Skipped steps print nothing.
const logs = new Map(); // job id -> as above
export function jobLog(pr, check, cx) {
  if (!logs.has(check.job) && !checking()) {
    logs.set(check.job, undefined);
    cx.spawn(async (cx) => {
      try {
        logs.set(check.job, splitLog(await gh(["api", `repos/${pr.owner}/${pr.repo}/actions/jobs/${check.job}/logs`]), check.steps));
      } catch (e) {
        logs.set(check.job, { error: String(e?.message ?? e) });
      }
      setShared(REV, Date.now()); // every panel showing this job, not just the one that asked
    });
  }
  return logs.get(check.job);
}

export function splitLog(text, steps) {
  const parts = [[]];
  let completing = false;
  for (const raw of text.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/)) {
    const l = raw.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[\d;]*m/g, "");
    const done = !completing && /^(Evaluate and set job outputs|Cleaning up orphan processes)/.test(l);
    if (/^##\[group\]Run |^Post job cleanup\./.test(l) || done) parts.push([]);
    completing ||= done;
    if (l !== "##[endgroup]") parts.at(-1).push(l.replace(/^##\[group\]/, ""));
  }
  // Matched in order, so a job with an unusual shape (a step that logs a marker line) can shift the outputs.
  const out = {};
  steps.filter((st) => st.state !== "skipped").forEach((st, i) => { out[st.number] = parts[i] ?? []; });
  return out;
}

// Counts the rows show, and the PR's overall state.
export function summarize(pr) {
  const n = (list, f) => list.filter(f).length;
  const checks = {
    passed: n(pr.checks, (c) => c.state === "passed" || c.state === "skipped"), running: n(pr.checks, (c) => c.state === "running"),
    failed: n(pr.checks, (c) => c.state === "failed"), missing: n(pr.checks, (c) => c.state === "missing"),
    failedRequired: n(pr.checks, (c) => c.state === "failed" && c.required),
  };
  const reviews = {
    approved: n(pr.reviews, (r) => r.state === "APPROVED"), changes: n(pr.reviews, (r) => r.state === "CHANGES_REQUESTED"),
    pending: n(pr.reviews, (r) => r.state === "PENDING"),
  };
  const conflicting = pr.mergeable === "CONFLICTING";
  const changesRequested = pr.decision === "CHANGES_REQUESTED" || reviews.changes > 0;
  const failing = checks.failed > 0;
  const open = pr.state === "OPEN";
  const ready = open && !pr.draft && !conflicting && ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(pr.mergeState);
  const problems = [conflicting && "Merge conflicts", changesRequested && "Changes requested", failing && "Failing checks"].filter(Boolean);
  const text = !open ? (pr.state === "MERGED" ? "Merged" : "Closed") : ready ? "Ready to merge" : problems.length > 1 ? "Multiple problems" : problems[0]
    ?? (pr.draft ? "Draft" : checks.running ? "Checks running" : pr.mergeState === "BEHIND" ? "Out of date"
      : pr.decision === "REVIEW_REQUIRED" ? "Review required" : pr.mergeState === "UNKNOWN" ? "Checking mergeability" : "Blocked");
  return { checks, reviews, conflicting, changesRequested, failing, ready, open, text };
}

// Avatars and check app logos, downloaded once; avatarPath is null until the file exists.
const avatarName = (url) => `avatars/${url.replace(/^https?:\/\//, "").replace(/[^A-Za-z0-9]+/g, "_")}.png`;
const sized = (url) => (url.includes("avatars.githubusercontent.com") ? `${url}${url.includes("?") ? "&" : "?"}s=48` : url);
// The signed-in GitHub user, { login, avatar }, or null until it's fetched (once, in the background): an optimistic
// reply shows under it.
let me = null, meLoading = null;
export function viewer() {
  if (!me && !meLoading) {
    meLoading = exec("gh", ["api", "user", "--jq", "[.login, .avatar_url] | @tsv"], { cwd: home(), timeout: 15000 })
      .then(async (r) => {
        const [login, avatar] = r.stdout.trim().split("\t");
        if (r.code === 0 && login) { await cacheAvatar(avatar); me = { login, avatar: avatar || null }; }
      })
      .catch(() => {})
      .finally(() => { meLoading = null; });
  }
  return me;
}

async function cacheAvatar(url) {
  if (!url || avatars.has(avatarName(url))) return;
  const file = `${appHome()}/${CACHE}/${avatarName(url)}`;
  const r = await exec("sh", ["-c", 'test -s "$1" || curl -sfL --create-dirs -o "$1" "$2"', "_", file, sized(url)]).catch(() => null);
  if (r?.code === 0) avatars.add(avatarName(url));
}
export const avatarPath = (url) => (url && avatars.has(avatarName(url)) ? `${CACHE}/${avatarName(url)}` : null);

export const mergeMethod = (pr) => (pr.methods.includes(shared(METHOD_KEY)) ? shared(METHOD_KEY) : pr.methods[0] ?? "merge");

export async function merge(pr, method) {
  await gh(["pr", "merge", pr.url, `--${method}`]);
  pr.state = "MERGED"; // as for auto-merge below: no stale "open" between the merge and the refetch
  invalidate();
}

export async function setAutoMerge(pr, on) {
  await gh(["pr", "merge", pr.url, ...(on ? ["--auto", `--${mergeMethod(pr)}`] : ["--disable-auto"])]);
  pr.autoMerge = on ? mergeMethod(pr) : null; // show the new state until the refetch lands, not the stale one in between
  invalidate();
}

// For the agents list's archive dialog: an agent's open PRs (the panel's cached answer when it has one), and closing one.
export async function agentPrs(cwd, branch, terminal) {
  const e = entries.get(`${terminal}\n${cwd}\n${branch}`);
  const prs = e?.prs ?? await fetchPrs(cwd, branch, terminal);
  return prs.filter((pr) => pr.state === "OPEN");
}
// For the Changes tab's scope menu: an agent's PRs as already fetched, without fetching (this mod's tab title and
// Summary lines keep that fresh while its panel is open).
// Every PR already fetched for an agent, whatever its folder and branch (reveal's lookup).
export const terminalPrs = (terminal) => [...entries].filter(([k]) => k.startsWith(`${terminal}\n`)).flatMap(([, e]) => e.prs ?? []);
export const cachedPrs = (cwd, branch, terminal) => entries.get(`${terminal}\n${cwd}\n${branch}`)?.prs ?? [];
// Replies to a thread: a review thread gets a reply in it; a conversation comment, a new conversation comment.
// Resolves to the new comment, shaped as normalize's, and every panel fetches again.
const COMMENT = "id url body createdAt author{ login avatarUrl }";
export async function reply(prId, th, body) {
  const [query, vars, pick] = th.threadId
    ? [`mutation($id:ID!,$body:String!){ addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){ comment{ ${COMMENT} } } }`,
      th.threadId, (d) => d.addPullRequestReviewThreadReply.comment]
    : [`mutation($id:ID!,$body:String!){ addComment(input:{subjectId:$id,body:$body}){ commentEdge{ node{ ${COMMENT} } } } }`,
      prId, (d) => d.addComment.commentEdge.node];
  const r = await exec("gh", ["api", "graphql", "-f", `query=${query}`, "-f", `id=${vars}`, "-f", `body=${body}`], { cwd: home(), timeout: 30000 });
  let c;
  try { c = pick(JSON.parse(r.stdout).data); } catch {}
  if (!c) throw new Error(r.stderr.trim().split("\n").pop() || "Couldn't post the reply");
  await cacheAvatar(c.author?.avatarUrl);
  invalidate();
  setShared(REV, Date.now());
  return { id: c.id, url: c.url, body: c.body ?? "", snippet: snippet(c.body), at: c.createdAt, login: c.author?.login ?? "ghost", avatar: c.author?.avatarUrl ?? null };
}

// Replaces a comment's or review's text on GitHub (as ticking a task box there does); the mutation follows its id.
const EDIT = { PRRC: ["updatePullRequestReviewComment", "pullRequestReviewCommentId"], IC: ["updateIssueComment", "id"], PRR: ["updatePullRequestReview", "pullRequestReviewId"] };
export async function editBody(id, body) {
  const [name, key] = EDIT[id.split("_")[0]] ?? [];
  if (!name) throw new Error("Can't edit this here");
  await gh(["api", "graphql", "-f", `query=mutation($id:ID!,$body:String!){ ${name}(input:{${key}:$id,body:$body}){ clientMutationId } }`, "-f", `id=${id}`, "-f", `body=${body}`]);
  invalidate();
  setShared(REV, Date.now());
}

// Resolves a review thread on GitHub (on), or reopens it; th.resolved follows, and every panel fetches again.
export async function setResolved(th, on) {
  const name = on ? "resolveReviewThread" : "unresolveReviewThread";
  await gh(["api", "graphql", "-f", `query=mutation($id:ID!){ ${name}(input:{threadId:$id}){ thread{ isResolved } } }`, "-f", `id=${th.threadId}`]);
  th.resolved = on;
  invalidate();
  setShared(REV, Date.now());
}

// The review threads on a file's lines that still apply, from the agent's own branch PRs (attached ones can be
// from another repo), or from one PR (prUrl). Each with its PR: [{ pr, th }].
export function threadsOn(cwd, branch, terminal, path, prUrl = null) {
  const prs = cachedPrs(cwd, branch, terminal).filter((pr) => (prUrl ? pr.url === prUrl : pr.auto));
  return prs.flatMap((pr) => pr.threads.filter((th) => th.path === path && !th.outdated && th.line).map((th) => ({ pr, th })));
}

export async function closePr(pr) {
  await gh(["pr", "close", pr.url]);
  pr.state = "CLOSED"; // as for merge: show it closed now, not open until the refetch lands
  invalidate();
}
