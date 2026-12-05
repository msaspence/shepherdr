import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Textarea, TextareaState, ScrollHandle } from "gpui-base";
import { PathBuilder, Background } from "gpui-kit";
import { providers } from "./providers/index.js";
import notion from "./providers/notion.js";
import { CONFIG, REV_KEY, Setup, readConfig } from "./setup.js";
import { branchFor, checkBranch } from "./branch.js";
import { clear, route } from "./route.js";
import { ADDED_KEY, ATTACHED, AttachDialog, addToBoard, configsFor, check as checkPanel, statusPill, taskMenu, taskPage } from "./panel.js"; // also registers the context panel's Task tab
import { DRAFTS, addDraft, chatDraft, draftHost, check as checkDraft, draftChat, draftPage, draftTasks, isDraft, openDraft, removeDrafts, startConversion, watchDrafts } from "./draft.js";
import { agents, spaces, panes, terminals, theme, run, exec, home, appHome, readTextFile, shared, setShared, checking, openOverlay, closeOverlay, props, settings } from "herdr";

// Each space's project is in setup.js's CONFIG; a space without an entry gets a call to set one up.
const LINK_LOG = "/tmp/herdr-agent-links.jsonl";
const LINK_TTL_MS = 10 * 60 * 1000;
const CARD_W = 260;
const CARD_H = 130; // until a card reports its measured height
const POS_KEY = "project-board.pos";
const SESSIONS_KEY = "project-board.sessions"; // task key -> { chat, sessionFile, provider, cwd, tab }: its last chat session
const GRID_FROZEN_KEY = "project-board.grid-frozen";
const NEW_CARD_H = 150; // a new card's height before it has been measured
const GAP = 24;
const SIDE_W_KEY = "project-board.side-w"; // the task side panel's width, dragged by its left edge
const SPLIT_W_KEY = "project-board.split-w"; // its width while split around a draft's chat (draft.js)
const SPLIT_RIGHT_KEY = "project-board.split-right"; // the split's right side (the task) as a share of its width, dragged by the divider
const REMOVED_KEY = "project-board.removed"; // task key -> true: taken off the board by hand, kept off
const NOTES_KEY = "project-board.notes"; // note key -> { space, x, y, text }: text written on the board (the text tool)
const NOTE_W = 440; // a note's widest, before its text wraps
const NOTE_FONT = "Patrick Hand"; // Google Fonts (OFL), shipped in fonts/ and installed for the user on load
const NOTE_SIZE = 36;
const STICKY_W = 200; // a sticky note (the sticky tool): a fixed-width yellow square of note text
const STICKY_SIZE = 22;
const STICKY_BG = "#fde68a";
const STICKY_FG = "#3d2f00";
const isNote = (k) => k.startsWith("note-");
const SPAWN_KEY = "project-board.spawn"; // space -> { x, y }: the board point new cards are placed around (its center)
const SPAWN_R = 16; // the spawn marker's radius, board units
const VIEW_KEY = "project-board.view"; // { x, y, z }: pan offset in screen px, zoom
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2.5;
const TASK_ID = /\b([A-Z]{2}-\d+)\b/i;
const GREEN = "#3fb950";
const CACHE = "mods/project-board/.cache";
const REQUESTS = () => `${appHome()}/data/project-board/requests`; // board.sh's: <id>.go in, <id>.result out // hidden, so downloads don't hot-reload the mod
// A space's card positions (task key -> { x, y }). Positions, removed cards, the view and the frozen grid are kept
// per space (key.<space id>), so two spaces on one database each have their own board.
const posOf = (space) => shared(`${POS_KEY}.${space}`) ?? {};
const setPos = (space, pos) => setShared(`${POS_KEY}.${space}`, pos);
// Before boards were per space they shared one copy: it goes to the first board set up (config order), which had it.
function adoptShared(space) {
  for (const key of [POS_KEY, REMOVED_KEY, GRID_FROZEN_KEY, VIEW_KEY]) {
    if (shared(key) == null) continue;
    if (shared(`${key}.${space}`) == null) setShared(`${key}.${space}`, shared(key));
    setShared(key, null);
  }
}


// Where an icon url is cached: the url's last part (names could collide across hosts; hash the url if a provider ever mixes them).
const iconFile = (url) => `icons/${url.split("/").pop()}`;

// Takes cards off the board for good: an active task would otherwise be placed again on the next load.
function removeFromBoard(space, keys) {
  const notes = { ...(shared(NOTES_KEY) ?? {}) };
  for (const k of keys.filter(isNote)) delete notes[k];
  if (keys.some(isNote)) setShared(NOTES_KEY, notes);
  keys = keys.filter((k) => !isNote(k));
  if (keys.some(isDraft)) removeDrafts(keys.filter(isDraft));
  if (!keys.length) return;
  const pos = { ...posOf(space) };
  for (const k of keys) delete pos[k];
  setPos(space, pos);
  keys = keys.filter((k) => !isDraft(k));
  const added = shared(ADDED_KEY) ?? {};
  if (Object.values(added).some((ks) => ks.some((k) => keys.includes(k))))
    setShared(ADDED_KEY, Object.fromEntries(Object.entries(added).map(([s, ks]) => [s, ks.filter((k) => !keys.includes(k))])));
  if (keys.length) setShared(`${REMOVED_KEY}.${space}`, { ...(shared(`${REMOVED_KEY}.${space}`) ?? {}), ...Object.fromEntries(keys.map((k) => [k, true])) });
}

// One PR's checks: "failed" if any failed, else "pending" if any are still running, else "passed"; null if it has none.
function prChecks(rollup) {
  const FAILED = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"];
  const states = rollup.map((c) =>
    c.__typename === "StatusContext"
      ? c.state === "PENDING" || c.state === "EXPECTED" ? "pending" : FAILED.includes(c.state) ? "failed" : "passed"
      : c.status !== "COMPLETED" ? "pending" : FAILED.includes(c.conclusion) ? "failed" : "passed"
  );
  return states.includes("failed") ? "failed" : states.includes("pending") ? "pending" : states.length ? "passed" : null;
}

// `amount` of color `a` over color `b`, as one opaque #rrggbb. Theme colors are hex; anything else falls back to `b`.
function mix(a, b, amount) {
  const rgb = (c) => (/^#[0-9a-f]{6}/i.test(c) ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : null);
  const [x, y] = [rgb(a), rgb(b)];
  if (!x || !y) return b;
  return "#" + x.map((v, i) => Math.round(v * amount + y[i] * (1 - amount)).toString(16).padStart(2, "0")).join("");
}

/** Whiteboard of project tasks (from providers/): draggable cards, orthogonal "Blocked by" arrows,
 *  glowing avatars for agents working each task, and green curves for recent agent-to-agent messages. */
export default class ProjectBoard extends View {
  init(_props, cx) {
    // The context panel's loader window: importing panel.js was all it needed.
    if (props()?.["context-panel"]) return (this.loader = true);
    if (["setup", "settings"].includes(props()?.variant)) return (this.setup = new Setup()).init(cx);
    // The palette's mod.open: an overlay with no variant; the active space's settings (or its setup).
    if (props()?.overlay && !props()?.variant) return (this.setup = new Setup()).init(cx);
    if (["attach", "add"].includes(props()?.variant)) return (this.setup = new AttachDialog()).init(cx);
    if (props()?.variant === "card") return (this.cardMenu = props().keys);
    if (props()?.variant === "task-menu") return (this.taskMenu = true);
    if (props()?.variant === "agents") return (this.agentMenu = props().task, this.agentMenuTitle = props().title);
    // Carry over card positions, view and sessions saved while this mod was called notion-board.
    for (const key of [POS_KEY, SESSIONS_KEY, GRID_FROZEN_KEY, VIEW_KEY]) {
      const old = key.replace("project-board.", "notion-board.");
      if (shared(key) == null && shared(old) != null) setShared(key, shared(old));
    }
    this.tasks = [];
    this.links = [];
    this.error = null;
    this.drag = null; // { key, x, y, dx, dy, group: { key: offset from the dragged card } }, board units
    this.selected = new Set();
    this.marquee = null; // { x0, y0, x1, y1, add }, screen px within the board
    this.focus = cx.focus_handle(); // for Delete on the selection
    this.side = null; // { key, state }: the task open in the side panel
    this.sideScroll = ScrollHandle.new();
    // Kept through the view being rebuilt (navigating back to the board), in memory until the app quits.
    const kept = (globalThis.projectBoardKept ??= { spaces: {}, heights: {}, cached: new Set(), checks: {} });
    this.heights = kept.heights; // measured, in board units
    this.view = { x: 0, y: 0, z: 1 }; // the space's own, once it's known (showSpace)
    this.widths = kept.widths ??= {}; // notes' measured widths, board units
    this.tool = null; // "text": the next press on the board writes a note there
    this.editing = null; // { key, state }: the note being written
    this.cached = kept.cached;
    this.checks = kept.checks;
    if (checking()) {
      // Exercise cards, arrows and curves under `herdr-app check`.
      this.tasks = [
        { id: "a", key: "OI-1", title: "Blocker", icon: { emoji: "🔨" }, status: { name: "Coding", stage: "progress" }, people: [{ id: "u", name: "Matthew" }], blockedBy: [], url: "" },
        { id: "b", key: "OI-2", title: "Blocked", icon: null, status: null, people: [], blockedBy: ["a"], url: "" },
      ];
      this.links = [{ pair: "OI-1|OI-2", at: Date.now() }];
      this.hovered = "OI-1";
      for (const p of Object.values(providers)) p.check?.();
      checkPanel();
      checkDraft();
      checkBranch();
      this.provider = providers.notion;
      const ok = (c) => ({ __typename: "CheckRun", status: "COMPLETED", conclusion: c });
      if (prChecks([ok("SUCCESS"), ok("FAILURE")]) !== "failed" || prChecks([ok("SUCCESS"), { __typename: "CheckRun", status: "IN_PROGRESS" }]) !== "pending" || prChecks([ok("SUCCESS"), ok("SKIPPED")]) !== "passed" || prChecks([]) !== null) throw new Error("prChecks is wrong");
      const s1 = snap([{ x: 287, y: 5, w: 260, h: 100 }], [{ x: 0, y: 0, w: 260, h: 100 }], 8);
      const s2 = snap([{ x: 4, y: 500, w: 260, h: 100 }], [{ x: 0, y: 0, w: 260, h: 100 }], 8);
      if (s1.x !== -7 || s1.y !== -5 || s2.x !== 0 || s2.y !== 0) throw new Error("snap is wrong");
      const wall = [{ x: 200, y: -100, w: 100, h: 300 }];
      const around = route({ x: -100, y: 20, w: 100, h: 60 }, { x: 500, y: 20, w: 100, h: 60 }, wall);
      if (!around || !clear(around, wall, 15)) throw new Error("route crosses a card");
      if (mix("#ff0000", "#000000", 0.25) !== "#400000" || mix("nope", "#123456", 0.5) !== "#123456") throw new Error("mix is wrong");
      this.placeNewCards();
      const [a, b] = this.tasks.map((t) => posOf(this.space)[t.key]);
      if (!a || !b || (Math.abs(a.x - b.x) < CARD_W && Math.abs(a.y - b.y) < NEW_CARD_H)) throw new Error("new cards overlap");
      const sp = this.spawnPoint();
      if (Math.hypot(a.x + CARD_W / 2 - sp.x, a.y + NEW_CARD_H / 2 - sp.y) > CARD_W + NEW_CARD_H) throw new Error("new cards aren't near the spawn point");
      return;
    }
    // Notes' font: installed once into the user's fonts, where Herdr finds it.
    exec("sh", ["-c", 'test -f "$2" || cp "$1" "$2"', "_", `${appHome()}/mods/project-board/fonts/PatrickHand-Regular.ttf`, `${home()}/Library/Fonts/PatrickHand-Regular.ttf`]).catch(() => null);
    // The last board loaded for this space, so it's there at once while the refresh runs.
    const space = spaces().find((s) => s.active);
    this.showSpace(space?.id);
    if (kept.spaces[space?.id]) Object.assign(this, { space: space.id, spaceName: space.name, ...kept.spaces[space.id] });
    this.load(cx);
    this.readLinks(cx);
    cx.timer.every(60_000, (cx) => this.load(cx));
    // The board shows the shown space's project: it's the board's own space whenever the board is on screen.
    // ...and reloads when a setup dialog saves.
    cx.timer.every(1_000, (cx) => (spaces().find((s) => s.active)?.id !== this.space || shared(REV_KEY) !== this.rev) && this.load(cx));
    cx.timer.every(5_000, (cx) => this.readLinks(cx));
    cx.timer.every(1_000, (cx) => this.watchRequests(cx));
    cx.timer.every(10_000, (cx) => this.rememberSessions(cx));
    this.loadChecks(cx);
    cx.timer.every(30_000, (cx) => this.loadChecks(cx));
  }
  // The space's own view (pan, zoom).
  showSpace(id) {
    this.view = shared(`${VIEW_KEY}.${id}`) ?? { x: 0, y: 0, z: 1 };
  }


  load(cx) {
    // A Notion request can hang with no timeout (fetch has none here), which would block every later load;
    // one older than 90s is given up on and replaced.
    if (this.loading && Date.now() - this.loading < 90_000) return;
    const started = (this.loading = Date.now());
    this.rev = shared(REV_KEY);
    cx.notify();
    const space = spaces().find((s) => s.active);
    if (space?.id !== this.space) {
      Object.assign(this, { space: space?.id, spaceName: space?.name, tasks: [], error: null, provider: null, unconfigured: false, selected: new Set(), ...globalThis.projectBoardKept.spaces[space?.id] });
      this.showSpace(space?.id);
    }
    cx.spawn(async (cx) => {
      try {
        const { all } = await readConfig();
        if (shared(POS_KEY) != null && Object.keys(all)[0]) {
          adoptShared(Object.keys(all)[0]);
          if (space?.id === this.space) this.showSpace(this.space);
        }
        const config = all[space?.id];
        const provider = config ? providers[config.provider] : null;
        // Set before loading, so a failed load shows its error rather than the setup call.
        if (space?.id === this.space) Object.assign(this, { unconfigured: !config, provider });
        if (config && !provider) throw new Error(`no provider called "${config.provider}" (have: ${Object.keys(providers).join(", ")})`);
        const tasks = provider ? await provider.load({ config, onBoard: new Set(Object.keys(posOf(space?.id))), added: shared(ADDED_KEY)?.[space?.id] ?? [] }) : [];
        if (space?.id !== this.space || this.loading !== started) return; // switched space, or given up on
        // Tasks that left the query (status or assignee changed) lose their spot, so if they come back they appear at
        // the spawn point rather than where they used to sit. Only catches leaves seen while the app runs: one that
        // left while it was closed keeps its old spot (persist each space's last keys if that matters).
        const now = new Set(tasks.map((t) => t.key));
        const gone = this.tasks.map((t) => t.key).filter((k) => !now.has(k));
        if (gone.length) {
          const pos = { ...posOf(this.space) };
          for (const k of gone) delete pos[k];
          setPos(this.space, pos);
        }
        this.tasks = tasks;
        this.pruneRemoved();
        this.error = null;
        this.freezeOldGrid();
        this.tasks.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]);
        this.placeNewCards();
        globalThis.projectBoardKept.spaces[space?.id] = { tasks: this.tasks, provider, unconfigured: !config };
        cx.notify();
        for (const task of this.tasks) {
          if (task.icon?.svg) await this.cache(task.icon.svg, iconFile(task.icon.svg));
          for (const u of task.people) if (u.avatar) await this.cache(u.avatar, `avatars/${u.id}${u.avatar.match(/\.\w+$/)?.[0] ?? ""}`);
        }
      } catch (e) {
        if (space?.id === this.space) this.error = String(e.message ?? e);
      } finally {
        if (this.loading === started) this.loading = false;
        cx.notify();
      }
    });
  }

  // Downloads once into the mod's cache; `cachedPath` stays null until the file exists (or the download failed).
  async cache(url, name) {
    if (this.cached.has(name)) return;
    const r = await exec("sh", ["-c", 'test -s "$1" || curl -sfL --create-dirs -o "$1" "$2"', "_", `${appHome()}/${CACHE}/${name}`, url]).catch(() => null);
    if (r?.code === 0) this.cached.add(name);
  }

  cachedPath(name) {
    return this.cached.has(name) ? `${CACHE}/${name}` : null;
  }

  height(key) {
    return this.heights[key] ?? CARD_H;
  }

  // Remembers each task's last agent, so its card keeps a dashed ring once the agent's tab has closed (archiving
  // closes it). A chat's record holds its session (shepherdr-chat's record of the chat its host terminal runs), which
  // the ring resumes; a terminal agent's has none (no session is recorded), so its ring starts a new agent. Kept even
  // once the session can't be resumed (its worktree removed on archive, say): resumeSession then starts a new agent.
  rememberSessions(cx) {
    cx.spawn(async () => {
      const labels = Object.fromEntries(terminals().map((term) => [term.address, term.labels ?? {}]));
      const saved = { ...(shared(SESSIONS_KEY) ?? {}) };
      let changed = false;
      const exists = async (flag, path) => (await exec("test", [flag, path]).catch(() => null))?.code === 0;
      for (const [key, list] of Object.entries(this.agentsByTask())) {
        for (const a of list) {
          if (a.stub) continue;
          const chat = labels[a.address]?.["herdr-chat.chat"];
          if (!chat) {
            if (!saved[key]) { saved[key] = { tab: a.tab_name }; changed = true; } // a chat's record (resumable) wins
            continue;
          }
          if (saved[key]?.chat === chat) continue;
          const entry = JSON.parse((await readTextFile(`${appHome()}/data/herdr-chat/chats/${chat}.json`).catch(() => null)) || "{}");
          if (!entry.sessionFile || !(await exists("-f", entry.sessionFile))) continue; // still starting, or nothing sent yet: try again next time
          saved[key] = { chat, sessionFile: entry.sessionFile, provider: entry.provider || "claude", cwd: entry.cwd, tab: a.tab_name };
          changed = true;
        }
      }
      if (changed) setShared(SESSIONS_KEY, saved);
    });
  }

  // Open PRs' checks (changes requested counting as failed, until checks run on a later commit), by the task ID in each PR's title or branch, worst first: failed, pending, passed; else merged (one of the last 50 merged PRs).
  loadChecks(cx) {
    cx.spawn(async (cx) => {
      // The repo: where the task chats work, else any pane's folder, else the space's (often home, not a repo).
      const dirs = [
        ...Object.values(shared(SESSIONS_KEY) ?? {}).map((rec) => rec.cwd),
        ...panes().map((p) => p.cwd),
        spaces().find((s) => s.active)?.folder,
      ];
      let r = null;
      let repo = null;
      for (const cwd of new Set(dirs.filter(Boolean))) {
        repo = cwd;
        r = await exec("gh", ["pr", "list", "--state", "open", "--limit", "100", "--json", "title,headRefName,statusCheckRollup,reviewDecision,headRefOid,reviews,mergeable"], { cwd }).catch(() => null);
        if (r?.code === 0) break;
      }
      if (r?.code !== 0) return; // no gh, no repo, offline: keep the last known checks
      const rank = { failed: 3, pending: 2, passed: 1 };
      const checks = {};
      // Recently merged PRs, under any open one (a task can have both: an open PR beats a merged one).
      const merged = await exec("gh", ["pr", "list", "--state", "merged", "--limit", "50", "--json", "title,headRefName"], { cwd: repo }).catch(() => null);
      for (const pr of merged?.code === 0 ? JSON.parse(merged.stdout) : []) {
        const m = TASK_ID.exec(pr.headRefName) ?? TASK_ID.exec(pr.title);
        if (m) checks[m[1].toUpperCase()] ??= "merged";
      }
      for (const pr of JSON.parse(r.stdout)) {
        const m = TASK_ID.exec(pr.headRefName) ?? TASK_ID.exec(pr.title);
        // Conflicts always need action; changes requested by anyone (reviewDecision leaves out reviewers who aren't
        // required, like CodeRabbit, so each reviewer's latest verdict too) does unless checks are running on a commit
        // pushed after the last changes-requested review (answered). By commit, not time: a bot can submit its review
        // of the old commit after the new one is pushed. A copy of agents-sidebar-agents' pr-checks.js prState.
        const ci = prChecks(pr.statusCheckRollup ?? []);
        const last = {};
        for (const v of pr.reviews ?? []) if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(v.state)) last[v.author?.login] = v.state;
        const requested = pr.reviewDecision === "CHANGES_REQUESTED" || Object.values(last).includes("CHANGES_REQUESTED");
        const answered = ci === "pending" && (pr.reviews ?? []).filter((v) => v.state === "CHANGES_REQUESTED")
          .every((v) => v.commit?.oid && v.commit.oid !== pr.headRefOid);
        const state = pr.mergeable === "CONFLICTING" || (requested && !answered) ? "failed" : ci;
        if (!m || !state) continue;
        const key = m[1].toUpperCase();
        if ((rank[state] ?? 0) > (rank[checks[key]] ?? 0)) checks[key] = state; // merged ranks 0: any open state wins
      }
      if (JSON.stringify(checks) === JSON.stringify(this.checks)) return;
      this.checks = globalThis.projectBoardKept.checks = checks;
      cx.notify();
    });
  }

  // A new chat tab on the task's last session, as Herdr's reopen-tab does.
  resumeSession(task, cx) {
    const rec = shared(SESSIONS_KEY)?.[task.key];
    if (!rec) return;
    if (!rec.sessionFile) return this.startAgent(task); // a terminal agent's: nothing to resume
    cx.spawn(async () => {
      // A live chat already on this session (matched by its id: the file moves with a chat's worktree): back to it,
      // not a second chat that can't take it over.
      const id = rec.sessionFile.split("/").pop();
      for (const term of terminals()) {
        const chat = term.state === "live" && term.labels?.["herdr-chat.chat"];
        if (!chat) continue;
        const entry = JSON.parse((await readTextFile(`${appHome()}/data/herdr-chat/chats/${chat}.json`).catch(() => null)) || "{}");
        if (entry.sessionFile?.split("/").pop() === id) return run("agent.focus", { terminal: term.address });
      }
      const ok = (await exec("test", ["-f", rec.sessionFile]).catch(() => null))?.code === 0
        && (!rec.cwd || (await exec("test", ["-d", rec.cwd]).catch(() => null))?.code === 0);
      if (ok) return this.openSession(task, rec);
      this.startAgent(task); // its session or folder is gone: a new agent, whose session replaces the record
    });
  }

  openSession(task, rec) {
    const space = spaces().find((s) => s.active);
    run("tab.new", {
      name: rec.tab || task.key,
      space: space?.id,
      mod: "shepherdr-chat",
      props: { chat: `c-${Math.random().toString(16).slice(2, 10)}`, provider: rec.provider, ...(rec.cwd ? { cwd: rec.cwd } : {}), session: rec.sessionFile },
    });
  }

  readLinks(cx) {
    cx.spawn(async (cx) => {
      const r = await exec("tail", ["-n", "500", LINK_LOG]).catch(() => null);
      const latest = {};
      for (const line of (r?.stdout ?? "").split("\n")) {
        try {
          const { ts, from, to } = JSON.parse(line);
          const pair = [from.toUpperCase(), to.toUpperCase()].sort().join("|");
          latest[pair] = Math.max(latest[pair] ?? 0, ts * 1000);
        } catch {}
      }
      const now = Date.now();
      const links = Object.entries(latest)
        .filter(([, at]) => now - at < LINK_TTL_MS)
        .map(([pair, at]) => ({ pair, at }));
      if (JSON.stringify(links) !== JSON.stringify(this.links)) {
        this.links = links;
        cx.notify();
      }
    });
  }

  // The provider's tasks and this space's draft cards (draft.js).
  cards() {
    return [...this.tasks, ...draftTasks(this.space)];
  }

  positions() {
    const saved = posOf(this.space);
    const pos = {};
    this.cards().forEach((t, i) => {
      pos[t.key] = saved[t.key] ?? { x: 40 + (i % 4) * (CARD_W + 50), y: 40 + Math.floor(i / 4) * (CARD_H + 70) };
    });
    for (const [k, n] of Object.entries(this.notes())) pos[k] = { x: n.x, y: n.y };
    if (this.drag) {
      pos[this.drag.key] = { x: this.drag.x, y: this.drag.y };
      for (const [k, off] of Object.entries(this.drag.group)) pos[k] = { x: this.drag.x + off.x, y: this.drag.y + off.y };
    }
    return pos;
  }

  // This space's notes.
  notes() {
    return Object.fromEntries(Object.entries(shared(NOTES_KEY) ?? {}).filter(([, n]) => n.space === this.space));
  }

  width(key) {
    return isNote(key) ? this.widths[key] ?? (this.notes()[key]?.sticky ? STICKY_W : NOTE_W) : CARD_W;
  }

  // A new note at a board point, being written; it goes again if left empty. `sticky`: a yellow sticky note.
  addNote(x, y, cx, sticky) {
    const key = `note-${Date.now().toString(36)}`;
    setShared(NOTES_KEY, { ...(shared(NOTES_KEY) ?? {}), [key]: { space: this.space, x: Math.round(x), y: Math.round(y), text: "", ...(sticky ? { sticky: true } : {}) } });
    this.editNote(key, cx);
  }

  // Writes the note in place; saved when it loses focus (a click elsewhere, or Escape).
  editNote(key, cx) {
    if (this.editing) this.editing.state.blur();
    const state = TextareaState.new({ value: this.notes()[key]?.text ?? "" });
    state.set_auto_grow(1, 30);
    state.on("blur", (_e, cx) => {
      if (this.editing?.state !== state) return;
      this.editing = null;
      const text = state.value();
      Promise.resolve().then(() => state.release());
      const all = { ...(shared(NOTES_KEY) ?? {}) };
      if (all[key]) {
        if (text.trim()) all[key] = { ...all[key], text };
        else delete all[key];
        setShared(NOTES_KEY, all);
      }
      cx.notify();
    });
    this.editing = { key, state };
    this.selected = new Set();
    // Once the textarea has rendered.
    cx.timer.after(0, () => this.editing?.state === state && state.focus());
    cx.notify();
  }

  // Once: cards never dragged sat in a grid by the provider's order; save that so they don't move.
  freezeOldGrid() {
    if (shared(`${GRID_FROZEN_KEY}.${this.space}`)) return;
    setPos(this.space, this.positions());
    setShared(`${GRID_FROZEN_KEY}.${this.space}`, true);
  }

  // Where new cards go: the spawn marker's spot, dragged around the board; by default near the top left.
  spawnPoint() {
    return shared(SPAWN_KEY)?.[this.space] ?? { x: 40 + CARD_W / 2, y: 40 + NEW_CARD_H / 2 };
  }

  // The board rectangles of a space's cards and notes, and its spawn marker: what a new card mustn't overlap.
  rectsOf(space) {
    const saved = posOf(space);
    const tasks = space === this.space ? this.cards() : [...(globalThis.projectBoardKept.spaces[space]?.tasks ?? []), ...draftTasks(space)];
    const rects = tasks.filter((t) => saved[t.key]).map((t) => ({ ...saved[t.key], w: CARD_W, h: this.heights[t.key] ?? NEW_CARD_H }));
    for (const [k, n] of Object.entries(shared(NOTES_KEY) ?? {})) if (n.space === space) rects.push({ x: n.x, y: n.y, w: this.width(k), h: this.height(k) });
    const s = shared(SPAWN_KEY)?.[space] ?? this.spawnPoint();
    rects.push({ x: s.x - SPAWN_R, y: s.y - SPAWN_R, w: 2 * SPAWN_R, h: 2 * SPAWN_R });
    return rects;
  }

  // The top left of the free w x h spot nearest `center` (board units) that overlaps none of `rects`.
  freeSpot(rects, center, w, h) {
    const hits = (x, y) => rects.some((r) => x < r.x + r.w + GAP && r.x < x + w + GAP && y < r.y + r.h + GAP && r.y < y + h + GAP);
    const [x0, y0] = [center.x - w / 2, center.y - h / 2];
    // Nowhere free near it: under everything.
    const [dx, dy] = spawnOffsets().find(([dx, dy]) => !hits(x0 + dx, y0 + dy)) ?? [0, Math.max(...rects.map((r) => r.y + r.h)) + GAP - y0];
    return { x: Math.round(x0 + dx), y: Math.round(y0 + dy) };
  }

  // Cards without a position go, highest ranked first, in the free spot nearest the spawn point that overlaps no
  // card, note or the marker itself (so they ring it rather than cover it).
  placeNewCards() {
    const saved = { ...posOf(this.space) };
    const fresh = this.tasks.filter((t) => !saved[t.key]);
    if (!fresh.length) return;
    const rects = this.rectsOf(this.space);
    for (const task of fresh) {
      saved[task.key] = this.freeSpot(rects, this.spawnPoint(), CARD_W, NEW_CARD_H);
      rects.push({ ...saved[task.key], w: CARD_W, h: NEW_CARD_H });
    }
    setPos(this.space, saved);
  }

  // board.sh's requests, from agents: each taken by renaming it (so a second board view leaves it), done, and
  // answered in <id>.result.
  watchRequests(cx) {
    if (this.requesting) return;
    this.requesting = true;
    cx.spawn(async (cx) => {
      let ids = [];
      try {
        const r = await exec("sh", ["-c", 'cd "$1" 2>/dev/null || exit 0; for f in *.go; do [ -f "$f" ] && mv "$f" "${f%.go}.taken" 2>/dev/null && echo "${f%.go}"; done', "_", REQUESTS()]).catch(() => null);
        ids = (r?.stdout ?? "").split("\n").filter(Boolean);
        for (const id of ids) {
          const file = `${REQUESTS()}/${id}`;
          let out;
          try {
            out = await this.request(JSON.parse(await readTextFile(`${file}.taken`)));
          } catch (e) {
            out = `Error: ${e?.message ?? e}`;
          }
          await exec("sh", ["-c", 'printf "%s\\n" "$1" > "$2.result"; rm -f "$2.taken"', "_", out, file]);
        }
      } finally {
        this.requesting = false;
        // Only when something came in: a re-render every second costs a frame, a hitch while the side panel scrolls.
        if (ids.length) cx.notify();
      }
    });
  }

  // One request: { cmd: draft | add | sticky | text, a, b, near, terminal }. Answers with what it did.
  async request({ cmd, a, b, near, terminal }) {
    // The agent's space (its pane's, a drafting host's draft's, else the one shown), if it has a board; else the
    // only space that has one.
    const host = terminals().find((x) => x.address === terminal);
    const draft = host?.labels?.["project-board.draft"];
    const tab = panes().find((p) => p.terminal === terminal)?.tab;
    const own = agents().find((x) => x.address === terminal)?.space ?? shared(DRAFTS)?.[draft]?.space
      ?? spaces().find((s) => s.tabs.some((tb) => tb.id === tab))?.id ?? spaces().find((s) => s.active)?.id;
    const boards = Object.keys((await readConfig()).all);
    const space = boards.includes(own) ? own : boards.length === 1 ? boards[0] : null;
    if (!space) throw new Error("This agent's space has no project board (set one up from the Board tab)");
    const pos = { ...posOf(space) };
    const nearKey = near && (TASK_ID.test(near) && !isNote(near) && !isDraft(near) ? near.toUpperCase() : near);
    const at = nearKey && (pos[nearKey] ?? shared(NOTES_KEY)?.[nearKey]);
    if (nearKey && !at) throw new Error(`${near} isn't on the board`);
    const center = at ? { x: at.x + this.width(nearKey) / 2, y: at.y + this.height(nearKey) / 2 } : shared(SPAWN_KEY)?.[space] ?? this.spawnPoint();
    const [w, h] = cmd === "sticky" ? [STICKY_W, STICKY_W] : cmd === "text" ? [NOTE_W, 60] : [CARD_W, NEW_CARD_H];
    const spot = this.freeSpot(this.rectsOf(space), center, w, h);
    if (cmd === "sticky" || cmd === "text") {
      const key = `note-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      setShared(NOTES_KEY, { ...(shared(NOTES_KEY) ?? {}), [key]: { space, ...spot, text: a, ...(cmd === "sticky" ? { sticky: true } : {}) } });
      return `Added ${cmd === "sticky" ? "a sticky note" : "text"} (${key}).`;
    }
    if (cmd === "draft") {
      const key = addDraft(space);
      setShared(DRAFTS, { ...shared(DRAFTS), [key]: { ...shared(DRAFTS)[key], title: a, body: b ?? "" } });
      setPos(space, { ...pos, [key]: spot });
      return `Added draft card ${key}. The person makes it a Notion task from the board.`;
    }
    if (cmd !== "add") throw new Error(`Unknown command ${cmd}`);
    const key = a.toUpperCase();
    if (!TASK_ID.test(key)) throw new Error(`${a} isn't a task ID (like OI-42)`);
    const onBoard = (space === this.space ? this.cards() : globalThis.projectBoardKept.spaces[space]?.tasks ?? []).some((t) => t.key === key);
    if (onBoard && pos[key]) return `${key} is already on the board.`;
    let found = null;
    for (const config of await configsFor(space)) if ((found = await notion.find(config, key))) break;
    if (!found) throw new Error(`No task ${key} in the board's databases`);
    // A spot it already has on this board stays.
    if (!posOf(space)?.[key]) setPos(space, { ...posOf(space), [key]: spot });
    addToBoard(space, key);
    return `Added ${key} to the board.`;
  }

  // The spawn marker: drag it to where new cards should appear.
  spawnMarker(t, ox, oy, z) {
    const s = this.spawnDrag ?? this.spawnPoint();
    const r = Math.max(14, SPAWN_R * z); // screen px: still easy to spot and grab when zoomed out
    return div().id("spawn").absolute().left(s.x * z + ox - r).top(s.y * z + oy - r).size(2 * r)
      .flex().items_center().justify_center().rounded_full().bg(t.solid).shadow_md()
      .hover((st) => st.opacity(0.9))
      .map((el) => (this.spawnDrag ? el.cursor_grabbing() : el.cursor_grab()))
      .tooltip("New cards appear here")
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.focus.focus();
        this.spawnDrag = { x: s.x, y: s.y, dx: (e.local_position.x - r) / z, dy: (e.local_position.y - r) / z };
        cx.notify();
      })
      .child(svg("mods/project-board/icons/plus.svg").size(r).text_color(t.solid_foreground));
  }

  dropSpawn() {
    if (!this.spawnDrag) return;
    const { x, y } = this.spawnDrag;
    this.spawnDrag = null;
    setShared(SPAWN_KEY, { ...(shared(SPAWN_KEY) ?? {}), [this.space]: { x: Math.round(x), y: Math.round(y) } });
  }

  agentsByTask() {
    const branch = Object.fromEntries(spaces().map((s) => [s.id, s.branch ?? ""]));
    const out = {};
    const attached = shared(ATTACHED) ?? {};
    const here = spaces().find((s) => s.active)?.id; // the board shows the active space's project
    const allPanes = panes(); // once: render runs every pan/zoom frame
    const terminalOf = Object.fromEntries(allPanes.map((p) => [p.pane, p.terminal]));
    // Archived (as the agents list does it): the agent's tab is settled.
    const settled = new Set(spaces().flatMap((sp) => sp.tabs).filter((tab) => tab.settled).map((tab) => tab.id));
    // A new chat with nothing sent yet (shared "chat.unsent") counts as no agent, though its host may be up already.
    const unsentPanes = shared("chat.unsent") ?? {};
    const unsent = new Set(allPanes.filter((p) => unsentPanes[p.pane]).map((p) => p.tab));
    const live = agents().filter((a) => !unsent.has(a.tab));
    const place = (a) => {
      // Attached in the Task tab ("" detached) wins over an ID in its names.
      const key = attached[terminalOf[a.pane]];
      if (key != null) { if (key) (out[key] ??= []).push(a); return; }
      // By ID only within the board's space: a ticket mentioned in another space's tab isn't its agent.
      if (a.space !== here) return;
      const m = [a.pane_name, a.tab_name, a.title, branch[a.space], a.space_name].map((s) => TASK_ID.exec(s ?? "")).find(Boolean);
      if (m) (out[m[1].toUpperCase()] ??= []).push(a);
    };
    // A chat whose first message hasn't reached its agent yet (shared "chat.launching"): starting, though its host
    // may already report idle.
    const launchingPanes = shared("chat.launching") ?? {};
    const launching = new Set(allPanes.filter((p) => launchingPanes[p.pane]).map((p) => p.tab));
    for (const raw of live) {
      place(settled.has(raw.tab) ? { ...raw, archived: true }
        : launching.has(raw.tab) && ["idle", "done"].includes(raw.status) ? { ...raw, status: "starting" } : raw);
    }
    // An agent program (Claude Code, say) just started in a terminal hasn't reported a status yet, so it isn't in
    // agents(): a "starting" stand-in for it.
    // A chat's tab (its host terminal included) has its own stand-in below.
    const tabsById = Object.fromEntries(spaces().flatMap((sp) => sp.tabs.map((tab) => [tab.id, { tab, sp }])));
    const chatTabs = new Set(allPanes.filter((p) => p.mod === "shepherdr-chat").map((p) => p.tab));
    for (const p of allPanes) {
      const at = tabsById[p.tab];
      if (!p.terminal || p.status || !p.program?.agent || !at || settled.has(p.tab) || chatTabs.has(p.tab)) continue;
      place({ address: `starting-${p.pane}`, pane: p.pane, space: at.sp.id, space_name: at.sp.name, tab: p.tab, tab_name: at.tab.name,
        title: p.title, pane_name: p.name, status: "starting", stub: true, program: p.program });
    }
    // A chat still starting hasn't reported a status, so it isn't an agent yet: a task-named tab with a chat pane
    // and no agent stands in for it, "starting" once its first message is sent (shared "chat.started"), else idle.
    const agentTabs = new Set(live.map((a) => a.tab));
    this.unsentChats = {};
    const chatPanes = allPanes.filter((p) => p.mod === "shepherdr-chat");
    const started = shared("chat.started") ?? {};
    for (const tab of spaces().find((sp) => sp.id === here)?.tabs ?? []) {
      const m = TASK_ID.exec(tab.name);
      const pane = chatPanes.find((p) => p.tab === tab.id);
      if (!m || !pane || agentTabs.has(tab.id) || settled.has(tab.id)) continue;
      // Nothing sent yet: no agent on the card, but its start button goes back to this chat (startAgent).
      if (unsent.has(tab.id)) { this.unsentChats[m[1].toUpperCase()] = pane.pane; continue; }
      (out[m[1].toUpperCase()] ??= []).push({ address: `starting-${tab.id}`, pane: pane.pane, tab_name: tab.name, status: started[pane.pane] ? "starting" : "idle", stub: true, program: { icon: "icons/claude.svg", tint: false, name: "Claude" } });
    }
    // Most pressing first (Herdr's own order for a tab: blocked > done > working > idle), archived last.
    for (const list of Object.values(out)) list.sort((a, b) => agentRank(a) - agentRank(b));
    return out;
  }

  // Drops tasks removed from the board (here or from a card's menu, another copy) since they loaded.
  pruneRemoved() {
    const removed = shared(`${REMOVED_KEY}.${this.space}`) ?? {};
    if (this.tasks.some((t) => removed[t.key])) this.tasks = this.tasks.filter((t) => !removed[t.key]);
    for (const k of this.selected) if (removed[k]) this.selected.delete(k);
  }

  // A card's right-click menu.
  renderCardMenu() {
    const t = theme();
    const n = this.cardMenu.length;
    return v_flex().size_full().p(4).text_size(13).bg(t.popover)
      .child(h_flex().id("menu-remove").h(30).px(10).rounded(6).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => { closeOverlay(props().overlay); removeFromBoard(this.space, this.cardMenu); })
        .child(div().flex_1().min_w(0).truncate().child(n > 1 ? `Remove ${n} from board` : "Remove from board")));
  }

  // The right-click list of a card's agents: each with a status dot; clicking one opens it. Last, "New agent".
  renderAgentMenu() {
    const t = theme();
    const checks = globalThis.projectBoardKept?.checks?.[this.agentMenu];
    const list = this.agentsByTask()[this.agentMenu] ?? [];
    const task = { key: this.agentMenu, title: this.agentMenuTitle ?? "" };
    const session = shared(SESSIONS_KEY)?.[task.key];
    return v_flex().size_full().p(4).gap(2).text_size(13).bg(t.popover)
      .children(list.map((a) => {
        const [color] = statusLook(t, a, checks);
        return h_flex().id(`menu-${a.address}`).h(30).px(10).gap(8).rounded(6).items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click(() => { closeOverlay(props().overlay); run("pane.focus", { pane: a.pane }); })
          .child(a.archived
            ? div().size(8).flex_none().rounded_full().border(1).border_color(color)
            : div().size(8).flex_none().rounded_full().bg(color))
          .child(div().flex_1().min_w(0).truncate().child(a.tab_name || a.title || a.program?.name || "Agent"));
      }))
      // No agents left (archived, its tab closed): its last session, resumed on click as the dashed avatar does.
      .when(!list.length && Boolean(session), (el) => el.child(
        h_flex().id("menu-resume").h(30).px(10).gap(8).rounded(6).items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { closeOverlay(props().overlay); this.resumeSession(task, cx); })
          .child(div().size(8).flex_none().rounded_full().border(1).border_color(statusLook(t, { status: "idle" }, checks)[0]))
          .child(div().flex_1().min_w(0).truncate().child(session?.tab || task.key))))
      .child(h_flex().id("menu-new-agent").h(30).px(10).gap(8).rounded(6).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => { closeOverlay(props().overlay); this.startAgent(task); })
        .child(svg("mods/project-board/icons/plus.svg").size(10).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child("New agent")));
  }

  render(cx) {
    if (this.loader) return div();
    if (this.taskMenu) return taskMenu(theme());
    if (this.agentMenu) return this.renderAgentMenu();
    if (this.cardMenu) return this.renderCardMenu();
    if (this.setup) return this.setup.render(cx);
    const t = theme();
    // Before any tasks have loaded an error is all there is to show; after, a failed refresh keeps the last cards.
    if (this.unconfigured) return this.blankSlate(t);
    if (this.error && !this.tasks.length)
      return this.message(t, `${this.provider?.name ?? "Project board"}: ${this.error}`, this.provider?.setupHint ?? `Check ~/.config/herdr-app/${CONFIG}`)
        .child(this.setupButton(t, "Set up again"));
    this.pruneRemoved();
    const cards = this.cards();
    if (!cards.length) return this.message(t, "No tasks yet", this.loading ? "Loading tasks…" : "None of your tasks are Queued or In progress");

    const { x: ox, y: oy, z } = this.view;
    const world = this.positions();
    const pos = Object.fromEntries(Object.entries(world).map(([k, p]) => [k, { x: p.x * z + ox, y: p.y * z + oy }]));
    const h = (k) => this.height(k) * z;
    const byPage = Object.fromEntries(this.tasks.map((x) => [x.id, x]));
    const byAgent = this.agentsByTask();
    const center = (k) => ({ x: pos[k].x + (CARD_W * z) / 2, y: pos[k].y + h(k) / 2 });
    // Only what's on screen (plus a margin for the agent corner) is built: off-screen cards still cost layout.
    const zoom = settings()?.zoom || 1;
    const W = (this.size?.width ?? 1e6) / zoom, H = (this.size?.height ?? 1e6) / zoom, M = 40;
    const onScreen = (x0, y0, x1, y1) => x1 > -M && x0 < W + M && y1 > -M && y0 < H + M;
    const cardOn = (k) => onScreen(pos[k].x, pos[k].y, pos[k].x + CARD_W * z, pos[k].y + h(k));
    const spanOn = (a, b) => onScreen(Math.min(pos[a].x, pos[b].x), Math.min(pos[a].y, pos[b].y),
      Math.max(pos[a].x, pos[b].x) + CARD_W * z, Math.max(pos[a].y + h(a), pos[b].y + h(b)));

    const layers = [];
    for (const task of cards)
      for (const b of task.blockedBy) if (byPage[b] && spanOn(byPage[b].key, task.key)) layers.push(this.arrow(this.arrowPath(world, byPage[b].key, task.key).map((p) => ({ x: p.x * z + ox, y: p.y * z + oy })), t.muted));
    const now = Date.now();
    for (const { pair, at } of this.links) {
      const [a, b] = pair.split("|");
      if (pos[a] && pos[b] && spanOn(a, b)) layers.push(this.curve(center(a), center(b), 1 - (now - at) / LINK_TTL_MS));
    }

    // The side panel is the board's sibling, so its keys and mouse don't reach the board's handlers.
    return div().relative().size_full().child(this.renderBoard(t, cx, { ox, oy, z, pos, h, byAgent, cardOn, layers, cards }))
      .when(Boolean(this.side), (el) => el.child(this.renderSide(t, cx)))
      .when(Boolean(this.sideDrag), (el) => el.cursor_col_resize()
        .on_mouse_move((e, cx) => {
          const W = (this.size?.width ?? 1e4) / (settings()?.zoom || 1);
          if (this.sideDrag === "divider") {
            const w = this.sideShown ?? 1;
            this.splitRight = Math.min(w - 320, Math.max(320, W - e.local_position.x)) / w;
            return cx.notify();
          }
          const w = Math.round(Math.min(W - 120, Math.max(this.sideDrag === "split" ? 640 : 320, W - e.local_position.x)));
          if (this.sideDrag === "split") this.splitW = w; else this.sideW = w;
          this.sideShown = w;
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => {
          if (this.sideDrag === "divider") setShared(SPLIT_RIGHT_KEY, this.splitRight);
          else if (this.sideDrag === "split") setShared(SPLIT_W_KEY, this.splitW);
          else setShared(SIDE_W_KEY, this.sideW);
          this.sideDrag = false;
          cx.notify();
        }));
  }

  // The task open in the side panel: the context panel's Task tab view, over the board's right side. A card with a
  // drafting chat (draft.js) splits it, wider: the chat on the left, the draft's form or its task's page on the right.
  renderSide(t, cx) {
    const { key, state } = this.side;
    const draft = chatDraft(key);
    const W = (this.size?.width ?? 1e4) / (settings()?.zoom || 1);
    const target = Math.min(W - 120, draft ? (this.splitW ??= shared(SPLIT_W_KEY) ?? Math.max(960, Math.round(W * 0.7))) : (this.sideW ??= shared(SIDE_W_KEY) ?? 480));
    // Slides to its width (as the chat starts, say): eased a quarter of the way each frame.
    this.sideShown ??= this.sideW ?? target;
    if (Math.abs(this.sideShown - target) > 1 && !this.sideDrag) {
      this.sideShown += (target - this.sideShown) * 0.25;
      cx.timer.after(16, (cx) => cx.notify());
    } else this.sideShown = target;
    const w = Math.round(this.sideShown);
    const right = draft ? Math.round(Math.min(w - 320, Math.max(320, w * (this.splitRight ??= shared(SPLIT_RIGHT_KEY) ?? 0.45)))) : w;
    // flat: the task page comes as parts (its head, each top-level block, the rest), so the draft chat's comment
    // navigator can reveal a block: part i is the scroll area's child 1 + i, after the key's line.
    const ctx = { t, cx, task: key, space: this.space, state, width: right, split: false, flat: true, show: () => {},
      scrollToEnd: () => this.sideScroll.scroll_to_item(1 + parts.length) }; // the spacer after the page
    const parts = [].concat(isDraft(key) ? draftPage(ctx) : taskPage(ctx));
    const page = v_flex().id("side-body").h_full().pt(12).px(14).overflow_y_scrollbar().track_scroll(this.sideScroll)
      .map((el) => (draft ? el.w(right).flex_none() : el.size_full()))
      // Lined up with the page's text, which is inset 4px; the right side clears the close button.
      .child(div().px(4).pr(36).pb(2).truncate().text_size(15).font_black().text_color(t.dim).child(isDraft(key) ? "Draft" : key))
      .children(parts).child(div().h(8).flex_none());
    return h_flex().id("side").absolute().top(0).right(0).bottom(0).w(w).bg(t.background).border_l(1).border_color(t.border)
      // Its fields and buttons get presses first; the cards and notes under it don't (they'd select, and take the keyboard).
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .when(Boolean(draft), (el) => el.child(div().flex_1().min_w(0).h_full().child(draftChat(t, draft, cx, (top) => this.sideScroll.scroll_to_item(2 + top))))
        // The divider: a 1px line, dragged by a wider strip over it (the move and release are the board's, as the edge's).
        .child(div().relative().w(1).h_full().flex_none().bg(this.sideDrag === "divider" ? t.accent : t.border)
          .child(div().id("side-divider").absolute().top(0).bottom(0).left(-3).w(7).cursor_col_resize()
            .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.sideDrag = "divider"; cx.notify(); }))))
      .child(page)
      // The left edge drags the width (the move and release are the wrapper's, so a fast drag can't outrun it).
      .child(div().id("side-resize").absolute().top(0).bottom(0).left(-3).w(6).cursor_col_resize()
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.sideDrag = draft ? "split" : "side"; cx.notify(); }))
      // Ghost: no fill or border until hovered. Last, so it stays above the scrolling content.
      .child(div().id("side-close").absolute().top(8).right(10).size(26).rounded(6).flex().items_center().justify_center()
        .cursor_pointer().hover((st) => st.bg(t.hover))
        .on_click((_e, cx) => { this.side = null; this.sideShown = null; cx.notify(); })
        .child(svg("mods/workspace-chrome/x.svg").size(14).text_color(t.foreground)));
  }

  // Shows a card in the side panel (from an event handler: a draft's text fields are made here).
  openSide(key, cx) {
    watchDrafts(cx, (draft, task, cx) => this.draftCreated(draft, task, cx));
    if (isDraft(key)) openDraft(key, cx);
    this.side = { key, state: {} };
    cx.notify();
  }

  // The card tool: a draft card where the board was pressed, open in the side panel to write in.
  addDraft(x, y, cx) {
    const key = addDraft(this.space);
    setPos(this.space, { ...posOf(this.space), [key]: { x: Math.round(x), y: Math.round(y) } });
    this.openSide(key, cx);
  }

  // A draft became a Notion task: its card's spot goes to the task (shown once the board reloads), and the side
  // panel shows the task.
  draftCreated(draft, key, cx) {
    const pos = { ...posOf(this.space) };
    if (key && pos[draft]) pos[key] = pos[draft];
    if (key) addToBoard(shared(DRAFTS)?.[draft]?.space ?? this.space, key); // shown even if it doesn't match the board's query (and reloads it)
    delete pos[draft];
    setPos(this.space, pos);
    this.side = key ? { key, state: {} } : null;
    setShared(REV_KEY, Date.now()); // reload now
    cx.notify();
  }

  // Whether a board event's pointer is over the side panel (which sits over the board, so the board sees it too).
  overSide(e) {
    return Boolean(this.side && this.size && (e.local_position?.x ?? 0) > this.size.width / (settings()?.zoom || 1) - (this.sideShown ?? this.sideW));
  }

  renderBoard(t, cx, { ox, oy, z, pos, h, byAgent, cardOn, layers, cards }) {
    return div()
      .id("board")
      .relative()
      .size_full()
      .overflow_hidden()
      .bg(t.canvas)
      .on_size_change((size, cx) => {
        this.size = size;
        cx.notify();
      })
      .when(Boolean(this.drag || this.spawnDrag), (el) => el.cursor_grabbing())
      .when(this.tool === "text", (el) => el.cursor_text())
      .when(this.tool === "sticky" || this.tool === "card", (el) => el.cursor_crosshair())
      .track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (e.keystroke === "escape") {
          if (this.editing) { this.editing.state.blur(); this.focus.focus(); }
          this.tool = null;
          return cx.notify();
        }
        // Tools: T writes text, S or P (post-it) places a sticky note, C a draft card, V is the pointer.
        if (!this.editing && ["t", "s", "p", "c", "v"].includes(e.keystroke)) {
          this.tool = { t: "text", s: "sticky", p: "sticky", c: "card" }[e.keystroke] ?? null;
          return cx.notify();
        }
        if (this.editing || !["backspace", "delete"].includes(e.keystroke) || !this.selected.size) return;
        removeFromBoard(this.space, [...this.selected]);
        cx.notify();
      })
      // A press on the empty board starts a selection box.
      .on_mouse_down("left", (e, cx) => {
        // A press in the side panel reaches the board too: leave it (and its fields' focus) to the panel.
        if (this.overSide(e)) return;
        const at = e.local_position ?? { x: 0, y: 0 };
        // The text or sticky tool: a note where the board was pressed; then back to selecting.
        if (this.tool === "card") {
          this.tool = null;
          return this.addDraft((at.x - ox) / z, (at.y - oy) / z, cx);
        }
        if (this.tool) {
          const sticky = this.tool === "sticky";
          this.tool = null;
          return this.addNote((at.x - ox) / z, (at.y - oy) / z, cx, sticky);
        }
        this.focus.focus();
        this.marquee = { x0: at.x, y0: at.y, x1: at.x, y1: at.y, add: e.modifiers.shift };
        cx.notify();
      })
      .on_mouse_move((e, cx) => {
        if (this.spawnDrag) {
          this.spawnDrag.x = (e.local_position.x - ox) / z - this.spawnDrag.dx;
          this.spawnDrag.y = (e.local_position.y - oy) / z - this.spawnDrag.dy;
          return cx.notify();
        }
        if (this.marquee) {
          this.marquee.x1 = e.local_position.x;
          this.marquee.y1 = e.local_position.y;
          cx.notify();
          return;
        }
        if (!this.drag) return;
        this.drag.moved = true;
        this.drag.x = (e.local_position.x - ox) / z - this.drag.dx;
        this.drag.y = (e.local_position.y - oy) / z - this.drag.dy;
        // Snap to nearby cards; holding Alt drags freely.
        if (!e.modifiers.alt) {
          const at = this.positions(), rect = (k) => ({ ...at[k], w: this.width(k), h: this.height(k) });
          const mine = [this.drag.key, ...Object.keys(this.drag.group)];
          const d = snap(mine.map(rect), Object.keys(at).filter((k) => !mine.includes(k)).map(rect), 8 / z);
          this.drag.x += d.x;
          this.drag.y += d.y;
        }
        cx.notify();
      })
      // Two-finger scroll pans; pinch zooms around the pointer. Not over the side panel: that scroll is the panel's.
      .on_scroll_wheel((e, cx) => {
        if (this.overSide(e)) return;
        this.setView({ ...this.view, x: ox + e.delta.x, y: oy + e.delta.y }, e.touch_phase, cx);
      })
      .on_pinch((e, cx) => {
        if (this.overSide(e)) return;
        const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z * (1 + e.delta)));
        const at = e.local_position ?? { x: 0, y: 0 };
        this.setView({ x: at.x - ((at.x - ox) / z) * nz, y: at.y - ((at.y - oy) / z) * nz, z: nz }, e.touch_phase, cx);
      })
      .on_mouse_up("left", (_e, cx) => {
        this.endMarquee(pos, h);
        this.dropSpawn();
        this.drop(cx);
        cx.notify();
      })
      .on_hover((hovered, cx) => {
        if (hovered) return;
        this.marquee = null;
        this.dropSpawn();
        this.drop(cx);
        cx.notify();
      })
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .absolute()
            .left(12)
            .bottom(12)
            .px(10)
            .py(4)
            .rounded(6)
            .bg(t.raised)
            .text_size(12)
            .text_color(t.muted)
            .child(`Couldn't refresh from ${this.provider?.name} (${this.error}), showing the last tasks`)
        )
      )
      .children(layers)
      .children(
        cards.filter((task) => cardOn(task.key)).flatMap((task) => [
          this.card(t, task, pos[task.key], byAgent[task.key] ?? []),
          ...(task.draft ? [this.draftOutline(t, task, pos[task.key])] : []),
          this.agentCorner(t, task, pos[task.key], byAgent[task.key] ?? []),
          ...(task.draft ? [] : [this.draftCorner(t, task, pos[task.key])].filter(Boolean)),
        ])
      )
      // After the cards, so notes stuck on a card sit over it.
      .children(Object.entries(this.notes()).map(([k, n]) => this.note(t, k, n, pos[k])))
      .child(this.spawnMarker(t, ox, oy, z))
      .when(Boolean(this.marquee), (el) => {
        const m = this.marquee;
        return el.child(
          div()
            .absolute()
            .left(Math.min(m.x0, m.x1))
            .top(Math.min(m.y0, m.y1))
            .w(Math.abs(m.x1 - m.x0))
            .h(Math.abs(m.y1 - m.y0))
            .border(1)
            .border_color(t.accent)
            .bg(t.selected)
        );
      })
      // Last, so cards panned underneath don't cover it.
      .child(
        h_flex()
          .absolute()
          .top(12)
          .right(12)
          .gap(8)
          .child(
            this.cardButton(t, (n) => n * 1.2, "pointer-tool",
              svg("mods/project-board/icons/pointer.svg").size(15).text_color(this.tool ? t.foreground : t.accent),
              (cx) => { this.tool = null; this.focus.focus(); cx.notify(); })
          )
          .child(
            this.cardButton(t, (n) => n * 1.2, "text-tool",
              div().text_size(17).font_family(NOTE_FONT).text_color(this.tool === "text" ? t.accent : t.foreground).child("T"),
              (cx) => { this.tool = "text"; this.focus.focus(); cx.notify(); })
          )
          .child(
            this.cardButton(t, (n) => n * 1.2, "sticky-tool",
              div().size(13).rounded(2).bg(STICKY_BG).border(1).border_color(this.tool === "sticky" ? t.accent : STICKY_BG),
              (cx) => { this.tool = "sticky"; this.focus.focus(); cx.notify(); })
          )
          .child(
            this.cardButton(t, (n) => n * 1.2, "card-tool",
              svg("mods/project-board/icons/plus.svg").size(13).text_color(this.tool === "card" ? t.accent : t.foreground),
              (cx) => { this.tool = "card"; this.focus.focus(); cx.notify(); })
          )
          .child(
            this.cardButton(t, (n) => n * 1.2, "add-task", svg("mods/project-board/icons/search.svg").size(15).text_color(t.foreground), () =>
              openOverlay({ mod: "project-board", kind: "dialog", width: 480, height: 520, props: { variant: "add", space: this.space } }))
          )
          .child(
            this.cardButton(t, (n) => n * 1.2, "settings", svg("mods/workspace-chrome/settings.svg").size(16).text_color(t.foreground), () =>
              openOverlay({ mod: "project-board", kind: "dialog", width: 440, height: 400,
                props: { variant: "settings", space: this.space, spaceName: this.spaceName } }))
          )
          .child(
            this.cardButton(
              t,
              (n) => n * 1.2,
              "refresh",
              this.loading
                ? svg("mods/project-board/refresh.svg").size(16).text_color(t.foreground).spin(900)
                : svg("mods/project-board/refresh.svg").size(16).text_color(t.foreground),
              (cx) => this.load(cx)
            )
          )
      );
  }

  // Kept per copy while moving; saved once it has been still for a moment. setShared re-renders every mod, so not
  // per event (and momentum scrolling keeps going after the gesture's "ended").
  setView(view, _phase, cx) {
    this.view = view;
    const rev = (this.viewRev = (this.viewRev ?? 0) + 1);
    cx.timer.after(300, () => rev === this.viewRev && setShared(`${VIEW_KEY}.${this.space}`, this.view));
    cx.notify();
  }

  // Selects the cards the box touches (adding to the selection with shift); a click without a box clears it.
  endMarquee(pos, h) {
    const m = this.marquee;
    if (!m) return;
    this.marquee = null;
    const [l, r, t, b] = [Math.min(m.x0, m.x1), Math.max(m.x0, m.x1), Math.min(m.y0, m.y1), Math.max(m.y0, m.y1)];
    const hit = [...this.cards().map((task) => task.key), ...Object.keys(this.notes())].filter((k) => {
      const p = pos[k];
      return p && p.x < r && l < p.x + this.width(k) * this.view.z && p.y < b && t < p.y + h(k);
    });
    const tiny = r - l < 4 && b - t < 4;
    this.selected = new Set([...(m.add ? this.selected : []), ...(tiny ? [] : hit)]);
  }

  // A press that never moved is a click: it selects just that card. A drag keeps the selection it carried,
  // but a card that wasn't selected before its drag ends unselected.
  drop(cx) {
    if (!this.drag) return;
    const { key, group, moved: didMove, wasSelected } = this.drag;
    const moved = this.positions(); // before clearing the drag: positions() reads it
    this.drag = null;
    if (!didMove) {
      this.selected = new Set([key]);
      return cx.notify();
    }
    const keys = [key, ...Object.keys(group)];
    if (!wasSelected) this.selected = new Set();
    const saved = { ...posOf(this.space) };
    const notes = { ...(shared(NOTES_KEY) ?? {}) };
    for (const k of keys) {
      const at = { x: Math.round(moved[k].x), y: Math.round(moved[k].y) };
      if (isNote(k)) notes[k] &&= { ...notes[k], ...at };
      else saved[k] = at;
    }
    if (keys.some((k) => !isNote(k))) setPos(this.space, saved);
    if (keys.some(isNote)) setShared(NOTES_KEY, notes);
    cx.notify();
  }

  // No project for this space yet: a call to set one up.
  blankSlate(t) {
    return this.message(t, `Set up a project board for ${this.spaceName ?? "this space"}`,
      "See your tasks as cards, with what blocks them and the agents working on each.")
      .child(this.setupButton(t, "Set up project board"));
  }

  // Opens the setup dialog (setup.js) for this space.
  setupButton(t, label) {
    const open = () => openOverlay({ mod: "project-board", kind: "dialog", width: 440, height: 360,
      props: { variant: "setup", space: this.space, spaceName: this.spaceName } });
    return div().id("setup-board").mt(10).h(32).px(14).flex().items_center().rounded(8).cursor_pointer()
      .bg(t.solid).text_color(t.solid_foreground).text_size(13).hover((s) => s.opacity(0.9))
      .on_click(open).child(label);
  }

  message(t, title, body) {
    return v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .gap(6)
      .bg(t.canvas)
      .child(div().text_color(t.foreground).child(title))
      .child(div().text_size(12).text_color(t.muted).child(body));
  }

  // Laid out like a kanban card: icon + title, ID, assignees; agent avatars hang off the bottom-right corner, its drafting agent's the top-right.
  card(t, task, p, workers) {
    const z = this.view.z;
    const u = (n) => n * z;
    const dragging = Boolean(this.drag && (this.drag.key === task.key || task.key in this.drag.group));
    const selected = this.selected.has(task.key);
    return v_flex()
      .id(`card-${task.key}`)
      .absolute()
      .left(p.x)
      .top(p.y)
      .w(u(CARD_W))
      .p(u(14))
      .gap(u(10))
      .rounded(u(10))
      .bg(t.background)
      .border(1)
      // A draft's outline is draftOutline's dashes, drawn over this border.
      .border_color(task.draft ? t.background : dragging || selected ? t.accent : t.border)
      .when(!dragging && !selected && !task.draft, (el) => el.hover((s) => s.border_color(t.input)))
      .on_hover((hovered, cx) => {
        this.hovered = hovered ? task.key : this.hovered === task.key ? null : this.hovered;
        cx.notify();
      })
      .when(dragging, (el) => el.shadow_lg())
      .map((el) => (dragging ? el.cursor_grabbing() : el.cursor_grab()))
      .on_size_change((size, cx) => {
        if (this.heights[task.key] === size.height / z) return;
        this.heights[task.key] = size.height / z;
        cx.notify();
      })
      // Right-clicking a selected card acts on the whole selection.
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        const keys = this.selected.has(task.key) ? [...this.selected] : [task.key];
        openOverlay({ mod: "project-board", kind: "popup", at: "pointer", width: 200, height: 38, props: { variant: "card", keys } });
      })
      .on_mouse_down("left", (e, cx) => this.press(task.key, e, cx))
      .on_click((e, cx) => e.click_count >= 2 && (task.draft ? this.openSide(task.key, cx) : this.provider?.open(task)))
      .child(
        h_flex()
          .gap(u(8))
          .items_start()
          .child(div().pt(u(2)).flex_none().child(this.pageIcon(t, task.icon, u)))
          .child(div().w(u(CARD_W - 52)).text_size(u(14)).font_medium().text_color(t.foreground).child(task.title))
      )
      .child(
        h_flex()
          .gap(u(8))
          .items_center()
          .child(div().text_size(u(12)).text_color(t.dim).child(task.draft ? "Draft" : task.key))
          .when(Boolean(task.status), (el) => el.child(statusPill(t, u, task.status)))
      )
      .child(
        h_flex()
          .gap(u(8))
          .items_center()
          .children(
            task.people.map((person) => {
              const pic = this.cachedPath(`avatars/${person.id}${person.avatar?.match(/\.\w+$/)?.[0] ?? ""}`);
              return h_flex()
                .gap(u(6))
                .items_center()
                .child(
                  pic
                    ? image(pic).size(u(20)).rounded_full()
                    : div().size(u(20)).rounded_full().bg(t.raised).flex().items_center().justify_center().text_size(u(10)).child(person.name[0])
                )
                .child(div().text_size(u(13)).text_color(t.foreground).child(person.name));
            })
          )
      )

      // Last child, so it paints over this card's title but under any card stacked above this one.
      .when(this.hovered === task.key || dragging, (el) =>
        el.child(
          h_flex()
            .absolute()
            .top(u(8))
            .right(u(8))
            .gap(u(4))
            .child(this.cardButton(t, u, `open-${task.key}`, svg("mods/workspace-chrome/panel-right.svg").size(u(14)).text_color(t.foreground), (cx) => this.openSide(task.key, cx)))
        )
      );
  }

  // A press on a card or note: shift toggles it in the selection, else it starts a drag.
  press(key, e, cx) {
    cx.stop_propagation();
    // The text or sticky tool on a note writes in it, as on the board it places one; on a card it does nothing.
    if (this.tool) {
      if (!isNote(key)) return;
      this.tool = null;
      return this.editNote(key, cx);
    }
    this.focus.focus();
    if (e.modifiers.shift) {
      this.selected.has(key) ? this.selected.delete(key) : this.selected.add(key);
      return cx.notify();
    }
    // Dragging an unselected card selects just it (the rest are deselected); a selected one carries the selection along.
    const wasSelected = this.selected.has(key);
    if (!wasSelected) this.selected = new Set([key]);
    const z = this.view.z;
    const world = this.positions();
    const group = {};
    if (this.selected.has(key)) for (const k of this.selected) if (k !== key && world[k]) group[k] = { x: world[k].x - world[key].x, y: world[k].y - world[key].y };
    this.drag = { key, x: world[key].x, y: world[key].y, dx: e.local_position.x / z, dy: e.local_position.y / z, group, wasSelected };
    cx.notify();
  }

  // Text on the board: drags, selects and deletes like a card; double-click to write in it.
  note(t, key, n, p) {
    if (n.sticky) return this.sticky(t, key, n, p);
    const z = this.view.z;
    const u = (v) => v * z;
    const box = div().absolute().left(p.x).top(p.y).font_family(NOTE_FONT).text_size(u(NOTE_SIZE)).line_height(`${Math.round(u(NOTE_SIZE * 1.4))}px`).text_color(t.foreground);
    if (this.editing?.key === key)
      return box.id(key).w(u(NOTE_W)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(this.editing.state).w_full().p(u(4)).rounded(u(4)).border_1().border_color(t.accent).bg(t.background).font_family(NOTE_FONT).text_size(u(NOTE_SIZE)));
    const marked = this.selected.has(key) || this.drag?.key === key || key in (this.drag?.group ?? {});
    // An absolute box without a width is fitted to the board's space right of it, so text near the edge would wrap
    // there. The note sits in a NOTE_W-wide holder instead and shrinks to its text inside it, overflowing the board.
    return h_flex().absolute().left(p.x).top(p.y).w(u(NOTE_W)).items_start().child(box.relative().left(0).top(0).flex_none().id(key).max_w(u(NOTE_W)).p(u(4)).rounded(u(4)).border_1().border_color(marked ? t.accent : t.canvas)
      .cursor_grab()
      .on_size_change((size, cx) => {
        if (this.heights[key] === size.height / z && this.widths[key] === size.width / z) return;
        this.heights[key] = size.height / z;
        this.widths[key] = size.width / z;
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => this.press(key, e, cx))
      .on_click((e, cx) => e.click_count >= 2 && this.editNote(key, cx))
      .child(n.text));
  }

  // A sticky note: the note's text on a fixed-width yellow square, written in the same way.
  sticky(t, key, n, p) {
    const z = this.view.z;
    const u = (v) => v * z;
    const marked = this.selected.has(key) || this.drag?.key === key || key in (this.drag?.group ?? {});
    const box = div().id(key).absolute().left(p.x).top(p.y).w(u(STICKY_W)).min_h(u(STICKY_W)).p(u(14)).rounded(u(3))
      .bg(STICKY_BG).shadow_md().border(u(2)).border_color(marked || this.editing?.key === key ? STICKY_FG : STICKY_BG) // the accent is too faint on yellow
      .font_family(NOTE_FONT).text_size(u(STICKY_SIZE)).line_height(`${Math.round(u(STICKY_SIZE * 1.3))}px`).text_color(STICKY_FG)
      .on_size_change((size, cx) => {
        if (this.heights[key] === size.height / z && this.widths[key] === size.width / z) return;
        this.heights[key] = size.height / z;
        this.widths[key] = size.width / z;
        cx.notify();
      });
    if (this.editing?.key === key)
      return box.on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(this.editing.state).w_full().bg(STICKY_BG).text_color(STICKY_FG).font_family(NOTE_FONT).text_size(u(STICKY_SIZE)));
    return box.cursor_grab()
      .on_mouse_down("left", (e, cx) => this.press(key, e, cx))
      .on_click((e, cx) => e.click_count >= 2 && this.editNote(key, cx))
      .child(n.text);
  }

  // Theme fills like raised/hover can be translucent: the card-colored base keeps the title from showing through.
  cardButton(t, u, id, icon, action) {
    return div()
      .id(id)
      .size(u(26))
      .rounded(u(6))
      .bg(t.background)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        action(cx);
      })
      .child(
        div()
          .id(`${id}-face`) // hover styles only apply to elements with an id
          .size_full()
          .flex()
          .items_center()
          .justify_center()
          .rounded(u(6))
          .bg(t.raised)
          .border(1)
          .border_color(t.border)
          .hover((s) => s.bg(t.input))
          .child(icon)
      );
  }

  // A Claude chat tab (shepherdr-chat) named after the task, so its agent shows on this card, with the task ID and
  // title (the ID is what the implement-notion-task skill picks up) in its composer from the start but not sent, so
  // the model and other settings can be changed first.
  startAgent(task, cx) {
    // A chat already open for the task with nothing sent: back to it, not a second one.
    const open = this.unsentChats?.[task.key];
    if (open && panes().some((p) => p.pane === open)) return run("pane.focus", { pane: open });
    const space = spaces().find((s) => s.active);
    const name = `${task.key} ${task.title}`;
    const chat = `c-${Math.random().toString(16).slice(2, 10)}`;
    // branch: the worktree's branch and folder name, if the chat's Worktree box is on (branch.js's format).
    cx.spawn(async () => run("tab.new", {
      name: name.length > 32 ? name.slice(0, 31) + "…" : name,
      space: space?.id,
      mod: "shepherdr-chat",
      // The space's folder: shared "space.dirs" (its menu's Folder…), else where it was made.
      props: { chat, provider: "claude", task: task.key, text: name, branch: await branchFor(task), ...(space ? { cwd: shared("space.dirs")?.[space.id] || space.folder } : {}) },
    }));
  }


  pageIcon(t, icon, u) {
    if (icon?.emoji) return div().text_size(u(14)).child(icon.emoji);
    const file = icon?.svg && this.cachedPath(iconFile(icon.svg));
    return svg(file ?? "mods/project-board/page.svg")
      .size(u(16))
      .text_color(t[icon?.color] ?? t.muted);
  }

  // Over the card's bottom-right corner, mostly inside it but breaking out of its edge. Drawn by the board right
  // after the card, not inside it: a card paints its border over its own contents. Cards stacked above still cover it.
  agentCorner(t, task, p, workers) {
    const z = this.view.z;
    const u = (n) => n * z;
    const dragging = Boolean(this.drag && (this.drag.key === task.key || task.key in this.drag.group));
    // One avatar for all of the task's agents: the most pressing one (workers come sorted), opened on click;
    // right-click lists them all.
    const top = workers[0];
    const session = shared(SESSIONS_KEY)?.[task.key];
    // With no agents left, the menu lists the archived session instead.
    const rows = workers.length || (session ? 1 : 0);
    const list = () => openOverlay({ mod: "project-board", kind: "popup", at: "pointer", width: 240, height: (rows + 1) * 32 + 8,
      props: { variant: "agents", task: task.key, title: task.title } });
    const menu = (el) => div().on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); list(); }).child(el);
    return h_flex()
      .absolute()
      .left(p.x + u(CARD_W) + u(5) - u(22))
      .top(p.y + this.height(task.key) * z + u(5) - u(22))
      .child(
        task.draft
          ? this.notionAvatar(t, task, u, dragging)
          : top
          ? menu(top.archived
              ? this.closedAvatar(t, `archived-${top.address}`, u, this.checks[task.key], () => run("pane.focus", { pane: top.pane })) // unarchives it
              : this.avatar(t, top, u, this.checks[task.key]))
          : session
            ? menu(this.closedAvatar(t, `closed-${task.key}`, u, this.checks[task.key], (cx) => this.resumeSession(task, cx)))
            : this.startAvatar(t, task, u, dragging)
      );
  }

  // An archived agent, or one whose tab has closed: a dashed ring, always shown, in its task's PR color (as a live
  // agent's ring has it, without the spin); clicking brings it back.
  closedAvatar(t, id, u, checks, open) {
    const [color] = statusLook(t, { status: "idle" }, checks);
    return div()
      .id(id)
      .relative()
      .size(u(22))
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        open(cx);
      })
      .child(div().absolute().left(u(-4.5)).top(u(-4.5)).size(u(31)).rounded_full().bg(t.background))
      .child(svg("mods/project-board/dashed-ring.svg").absolute().left(u(-6)).top(u(-6)).size(u(34)).text_color(color))
      .child(
        div()
          .absolute()
          .size_full()
          .rounded_full()
          .bg(mix(color, t.background, 0.25))
          .flex()
          .items_center()
          .justify_center()
          .child(image("icons/claude.svg").size(u(12)))
      );
  }

  // No agent yet: a dotted avatar that starts one. Hidden until the card or the avatar itself is hovered; the
  // avatar hangs outside the card, where hovering it doesn't count as hovering the card.
  startAvatar(t, task, u, dragging) {
    const shown = dragging || this.hovered === task.key || this.startHovered === task.key;
    return div()
      .id(`start-${task.key}`)
      .relative()
      .size(u(22))
      .flex()
      .items_center()
      .justify_center()
      .rounded_full()
      .bg(t.background)
      .cursor_pointer()
      .opacity(shown ? 1 : 0)
      .on_hover((hovered, cx) => {
        this.startHovered = hovered ? task.key : this.startHovered === task.key ? null : this.startHovered;
        cx.notify();
      })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.startAgent(task, cx);
      })
      .child(svg("mods/project-board/dotted-ring.svg").absolute().size_full().text_color(t.muted))
      .child(image("icons/claude.svg").size(u(12)));
  }

  // The task's drafting agent (draft.js), over the card's top-right corner as agentCorner is over the bottom-right:
  // Notion's icon in a ring of its status (dashed while its host isn't running); clicking opens its split panel.
  draftCorner(t, task, p) {
    const d = draftHost(task.key);
    if (!d) return null;
    const u = (n) => n * this.view.z;
    const a = d.host && agents().find((x) => x.address === d.host.address);
    const [color, spinning] = statusLook(t, a ?? { status: "idle" }, null);
    const ring = (file) => svg(file).absolute().left(u(-6)).top(u(-6)).size(u(34)).text_color(color);
    return div()
      .absolute()
      .left(p.x + u(CARD_W) + u(5) - u(22))
      .top(p.y - u(5))
      .child(
        div().id(`drafter-${task.key}`).relative().size(u(22)).cursor_pointer().tooltip("Drafting agent")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.openSide(task.key, cx); })
          .child(div().absolute().left(u(-4.5)).top(u(-4.5)).size(u(31)).rounded_full().bg(t.background))
          .child(spinning ? ring("mods/workspace-chrome/spinner.svg").spin(900) : ring(d.host ? "mods/project-board/ring.svg" : "mods/project-board/dashed-ring.svg"))
          .child(div().absolute().size_full().rounded_full().bg(mix(color, t.background, 0.25)).flex().items_center().justify_center()
            .child(svg("mods/project-board/notion.svg").size(u(11)).text_color(t.foreground)))
      );
  }

  // A draft card's corner: the no-agent avatar's look with Notion's icon; it opens the draft and starts turning it
  // into a Notion task.
  notionAvatar(t, task, u, dragging) {
    const shown = dragging || this.hovered === task.key || this.startHovered === task.key;
    return div().id(`notion-${task.key}`).relative().size(u(22)).flex().items_center().justify_center().rounded_full()
      .bg(t.background).cursor_pointer().opacity(shown ? 1 : 0)
      .on_hover((hovered, cx) => {
        this.startHovered = hovered ? task.key : this.startHovered === task.key ? null : this.startHovered;
        cx.notify();
      })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.openSide(task.key, cx);
        startConversion(task.key, cx);
      })
      .child(svg("mods/project-board/dotted-ring.svg").absolute().size_full().text_color(t.muted))
      .child(svg("mods/project-board/notion.svg").size(u(11)).text_color(t.foreground));
  }

  // The ring shows the most pressing of: working (yellow spinner), starting (grey spinner), blocked, then the task's
  // PR checks: failed (red ring), running (blue spinner), passed (green ring), merged (purple ring); else the agent's status.
  avatar(t, a, u, checks) {
    const [color, spinning] = statusLook(t, a, checks);
    const icon = a.program.icon ? (a.program.tint ? svg(a.program.icon).size(u(12)).text_color(color) : image(a.program.icon).size(u(12))) : a.program.name[0];
    return div()
      .id(`av-${a.address}`)
      .relative()
      .size(u(22))
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      // As the agents list does: focusing the agent's pane shows its tab (a chat's, for chat sessions).
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run("pane.focus", { pane: a.pane });
      })
      // Solid backing out to the ring's outer edge, so nothing behind shows between the ring and the avatar.
      .child(div().absolute().left(u(-4.5)).top(u(-4.5)).size(u(31)).rounded_full().bg(t.background))
      // A spinner, or a full ring of the same size and width. Sized so the inner edge clears the 22px avatar.
      .child(
        spinning
          ? svg("mods/workspace-chrome/spinner.svg").absolute().left(u(-6)).top(u(-6)).size(u(34)).text_color(color).spin(900).loop("opacity", { from: 0.97, to: 1, period: 1000 })
          : svg("mods/project-board/ring.svg").absolute().left(u(-6)).top(u(-6)).size(u(34)).text_color(color)
      )
      // A dark tint of the status color, mixed into one opaque color.
      .child(div().absolute().size_full().rounded_full().bg(mix(color, t.background, 0.25)))
      .child(
        div().absolute().size_full().flex().items_center().justify_center().text_size(u(11)).text_color(color).child(icon)
      );
  }

  // A draft card's dashed outline, over its border. GPUI's border_dashed has 2px dashes (dotted, at 1px), so
  // it's a path, as the arrows are: hover and selection color it as they do a card's border.
  draftOutline(t, task, p) {
    const z = this.view.z;
    const dragging = Boolean(this.drag && (this.drag.key === task.key || task.key in this.drag.group));
    const color = dragging || this.selected.has(task.key) ? t.accent : this.hovered === task.key ? t.muted : t.input;
    const r = 10 * z, x = p.x + 0.5, y = p.y + 0.5, w = CARD_W * z - 1, h = this.height(task.key) * z - 1;
    const path = PathBuilder.stroke(Math.max(1, z)).dash_array([6 * z, 4 * z])
      .move_to(x + r, y).line_to(x + w - r, y).arc_to(r, r, 0, false, true, x + w, y + r)
      .line_to(x + w, y + h - r).arc_to(r, r, 0, false, true, x + w - r, y + h)
      .line_to(x + r, y + h).arc_to(r, r, 0, false, true, x, y + h - r)
      .line_to(x, y + r).arc_to(r, r, 0, false, true, x + r, y).build();
    return div().absolute().inset_0().child(window.paint_path(path, color));
  }

  // The arrow from blocker a to blocked b, routed around other cards and notes, between whichever sides suit
  // where the cards are (route.js), so dragging a card reroutes it. Board units; remembered until anything moves.
  arrowPath(world, a, b) {
    const A = { ...world[a], w: CARD_W, h: this.height(a) }, B = { ...world[b], w: CARD_W, h: this.height(b) };
    // Only what's near enough to matter to the route.
    const M = 400, x0 = Math.min(A.x, B.x) - M, x1 = Math.max(A.x, B.x) + CARD_W + M;
    const y0 = Math.min(A.y, B.y) - M, y1 = Math.max(A.y + A.h, B.y + B.h) + M;
    const others = Object.entries(world).filter(([k]) => k !== a && k !== b)
      .map(([k, p]) => ({ x: p.x, y: p.y, w: this.width(k), h: this.height(k) }))
      .filter((r) => r.x < x1 && r.x + r.w > x0 && r.y < y1 && r.y + r.h > y0);
    const memo = (this.routes ??= new Map());
    const key = JSON.stringify([A, B, others]);
    if (!memo.has(key)) {
      if (memo.size > 500) memo.clear();
      memo.set(key, route(A, B, others) ?? this.elbow(A, B));
    }
    return memo.get(key);
  }

  // When nothing routes (cards overlapping, say): the blocker's facing side to the blocked card's, turning halfway.
  elbow(A, B) {
    const right = B.x >= A.x;
    const s = { x: right ? A.x + A.w : A.x, y: A.y + A.h / 2 }, t = { x: right ? B.x : B.x + B.w, y: B.y + B.h / 2 };
    const mx = (s.x + t.x) / 2;
    return [s, { x: mx, y: s.y }, { x: mx, y: t.y }, t];
  }

  // A polyline in screen points, with a head on its last segment.
  arrow(pts, color) {
    const z = this.view.z;
    const [p, q] = pts.slice(-2);
    // The head's back corners, along the last segment.
    const len = Math.hypot(q.x - p.x, q.y - p.y) || 1, ux = (q.x - p.x) / len, uy = (q.y - p.y) / len;
    const bx = q.x - ux * 8 * z, by = q.y - uy * 8 * z;
    let line = PathBuilder.stroke(Math.max(1, 1.5 * z)).move_to(pts[0].x, pts[0].y);
    for (const r of pts.slice(1)) line = line.line_to(r.x, r.y);
    const head = PathBuilder.fill()
      .add_polygon([[q.x, q.y], [bx - uy * 5 * z, by + ux * 5 * z], [bx + uy * 5 * z, by - ux * 5 * z]], true)
      .build();
    return div().absolute().inset_0().child(window.paint_path(line.build(), color)).child(window.paint_path(head, color));
  }

  // Bowed curve between card centres; fades as the message ages.
  curve(a, b, strength) {
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const bow = 0.25;
    const cx = mx - (b.y - a.y) * bow;
    const cy = my + (b.x - a.x) * bow;
    const path = PathBuilder.stroke(Math.max(1, 2.5 * this.view.z)).move_to(a.x, a.y).curve_to(b.x, b.y, cx, cy).build();
    return div().absolute().inset_0().child(window.paint_path(path, Background.solid(GREEN).opacity(0.25 + 0.75 * strength)));
  }
}

const RANK = { blocked: 0, done: 1, working: 2, starting: 3, idle: 4 };
const agentRank = (a) => (a.archived ? 9 : RANK[a.status] ?? 5);

// [color, spinning] for an agent's avatar ring.
function statusLook(t, a, checks) {
  return a.status === "working" ? [t.working, true]
    : a.status === "starting" ? [t.idle, true]
    : a.status === "blocked" ? [t.blocked, false]
    // A chat with no agent yet (agentsByTask's stand-in) doesn't take on the PR's checks: it hasn't done anything.
    : a.stub ? [t.idle, false]
    : checks === "failed" ? [t.ansi1, false]
    : checks === "pending" ? [t.ansi4, true]
    : checks === "passed" ? [t.ansi2, false]
    : checks === "merged" ? [t.ansi5, false]
    : [t[a.status] ?? t.accent, false];
}

// Offsets on a GAP grid, nearest first: the spots tried around the spawn point.
// A fixed ±80-step square (about ±1900 board px), sorted once; a ring-by-ring search if boards outgrow it.
let SPAWN_OFFSETS;
function spawnOffsets() {
  if (SPAWN_OFFSETS) return SPAWN_OFFSETS;
  const out = [];
  for (let i = -80; i <= 80; i++) for (let j = -80; j <= 80; j++) out.push([i * GAP, j * GAP]);
  return (SPAWN_OFFSETS = out.sort((a, b) => a[0] ** 2 + a[1] ** 2 - b[0] ** 2 - b[1] ** 2));
}

const SNAP_GAP = 20; // board px between cards brought up side by side
// How far to shift the dragged cards so an edge lines up with a nearby card's, or sits SNAP_GAP beside it.
// Rects are { x, y, w, h }; x and y snap separately, each to the closest target within `reach`.
// Only cards within 3 * SNAP_GAP on the other axis count as nearby.
function snap(moving, still, reach) {
  const best = { x: null, y: null };
  const near = (a0, a1, b0, b1) => a0 < b1 + 3 * SNAP_GAP && b0 < a1 + 3 * SNAP_GAP;
  const pick = (axis, edges, targets) => {
    for (const e of edges) for (const t of targets) {
      const d = t - e;
      if (Math.abs(d) <= reach && (best[axis] === null || Math.abs(d) < Math.abs(best[axis]))) best[axis] = d;
    }
  };
  for (const m of moving) for (const s of still) {
    if (near(m.y, m.y + m.h, s.y, s.y + s.h)) {
      pick("x", [m.x], [s.x, s.x + s.w + SNAP_GAP]);
      pick("x", [m.x + m.w], [s.x + s.w, s.x - SNAP_GAP]);
    }
    if (near(m.x, m.x + m.w, s.x, s.x + s.w)) {
      pick("y", [m.y], [s.y, s.y + s.h + SNAP_GAP]);
      pick("y", [m.y + m.h], [s.y + s.h, s.y - SNAP_GAP]);
    }
  }
  return { x: best.x ?? 0, y: best.y ?? 0 };
}
