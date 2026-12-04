// Moves a comment's lines with its file's edits. A comment keeps a copy of its lines and CTX lines either side
// (`anchor`: { before, lines, after }). When the file changes, the copy is found again: the lines that are still the
// same vote for where it went, then the copy is lined up against that part of the file (a line diff, LCS), so lines
// added, removed or edited inside the comment's span stretch or shrink it rather than lose it. The anchor is then
// taken again from the file, so the next edit is compared with this one. Lost (the lines and their context all
// gone): `outdated`, kept where it was.
export const CTX = 3;

const norm = (s) => s.trim().replace(/\s+/g, " ");

export const takeAnchor = (lines, start, end) => ({
  before: lines.slice(Math.max(0, start - 1 - CTX), start - 1),
  lines: lines.slice(start - 1, end),
  after: lines.slice(end, end + CTX),
});

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// `c`: { start, end, anchor? } (1-based lines); `lines`: the file now. Returns the fields that changed, or null.
export function relocate(c, lines) {
  if (c.start == null) return null;
  if (!c.anchor) return c.end <= lines.length ? { anchor: takeAnchor(lines, c.start, c.end) } : null; // first sight
  const { before, lines: body, after } = c.anchor;
  if (same(takeAnchor(lines, c.start, c.end).lines, body)) {
    const now = takeAnchor(lines, c.start, c.end); // the comment's lines are put: only refresh moved context
    return same(now.before, before) && same(now.after, after) && !c.outdated ? null : { anchor: now, outdated: false };
  }
  const A = [...before, ...body, ...after].map(norm), s0 = before.length, e0 = s0 + body.length - 1;
  const B = lines.map(norm);

  // Where the copy's first line would be now (`off`, 0-based): each distinctive line found votes; nearest wins a tie.
  const at = new Map();
  B.forEach((l, i) => { if (l.length > 2) (at.get(l) ?? at.set(l, []).get(l)).push(i); });
  const votes = new Map();
  A.forEach((l, k) => { for (const i of at.get(l) ?? []) votes.set(i - k, (votes.get(i - k) ?? 0) + 1); });
  const was = c.start - 1 - s0;
  let off = null, best = 0;
  for (const [o, v] of votes) if (v > best || (v === best && Math.abs(o - was) < Math.abs(off - was))) { off = o; best = v; }
  if (off == null) return c.outdated ? null : { outdated: true };

  // Line the copy up with the file around there; slack lets lines added inside it fit.
  const slack = A.length + 20, w0 = Math.max(0, off - slack), W = B.slice(w0, Math.min(B.length, off + A.length + slack));
  const n = A.length, m = W.length, L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    L[i][j] = A[i] === W[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const to = new Array(n).fill(-1); // copy line -> file line (0-based), or -1: edited or gone
  for (let i = 0, j = 0; i < n && j < m;) {
    if (A[i] === W[j]) { to[i++] = w0 + j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
  }

  // The span: from just after the last kept line above it to just before the first kept line below it, tightened
  // to its own kept first/last lines when those survived.
  const prev = to.slice(0, s0).filter((x) => x >= 0).pop(), next = to.slice(e0 + 1).find((x) => x >= 0);
  const inside = to.slice(s0, e0 + 1).filter((x) => x >= 0);
  if (prev == null && next == null && !inside.length) return c.outdated ? null : { outdated: true };
  let s = to[s0] >= 0 ? to[s0] : prev != null ? prev + 1 : inside[0];
  let e = to[e0] >= 0 ? to[e0] : next != null ? next - 1 : inside[inside.length - 1];
  if (s == null) s = e; if (e == null) e = s;
  if (e < s) return c.outdated ? null : { outdated: true }; // its lines were removed outright
  return { start: s + 1, end: e + 1, anchor: takeAnchor(lines, s + 1, e + 1), outdated: false };
}
