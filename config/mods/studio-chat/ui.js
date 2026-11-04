// Drawing pieces of the chat: transcript rows and the detail blocks shared with the
// permission card. A row's header takes a `toggle` click handler (tools and thinking fold).

import { div, svg, image } from "gpui-kit";
import { spaces, run } from "herdr";
import { v_flex, h_flex, TextView } from "gpui-base";

export const icon = (name, size, color) => svg(`mods/studio-chat/${name}.svg`).size(size).flex_none().text_color(color);
export const alpha = (c, a) => (typeof c === "string" && c.startsWith("#") && c.length >= 7 ? c.slice(0, 7) + Math.round(a * 255).toString(16).padStart(2, "0") : c);

// Mixes two #rrggbb colors (w = share of b); anything else returns a unchanged.
export function mix(a, b, w) {
  const hex = (c) => typeof c === "string" && /^#[0-9a-f]{6}/i.test(c);
  if (!hex(a) || !hex(b)) return a;
  const ch = (c, i) => parseInt(c.slice(1 + i * 2, 3 + i * 2), 16);
  return "#" + [0, 1, 2].map((i) => Math.round(ch(a, i) * (1 - w) + ch(b, i) * w).toString(16).padStart(2, "0")).join("");
}

// The SDK chat is tinted toward the SDK badge blue so it reads apart from terminal tabs.
export const SDK_TINT = "#5b8def";
export function chatTheme(base) {
  const t = Object.assign({}, base);
  if (!t.foreground) return base;
  for (const [k, w] of [["background", 0.05], ["surface", 0.07], ["raised", 0.08], ["popover", 0.06], ["border", 0.12], ["input", 0.12]]) {
    if (t[k]) t[k] = mix(t[k], SDK_TINT, w);
  }
  return t;
}

// One color per transcript kind, shared by the rows and the header filter chips.
export const KIND_COLOR = { tool: "#5b8def", thinking: "#a48cf2", text: "#e3814f", user: "#2fb8a4" };

export const MODES = [
  { id: "default", label: "詢問", tip: "每個動作先問你" },
  { id: "acceptEdits", label: "編輯", tip: "自動接受檔案編輯，其他仍會詢問" },
  { id: "plan", label: "規劃", tip: "只規劃、不動手" },
  { id: "bypassPermissions", label: "全允許", tip: "不再詢問任何動作（小心）" },
];
export const modeColor = (t, id) => ({ default: t.muted, acceptEdits: t.done, plan: t.accent, bypassPermissions: t.ansi1 })[id] ?? t.muted;

export const shortModel = (m) => (m ? String(m).replace(/^claude-/, "").replace(/-\d{8}$/, "") : "預設模型");

export const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(Math.round(n || 0)));
export const fmtCost = (c) => (c < 0.01 ? `$${c.toFixed(4)}` : `$${c.toFixed(2)}`);
export function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "剛剛";
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  return `${Math.floor(s / 86400)} 天前`;
}

// Multi-line text as one element per line: exact line breaks, soft wrap inside a line.
export function lines(text, color, mono, size = 11.5, max = 80) {
  const all = String(text ?? "").split("\n");
  const shown = all.slice(0, max);
  return v_flex().w_full().text_size(size).text_color(color).when(Boolean(mono), (el) => el.font_family(mono))
    .children(shown.map((l) => div().w_full().min_h(size + 4).child(l === "" ? " " : l)))
    .when(all.length > max, (el) => el.child(div().text_color(color).opacity(0.7).child(`… 還有 ${all.length - max} 行`)));
}

export function diffView(d, t, mono) {
  const row = (text, sign) => {
    const c = sign === "-" ? t.ansi1 : t.done;
    return h_flex().w_full().gap(6).px(8).bg(alpha(c, 0.1)).text_size(11.5).font_family(mono).text_color(c)
      .child(div().w(8).flex_none().child(sign))
      .child(div().flex_1().min_w(0).text_color(t.foreground).child(text === "" ? " " : text));
  };
  const old = String(d.old ?? "").split("\n").slice(0, 24);
  const next = String(d.new ?? "").split("\n").slice(0, 24);
  return v_flex().w_full().rounded(4).overflow_hidden().border_1().border_color(t.border)
    .child(h_flex().px(8).h(20).items_center().bg(t.raised).text_size(11).text_color(t.dim).child(d.path ?? ""))
    .children(old.map((l) => row(l, "-")))
    .children(next.map((l) => row(l, "+")));
}

const STATUS = { pending: "○", in_progress: "◐", completed: "●" };

// The body of a tool: what it was asked to do.
export function detailView(d, t, mono, id) {
  if (!d) return null;
  if (d.kind === "command") {
    return v_flex().w_full().gap(4)
      .child(v_flex().w_full().rounded(4).bg(t.background).border_1().border_color(t.border).px(8).py(6)
        .child(h_flex().w_full().gap(6).child(div().flex_none().text_size(11.5).font_family(mono).text_color(t.accent).child("$"))
          .child(div().flex_1().min_w(0).child(lines(d.text, t.foreground, mono, 11.5, 40)))));
  }
  if (d.kind === "diff") return diffView(d, t, mono);
  if (d.kind === "todos") {
    return v_flex().w_full().gap(2).children(d.items.map((it) => h_flex().w_full().gap(6).text_size(12)
      .text_color(it.status === "completed" ? t.dim : it.status === "in_progress" ? t.foreground : t.muted)
      .child(div().w(12).flex_none().text_color(it.status === "completed" ? t.done : it.status === "in_progress" ? t.working : t.dim).child(STATUS[it.status] ?? "○"))
      .child(div().flex_1().min_w(0).child(it.content))));
  }
  if (d.kind === "plan") {
    return v_flex().w_full().id(`plan-${id}`).max_h(260).overflow_y_scrollbar().rounded(4).bg(t.background).border_1().border_color(t.border).px(10).py(8)
      .child(TextView.markdown(`plan-md-${id}`, d.text).text_size(12.5).text_color(t.foreground));
  }
  if (d.kind === "ask") {
    return v_flex().w_full().gap(4).children(d.questions.map((q) => div().text_size(12).text_color(t.muted).child(q.question)));
  }
  return v_flex().w_full().rounded(4).bg(t.background).border_1().border_color(t.border).px(8).py(6)
    .child(lines(d.path ? `${d.path}\n${d.text ?? ""}` : d.text, t.muted, mono, 11.5, 30));
}

// ---------------------------------------------------------------- rows
// Every row is wrapped by `row()` into a full-width column; the pieces below draw only their own content.

export function userRow(item, t) {
  return div().w_full().text_size(13).text_color(t.foreground).child(lines(item.text, t.foreground, "", 13, 60));
}

const PROSE = "#cfcdc8";
export function textRow(item, t) {
  return v_flex().w_full().text_color(PROSE).text_size(13)
    .child(item.text
      ? TextView.markdown(`md-${item.id}`, item.text).selectable().text_size(13).text_color(PROSE)
      : div().h(18));
}

export function thinkingRow(item, t, toggle, mono) {
  const live = item.live;
  return v_flex().w_full()
    .child(h_flex().id(`hd-${item.id}`).h(22).gap(6).items_center().cursor_pointer().text_size(11.5).font_family(mono).text_color(t.dim)
      .hover((s) => s.text_color(t.muted)).on_click(toggle)
      .child(icon("think", 13, live ? t.working : KIND_COLOR.thinking))
      .child(div().child(live ? "思考中…" : "思考過程"))
      .child(icon(item.open ? "chevron-down" : "chevron-right", 11, t.dim)))
    .when(item.open, (el) => el.child(div().ml(5).pl(12).pb(4).border_l(1).border_color(t.border)
      .text_size(12).text_color(t.dim).child(lines(item.text || "（沒有可顯示的內容）", t.dim, "", 12, 60))));
}

export function toolRow(item, t, mono, waiting, toggle) {
  const r = item.result;
  const wait = waiting?.has(item.id);
  const state = wait ? icon("alert", 12, t.blocked)
    : !r ? svg("mods/studio-chat/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
    : r.ok ? icon("check", 12, t.done) : icon("x", 12, t.ansi1);
  const sub = item.depth > 0;
  const target = wait ? `${item.summary}  ·  等你核准` : r && !r.ok ? `${item.summary}  ·  ${r.summary}` : item.summary;
  return v_flex().w_full().when(sub, (el) => el.pl(16))
    .child(v_flex().w_full().rounded(4).border_1().border_color(wait ? alpha(t.blocked, 0.55) : alpha(KIND_COLOR.tool, 0.35)).overflow_hidden()
      .child(h_flex().id(`hd-${item.id}`).w_full().h(28).px(10).gap(8).items_center().cursor_pointer().text_size(11.5).font_family(mono).text_color(t.muted).bg(alpha(KIND_COLOR.tool, 0.07))
        .when(item.open, (el) => el.border_b(1).border_color(t.border))
        .hover((s) => s.bg(t.hover)).on_click(toggle)
        .child(state)
        .child(div().flex_none().text_color(t.foreground).child(item.label))
        .child(div().flex_1().min_w(0).flex().justify_end().child(div().min_w(0).truncate().child(target)))
        .child(icon(item.open ? "chevron-down" : "chevron-right", 11, t.dim)))
      .when(item.open, (el) => el.child(v_flex().w_full().px(10).py(8).gap(6)
        .when(Boolean(item.detail), (e2) => e2.child(detailView(item.detail, t, mono, item.id)))
        .when(Boolean(r), (e2) => e2.child(v_flex().w_full().gap(3)
          .child(div().text_size(10).font_family(mono).text_color(r?.ok ? t.dim : t.ansi1).child(r?.ok ? "結果" : "失敗"))
          .child(v_flex().id(`res-${item.id}`).w_full().max_h(220).overflow_y_scrollbar().rounded(4).bg(t.background).border_1().border_color(t.border).px(8).py(6)
            .child(lines(r?.text || "（無輸出）", r?.ok ? t.dim : t.ansi1, mono, 11.5, 120))))))));
}

export function noticeRow(item, t) {
  return h_flex().w_full().py(4).gap(6).items_center().justify_center().text_size(11)
    .text_color(item.error ? t.ansi1 : t.dim)
    .when(item.error, (el) => el.child(icon("alert", 12, t.ansi1)))
    .child(div().min_w(0).child(item.text));
}

export function noteRow(item, t, mono) {
  return h_flex().w_full().py(3)
    .child(v_flex().w_full().px(8).py(6).rounded(4).bg(t.surface).border_1().border_color(t.border).child(lines(item.text, t.muted, mono, 11.5, 80)));
}

// An auto-sent "keep going" turn (BAT: kind "auto-continue", `Auto-continue 2/5` plus the prompt): drawn on the
// user's side, but dashed and tinted, so it is clear the person did not type it.
export function autoRow(item, t) {
  return h_flex().w_full().justify_end()
    .child(h_flex().max_w("86%").px(8).py(4).gap(6).items_center().rounded(4).border_1().border_dashed().border_color(alpha(t.accent, 0.55)).bg(alpha(t.accent, 0.07))
      .child(icon("repeat", 12, t.accent))
      .child(div().flex_none().text_size(11.5).font_medium().text_color(t.accent).child(`自動續跑 ${item.used}/${item.max}`))
      .child(div().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(item.prompt)));
}

// Waiting for a usage limit to reset before the automatic continue (BAT's host setting, not the /ac counter).
export function autoWaitRow(item, t) {
  return h_flex().w_full().py(4).gap(6).items_center().justify_center().text_size(11).text_color(t.working)
    .child(icon("repeat", 12, t.working))
    .child(div().min_w(0).child(item.text));
}

// A finished handoff to Codex: BAT only opens the new tab; this row is Studio's note of what happened.
export function handoffRow(item, t) {
  return v_flex().w_full()
    .child(v_flex().w_full().px(10).py(8).gap(4).rounded(4).bg(t.surface).border_1().border_color(t.input)
      .child(h_flex().gap(8).items_center()
        .child(image("icons/codex.svg").size(15).flex_none())
        .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().text_color(t.foreground).child("已轉交給 Codex"))
        .child(div().id(`go-${item.id}`).h(22).px(8).flex().items_center().rounded(4).cursor_pointer().text_size(11).text_color(t.muted)
          .border_1().border_color(t.input).hover((s) => s.text_color(t.foreground).bg(t.hover))
          .on_click(() => { const c = spaces().flatMap((s) => s.tabs ?? []).filter((c) => c.name === item.tab).pop(); if (c) run("tab.select", { id: c.id }); })
          .child("切到那個分頁")))
      .child(div().text_size(12).text_color(t.muted).child(`新分頁「${item.tab}」  ·  快照 ${item.records} 筆  ·  遮罩 ${item.redactions} 處`))
      .child(div().text_size(11.5).text_color(t.dim).child("這個 Claude 對話沒有變動，可以繼續用。")));
}

// The first line of a forked conversation: where it branched from.
export function forkMarkRow(item, t) {
  const line = () => div().flex_1().h(1).bg(t.border);
  return h_flex().w_full().py(6).gap(8).items_center().text_size(11).text_color(t.dim)
    .child(line())
    .child(icon("fork", 12, t.accent))
    .child(div().flex_none().max_w("80%").truncate().child(item.text))
    .child(line());
}

export const codexMark = (size) => image("icons/codex.svg").size(size).flex_none();

const asst = (k) => k === "text" || k === "thinking" || k === "tool";

function body(item, t, mono, waiting, toggle) {
  switch (item.kind) {
    case "user": return userRow(item, t);
    case "text": return textRow(item, t);
    case "thinking": return thinkingRow(item, t, toggle, mono);
    case "tool": return toolRow(item, t, mono, waiting, toggle);
    case "note": return noteRow(item, t, mono);
    case "auto": return autoRow(item, t);
    case "autowait": return autoWaitRow(item, t);
    case "handoff": return handoffRow(item, t);
    case "forkmark": return forkMarkRow(item, t);
    default: return noticeRow(item, t);
  }
}

// One transcript row inside the full-width column. The first row of a message gets the mono label
// (「你」 / 「Claude · model」) and a 1px line above it; the rows that follow it (thinking, tools) share the label.
export function row(item, t, mono, waiting, toggle, prev, model) {
  const k = item.kind;
  const start = k === "user" || (asst(k) && !asst(prev?.kind));
  const label = k === "user" ? "你" : `Claude · ${model || "預設模型"}`;
  const c = KIND_COLOR[k];
  const labelColor = k === "user" ? KIND_COLOR.user : KIND_COLOR.text;
  const inner = body(item, t, mono, waiting, toggle);
  return v_flex().w_full().px(14)
    .when(start && Boolean(prev), (el) => el.mt(12).pt(14).border_t(1).border_color(t.border))
    .when(start && !prev, (el) => el.pt(14))
    .when(!start, (el) => el.pt(6))
    .when(start, (el) => el.child(h_flex().mb(6).gap(5).items_center()
      .child(div().size(6).flex_none().rounded_full().bg(labelColor))
      .child(div().text_size(10).font_medium().font_family(mono).text_color(labelColor).child(label.toUpperCase()))))
    // A colored bar on the left says which kind of panel this is; your own message is tinted as well.
    .child(c
      ? v_flex().w_full().pl(10).border_l(2).border_color(alpha(c, 0.6))
        .when(k === "user", (el) => el.py(6).pr(8).bg(alpha(c, 0.07)))
        .child(inner)
      : inner);
}

export const claudeMark = (size) => image("icons/claude.svg").size(size).flex_none();
