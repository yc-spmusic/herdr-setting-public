// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "studio-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, terminals, shared } from "herdr";

const MONO = "JetBrains Mono";
const norm = (p) => String(p ?? "").replace(/[\\]/g, "/").replace(/\/+$/, "").toLowerCase();
const STATE = { working: "運作中", blocked: "等待中" };
const MODES = { bypassPermissions: "全允許", acceptEdits: "自動編輯", plan: "規劃", default: "詢問", dontAsk: "不詢問", auto: "自動" };

// "~/a/b" split into the dim head and the last segment.
function folder(cwd) {
  if (!cwd) return ["", ""];
  const h = home();
  const p = cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i < 0 ? ["", p] : [p.slice(0, i + 1), p.slice(i + 1)];
}

function permission(p) {
  const m0 = (shared("studio.sessions") ?? {})[p.terminal]?.mode;
  if (m0) return MODES[m0] ?? m0;
  const argv = terminals().find((x) => x.terminal === p.terminal)?.argv;
  if (!Array.isArray(argv)) return null;
  if (argv.includes("--dangerously-skip-permissions")) return MODES.bypassPermissions;
  const i = argv.indexOf("--permission-mode");
  const m = i >= 0 ? argv[i + 1] : (argv.find((a) => String(a).startsWith("--permission-mode=")) ?? "").split("=")[1];
  return m ? MODES[m] ?? m : null;
}

export default class Pane extends View {
  init() { this.hovered = false; }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .size(22)
      .flex()
      .items_center()
      .justify_center()
      .flex_none()
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/studio-pane/${icon}.svg`).size(14));
  }

  pill(t, text, color, border) {
    return div().flex_none().whitespace_nowrap().font_family(MONO).text_size(10.5).px(6).py(1).rounded(3).border_1().border_color(border).text_color(color).child(text);
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    const pane = p.pane;
    if (p.terminal === null) {
      return h_flex().id(`pane-head-${pane}`).size_full().px(16).items_center().bg(t.background).border_b(1).border_color(t.border)
        .on_click(() => run("pane.focus", { pane }))
        .child(div().min_w(0).truncate().font_family(MONO).text_size(11.5).text_color(t.dim).child(p.title ?? ""));
    }
    const st = p.status;
    const [head, last] = folder(p.cwd);
    const agent = Boolean(p.program?.agent);
    const model = (shared("studio.sessions") ?? {})[p.terminal]?.model ?? (shared("studio.models") ?? {})[norm(p.cwd)] ?? p.program?.name;
    const state = STATE[st] ?? "閒置";
    const ember = t.working + "55";
    const perm = agent ? permission(p) : null;
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(16)
      .gap(10)
      .items_center()
      .bg(t.background)
      .border_b(1)
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .child(h_flex().flex_1().min_w(0).font_family(MONO).text_size(11.5).text_color(t.dim)
        .child(div().min_w(0).truncate().child(head)).child(div().flex_none().text_color(t.muted).child(last)))
      .when(agent, (el) => el.child(this.pill(t, `${model} · ${state}`,
        st === "working" ? t.working : st === "blocked" ? t.blocked : t.muted, st === "working" ? ember : st === "blocked" ? t.blocked + "55" : t.input)))
      .when(Boolean(perm), (el) => el.child(this.pill(t, perm, t.muted, t.input)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
