// The Studio usage bar (24 px, bottom), in two scopes side by side, each with its own click:
//   left  = 目前分頁: the focused agent's own session (Claude Code or Codex), nothing borrowed.
//           Click: that session's detail. Not clickable when the pane is not an agent.
//   right = 全域: one group per account (Claude, Codex) with today's totals and rate-limit
//           windows, always shown. Click a group: that account's detail.
// The detail popup opens above the clicked item, on the matching tab (目前分頁 / Claude / Codex).
// Numbers come from studio/usage.mjs (the agents' own session files).

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { panes, focused, theme, openOverlay, closeOverlay, props } from "herdr";
import { Usage } from "./store.js";
import {
  pick, windowState, todayTotals, tw, ageText, resetShort, resetTiny, resetFull,
  tok, usd, pct, span, level, base,
} from "./calc.js";
import { meter, KIND_NAME } from "./ui.js";
import { detailView, DETAIL } from "./detail.js";

const GAP = 10;
const TOP = 44;      // the popup never reaches above this (top bar + a little air)
const MIN_H = 220;   // smallest popup height when dragging
const clampH = (h, max) => Math.round(Math.max(MIN_H, Math.min(max, h)));
const MONO = "JetBrains Mono";
const PAD = 25; // a segment's own padding (12 + 12) and its divider
const seg = (t, c) => ({ t, c });
const partW = (p) => p.segs.reduce((a, s) => a + tw(s.t), 0) + 6 * (p.segs.length - 1) + (p.meter ? 48 : 0);
const winName = (l) => (l === "5h" ? "5 小時" : l === "7d" ? "7 天" : l);
const SOURCE = { claude: "最近一次 Claude Code statusline", codex: "最近一次 Codex token_count" };
const CLICK = { tab: "點一下：開啟這個 session 的明細", claude: "點一下：開啟 Claude 帳號明細", codex: "點一下：開啟 Codex 帳號明細" };

export default class StudioStatus extends View {
  init(initial, cx) {
    // An overlay's props come from props(); a layout block's from init.
    const p = props() ?? initial;
    this.detail = p?.view === "detail";
    this.p = p ?? {};
    this.tab = this.p.section ?? "tab";
    this.w = null;
    this.anchor = null;
    this.u = new Usage();
    this.u.start(cx, !this.detail);
    // The popup's own height (drag its top edge); remembered across opens.
    this.maxH = Math.max(DETAIL.height, this.p.maxH ?? DETAIL.height);
    let saved = null;
    try { saved = Number(localStorage.getItem("detailH")) || null; } catch {}
    this.h = clampH(saved ?? DETAIL.height, this.maxH);
    this.drag = null;
  }

  // The popup: an overlay as tall as the room above the bar, see-through; the panel sits at its
  // bottom with its own height. Drag the top edge to resize; a click above the panel closes it.
  detailNode(t) {
    const end = () => {
      if (!this.drag) return;
      this.drag = null;
      try { localStorage.setItem("detailH", String(Math.round(this.h))); } catch {}
    };
    const grip = div().id("resize").absolute().top(0).left(0).right(0).h(7).cursor_ns_resize()
      .flex().justify_center().items_center()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (e, cx) => { this.drag = { y: e.position.y, h: this.h }; cx.stop_propagation(); })
      .child(div().w(28).h(2).rounded(1).bg(this.drag ? t.foreground : t.input));
    const panel = detailView(this.u, t, this.current(), this.tab, (tab, cx) => { this.tab = tab; cx.notify(); })
      .h(this.h).relative().rounded(6).border_1().border_color(t.input).overflow_hidden().shadow_lg()
      .child(grip);
    return v_flex().id("usage-detail-root").size_full().justify_end()
      .when(Boolean(this.drag), (el) => el.cursor_ns_resize())
      .on_mouse_move((e, cx) => {
        if (!this.drag) return;
        const h = clampH(this.drag.h + (this.drag.y - e.position.y), this.maxH);
        if (Math.abs(h - this.h) >= 1) { this.h = h; cx.notify(); }
      })
      .on_mouse_up("left", (_e, cx) => { end(); cx.notify(); })
      .on_hover((h, cx) => { if (!h && this.drag) { end(); cx.notify(); } })
      .child(div().id("outside").flex_1().min_h(0).on_click(() => { if (!this.drag) closeOverlay(props()?.overlay); }))
      .child(panel);
  }

  // The focused pane, its agent kind and its own session. The popup uses what the click saw.
  current() {
    const sessions = this.u.data?.sessions ?? [];
    if (this.detail) {
      const s = sessions.find((x) => x.id === this.p.sessionId) ?? null;
      return { pane: { cwd: this.p.cwd }, kind: this.p.kind ?? null, s };
    }
    const f = focused();
    const pane = f?.pane ? panes().find((x) => x.pane === f.pane) : null;
    return { pane, ...pick(sessions, pane) };
  }

  render() {
    const t = theme();
    if (this.detail) return this.detailNode(t);
    return this.bar(t);
  }

  // Opens the popup above the item that was pressed (window position minus the position inside
  // the item gives the item's corner), kept inside the window, on the tab for that item. The
  // overlay reaches from below the top bar down to the item, so the panel can grow into it.
  open(section, cur) {
    const W = DETAIL.width, a = this.anchor;
    const props = { view: "detail", section, kind: cur.kind, sessionId: cur.s?.id ?? null, cwd: cur.pane?.cwd ?? cur.s?.cwd ?? null };
    if (!a) {
      openOverlay({ mod: "studio-status", kind: "popup", frame: "none", width: W, height: DETAIL.height, props: { ...props, maxH: DETAIL.height } });
      return;
    }
    const maxH = Math.max(DETAIL.height, Math.round(a.y - 6 - TOP));
    const at = { x: Math.round(Math.max(8, Math.min(a.x, (this.w ?? 99999) - W - 8))), y: Math.round(Math.max(8, a.y - 6 - maxH)) };
    openOverlay({ mod: "studio-status", kind: "popup", frame: "none", width: W, height: maxH, at, props: { ...props, maxH } });
  }

  // A click target: hover background, pointer cursor, remembers where it is for the popup.
  hit(t, id, section, cur, tip, gap) {
    return h_flex().id(id).flex_none().h_full().px(12).gap(gap).items_center().border_r(1).border_color(t.border).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_mouse_down("left", (e) => {
        if (e.local_position) this.anchor = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y };
      })
      .on_click(() => this.open(section, cur));
  }

  // A small mono uppercase label, dim.
  lab(t, text) { return div().flex_none().whitespace_nowrap().font_family(MONO).text_size(9.5).text_color(t.dim).child(String(text).toUpperCase()); }
  val(t, text, color) { return div().flex_none().whitespace_nowrap().font_family(MONO).text_size(11).text_color(color ?? t.muted).child(text); }

  // 全域, as parts to draw. `step` thins it for narrow windows: 0 full, 1 short reset hints,
  // 2 no 今日, 3 percentages only. The accounts' windows are never dropped.
  globalModel(t, now, step) {
    const accounts = this.u.data?.accounts ?? {};
    const today = todayTotals(this.u.data?.sessions ?? [], now);
    const groups = [];
    for (const kind of ["claude", "codex"]) {
      const name = KIND_NAME[kind];
      const parts = [{ segs: [seg(name, t.dim)], label: true, tip: `全域：${name} 帳號（今日與額度）${`。${CLICK[kind]}`}` }];
      const click = `。${CLICK[kind]}`;
      if (step < 2) {
        const d = today[kind];
        const v = d.n === 0 ? "—" : kind === "claude" ? `${usd(d.cost)} · ${tok(d.tok)}` : tok(d.tok);
        parts.push({
          segs: [seg("今日", t.dim), seg(v, t.muted)],
          tip: (kind === "claude"
            ? "全域：今日所有 Claude session 合計。費用是各 session 的累計值（跨日 session 會多算）；tokens 是今日新增的輸入＋輸出，不含快取讀取。"
            : "全域：今日所有 Codex session 的 tokens（新增輸入＋輸出，不含快取輸入）。Codex 不提供費用，所以不估算。") + click,
        });
      }
      const acc = accounts[kind];
      const wins = [windowState(acc?.five, now, "5h"), windowState(acc?.seven, now, "7d")].filter(Boolean);
      if (wins.length === 0) parts.push({ segs: [seg("—", t.dim)], tip: `全域：${name} 帳號額度，目前沒有資料${click}` });
      let fresh = null;
      for (const x of wins) {
        const lv = level(x.p, t);
        const segs = [seg(x.label, t.dim), seg(pct(x.p), x.reset ? t.dim : lv.text)];
        const hint = step === 0 ? (x.reset ? "已重置" : resetShort(x.r, now)) : step < 3 ? (x.reset ? "已重置" : resetTiny(x.r, now)) : "";
        if (hint) segs.push(seg(`· ${hint}`, t.dim));
        if (x.reset && x.age != null) fresh = Math.min(fresh ?? Infinity, x.age);
        parts.push({
          segs, meter: { p: x.p, color: lv.bar },
          tip: `全域：${name} 帳號 ${winName(x.label)}額度，${x.reset ? "已重置（讀到的是舊資料，實際用量可能已不同）" : `${resetFull(x.r)} 重置`}。來源：${SOURCE[kind]}${x.age != null ? `，資料：${ageText(x.age)}` : ""}${click}`,
        });
      }
      if (fresh != null && step <= 1) parts.push({ segs: [seg(`資料：${ageText(fresh)}`, t.dim)], tip: `全域：${name} 帳號額度最後一次讀到的時間${click}` });
      // icon + parts, plus the click target's own padding
      groups.push({ kind, name, parts, tip: `全域：${name} 帳號（今日與額度）${click}`, width: PAD + parts.reduce((a, p) => a + partW(p), 0) + 10 * (parts.length - 1) });
    }
    const label = { text: "全域", width: tw("全域", 10.5) + PAD };
    return { label, groups, width: label.width + groups.reduce((a, g) => a + g.width, 0) };
  }

  globalNode(t, model) {
    const part = (p) => h_flex().flex_none().gap(6).items_center().whitespace_nowrap().tooltip(p.tip)
      .children(p.segs.map((x, i) => i === 0 ? this.lab(t, x.t) : this.val(t, x.t, x.c)))
      .when(Boolean(p.meter), (el) => el.child(meter(t, p.meter.p, p.meter.color)));
    return h_flex().flex_none().h_full().items_center()
      .child(h_flex().flex_none().h_full().px(12).items_center().border_l(1).border_color(t.border).border_r(1)
        .tooltip("全域：不隨分頁改變，所有 Claude Code 與 Codex 的合計與帳號額度").child(this.lab(t, model.label.text)))
      .children(model.groups.map((g, i) => this.hit(t, `hit-${g.kind}`, g.kind, this.cur, g.tip, 10)
        .when(i === model.groups.length - 1, (el) => el.border_r(0))
        .children(g.parts.map(part))));
  }

  // 目前分頁: {id, w, node} for each item, in display order.
  tabItems(t, now, { pane, kind, s }, ttl) {
    const items = [];
    const name = base(s?.cwd ?? pane?.cwd) || KIND_NAME[kind];
    const item = (id, w, node) => items.push({ id, w, node });
    const row = () => h_flex().flex_none().gap(6).items_center().whitespace_nowrap();
    const scope = "目前分頁的 session：";
    const click = `。${CLICK.tab}`;
    item("label", tw("分頁", 10.5), this.lab(t, "分頁").tooltip(`目前分頁：跟著焦點的 pane 切換${click}`));
    item("who", Math.min(tw(name), 160), row().tooltip(`${scope}${KIND_NAME[kind]} · ${s?.cwd ?? pane?.cwd ?? ""}${click}`)
      .child(div().max_w(160).truncate().font_medium().text_color(t.foreground).child(name)));
    if (!s) return items;
    item("model", tw(s.model ?? "—"), this.val(t, s.model ?? "—").tooltip(`${scope}模型${s.effort ? `（強度 ${s.effort}）` : ""}${click}`));
    if (s.tin != null) {
      const text = `${tok(s.tin)} in · ${tok(s.tout)} out`;
      item("tokens", tw(text), row().tooltip(`${scope}tokens（輸入 · 輸出）${kind === "codex" ? "，累計 total_token_usage" : ""}${click}`).child(this.val(t, text)));
    }
    if (s.cost != null) item("cost", tw(usd(s.cost)), row().tooltip(`${scope}累計費用${click}`).child(this.val(t, usd(s.cost))));
    if (s.ctx != null) {
      const lv = level(s.ctx, t);
      item("ctx", tw("上下文") + tw(pct(s.ctx)) + 48 + 12, row().tooltip(`${scope}上下文視窗使用量${click}`)
        .child(this.lab(t, "上下文")).child(this.val(t, pct(s.ctx), lv.text)).child(meter(t, s.ctx, lv.bar)));
    }
    if (s.cache != null) {
      const left = ttl && kind === "claude" && s.seen && s.expires != null ? s.expires - now / 1000 : null;
      const extra = left == null ? "" : left > 0 ? `· ${span(left)}` : "· 已過期";
      item("cache", tw(`快取 ${Math.round(s.cache * 100)}%`) + (extra ? tw(extra) + 6 : 0),
        row().tooltip(`${scope}快取命中率${extra ? "與快取剩餘時間" : ""}${click}`).child(this.val(t, `快取 ${Math.round(s.cache * 100)}%`))
          .when(Boolean(extra), (el) => el.child(this.val(t, extra, left > 0 ? t.dim : t.blocked))));
    }
    return items;
  }

  bar(t) {
    const now = Date.now();
    const w = this.w ?? 99999;
    const cur = this.cur = this.current();
    const root = h_flex().id("studio-status").size_full().min_w(0).items_center().overflow_hidden()
      .bg(t.chrome).border_t(1).border_color(t.border).text_size(11).text_color(t.muted)
      .on_size_change((size, cx) => { if (this.w === null || Math.abs(size.width - this.w) > 0.5) { this.w = size.width; cx.notify(); } });

    // 全域 first: thin it only as far as the 目前分頁 side needs room for its first item.
    let step = 0, model = this.globalModel(t, now, 0);
    while (step < 3 && w - model.width - 30 < 130) model = this.globalModel(t, now, ++step);
    const avail = w - model.width - 30;

    let left;
    if (!cur.kind) {
      // Nothing to open: no hover, no click.
      left = h_flex().flex_none().h_full().px(12).items_center().border_r(1).border_color(t.border).whitespace_nowrap().text_color(t.dim)
        .tooltip("目前分頁：焦點所在的 pane 不是 agent").child("此分頁沒有 agent");
    } else {
      // Drop 目前分頁 items first when narrow: label, cache TTL, tokens, cost, cache, model, context.
      let items = this.tabItems(t, now, cur, true);
      const width = (list) => list.reduce((a, i) => a + i.w, 0) + GAP * Math.max(0, list.length - 1);
      const drop = (id) => { items = items.filter((i) => i.id !== id); };
      if (width(items) > avail) drop("label");
      if (width(items) > avail) {
        const keep = new Set(items.map((i) => i.id));
        items = this.tabItems(t, now, cur, false).filter((i) => keep.has(i.id));
      }
      for (const id of ["tokens", "cost", "cache", "model", "ctx"]) if (width(items) > avail) drop(id);
      left = this.hit(t, "hit-tab", "tab", cur, `目前分頁的 session：${KIND_NAME[cur.kind]}。${CLICK.tab}`, GAP)
        .min_w(0).max_w(Math.max(80, avail + PAD)).overflow_hidden().children(items.map((i) => i.node))
        .when(!cur.s, (el) => el.child(div().flex_none().whitespace_nowrap().text_color(t.dim).child("等待用量資料…")));
    }
    return root.child(left)
      .child(div().flex_1().min_w(0))
      .child(this.globalNode(t, model));
  }
}
