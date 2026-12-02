import { focused as hostFocused, panes as hostPanes, run as hostRun, spaces as hostSpaces, terminals as hostTerminals } from "herdr";

// Each host read converts the whole list (every pane, terminal, space) into JS, and a tick or render makes dozens
// of them; every live chat ticks and renders, hidden ones too. So inside withHeld each list is read once and
// shared; run() drops the shared copy so a read after a change sees it.
let held = null, ticked = null, tickedAt = 0;
const hold = (k, read) => () => (held ? (held[k] ??= read()) : read());
export const panes = hold("panes", hostPanes), terminals = hold("terminals", hostTerminals);
export const spaces = hold("spaces", hostSpaces), focused = hold("focused", hostFocused);
export const run = (...a) => { if (held) held = {}; ticked = null; return hostRun(...a); };
export function withHeld(fn) {
  if (held) return fn();
  held = {};
  try { return fn(); } finally { held = null; }
}

// A tick polls anyway, so every chat's tick shares one read of each list for up to TICK_SHARE ms
// (~24 open chats tick every 400 ms each).
const TICK_SHARE = 300;
export function withTickHeld(fn) {
  if (!ticked || Date.now() - tickedAt > TICK_SHARE) { ticked = {}; tickedAt = Date.now(); }
  held = ticked;
  try { return fn(); } finally { held = null; }
}
