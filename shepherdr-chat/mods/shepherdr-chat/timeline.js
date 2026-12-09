// The timeline's own scroller. Only the rows on screen (plus some margin)
// are built, as ordinary elements, so cards can have their own click and
// hover handlers (rows of the app's virtual lists can't). Each row's height
// is measured with on_size_change once drawn; unmeasured rows use an
// estimate. While sticky, the last row's bottom is pinned to the viewport's
// bottom (absolute bottom 0), so a growing streamed answer needs no second
// layout pass. Scrolling up unsticks; reaching the bottom sticks again.
// A new row is drawn in the frame that makes room for it, with no fade: the
// rows above move at once, so a fade would show a blank hole first (#16).
//
// Every height and offset here is in layout px, the unit top() and bottom()
// take. What the window reports (on_size_change, a wheel's delta) is in window
// pt, layout px × the UI zoom: `scale()` (the mod's, util.js uiScale) converts
// each one where it's read (#28). A row's height in layout px doesn't change
// with the zoom (its text sizes are layout px), so a stored height stays right
// across a zoom change; the viewport's doesn't, so viewH is derived from its
// reported height at the current scale.

import { div } from "gpui-kit";
import { v_flex } from "gpui-base";

const OVERSCAN = 400;
const EST = { user: 80, assistant: 120, thinking: 34, tool: 44, notice: 32, custom: 56, group: 40, footer: 32, activity: 38, pad: 34 };

export class Timeline {
  // scale(): window pt per layout px, read when a size or a wheel event comes in.
  constructor(id, scale) {
    this.id = id;
    this.scale = scale;
    this.heights = new Map();
    this.offsets = new Map();
    this.sticky = true;
    this.top = 0;
    this.total = 0;
    this.shown = [];
    this.viewPt = 0; // the viewport's height as reported (window pt)
    this.anchor = null; // history went in front: {rows: [{id, dy}] on screen then, laid: `laid` then}
    this.laid = null; // the last view()'s layout: {items, offs (layout px)}
    this.heightsSeen = null; // debug only (trace()): row id → [[ms, height]…], the heights it was measured at
  }

  get viewH() {
    return this.viewPt / this.scale();
  }

  h(r) {
    return this.heights.get(r.id) ?? EST[r.kind === "item" ? r.item.kind : r.kind] ?? 60;
  }

  scrollBy(dy) {
    if (this.sticky && dy > 0) {
      this.sticky = false;
      this.top = Math.max(0, this.total - this.viewH);
    }
    if (this.sticky) return;
    this.top -= dy;
    if (this.top < 0) this.top = 0;
    if (this.top >= this.total - this.viewH - 2) this.sticky = true;
  }

  // Debug: the rows built, in order, each with its y in the viewport (layout px).
  rowsAt() {
    return [...this.offsets].map(([id, o]) => ({ id, y: Math.round(o - this.top) }));
  }

  trace(debug) {
    this.heightsSeen = debug.trace();
  }

  // A resize rewraps every row each frame. The layout follows by itself (rows are anchored), so their new
  // heights are bookkeeping until it holds still: one render then, not one per frame.
  settle(cx) {
    const at = (this.settleAt = Date.now());
    cx.timer.after(150, (cx) => { if (this.settleAt === at) cx.notify(); });
  }

  // A wheel (or its momentum) moved lately: the content is sliding under the pointer.
  scrolling() {
    return Date.now() - (this.wheelAt ?? 0) < 150;
  }

  settling() {
    return Date.now() - (this.settleAt ?? 0) < 150;
  }

  toBottom() {
    this.sticky = true;
  }

  // Items were put in front (history): keep what's on screen where it is. The
  // next view() finds one of the rows shown now and puts it back at the same
  // y. (The items themselves don't say how much room they take: tools and
  // thinking fold into groups, and some items draw nothing.) When none of them
  // is left (all regrouped), top moves by as much as the first row that was
  // there before did: the estimated height of the new rows in front of it.
  prepended() {
    if (this.sticky) return;
    this.anchor = { rows: this.shown.map((id) => ({ id, dy: (this.offsets.get(id) ?? 0) - this.top })), laid: this.laid };
  }

  // The view's top after a prepend, laid out at `offs` now (null: leave it).
  anchored(items, offs) {
    const index = new Map(items.map((it, i) => [it.id, i]));
    const kept = this.anchor.rows.find((x) => index.has(x.id));
    if (kept) return offs[index.get(kept.id)] - kept.dy;
    const was = this.anchor.laid;
    if (!was) return null;
    const before = new Map(was.items.map((it, i) => [it.id, i]));
    const i = items.findIndex((it) => before.has(it.id));
    return i < 0 ? null : this.top + offs[i] - was.offs[before.get(items[i].id)];
  }

  // items: the rows (rows.js); row(r): its element; onNearTop(): page older
  // items; thumb: the scrollbar's color (drawn at the pane's edge while scrolled up).
  view(items, row, { onNearTop, thumb, onWheel } = {}) {
    let total = 0;
    const offs = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      offs[i] = total;
      total += this.h(items[i]);
    }
    this.total = total;
    if (this.anchor) {
      const top = this.sticky ? null : this.anchored(items, offs);
      if (top != null) this.top = top;
      this.anchor = null;
    }
    this.laid = { items, offs };
    const rows = [];
    let place;
    let split = 0; // scrolled: rows[0..split) sit above the anchor (the first row on screen)
    if (this.sticky || total <= this.viewH) {
      let used = 0;
      let i = items.length - 1;
      while (i >= 0 && used < this.viewH + OVERSCAN) used += this.h(items[i--]);
      for (let k = i + 1; k < items.length; k++) rows.push(k);
      this.top = Math.max(0, total - this.viewH);
      place = (e) => (total <= this.viewH ? e.top(0) : e.bottom(0));
    } else {
      this.top = Math.max(0, Math.min(this.top, total - this.viewH));
      let i = 0;
      while (i < items.length && offs[i] + this.h(items[i]) < this.top - OVERSCAN) i++;
      const first = i < items.length ? offs[i] : 0;
      while (i < items.length && offs[i] < this.top + this.viewH + OVERSCAN) rows.push(i++);
      // The first row on screen is the anchor: the rows above it hang from its top (absolute bottom 0 in a
      // 0 px box) and the rest stack below it. A width change rewraps rows above the view; they grow upward
      // in the same frame instead of pushing the screen down until the next render puts top right.
      let a = rows.findIndex((k) => offs[k] + this.h(items[k]) > this.top);
      if (a < 0) a = rows.length;
      split = a;
      this.anchorOff = a < rows.length ? offs[rows[a]] : first;
      place = null;
    }
    this.offsets = new Map(rows.map((i) => [items[i].id, offs[i]]));
    this.shown = rows.map((i) => items[i].id);
    if (this.top < 300 && onNearTop && !this.sticky) onNearTop();
    else if (this.sticky && total < this.viewH && onNearTop) onNearTop();
    const measured = (it) => div().id(`row-${it.id}`).w_full()
      .child(row(it)).on_size_change((s, cx) => {
      const h = s.height / this.scale();
      const old = this.heights.get(it.id);
      if (old !== undefined && Math.abs(old - h) < 0.01) return;
      const was = this.h(it); // the height it was laid out with: its last measure, else the estimate
      this.heights.set(it.id, h);
      // total too, not only at the next view(): a wheel in between compares top with it (scrollBy), and a stale
      // total re-stuck the view to the bottom or let it go far from it.
      this.total += h - was;
      this.heightsSeen?.add(it.id, Math.round(h));
      // A row above the viewport changed size: keep the view still. The rows
      // after it move by as much, so their offsets (a prepend's anchor) do too.
      const off = this.offsets.get(it.id);
      if (!this.sticky && off !== undefined && off < (this.anchorOff ?? this.top)) {
        this.top += h - was;
        this.anchorOff += h - was;
        for (const [id, o] of this.offsets) if (o > off) this.offsets.set(id, o + h - was);
      }
      // Sticky, a known row growing needs no redraw: it's pinned to the bottom.
      if (old !== undefined && this.settling()) this.settle(cx);
      else if (!this.sticky || old === undefined) cx.notify();
    });
    return div().id(this.id).relative().flex_1().min_h(0).w_full().overflow_hidden()
      .on_size_change((s, cx) => {
        if (s.height === this.viewPt) return;
        this.viewPt = s.height;
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        this.wheelAt = Date.now();
        onWheel?.(cx);
        const before = [this.top, this.sticky];
        this.scrollBy(e.delta.y / this.scale()); // window pt: the content follows the finger
        if (before[0] !== this.top || before[1] !== this.sticky) cx.notify();
      })
      .children(place ? [place(v_flex().absolute().left(0).right(0)).children(rows.map((i) => measured(items[i])))] : [
        div().absolute().left(0).right(0).h(0).top(this.anchorOff - this.top)
          .child(v_flex().absolute().left(0).right(0).bottom(0).children(rows.slice(0, split).map((i) => measured(items[i])))),
        v_flex().absolute().left(0).right(0).top(this.anchorOff - this.top).children(rows.slice(split).map((i) => measured(items[i]))),
      ])
      .when(!this.sticky && total > this.viewH && Boolean(thumb), (e) => {
        const h = Math.max(28, (this.viewH * this.viewH) / total);
        const y = ((this.viewH - h) * this.top) / Math.max(1, total - this.viewH);
        return e.child(div().absolute().right(3).top(y).w(5).h(h).rounded(3).bg(thumb));
      });
  }
}
