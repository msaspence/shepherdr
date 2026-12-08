// The Notion provider: Tech Tasks-shaped databases. Needed: Assignee (people) and Status (status); used if
// there: the title, ID (unique id), In Flight (status), Priority (select), Blocked by (relation). A space's config, which the setup dialog writes:
//   { "provider": "notion", "tokenFile": "<path>", "assignee": "<Notion user id>", "projects": ["<data source id>", …],
//     "filter": [{ "property": "Status", "values": ["Queued", …] }, …], "root": "OI-42" }
// root (a space spun out from an agent): the board shows that task and its sub-tasks, theirs and so on, instead of filter.
// filter is what appears on the board by itself (settings' Filter tab): tasks matching every rule, a rule matching
// when its property has any of its values (people: user ids, "me" for the assignee). Defaults to DEFAULT_FILTER.
// tokenFile defaults to ~/.config/notion-board/token (where notion-login.py saves when run by hand).
// The provider contract, and the task shape every provider returns, are documented in providers/index.js.
import { appHome, exec, home, readTextFile } from "herdr";

export const DEFAULT_FILTER = [{ property: "Status", values: ["In progress", "Queued"] }, { property: "Assignee", values: ["me"] }];
const FILTER_TYPES = ["status", "select", "multi_select", "people"];

// One rule as a Notion query filter. null for no values.
function ruleQuery({ property, type, values }, me) {
  const vs = values.map((v) => (v === "me" ? me : v));
  if (!values.length) return null;
  const op = { status: "equals", select: "equals", multi_select: "contains", people: "contains" }[type];
  return { or: vs.map((v) => ({ property, [type]: { [op]: v } })) };
}

// Whether a page matches one rule exactly.
function ruleMatches(p, { property, type, values }, me) {
  if (!values.length) return true;
  const v = p.properties[property]?.[type];
  const has = (x) => values.includes(x) || (x === me && values.includes("me"));
  return type === "people" ? (v ?? []).some((u) => has(u.id)) : type === "multi_select" ? (v ?? []).some((o) => has(o.name)) : has(v?.name);
}
const PRIORITY_RANK = { High: 0, Medium: 1, Low: 2 };
export const ICON_COLORS = { red: "ansi1", green: "ansi2", yellow: "ansi3", blue: "ansi4", purple: "ansi5", pink: "ansi13", orange: "ansi11", brown: "ansi3" };
const TOKEN = ".config/notion-board/token"; // under home
const API = "https://api.notion.com/v1";

// POSTs body, else GETs; method overrides (PATCH, DELETE).
export async function notion(token, path, body, method = body ? "POST" : "GET") {
  const res = await fetch(`${API}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.message ?? `Notion ${res.status}`);
  return json;
}

export const readToken = async (config) => {
  const token = (await readTextFile(config.tokenFile ?? `${home()}/${TOKEN}`))?.trim();
  if (!token) throw new Error("not connected (no token)");
  return token;
};

// What a database needs for its tasks to be queried; null when it has it.
const missing = (properties = {}) => {
  const need = Object.entries({ Assignee: "people", Status: "status" }).filter(([k, type]) => properties[k]?.type !== type);
  return need.length ? `Not a task database: no ${need.map(([k, type]) => `${k} (${type})`).join(" or ")} property` : null;
};

export const keyOf = (p) => {
  const id = p.properties.ID?.unique_id;
  return id ? `${id.prefix}-${id.number}` : p.id.slice(0, 6);
};

// The In Flight status's stage: Not started is queued, Done is done, everything between in progress.
const stage = (name) => (name === "Done" ? "done" : name === "Not started" ? "queued" : "progress");

export function toTask(p) {
  const id = p.properties.ID?.unique_id;
  const inFlight = p.properties["In Flight"]?.status;
  const icon = p.icon?.type === "emoji" ? { emoji: p.icon.emoji }
    : p.icon?.type === "icon" ? { svg: `https://cdn.jsdelivr.net/npm/lucide-static/icons/${p.icon.icon.name}.svg`, color: ICON_COLORS[p.icon.icon.color] }
    : null;
  return {
    id: p.id,
    key: keyOf(p),
    title: Object.values(p.properties).find((x) => x.type === "title")?.title.map((t) => t.plain_text).join("") ?? "",
    icon,
    status: inFlight ? { name: inFlight.name, stage: stage(inFlight.name) } : null,
    rank: [PRIORITY_RANK[p.properties.Priority?.select?.name] ?? 3, id?.number ?? Infinity],
    people: p.properties.Assignee.people.map((u) => ({ id: u.id, name: u.name, avatar: u.avatar_url })),
    blockedBy: p.properties["Blocked by"]?.relation?.map((r) => r.id) ?? [],
    url: p.url,
  };
}

async function allPeople(token) {
  const out = [];
  for (let cursor; ; ) {
    const json = await notion(token, `users?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    out.push(...json.results.filter((u) => u.type === "person"));
    if (!json.has_more) return out;
    cursor = json.next_cursor;
  }
}

export default {
  name: "Notion",
  icon: "mods/project-board/notion.svg",
  description: "Your tasks from a Notion database",
  setupHint: "Check the connection, or set the board up again",

  // OAuth in the browser (notion-login.py), saving this space's token. Resolves to the config so far.
  async connect({ space }) {
    const tokenFile = `${appHome()}/data/project-board/tokens/${space}-notion`;
    const script = `${appHome()}/mods/project-board/notion-login.py`;
    // A login shell finds python3 wherever it's installed; an abandoned login still holding the port is stopped first.
    const r = await exec("/bin/sh", ["-lc", 'pkill -f notion-login.py; exec python3 "$0" "$1"', script, tokenFile], { timeout: 330_000 });
    if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "Notion login failed");
    const { owner, workspace } = JSON.parse(r.stdout.trim().split("\n").pop());
    if (!owner) throw new Error("Notion didn't say who signed in");
    return { tokenFile, assignee: owner, workspace };
  },

  // Forgets this space's token (not the shared one notion-login.py saves when run by hand). Notion keeps the
  // connection listed in its Settings > Connections until removed there.
  async disconnect(config) {
    if (config.tokenFile) await exec("rm", ["-f", config.tokenFile]);
  },

  // The databases the person shared while connecting.
  async projects(config) {
    const token = await readToken(config);
    const json = await notion(token, "search", { filter: { property: "object", value: "data_source" }, page_size: 100 });
    return json.results.map((d) => ({ id: d.id, name: d.title?.map((t) => t.plain_text).join("") || "Untitled", unusable: missing(d.properties) }));
  },

  async load({ config, added = [] }) {
    const { projects, assignee } = config;
    if (!projects?.length || !assignee) throw new Error('the space\'s config needs "projects" and "assignee"');
    const token = await readToken(config);
    const pages = [];
    let rules = [];
    const rulesOf = {}; // data source -> its rules
    if (config.root) {
      // The root's tree, a level at a time. A page object lists at most 25 of a relation's pages (has_more past
      // that): the rest are paged from the property's own endpoint.
      const subtasks = async (p) => {
        const prop = p.properties["Sub-tasks"];
        if (!prop?.relation) return [];
        if (!prop.has_more) return prop.relation.map((r) => r.id);
        const ids = [];
        for (let cursor; ; ) {
          const json = await notion(token, `pages/${p.id}/properties/${prop.id}?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
          ids.push(...json.results.map((r) => r.relation.id));
          if (!json.has_more) return ids;
          cursor = json.next_cursor;
        }
      };
      const root = await this.find(config, config.root);
      if (!root) throw new Error(`no task ${config.root} in the space's databases`);
      const seen = new Set([root.id]);
      for (let level = [root]; level.length; ) {
        pages.push(...level);
        const ids = (await Promise.all(level.map(subtasks))).flat().filter((id) => !seen.has(id) && seen.add(id));
        level = (await Promise.all(ids.map((id) => notion(token, `pages/${id}`).catch(() => null)))).filter((p) => p && !p.in_trash);
      }
    }
    if (!config.root) for (const dataSource of projects) for (let cursor; ; ) {
      // Each database's own property types; a rule on a property it lacks is left out of its query.
      if (!cursor) {
        const props = (await notion(token, `data_sources/${dataSource}`)).properties ?? {};
        rules = (Array.isArray(config.filter) ? config.filter : DEFAULT_FILTER)
          .filter((r) => FILTER_TYPES.includes(props[r.property]?.type)).map((r) => ({ ...r, type: props[r.property].type }));
        rulesOf[dataSource] = rules;
      }
      const and = rules.map((r) => ruleQuery(r, assignee)).filter(Boolean);
      const json = await notion(token, `data_sources/${dataSource}/query`, {
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
        ...(and.length ? { filter: { and } } : {}),
      });
      pages.push(...json.results); // the query is the filter: they all match
      if (!json.has_more) break;
      cursor = json.next_cursor;
    }
    // Tasks added by hand, whatever their status or assignee, fetched by ID. One query per database for all of them
    // (Notion allows 100 filters in an "or": chunk if a board ever adds more).
    const have = new Set(pages.map(keyOf));
    const extra = added.filter((k) => !have.has(k));
    if (extra.length) for (const dataSource of projects) {
      const or = extra.map((k) => ({ property: "ID", unique_id: { equals: Number(k.split("-")[1]) } }));
      // A database without an ID property fails the filter; it has none of them.
      const json = await notion(token, `data_sources/${dataSource}/query`, { page_size: 100, filter: { or } }).catch(() => null);
      for (const p of (json?.results ?? []).filter((p) => extra.includes(keyOf(p)) && !have.has(keyOf(p)) && have.add(keyOf(p)))) {
        // A root board has no filter rules: what matches is its tree, which these aren't in (or they'd be in have).
        p.matches = !config.root && (rulesOf[dataSource] ?? []).every((r) => ruleMatches(p, r, assignee));
        pages.push(p);
      }
    }
    return pages.map((p) => ({ ...toTask(p), matches: p.matches !== false }));
  },

  // For the settings' Filter tab: the filterable properties across the space's databases, with their values.
  async filterFields(config) {
    const token = await readToken(config);
    const fields = new Map(); // name -> { name, type, options: Map(id -> name) }
    let people = null;
    for (const id of config.projects ?? []) {
      const json = await notion(token, `data_sources/${id}`).catch(() => null);
      for (const [name, p] of Object.entries(json?.properties ?? {})) {
        if (!FILTER_TYPES.includes(p.type)) continue;
        const f = fields.get(name) ?? fields.set(name, { name, type: p.type, options: new Map() }).get(name); // id -> { name, color? }
        if (p.type === "people") {
          people ??= await allPeople(token);
          f.options.set("me", { name: "Me" });
          for (const u of people) f.options.set(u.id, { name: u.name });
        } else for (const o of p[p.type]?.options ?? []) f.options.set(o.name, { name: o.name, color: o.color });
      }
    }
    return [...fields.values()].map((f) => ({ ...f, options: [...f.options].map(([id, o]) => ({ id, ...o })) }));
  },

  // For the attach dialog: with no text, your Queued tasks; with text, every task whose title contains it,
  // anyone's, any status, plus the task numbered as typed ("42" or "OI-42"). Capped at 50 per database.
  async search(config, text) {
    const token = await readToken(config);
    const title = { property: "title", title: { contains: text } }; // "title" is the title property's fixed id
    const n = /^(?:[a-z]{2}-?)?(\d+)$/i.exec(text)?.[1];
    const filter = !text
      ? { and: [{ property: "Assignee", people: { contains: config.assignee } }, { property: "Status", status: { equals: "Queued" } }] }
      : n ? { or: [title, { property: "ID", unique_id: { equals: Number(n) } }] }
      : title;
    const query = (dataSource, filter) => notion(token, `data_sources/${dataSource}/query`, { page_size: 50, filter });
    const pages = [];
    for (const dataSource of config.projects ?? []) {
      // A database without an ID property fails the ID filter; search its titles alone.
      const json = await query(dataSource, filter).catch((e) => (n ? query(dataSource, title) : Promise.reject(e)));
      pages.push(...json.results);
    }
    return pages.map(toTask).sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]);
  },

  // The page whose ID is key ("OI-42") in one of config's databases, or null.
  async find(config, key) {
    const [prefix, n] = key.split("-");
    const token = await readToken(config);
    let failed = 0, error;
    for (const dataSource of config.projects ?? []) {
      // A database without an ID property fails its query; only every one failing is an error.
      const json = await notion(token, `data_sources/${dataSource}/query`, { page_size: 5, filter: { property: "ID", unique_id: { equals: Number(n) } } })
        .catch((e) => { failed++; error = e; return null; });
      const page = json?.results.find((p) => p.properties.ID?.unique_id?.prefix?.toUpperCase() === prefix.toUpperCase());
      if (page) return page;
    }
    if (failed && failed === config.projects.length) throw error;
    return null;
  },

  open(task) {
    exec("open", ["-a", "Notion", task.url]);
  },

  // Run under `herdr-app check`.
  check() {
    const page = {
      id: "abcdef123", url: "u", icon: { type: "icon", icon: { name: "bug", color: "red" } },
      properties: {
        ID: { unique_id: { prefix: "OI", number: 7 } }, "Task name": { type: "title", title: [{ plain_text: "Fix " }, { plain_text: "it" }] },
        "In Flight": { status: { name: "Not started" } }, Priority: { select: { name: "High" } },
        Assignee: { people: [{ id: "p", name: "P", avatar_url: null }] }, "Blocked by": { relation: [{ id: "x" }] }, Status: { status: { name: "Queued" } },
      },
    };
    const t = toTask(page);
    if (!missing({ Assignee: { type: "people" } })?.includes("Status") || missing({ Assignee: { type: "people" }, Status: { type: "status" } }) !== null) throw new Error("notion missing is wrong");
    if (t.key !== "OI-7" || t.title !== "Fix it" || t.status.stage !== "queued" || t.rank[0] !== 0 || t.icon.color !== "ansi1" || t.blockedBy[0] !== "x") throw new Error("notion toTask is wrong");
    const m = (property, type, values) => ruleMatches(page, { property, type, values }, "p");
    if (!m("Status", "status", ["Queued", "Done"]) || m("Status", "status", ["Done"]) || !m("Assignee", "people", ["me"])
      || m("Assignee", "people", ["q"]) || !m("Priority", "select", ["High"]) || !m("Tags", "multi_select", [])) throw new Error("notion ruleMatches is wrong");
    const q = ruleQuery({ property: "Assignee", type: "people", values: ["me", "q"] }, "p");
    if (q.or[0].people.contains !== "p" || q.or.length !== 2 || ruleQuery({ property: "S", type: "status", values: [] }, "p") !== null)
      throw new Error("notion ruleQuery is wrong");
  },
};
