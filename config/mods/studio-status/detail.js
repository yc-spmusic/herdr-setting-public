// The popup behind the bar's click targets. Tabs: 目前分頁 (the focused agent's session in
// full), Claude and Codex (that account's rate windows, today's sessions and total). It opens
// on the tab of the item that was clicked. main.js sets the panel's height (drag to resize) and
// draws its frame.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec } from "herdr";
import {
  tok, usd, pct, ago, base, level, span, startOfToday, resetFull, windowState, todayTotals, ageText, dur, clock,
} from "./calc.js";
import { meter, KIND_NAME } from "./ui.js";

const MONO = "JetBrains Mono";
export const DETAIL = { width: 620, height: 350 };

const cell = (w, el) => el.w(w).flex_none().whitespace_nowrap();
const right = (w, color, text) => cell(w, h_flex().justify_end().text_color(color)).child(text);
const winName = (l) => (l === "5h" ? "5 小時" : l === "7d" ? "7 天" : l);

const openFolder = (file) => { exec("explorer.exe", [`/select,${String(file).replace(/\//g, "\\")}`]).catch(() => {}); };

// ---- 目前分頁 ----

const kv = (t, label, ...nodes) => h_flex().min_h(22).gap(10).items_center().flex_none()
  .child(div().w(72).flex_none().font_family(MONO).text_size(9.5).text_color(t.dim).child(label.toUpperCase()))
  .child(h_flex().flex_1().min_w(0).gap(6).items_center().font_family(MONO).text_size(11.5).text_color(t.muted).children(nodes));

function sessionTab(t, cur, now) {
  const { pane, kind, s } = cur;
  const body = v_flex().flex_1().min_h(0).p(10).gap(2);
  if (!kind) {
    return body.child(div().text_size(12).text_color(t.dim).child("此分頁沒有 agent：焦點所在的 pane 不是 Claude Code 或 Codex。"));
  }
  const name = base(s?.cwd ?? pane?.cwd) || KIND_NAME[kind];
  body.child(h_flex().gap(6).items_center().pb(4)
    .child(div().font_semibold().text_size(12.5).text_color(t.foreground).child(name))
    .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(t.dim).child(s?.cwd ?? pane?.cwd ?? "")));
  if (!s) return body.child(div().text_size(12).text_color(t.dim).child("等待用量資料…（這個 agent 還沒有寫出 session 紀錄）"));

  const lv = level(s.ctx, t);
  const left = kind === "claude" && s.seen && s.expires != null ? s.expires - now / 1000 : null;

  body.child(kv(t, "模型",
    div().text_color(t.foreground).child(s.model ?? "—"),
    ...(s.effort ? [div().text_color(t.dim).child(`· 強度 ${s.effort}`)] : []),
    ...(s.mode ? [div().text_color(t.dim).child(`· 模式 ${s.mode}`)] : [])));

  // Token breakdown, whole session.
  const stat = (label, n) => v_flex().w(128).flex_none().gap(0)
    .child(div().font_family(MONO).text_size(14).font_semibold().text_color(t.foreground).child(n == null ? "—" : tok(n)))
    .child(div().font_family(MONO).text_size(9.5).text_color(t.dim).child(label.toUpperCase()));
  body.child(h_flex().gap(0).items_center().pt(2).child(div().w(96).flex_none().text_size(11).text_color(t.dim).child("TOKENS 累計")))
    .child(h_flex().pl(0).pb(2)
      .child(stat("輸入（不含快取）", s.life?.in)).child(stat("輸出", s.life?.out))
      .child(stat("快取讀取", s.life?.cr)).child(stat("快取寫入", s.life?.cw)));

  body.child(kv(t, "費用", div().child(s.cost != null ? usd(s.cost) : "—"),
    ...(s.cost == null ? [div().text_color(t.dim).child("Codex 不提供費用")] : [])));
  body.child(kv(t, "上下文",
    div().child(s.ctxUsed != null && s.ctxSize ? `${tok(s.ctxUsed)} / ${tok(s.ctxSize)}` : "—"),
    div().text_color(lv.text).child(pct(s.ctx)), ...(s.ctx != null ? [meter(t, s.ctx, lv.bar, 120)] : [])));
  body.child(kv(t, "快取",
    div().child(s.cache != null ? `命中 ${Math.round(s.cache * 100)}%` : "—"),
    ...(left != null ? [div().text_color(left > 0 ? t.dim : t.blocked).child(left > 0 ? `· 剩 ${span(left)}（${clock(s.expires)} 到期）` : "· 已過期")] : [])));
  body.child(kv(t, kind === "claude" ? "請求次數" : "回合數", div().child(s.turns != null ? String(s.turns) : "—")));
  body.child(kv(t, "時長", div().child(dur(s.durMs))));
  body.child(kv(t, "逐字稿",
    div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(s.transcript ?? "—"),
    ...(s.transcript ? [div().id("open-folder").flex_none().h(22).px(8).flex().items_center().rounded(4).border_1().border_color(t.input).text_size(11)
      .text_color(t.foreground).cursor_pointer().hover((st) => st.bg(t.hover).border_color(t.foreground)).on_click(() => openFolder(s.transcript)).child("開啟資料夾")] : [])));
  return body;
}

// ---- Claude / Codex ----

function windowRow(t, x, label, missing) {
  const row = h_flex().h(26).flex_none().gap(8).items_center().font_family(MONO);
  row.child(div().w(44).flex_none().font_family("Geist").text_size(11).text_color(t.muted).child(winName(label)));
  if (!x) return row.child(div().text_size(11.5).text_color(t.dim).child(`— ${missing}`));
  const lv = level(x.p, t);
  row.child(div().w(40).flex_none().text_size(13).font_semibold().text_color(x.reset ? t.dim : lv.text).child(pct(x.p)));
  row.child(meter(t, x.p, lv.bar, 200));
  if (x.reset) {
    row.child(div().text_size(11.5).text_color(t.dim).child(`已重置${x.age != null ? ` · 資料：${ageText(x.age)}` : ""}`));
  } else if (x.r != null) {
    const left = x.r - Date.now() / 1000;
    row.child(div().text_size(11.5).text_color(t.muted).whitespace_nowrap().child(`${resetFull(x.r)} 重置`))
      .child(div().text_size(11.5).text_color(t.dim).whitespace_nowrap().child(`· 還有 ${span(left)}`));
    const pc = pace(x, label);
    if (pc) row.child(div().text_size(11.5).whitespace_nowrap().text_color(pc.over ? t.working : t.dim)
      .tooltip("照這個視窗開始到現在的平均速度推算；剛重置不久時不準").child(pc.text));
  }
  return row;
}

// Linear projection from the window's start: where it ends up at reset, or when it hits 100%.
function pace(x, label) {
  const mins = x.min ?? (label === "5h" ? 300 : label === "7d" ? 10080 : null);
  if (!mins || x.p == null || x.p <= 0) return null;
  const nowS = Date.now() / 1000, len = mins * 60, start = x.r - len, gone = nowS - start;
  if (gone < len * 0.1 || gone >= len) return null;
  const rate = x.p / gone;
  const atReset = Math.round(x.p + rate * (x.r - nowS));
  if (atReset < 100) return { over: false, text: `· 照目前速度重置前到 ${atReset}%` };
  const full = nowS + (100 - x.p) / rate;
  return { over: true, text: `· 照目前速度 ${resetFull(full).replace(/^週. /, "")} 用完` };
}

// Today's sessions per model: cost and fresh tokens, biggest cost first.
function byModel(list) {
  const m = new Map();
  for (const s of list) {
    const k = s.model ?? "—";
    const o = m.get(k) ?? { model: k, cost: 0, tok: 0, n: 0, hasCost: false };
    o.n++; o.tok += (s.dayIn ?? 0) + (s.dayOut ?? 0);
    if (s.cost != null) { o.cost += s.cost; o.hasCost = true; }
    m.set(k, o);
  }
  return [...m.values()].sort((a, b) => b.cost - a.cost || b.tok - a.tok);
}

// A session did something today: it has today's input or output tokens.
const hasIO = (s) => (s.dayIn ?? 0) + (s.dayOut ?? 0) > 0;

function accountTab(t, kind, u, cur, now) {
  const sessions = u.data?.sessions ?? [];
  const a = u.data?.accounts?.[kind];
  const five = windowState(a?.five, now, "5h"), seven = windowState(a?.seven, now, "7d");
  const since = startOfToday(now);
  const today = sessions.filter((s) => s.k === kind && s.mtime >= since);
  // Sessions without any input/output today (just opened, no transcript yet) are left out.
  const mine = today.filter(hasIO);
  const hidden = today.length - mine.length;
  const totals = todayTotals(sessions, now)[kind];

  const models = byModel(mine);
  const modelLine = h_flex().h(22).flex_none().gap(8).items_center().font_family(MONO).text_size(11).whitespace_nowrap().overflow_hidden()
    .child(div().w(44).flex_none().font_family("Geist").text_size(11).text_color(t.muted).child("模型"))
    .children(models.length === 0 ? [div().text_color(t.dim).child("—")] : models.map((m, i) => h_flex().flex_none().gap(5).items_center()
      .tooltip(`${m.model}：今日 ${m.n} 個 session${m.hasCost ? `，費用 ${usd(m.cost)}` : ""}，tokens ${tok(m.tok)}（入＋出，不含快取）`)
      .child(div().text_color(t.foreground).child(m.model))
      .child(div().text_color(t.muted).child(m.hasCost ? usd(m.cost) : ""))
      .child(div().text_color(t.dim).child(`${tok(m.tok)} · ${m.n}`))
      .when(i < models.length - 1, (el) => el.child(div().pl(4).text_color(t.border).child("│")))));

  const windows = v_flex().flex_none().px(10).py(6).gap(0)
    .child(windowRow(t, five, "5h", kind === "claude" ? "Claude Code 目前沒有回報 5 小時視窗" : "沒有資料"))
    .child(windowRow(t, seven, "7d", "沒有資料"))
    .child(modelLine)
    .child(div().text_size(10.5).text_color(t.dim).pt(0)
      .child(`來源：${kind === "claude" ? "最近一次 Claude Code statusline" : "最近一次 Codex token_count"}；帳號額度不隨分頁改變`));

  const secTitle = h_flex().h(22).flex_none().px(10).gap(6).items_center().bg(t.surface).border_t(1).border_color(t.border).border_b(1)
    .child(div().text_size(11).font_semibold().text_color(t.muted).child(`今日 ${KIND_NAME[kind]} session`))
    .child(div().text_size(10.5).text_color(t.dim).child(`${mine.length} 個`))
    .when(hidden > 0, (el) => el.child(div().text_size(10.5).text_color(t.dim)
      .tooltip("今天有開但還沒有任何輸入／輸出的 session（例如剛開的分頁）").child(`· 另 ${hidden} 個沒有 I/O 已隱藏`)));

  const header = h_flex().h(22).flex_none().px(10).gap(6).items_center().font_family(MONO).text_size(9.5).text_color(t.dim)
    .child(div().flex_1().min_w(0).child("專案"))
    .child(cell(88, div()).child("模型"))
    .child(right(112, t.dim, "今日 tokens (入 / 出)"))
    .child(right(60, t.dim, "費用"))
    .child(right(50, t.dim, "上下文"))
    .child(right(44, t.dim, "快取"))
    .child(right(52, t.dim, "更新"));

  const row = (s) => {
    const lv = level(s.ctx, t);
    const isMine = cur?.s && s.id === cur.s.id;
    return h_flex().id(`row-${s.id}`).h(22).flex_none().px(10).gap(6).items_center().font_family(MONO).text_size(11).text_color(t.muted)
      .when(isMine, (el) => el.bg(t.hover))
      .child(div().flex_1().min_w(0).truncate().font_family("Geist").text_color(t.foreground).child(base(s.cwd) || "—"))
      .child(cell(88, div().truncate()).child(s.model ?? "—"))
      .child(right(112, t.muted, s.dayIn == null ? "—" : `${tok(s.dayIn)} / ${tok(s.dayOut)}`))
      .child(right(60, t.muted, usd(s.cost)))
      .child(right(50, lv.text, pct(s.ctx)))
      .child(right(44, t.muted, s.cache == null ? "—" : `${Math.round(s.cache * 100)}%`))
      .child(right(52, t.dim, ago(s.mtime, now)));
  };

  const list = v_flex().id(`sessions-${kind}`).flex_1().min_h(0).overflow_y_scrollbar()
    .children(mine.length === 0
      ? [div().px(10).py(6).text_size(11).text_color(t.dim).child(u.error ? u.error : u.data ? `今天還沒有 ${KIND_NAME[kind]} session 紀錄` : "載入中…")]
      : mine.map(row));

  const total = totals.n === 0 ? "—" : kind === "claude" ? `${usd(totals.cost)} · ${tok(totals.tok)}` : tok(totals.tok);
  const foot = h_flex().h(26).flex_none().px(10).gap(8).items_center().border_t(1).border_color(t.border).text_size(11).whitespace_nowrap()
    .child(div().font_medium().text_color(t.foreground).child("今日合計"))
    .child(div().font_family(MONO).text_color(t.muted).child(total))
    .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim)
      .child(kind === "claude" ? "費用為各 session 累計；tokens 為今日新增輸入＋輸出（不含快取）" : "tokens 為今日新增輸入＋輸出（不含快取輸入）；Codex 不提供費用"));

  return v_flex().flex_1().min_h(0).child(windows).child(secTitle).child(header).child(list).child(foot);
}

// ---- the popup ----

export function detailView(u, t, cur, tab, setTab) {
  const now = Date.now();
  const tabs = [
    { id: "tab", label: "目前分頁", icon: null },
    { id: "claude", label: "Claude", icon: "claude" },
    { id: "codex", label: "Codex", icon: "codex" },
  ];
  const bar = h_flex().h(36).flex_none().items_center().border_b(1).border_color(t.border)
    .children(tabs.map((x) => h_flex().id(`tab-${x.id}`).relative().h_full().px(14).items_center().border_r(1).border_color(t.border).cursor_pointer().text_size(12)
      .bg(tab === x.id ? t.canvas : t.popover).text_color(tab === x.id ? t.foreground : t.muted)
      .when(tab !== x.id, (el) => el.hover((st) => st.bg(t.hover).text_color(t.foreground)))
      .when(tab === x.id, (el) => el.child(div().absolute().top(0).left(0).right(0).h(1).bg(t.foreground)))
      .on_click((_e, cx) => setTab(x.id, cx))
      .child(x.label)))
    .child(div().flex_1())
    .child(div().font_family(MONO).text_size(10).text_color(t.dim).pr(12).child(u.error ? "讀取失敗" : u.data ? "" : "載入中…"));

  const content = tab === "tab" ? sessionTab(t, cur, now) : accountTab(t, tab, u, cur, now);
  return v_flex().id("usage-detail").w(DETAIL.width).h(DETAIL.height).bg(t.popover).child(bar).child(content);
}
