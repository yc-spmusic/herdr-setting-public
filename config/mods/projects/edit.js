// Dialogs that change one project: { view: "edit", project, field: "name" | "group" }
// and { view: "env", project } (KEY=VALUE per line). Enter (or 儲存) saves, Esc cancels.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { props, closeOverlay, theme, notify } from "herdr";
import { loadProjects, updateProjects } from "./store.js";

const button = (t, id, text, primary, action) => h_flex().id(id).h(26).px(8).items_center().rounded(4)
  .border_1().border_color(primary ? t.foreground : t.input)
  .text_color(primary ? t.foreground : t.muted).text_size(12).cursor_pointer()
  .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);

const toLines = (env) => Object.entries(env ?? {}).map(([k, v]) => `${k}=${v ?? ""}`).join("\n");
// Lines that aren't KEY=VALUE come back in `bad` (line numbers), so nothing vanishes silently.
function fromLines(text) {
  const env = {}, bad = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim() || line.trim().startsWith("#")) return;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (m) env[m[1]] = m[2].trim(); else bad.push(i + 1);
  });
  return { env, bad };
}

export class Edit {
  init(cx) {
    this.env = props().view === "env";
    this.groups = [];
    this.focusedInput = true;
    this.state = this.env ? TextareaState.new({ placeholder: "ANTHROPIC_BASE_URL=https://…\nANTHROPIC_AUTH_TOKEN=${env:MY_TOKEN}", rows: 7 })
      : InputState.new({ placeholder: props().field === "group" ? "例如：工作、客戶、個人" : "" });
    if (this.env) this.state.set_soft_wrap(false);
    // One-line fields: Enter saves. The env textarea types its own newline on Enter and reports
    // Ctrl+Enter as submit with `secondary` (its key never reaches on_key_down): that one saves.
    this.state.on("submit", (e) => { if (!this.env || e?.secondary) this.submit(); });
    this.state.on("focus", (_e, cx) => { this.focusedInput = true; cx.notify(); });
    this.state.on("blur", (_e, cx) => { this.focusedInput = false; cx.notify(); });
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      const data = await loadProjects();
      this.project = data.projects.find((p) => p.id === props().project);
      this.groups = [...new Set([...data.groups, ...data.projects.map((p) => p.group).filter(Boolean)])];
      const value = this.env ? toLines(this.project?.env) : this.project?.[props().field] ?? "";
      this.state.set_value(value);
      if (!this.env && value) this.state.set_selected_range({ start: 0, end: value.length });
      this.state.focus();
      cx.notify();
    });
    cx.timer.after(400, () => this.state.focus());
  }

  submit() {
    const p = props();
    const value = this.state.value();
    if (this.saving) return;
    if (this.env) {
      const { bad } = fromLines(value);
      if (bad.length) {
        notify({ title: "環境變數格式有誤，沒有儲存", body: `第 ${bad.join("、")} 行不是 KEY=VALUE（名稱只能用英數字和底線，不能以數字開頭）。`, level: "warning" });
        return;
      }
    }
    this.saving = true;
    updateProjects((d) => {
      const x = d.projects.find((y) => y.id === p.project);
      if (!x) return;
      if (this.env) {
        const { env } = fromLines(value);
        if (Object.keys(env).length) x.env = env; else delete x.env;
      } else if (p.field === "group") {
        const g = value.trim();
        if (g) { x.group = g; if (!d.groups.includes(g)) d.groups.push(g); } else delete x.group;
      } else if (value.trim()) x.name = value.trim();
    }).catch((e) => notify({ title: "無法儲存專案", body: String(e.message ?? e), level: "error" }))
      .finally(() => closeOverlay(p.overlay));
  }

  render() {
    const t = theme();
    const p = props();
    const title = this.env ? "環境變數" : p.field === "group" ? "設定群組" : "重新命名";
    const hint = this.env
      ? "KEY=VALUE 一行一個；秘密寫 ${env:名稱}。Ctrl+Enter 儲存。"
      : p.field === "group" ? "點群組直接套用，或輸入新名稱按 Enter；留空＝不分組。" : "";
    const field = this.env
      ? Textarea.new(this.state).h(120).px(8).py(6).rounded(4).border_1().border_color(this.focusedInput ? t.dim : t.input).bg(t.surface).text_size(12.5).text_color(t.foreground)
      : Input.new(this.state).h(26).px(8).rounded(4).border_1().border_color(this.focusedInput ? t.dim : t.input).bg(t.surface).text_size(12.5).text_color(t.foreground);
    return v_flex().id("projects-edit").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); }      })
      .w_full().min_h(0).p(10).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().gap(6)
        .child(div().flex_shrink(0).text_size(12.5).font_semibold().child(title))
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().child(this.project?.name ?? ""))
        .child(div().font_family("JetBrains Mono").text_size(10).text_color(t.dim).child("Esc")))
      .child(div().h(8))
      .child(field)
      .when(!this.env && p.field === "group" && this.groups.length > 0, (el) => el.child(h_flex().pt(6).gap(4).flex_wrap()
        .children(this.groups.map((g) => div().id(`g-${g}`).h(22).px(8).flex().items_center().rounded(4).border_1().border_color(t.input).cursor_pointer()
          .text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => { this.state.set_value(g); this.submit(); }).child(g)))))
      .when(Boolean(hint), (el) => el.child(div().pt(6).text_size(11).text_color(t.dim).child(hint)))
      .child(h_flex().pt(10).gap(6).justify_end()
        .child(button(t, "edit-cancel", "取消", false, () => closeOverlay(p.overlay)))
        .child(button(t, "edit-save", "儲存", true, () => this.submit())));
  }
}
