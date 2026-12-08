// Spinning an agent out into its own space (its row's spin-out button): its tab moves to a new space after its own,
// named after the agent. No command moves a tab between spaces, so the move is an edit of the core's layout document
// (doc.get, edit, doc.set with the version read, as shepherdr-chat's hostpane.js hides a host), then the tab's
// terminals are labeled for the new space. The new space gets the old one's settings: its folder ("space.dirs"), its
// colour, its agent defaults ("space.defaults"), the chat's model picks for it (prefill.json), and the project board's connection (spaces.json and a copy of
// its token), with the board filtered to the agent's task and its sub-tasks. Board layout (cards, notes, view) starts fresh.
// This computer's spaces only: the document edited is this machine's.
// The agent becomes the space's orchestrator: its terminal is labeled shepherdr.orchestrator (agents-base.js lists it
// first, under its own header) and it's sent ORCHESTRATE, telling it to run the task's sub-tasks as sub-agents.

import { appHome, exec, hc, notify, panes, readTextFile, run, setShared, shared, spaces, writeTextFile } from "herdr";

const HELLO = '{"jsonrpc":"2.0","id":1,"method":"hello","params":{"generation":1}}';
const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const sleep = (ms) => exec("sleep", [String(ms / 1000)]).catch(() => {});

async function rpc(method, params) {
  const req = JSON.stringify({ jsonrpc: "2.0", id: 2, method, params });
  const r = await exec("/bin/sh", ["-c", `printf '%s\\n' ${q(HELLO)} ${q(req)} | hc connect`]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc connect: exit ${r.code}`);
  const res = r.stdout.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x?.id === 2);
  if (!res) throw new Error(`${method}: no answer`);
  if (res.error) throw Object.assign(new Error(res.error.message ?? `${method} failed`), { kind: res.error.data?.kind ?? null });
  return res.result;
}

function walk(n, f) {
  if (!n) return;
  f(n);
  for (const c of n.children ?? []) walk(c, f);
}

// Whether the document holds the tabs and panes the app shows now: a write before the app has written its own latest
// change makes it drop that change (hostpane.js inStep).
function inStep(doc) {
  const docTabs = new Set(), docPanes = new Set();
  for (const s of doc?.spaces ?? []) for (const t of s.tabs ?? []) {
    docTabs.add(t.id);
    walk(t.root, (n) => { if (!n.children?.length) docPanes.add(n.id); });
  }
  const local = (id) => !String(id).includes("/");
  const appTabs = spaces().flatMap((s) => s.tabs.map((t) => t.id)).filter(local);
  const appPanes = panes().map((p) => p.pane).filter(local);
  return appTabs.length === docTabs.size && appTabs.every((t) => docTabs.has(t))
    && appPanes.length === docPanes.size && appPanes.every((p) => docPanes.has(p));
}

// Moves tab into a new space { id, name, folder } placed after its own, or (into) to the end of the space with that id;
// a space left with no tabs is dropped, as closing its last tab would. Resolves to the tab's terminals.
async function moveTab(tab, space, into) {
  for (let i = 0; ; i++) {
    const { value: doc, version } = await rpc("doc.get", { name: "herdr-app" });
    if (!doc?.spaces) throw new Error("no layout document");
    if (!inStep(doc) && i < 20) { await sleep(250); continue; } // the app has a change of its own to write first
    const from = doc.spaces.find((s) => s.tabs?.some((t) => t.id === tab));
    if (!from) throw new Error("its tab isn't in the layout document");
    const moved = from.tabs.find((t) => t.id === tab);
    from.tabs = from.tabs.filter((t) => t !== moved);
    if (into) {
      const to = doc.spaces.find((s) => s.id === into);
      if (!to) throw new Error("that space isn't in the layout document");
      to.tabs = [...(to.tabs ?? []), moved];
      if (!from.tabs.length) doc.spaces = doc.spaces.filter((s) => s !== from);
    } else doc.spaces.splice(doc.spaces.indexOf(from) + 1, 0, { ...space, tabs: [moved] });
    const terminals = [];
    walk(moved.root, (n) => n.content?.terminal && terminals.push(n.content.terminal));
    try {
      await rpc("doc.set", { name: "herdr-app", value: doc, version });
      return terminals;
    } catch (e) {
      if (e.kind !== "conflict" || i >= 23) throw e;
    }
  }
}

// The agent's task, as the board's Task panel finds it: attached to its terminal, else an ID in its names.
function taskOf(a) {
  const attached = shared("project-board.attached")?.[a.address];
  if (attached != null) return attached || null;
  const space = spaces().find((s) => s.id === a.space);
  const names = [space?.tabs.find((t) => t.id === a.tab)?.name, ...panes().filter((p) => p.tab === a.tab).flatMap((p) => [p.name, p.title, p.branch])];
  return names.map((s) => /\b([A-Z]{2}-\d+)\b/i.exec(s ?? "")).find(Boolean)?.[1].toUpperCase() ?? null;
}

// What a spun-out agent is told: it's an already-running session, so this arrives as a message, not a system prompt.
const ORCHESTRATE = (task) => `You're now the orchestrator of this space${task ? `, for ${task} and its sub-tasks` : ""}. \
Don't do the sub-tasks yourself: \
${task ? `read ${task} with the Notion MCP tools, with its sub-tasks and their Blocked by relations` : "split the work into sub-tasks, noting which depend on which"}, \
then start a first-class agent per sub-task whose blockers are all cleared, all of those at once, each in its own worktree, with \
\`${appHome()}/mods/shepherdr-chat/agent.mjs --title "<ID title>" --cwd <its worktree> --report-to $HC_TERMINAL_ID "<brief>"\` \
(outside the sandbox; each gets its own chat tab in this space and its own PR; not claude-chat sub-agents). \
The target branch is the integration branch the person names to you (say "use int-x"), else the default branch of the repo at this space's folder (origin/HEAD). \
A branch they name partway through applies to every sub-task started from then on; agents already running keep theirs. \
If a named branch isn't on origin, create it from origin/<default branch>, push it and tell the person you did, before starting any agent against it. \
A blocker is cleared once it has a PR merged into the target and no open PR (a blocker outside this task tree: once its Notion status is Done). \
An open PR, green or not, doesn't clear it, and nor does one merged into any other branch. \
Brief each agent as a peer: its task ID, what to build, what it must not touch, and the target branch: \
\`git fetch\` just before, branch from the latest origin/<target> and open its PR against <target>, never stacked on another sub-task's PR. \
You're told each time one's turn ends: read the end of its transcript to see whether its PR is up or it's stuck (ask it with agent.mjs --report if that's unclear). \
You're also told when an agent's PR is merged or closed: "[PR <url> merged into <base>]" or "[PR <url> closed without merging]". \
Check it with \`gh pr view <url> --json state,baseRefName,mergedAt\`, then start every sub-task whose blockers are now all cleared, all at once. \
A merge into a base other than the target clears nothing: ask that agent to retarget its PR. \
A PR closed without merging clears nothing: tell the person which sub-tasks are stuck behind it. \
You never merge PRs; the person does. While PRs are up but unmerged and nothing else is running, tell the person which PRs are waiting on a merge. \
Keep going until every sub-task is done, then do the integration and tell the person what shipped and what's left.`;

const copyKey = (key, from, to) => shared(key)?.[from] != null && setShared(key, { ...shared(key), [to]: shared(key)[from] });

// The project board's settings for the new space: the old space's connection, the token copied so that forgetting
// one space's connection leaves the other's, and the filter replaced by the agent's task tree.
async function copyBoard(from, to, task) {
  const path = `${appHome()}/data/project-board/spaces.json`;
  const text = await readTextFile(path).catch(() => null);
  const all = JSON.parse(text || "{}");
  if (!all[from]) return;
  const entry = { ...all[from] };
  if (entry.tokenFile === `${appHome()}/data/project-board/tokens/${from}-notion`) {
    const tokenFile = `${appHome()}/data/project-board/tokens/${to}-notion`;
    if ((await exec("cp", ["-p", entry.tokenFile, tokenFile]).catch(() => null))?.code === 0) entry.tokenFile = tokenFile;
  }
  if (task) entry.root = task;
  else delete entry.root;
  all[to] = entry;
  await writeTextFile(path, JSON.stringify(all, null, 2) + "\n", text);
  setShared("project-board.config-rev", Date.now());
}

// The chat's model, thinking and mode picks for the space (shepherdr-chat's prefill.json, per provider). Written once
// the space is live: the chat drops entries for spaces it doesn't know.
async function copyPrefill(from, to) {
  const path = `${appHome()}/data/herdr-chat/prefill.json`;
  const text = await readTextFile(path).catch(() => null);
  const all = JSON.parse(text || "{}");
  let changed = false;
  for (const p of Object.values(all)) if (p?.spaces?.[from]) (p.spaces[to] = p.spaces[from]), (changed = true);
  if (changed) await writeTextFile(path, JSON.stringify(all), text);
}

// Whether a's tab can be spun out: a tab of this computer's, in a space with another tab to leave behind.
export const canSpinOut = (a) => {
  const s = spaces().find((x) => x.id === a.space);
  return Boolean(s && !s.machine && !String(a.tab).includes("/") && s.tabs.some((t) => t.id !== a.tab));
};

const busy = new Set();
export async function spinOut(a, name) {
  if (busy.has(a.tab)) return;
  busy.add(a.tab);
  try {
    const from = spaces().find((s) => s.id === a.space);
    const id = `sp${Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}`;
    const folder = shared("space.dirs")?.[from.id] ?? from.folder;
    const task = taskOf(a);
    copyKey("space.dirs", from.id, id);
    copyKey("space.colors", from.id, id);
    copyKey("space.defaults", from.id, id);
    setShared("agents-sidebar.context-panel-last-agent", { ...shared("agents-sidebar.context-panel-last-agent"), [id]: a.address });
    await copyBoard(from.id, id, task);
    const terminals = await moveTab(a.tab, { id, name: name ?? "", folder });
    for (let i = 0; i < 40 && !spaces().some((s) => s.id === id); i++) await sleep(100);
    // Where Herdr looks for a terminal it adopts again (after a restart): labeled for the space it's in now.
    await Promise.all(terminals.map((t) => hc(["label", t, `herdr.space=${id}`]).catch(() => null)));
    await hc(["label", a.address, "shepherdr.orchestrator=1"]).catch(() => null);
    hc(["send", a.address, ORCHESTRATE(task)]).catch(() => null); // waits out a working turn: not awaited
    run("space.select", { id });
    await copyPrefill(from.id, id);
  } catch (e) {
    notify({ title: "Couldn't spin it out", body: String(e?.message ?? e), level: "error" });
  } finally {
    busy.delete(a.tab);
  }
}

// The spaces a's tab can move to (its row's Move to): this computer's others, for a tab of this computer's.
export const moveTargets = (a) => String(a.tab).includes("/") || spaces().find((s) => s.id === a.space)?.machine
  ? [] : spaces().filter((s) => !s.machine && s.id !== a.space);

// Moves a's tab to the end of the space with id to; its terminals are labeled for it, as spinOut's are.
export async function moveToSpace(a, to) {
  if (busy.has(a.tab)) return;
  busy.add(a.tab);
  try {
    const terminals = await moveTab(a.tab, null, to);
    await Promise.all(terminals.map((t) => hc(["label", t, `herdr.space=${to}`]).catch(() => null)));
  } catch (e) {
    notify({ title: "Couldn't move it", body: String(e?.message ?? e), level: "error" });
  } finally {
    busy.delete(a.tab);
  }
}
