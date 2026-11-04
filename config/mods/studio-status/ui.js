// Small pieces shared by the bar and its popup.

import { div, svg, image } from "gpui-kit";
import { agents, panes } from "herdr";
import { agentKind } from "./calc.js";

// The agent's program icon as Herdr's table gives it (from a pane that runs it when there is
// one), else the shipped icon file.
export function agentIcon(kind, size, t, program) {
  const prog = program ?? [...panes(), ...agents()].map((p) => p.program).find((p) => p && agentKind({ app: p.key }) === kind);
  const icon = prog?.icon ?? `icons/${kind}.svg`;
  return prog?.icon && prog.tint
    ? svg(icon).size(size).flex_none().text_color(t.muted)
    : image(icon).size(size).flex_none();
}

export const meter = (t, p, color, w = 42) => div().w(w).h(3).flex_none().rounded(2).overflow_hidden().bg(t.input)
  .child(div().h(3).rounded(2).w(w * Math.min(100, Math.max(0, p)) / 100).bg(color));

export const KIND_NAME = { claude: "Claude", codex: "Codex" };
