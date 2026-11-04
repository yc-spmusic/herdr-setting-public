// The projects menu, as a popup: { project } for a saved project, { space } for a
// space no project claims, { config: true } for the settings files.
// ↑/↓ move, Enter runs, Esc closes.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, openOverlay, setShared, theme, spaces, panes, run, exec, notify } from "herdr";
import { COLORS, PROJECTS, PROFILES, DIR, loadProjects, updateProjects, match, open, place, newId, base, edit } from "./store.js";

const KEEP = Symbol("keep");

export class Menu {
  init(cx) {
    this.project = null;
    this.selected = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      const data = await loadProjects();
      this.groups = data.groups;
      // The group dialog shows these plus any group only a project names.
      this.groupCount = new Set([...data.groups, ...data.projects.map((p) => p.group).filter(Boolean)]).size;
      this.project = data.projects.find((p) => p.id === props().project) ?? null;
      this.space = this.project ? match(data.projects).byProject[this.project.id]?.[0] ?? null : null;
      cx.notify();
    });
  }

  close() { closeOverlay(props().overlay); }

  // An action returning KEEP leaves the popup open (e.g. a "click again to confirm" step).
  act(action, cx) {
    let r;
    try { r = action(); } catch (e) { notify({ title: "操作失敗", body: String(e?.message ?? e), level: "error" }); }
    if (r === KEEP) return cx?.notify();
    if (r && typeof r.then === "function") r.catch((e) => notify({ title: "操作失敗", body: String(e?.message ?? e), level: "error" })).finally(() => this.close());
    else this.close();
  }

  dialog(view, extra) {
    openOverlay({ mod: "projects", kind: "dialog", width: 380, height: view === "env" ? 272 : extra?.field === "group" ? 176 + 26 * Math.ceil((this.groupCount ?? 0) / 4) : 128, props: { view, ...extra } });
  }

  // The popup closes only after the write: closing first drops this view and the write with it.
  save(change) {
    return updateProjects(change).catch((e) => notify({ title: "無法儲存專案", body: String(e.message ?? e), level: "error" }));
  }

  // One step up or down among the projects shown beside it: same group, same pin.
  shift(p, by) {
    return this.save((d) => {
      const peers = d.projects.filter((x) => (x.group ?? null) === (p.group ?? null) && Boolean(x.pinned) === Boolean(p.pinned));
      const at = peers.findIndex((x) => x.id === p.id);
      const other = peers[at + by];
      if (!other) return;
      const i = d.projects.findIndex((x) => x.id === p.id), j = d.projects.findIndex((x) => x.id === other.id);
      [d.projects[i], d.projects[j]] = [d.projects[j], d.projects[i]];
    });
  }

  // 轉交 → Codex: a popup closes on click, so the top bar (studio-bar) does the handoff.
  items() {
    const p = this.project, s = this.space;
    if (props().config) {
      return [
        ["專案清單 projects.json", "file-text", () => edit(PROJECTS())],
        ["啟動設定檔 profiles.json", "file-text", () => edit(PROFILES())],
        ["開啟設定資料夾", "folder", () => exec("explorer", [DIR().replace(/\//g, "\\")])],
      ];
    }
    if (props().tab) {
      const { id, space, session, cwd } = props().tab;
      return [
        ["重新命名", "square-pen", () => setShared("studio.rename", id)],
        ...(session ? [["轉交 → Codex", "icons/codex.svg", () => setShared("studio.handoff", { session, cwd, space })]] : []),
        ["新分頁…", "plus", () => openOverlay({ mod: "projects", kind: "popup", width: 300, height: 440, props: { view: "launcher", space } })],
        ["關閉分頁", "x", () => run("tab.close", { id })],
      ];
    }
    if (props().space) {
      const space = spaces().find((x) => x.id === props().space);
      if (!space) return [];
      return [
        ["加入為專案", "folder-plus", () => {
          const folder = place(space, panes());
          return this.save((d) => d.projects.push({ id: newId(), name: space.named ? space.name : base(folder), folder, color: COLORS[d.projects.length % COLORS.length], machine: space.machine ?? undefined }));
        }],
        ["重新命名", "square-pen", () => run("space.rename", { id: space.id })],
        ["關閉", "x", () => run("space.close", { id: space.id })],
      ];
    }
    if (!p) return [];
    const local = !p.machine;
    return [
      [s ? "切換到這裡" : "開啟", "folder", () => open(p, s)],
      ["啟動…", "terminal", () => openOverlay({ mod: "projects", kind: "popup", width: 300, height: 440, props: { view: "launcher", project: p.id, space: s?.id } })],
      ["新 worktree…", "git-branch", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280,
        props: s ? { space: s.id, action: "new" } : { folder: p.folder, machine: p.machine ?? null, action: "new" } })],
      null,
      [p.pinned ? "取消釘選" : "釘選到最上面", p.pinned ? "pin-off" : "pin", () => this.save((d) => {
        const x = d.projects.find((y) => y.id === p.id);
        if (x) { if (x.pinned) delete x.pinned; else x.pinned = true; }
      })],
      ["上移", "mods/projects/arrow-up.svg", () => this.shift(p, -1)],
      ["下移", "mods/projects/arrow-down.svg", () => this.shift(p, 1)],
      ["重新命名…", "square-pen", () => this.dialog("edit", { project: p.id, field: "name" })],
      ["設定群組…", "layers", () => this.dialog("edit", { project: p.id, field: "group" })],
      ["環境變數…", "settings", () => this.dialog("env", { project: p.id })],
      null,
      ...(local ? [["在檔案總管開啟", "folder", () => exec("explorer", [p.folder.replace(/\//g, "\\")])],
        ["在 VS Code 開啟", "square", () => edit(p.folder)]] : []),
      ...(s ? [["關閉專案", "x", () => run("space.close", { id: s.id })]] : []),
      // Removing drops its colour, group, variables and pin too: the first click only asks.
      [this.confirmRemove ? "確定移除？再點一次" : "從清單移除", "archive", () => {
        if (!this.confirmRemove) { this.confirmRemove = true; return KEEP; }
        return this.save((d) => { d.projects = d.projects.filter((x) => x.id !== p.id); });
      }],
    ];
  }

  key(e, cx) {
    const runnable = this.items().filter(Boolean);
    if (e.key === "escape") { this.close(); cx.stop_propagation(); }
    else if (!runnable.length) return;
    else if (e.key === "down") { this.selected = (this.selected + 1) % runnable.length; cx.notify(); }
    else if (e.key === "up") { this.selected = (this.selected - 1 + runnable.length) % runnable.length; cx.notify(); }
    else if (e.key === "enter" && runnable[this.selected]) this.act(runnable[this.selected][2], cx);
  }

  render() {
    const t = theme();
    const p = this.project;
    let n = -1;
    const rows = this.items().map((item, i) => {
      if (!item) return div().id(`sep-${i}`).h(1).mx(2).my(2).flex_none().bg(t.border);
      const [label, icon, action] = item;
      const k = ++n;
      const on = k === this.selected;
      return h_flex().id(`item-${i}`).h(26).flex_none().px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .text_color(t.foreground).when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.selected))
        .on_click((_e, cx) => this.act(action, cx))
        .child(svg(icon.includes("/") ? icon : `mods/workspace-chrome/${icon}.svg`).size(14).text_color(t.muted))
        .child(div().flex_1().truncate().child(label));
    });
    return v_flex().id("projects-menu").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().bg(t.popover).p(4).text_size(12.5)
      .when(Boolean(p), (el) => el
        .child(v_flex().px(8).pt(4).pb(6).gap(0)
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).truncate().child(p.name))
          .child(div().font_family("JetBrains Mono").text_size(10.5).text_color(t.dim).truncate().child(p.machine ? `${p.machine}:${p.folder}` : p.folder)))
        .child(div().h(1).mx(2).mb(2).bg(t.border)))
      .children(rows)
      .when(Boolean(p) && !props().config && !props().tab && !props().space, (el) => el
        .child(div().h(1).mx(2).my(2).bg(t.border))
        .child(h_flex().h(26).flex_none().px(8).gap(8).items_center()
          .children(COLORS.map((c) => div().id(`color-${c}`).size(16).flex_none().rounded_full().bg(c).cursor_pointer()
            .hover((d) => d.border_2().border_color(t.muted))
            .when(p.color === c, (d) => d.border_2().border_color(t.foreground))
            .on_click(() => this.act(() => this.save((d) => { const x = d.projects.find((y) => y.id === p.id); if (x) x.color = c; })))))));
  }
}

