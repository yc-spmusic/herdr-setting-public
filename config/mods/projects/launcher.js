// The launcher, as a popup: { project?, space? }. Lists the profiles in
// profiles.json, then installed agents no profile covers. 1–9 start one,
// ↑/↓ and Enter too, Esc closes.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, theme, spaces, knownAgents, shared, run, notify } from "herdr";
import { PROFILES, loadProjects, loadProfiles, match, launch, edit } from "./store.js";

// Popup layout, in px: its padding, the title line, a row with / without a tags line, the gap between
// rows, the "other agents" header, and each footer item. The popup height is computed from these.
const PAD = 4, TITLE = 26, ROW_TAGS = 37, ROW_PLAIN = 26, GAP = 2, EXTRA = 22, FOOT = 26;

export class Launcher {
  init(cx) {
    this.profiles = [];
    this.extra = [];
    this.installed = {};
    this.selected = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      const [data, profiles] = await Promise.all([loadProjects(), loadProfiles()]);
      this.project = data.projects.find((p) => p.id === props().project) ?? null;
      const opened = this.project ? match(data.projects).byProject[this.project.id] ?? [] : [];
      this.space = spaces().find((s) => s.id === props().space) ?? opened.find((s) => s.active) ?? opened[0]
        ?? (this.project ? null : spaces().find((s) => s.active)) ?? null;
      this.profiles = profiles;
      this.profileError = profiles.error ?? null;
      const last = this.project && shared("projects.last")?.[this.project.id];
      const i = this.profiles.findIndex((p) => p.id === last);
      if (i >= 0) this.selected = i;
      cx.notify();
      try {
        const known = await knownAgents({ on: this.project?.machine ?? this.space?.machine ?? null });
        for (const a of known) this.installed[a.run?.[0]] = a.installed;
        const covered = new Set(this.profiles.map((p) => p.run?.[0]).filter(Boolean));
        this.extra = known.filter((a) => a.installed && !covered.has(a.run?.[0]))
          .map((a) => ({ id: `known-${a.key}`, name: a.name, icon: a.icon, tint: a.tint, run: a.run }));
      } catch {}
      cx.notify();
    });
  }

  all() { return [...this.profiles, ...this.extra]; }

  go(profile) {
    if (this.missing(profile)) { notify({ title: `${profile.name} 未安裝`, level: "warning" }); return; }
    closeOverlay(props().overlay);
    launch(profile, this.project, this.space);
  }

  key(e, cx) {
    const all = this.all();
    if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); return; }
    if (e.modifiers?.control || e.modifiers?.alt || e.modifiers?.platform) return;
    if (/^[1-9]$/.test(e.key) && all[Number(e.key) - 1]) return this.go(all[Number(e.key) - 1]);
    if (e.key === "down") { this.selected = (this.selected + 1) % all.length; cx.notify(); }
    else if (e.key === "up") { this.selected = (this.selected - 1 + all.length) % all.length; cx.notify(); }
    else if (e.key === "enter" && all[this.selected]) this.go(all[this.selected]);
  }

  // The "new API-key chat" form (studio-chat in form mode) as a tab here: in the project's space when there is one.
  newApiKeyChat() {
    closeOverlay(props().overlay);
    run("tab.new", { ...(this.space ? { space: this.space.id } : {}), name: "新增 API key Agent", mod: "studio-chat", props: { form: "apikey" } });
  }

  missing(p) { return Boolean(p.run?.[0]) && this.installed[p.run[0]] === false; }

  // The line under a profile's name: chat, its model and mode, worktree, its variables, not installed.
  tags(p) {
    const modes = { default: "詢問", acceptEdits: "自動編輯", plan: "規劃", bypassPermissions: "全允許" };
    return [
      p.kind === "chat" && "Agent SDK",
      p.kind === "chat" && p.auth && "API key",
      p.kind === "chat" && p.model,
      p.kind === "chat" && p.permissionMode && p.permissionMode !== "default" && modes[p.permissionMode],
      p.worktree && p.kind !== "chat" && "worktree",
      Object.keys(p.env ?? {}).length && `${Object.keys(p.env).length} 個環境變數`,
      this.missing(p) && "未安裝",
    ].filter(Boolean).join(" · ");
  }

  row(p, i, t) {
    const missing = this.missing(p);
    const on = i === this.selected;
    const icon = p.icon ? (p.tint ? svg(p.icon).size(14).text_color(t.foreground) : image(p.icon).size(14)) : div().size(14);
    const tags = this.tags(p);
    return h_flex().id(`profile-${p.id}`).h(tags ? ROW_TAGS : ROW_PLAIN).flex_none().px(8).gap(8).items_center().rounded(4).cursor_pointer()
      .when(on, (el) => el.bg(t.raised)).hover((s) => s.bg(on ? t.raised : t.hover))
      .on_click(() => this.go(p))
      .child(h_flex().size(22).flex_none().rounded(4).border_1().border_color(t.input).items_center().justify_center().child(icon))
      .child(v_flex().flex_1().min_w(0).gap(0)
        .child(div().truncate().text_color(missing ? t.dim : t.foreground).child(p.name))
        .when(Boolean(tags), (el) => el.child(div().truncate().font_family("JetBrains Mono").text_size(10).text_color(missing ? t.blocked : t.dim).child(tags))))
      .child(div().flex_none().font_family("JetBrains Mono").text_size(10.5).text_color(t.dim).child(i < 9 ? String(i + 1).padStart(2, "0") : ""));
  }

  render() {
    const t = theme();
    const where = this.project?.name ?? this.space?.name ?? "目前位置";
    const sub = this.space ? `新分頁 · ${this.space.name}` : this.project ? "開啟專案並啟動" : "";
    const header = (label) => div().h(EXTRA).flex_none().px(8).pt(6).text_size(11).text_color(t.dim).child(label);
    // No fixed height: the popup takes its content's height. Only a list taller than the
    // window scrolls (title, footer and a margin stay visible).
    let vh = 900;
    try { vh = window.viewport_size().height || vh; } catch {}
    const listMax = Math.max(ROW_TAGS * 3, vh - (PAD * 2 + TITLE + 5 + FOOT * 2) - 80);
    return v_flex().id("launcher").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().bg(t.popover).p(PAD).text_size(12.5)
      .child(h_flex().h(TITLE).flex_none().px(8).gap(6).items_center()
        .child(div().flex_shrink(0).max_w(150).text_size(12.5).font_semibold().text_color(t.foreground).truncate().child(where))
        .when(Boolean(sub), (el) => el.child(div().flex_1().min_w(0).truncate().font_family("JetBrains Mono").text_size(10.5).text_color(t.dim).child(sub))))
      .child(v_flex().id("launcher-list").flex_none().max_h(listMax).gap(GAP).overflow_y_scrollbar()
        .when(Boolean(this.profileError), (el) => el.child(div().px(8).py(4).text_size(11.5).text_color(t.blocked).child(`啟動設定檔格式有誤：${this.profileError}`)))
        .children(this.profiles.map((p, i) => this.row(p, i, t)))
        .when(this.extra.length > 0, (el) => el.child(header("其他偵測到的 agent"))
          .children(this.extra.map((p, i) => this.row(p, this.profiles.length + i, t)))))
      .child(div().h(1).mx(2).my(2).flex_none().bg(t.border))
      .child(h_flex().id("launcher-apikey").h(FOOT).flex_none().px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground))
        .on_click(() => this.newApiKeyChat())
        .child(svg("mods/studio-chat/key.svg").size(13)).child("新增 API key Agent…"))
      .child(h_flex().id("launcher-edit").h(FOOT).flex_none().px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground))
        .on_click((_e, cx) => { cx.spawn(async () => { try { await edit(PROFILES()); } finally { closeOverlay(props().overlay); } }); })
        .child(svg("mods/workspace-chrome/settings.svg").size(13)).child("編輯啟動設定檔…"));
  }
}
