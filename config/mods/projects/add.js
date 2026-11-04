// 新增專案: an in-app folder picker, { view: "add" }. Roots are the parent folders of
// the saved local projects; typing filters their subfolders, or (a path) lists that
// path's folders. Up/Down move, Tab / Right / double-click enter a folder, Backspace on a trailing
// "\" / Alt+Up / the "↑" button go up (from a drive root back to the drive list), Enter adds, Esc closes.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme, notify, exec, home, pickFolder } from "herdr";
import { COLORS, loadProjects, updateProjects, newId, norm, base } from "./store.js";

const MONO = "JetBrains Mono";
const ROWS = 9, ROW = 26;
const WEEK = 7 * 24 * 3600 * 1000;
const LIST = `const fs=require('fs'),p=require('path');const d=process.argv[1];
try{console.log(JSON.stringify(fs.readdirSync(d,{withFileTypes:true})
.filter(e=>e.isDirectory()&&!e.name.startsWith('.')&&!e.name.startsWith('$')&&e.name!=='System Volume Information')
.map(e=>{let m=0;try{m=fs.statSync(p.join(d,e.name)).mtimeMs}catch{}return{name:e.name,mtime:m}})))}catch{console.log('[]')}`;
const DRIVES = `const fs=require('fs');const o=[];for(let i=65;i<91;i++){const L=String.fromCharCode(i);try{if(fs.existsSync(L+':'+String.fromCharCode(92)))o.push(L)}catch{}}console.log(JSON.stringify(o))`;
const MKDIR = "require('fs').mkdirSync(process.argv[1],{recursive:true})";

const bs = (p) => p.replace(/\//g, "\\");
const trim = (p) => p.replace(/[\\/]+$/, "");
const join = (dir, name) => `${trim(dir)}\\${name}`;
const isRoot = (p) => /^[A-Za-z]:\\?$/.test(p);
const parentOf = (p) => { const s = trim(bs(p)); const i = s.lastIndexOf("\\"); if (i < 0) return ""; const d = s.slice(0, i); return isRoot(d) ? d + "\\" : d; };
// The folder a path means: "C:" is the drive root, never the drive's current directory.
const folderOf = (p) => (isRoot(p) ? p.slice(0, 2) + "\\" : trim(bs(p)));
// Where "up" goes from a folder: its parent, or "" (the drive list) from a drive root.
const upOf = (dir) => { const d = folderOf(dir); if (isRoot(d) || !d) return ""; const par = parentOf(d); return par.length < 3 ? "" : par; };
// The input text that shows a folder.
const show = (dir) => { if (!dir) return ""; const f = folderOf(dir); return f.endsWith("\\") ? f : f + "\\"; };
const looksLikePath = (q) => /[\\/:]/.test(q);

const button = (t, id, text, primary, action) => h_flex().id(id).h(22).px(8).items_center().rounded(4)
  .border_1().border_color(primary ? t.foreground : t.input)
  .text_color(primary ? t.foreground : t.muted).text_size(11.5).cursor_pointer()
  .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);


// Chords the single-line Input may keep for itself (caret movement, indent) before an on_key_down above it
// hears them: bound as actions under a key context of this view, the way studio-chat does for its menus.
const CTX = "ProjectsAdd";
const CHORDS = [
  { keystroke: "up", action: "projects-add-prev" },
  { keystroke: "down", action: "projects-add-next" },
  { keystroke: "tab", action: "projects-add-enter" },
  { keystroke: "alt-up", action: "projects-add-up" },
  { keystroke: "escape", action: "projects-add-close" },
].map((b) => ({ ...b, context: CTX }));
let chordsBound = false;

export class Add {
  init(cx) {
    this.roots = [];
    this.drives = [];
    this.drivesReady = false;
    this.projects = [];
    this.cache = new Map();   // dir -> [{name, mtime}] | null (reading)
    this.hi = 0;
    this.auto = true;         // the highlight follows the default until a key or click moves it
    this.top = 0;             // first visible row
    this.reveal = false;      // scroll the highlighted row into view on the next render
    this.prev = "";           // the input text as last seen, to tell a Backspace on "\" from a typed edit
    this.ready = false;
    this.busy = false;
    if (!chordsBound) {
      chordsBound = true;
      try { cx.bind_keys(CHORDS); } catch (e) { console.log("projects-add: chords not installed:", e?.message ?? e); }
    }
    this.input = InputState.new({ placeholder: "資料夾名稱或完整路徑" });
    this.input.on("change", (_e, cx) => {
      const v = this.input.value();
      if (v === this.prev) return;
      const was = this.prev;
      this.prev = v;
      // Backspace right after a trailing "\" goes up a level instead of just eating the slash.
      if (was.endsWith("\\") && v === was.slice(0, -1) && looksLikePath(was)) return this.up(cx, was);
      this.auto = true; this.top = 0;
      this.want(cx);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.accept(cx));
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      const data = await loadProjects();
      this.projects = data.projects;
      const count = new Map();
      for (const p of data.projects) {
        if (p.machine || !p.folder) continue;
        const dir = parentOf(p.folder);
        if (!dir) continue;
        const k = dir.toLowerCase();
        const e = count.get(k) ?? { dir, n: 0 };
        e.n++;
        count.set(k, e);
      }
      this.roots = [...count.values()].sort((a, b) => b.n - a.n).map((e) => e.dir);
      if (!this.roots.length) this.roots = [bs(home())];
      this.ready = true;
      this.want(cx);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      try {
        const r = await exec("node", ["-e", DRIVES]);
        this.drives = JSON.parse(r.stdout.trim() || "[]").map((L) => `${L}:\\`);
      } catch {}
      this.drivesReady = true;
      cx.notify();
    });
    this.input.focus();
    cx.timer.after(300, () => this.input.focus());
  }

  // Starts reading whatever folders the current input needs.
  want(cx) {
    const q = this.input.value().trim();
    const dirs = looksLikePath(q) ? [this.target(q).dir] : this.roots;
    for (const d of dirs) this.load(d, cx);
  }

  load(dir, cx) {
    if (!dir || this.cache.has(dir.toLowerCase())) return;
    const key = dir.toLowerCase();
    this.cache.set(key, null);
    cx.spawn(async (cx) => {
      let list = [];
      try {
        const r = await exec("node", ["-e", LIST, dir]);
        list = JSON.parse(r.stdout.trim() || "[]");
      } catch {}
      this.cache.set(key, list);
      cx.notify();
    });
  }

  // For a path-like input: the folder to list and the part typed after it.
  target(q) {
    let s = bs(q);
    if (/^[A-Za-z]:$/.test(s)) s += "\\";
    if (/\\$/.test(s)) return { dir: s, seg: "" };
    const i = s.lastIndexOf("\\");
    if (i < 0) return { dir: s, seg: "" };
    let dir = s.slice(0, i);
    if (/^[A-Za-z]:$/.test(dir)) dir += "\\";
    return { dir, seg: s.slice(i + 1) };
  }

  taken(path) {
    const n = norm(path);
    return this.projects.some((p) => !p.machine && norm(p.folder) === n);
  }

  // Rows: head / self / up / drive / dir / create / note. self, up, drive, dir and create can be picked.
  rows() {
    const q = this.input.value().trim();
    const rows = [];
    const dirRow = (dir, e) => ({ kind: "dir", name: e.name, path: join(dir, e.name), fresh: Date.now() - e.mtime < WEEK });
    if (looksLikePath(q)) {
      const { dir, seg } = this.target(q);
      const list = this.cache.get(dir.toLowerCase());
      const s = seg.toLowerCase();
      const here = folderOf(dir);
      if (!seg && !this.taken(here)) rows.push({ kind: "self", path: here });
      rows.push({ kind: "up", path: "..", toDrives: !upOf(dir) });
      if (list === undefined || list === null) rows.push({ kind: "note", text: "讀取中…" });
      else {
        const all = list.filter((e) => !this.taken(join(dir, e.name)));
        const hit = all.filter((e) => e.name.toLowerCase().includes(s))
          .sort((a, b) => (b.name.toLowerCase() === s) - (a.name.toLowerCase() === s) || (b.name.toLowerCase().startsWith(s) - a.name.toLowerCase().startsWith(s)));
        hit.forEach((e) => rows.push(dirRow(dir, e)));
        if (!hit.length && !seg) rows.push({ kind: "note", text: "沒有子資料夾" });
        const exists = list.some((e) => e.name.toLowerCase() === s) || !seg;
        if (!exists) rows.push({ kind: "create", name: seg, path: trim(bs(q)) });
      }
      return rows;
    }
    const s = q.toLowerCase();
    if (!q) {
      rows.push({ kind: "head", text: "磁碟", count: this.drivesReady ? this.drives.length : null });
      if (!this.drivesReady) rows.push({ kind: "note", text: "讀取中…" });
      this.drives.forEach((d) => rows.push({ kind: "drive", name: d, path: d }));
    }
    let loading = !this.ready;
    let exact = false;
    for (const root of this.roots) {
      const list = this.cache.get(root.toLowerCase());
      if (list === undefined || list === null) { loading = true; continue; }
      if (list.some((e) => e.name.toLowerCase() === s)) exact = true;
      const hit = list.filter((e) => !this.taken(join(root, e.name)) && (!s || e.name.toLowerCase().includes(s)));
      if (!hit.length && s) continue;
      rows.push({ kind: "head", text: root, count: hit.length });
      hit.forEach((e) => rows.push(dirRow(root, e)));
    }
    if (loading) rows.push({ kind: "note", text: "讀取中…" });
    else if (!rows.length && !q) rows.push({ kind: "note", text: "沒有可加入的資料夾，輸入路徑試試" });
    if (q && !loading && !exact && this.roots[0]) rows.push({ kind: "create", name: q, path: join(this.roots[0], q) });
    return rows;
  }

  selectable(rows) {
    return rows.filter((r) => r.kind !== "head" && r.kind !== "note");
  }

  // With a folder open and nothing typed after it, the folder itself; otherwise the first match.
  autoHi(sel) {
    if (sel[0]?.kind === "self") return 0;
    return Math.max(0, sel.findIndex((r) => r.kind === "dir" || r.kind === "drive" || r.kind === "create"));
  }

  move(d, cx) {
    const sel = this.selectable(this.rows());
    if (this.auto) this.hi = this.autoHi(sel);
    if (sel.length) this.hi = (this.hi + d + sel.length) % sel.length;
    this.auto = false;
    this.reveal = true;
    cx.notify();
  }

  // Put `v` in the input (cursor at the end) and list what it names.
  set(v, cx) {
    this.prev = v;
    this.input.set_value(v);
    this.input.set_selected_range({ start: v.length, end: v.length });
    this.auto = true; this.hi = 0; this.top = 0;
    this.want(cx);
    this.input.focus();
    cx.notify();
  }

  enter(path, cx) { this.set(show(path), cx); }

  canUp() { return looksLikePath(this.input.value().trim()); }

  // One level up; from a drive root back to the start view with the drive list.
  up(cx, q) {
    q = (q ?? this.input.value()).trim();
    if (!looksLikePath(q)) return;
    const par = upOf(this.target(q).dir);
    this.set(par ? show(par) : "", cx);
  }

  // Tab / Right / double-click: go into the highlighted folder or drive.
  complete(cx) {
    const sel = this.selectable(this.rows());
    const pick = sel[this.auto ? this.autoHi(sel) : this.hi];
    if (!pick) return;
    if (pick.kind === "dir" || pick.kind === "drive") this.enter(pick.path, cx);
    else if (pick.kind === "up") this.up(cx);
  }

  accept(cx) {
    const sel = this.selectable(this.rows());
    const pick = sel[this.auto ? this.autoHi(sel) : this.hi];
    if (!pick || this.busy) return;
    if (pick.kind === "self" || pick.kind === "dir") return this.add(pick.path, cx);
    if (pick.kind === "up") return this.up(cx);
    if (pick.kind === "drive") return this.enter(pick.path, cx);
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("node", ["-e", MKDIR, pick.path]);
        if (r.code !== 0) throw new Error(r.stderr || "mkdir failed");
      } catch (e) {
        this.busy = false;
        notify({ title: "無法建立資料夾", body: String(e.message ?? e), level: "error" });
        cx.notify();
        return;
      }
      this.add(pick.path, cx);
    });
  }

  // A mouse press on a row: folders and drives highlight (double-click enters), the rest act at once.
  press(r, clicks, cx) {
    const sel = this.selectable(this.rows());
    const i = sel.findIndex((x) => x.kind === r.kind && x.path === r.path);
    if (i < 0) return;
    this.hi = i; this.auto = false;
    if (r.kind === "dir" || r.kind === "drive") {
      if (clicks >= 2) this.enter(r.path, cx);
      else { this.input.focus(); cx.notify(); }
    } else this.accept(cx);
  }

  wheel(e, cx) {
    const dy = e.delta?.y ?? 0;
    if (!dy) return;
    const step = Math.min(3, Math.max(1, Math.round(Math.abs(dy) / ROW)));
    this.top += dy > 0 ? -step : step;
    this.reveal = false;
    cx.notify();
  }

  // Same data path as the sidebar's old flow.
  add(folder, cx) {
    if (this.adding) return;
    this.adding = true;
    const id = props().overlay;
    const key = norm(folder);
    // The write must finish before closeOverlay, which cancels this view's pending work.
    updateProjects((d) => {
      if (d.projects.some((p) => !p.machine && norm(p.folder) === key)) return;
      d.projects.push({ id: newId(), name: base(folder), folder, color: COLORS[d.projects.length % COLORS.length] });
    }).catch((e) => notify({ title: "無法儲存專案", body: String(e.message ?? e), level: "error" }))
      .finally(() => closeOverlay(id));
  }

  system(cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "加入專案" });
      if (folder) this.add(folder, cx);
    });
  }

  key(e, cx) {
    const k = e.key;
    if (k === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); }
    else if (k === "down") { this.move(1, cx); cx.stop_propagation(); }
    else if (k === "up") { if (e.modifiers?.alt) this.up(cx); else this.move(-1, cx); cx.stop_propagation(); }
    else if (k === "tab") { this.complete(cx); cx.stop_propagation(); }
    else if (k === "right" && !e.modifiers?.shift && !e.modifiers?.control && !e.modifiers?.alt) { this.complete(cx); cx.stop_propagation(); }
  }

  row(r, sel, t) {
    if (r.kind === "head") {
      return h_flex().h(ROW).flex_none().pt(6).px(8).gap(8).items_center()
        .font_family(MONO).text_size(10).font_medium().text_color(t.dim)
        .child(div().flex_none().max_w(260).truncate().child(r.text.toUpperCase()))
        .child(div().flex_1().h(1).bg(t.border))
        .when(r.count != null, (el) => el.child(div().flex_none().child(String(r.count))));
    }
    if (r.kind === "note") return h_flex().h(ROW).flex_none().px(10).items_center().text_size(11.5).text_color(t.dim).child(r.text);
    const label = {
      self: () => h_flex().flex_1().min_w(0).gap(8).items_center()
        .child(div().flex_none().child("＋ 加入目前資料夾"))
        .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(t.dim).child(r.path)),
      up: () => div().flex_1().min_w(0).truncate().child(r.toDrives ? "↑ 上一層（回到磁碟清單）" : "↑ 上一層"),
      create: () => div().flex_1().min_w(0).truncate().child(`＋ 建立「${r.name}」新資料夾並加入`),
      drive: () => div().flex_1().min_w(0).truncate().font_family(MONO).child(r.name),
      dir: () => div().flex_1().min_w(0).truncate().child(r.name),
    }[r.kind]();
    const muted = r.kind === "create" || r.kind === "up";
    return h_flex().id(`add-${r.kind}-${r.path}`).h(ROW).flex_none().px(10).gap(8).items_center().rounded(4).cursor_pointer()
      .text_size(12.5).text_color(sel ? t.foreground : muted ? t.muted : t.foreground)
      .when(sel, (el) => el.bg(t.selected)).when(!sel, (el) => el.hover((s) => s.bg(t.hover)))
      .on_mouse_down("left", (e, cx) => this.press(r, e.click_count ?? 1, cx))
      .child(label)
      .when(r.fresh, (el) => el.child(div().flex_none().font_family(MONO).text_size(10).text_color(t.dim).child("新的")))
      .when(r.kind === "dir" || r.kind === "drive", (el) => el.child(div().flex_none().font_family(MONO).text_size(11).text_color(t.dim).child("›")));
  }

  render() {
    const t = theme();
    const rows = this.rows();
    const sel = this.selectable(rows);
    if (this.auto) this.hi = this.autoHi(sel);
    if (this.hi >= sel.length) this.hi = Math.max(0, sel.length - 1);
    const cur = sel[this.hi];
    if (this.reveal) {
      const at = rows.indexOf(cur);
      if (at >= 0) {
        if (at < this.top) this.top = at;
        else if (at >= this.top + ROWS) this.top = at - ROWS + 1;
      }
      this.reveal = false;
    }
    this.top = Math.max(0, Math.min(this.top, rows.length - ROWS));
    const shown = rows.slice(this.top, this.top + ROWS);
    const canUp = this.canUp();
    return v_flex().id("projects-add").track_focus(this.handle).key_context(CTX).on_key_down((e, cx) => this.key(e, cx))
      .on_action("projects-add-prev", (_e, cx) => { this.move(-1, cx); cx.stop_propagation(); })
      .on_action("projects-add-next", (_e, cx) => { this.move(1, cx); cx.stop_propagation(); })
      .on_action("projects-add-enter", (_e, cx) => { this.complete(cx); cx.stop_propagation(); })
      .on_action("projects-add-up", (_e, cx) => { this.up(cx); cx.stop_propagation(); })
      .on_action("projects-add-close", (_e, cx) => { closeOverlay(props().overlay); cx.stop_propagation(); })
      .w_full().min_h(0).p(10).gap(6).bg(t.popover).text_color(t.foreground)
      .child(h_flex().h(20).items_center().gap(6).px(2)
        .child(div().flex_shrink(0).text_size(12.5).font_semibold().child("新增專案"))
        .child(div().flex_1()))
      .child(h_flex().h(28).gap(6).items_center()
        .child(h_flex().h(28).flex_1().min_w(0).px(8).gap(8).items_center().rounded(4).border_1().border_color(t.dim).bg(t.surface)
          .child(Input.new(this.input).flex_1().h(24).font_family(MONO).text_size(12).text_color(t.foreground))
          .child(div().flex_none().font_family(MONO).text_size(10).text_color(t.dim).child("Tab 進入")))
        .child(div().id("add-up-btn").size(26).flex_none().flex().items_center().justify_center().rounded(4)
          .border_1().border_color(canUp ? t.input : t.border).font_family(MONO).text_size(13).text_color(canUp ? t.muted : t.dim)
          .when(canUp, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => this.up(cx)).child("↑")))
      .child(v_flex().id("add-list").h(ROWS * ROW).flex_none().overflow_hidden()
        .on_scroll_wheel((e, cx) => this.wheel(e, cx))
        .children(shown.map((r) => this.row(r, r === cur, t))))
      .child(h_flex().h(24).items_end().gap(6)
        .child(div().id("add-system").flex_1().text_size(11.5).text_color(t.dim).cursor_pointer()
          .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.system(cx)).child("用系統選擇器…"))
        .child(div().font_family(MONO).text_size(10).text_color(t.dim).child("Esc"))
        .child(button(t, "add-go", "↵ 加入", true, (_e, cx) => this.accept(cx))));
  }
}
