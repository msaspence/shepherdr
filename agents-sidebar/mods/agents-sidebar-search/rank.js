// The search's ranking, kept free of Herdr so rank.check.mjs can run it under node.

// Copied from shepherdr-chat's composer.js (each entry installs on its own): prefix > word start > substring >
// subsequence, shorter names first within a tier; 0 is no match.
export function rank(name, q) {
  if (!q) return 1;
  const n = name.toLowerCase();
  q = q.toLowerCase();
  if (n.startsWith(q)) return 4 - n.length / 1000;
  if (n.split(/[-:_/ ]/).some((w) => w.startsWith(q))) return 3 - n.length / 1000;
  if (n.includes(q)) return 2 - n.length / 1000;
  let i = 0;
  for (const ch of n) if (ch === q[i]) i++;
  return i === q.length ? 1 - n.length / 1000 : 0;
}

const KIND_ORDER = { agent: 0, task: 1, pr: 2, space: 3 };

// Items ({ kind, fields: [text], at }) matching q, best first, at most `max`. An item scores its best field's tier
// (rank's whole part: a longer title doesn't lose to a shorter one of another kind); ties go by kind, then newest.
export function search(items, q, max = 50) {
  q = q.trim();
  const scored = [];
  for (const item of items) {
    let best = 0;
    for (const f of item.fields) if (f) best = Math.max(best, rank(f, q));
    if (best > 0) scored.push({ item, tier: Math.ceil(best) });
  }
  scored.sort((a, b) => b.tier - a.tier || KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind] || (b.item.at ?? 0) - (a.item.at ?? 0));
  return scored.slice(0, max).map((s) => s.item);
}
