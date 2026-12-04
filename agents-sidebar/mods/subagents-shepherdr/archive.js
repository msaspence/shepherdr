// What's archived, per agent: { [main]: [{ chat, side, name, cwd, agent, provider, since, at, addr, turn }] } in
// data/subagents-shepherdr/archive.json. Archived is the person's (or the agent's) choice, not whether its host runs:
// opening an archived one starts its host to show it, and it stays archived until it takes a new message, its
// terminal's turn passing `turn` (taken from the terminal at `addr`, and again from a new one once it's started).
// Sub-agents whose host stopped without being archived here count as archived too (main.js).
import { appHome, exec, readTextFile, writeTextFile } from "herdr";

const PATH = () => `${appHome()}/data/subagents-shepherdr/archive.json`;
let store = null, text = null, reading = false;

async function read() {
  text = await readTextFile(PATH()).catch(() => null);
  try { store = JSON.parse(text ?? "{}"); } catch { store = {}; }
}

// main's archived entries ([] until read; `cx` redraws once it is).
export function archived(main, cx) {
  if (!store && !reading) {
    reading = true;
    cx.spawn(async (cx) => { await read(); reading = false; cx.notify(); });
  }
  return store?.[main] ?? [];
}

// Rewrites main's list with f(list); redone on a stale write (another panel's).
export async function changeArchive(main, f) {
  for (let i = 0; i < 3; i++) {
    if (!store) await read();
    const next = JSON.stringify({ ...store, [main]: f(store[main] ?? []) }, null, 1);
    try {
      if (text == null) await exec("mkdir", ["-p", PATH().replace(/\/[^/]+$/, "")]);
      await writeTextFile(PATH(), next, text);
      store = JSON.parse(next); text = next;
      return;
    } catch { store = null; }
  }
}

export const keep = (main, entry) => changeArchive(main, (l) => [entry, ...l.filter((e) => e.chat !== entry.chat)]);
export const unarchive = (main, chat) => changeArchive(main, (l) => l.filter((e) => e.chat !== chat));
