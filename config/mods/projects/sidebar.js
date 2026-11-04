// The projects sidebar. Open projects come first, each with its tabs and their
// agents' state under it (no separate agents list); the rest follow by group as
// dense rows, pinned ones first. A search field filters everything; Enter opens
// the first match. Open projects, their tabs (within their space), saved
// projects (within their group) and whole groups reorder by dragging: the held
// one lifts and follows the pointer, the others spring out of its way, and on
// release it lands with a little overshoot. Pins stay on top. An open project's
// tabs fold away under its row.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, agents, layout, theme, openOverlay, pickFolder, watchFolder, run, notify, setAgentOrder } from "herdr";
import { DIR, COLORS, UNGROUPED, loadProjects, updateProjects, match, open, newId, base } from "./store.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
// The sidebar's rail goes by its width, as in the shipped sidebar mods.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const URGENCY = ["blocked", "done", "working", "idle"];
const worst = (list) => URGENCY.find((st) => list.some((x) => x.status === st)) ?? null;
const STATE = ["blocked", "working", "done"];
// One state for a project: its spaces' and tabs' statuses, blocked > working > done, else null (idle).
const pstate = (opened) => {
  const all = opened.flatMap((s) => [s.status, ...(s.tabs ?? []).map((c) => c.status)]);
  return STATE.find((st) => all.includes(st)) ?? null;
};
const OPEN = "__open";

const ROW = 28, HEAD = 28, OPEN_HEAD = 28, TAB = 26;
const MONO = "JetBrains Mono";
const SETTLE = { response: 230, damping: 1 };   // making way
const FOLLOW = { response: 60, damping: 1 };    // the held one, under the pointer
const LAND = { response: 420, damping: 0.55 };  // dropped: settles with a little overshoot
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Where a held item of height h, its top now at y, goes among the others: past
// each one whose middle its own middle has crossed.
function slot(others, y, h) {
  let top = 0, k = 0;
  for (const o of others) { if (top + o.h / 2 < y + h / 2) k++; top += o.h; }
  return k;
}

// The items in the order a live drag shows them.
function arrange(items, d) {
  if (!d || !items.some((x) => x.id === d.id)) return items;
  const out = items.filter((x) => x.id !== d.id);
  out.splice(d.at, 0, items.find((x) => x.id === d.id));
  return out;
}

// Puts `ids` in this order, keeping the slots the list had them in.
function reorder(list, ids, key = (x) => x) {
  const at = ids.map((id) => list.findIndex((x) => key(x) === id)).filter((i) => i >= 0).sort((a, b) => a - b);
  const items = ids.map((id) => list.find((x) => key(x) === id)).filter(Boolean);
  at.forEach((i, n) => { list[i] = items[n]; });
}

export class Sidebar {
  init(cx) {
    this.data = { groups: [], projects: [] };
    this.loaded = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]"));
    this.foldedOpen = new Set(JSON.parse(localStorage.getItem("folded-open") ?? "[]"));
    try { this.onlyLive = localStorage.getItem("only-live") === "1"; } catch { this.onlyLive = false; }
    this.pending = null;
    this.hovered = null;
    this.drag = null;
    this.landing = null;
    this.suppress = 0;
    this.query = "";
    this.search = InputState.new({ placeholder: "搜尋專案" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value().trim().toLowerCase(); cx.notify(); });
    this.search.on("submit", () => { const first = this.matches?.[0]; if (first) open(first.p, first.opened[0]); });
    this.reload(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        try { await watchFolder(DIR()); } catch { return; }
        this.data = await loadProjects();
        cx.notify();
      }
    });
  }

  reload(cx) {
    cx.spawn(async (cx) => { this.data = await loadProjects(); this.loaded = true; cx.notify(); });
  }

  save(change, cx) {
    cx.spawn(async (cx) => {
      try { this.data = await updateProjects(change); } catch (e) { notify({ title: "無法儲存專案", body: String(e.message ?? e), level: "error" }); }
      cx.notify();
    });
  }

  add() {
    openOverlay({ mod: "projects", kind: "dialog", width: 460, height: 360, props: { view: "add" } });
  }

  toggle(name, cx) {
    this.folded.has(name) ? this.folded.delete(name) : this.folded.add(name);
    localStorage.setItem("folded", JSON.stringify([...this.folded]));
    cx.notify();
  }

  toggleOpen(key, cx) {
    this.foldedOpen.has(key) ? this.foldedOpen.delete(key) : this.foldedOpen.add(key);
    localStorage.setItem("folded-open", JSON.stringify([...this.foldedOpen]));
    cx.notify();
  }

  menu(target) {
    openOverlay({ mod: "projects", kind: "popup", width: 236, height: 480, props: { view: "menu", ...target } });
  }

  launcher(project, space) {
    openOverlay({ mod: "projects", kind: "popup", width: 300, height: 440, props: { view: "launcher", project: project?.id, space: space?.id } });
  }

  hover(key) {
    return (h, cx) => {
      const next = h ? key : this.hovered === key ? null : this.hovered;
      if (next !== this.hovered) { this.hovered = next; cx.notify(); }
    };
  }

  // ---- dragging ----

  // items: [{id, h}] in shown order; lo/hi: the slots this one may take.
  press(kind, id, items, top0, e, lo = 0, hi = items.length - 1) {
    const from = items.findIndex((x) => x.id === id);
    this.drag = { kind, id, items, from, at: from, lo, hi, top0, h: items[from].h, y: e.position.y, dy: 0, active: false };
  }

  move(e, cx) {
    const d = this.drag;
    if (!d) return;
    d.dy = e.position.y - d.y;
    if (!d.active && Math.abs(d.dy) < 4) return;
    d.active = true;
    const others = d.items.filter((x) => x.id !== d.id);
    const total = d.items.reduce((n, x) => n + x.h, 0);
    d.top = clamp(d.top0 + d.dy, 0, total - d.h);
    d.at = clamp(slot(others, d.top, d.h), d.lo, d.hi);
    cx.notify();
  }

  drop(cx) {
    const d = this.drag;
    this.drag = null;
    if (!d?.active) return;
    this.suppress = Date.now() + 250;
    this.landing = { id: d.id, until: Date.now() + 900 };
    if (d.at !== d.from && d.kind === "tab") {
      const ids = arrange(d.items, d).map((x) => x.id);
      const mine = d.items.find((x) => x.id === d.id);
      const index = ids.filter((id) => d.items.find((x) => x.id === id).space === mine.space).indexOf(d.id) + 1;
      // Until Herdr's own order catches up, show the dropped one.
      this.pending = { ids, until: Date.now() + 1500 };
      run("tab.move", { id: d.id, index });
    } else if (d.at !== d.from) {
      const ids = arrange(d.items, d).map((x) => x.id);
      const change = d.kind === "group"
        ? (data) => {
          const known = [...data.groups, ...ids.filter((g) => !data.groups.includes(g))];
          reorder(known, ids);
          data.groups = known;
        }
        : d.kind === "open"
          ? (data) => reorder(data.projects, ids.map((id) => d.items.find((x) => x.id === id).pid), (x) => x.id)
          : (data) => reorder(data.projects, ids, (x) => x.id);
      change(this.data);
      this.save(change, cx);
    }
    cx.notify();
  }

  // The spring a dragged list's item moves by.
  motion(id) {
    if (this.drag?.active && this.drag.id === id) return FOLLOW;
    if (this.landing?.id === id && Date.now() < this.landing.until) return LAND;
    return SETTLE;
  }

  lifted(el, t, rounded) {
    return el.bg(t.raised).border_1().border_color(t.input).rounded(rounded).shadow_lg();
  }

  // ---- pieces ----

  // Status dot: working = solid ember, waiting = warn, idle = hollow (only when `idle`).
  mark(status, t, idle = false) {
    if (status === "working") return div().size(6).flex_none().rounded_full().bg(t.working).loop("opacity", { from: 0.25, to: 1, period: 1200 });
    if (status === "done") return div().size(6).flex_none().flex().items_center().justify_center().text_color(t.done ?? t.blocked).child(svg("mods/workspace-chrome/check.svg").size(11).flex_none());
    if (status === "blocked") return div().size(6).flex_none().rounded_full().bg(t.blocked);
    return idle ? div().size(6).flex_none().rounded_full().border_1().border_color(t.dim) : null;
  }

  // The project's colour: a small solid circle, so groups read at a glance.
  // A fixed 14px slot, so a ring never shifts the text: working = ember ring pulsing, blocked / done = steady ring.
  dot(p, t, state) {
    const c = state === "working" ? t.working : state === "blocked" ? t.blocked : t.done ?? t.blocked;
    return div().relative().size(14).flex_none().flex().items_center().justify_center()
      .when(Boolean(state), (el) => el.child(div().absolute().top(0).left(0).size(14).rounded_full().border_2().border_color(c)
        .when(state === "working", (r) => r.loop("opacity", { from: 0.25, to: 1, period: 1200 }))))
      .child(div().size(10).flex_none().rounded_full().bg(p?.color ?? t.dim));
  }

  // What a row's right side says about its state, before the number.
  tag(state, t) {
    if (state === "blocked") return div().flex_none().font_family(MONO).text_size(10).text_color(t.blocked).child("等你");
    if (state === "done") return h_flex().flex_none().gap(3).items_center().text_color(t.done ?? t.blocked)
      .child(svg("mods/workspace-chrome/check.svg").size(11).flex_none())
      .child(div().font_family(MONO).text_size(10).child("完成"));
    return null;
  }

  // The rail's plain letter cell: no colour, just an outlined initial.
  avatar(name, size, lit, outline, t, color) {
    return h_flex().size(size).flex_none().rounded(4).items_center().justify_center()
      .border_1().border_color(color ?? (outline ? t.border : t.input)).font_family(MONO)
      .text_size(size * 0.5).text_color(lit ? t.foreground : t.muted)
      .child([...(name ?? "?")][0]?.toUpperCase() ?? "?");
  }

  // 2px ember line on a selected row's left edge.
  ember(t) {
    return div().absolute().left(-6).top(6).bottom(6).w(2).bg(t.working).rounded_r(2);
  }

  num(n, t, color) {
    return div().flex_none().font_family(MONO).text_size(10.5).text_color(color ?? t.dim).child(String(n).padStart(2, "0"));
  }

  launchButton(key, project, space, t) {
    return div().id(`${key}-launch`).size(20).flex_none().flex().items_center().justify_center().rounded(4).border_1().border_color(t.input)
      .text_color(t.muted).hover((s) => s.text_color(t.foreground).bg(t.input))
      .tooltip("啟動 agent 或終端機")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.launcher(project, space); })
      .child(svg("mods/workspace-chrome/plus.svg").size(12));
  }

  // An open project (or a space no project claims) with its tabs under it,
  // at its computed top. `press` (null: fixed) starts dragging the project.
  openBlock({ p, opened, key, h, tabs }, t, y, held, press, n) {
    const name = p?.name ?? opened[0].name;
    const active = opened.some((s) => s.active);
    const space = opened.find((s) => s.active) ?? opened[0];
    const branch = space.branch && !/^(main|master)$/.test(space.branch) ? space.branch : "";
    const hovered = this.hovered === key && !this.drag?.active;
    const folded = this.foldedOpen.has(key);
    const ps = panes();
    const state = pstate(opened);
    const foldButton = div().id(`${key}-fold`).size(20).flex_none().flex().items_center().justify_center().rounded(4).border_1().border_color(t.input)
      .text_color(t.muted).hover((s) => s.text_color(t.foreground).bg(t.input))
      .tooltip(folded ? "展開分頁" : "收合分頁")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleOpen(key, cx); })
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11));
    const head = h_flex().id(key).absolute().top(0).left(0).right(0).h(OPEN_HEAD).pl(11).pr(8).gap(6).items_center().rounded(4).cursor_pointer()
      .text_color(t.foreground).font_medium()
      .when(active && !held, (el) => el.bg(t.raised)).when(!active && !held, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_hover(this.hover(key))
      .when(Boolean(press), (el) => el.on_mouse_down("left", (e) => press(e)))
      .on_click(() => { if (!this.drag?.active && Date.now() > this.suppress) p ? open(p, space) : run("space.select", { id: space.id }); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.menu(p ? { project: p.id } : { space: space.id }); })
      .when(active, (el) => el.child(this.ember(t)))
      .when(state === "working" && (folded || tabs.length === 0) && !held, (el) => el.child(div().absolute().inset_0().rounded(4).bg(t.working).opacity(0.13)))
      .child(div().absolute().left(-2).top(0).bottom(0).w(12).flex().items_center().justify_center().cursor_grab().text_color(t.dim)
        .when(!(press && (hovered || held)), (el) => el.opacity(0)).child(svg("mods/projects/grip.svg").size(11)))
      .child(this.dot(p, t, state))
      .child(div().flex_shrink(0).max_w(150).truncate().text_size(12.5).child(name))
      .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(10.5).text_color(t.dim).child(branch))
      .when(folded && !hovered && tabs.length > 1, (el) => el.child(div().flex_none().font_family(MONO).text_size(10.5).text_color(t.dim).child(String(tabs.length))))
      .when(hovered && tabs.length > 0, (el) => el.child(foldButton))
      .when(hovered, (el) => el.child(this.launchButton(key, p, space, t)))
      .when(!hovered && Boolean(this.tag(state, t)), (el) => el.child(this.tag(state, t)))
      .when(!hovered && n != null, (el) => el.child(this.num(n, t, state === "working" ? t.working : undefined)));
    // Each tab of each of its spaces: what runs there and how it's doing.
    const d = this.drag?.active && this.drag.kind === "tab" && tabs.some((x) => x.id === this.drag.id) ? this.drag : null;
    let shown = arrange(tabs, d);
    if (!d && this.pending && Date.now() < this.pending.until && tabs.every((x) => this.pending.ids.includes(x.id))) {
      shown = this.pending.ids.map((id) => tabs.find((x) => x.id === id)).filter(Boolean);
    }
    const rows = (folded ? [] : shown).map((it, i) => {
      const { s, c } = it;
      const mine = ps.filter((x) => x.tab === c.id);
      const program = mine.find((x) => x.program?.agent)?.program ?? mine[0]?.program;
      const label = c.named ? c.name : program?.name ?? `分頁 ${c.index}`;
      const on = s.active && c.active;
      const lift = d?.id === c.id;
      const rowKey = `tab-${c.id}`;
      const rowHover = this.hovered === rowKey && !this.drag?.active;
      const peers = tabs.map((x, n) => ({ x, n })).filter(({ x }) => x.space === s.id).map(({ n }) => n);
      const at = tabs.findIndex((x) => x.id === c.id);
      const movable = peers.length > 1;
      const tail = program?.name && program.name !== label ? program.name : mine.length > 1 ? `${mine.length} 格` : "";
      return { lift, el: h_flex().id(rowKey).absolute().left(lift ? -3 : 21).right(lift ? -3 : 0)
        .top(OPEN_HEAD + 2 + (lift ? d.top : i * TAB)).h(TAB)
        .spring("top", this.motion(c.id))
        .pl(lift ? 12 : 10).pr(8).gap(8).items_center().rounded(4).cursor_pointer()
        .text_size(12.5).text_color(on || lift ? t.foreground : t.muted)
        .when(lift, (el) => this.lifted(el, t, 4).cursor_grabbing())
        .when(!lift && on, (el) => el.bg(t.hover)).when(!lift, (el) => el.hover((st) => st.bg(t.hover).text_color(t.foreground)))
        .when(c.status === "working" && !lift, (el) => el.child(div().absolute().inset_0().rounded(4).bg(t.working).opacity(0.13)))
        .on_hover(this.hover(rowKey))
        .when(movable, (el) => el.on_mouse_down("left", (e) => this.press("tab", c.id, tabs, at * TAB, e, peers[0], peers[peers.length - 1])))
        .on_click(() => { if (!this.drag?.active && Date.now() > this.suppress) { run("space.select", { id: s.id }); run("tab.select", { id: c.id }); } })
        .child(div().absolute().left(-1).top(0).bottom(0).w(10).flex().items_center().justify_center().cursor_grab().text_color(t.dim)
          .when(!(movable && (rowHover || lift)), (el) => el.opacity(0)).child(svg("mods/projects/grip.svg").size(10)))
        .child(this.mark(c.status, t, true))
        .child(div().flex_1().min_w(0).truncate().child(label))
        .when(Boolean(tail), (el) => el.child(div().flex_none().max_w(90).truncate().font_family(MONO).text_size(10.5).text_color(t.dim).child(tail))) };
    });
    rows.sort((a, b) => a.lift - b.lift);
    return div().id(`block-${key}`).absolute().left(held ? -3 : 0).right(held ? -3 : 0).top(y).h(h)
      .when(held, (el) => this.lifted(el, t, 6))
      .spring("top", this.motion(p?.id ?? key))
      .when(rows.length > 0, (el) => el.child(div().absolute().left(20).top(OPEN_HEAD + 2).h(rows.length * TAB).w(1).bg(t.border)))
      .child(head).children(rows.map((x) => x.el));
  }

  // The open projects, then the spaces no project claims. Projects drag among
  // themselves (pins first); loose spaces stay at the end.
  // An open project's block: its tabs and its height.
  liveItem({ p, opened }, ps = panes()) {
    const key = p ? `open-${p.id}` : `loose-${opened[0].id}`;
    const all = opened.flatMap((s) => (s.tabs ?? []).map((c) => ({ id: c.id, h: TAB, s, c, space: s.id })));
    // One plain shell says nothing the project row doesn't: no rows then.
    const telling = all.length > 1 || all.some(({ c }) => c.named || c.status || ps.some((x) => x.tab === c.id && !x.program?.shell));
    const tabs = telling ? all : [];
    const rows = this.foldedOpen.has(key) ? 0 : tabs.length;
    return { p, opened, key, id: key, tabs, h: OPEN_HEAD + (rows ? 2 + rows * TAB : 0) + 4 };
  }

  liveBoard(live, t, draggable) {
    const ps = panes();
    const blocks = live.map((x) => this.liveItem(x, ps));
    const d = this.drag?.active && this.drag.kind === "open" ? this.drag : null;
    const movable = blocks.filter((b) => b.p);
    const pinned = movable.filter((b) => b.p.pinned).length;
    const shown = [...arrange(movable, d), ...blocks.filter((b) => !b.p)];
    const els = [];
    let top = 0;
    shown.forEach((b, n) => {
      const held = d?.id === b.key;
      const at = movable.findIndex((x) => x.key === b.key);
      const press = draggable && b.p && movable.length > 1
        ? (e) => this.press("open", b.key, movable.map((x) => ({ id: x.key, h: x.h, pid: x.p.id })), movable.slice(0, at).reduce((n, x) => n + x.h, 0), e,
          b.p.pinned ? 0 : pinned, b.p.pinned ? pinned - 1 : movable.length - 1)
        : null;
      els.push({ held, el: this.openBlock(b, t, held ? d.top : top, held, press, b.p ? n + 1 : null) });
      top += b.h;
    });
    els.sort((a, b) => a.held - b.held);
    return { h: top, el: div().relative().w_full().h(top).flex_none().children(els.map((x) => x.el)) };
  }

  // A saved project with nothing open: one quiet row, with its handle on the
  // left and its place in the group on the right.
  closedRow(p, t, n, opts) {
    const key = `closed-${p.id}`;
    const hovered = this.hovered === key && !this.drag?.active;
    const held = this.drag?.active && this.drag.id === p.id;
    return h_flex().id(key).h(ROW).flex_none().pl(11).pr(8).gap(6).items_center().rounded(4).cursor_pointer()
      .text_color(hovered || held ? t.foreground : t.muted)
      .when(!held, (el) => el.hover((s) => s.bg(t.hover)))
      .when(held, (el) => this.lifted(el, t, 4).cursor_grabbing())
      .on_hover(this.hover(key))
      .when(Boolean(opts), (el) => el.on_mouse_down("left", (e) => opts.press(e)))
      .on_click(() => { if (!this.drag?.active && Date.now() > this.suppress) open(p, null); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.menu({ project: p.id }); })
      .child(div().absolute().left(-2).top(0).bottom(0).w(12).flex().items_center().justify_center().cursor_grab().text_color(t.dim)
        .when(!(opts && (hovered || held)), (el) => el.opacity(0)).child(svg("mods/projects/grip.svg").size(11)))
      .child(div().flex_none().opacity(hovered || held ? 1 : 0.4).child(this.dot(p, t, null)))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(p.name))
      .when(Boolean(p.pinned), (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(11).flex_none().text_color(t.dim)))
      .when(hovered, (el) => el.child(this.launchButton(key, p, null, t)))
      .when(!hovered && n != null, (el) => el.child(this.num(n, t, held ? t.muted : t.dim)));
  }

  // The saved projects by group. Every row and group sits at a computed top,
  // so a drag can move one under the pointer while the rest spring aside.
  board(sections, t) {
    const d = this.drag?.active ? this.drag : null;
    const pp = panes();
    const blocks = sections.map(([g, members]) => {
      const items = members.map((m) => (m.opened.length ? { ...this.liveItem(m, pp), id: m.p?.id ?? `loose-${m.opened[0].id}` } : { id: m.p.id, p: m.p, opened: [], h: ROW }));
      return { id: g, items, h: HEAD + (this.folded.has(g) ? 0 : items.reduce((n, x) => n + x.h, 0)) };
    });
    const movable = blocks.filter((b) => b.id !== UNGROUPED);
    const shown = [...arrange(movable, d?.kind === "group" ? d : null), ...blocks.filter((b) => b.id === UNGROUPED)];
    const els = [];
    let top = 0;
    for (const b of shown) {
      const held = d?.kind === "group" && d.id === b.id;
      els.push({ held, el: this.groupBlock(b, held ? d.top : top, held, movable, top, t) });
      top += b.h;
    }
    // The held one paints last, over the rest.
    els.sort((a, b) => a.held - b.held);
    return div().relative().w_full().h(top).flex_none().children(els.map((x) => x.el));
  }

  groupBlock(b, y, held, movable, settled, t) {
    const g = b.id, all = b.items;
    const liveN = all.filter((x) => x.opened.length).length;
    // Someone in the group is working (an agent, a session): the header's rule breathes, so a
    // folded group still shows it.
    const busy = all.some((x) => x.opened.length && pstate(x.opened) === "working");
    const folded = this.folded.has(g);
    const key = `label-${g}`;
    const draggable = g !== UNGROUPED && movable.length > 1;
    const hovered = this.hovered === key && !this.drag?.active;
    // Saved projects drag among themselves (pins first); spaces no project claims stay at the end.
    const items = all.filter((x) => x.p);
    const d = this.drag?.active && this.drag.kind === "row" && items.some((x) => x.id === this.drag.id) ? this.drag : null;
    const pinned = items.filter((x) => x.p.pinned).length;
    const rows = [];
    if (!folded) {
      let top = 0;
      [...arrange(items, d), ...all.filter((x) => !x.p)].forEach((it, i) => {
        const p = it.p, mine = d?.id === it.id, at = items.findIndex((x) => x.id === it.id);
        const lo = p?.pinned ? 0 : pinned, hi = p?.pinned ? pinned - 1 : items.length - 1;
        const start = (e) => this.press("row", it.id, items, items.slice(0, at).reduce((n, x) => n + x.h, 0), e, lo, hi);
        const ry = HEAD + (mine ? d.top : top);
        if (it.opened.length) {
          rows.push({ held: mine, el: this.openBlock(it, t, ry, mine, p && items.length > 1 ? start : null, i + 1) });
        } else {
          rows.push({ held: mine, el: this.closedRow(p, t, i + 1, items.length > 1 ? { press: start } : null).absolute().left(mine ? -3 : 0).right(mine ? -3 : 0)
            .top(ry).spring("top", this.motion(p.id)) });
        }
        top += it.h;
      });
      rows.sort((a, c) => a.held - c.held);
    }
    const head = h_flex().id(key).absolute().top(0).left(0).right(0).h(HEAD).pt(8).pl(14).pr(8).gap(8).items_center().cursor_pointer()
      .font_family(MONO).text_size(10).font_medium().text_color(held ? t.muted : t.dim).hover((s) => s.text_color(t.muted))
      .on_hover(this.hover(key))
      .when(draggable, (el) => el.on_mouse_down("left", (e) => this.press("group", g, movable.map((x) => ({ id: x.id, h: x.h })), settled, e)))
      .on_click((_e, cx) => { if (!this.drag?.active && Date.now() > this.suppress) this.toggle(g, cx); })
      .child(div().absolute().left(0).top(8).bottom(0).w(12).flex().items_center().justify_center().cursor_grab().text_color(t.dim)
        .when(!(draggable && (hovered || held)), (el) => el.opacity(0)).child(svg("mods/projects/grip.svg").size(11)))
      .child(div().flex_none().max_w(140).truncate().child(g.toUpperCase()))
      .child(div().flex_1().h(1).bg(busy ? t.working : t.border).when(busy, (el) => el.loop("opacity", { from: 0.2, to: 0.85, period: 1600 })))
      .when(busy, (el) => el.child(div().size(5).flex_none().rounded_full().bg(t.working).loop("opacity", { from: 0.3, to: 1, period: 1600 })))
      .child(div().flex_none().child(liveN && liveN < all.length ? `${liveN}/${all.length}` : String(all.length)))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none());
    return div().id(`group-${g}`).absolute().left(held ? -3 : 0).right(held ? -3 : 0).top(y).h(b.h)
      .when(held, (el) => this.lifted(el, t, 6))
      .spring("top", this.motion(g))
      .child(head)
      .children(rows.map((x) => x.el));
  }

  label(name, count, t, foldable = true) {
    const folded = foldable && this.folded.has(name);
    return h_flex().id(`label-${name}`).h(HEAD).pt(8).flex_none().pl(14).pr(8).gap(8).items_center().cursor_pointer()
      .font_family(MONO).text_size(10).font_medium().text_color(t.dim).hover((s) => s.text_color(t.muted))
      .on_click((_e, cx) => foldable && this.toggle(name, cx))
      .child(div().flex_none().max_w(140).truncate().child(name.toUpperCase()))
      .child(div().flex_1().h(1).bg(t.border))
      .child(div().flex_none().child(String(count)))
      .when(foldable, (el) => el.child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none()));
  }

  rail(t, live, closed) {
    const cell = (key, name, color, lit, active, status, outline, action) => div().id(`rail-${key}`).relative().h(30).flex_none().flex().items_center().justify_center()
      .rounded(4).cursor_pointer().when(active, (el) => el.bg(t.raised)).hover((s) => s.bg(t.hover)).tooltip(name).on_click(action)
      .when(active, (el) => el.child(div().absolute().left(-5).top(6).bottom(6).w(2).bg(t.working).rounded_r(2)))
      .child(this.avatar(name, 22, lit || active, outline, t, color))
      .when(Boolean(status), (el) => el.child(div().absolute().inset_0().rounded(6).border_2()
        .border_color(status === "working" ? t.working : status === "blocked" ? t.blocked : t.done ?? t.blocked)
        .when(status === "working", (r) => r.loop("opacity", { from: 0.25, to: 1, period: 1200 }))))
      .when(status === "done", (el) => el.child(div().absolute().top(-1).right(-1).size(11).flex().items_center().justify_center().rounded_full().bg(t.chrome)
        .text_color(t.done ?? t.blocked).child(svg("mods/workspace-chrome/check.svg").size(10).flex_none())));
    return v_flex().size_full().min_h(0).bg(t.chrome).pt(4).px(5).gap(2).overflow_y_scrollbar()
      .children(live.map(({ p, opened }) => cell(p?.id ?? opened[0].id, p?.name ?? opened[0].name, p?.color, true,
        opened.some((s) => s.active), pstate(opened), !p, () => (p ? open(p, opened[0]) : run("space.select", { id: opened[0].id })))))
      .when(live.length && closed.length, (el) => el.child(div().h(1).mx(6).my(4).flex_none().bg(t.border)))
      .children(closed.map((p) => cell(p.id, p.name, p.color, false, false, null, false, () => open(p, null))));
  }

  render() {
    const t = theme();
    const { groups, projects, error } = this.data;
    const { bySpace, byProject } = match(projects);
    const loose = spaces().filter((s) => !bySpace[s.id]);
    const ordered = [...projects.filter((p) => p.pinned), ...projects.filter((p) => !p.pinned)];
    const live = [
      ...ordered.filter((p) => byProject[p.id]?.length).map((p) => ({ p, opened: byProject[p.id] })),
      ...loose.map((s) => ({ p: null, opened: [s] })),
    ];
    const closed = ordered.filter((p) => !byProject[p.id]?.length);

    // agent.next / agent.prev follow this list: open projects top to bottom.
    const order = live.flatMap(({ opened }) => opened.flatMap((s) => (s.tabs ?? []).map((c) => c.id)));
    setAgentOrder(agents().slice().sort((a, b) => order.indexOf(a.tab) - order.indexOf(b.tab)).map((a) => a.address));

    if (narrow()) return this.rail(t, live, closed);

    const q = this.query;
    const hit = (name) => !q || name.toLowerCase().includes(q);
    const liveShown = live.filter(({ p, opened }) => hit(p?.name ?? opened[0].name));
    const closedShown = closed.filter((p) => hit(p.name));
    this.matches = [...liveShown, ...closedShown.map((p) => ({ p, opened: [] }))].filter((m) => m.p);

    const list = [];
    if (q) {
      // Searching: a flat list, open ones first.
      if (liveShown.length) { list.push(this.label("進行中", liveShown.length, t, false)); list.push(this.liveBoard(liveShown, t, false).el); }
      if (closedShown.length) list.push(this.label("其他專案", closedShown.length, t, false));
      closedShown.forEach((p) => list.push(this.closedRow(p, t, null, null)));
    } else {
      // Groups in their saved order; an open project keeps its place and shows its tabs under it.
      const named = [...groups, ...new Set(ordered.map((p) => p.group).filter((g) => g && !groups.includes(g)))];
      const inGroup = (p, g) => (g === UNGROUPED ? !p.group || !named.includes(p.group) : p.group === g);
      const members = [...ordered.map((p) => ({ p, opened: byProject[p.id] ?? [] })), ...loose.map((sp) => ({ p: null, opened: [sp] }))]
        .filter((m) => !this.onlyLive || m.opened.length);
      const sections = [...named, UNGROUPED].map((g) => [g, members.filter((m) => (m.p ? inGroup(m.p, g) : g === UNGROUPED))])
        .filter(([, ms]) => ms.length);
      if (sections.length) list.push(this.board(sections, t));
      else if (this.onlyLive && projects.length) list.push(div().px(10).py(12).text_size(12).text_color(t.dim).child("目前沒有開著的專案"));
    }

    return v_flex().id("projects-sidebar").size_full().min_h(0).bg(t.chrome).text_size(12.5)
      .when(Boolean(this.drag?.active), (el) => el.cursor_grabbing())
      .on_mouse_move((e, cx) => this.move(e, cx))
      .on_mouse_up("left", (_e, cx) => this.drop(cx))
      .on_hover((h, cx) => { if (!h && this.drag) this.drop(cx); })
      .child(h_flex().flex_none().px(10).pt(10).pb(6)
        .child(h_flex().flex_1().h(28).pl(9).pr(6).gap(8).items_center().rounded(4).border_1().border_color(t.input)
          .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.search).flex_1().h(24).text_size(12.5).text_color(t.foreground))
          )
        .child(div().id("only-live").ml(6).h(28).px(8).flex_none().flex().items_center().rounded(4).border_1().cursor_pointer().text_size(11.5)
          .border_color(this.onlyLive ? t.foreground : t.input).text_color(this.onlyLive ? t.foreground : t.dim)
          .hover((st) => st.text_color(t.foreground))
          .tooltip(this.onlyLive ? "顯示全部專案" : "只顯示開著的專案（仍照群組排）")
          .on_click((_e, cx) => { this.onlyLive = !this.onlyLive; try { localStorage.setItem("only-live", this.onlyLive ? "1" : "0"); } catch {} cx.notify(); })
          .child("進行中")))
      .when(Boolean(error), (el) => el.child(div().mx(14).my(4).text_size(11.5).text_color(t.blocked).child(error)))
      .child(v_flex().id("project-list").flex_1().min_h(0).px(6).pb(6).overflow_y_scrollbar()
        .children(list)
        .when(this.loaded && !projects.length, (el) => el.child(
          v_flex().mx(2).mt(6).p(10).gap(8).rounded(6).border_1().border_color(t.border).bg(t.surface)
            .child(div().text_size(11).text_color(t.dim).child("把常用資料夾加成專案，就能分組並一鍵啟動 agent。"))
            .child(h_flex().id("project-first").h(26).px(8).gap(6).items_center().justify_center().rounded(4).border_1().border_color(t.foreground).cursor_pointer()
              .text_color(t.foreground).text_size(12.5).font_medium().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.add())
              .child(svg("mods/workspace-chrome/folder-plus.svg").size(13)).child("加入資料夾…"))))
        .when(Boolean(q) && !list.length, (el) => el.child(div().px(10).py(12).text_size(12).text_color(t.dim).child("沒有符合的專案"))))
      .child(h_flex().flex_none().border_t_1().border_color(t.border).px(10).py(8).gap(6)
        .child(h_flex().id("project-new-tab").flex_1().h(26).px(10).gap(6).items_center().justify_center().rounded(4).border_1().border_color(t.foreground)
          .text_color(t.foreground).text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => { const cur = live.find(({ opened }) => opened.some((s) => s.active)) ?? live[0]; this.launcher(cur?.p, cur?.opened.find((s) => s.active) ?? cur?.opened[0]); })
          .child("＋ 新分頁"))
        .child(div().id("project-add").size(26).flex_none().flex().items_center().justify_center().rounded(4).border_1().border_color(t.chrome)
          .text_color(t.dim).hover((s) => s.border_color(t.input).text_color(t.foreground)).tooltip("新增專案")
          .on_click((_e, cx) => this.add()).child(svg("mods/workspace-chrome/folder-plus.svg").size(13))));
  }
}
