// The Studio top bar, the only bar: over the sidebar, its toggle and where you
// are (space, branch); then the space's tabs, + for the projects launcher, the
// Files/Changes panel buttons, settings and the window buttons. The side panel
// is remembered per space, as in Herdr's tabs. A double-click renames a tab in
// place: Enter or clicking away keeps it, Esc leaves it, empty goes back to its number.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, updates, exec, appHome, readTextFile, notify } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const RAIL = 44;

export default class StudioBar extends View {
  init(_initial, cx) {
    this.pressed = null;
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    this.editing = null;
    this.name = InputState.new();
    this.name.on("submit", (_e, cx) => this.rename(cx));
    this.name.on("blur", (_e, cx) => this.rename(cx));
    try { this.applied = JSON.parse(localStorage.getItem("applied") ?? "{}"); } catch { this.applied = {}; }
    this.syncing = false;
    this.sig = "";
    this.hoverTab = null;
    cx?.timer?.every(10000, (cx) => this.syncNames(cx));
    this.syncNames(cx);
  }

  // A /rename of a Claude Code session names its tab. Off the render path, one run at a time.
  syncNames(cx) {
    if (this.syncing) return;
    this.syncing = true;
    cx.spawn(async () => {
      try {
        // Launch-profile names (e.g. 「Claude Code（接續上一個）」) are what the launcher gives a
        // new tab, not a name the owner chose: a session name may replace them.
        try {
          const raw = await readTextFile(`${appHome().replace(/\\/g, "/")}/studio/profiles.json`);
          this.profileNames = new Set((JSON.parse(raw)?.profiles ?? []).map((x) => x.name).filter(Boolean));
        } catch {}
        const r = await exec("node", [`${appHome()}/studio/session-names.mjs`]);
        if (r.code === 0) {
          const names = JSON.parse(r.stdout);
          const sig = JSON.stringify(names);
          if (sig !== this.sig) { this.sig = sig; setShared("studio.sessions", names); }
          this.recordSessions(names);
          this.applyNames(names);
        }
      } catch {}
      this.syncing = false;
    });
  }

  // Remembers, per folder, the Claude sessions open there, so reopening a closed project can
  // resume them (projects/store.js). A folder with no live session keeps its last list.
  recordSessions(names) {
    const all = panes();
    const tabIndex = new Map(spaces().flatMap((s) => s.tabs ?? []).map((c) => [c.id, c.index ?? 0]));
    const found = {};
    for (const [addr, info] of Object.entries(names ?? {})) {
      if (!info?.session || !info?.cwd) continue;
      const key = info.cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      const p = all.find((x) => x.terminal === addr);
      (found[key] ??= []).push({ session: info.session, name: info.name ?? null, order: p ? tabIndex.get(p.tab) ?? 0 : 0 });
    }
    const prev = shared("studio.lastSessions") ?? {};
    const next = { ...prev };
    let changed = false;
    for (const [key, list] of Object.entries(found)) {
      list.sort((a, b) => a.order - b.order);
      const sessions = list.map(({ session, name }) => ({ session, name }));
      const old = (prev[key] ?? []).map(({ session, name }) => ({ session, name }));
      if (JSON.stringify(old) === JSON.stringify(sessions)) continue;
      next[key] = sessions.map((x) => ({ ...x, at: Date.now() }));
      changed = true;
    }
    if (changed) setShared("studio.lastSessions", next);
  }

  applyNames(names) {
    const all = panes();
    const byTab = new Map();
    for (const [addr, info] of Object.entries(names ?? {})) {
      const p = all.find((x) => x.terminal === addr);
      if (!p || !info?.name) continue;
      (byTab.get(p.tab) ?? byTab.set(p.tab, []).get(p.tab)).push({ addr, info, p });
    }
    // A /rename always names the tab. An automatic (derived) name only names a tab that has no
    // name of its own yet (a new tab with a session), or one this bar named automatically
    // before and nobody renamed since: a tab the owner renamed by hand keeps its name.
    const tabs = new Map(spaces().flatMap((s) => s.tabs ?? []).map((c) => [c.id, c]));
    let changed = false;
    for (const [tab, list] of byTab) {
      const pick = list.find((x) => x.p.focused) ?? list[0];
      const { addr, info } = pick;
      const c = tabs.get(tab);
      if (!c || this.editing === tab) continue;
      const last = this.applied[addr];
      if (last?.name === info.name && last?.session === info.session) continue;
      if (c.named && c.name === info.name) { this.applied[addr] = { name: info.name, session: info.session, tab }; changed = true; continue; }
      const ours = c.named && last && last.tab === tab && c.name === last.name;
      const launcher = c.named && this.profileNames?.has(c.name);
      if (info.source === "derived" && c.named && !ours && !launcher) continue;
      this.applied[addr] = { name: info.name, session: info.session, tab };
      changed = true;
      run("tab.rename", { id: tab, name: info.name });
    }
    if (changed) try { localStorage.setItem("applied", JSON.stringify(this.applied)); } catch {}
  }

  // A Claude Code session → a Codex tab: studio/handoff.mjs writes a masked snapshot (after
  // better-agent-terminal's handoff), then Codex opens in the session's folder; its first turn only checks.
  handoff({ session, cwd, space }, cx) {
    if (this.handingOff) { notify({ title: "轉交進行中", body: "請等上一個轉交完成", level: "warning" }); return; }
    this.handingOff = true;
    notify({ title: "轉交中…", body: "正在建立快照" });
    cx.spawn(async () => {
      try {
      const args = [`${appHome()}/studio/handoff.mjs`, "--session", session];
      if (cwd) args.push("--cwd", cwd);
      let j;
      try { j = JSON.parse((await exec("node", args)).stdout); } catch (e) { j = { ok: false, error: String(e?.message ?? e) }; }
      if (!j.ok) { notify({ title: "無法轉交給 Codex", body: j.error, level: "error" }); return; }
      run("tab.new", { name: j.name, space, folder: j.cwd ?? undefined, argv: j.argv, task: j.task });
      notify({ title: "已轉交給 Codex", body: `快照 ${j.records} 筆訊息 · 遮罩 ${j.redactions} 處；Codex 第一輪只檢查、不改檔案。` });
      } catch (e) {
        notify({ title: "無法轉交給 Codex", body: String(e?.message ?? e), level: "error" });
      } finally { this.handingOff = false; }
    });
  }

  label(c) {
    const program = panes().find((p) => p.tab === c.id && p.program?.agent)?.program ?? panes().find((p) => p.tab === c.id)?.program;
    return { program, name: c.named ? c.name : program?.name ?? `分頁 ${c.index}` };
  }

  // Starts with what the tab shows; left unchanged, an unnamed tab stays unnamed.
  startRename(c, cx) {
    const { name } = this.label(c);
    this.editing = c.id;
    this.original = c.named ? null : name;
    this.name.set_value(name);
    this.name.set_selected_range({ start: 0, end: name.length });
    this.name.focus();
    cx.notify();
  }

  rename(cx, keep = true) {
    const id = this.editing;
    if (!id) return;
    this.editing = null;
    const name = this.name.value().trim();
    if (keep && name !== this.original) run("tab.rename", { id, name });
    cx.notify();
  }

  // To the rail, or back to the width it had.
  toggleSidebar() {
    const width = find(layout(), "sidebar")?.size?.px ?? 260;
    if (width >= 160) setShared("sidebar.width", width);
    setShared("sidebar.collapsed", width >= 160);
    run("layout.resize", { id: "sidebar", px: width >= 160 ? RAIL : shared("sidebar.width") ?? 260 });
  }

  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render(cx) {
    const t = theme();
    const space = spaces().find((p) => p.active);
    const shown = space?.tabs ?? [];
    // The tab menu's 重新命名 asks for it here, in place.
    const asked = shared("studio.rename");
    if (asked) {
      setShared("studio.rename", null);
      const c = shown.find((x) => x.id === asked);
      if (c) this.startRename(c, cx);
    }
    // The tab menu's 轉交 → Codex.
    const handoff = shared("studio.handoff");
    if (handoff) { setShared("studio.handoff", null); this.handoff(handoff, cx); }
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    const side = sidebar && !sidebar.hidden ? sidebar.size?.px ?? 260 : 0;
    const narrow = side > 0 && side < 160;
    const stop = (_e, cx) => cx.stop_propagation();
    // Icon buttons are 26px squares: no border at rest, t.input border and fg on hover.
    const icon = (id, glyph, tip, action, on = false, bare = false) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(4)
      .border_1().border_color(on ? t.input : "#00000000")
      .text_color(on ? t.foreground : t.dim).when(on, (el) => el.bg(t.selected))
      .hover((s) => s.text_color(t.foreground).when(!bare, (x) => x.border_color(t.input)))
      .on_mouse_down("left", stop).tooltip(tip).on_click(action).child(glyph);
    const MONO = "JetBrains Mono";

    const tab = (c, i) => {
      const { program, name } = this.label(c);
      if (this.editing === c.id) return h_flex().id(`tab-${c.id}`).h_full().w(Math.max(120, name.length * 8 + 40)).px(10).items_center().flex_none()
        .bg(t.canvas).border_r(1).border_color(t.border)
        .on_mouse_down("left", stop)
        .on_key_down((e, cx) => { if (e.keystroke === "escape") { cx.stop_propagation(); this.rename(cx, false); } })
        .child(Input.new(this.name).flex_1().h(22).text_size(12.5).text_color(t.foreground));
      const dot = c.status === "working" ? t.working : c.status === "blocked" ? t.blocked : null;
      return h_flex().id(`tab-${c.id}`).relative().on_hover((on, cx) => { const was = this.hoverTab; this.hoverTab = on ? c.id : (was === c.id ? null : was); if (this.hoverTab !== was) cx.notify(); }).h_full().px(14).gap(8).items_center().flex_none().text_size(12.5)
        .border_r(1).border_color(t.border).bg(c.active ? t.canvas : "#00000000").text_color(c.active ? t.foreground : t.muted)
        .when(!c.active, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) this.startRename(c, cx); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from === i && !c.active) run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          // A tab running Claude Code (studio.sessions, from session-names.mjs) can be handed to Codex.
          const live = shared("studio.sessions") ?? {};
          const p = panes().filter((x) => x.tab === c.id).sort((a, b) => Number(b.focused) - Number(a.focused)).find((x) => live[x.terminal]?.session);
          const s = p ? live[p.terminal] : null;
          openOverlay({ mod: "projects", kind: "popup", width: 180, height: s ? 128 : 100, props: { view: "menu", tab: { id: c.id, space: space.id, session: s?.session ?? undefined, cwd: s?.cwd ?? undefined } } });
        })
        .when(c.active, (el) => el.child(div().absolute().top(0).left(0).right(0).h(1).bg(t.foreground)))
        .when(Boolean(dot), (el) => el.child(div().size(6).flex_none().rounded(3).bg(dot)))
        .child(div().flex_none().font_family(MONO).text_size(10).text_color(t.dim).child(String(c.index ?? i + 1).padStart(2, "0")))
        .child(div().max_w(180).truncate().child(c.zoomed ? `${name} ⤢` : name))
        .child(div().id(`close-${c.id}`).size(16).flex_none().flex().items_center().justify_center().rounded(3).text_color(t.dim)
          .when(!c.active && this.hoverTab !== c.id, (el) => el.opacity(0))
          .hover((s) => s.bg(t.selected).text_color(t.foreground))
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); })
          .child(svg("mods/pane/close.svg").size(10)));
    };

    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, tip, glyph) => {
      const on = Boolean(panel && !panel.hidden && body?.active === id);
      return icon(`panel-${id}`, svg(glyph).size(14), tip, () => {
        if (on) run("layout.hide", { id: "panel" });
        else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
      }, on);
    };

    // macOS keeps its window buttons over the bar's top left.
    const lights = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen ? 76 : 0;
    const branch = space?.branch && !/^(main|master)$/.test(space.branch) ? space.branch : "";
    const where = h_flex().h_full().flex_none().pl(Math.max(8, lights)).pr(8).gap(6).items_center()
      .when(side > 0, (el) => el.w(Math.max(side, RAIL)).border_r(1).border_color(t.border))
      .child(icon("sidebar-toggle", svg("mods/workspace-chrome/sidebar.svg").size(14), "收合側欄  Ctrl+Shift+B", () => this.toggleSidebar()))
      .when(!narrow && Boolean(space), (el) => el
        .child(div().flex_none().font_semibold().text_size(13).text_color(t.foreground).child("herdr"))
        .child(div().flex_none().text_size(13).text_color(t.input).child("/"))
        .child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(space.name)));

    return h_flex().size_full().min_w(0).gap(0).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .child(where)
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().overflow_x_scrollbar()
        .on_scroll_wheel((e) => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
        .children(shown.map(tab))
        .child(h_flex().id("tab-new").h_full().px(12).flex_none().items_center().text_color(t.dim).border_r(1).border_color(t.border)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop).tooltip("新分頁：啟動 agent 或終端機")
          .on_click(() => openOverlay({ mod: "projects", kind: "popup", width: 300, height: 440, props: { view: "launcher", space: space?.id } }))
          .child(svg("mods/workspace-chrome/plus.svg").size(13))))
      .child(h_flex().flex_none().pr(6).gap(4).items_center()
        .when(enabled.includes("files"), (el) => el.child(panelButton("files", "檔案", "mods/files/file.svg")))
        .when(enabled.includes("changes"), (el) => el.child(panelButton("changes", "變更", "mods/changes/changes.svg")))
        .child(div().relative().child(icon("settings", svg("mods/workspace-chrome/settings.svg").size(14), "設定  Ctrl+,", () => run("app.settings")))
          .when(Boolean(updates().app.ready), (el) => el.child(div().absolute().top(3).right(3).size(6).rounded_full().bg(t.accent)))))
      .when(w?.buttons, (el) => el.child(h_flex().h_full().flex_none().items_center().pl(4).ml(2).border_l(1).border_color(t.border)
        .child(icon("minimize", svg("mods/studio-bar/win-min.svg").size(14), "最小化", () => run("window.minimize"), false, true))
        .child(icon("maximize", svg(`mods/studio-bar/${w.maximized ? "win-restore" : "win-max"}.svg`).size(14), "最大化", () => run("window.maximize"), false, true))
        .child(icon("close-window", svg("mods/studio-bar/win-close.svg").size(14), "關閉", () => run("window.close"), false, true))));
  }
}
