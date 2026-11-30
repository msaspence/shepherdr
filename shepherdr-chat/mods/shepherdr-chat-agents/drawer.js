// Local edit: the sidebar drawer. On the collapsed rail, hovering opens the full sidebar over the
// window (shepherdr-chat-agents opens it); the drawer's copies (props.peek) report hover so leaving closes it.
// Copied into each sidebar mod's folder (a mod imports only its own files): keep the copies the same.
import { div } from "gpui-kit";
import { props, run, shared, theme } from "herdr";

// Drawer copies slide in: an absolute panel laid out a sidebar's width to the left, then (after its
// first layout: on_size_change) moved to 0, a change `transition("left")` animates. (A relative offset
// doesn't move anything here, and a timer raced the first paint.) The panel carries its own
// background (the drawer window has none). Keyed by props (overlay id included): one key per open.
const slid = new Set();

export function drawerHover(el, narrow) {
  const p = props() ?? {};
  const peek = Boolean(p.peek);
  const hover = (h) => (peek ? run(`shepherdr-chat-agents.drawer:${h ? "in" : "out"}`) : h && narrow() && run("shepherdr-chat-agents.drawer:rail"));
  if (!peek) return div().id("drawer-hover").size_full().on_hover(hover).child(el);
  const key = JSON.stringify(p);
  const t = theme();
  // Closing (shepherdr-chat-agents sets sidebar.drawer.closing to this drawer's overlay): slide back out.
  const out = shared("sidebar.drawer.closing") === p.overlay;
  return div().id("drawer-hover").relative().size_full().on_hover(hover)
    // A window overlay drags on any press its mod doesn't stop.
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(div().id("drawer-slide").absolute().top(0).w_full().h_full()
      .left(slid.has(key) && !out ? 0 : -(shared("sidebar.width") ?? 268))
      .transition("left", out ? { duration: 160, easing: "ease-in" } : { duration: 200, easing: "ease-out" })
      .on_size_change((_size, cx) => { if (!slid.has(key)) cx.timer.after(0, (cx) => { slid.add(key); cx.notify(); }); })
      .bg(t.chrome).border_r(1).border_color(t.border)
      .child(el));
}
