// Orthogonal arrow routing around cards. Points and rects are board units ({ x, y } and { x, y, w, h }).

// Whether a polyline keeps out of every rect (grown by `pad`).
export function clear(points, rects, pad = 4) {
  for (let i = 1; i < points.length; i++) {
    const [p, q] = [points[i - 1], points[i]];
    const x0 = Math.min(p.x, q.x), x1 = Math.max(p.x, q.x), y0 = Math.min(p.y, q.y), y1 = Math.max(p.y, q.y);
    if (rects.some((r) => x0 < r.x + r.w + pad && x1 > r.x - pad && y0 < r.y + r.h + pad && y1 > r.y - pad)) return false;
  }
  return true;
}

// The path from card A to card B around the rects, on the grid of their padded edges: fewest bends, then shortest.
// It leaves A and enters B by whichever sides make that route, of those whose stubs are free. Null when boxed in.
// Dijkstra over every grid crossing: fine for the few dozen cards near an arrow, a sparser visibility graph if boards get huge.
const MOVES = [[1, 0], [-1, 0], [0, 1], [0, -1]]; // right, left, down, up
const GAP = 8; // parallel arrows closer than this read as one on top of the other
// Each side's midpoint and the way out of the card through it.
const sides = (r) => [
  { x: r.x + r.w, y: r.y + r.h / 2, d: 0 }, { x: r.x, y: r.y + r.h / 2, d: 1 },
  { x: r.x + r.w / 2, y: r.y + r.h, d: 2 }, { x: r.x + r.w / 2, y: r.y, d: 3 },
];
// Routed around only the rects the path runs into, added as it hits them: every rect's edges are places to turn,
// so a card nowhere near the arrow would otherwise sway it (dragging one past flipped arrows between two routes).
// `lines` are earlier arrows' segments (segments()): running along one the same way costs `share` a unit (so
// arrows keep apart unless that costs a lot of length or a turn), and running along one the other way is refused.
export function route(A, B, rects, pad = 16, bend = 60, lines = [], share = 1) {
  const near = [];
  for (;;) {
    const p = grid(A, B, near, pad, bend, lines, share);
    const hit = p && rects.filter((r) => !near.includes(r) && !clear(p, [r], pad - 0.5));
    if (!hit?.length) return p;
    near.push(...hit);
  }
}

// An orthogonal polyline as segments: d is its way (MOVES), c the fixed coordinate, lo..hi the span along it.
export function segments(pts, id) {
  const out = [];
  for (let k = 1; k < pts.length; k++) {
    const [p, q] = [pts[k - 1], pts[k]];
    if (p.y === q.y && p.x !== q.x) out.push({ id, d: q.x > p.x ? 0 : 1, c: p.y, lo: Math.min(p.x, q.x), hi: Math.max(p.x, q.x) });
    else if (p.x === q.x && p.y !== q.y) out.push({ id, d: q.y > p.y ? 2 : 3, c: p.x, lo: Math.min(p.y, q.y), hi: Math.max(p.y, q.y) });
  }
  return out;
}

// Where a path joins an earlier one (`lines`) and runs on with it the same way: { x, y, d } for a head with its tip
// there, on the one of the two that comes in from the side (turning onto the shared run), pointing its way in.
// Not where both leave the same side together, nor at a corner both turn together.
export function joins(pts, lines) {
  const out = [], segs = segments(pts);
  let prev = []; // ids still alongside at the end of the last segment
  segs.forEach((s, k) => {
    const fwd = s.d === 0 || s.d === 2, start = fwd ? s.lo : s.hi, end = fwd ? s.hi : s.lo, now = [];
    for (const l of lines) {
      if (l.d !== s.d || l.c !== s.c) continue;
      const lo = Math.max(s.lo, l.lo), hi = Math.min(s.hi, l.hi);
      if (hi - lo <= 1e-6) continue;
      const from = fwd ? lo : hi, to = fwd ? hi : lo;
      if (to === end) now.push(l.id);
      if (from === start && (k === 0 || prev.includes(l.id))) continue;
      const p = s.d < 2 ? { x: from, y: s.c } : { x: s.c, y: from };
      // This path turns here (its last segment comes in from the side), or runs straight on and the earlier one
      // turns here (its segment ending here comes in from the side).
      const side = from === start ? segs[k - 1] : lines.find((m) => m.id === l.id && (m.d < 2) !== (s.d < 2)
        && m.c === (m.d < 2 ? p.y : p.x) && (m.d % 2 ? m.lo : m.hi) === (m.d < 2 ? p.x : p.y));
      if (!out.some((o) => o.x === p.x && o.y === p.y)) out.push({ ...p, d: (side ?? s).d });
    }
    prev = now;
  });
  return out;
}

function grid(A, B, rects, pad, bend, lines, share) {
  const boxes = [A, B, ...rects].map((r) => ({ x0: r.x - pad, y0: r.y - pad, x1: r.x + r.w + pad, y1: r.y + r.h + pad }));
  const blocked = (x, y) => boxes.some((o) => x > o.x0 && x < o.x1 && y > o.y0 && y < o.y1);
  // Earlier arrows by orientation and band of GAP, so a step looks up only those on or beside its own line.
  const index = new Map(), band = (o, c) => `${o}:${Math.floor(c / GAP)}`;
  for (const l of lines) index.set(band(l.d >> 1, l.c), [...(index.get(band(l.d >> 1, l.c)) ?? []), l]);
  // How far a run from (x0, y0) to (x1, y1), heading d, goes along earlier arrows: `same` counts any within GAP
  // (one a few px off reads as on top), `against` only one the other way on the very line.
  const along = (x0, y0, x1, y1, d) => {
    const c = d < 2 ? y0 : x0, a = d < 2 ? Math.min(x0, x1) : Math.min(y0, y1), b = d < 2 ? Math.max(x0, x1) : Math.max(y0, y1);
    let same = 0, against = 0;
    for (const k of [-1, 0, 1]) for (const l of index.get(band(d >> 1, c + k * GAP)) ?? []) {
      const o = Math.min(b, l.hi) - Math.max(a, l.lo);
      if (o <= 1e-6 || Math.abs(l.c - c) >= GAP) continue;
      if (l.d === d || l.c !== c) same += o;
      else against += o;
    }
    return { same, against };
  };
  // A stub runs twice the padding out from its side, so the first and last turns keep clear of the card and the
  // head; only the padding where something is closer than that.
  // A stub's end a few px off a card's centre line is moved onto it, as a turn there would be a tiny jog.
  const cx = [A.x + A.w / 2, B.x + B.w / 2], cy = [A.y + A.h / 2, B.y + B.h / 2];
  const stub = (p) => {
    const at = (n) => {
      let sx = p.x + MOVES[p.d][0] * n, sy = p.y + MOVES[p.d][1] * n;
      if (p.d < 2) sx = cx.find((v) => Math.abs(v - sx) < pad && Math.sign(v - p.x) === MOVES[p.d][0] && Math.abs(v - p.x) >= pad) ?? sx;
      else sy = cy.find((v) => Math.abs(v - sy) < pad && Math.sign(v - p.y) === MOVES[p.d][1] && Math.abs(v - p.y) >= pad) ?? sy;
      return { ...p, sx, sy };
    };
    const far = at(2 * pad), mid = at(1.5 * pad);
    return !blocked(far.sx, far.sy) && !blocked(mid.sx, mid.sy) ? far : at(pad);
  };
  // A side's stub is shut to a path that would run it against an earlier arrow (one arrow in, another out).
  const outs = sides(A).map(stub).filter((p) => !blocked(p.sx, p.sy))
    .map((p) => ({ ...p, ...along(p.x, p.y, p.sx, p.sy, p.d) })).filter((p) => !p.against);
  // Entering B through a side heads the other way to leaving it.
  const ins = sides(B).map(stub).filter((p) => !blocked(p.sx, p.sy)).map((p) => ({ ...p, d: p.d ^ 1 }))
    .map((p) => ({ ...p, ...along(p.sx, p.sy, p.x, p.y, p.d) })).filter((p) => !p.against);
  if (!outs.length || !ins.length) return null;
  const axis = (v) => [...new Set(v)].sort((p, q) => p - q);
  // Halfway between the cards (the middle of their gap, or of their overlap): where a turn looks best.
  const mx = (Math.max(A.x, B.x) + Math.min(A.x + A.w, B.x + B.w)) / 2;
  const my = (Math.max(A.y, B.y) + Math.min(A.y + A.h, B.y + B.h)) / 2;
  const xs = axis([mx, ...[...outs, ...ins].map((p) => p.sx), ...boxes.flatMap((o) => [o.x0, o.x1])]);
  const ys = axis([my, ...[...outs, ...ins].map((p) => p.sy), ...boxes.flatMap((o) => [o.y0, o.y1])]);
  // A turn costs `bend`, plus a little for its distance from halfway, so equal routes turn in the middle.
  // The 1e-4 per direction settles ties the same way whatever else is on the board (an unrelated card's edges add
  // grid lines, which otherwise reorder equal routes and make arrows flicker while it's dragged).
  const turn = (i, j, nd) => bend + 1e-4 * nd + 0.01 * (nd < 2 ? Math.abs(ys[j] - my) : Math.abs(xs[i] - mx));
  // Rounded so a straight run costs the same however many grid lines split it (float sums otherwise differ).
  const q = (c) => Math.round(c * 1e6) / 1e6;
  const X = xs.length, N = X * ys.length * 4;
  const id = (i, j, d) => (j * X + i) * 4 + d;
  const at = (p) => id(xs.indexOf(p.sx), ys.indexOf(p.sy), p.d);
  const dist = new Float64Array(N).fill(Infinity), prev = new Int32Array(N).fill(-1);
  const heap = [];
  const push = (c, n) => {
    heap.push([c, n]);
    for (let k = heap.length - 1; k > 0;) {
      const p = (k - 1) >> 1;
      if (heap[p][0] <= heap[k][0]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      k = p;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      for (let k = 0; ;) {
        const l = 2 * k + 1, r = l + 1;
        let m = k;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        k = m;
      }
    }
    return top;
  };
  for (const p of outs) { const c = 1e-3 * p.d + share * p.same; dist[at(p)] = c; push(c, at(p)); }
  const goal = new Map(ins.map((p) => [at(p), p]));
  const last = (m) => (goal.has(m) ? share * goal.get(m).same : 0); // the final stub's own share
  const stubs = new Set(ins.map((p) => at(p) >> 2));
  let end = -1;
  while (heap.length) {
    const [c, n] = pop();
    if (c > dist[n]) continue;
    if (goal.has(n)) { end = n; break; }
    const d = n % 4, cell = n >> 2, i = cell % X, j = (cell - i) / X;
    for (let nd = 0; nd < 4; nd++) {
      if ((nd ^ 1) === d) continue; // no doubling back
      // Turning in place at one of B's stubs, to head into B.
      if (stubs.has(cell) && nd !== d) {
        const m = id(i, j, nd);
        const cost = q(c + bend + 1e-4 * nd + last(m));
        if (goal.has(m) && cost < dist[m]) { dist[m] = cost; prev[m] = n; push(cost, m); }
      }
      const ni = i + MOVES[nd][0], nj = j + MOVES[nd][1];
      if (ni < 0 || nj < 0 || ni >= X || nj >= ys.length) continue;
      if (blocked((xs[i] + xs[ni]) / 2, (ys[j] + ys[nj]) / 2)) continue;
      const { same, against } = along(xs[i], ys[j], xs[ni], ys[nj], nd);
      if (against) continue;
      const m = id(ni, nj, nd), cost = q(c + Math.abs(xs[ni] - xs[i]) + Math.abs(ys[nj] - ys[j]) + share * same + last(m) + (nd === d ? 0 : turn(i, j, nd)));
      if (cost < dist[m]) { dist[m] = cost; prev[m] = n; push(cost, m); }
    }
  }
  if (end < 0) return null;
  const t = goal.get(end);
  const pts = [t];
  let first = end;
  for (let n = end; n >= 0; n = prev[n]) {
    const cell = n >> 2, i = cell % X;
    pts.push({ x: xs[i], y: ys[(cell - i) / X] });
    first = n;
  }
  pts.push(outs.find((p) => at(p) === first));
  pts.reverse();
  // Only the corners: repeats out first, then points a line runs straight through.
  const xy = pts.map(({ x, y }) => ({ x, y })).filter((p, k, all) => k === 0 || p.x !== all[k - 1].x || p.y !== all[k - 1].y);
  const out = [];
  for (const p of xy) {
    const [q, r] = out.slice(-2).reverse();
    if (q && r && ((r.x === q.x && q.x === p.x) || (r.y === q.y && q.y === p.y))) out.pop();
    out.push(p);
  }
  return out;
}

// node route.js: a card between two others gets gone around, and a neighbour hugging a side is left by another.
if (typeof process !== "undefined" && import.meta.url === `file://${process.argv?.[1]}`) {
  const card = (x, y) => ({ x, y, w: 100, h: 60 });
  const wall = [{ x: 200, y: -100, w: 100, h: 300 }];
  const p = route(card(-100, 20), card(500, 20), wall);
  if (!p || !clear(p, wall, 15)) throw new Error(`route is wrong: ${JSON.stringify(p)}`);
  // A blocks C, its left neighbour 24 away; B is below-left: out of A's bottom, one bend, into B's right.
  const q = route(card(0, 0), card(-300, 300), [card(-124, 0)]);
  if (!q || q.length !== 3 || q[0].y !== 60 || q[2].x !== -200) throw new Error(`route is wrong: ${JSON.stringify(q)}`);
  if (route(card(0, 0), card(300, 0), []).length !== 2) throw new Error("a straight route has bends");
  if (route(card(0, 0), card(10, 300), []).length !== 4) throw new Error("a card below isn't joined bottom to top");
  const z = route(card(0, 0), card(400, 40), []);
  if (z.length !== 4 || z[1].x !== 250) throw new Error(`a Z route doesn't turn halfway: ${JSON.stringify(z)}`);
  // Every route stays orthogonal, wherever B sits on a snapped grid around A.
  for (let x = -600; x <= 600; x += 40) for (let y = -400; y <= 400; y += 40) {
    const r = route(card(0, 0), card(x, y), [card(200, 100), card(-150, -200)]);
    if (r?.some((p, k) => k && p.x !== r[k - 1].x && p.y !== r[k - 1].y)) throw new Error(`diagonal at ${x},${y}: ${JSON.stringify(r)}`);
  }
  // A card far away doesn't change a route (its grid lines used to flip ties, so arrows flickered as it was dragged).
  const h = (x, y, hh) => ({ x, y, w: 100, h: hh });
  for (let bx = -500; bx <= 500; bx += 50) for (let by = -400; by <= 400; by += 50) {
    const A = h(0, 0, 60.37), B = h(bx, by, 83.13), w = [h(150, 120, 71.9)], base = JSON.stringify(route(A, B, w));
    for (let ux = -700; ux <= 700; ux += 111) if (JSON.stringify(route(A, B, [...w, h(ux, 900, 64.2)])) !== base) throw new Error(`a far card moves the route to ${bx},${by}`);
  }
  // Stubs run 2 * pad out, so a turn keeps clear of the card: the Z's legs, and a jog into a side.
  const j = route(card(0, 0), card(-300, 300), []);
  if (Math.abs(j[1].y - j[0].y) < 32 && Math.abs(j[1].x - j[0].x) < 32) throw new Error(`turn hugs the card: ${JSON.stringify(j)}`);
  // An arrow the other way along an earlier one's line is refused; the same way it's allowed but avoided.
  const a1 = route(card(0, 0), card(400, 0), []), lines = segments(a1, 1);
  const back = route(card(400, 200), card(0, 200), [], 16, 60, segments(route(card(0, 200), card(400, 200), []), 1));
  for (const s of segments(back)) if (segments(route(card(0, 200), card(400, 200), [])).some((l) => l.c === s.c && l.d !== s.d && Math.min(l.hi, s.hi) > Math.max(l.lo, s.lo))) throw new Error("opposite arrows overlap");
  // Two blockers of one card: the second keeps off the first's line where it can.
  const b2 = route(card(0, 200), card(400, 0), [], 16, 60, lines);
  if (segments(b2).some((s) => lines.some((l) => l.c === s.c && l.d === s.d && Math.min(l.hi, s.hi) > Math.max(l.lo, s.lo)))) throw new Error(`shares a line it could avoid: ${JSON.stringify(b2)}`);
  // Joining: a head where a path comes onto an earlier one, none where both leave together.
  const jn = joins([{ x: 100, y: -100 }, { x: 100, y: 0 }, { x: 300, y: 0 }], [{ id: 1, d: 0, c: 0, lo: 0, hi: 300 }]);
  if (jn.length !== 1 || jn[0].x !== 100 || jn[0].d !== 2) throw new Error(`join is wrong: ${JSON.stringify(jn)}`);
  // Running straight on where the earlier one turns in from the right: the head is on the earlier one, pointing left.
  const st = joins([{ x: 100, y: -200 }, { x: 100, y: 200 }], [{ id: 1, d: 1, c: 0, lo: 100, hi: 300 }, { id: 1, d: 2, c: 100, lo: 0, hi: 200 }]);
  if (st.length !== 1 || st[0].y !== 0 || st[0].d !== 1) throw new Error(`straight join is wrong: ${JSON.stringify(st)}`);
  if (joins([{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 50 }], [{ id: 1, d: 0, c: 0, lo: 0, hi: 300 }]).length) throw new Error("a fork gets a join head");
  console.log("ok", JSON.stringify(q));
}
