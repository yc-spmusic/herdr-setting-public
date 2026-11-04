// Studio chat: a Claude Agent SDK conversation inside a tab. The agent runs in the
// sidecar (studio/chat/server.mjs); this mod long-polls its event log and draws it.
//
// Opened by the projects launcher for profiles with kind "chat":
//   tab.new { space, name, mod: "studio-chat", props: { key, project, projectName, cwd, profile, model, permissionMode } }
// `key` names this tab: the session it last used is remembered under it, so a restored
// tab comes back to the same conversation.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { props, theme, settings, notify, playSound, window, focused, panes, nextCommand, run, exec, appHome, spaces } from "herdr";
import { ensureSidecar, api } from "./client.js";
import { Transcript } from "./items.js";
import { MODES, modeColor, shortModel, fmtTokens, fmtCost, ago, icon, alpha, claudeMark, codexMark, row, detailView, lines, chatTheme, KIND_COLOR } from "./ui.js";
import { MODEL_ROWS, describe, pickerEntries, sdkRow, EFFORTS } from "./models.js";
import { OWN_COMMANDS, mergeCommands, filterCommands, layout } from "./slash.js";
import { ApiKeyForm, authBar, hostOf } from "./apikey.js";
import { MOCK_AUTH_NAMES, MOCK_CLI, MOCK_KEY_MISSING, seedMock, seedAutoContinue, MOCK_PERMISSION, MOCK_USAGE, MOCK_SDK_COMMANDS, MOCK_LIMIT_WAIT, MOCK_FORK_PROMPT, MOCK_HANDOFF } from "./mock.js";

const POLL_MS = 20000;
const EFFORT_ZH = { low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" }; // display only

// Keys for the open menus, as key-binding actions. A multi-line textarea may keep ↑ / ↓ / Tab for itself
// (caret movement) before an on_key_down above it hears them; a binding under a key context that only exists
// while a menu is open gets another route to the same handlers, and Ctrl+P / Ctrl+N are free in the textarea.
// Installed once per app (the keymap is the application's, not a view's).
const MENU_CONTEXT = "StudioChatMenu";
const MENU_KEYS = [
  { keystroke: "up", action: "studio-chat-menu-prev" },
  { keystroke: "ctrl-p", action: "studio-chat-menu-prev" },
  { keystroke: "down", action: "studio-chat-menu-next" },
  { keystroke: "ctrl-n", action: "studio-chat-menu-next" },
  { keystroke: "tab", action: "studio-chat-menu-pick" },
  { keystroke: "escape", action: "studio-chat-menu-close" },
].map((b) => ({ ...b, context: MENU_CONTEXT }));
let menuKeysBound = false;
const GROUP_H = 22, MODEL_ROW_H = 40; // model picker entry heights
const SLASH_GROUP_H = 22, SLASH_ROW_H = 26, SLASH_MAX = 260; // slash menu entry heights and list cap

// The entries from `top` that fit in `room` px, as [start, end).
function windowOf(entries, top, room, heightOf) {
  let end = top, used = 0;
  while (end < entries.length && used + heightOf(entries[end]) <= room) { used += heightOf(entries[end]); end++; }
  return [top, Math.max(end, Math.min(entries.length, top + 1)), used];
}

export default class StudioChat extends View {
  init(_props, cx) {
    this.t = new Transcript();
    this.gen = 0;
    this.phase = "starting"; // starting | ready | error
    this.error = "";
    this.conn = true;
    this.port = 0;
    this.session = null;
    this.sdkId = null;
    this.after = 0;
    this.running = false;
    this.mode = props()?.permissionMode ?? "bypassPermissions";
    this.model = props()?.model ?? null;
    this.title = "";
    this.usage = null;
    this.pending = [];
    this.seenPerm = new Set();
    this.asks = {};
    this.menu = null; // "sessions" | "model" | null
    this.past = null;
    this.free = null; // null: following the newest message; else px scrolled down from the top
    this.contentH = 0;
    this.viewH = 0;
    this.shown = 120; // how many of the latest items are drawn
    this.hasText = false;
    this.focusedInput = false;
    this.interrupting = false;
    this.justSent = false;
    this.lastPendingCount = 0;
    this.replaying = true;
    this.width = 640;
    this.height = 640;
    this.mono = settings()?.font_family ?? "JetBrains Mono";
    // Mock mode (props.mock): everything drawn from fake data, the sidecar never contacted.
    // (The model picker and slash menu are real too; this flag only swaps in fake data.)
    this.mock = Boolean(props()?.mock);
    this.effort = "high";
    this.actual = null; // the model the CLI says it is running
    this.sdkRows = []; // the SDK's extra models for the picker
    this.picker = null; // { row, win, top } while the model picker is open
    this.slash = null; // { sel, top } while the slash menu is open
    this.slashShut = ""; // the input text the menu was dismissed for
    this.cmds = [];
    // Auto-continue, Handoff → Codex and Fork: real in live sessions; props.mock only swaps in fake data.
    this.ac = { on: false, max: 3, used: 0, prompt: "繼續", limit: false };
    try { this.ac.limit = localStorage.getItem("acLimit") === "1"; } catch {}
    this.filter = { tool: true, thinking: true, text: true, user: true }; // view-only: which item kinds the transcript shows
    try {
      const f = JSON.parse(localStorage.getItem("chatFilter") ?? "null");
      if (f && typeof f === "object") for (const k of Object.keys(this.filter)) if (typeof f[k] === "boolean") this.filter[k] = f[k];
    } catch {}
    this.acInput = InputState.new({ placeholder: "繼續", value: "繼續" });
    this.acInput.on("change", () => { this.ac.prompt = this.acInput.value().trim() || "繼續"; });
    this.dialog = null; // { kind: "handoff" | "fork", step: "confirm" | "working", anchor }
    this.hoverRow = null; // the message row the pointer is over (its fork action shows)
    this.footH = 96;
    // API-key chat profile: { keyEnv, host, custom, keySet } from the sidecar (names only, never a value); null on a
    // subscription profile. this.form is the "new API-key profile" form (mock only), drawn instead of the chat.
    this.auth = null;
    this.form = null;

    this.input = TextareaState.new({ placeholder: "傳訊息給 Claude…" });
    this.input.set_auto_grow(1, 8);
    this.input.on("focus", (_e, cx) => { this.focusedInput = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.focusedInput = false; cx.notify(); });
    this.input.on("change", (_e, cx) => {
      const v = this.input.value();
      // A stray newline left by an Enter we already turned into "send".
      if (this.justSent && v === "\n") { this.justSent = false; this.input.set_value(""); return; }
      const has = v.trim().length > 0;
      if (has !== this.hasText) { this.hasText = has; cx.notify(); }
      this.slashSync(cx);
    });
    this.input.on("submit", (e, cx) => { if (!e?.shift) this.send(cx); });
    this.handle = cx.focus_handle();
    if (!menuKeysBound) {
      menuKeysBound = true;
      try { cx.bind_keys(MENU_KEYS); } catch (e) { console.log("studio-chat: menu key bindings not installed:", e?.message ?? e); }
    }

    if (this.mock) this.bootMock(cx);
    else if (props()?.form === "apikey") this.bootForm(cx);
    else this.boot(cx, {});
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") { this.input.focus(); cx.notify(); }
      }
    });
    cx.timer.after(500, () => { if (this.form) this.form.name.focus(); else this.input.focus(); });
  }

  async close(cx) {
    this.gen++; // ends the poll loop; the session stays on the sidecar for a later resume
    // A reply still running would go on burning tokens with nobody watching: stop it first.
    if (this.running && !this.mock && this.sdkId && this.session) {
      try { await this.post(`/sessions/${this.session}/interrupt`, {}); } catch {}
    }
  }

  // ------------------------------------------------------------ connection

  storeKey() { return `chat.${props()?.key ?? "default"}`; }

  // ------------------------------------------------------------ mock mode

  // The real "new API-key chat" form: names from the sidecar's /auth-names feed the dropdown; 建立 posts to /profiles,
  // which validates and adds one line to studio/profiles.json (the launcher reads that file, so it shows up there).
  bootForm(cx) {
    this.phase = "ready";
    this.conn = true;
    this.form = new ApiKeyForm({}, [], null);
    cx.spawn(async (cx) => {
      try {
        this.port = await ensureSidecar(cx);
        const r = await api(this.port, "GET", "/auth-names");
        this.form.setNames(r.names, r.cli);
      } catch (e) {
        this.form.msg = { ok: false, text: `連不上聊天服務，名單是空的：${String(e?.message ?? e)}` };
      }
      cx.notify();
    });
  }

  formCreate(cx) {
    const form = this.form;
    if (!form || form.busy || !form.valid()) return;
    if (this.mock) { form.msg = { ok: true, text: "（展示）不會真的寫入，只是看外觀" }; cx.notify(); return; }
    form.busy = true;
    form.msg = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (!this.port) this.port = await ensureSidecar(cx);
        const r = await api(this.port, "POST", "/profiles", form.values());
        form.msg = { ok: true, text: `已建立「${r.name}」，到啟動器就能開始聊天${r.keySet ? "" : "（這台還沒設定那個變數）"}` };
      } catch (e) {
        form.msg = { ok: false, text: String(e?.message ?? e) };
      }
      form.busy = false;
      cx.notify();
    });
  }

  formClose(cx) {
    if (this.mock) { this.form.msg = null; cx.notify(); return; }
    const id = focused()?.tab; // this form's own tab: it holds the keyboard now
    if (id) run("tab.close", { id, confirmed: true });
  }

  // props: { mock: true, show?: "models" | "slash" | "effort" | "mode" | "sessions" | "stream", q?: "co" }
  bootMock(cx) {
    const p = props() ?? {};
    this.gen++;
    if (p.show === "apikey-form") { // the form that makes an API-key chat profile
      const s = p.step ?? "";
      const base = { name: "Claude API（工作用）", keyEnv: "ANTHROPIC_API_KEY_WORK", baseUrl: "", model: "claude-sonnet-5-5", mode: "acceptEdits" };
      const init = s === "empty" ? { name: "", keyEnv: "", baseUrl: "", model: "", mode: "bypassPermissions" }
        : s === "unset" ? { ...base, keyEnv: "ANTHROPIC_API_KEY_BAND", baseUrl: "https://llm-gateway.example.com" }
        : s === "list" ? { ...base, open: "env" }
        : s === "model" ? { ...base, open: "model" }
        : s === "mode" ? { ...base, open: "mode" }
        : s === "json" ? { ...base, json: true }
        : s === "done" ? { ...base, done: true } : base;
      this.phase = "ready";
      this.conn = true;
      this.form = new ApiKeyForm(init, MOCK_AUTH_NAMES, MOCK_CLI, { mock: true });
      return;
    }
    if (p.show === "apikey-chat" || p.show === "apikey-missing") {
      const keyEnv = p.keyEnv ?? "ANTHROPIC_API_KEY_WORK";
      this.auth = { keyEnv, host: hostOf(p.baseUrl), custom: Boolean(p.baseUrl), keySet: p.show === "apikey-chat" };
    }
    this.phase = "ready";
    this.conn = true;
    this.replaying = false;
    this.model = "claude-opus-5-5:1m";
    this.title = "整理側欄拖曳排序";
    this.cmds = MOCK_SDK_COMMANDS;
    this.usage = MOCK_USAGE;
    this.sdkId = "mock";
    this.session = "mock";
    const stream = p.show === "stream";
    const quiet = p.show === "handoff" || p.show === "fork" || p.show === "apikey-chat"; // a finished conversation: nothing running
    if (p.show === "apikey-missing") { // refused to start: the sidecar's error is the only thing in the transcript
      this.t.add({ kind: "notice", text: MOCK_KEY_MISSING(this.auth.keyEnv), error: true });
      this.usage = null;
      this.running = false;
    } else if (p.show === "autocontinue") {
      seedAutoContinue(this.t);
      this.ac = { on: true, max: 5, used: 2, prompt: "繼續", limit: true };
      this.running = true;
      if (p.step === "limit") { this.t.add({ kind: "autowait", text: MOCK_LIMIT_WAIT }); this.running = false; }
    } else {
      seedMock(this.t, { stream, idle: quiet });
      this.running = !quiet;
      if (!stream && !quiet) this.pending = [MOCK_PERMISSION];
    }
    this.past = [
      { id: "m1", title: "整理側欄拖曳排序", updated: Date.now() - 2 * 60 * 1000, source: "chat", running: true },
      { id: "m2", title: "為什麼 launcher 的標籤沒有換行", updated: Date.now() - 3 * 3600 * 1000, source: "chat" },
      { id: "m3", title: "把 profiles.json 的說明改成中文", updated: Date.now() - 26 * 3600 * 1000, source: "cli" },
    ];
    cx.timer.after(300, () => {
      if (p.show === "models") this.openPicker(cx);
      else if (p.show === "slash") { this.input.set_value(`/${p.q ?? ""}`); this.slashSync(cx); this.input.focus(); }
      else if (p.show === "effort") { this.menu = "effort"; cx.notify(); }
      else if (p.show === "mode") { this.menu = "mode"; cx.notify(); }
      else if (p.show === "sessions") { this.menu = "sessions"; cx.notify(); }
      else if (p.show === "autocontinue") { this.menu = p.step === "limit" ? null : "autocontinue"; cx.notify(); }
      else if (p.show === "handoff") {
        if (p.step === "done") this.t.add({ kind: "handoff", ...MOCK_HANDOFF });
        else { this.openDialog("handoff", cx); if (p.step === "working") this.dialog.step = "working"; }
        cx.notify();
      } else if (p.show === "fork") {
        const anchor = this.t.items.find((i) => i.kind === "text")?.id ?? null;
        this.input.set_value(MOCK_FORK_PROMPT);
        this.hasText = true;
        if (p.step === "done") this.mockForked(anchor);
        else { this.hoverRow = anchor; this.openDialog("fork", cx, p.anchor === "end" ? null : anchor); }
        cx.notify();
      }
    });
  }

  // ------------------------------------------------------------ model picker

  // The picker's rows: the table, then the models the SDK lists beyond it.
  rows() { return [...MODEL_ROWS, ...this.sdkRows]; }

  // The SDK's model list (asked of the sidecar once the picker is first opened; a session with no process is woken for it).
  loadModels(cx) {
    if (this.mock || this.sdkRows.length || this.modelsAsking || !this.session) return;
    this.modelsAsking = true;
    cx.spawn(async (cx) => {
      try {
        const r = await api(this.port, "GET", `/sessions/${this.session}/models?warm=1`);
        this.sdkRows = (r.sdk ?? []).map(sdkRow);
        if (this.sdkRows.length) this.pickerReveal();
      } catch {}
      this.modelsAsking = false;
      cx.notify();
    });
  }

  openPicker(cx) {
    const cur = describe(this.model, this.sdkRows);
    this.picker = { row: Math.max(0, this.rows().findIndex((r) => r === cur?.row)), win: cur?.chip?.window, top: 0 };
    this.menu = null;
    this.slash = null;
    this.pickerReveal();
    this.handle.focus(); // keys go to the root while the dialog is up
    cx.notify();
    this.loadModels(cx);
  }

  closePicker(cx) {
    this.picker = null;
    this.input.focus();
    cx.notify();
  }

  // The window of rows the dialog can draw at this height (it keeps its own scroll: the focused row stays visible).
  pickerRoom() { return Math.max(140, Math.min(560, this.height - 190)); }

  pickerReveal() {
    const p = this.picker;
    if (!p) return;
    const entries = pickerEntries(this.sdkRows);
    const at = entries.findIndex((e) => e.type === "row" && e.row === this.rows()[p.row]);
    const heightOf = (e) => (e.type === "group" ? GROUP_H : MODEL_ROW_H);
    if (at - 1 < p.top && at - 1 >= 0 && entries[at - 1].type === "group") p.top = at - 1;
    if (at < p.top) p.top = at;
    for (;;) {
      const [, end] = windowOf(entries, p.top, this.pickerRoom(), heightOf);
      if (at < end || p.top >= entries.length - 1) break;
      p.top++;
    }
  }

  // The chip of `row` that a pending window selects: the same window if the model has it, else 1M, else the first.
  pickOption(row, win) {
    if (row.options.length === 0) return null;
    return row.options.find((o) => o.window === win) ?? row.options.find((o) => o.window === null) ?? row.options[0];
  }

  pickerMove(dir, cx) {
    const p = this.picker;
    const n = this.rows().length;
    p.row = (p.row + dir + n) % n;
    this.pickerReveal();
    cx.notify();
  }

  pickerSlide(dir, cx) {
    const p = this.picker, row = this.rows()[p.row];
    if (row.options.length < 2) return;
    const cur = this.pickOption(row, p.win);
    const at = row.options.indexOf(cur);
    p.win = row.options[Math.max(0, Math.min(row.options.length - 1, at + dir))].window;
    cx.notify();
  }

  // Applies a selection: setModel on the live query, or (when the compact window changes) a restart of the
  // process that resumes the same conversation on the next message. The sidecar decides which.
  applyModel(selection, cx) {
    this.picker = null;
    this.input.focus();
    if (this.mock) {
      this.model = selection;
      this.t.add({ kind: "notice", text: `模型已切換為 ${describe(selection, this.sdkRows)?.text ?? selection}` });
      cx.notify();
      return;
    }
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.post(`/sessions/${this.session}/model`, { model: selection });
        this.model = r.model ?? selection;
        const text = describe(this.model, this.sdkRows)?.text ?? this.model;
        this.t.add({ kind: "notice", text: `模型已切換為 ${text}${r.restarted ? "（下一則訊息會重啟 Claude 程序並接續對話）" : ""}` });
      } catch (e) { this.t.add({ kind: "notice", text: `無法切換模型：${e?.message ?? e}`, error: true }); }
      cx.notify();
    });
  }

  pickerWheel(e, cx) {
    const p = this.picker;
    const dy = e.delta?.y ?? 0;
    if (!p || !dy) return;
    const entries = pickerEntries(this.sdkRows);
    const heightOf = (x) => (x.type === "group" ? GROUP_H : MODEL_ROW_H);
    const [, end] = windowOf(entries, p.top, this.pickerRoom(), heightOf);
    if (dy > 0) p.top = Math.max(0, p.top - 1);
    else if (end < entries.length) p.top += 1;
    cx.notify();
  }

  // ------------------------------------------------------------ auto-continue
  // BAT: /auto-continue [max] [prompt] | off. After a turn ends well, the host sends the prompt again, up to
  // max times; the counter returns to 0 whenever the person sends something; /abort or Stop turns it off.

  acToggle(cx) { this.ac.on = !this.ac.on; this.ac.used = 0; this.acCancelWait(); cx.notify(); }

  acSetLimit(cx) {
    this.ac.limit = !this.ac.limit;
    try { localStorage.setItem("acLimit", this.ac.limit ? "1" : "0"); } catch {}
    if (!this.ac.limit) this.acCancelWait();
    cx.notify();
  }

  acCancelWait() {
    if (!this.acWait) return;
    this.acWait = null;
    this.t.items = this.t.items.filter((i) => i.kind !== "autowait");
  }

  acOff(cx, why) {
    if (!this.ac.on) return;
    this.ac.on = false;
    this.acCancelWait();
    if (why) this.t.add({ kind: "notice", text: why });
    cx.notify();
  }

  // After a turn (real sessions): ended well -> send the prompt again, up to max; hit the usage limit ->
  // wait and retry when the "after the limit resets" switch is on; anything else stops it.
  acAfterTurn(cx, ok, error) {
    if (!this.ac.on || this.mock) return;
    if (this.pending.length) return; // waiting for a permission answer: the turn is not over
    if (!ok) {
      if (this.interrupted) return this.acOff(cx, "已中斷，自動續跑已關閉");
      if (this.ac.limit && /rate.?limit|usage limit|limit (reached|exceeded)|quota|用量上限|速率/i.test(error ?? "")) return this.acWaitLimit(cx);
      return this.acOff(cx, "這一輪沒有完成，自動續跑已關閉");
    }
    if (this.ac.used >= this.ac.max) return this.acOff(cx, `自動續跑已達上限（${this.ac.max} 次），已關閉`);
    this.ac.used += 1;
    this.acSend(cx, `自動續跑 ${this.ac.used}/${this.ac.max}：${this.ac.prompt}`);
  }

  acSend(cx, line) {
    this.t.add({ kind: "auto", text: line });
    cx.notify();
    cx.spawn(async (cx) => {
      try { await this.post(`/sessions/${this.session}/message`, { text: this.ac.prompt }); }
      catch (e) { this.acOff(cx, `自動續跑送不出去：${e?.message ?? e}`); }
    });
  }

  // The usage limit: try again every 10 minutes (the reset time is not reported to us), without
  // counting toward max; a message typed meanwhile, Stop or turning it off cancels the wait.
  acWaitLimit(cx) {
    const at = Date.now() + 10 * 60 * 1000;
    const ticket = {};
    this.acWait = ticket;
    this.t.items = this.t.items.filter((i) => i.kind !== "autowait");
    const hh = new Date(at), z = (n) => String(n).padStart(2, "0");
    this.t.add({ kind: "autowait", text: `已達用量上限：${z(hh.getHours())}:${z(hh.getMinutes())} 再自動送「${this.ac.prompt}」（關掉自動續跑或自己送訊息就取消）` });
    cx.notify();
    cx.timer.after(10 * 60 * 1000, () => {
      if (this.acWait !== ticket || !this.ac.on) return;
      this.acCancelWait();
      if (this.running) return;
      this.acSend(cx, `額度重置後續跑：${this.ac.prompt}`);
    });
  }

  acStep(d, cx) {
    this.ac.max = Math.max(1, Math.min(20, this.ac.max + d));
    this.ac.used = Math.min(this.ac.used, this.ac.max);
    cx.notify();
  }

  acCommand(rest, cx) {
    let said;
    if (rest === "off" || rest === "stop") { this.ac.on = false; this.ac.used = 0; said = "自動續跑已關閉"; }
    else {
      let max = 3, prompt = "繼續";
      const m = rest.match(/^(\d+)(?:\s+([\s\S]+))?$/);
      if (m) { max = parseInt(m[1], 10); if (m[2]) prompt = m[2].trim(); }
      else if (rest) prompt = rest;
      this.ac = { ...this.ac, on: true, max, used: 0, prompt };
      this.acInput.set_value(prompt);
      said = `自動續跑已開啟（最多 ${max} 次），提示詞：「${prompt}」`;
    }
    if (this.ac.on === false) this.acCancelWait();
    this.t.add({ kind: "notice", text: this.mock ? `（展示）${said}` : said });
    cx.notify();
  }

  // ------------------------------------------------------------ handoff and fork (mock)

  // The messages a fork counts: what the person and Claude said (not tools, thinking or notes).
  msgs() { return this.t.items.filter((i) => (i.kind === "user" || i.kind === "text") && !i.live); }

  // Where a fork would cut: the clicked message (anchor) or the end of the conversation.
  forkInfo() {
    const all = this.msgs();
    const a = this.dialog?.anchor;
    const at = a ? Math.max(0, all.findIndex((i) => i.id === a)) : all.length - 1;
    return { at, no: at + 1, keep: at + 1, drop: all.length - 1 - at, item: all[at] };
  }

  openDialog(kind, cx, anchor = null) {
    this.menu = null;
    this.slash = null;
    this.picker = null;
    this.dialog = { kind, step: "confirm", anchor };
    this.handle.focus(); // keys go to the root while the dialog is up
    if (kind === "handoff" && !this.mock) this.handoffDry(cx);
    cx.notify();
  }

  // studio/handoff.mjs (BAT's transcript handoff): --dry counts what would be handed over.
  async handoffRun(dry) {
    const args = [`${appHome()}/studio/handoff.mjs`, "--session", this.sdkId ?? ""];
    if (props()?.cwd) args.push("--cwd", props().cwd);
    if (dry) args.push("--dry");
    const r = await exec("node", args);
    try { return JSON.parse(r.stdout); } catch { return { ok: false, error: (r.stderr || "轉交程式沒有回應").slice(0, 200) }; }
  }

  handoffDry(cx) {
    this.handoffInfo = null;
    cx.spawn(async (cx) => {
      let info;
      try { info = await this.handoffRun(true); }
      catch (e) { info = { ok: false, error: String(e?.message ?? e).slice(0, 200) }; notify({ title: "無法檢查轉交內容", body: info.error, level: "error" }); }
      if (this.dialog?.kind === "handoff") { this.handoffInfo = info; cx.notify(); }
    });
  }

  closeDialog(cx) {
    if (this.dialog?.step === "working") return;
    this.dialog = null;
    this.input.focus();
    cx.notify();
  }

  confirmDialog(cx) {
    const d = this.dialog;
    if (!d || d.step !== "confirm") return;
    if (d.kind === "handoff" && !this.mock) {
      if (this.handoffInfo && !this.handoffInfo.ok) return;
      d.step = "working";
      cx.notify();
      cx.spawn(async (cx) => {
        let j;
        try { j = await this.handoffRun(false); }
        catch (e) { j = { ok: false, error: String(e?.message ?? e).slice(0, 200) }; notify({ title: "轉交失敗", body: j.error, level: "error" }); }
        this.dialog = null;
        if (j.ok) {
          const space = spaces().find((s) => (s.tabs ?? []).some((c) => c.active))?.id;
          run("tab.new", { name: j.name, space, folder: j.cwd ?? undefined, argv: j.argv, task: j.task });
          this.t.add({ kind: "handoff", tab: j.name, records: j.records, redactions: j.redactions, bytes: `${Math.round(j.bytes / 1024)} KB`, skipped: j.skipped });
        } else this.t.add({ kind: "notice", text: `轉交失敗：${j.error}` });
        this.input.focus();
        cx.notify();
      });
      return;
    }
    if (d.kind === "handoff") {
      d.step = "working";
      cx.notify();
      cx.timer.after(1100, () => {
        this.dialog = null;
        this.t.add({ kind: "handoff", ...MOCK_HANDOFF });
        this.input.focus();
        cx.notify();
      });
      return;
    }
    const typed = this.input.value().trim();
    if (!this.mock) return this.forkReal(cx, typed);
    this.dialog = null;
    if (typed) { this.input.set_value(""); this.hasText = false; }
    this.t.add({ kind: "notice", text: `（展示）已建立分支分頁「${this.title}（分支）」${typed ? "，輸入框的字會自動送出" : ""}` });
    this.input.focus();
    cx.notify();
  }

  // The sidecar forks the transcript (SDK forkSession, cut at the chosen message); a new chat tab resumes
  // the fork and sends what was typed here as its first message.
  forkReal(cx, typed) {
    const f = this.forkInfo();
    const d = this.dialog;
    d.step = "working";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.post(`/sessions/${this.session}/fork`, { drop: f.drop });
        const title = `${this.title || "對話"}（分支）`;
        const key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const space = spaces().find((s) => (s.tabs ?? []).some((c) => c.active))?.id;
        run("tab.new", { space, name: title, mod: "studio-chat",
          props: { ...(props() ?? {}), key, session: r.sessionId, mock: undefined, forkFrom: this.title || "對話", forkNo: f.no, first: typed || undefined } });
        if (typed) { this.input.set_value(""); this.hasText = false; }
        this.t.add({ kind: "notice", text: `已建立分支分頁「${title}」${typed ? "，輸入框的字會在那裡自動送出" : ""}` });
      } catch (e) {
        this.t.add({ kind: "notice", text: `分支失敗：${e?.message ?? e}`, error: true });
      }
      this.dialog = null;
      this.input.focus();
      cx.notify();
    });
  }

  // A forked tab, once its copied history is in: the marker, then the first message (once per tab).
  forkFirst(cx) {
    const p = props() ?? {};
    if (this.mock || !p.forkFrom) return;
    const flag = `forked:${p.key}`;
    try { if (localStorage.getItem(flag)) return; localStorage.setItem(flag, "1"); } catch {}
    this.t.add({ kind: "forkmark", text: `從「${p.forkFrom}」的第 ${p.forkNo ?? "?"} 則訊息分支  ·  之前的對話已複製` });
    cx.notify();
    if (!p.first) return;
    cx.spawn(async (cx) => {
      try { await this.post(`/sessions/${this.session}/message`, { text: p.first }); }
      catch (e) { this.input.set_value(p.first); this.t.add({ kind: "notice", text: `第一句沒送出：${e?.message ?? e}`, error: true }); cx.notify(); }
    });
  }

  // What the forked tab looks like: the copied conversation up to the cut, a marker, then the auto-sent first line.
  mockForked(anchor) {
    const items = this.t.items;
    const at = items.findIndex((i) => i.id === anchor);
    if (at >= 0) this.t.items = items.slice(0, at + 1);
    const no = this.msgs().length;
    this.t.add({ kind: "forkmark", text: `從「${this.title}」的第 ${no} 則訊息分支  ·  之前的對話已複製` });
    this.t.add({ kind: "user", text: MOCK_FORK_PROMPT });
    this.t.add({ kind: "text", live: true, text: "好，只動釘選區。我先看 `pinned` 這份清單是在哪裡排序的，" });
    this.title = `${this.title}（分支）`;
    this.input.set_value("");
    this.hasText = false;
    this.running = true;
  }

  // ------------------------------------------------------------ slash menu

  slashText() {
    const v = this.input.value();
    return v.startsWith("/") && !/\s/.test(v) ? v : null;
  }

  slashList() {
    const own = this.mock ? OWN_COMMANDS : OWN_COMMANDS.filter((c) => !c.todo);
    return layout(filterCommands(mergeCommands(own, this.cmds), (this.slashText() ?? "").slice(1)));
  }

  // Opens, filters or closes the menu to match the input.
  slashSync(cx) {
    const v = this.input.value();
    const text = this.slashText();
    if (text === null || v === this.slashShut || this.picker) {
      if (this.slash) { this.slash = null; cx.notify(); }
      return;
    }
    const { rows } = this.slashList();
    if (!rows.length) { if (this.slash) { this.slash = null; cx.notify(); } return; }
    if (!this.slash) this.slash = { sel: 0, top: 0 };
    this.loadCommands(cx);
    this.slash.sel = Math.min(this.slash.sel, rows.length - 1);
    this.slashReveal();
    cx.notify();
  }

  // The SDK's command list. A session that has not started a process yet is warmed for it; an empty
  // answer is never kept (asked again the next time the menu opens).
  loadCommands(cx) {
    if (this.mock || this.cmds.length || this.cmdsAsking || !this.session) return;
    this.cmdsAsking = true;
    cx.spawn(async (cx) => {
      try {
        const r = await api(this.port, "GET", `/sessions/${this.session}/commands?warm=1`);
        if ((r.commands ?? []).length) this.cmds = r.commands;
      } catch {}
      this.cmdsAsking = false;
      if (this.slash) this.slashSync(cx); else cx.notify();
    });
  }

  slashHeight(e) { return e.type === "group" ? SLASH_GROUP_H : SLASH_ROW_H; }

  slashReveal() {
    const s = this.slash;
    if (!s) return;
    const { entries } = this.slashList();
    const at = entries.findIndex((e) => e.type === "row" && e.index === s.sel);
    if (at - 1 < s.top && at - 1 >= 0 && entries[at - 1].type === "group") s.top = at - 1;
    if (at < s.top) s.top = at;
    s.top = Math.min(s.top, Math.max(0, entries.length - 1));
    for (;;) {
      const [, end] = windowOf(entries, s.top, SLASH_MAX, this.slashHeight);
      if (at < end || s.top >= entries.length - 1) break;
      s.top++;
    }
  }

  slashMove(dir, cx) {
    const { rows } = this.slashList();
    if (!rows.length) return;
    this.slash.sel = (this.slash.sel + dir + rows.length) % rows.length;
    this.slashReveal();
    cx.notify();
  }

  // Enter or Tab: puts the command in the input (BAT does not run it; a second Enter does).
  slashPick(cx) {
    const { rows } = this.slashList();
    const cmd = rows[this.slash?.sel ?? 0];
    if (!cmd) return;
    const v = `/${cmd.name}${cmd.hint ? " " : ""}`;
    this.slashShut = v;
    this.slash = null;
    this.input.set_value(v);
    this.input.focus();
    cx.notify();
  }

  slashClose(cx) {
    this.slashShut = this.input.value();
    this.slash = null;
    cx.notify();
  }

  slashWheel(e, cx) {
    const s = this.slash;
    const dy = e.delta?.y ?? 0;
    if (!s || !dy) return;
    const { entries } = this.slashList();
    const [, end] = windowOf(entries, s.top, SLASH_MAX, this.slashHeight);
    if (dy > 0) s.top = Math.max(0, s.top - 1);
    else if (end < entries.length) s.top += 1;
    cx.notify();
  }

  // A typed slash command in mock mode: the ones Studio would handle itself.
  mockCommand(text, cx) {
    const [name] = text.slice(1).split(/\s+/);
    if (name === "auto-continue" || name === "ac") return this.acCommand(text.slice(1 + name.length).trim(), cx);
    if (name === "model") return this.openPicker(cx);
    if (name === "rewind") return this.rewindLast(cx);
    if (name === "resume") { this.menu = "sessions"; cx.notify(); return; }
    const said = { new: "對話已重設", clear: "對話已重設", compact: "正在壓縮對話內容…", abort: "已強制中斷" }[name];
    this.t.add({ kind: "notice", text: said ? `（展示）${said}` : `（展示）/${name} 會交給 Claude 處理` });
    cx.notify();
  }

  // Starts (or restarts) the conversation: finds the sidecar, opens or resumes a session,
  // then follows its events.
  boot(cx, { resume, fresh } = {}) {
    const gen = ++this.gen;
    this.t = new Transcript();
    this.after = 0;
    this.pending = [];
    this.running = false;
    this.usage = null;
    this.asks = {};
    this.phase = "starting";
    this.error = "";
    this.menu = null;
    this.free = null;
    this.contentH = 0;
    this.shown = 120;
    cx.spawn(async (cx) => {
      try {
        const p = props() ?? {};
        this.port = await ensureSidecar(cx);
        if (gen !== this.gen) return;
        let want = resume ?? p.session ?? null;
        if (!want && !fresh) { try { want = localStorage.getItem(this.storeKey()); } catch {} }
        if (fresh) { try { localStorage.removeItem(this.storeKey()); } catch {} }
        const st = await api(this.port, "POST", "/sessions", {
          cwd: p.cwd, project: p.project, profile: p.profile, model: p.model, permissionMode: p.permissionMode, resume: want || undefined,
        });
        if (gen !== this.gen) return;
        this.session = st.id;
        try { localStorage.setItem(this.storeKey(), st.id); } catch {}
        this.state(st);
        this.phase = "ready";
        this.conn = true;
        this.replaying = true;
        cx.notify();
        this.poll(cx, gen);
      } catch (e) {
        if (gen !== this.gen) return;
        this.phase = "error";
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  state(s) {
    if (!s) return;
    this.sdkId = s.sdkId ?? this.sdkId;
    this.mode = s.mode ?? this.mode;
    this.model = s.model ?? this.model;
    this.actual = s.actual ?? this.actual;
    this.effort = s.effort ?? this.effort;
    this.title = s.title || this.title;
    if (s.auth !== undefined) this.auth = s.auth;
    this.running = s.running;
    this.pending = s.pending ?? [];
    if (s.usage && (s.usage.turns || s.usage.cost)) this.usage = s.usage;
  }

  async poll(cx, gen) {
    let fails = 0;
    while (gen === this.gen) {
      try {
        const r = await api(this.port, "GET", `/sessions/${this.session}/events?after=${this.after}&wait=${POLL_MS}`);
        if (gen !== this.gen) return;
        fails = 0;
        if (!this.conn) { this.conn = true; cx.notify(); }
        this.ingest(r, cx);
      } catch (e) {
        if (gen !== this.gen) return;
        if (e?.status === 404) { this.reattach(cx, gen); return; }
        fails += 1;
        if (this.conn) { this.conn = false; cx.notify(); }
        if (fails >= 3) { this.reattach(cx, gen); return; }
        await cx.sleep(Math.min(4000, 500 * fails));
      }
    }
  }

  // The sidecar lost the session (it restarted): start it if needed and resume by id.
  reattach(cx, gen) {
    if (gen !== this.gen) return;
    this.boot(cx, { resume: this.sdkId || this.session });
  }

  ingest(r, cx) {
    let changed = false;
    const wasRunning = this.running;
    let lastOk = true, ended = false, lastErr = null;
    for (const ev of r.events ?? []) {
      const c = this.t.apply(ev);
      if (c) changed = true;
      switch (ev.t) {
        case "init": this.model = ev.model ?? this.model; this.actual = ev.actual ?? this.actual; this.effort = ev.effort ?? this.effort; this.mode = ev.mode ?? this.mode; break;
        case "effort": this.effort = ev.effort; changed = true; break;
        case "commands": if ((ev.commands ?? []).length) { this.cmds = ev.commands; if (this.slash) this.slashSync(cx); } break;
        case "reset": this.free = null; this.contentH = 0; this.shown = 120; this.usage = null; changed = true; break;
        case "mode": this.mode = ev.mode; changed = true; break;
        case "model": this.model = ev.model; this.actual = ev.actual ?? this.actual; changed = true; break;
        case "meta": this.title = ev.title || this.title; changed = true; break;
        case "usage": this.usage = ev; changed = true; break;
        case "status": this.running = ev.running; changed = true; break;
        case "error": lastErr = ev.message ?? lastErr; break;
        case "result":
          lastOk = ev.ok;
          ended = true;
          if (!ev.ok) lastErr = ev.error ?? lastErr;
          this.interrupted = Boolean(this.interrupting);
          this.usage = { ...(this.usage ?? {}), ...ev.usage, context: this.usage?.context ?? null };
          if (!ev.ok) {
            if (this.interrupting) this.t.add({ kind: "notice", text: "已中斷" });
            else if (ev.error) this.t.add({ kind: "notice", text: `沒有完成：${ev.error}`, error: true });
          }
          this.interrupting = false;
          changed = true;
          break;
        default: break;
      }
    }
    if (r.state) this.state(r.state);
    this.after = r.last ?? this.after;
    if (this.replaying) { this.replaying = false; this.seenPerm = new Set(this.pending.map((p) => p.id)); this.forkFirst(cx); }
    else {
      this.alerts(wasRunning, lastOk);
      if (ended && !this.running) this.acAfterTurn(cx, lastOk, lastErr);
    }
    if (changed) cx.notify();
    else if ((r.state?.pending?.length ?? 0) !== (this.lastPendingCount ?? 0)) cx.notify();
    this.lastPendingCount = this.pending.length;
  }

  // Tell the person when Claude needs them and the tab is not in front.
  hidden() {
    try {
      if (!window().active) return true;
      const f = focused();
      return !panes().some((p) => p.mod === "studio-chat" && p.tab === f?.tab);
    } catch { return false; }
  }

  alerts(wasRunning, lastOk) {
    const fresh = this.pending.filter((p) => !this.seenPerm.has(p.id));
    for (const p of fresh) this.seenPerm.add(p.id);
    if (fresh.length && this.hidden()) {
      notify({ title: "Claude 需要你的許可", body: `${fresh[0].label}：${fresh[0].summary}`, level: "warning", timeout: 12000 });
      playSound("blocked");
    } else if (wasRunning && !this.running && lastOk && !this.pending.length && this.hidden()) {
      notify({ title: "Claude 回覆完成", body: this.title || props()?.projectName || "", level: "success", timeout: 6000 });
      playSound("done");
    }
  }

  // ------------------------------------------------------------ actions

  post(path, body) { return api(this.port, "POST", path, body); }

  send(cx) {
    if (this.slash) { this.slashPick(cx); return; } // Enter in the menu picks, it does not send
    const text = this.input.value().trim();
    if (!text || this.phase !== "ready") return;
    this.justSent = true;
    cx.timer.after(400, () => { this.justSent = false; });
    this.input.set_value("");
    this.hasText = false;
    this.free = null;
    this.slash = null;
    this.slashShut = "";
    cx.notify();
    if (this.mock) {
      if (text.startsWith("/")) this.mockCommand(text, cx);
      else { this.ac.used = 0; this.t.add({ kind: "user", text }); this.t.add({ kind: "notice", text: "（展示）這是假資料，不會送出" }); cx.notify(); }
      return;
    }
    if (text.startsWith("/") && this.ownCommand(text, cx)) return;
    this.ac.used = 0;
    this.acCancelWait();
    cx.spawn(async (cx) => {
      try { await this.post(`/sessions/${this.session}/message`, { text }); }
      catch (e) {
        this.input.set_value(text);
        this.t.add({ kind: "notice", text: `送出失敗：${e?.message ?? e}`, error: true });
        cx.notify();
      }
    });
  }

  // The slash commands Studio runs itself. True when handled; everything else (including /compact and
  // the SDK's own commands) goes to Claude Code as an ordinary message.
  ownCommand(text, cx) {
    const [name] = text.slice(1).split(/\s+/);
    if (name === "model") { this.openPicker(cx); return true; }
    if (name === "resume") { this.openSessions(cx, true); return true; }
    if (name === "rewind") { this.rewindLast(cx); return true; }
    if (name === "auto-continue" || name === "ac") { this.acCommand(text.slice(1 + name.length).trim(), cx); return true; }
    if (name === "abort") this.acOff(cx, "自動續跑已關閉");
    if (name !== "new" && name !== "clear" && name !== "abort") return false;
    cx.spawn(async (cx) => {
      try {
        await this.post(`/sessions/${this.session}/${name === "abort" ? "abort" : "reset"}`, {});
        if (name !== "abort") { this.free = null; this.contentH = 0; this.shown = 120; this.usage = null; }
      } catch (e) { this.t.add({ kind: "notice", text: `/${name} 沒有成功：${e?.message ?? e}`, error: true }); }
      cx.notify();
    });
    return true;
  }

  // Effort goes through the sidecar: applyFlagSettings on a live process, options.effort at the next start.
  setEffort(cx, effort) {
    this.menu = null;
    if (this.mock) { this.effort = effort; cx.notify(); return; }
    const before = this.effort;
    this.effort = effort;
    cx.notify();
    cx.spawn(async (cx) => {
      try { const r = await this.post(`/sessions/${this.session}/effort`, { effort }); this.effort = r.effort ?? effort; }
      catch (e) { this.effort = before; this.t.add({ kind: "notice", text: `無法切換 effort：${e?.message ?? e}`, error: true }); }
      cx.notify();
    });
  }

  interrupt(cx) {
    if (!this.running && !this.pending.length) return;
    if (this.mock) { this.pending = []; this.running = false; this.ac.on = false; this.t.add({ kind: "notice", text: this.ac.used ? "（展示）已中斷，自動續跑已關閉" : "（展示）已中斷" }); cx.notify(); return; }
    this.interrupting = true;
    this.acOff(cx, null);
    cx.spawn(async () => { try { await this.post(`/sessions/${this.session}/interrupt`, {}); } catch {} });
  }

  decide(cx, req, decision, extra = {}) {
    this.pending = this.pending.filter((p) => p.id !== req.id);
    cx.notify();
    if (this.mock) {
      const item = this.t.byId.get(req.toolUseId);
      if (item) item.result = decision === "deny" ? { ok: false, summary: "已拒絕", text: "你拒絕了這個動作" } : { ok: true, summary: "完成", text: "（展示）" };
      return;
    }
    cx.spawn(async (cx) => {
      try { await this.post(`/sessions/${this.session}/permission`, { id: req.id, decision, ...extra }); }
      catch (e) { this.t.add({ kind: "notice", text: `回覆許可失敗：${e?.message ?? e}`, error: true }); cx.notify(); }
    });
  }

  setMode(cx, mode) {
    if (mode === this.mode) return;
    const before = this.mode;
    this.mode = mode;
    cx.notify();
    if (this.mock) return;
    cx.spawn(async (cx) => {
      try { await this.post(`/sessions/${this.session}/mode`, { mode }); }
      catch (e) { this.mode = before; this.t.add({ kind: "notice", text: `無法切換模式：${e?.message ?? e}`, error: true }); cx.notify(); }
    });
  }

  openSessions(cx, force = false) {
    this.menu = this.menu === "sessions" && !force ? null : "sessions";
    this.past = null;
    cx.notify();
    if (this.menu !== "sessions") return;
    cx.spawn(async (cx) => {
      try {
        const r = await api(this.port, "GET", `/sessions?cwd=${encodeURIComponent(props()?.cwd ?? "")}`);
        this.past = r.sessions ?? [];
      } catch { this.past = []; }
      cx.notify();
    });
  }

  // One of the menu actions (↑ ↓ Tab Esc, Ctrl+P / Ctrl+N), whichever route it came by.
  menuAction(kind, cx) {
    if (this.picker) {
      if (kind === "prev") this.pickerMove(-1, cx);
      else if (kind === "next") this.pickerMove(1, cx);
      else if (kind === "pick") { const row = this.rows()[this.picker.row]; this.applyModel(this.pickOption(row, this.picker.win)?.value ?? row.key, cx); }
      else this.closePicker(cx);
    } else if (this.slash) {
      if (kind === "prev") this.slashMove(-1, cx);
      else if (kind === "next") this.slashMove(1, cx);
      else if (kind === "pick") this.slashPick(cx);
      else this.slashClose(cx);
    }
    cx.stop_propagation();
  }

  key(e, cx) {
    if (this.form) {
      if (e.key === "escape" && this.form.open) { this.form.open = null; cx.notify(); cx.stop_propagation(); }
      return;
    }
    const plain = !(e.modifiers?.control || e.modifiers?.alt || e.modifiers?.platform);
    if (this.dialog && plain) { // the handoff / fork dialog: Enter confirms, Esc closes
      if (e.key === "escape") this.closeDialog(cx);
      else if (e.key === "enter") this.confirmDialog(cx);
      else return;
      cx.stop_propagation();
      return;
    }
    if (this.picker && plain) { // the model dialog owns the keyboard
      const k = e.key;
      if (k === "escape") this.closePicker(cx);
      else if (k === "down") this.pickerMove(1, cx);
      else if (k === "up") this.pickerMove(-1, cx);
      else if (k === "left") this.pickerSlide(-1, cx);
      else if (k === "right") this.pickerSlide(1, cx);
      else if (k === "enter" || k === "tab") {
        const row = this.rows()[this.picker.row];
        this.applyModel(this.pickOption(row, this.picker.win)?.value ?? row.key, cx);
      } else return;
      cx.stop_propagation();
      return;
    }
    if (this.slash && plain) { // the slash menu: ↑/↓ move, Enter/Tab pick, Esc closes
      const k = e.key;
      if (k === "down") this.slashMove(1, cx);
      else if (k === "up") this.slashMove(-1, cx);
      else if (k === "tab" || (k === "enter" && !e.modifiers?.shift)) this.slashPick(cx);
      else if (k === "escape") this.slashClose(cx);
      else return;
      cx.stop_propagation();
      return;
    }
    if (e.key === "escape") {
      if (this.menu) { this.menu = null; cx.notify(); cx.stop_propagation(); return; }
      if (this.running || this.pending.length) { this.interrupt(cx); cx.stop_propagation(); }
      return;
    }
    if ((e.key === "pageup" || e.key === "pagedown") && plain) { this.page(e.key === "pageup" ? 1 : -1, cx); cx.stop_propagation(); return; }
    if (e.key === "enter" && plain && !e.modifiers?.shift && this.focusedInput) {
      cx.stop_propagation();
      this.send(cx);
    }
  }

  // ------------------------------------------------------------ scrolling
  // The message column is placed by hand: pinned to the bottom of its box while following
  // the newest message (it grows upward, so nothing needs to be told how tall it is), or at
  // a fixed offset from the top once the person scrolls up (so growth below moves nothing).
  // Its height comes back through on_size_change.

  maxScroll() { return Math.max(0, this.contentH - this.viewH); }

  scrollBy(dy, cx) { // dy > 0 scrolls up
    const max = this.maxScroll();
    if (max <= 0 || !dy) return;
    const next = Math.min(max, Math.max(0, (this.free ?? max) - dy));
    this.free = dy < 0 && next >= max - 0.5 ? null : next;
    cx.notify();
  }

  // A mouse wheel reports lines (this machine: 6 a notch, delivered as 162px), far more than
  // you can follow while reading: a notch moves at most about three lines (90px). Touchpads
  // report pixels: kept as is.
  wheel(e, cx) {
    const lines = e.delta_lines?.y;
    this.scrollBy(lines ? Math.sign(lines) * Math.min(Math.abs(lines) * 20, 90) : e.delta?.y ?? 0, cx);
  }

  page(dir, cx) { this.scrollBy(dir * Math.max(80, this.viewH * 0.85), cx); }

  measured(kind, size, cx) {
    const wasOver = this.contentH > this.viewH;
    if (kind === "content") this.contentH = size.height; else this.viewH = size.height;
    const over = this.contentH > this.viewH;
    if (this.free !== null) {
      this.free = Math.min(this.free, this.maxScroll());
      cx.notify(); // the thumb
    } else if (over !== wasOver) cx.notify();
  }

  // ------------------------------------------------------------ pieces

  button(t, id, text, kind, action) {
    const primary = kind === "primary", danger = kind === "danger";
    return div().id(id).h(26).px(10).flex().items_center().rounded(4).cursor_pointer().text_size(11.5).font_family(this.mono)
      .border_1().border_color(primary ? t.foreground : danger ? alpha(t.ansi1, 0.5) : t.input)
      .bg(t.surface)
      .text_color(primary ? t.foreground : danger ? t.ansi1 : t.muted)
      .when(primary, (el) => el.font_medium())
      .hover((s) => s.bg(t.hover)).on_click(action).child(text);
  }

  header(t) {
    const p = props() ?? {};
    const name = this.title || p.projectName || "聊天";
    const narrow = this.width < 560;
    const iconBtn = (id, name2, tip, action, on) => div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
      .border_1().border_color(t.input).bg(on ? t.selected : t.surface)
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click(action).child(icon(name2, 13, on ? t.foreground : t.dim));
    const chip = (key, full, short, tip) => {
      const on = this.filters()[key];
      return div().id(`filter-${key}`).h(22).px(6).flex_none().flex().items_center().rounded(4).cursor_pointer().text_size(11)
        .gap(5).border_1().border_color(on ? alpha(KIND_COLOR[key], 0.55) : t.input).when(on, (el) => el.bg(alpha(KIND_COLOR[key], 0.14))).text_color(on ? t.foreground : t.dim)
        .hover((s) => s.bg(t.hover)).tooltip(tip)
        .child(div().size(6).flex_none().rounded_full().bg(on ? KIND_COLOR[key] : alpha(KIND_COLOR[key], 0.35)))
        .on_click((_e, cx) => {
          this.filters()[key] = !this.filters()[key];
          try { localStorage.setItem("chatFilter", JSON.stringify(this.filter)); } catch {}
          cx.notify();
        }).child(narrow ? short : full);
    };
    return h_flex().w_full().h(34).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(claudeMark(14))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(narrow ? "" : name))
      .child(h_flex().gap(4).flex_none().items_center()
        .child(chip("tool", "Tools", "T", "顯示／隱藏工具呼叫"))
        .child(chip("thinking", "Thinking", "Th", "顯示／隱藏思考過程"))
        .child(chip("text", "Message", "M", "顯示／隱藏 Claude 的回覆"))
        .child(chip("user", "You", "Y", "顯示／隱藏你的訊息")))
      .child(iconBtn("new-chat", "plus", "新對話", (_e, cx) => this.boot(cx, { fresh: true }), false))
      .child(iconBtn("past-chats", "history", "繼續舊對話", (_e, cx) => this.openSessions(cx), this.menu === "sessions"));
  }

  dropdown(t) {
    if (!this.menu || this.menu === "autocontinue") return null;
    const up = this.menu === "effort" || this.menu === "mode";
    const colX = 16; // the column is full width
    const panel = v_flex().id("chat-menu").absolute().when(up, (el) => el.left(colX).bottom(this.footH + 34)).when(!up, (el) => el.top(36).right(8)).w(this.menu === "effort" ? 240 : this.menu === "mode" ? 250 : Math.min(320, Math.max(240, this.width - 16)))
      .p(4).gap(1).rounded(6).bg(t.popover).border_1().border_color(t.input).shadow_lg().text_size(12);
    if (this.menu === "mode") {
      return panel.children(MODES.map((m) => h_flex().id(`modeopt-${m.id}`).h(28).px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .when(this.mode === m.id, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.menu = null; this.setMode(cx, m.id); })
        .child(div().size(7).flex_none().rounded_full().bg(modeColor(t, m.id)))
        .child(div().flex_none().text_color(t.foreground).child(m.label))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(m.tip))
        .child(div().w(12).flex_none().child(this.mode === m.id ? icon("check", 12, t.accent) : ""))));
    }
    if (this.menu === "effort") {
      return panel.children(EFFORTS.map((m) => h_flex().id(`effort-${m.id}`).h(34).px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .when(this.effort === m.id, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.setEffort(cx, m.id))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().text_color(t.foreground).child(m.label))
          .child(div().text_size(11).text_color(t.dim).truncate().child(m.tip)))
        .child(div().w(12).flex_none().child(this.effort === m.id ? icon("check", 12, t.accent) : ""))));
    }
    const rows = this.past;
    return panel.max_h(360)
      .child(h_flex().id("menu-new").h(28).px(8).gap(8).items_center().rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.boot(cx, { fresh: true })).child(icon("plus", 13, t.muted)).child(div().text_color(t.foreground).child("新對話")))
      .when(this.running, (el) => el.child(h_flex().id("menu-stop").h(28).px(8).gap(8).items_center().rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.menu = null; this.interrupt(cx); }).child(icon("stop", 13, t.ansi1)).child(div().text_color(t.foreground).child("中斷目前回覆"))))
      .child(div().h(1).mx(2).my(3).bg(t.border))
      .child(div().px(8).pb(2).text_size(11).text_color(t.dim).child("這個資料夾的舊對話"))
      .child(v_flex().id("menu-past").max_h(260).overflow_y_scrollbar().gap(1)
        .when(rows === null, (el) => el.child(div().px(8).py(6).text_color(t.dim).child("載入中…")))
        .when(rows !== null && rows.length === 0, (el) => el.child(div().px(8).py(6).text_color(t.dim).child("沒有舊對話")))
        .children((rows ?? []).map((s) => h_flex().id(`past-${s.id}`).min_h(36).px(8).py(3).gap(8).items_center().rounded(4).cursor_pointer()
          .when(s.id === this.session || s.sdkId === this.sdkId, (el) => el.bg(t.selected))
          .hover((x) => x.bg(t.hover)).on_click((_e, cx) => this.boot(cx, { resume: s.id }))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_color(t.foreground).child(s.title))
            .child(div().truncate().text_size(11).text_color(t.dim).child(`${ago(s.updated)} · ${s.source === "cli" ? "終端機" : "聊天"}${s.running ? " · 執行中" : ""}`))))));
  }

  askCard(t, req, more) {
    const qs = req.detail?.questions ?? [];
    const picked = (qi) => this.asks[`${req.id}:${qi}`] ?? [];
    const done = qs.length > 0 && qs.every((_q, qi) => picked(qi).length > 0);
    return v_flex().id(`ask-${req.id}`).mx(8).mb(4).p(8).gap(6).rounded(6).bg(t.raised).border_1().border_color(alpha(t.accent, 0.5))
      .child(h_flex().gap(8).items_center().child(icon("ask", 14, t.accent))
        .child(div().flex_1().text_size(12.5).font_semibold().text_color(t.foreground).child("Claude 想先問你"))
        .when(more > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(`還有 ${more} 個`))))
      .children(qs.map((q, qi) => v_flex().gap(4)
        .child(h_flex().gap(6).items_center()
          .child(div().h(20).px(6).flex().items_center().rounded(4).border_1().border_color(t.input).bg(t.surface).text_size(11).text_color(t.muted).child(q.header))
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(q.question)))
        .child(v_flex().gap(3).children(q.options.map((o, oi) => {
          const on = picked(qi).includes(o.label);
          return h_flex().id(`ask-${req.id}-${qi}-${oi}`).w_full().px(8).py(4).gap(8).items_center().rounded(4).cursor_pointer()
            .border_1().border_color(on ? t.accent : t.input).bg(on ? t.selected : t.surface)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              const k = `${req.id}:${qi}`;
              const cur = this.asks[k] ?? [];
              this.asks[k] = q.multiSelect ? (cur.includes(o.label) ? cur.filter((x) => x !== o.label) : [...cur, o.label]) : [o.label];
              cx.notify();
            })
            .child(div().w(12).flex_none().text_color(t.accent).child(on ? "●" : "○"))
            .child(v_flex().flex_1().min_w(0)
              .child(div().text_size(12.5).text_color(t.foreground).child(o.label))
              .when(Boolean(o.description), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(o.description))));
        })))))
      .child(h_flex().gap(6).justify_end()
        .child(this.button(t, `ask-send-${req.id}`, "送出回答", done ? "primary" : "ghost", (_e, cx) => {
          if (!done) return;
          const answers = {};
          qs.forEach((q, qi) => { answers[q.question] = picked(qi).join(", "); });
          this.decide(cx, req, "answer", { answers });
        }))
        .child(this.button(t, `ask-skip-${req.id}`, "略過", "danger", (_e, cx) => this.decide(cx, req, "deny", { message: "使用者略過了這個問題" }))));
  }

  permissionCard(t, req, more) {
    if (req.tool === "AskUserQuestion") return this.askCard(t, req, more);
    const plan = req.tool === "ExitPlanMode";
    const title = plan ? "計畫完成，要開始動手嗎？" : req.title || `「${req.label}」需要你的許可`;
    return v_flex().id(`perm-${req.id}`).mx(8).mb(4).p(8).gap(6).rounded(6).bg(t.raised).border_1().border_color(alpha(t.blocked, 0.55))
      .child(h_flex().gap(8).items_center()
        .child(icon("alert", 14, t.blocked))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
        .when(more > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(`還有 ${more} 個`))))
      .when(Boolean(req.description || req.reason), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(req.description || req.reason)))
      .child(req.detail ? detailView(req.detail, t, this.mono, req.id) : div().text_size(12).text_color(t.muted).child(req.summary))
      .child(h_flex().gap(6).items_center().justify_end()
        .child(this.button(t, `allow-${req.id}`, plan ? "核准計畫" : "允許", "primary", (_e, cx) => this.decide(cx, req, "allow")))
        .when(req.canAlways, (el) => el.child(this.button(t, `always-${req.id}`, "本次都允許", "ghost", (_e, cx) => this.decide(cx, req, "always"))))
        .child(this.button(t, `deny-${req.id}`, plan ? "繼續規劃" : "拒絕", "danger", (_e, cx) => this.decide(cx, req, "deny"))));
  }

  usageLine(t) {
    const u = this.usage;
    if (!u) return div().h(6).flex_none();
    const c = u.context;
    const pct = c ? Math.min(100, Math.max(0, c.pct)) : null;
    const wide = this.width >= 560;
    const cost = u.cost ?? 0;
    const costText = cost < 1 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
    const parts = u.tokenParts;
    const ctxTip = parts
      ? `輸入 ${fmtTokens(parts.input)} · 輸出 ${fmtTokens(parts.output)} · 快取讀取 ${fmtTokens(parts.cacheRead)} · 快取寫入 ${fmtTokens(parts.cacheCreate)}（最近一輪）`
      : `累計輸入 ${fmtTokens(u.input ?? 0)} · 輸出 ${fmtTokens(u.output ?? 0)}`;
    const left = (ms) => {
      const m = Math.max(0, Math.floor((ms - Date.now()) / 60000));
      const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
      return d > 0 ? `${d}d${h}h` : h > 0 ? `${h}h${m % 60}m` : `${m}m`;
    };
    const limit = (key, label, tip) => {
      const l = (u.limits ?? {})[key];
      if (!l || typeof l.pct !== "number") return null;
      const col = l.pct >= 80 ? t.ansi1 : l.pct >= 50 ? t.blocked : t.dim;
      return h_flex().gap(4).items_center().text_color(col).tooltip(tip)
        .child(div().child(`${label} ${l.pct}%`))
        .when(wide && typeof l.resetsAt === "number", (e2) => e2.child(div().text_color(t.dim).child(`↻${left(l.resetsAt)}`)));
    };
    const h5 = limit("five_hour", "5h", "5 小時額度已使用比例（↻ 為重置倒數）");
    const d7 = limit("seven_day", "7d", "7 天額度已使用比例（↻ 為重置倒數）");
    const sid = this.sdkId ? String(this.sdkId) : "";
    return h_flex().w_full().h(20).flex_none().px(10).gap(8).items_center().text_size(10.5).text_color(t.dim)
      .when(pct !== null, (el) => el.child(h_flex().gap(6).items_center().tooltip(ctxTip)
        .child(div().w(46).h(3).rounded(2).bg(t.border).child(div().h(3).rounded(2).w(`${Math.max(2, pct)}%`).bg(pct > 85 ? t.ansi1 : pct > 65 ? t.blocked : t.accent)))
        .child(div().child(`上下文 ${Math.round(pct)}%  ${fmtTokens(c.tokens)}/${fmtTokens(c.max)}`))))
      .child(div().tooltip(ctxTip).child(`輸出 ${fmtTokens(u.output)}`))
      .when(u.turns > 0, (el) => el.child(div().child(`${u.turns} 輪`)))
      .when(typeof u.cachePct === "number", (el) => el.child(div().text_color(u.cachePct >= 70 ? t.dim : u.cachePct >= 50 ? t.working : t.blocked)
        .tooltip("提示快取命中率（最近一輪）：快取讀取 ÷（輸入 + 快取讀取 + 快取寫入）").child(`快取 ${u.cachePct}%`)))
      .when(h5 !== null, (el) => el.child(h5))
      .when(d7 !== null, (el) => el.child(d7))
      .child(div().flex_1())
      .when(wide && sid !== "", (el) => el.child(div().id("usage-sid").cursor_pointer().font_family(this.mono).text_color(t.dim)
        .tooltip(`session ${sid}（點一下開啟舊對話列表）`).on_click((_e, cx) => this.openSessions(cx)).child(sid.slice(0, 8))))
      .child(this.auth
        ? div().tooltip("API 計費：這個分頁的用量按 API 價格收費，不算訂閱額度").text_color(t.muted).child(`API 計費 ${costText}`)
        : div().text_color(t.muted).tooltip("依 API 牌價估算本 session 累計花費（SDK total_cost_usd；訂閱制登入時是等值估算，不是實際帳單）").child(`預估 ${costText}`));
  }

  // A 22px selector of the composer's bottom row: dim key, muted value, 1px control outline.
  selector(t, id, key, value, open, tip, action, valueColor) {
    return h_flex().id(id).h(22).px(8).gap(6).flex_none().items_center().rounded(4).cursor_pointer().text_size(11).font_family(this.mono)
      .border_1().border_color(open ? t.muted : t.input).bg(open ? t.selected : t.surface)
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click(action)
      .when(this.width >= 460, (el) => el.child(div().text_color(t.dim).child(key)))
      .child(div().max_w(150).truncate().text_color(valueColor ?? t.muted).child(value));
  }

  footer(t) {
    const stop = this.running && !this.hasText;
    const mi = MODES.find((x) => x.id === this.mode) ?? MODES[0];
    const send = (id, label, glyph, color, tip, onClick) => h_flex().id(id).h(22).px(10).gap(6).flex_none().items_center().rounded(4).cursor_pointer()
      .bg(t.surface).border_1().border_color(color).text_size(11).font_family(this.mono).text_color(color)
      .tooltip(tip).hover((s) => s.bg(t.hover)).on_click(onClick)
      .child(div().child(label)).child(div().text_color(t.dim).child(glyph));
    const action = stop
      ? send("chat-stop", "中斷", "esc", t.foreground, "中斷 (Esc)", (_e, cx) => this.interrupt(cx))
      : send("chat-send", "送出", "↵", this.hasText ? t.foreground : t.dim, "送出 (Enter)", (_e, cx) => this.send(cx));
    const hint = this.auth && !this.auth.keySet ? "沒有金鑰，不會送出：用 setx 設好後再傳一次" : this.mock && this.width < 760 ? "" : this.running ? "Esc 中斷 · 輸入的訊息會排在後面" : "";
    return div().w_full().flex_none().px(8).mb(2).flex().justify_center()
      .child(v_flex().id("chat-footer").w_full().rounded(6).bg(t.surface).overflow_hidden()
        .on_size_change((size, cx2) => { if (Math.abs(size.height - this.footH) > 2) { this.footH = size.height; if (this.menu === "autocontinue") cx2.notify(); } })
        .border_1().border_color(this.focusedInput ? alpha(t.foreground, 0.45) : t.input)
        .child(Textarea.new(this.input).w_full().px(14).pt(12).pb(6).text_size(13).text_color(t.foreground))
        .child(h_flex().w_full().p(6).gap(4).items_center().border_t(1).border_color(t.border)
          .child(this.selector(t, "model-chip", "模型", describe(this.model, this.sdkRows)?.text ?? shortModel(this.model ? this.model : this.actual), Boolean(this.picker), "切換模型", (_e, cx) => this.openPicker(cx)))
          .child(this.selector(t, "effort-chip", "推理", EFFORT_ZH[this.effort] ?? this.effort, this.menu === "effort", "思考深度（effort）", (_e, cx) => { this.menu = this.menu === "effort" ? null : "effort"; cx.notify(); }))
          .child(this.selector(t, "mode-chip", "權限", mi.label, this.menu === "mode", `權限模式：${mi.tip}`, (_e, cx) => { this.menu = this.menu === "mode" ? null : "mode"; cx.notify(); },
            mi.id === "bypassPermissions" ? t.ansi1 : undefined))
          .children(this.footerButtons(t))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(hint))
          .child(action)));
  }

  status(t) {
    const waiting = this.pending.length > 0;
    return h_flex().w_full().h(22).flex_none().px(10).gap(6).items_center().text_size(11).text_color(waiting ? t.blocked : t.muted)
      .child(waiting ? icon("alert", 12, t.blocked) : svg("mods/studio-chat/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
      .child(div().child(waiting ? "等你核准" : `${this.t.doing()}…`))
      .when(this.ac.on && !waiting, (el) => el.child(h_flex().h(20).px(6).gap(4).items_center().rounded(4).border_1().border_color(alpha(t.accent, 0.6)).bg(t.surface).text_size(11).text_color(t.accent)
        .child(icon("repeat", 11, t.accent)).child(div().child(`自動續跑 ${this.ac.used}/${this.ac.max}`))))
      .child(div().flex_1())
      .when(!waiting, (el) => el.child(div().text_color(t.dim).child("Esc 中斷")));
  }

  empty(t) {
    const p = props() ?? {};
    return v_flex().size_full().items_center().justify_center().gap(6).px(16)
      .child(claudeMark(24))
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child("開始和 Claude 對話"))
      .child(div().max_w(420).truncate().text_size(11).text_color(t.dim).child([p.projectName, p.cwd].filter(Boolean).join("  ·  ") || "聊天"));
  }

  // A tab opened before this code loaded has no filter yet: all on.
  filters() { return (this.filter ??= { tool: true, thinking: true, text: true, user: true }); }

  visibleItems() {
    const f = this.filters();
    return this.t.items.filter((i) => f[i.kind] !== false);
  }

  messages(t) {
    const items = this.visibleItems();
    const start = Math.max(0, items.length - this.shown);
    const waiting = new Set(this.pending.map((p) => p.toolUseId));
    const over = this.contentH > this.viewH;
    const max = this.maxScroll();
    const pinned = this.free === null && over;
    const thumbH = over ? Math.max(28, (this.viewH * this.viewH) / this.contentH) : 0;
    const scrollTop = this.free ?? max;
    const thumbTop = over && max > 0 ? (scrollTop / max) * (this.viewH - thumbH) : 0;
    return v_flex().size_full().relative()
      .child(v_flex().id("chat-column").absolute().left(0).right(0).pb(10).items_center()
        .when(pinned, (el) => el.bottom(0))
        // Scrolled up: placed from the bottom edge (as pinned is). The measured column height can
        // run ahead of what is drawn while long markdown is still laying out, and a top offset
        // then put the whole column above the view (blank). From the bottom it stays on screen.
        .when(!pinned, (el) => (this.free === null ? el.top(0) : el.bottom(-(max - this.free))))
        .on_size_change((size, cx2) => this.measured("content", size, cx2))
        .when(start > 0, (el) => el.child(div().id("earlier").h(24).flex_none().flex().items_center().justify_center().cursor_pointer()
          .text_size(11).text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx2) => { this.shown += 80; cx2.notify(); }).child(`顯示較早的 ${start} 則`)))
        .children(items.slice(start).map((it, i, arr) => this.msgRow(it, t, waiting, i > 0 ? arr[i - 1] : start > 0 ? items[start - 1] : null))))
      .when(over, (el) => el.child(div().absolute().right(2).top(thumbTop).w(3).h(thumbH).rounded(2).bg(alpha(t.foreground, 0.16))));
  }

  // The model dialog: a dimmed backdrop and a panel of explicit height (a content-sized flex list collapses).
  // Rows are windowed by hand: the focused row is always inside the window.
  modelDialog(t) {
    const p = this.picker;
    if (!p) return null;
    const entries = pickerEntries(this.sdkRows);
    const heightOf = (e) => (e.type === "group" ? GROUP_H : MODEL_ROW_H);
    const [start, end, used] = windowOf(entries, p.top, this.pickerRoom(), heightOf);
    const cur = describe(this.model, this.sdkRows);
    const w = Math.min(470, Math.max(300, this.width - 24));
    const rows = this.rows();
    const focusRow = rows[p.row];
    const pending = this.pickOption(focusRow, p.win);
    const chip = (rowDef, o) => {
      const on = o.value === this.model || (cur?.row === rowDef && cur.chip === o);
      const next = rowDef === focusRow && pending === o;
      return div().id(`chip-${o.value}`).h(22).px(8).flex().flex_none().items_center().rounded(4).cursor_pointer().text_size(11)
        .border_1().border_color(on ? t.accent : next ? t.muted : t.input)
        .bg(on ? t.selected : t.surface)
        .text_color(on ? t.accent : t.muted).when(on, (el) => el.font_medium())
        .hover((s) => s.text_color(t.foreground).bg(t.hover))
        .tooltip(o.window === null ? "不提早壓縮，用滿 1M" : `上下文到 ${o.label} 就自動壓縮`)
        .on_click((_e, cx) => { cx.stop_propagation(); this.applyModel(o.value, cx); })
        .child(o.label);
    };
    const rowView = (row) => {
      const current = cur?.row === row;
      const focused = rows[p.row] === row;
      return h_flex().id(`mrow-${row.key}`).w_full().h(MODEL_ROW_H).flex_none().px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .border_1().border_color(current ? alpha(t.accent, 0.65) : alpha(t.border, 0))
        .when(focused, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_mouse_move((_e, cx) => { const at = rows.indexOf(row); if (p.row !== at) { p.row = at; cx.notify(); } })
        .on_click((_e, cx) => this.applyModel(this.pickOption(row, p.win)?.value ?? row.key, cx))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_size(12.5).font_semibold().text_color(current ? t.accent : t.foreground).child(row.label))
          .child(div().truncate().text_size(11).font_family(this.mono).text_color(t.dim).child(row.sub)))
        .child(row.options.length
          ? h_flex().gap(4).flex_none().children(row.options.map((o) => chip(row, o)))
          : div().flex_none().text_size(11).text_color(t.dim).child(row.sdk ? "" : row.def.contextWindow >= 1e6 ? "1M" : `${row.def.contextWindow / 1000}K`));
    };
    const above = start, below = entries.length - end;
    const listH = this.pickerRoom() > used ? used : this.pickerRoom();
    return div().id("model-backdrop").absolute().inset_0().flex().items_start().justify_center().pt(40).bg(alpha("#000000", 0.5))
      .on_click((_e, cx) => this.closePicker(cx))
      .on_scroll_wheel((e, cx) => this.pickerWheel(e, cx))
      .child(v_flex().id("model-dialog").w(w).h(listH + 34 + 28 + 8).p(4).rounded(6).bg(t.popover).border_1().border_color(t.input).shadow_lg()
        .on_click((_e, cx) => cx.stop_propagation())
        .child(h_flex().h(34).flex_none().px(8).items_center().gap(8)
          .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child("選擇模型"))
          .child(div().text_size(11).text_color(t.dim).child(cur ? `目前：${cur.text}` : "")))
        .child(v_flex().h(listH).flex_none().overflow_hidden()
          .children(entries.slice(start, end).map((e) => e.type === "group"
            ? div().h(GROUP_H).flex_none().px(8).pt(6).text_size(10).font_medium().font_family(this.mono).text_color(t.dim).child(e.label.toUpperCase())
            : rowView(e.row))))
        .child(h_flex().h(28).flex_none().px(8).gap(8).items_center().border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim)
          .child(div().flex_1().truncate().child("↑↓ 選模型 · ←→ 選上下文 · Enter 套用 · Esc 關閉"))
          .when(above + below > 0, (el) => el.child(div().child(`${above ? `↑${above} ` : ""}${below ? `↓${below}` : ""}`)))));
  }

  // The slash menu, drawn above the input: its bottom edge sits on the top of the footer
  // (a zero-height wrapper, the panel hangs upward from it). Explicit height, windowed rows.
  slashPanel(t) {
    const s = this.slash;
    if (!s) return null;
    const { entries, rows } = this.slashList();
    const [start, end, used] = windowOf(entries, s.top, SLASH_MAX, this.slashHeight);
    const rowView = (e) => {
      const c = e.cmd, on = e.index === s.sel;
      return h_flex().id(`slash-${c.name}`).w_full().h(SLASH_ROW_H).flex_none().px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .when(on, (el) => el.bg(t.selected)).hover((x) => x.bg(t.hover))
        .on_mouse_move((_e, cx) => { if (s.sel !== e.index) { s.sel = e.index; cx.notify(); } })
        .on_click((_e, cx) => { s.sel = e.index; this.slashPick(cx); })
        .child(div().flex_none().text_size(12).font_family(this.mono).text_color(t.accent).child(`/${c.name}`))
        .when(Boolean(c.hint), (el) => el.child(div().flex_none().max_w("38%").truncate().text_size(11).font_family(this.mono).text_color(t.dim).child(c.hint)))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(c.desc || ""))
        .when(c.todo, (el) => el.child(div().flex_none().h(16).px(5).flex().items_center().rounded(4).border_1().border_color(t.input).bg(t.surface).text_size(10).text_color(t.dim).child("待做")));
    };
    const listH = Math.min(used, SLASH_MAX);
    return div().relative().w_full().h(0).flex_none()
      .child(v_flex().id("slash-menu").absolute().left(8).right(8).bottom(4).h(listH + 24 + 8).p(4).rounded(6).bg(t.popover).border_1().border_color(t.input).shadow_lg()
        .on_scroll_wheel((e, cx) => this.slashWheel(e, cx))
        .child(v_flex().h(listH).flex_none().overflow_hidden()
          .children(entries.slice(start, end).map((e) => e.type === "group"
            ? div().h(SLASH_GROUP_H).flex_none().px(8).pt(5).text_size(10).font_medium().font_family(this.mono).text_color(t.dim).child(e.label.toUpperCase())
            : rowView(e))))
        .child(h_flex().h(24).flex_none().px(8).items_center().gap(8).border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim)
          .child(div().flex_1().truncate().child("↑↓ 選擇 · Enter/Tab 帶入 · Esc 關閉"))
          .child(div().child(`${s.sel + 1}/${rows.length}`))));
  }

  // A small labelled button for the row under the input (BAT: .claude-fork-btn). Icon only when narrow.
  footBtn(t, id, glyph, label, tip, { on = false, disabled = false, onClick }) {
    const narrow = this.width < 620;
    return h_flex().id(id).h(22).px(narrow ? 6 : 8).gap(5).flex_none().items_center().rounded(4).text_size(11).font_family(this.mono)
      .border_1().border_color(on ? t.accent : t.input).bg(on ? t.selected : t.surface)
      .text_color(disabled ? t.dim : on ? t.accent : t.muted).tooltip(tip)
      .when(disabled, (el) => el.opacity(0.5))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground).bg(t.hover)).on_click(onClick))
      .child(glyph)
      .when(!narrow, (el) => el.child(div().child(label)));
  }

  // Auto-continue chip, Handoff → Codex, Fork. BAT shows the last two only for a session that has started and has
  // messages; Handoff is greyed while Claude is answering.
  footerButtons(t) {
    const started = this.t.items.length > 0 && (this.mock || Boolean(this.sdkId));
    const working = this.dialog?.kind === "handoff" && this.dialog.step === "working";
    return [
      this.footBtn(t, "foot-ac", icon("repeat", 12, this.ac.on ? t.accent : t.dim), this.ac.on ? `自動續跑 ${this.ac.used}/${this.ac.max}` : "自動續跑",
        this.ac.on ? "自動續跑已開啟：一輪順利結束就自動再送一句話" : "自動續跑：一輪結束就自動再送一句話", {
          on: this.ac.on, onClick: (_e, cx) => { this.menu = this.menu === "autocontinue" ? null : "autocontinue"; this.slash = null; cx.notify(); },
        }),
      ...(started ? [
        this.handoffBtn(t, working),
        this.footBtn(t, "foot-fork", icon("fork", 12, t.dim), "Fork", "分支：把目前的對話複製成新分頁（輸入框的字會在新分頁自動送出）", {
          disabled: !this.mock && this.running, onClick: (_e, cx) => this.openDialog("fork", cx, null),
        }),
      ] : []),
    ];
  }

  handoffBtn(t, working) {
    return this.footBtn(t, "foot-handoff", codexMark(12), working ? "轉移中…" : "轉交 → Codex",
      this.running ? "Claude 正在回覆，等這一輪結束才能轉交" : "讓 Codex 看著這段對話與工具結果的快照接手", {
        disabled: this.running || working || (!this.mock && !this.sdkId), onClick: (_e, cx) => this.openDialog("handoff", cx),
      });
  }

  // ------------------------------------------------------------ rewind
  // Rewind to just before a user prompt: the sidecar cuts the conversation there (conversation only, files are
  // not restored), the transcript drops that prompt and what followed, and the prompt goes back in the composer.
  // The button asks twice (no alert/confirm: those block the app): the first click arms it, the second does it.

  // How many shown messages come after this one.
  rewindAfter(id) {
    const all = this.msgs();
    const at = all.findIndex((i) => i.id === id);
    return at < 0 ? 0 : all.length - 1 - at;
  }

  rewindTo(cx, id) {
    this.rewindArm = null;
    if (this.rewinding) return;
    const it = this.t.byId.get(id);
    if (!it || it.kind !== "user") return;
    if (this.running && !this.mock) { this.t.add({ kind: "notice", text: "Claude 正在回覆，請先中斷或等這一輪結束再回到之前", error: true }); cx.notify(); return; }
    const drop = this.rewindAfter(id);
    const text = it.text;
    const done = (back) => {
      const gone = this.t.truncateFrom(id);
      this.hoverRow = null;
      const draft = this.input.value().trim();
      this.input.set_value(draft && draft !== text.trim() ? `${back}

${draft}` : back);
      this.hasText = this.input.value().trim().length > 0;
      this.free = null; this.contentH = 0;
      this.input.focus();
      return gone;
    };
    if (this.mock) {
      done(text);
      this.t.add({ kind: "notice", text: "（展示）已回到這則訊息之前，訊息已放回輸入框；檔案不會還原" });
      cx.notify();
      return;
    }
    this.rewinding = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.post(`/sessions/${this.session}/rewind`, { drop, text });
        done(r?.text || text); // the sidecar then replays the shorter conversation as a reset plus its history
      } catch (e) {
        this.t.add({ kind: "notice", text: `回到之前失敗：${e?.message ?? e}`, error: true });
      }
      this.rewinding = false;
      cx.notify();
    });
  }

  // /rewind: the last thing you said.
  rewindLast(cx) {
    const last = [...this.msgs()].reverse().find((i) => i.kind === "user");
    if (!last) { this.t.add({ kind: "notice", text: "還沒有可以回到的訊息" }); cx.notify(); return; }
    this.rewindTo(cx, last.id);
  }

  // A messages row with its hover action: "分支" cuts a fork at this message (the SDK's forkSession can slice there).
  msgRow(it, t, waiting, prev) {
    const model = describe(this.model, this.sdkRows)?.text ?? shortModel(this.model ? this.model : this.actual);
    const base = row(it, t, this.mono, waiting, (_e, cx2) => { if (this.t.toggle(it.id)) cx2.notify(); }, prev, model);
    const user = it.kind === "user";
    const busy = !this.mock && this.running;
    if (!(it.kind === "user" || it.kind === "text") || it.live || (!this.mock && !this.sdkId) || (busy && !user)) return base;
    const hot = this.hoverRow === it.id;
    const armed = user && (this.rewindArm ?? null) === it.id;
    const wait = Boolean(this.rewinding);
    return v_flex().id(`mr-${it.id}`).w_full().items_center()
      .child(div().relative().w_full()
        .on_hover((on, cx2) => {
          if (on) { if (this.hoverRow !== it.id) { this.hoverRow = it.id; cx2.notify(); } }
          else if (this.hoverRow === it.id) { this.hoverRow = null; if (this.rewindArm === it.id) this.rewindArm = null; cx2.notify(); }
        })
        .child(base)
        .when(hot, (el) => el.child(h_flex().id(`acts-${it.id}`).absolute().top(user ? 12 : 0).right(14).gap(4).items_center()
          .when(user, (e2) => {
            const off = busy || wait;
            const n = this.rewindAfter(it.id);
            return e2.child(h_flex().id(`rewind-${it.id}`).h(22).px(8).gap(4).items_center().rounded(4).bg(armed ? alpha(t.ansi1, 0.16) : t.surface).border_1()
              .border_color(armed ? t.ansi1 : t.input).shadow_md().text_size(11).font_family(this.mono).text_color(armed ? t.ansi1 : t.muted)
              .when(!off, (e3) => e3.cursor_pointer().hover((s) => s.text_color(armed ? t.ansi1 : t.foreground).bg(armed ? alpha(t.ansi1, 0.26) : t.hover)))
              .when(off, (e3) => e3.opacity(0.5))
              .tooltip(busy ? "Claude 正在回覆，等這一輪結束才能回到之前" : "回到這則訊息之前：移除它和之後的對話，把它放回輸入框（檔案不會還原）")
              .on_click((_e, cx2) => {
                cx2.stop_propagation();
                if (off) return;
                if (armed) this.rewindTo(cx2, it.id);
                else { this.rewindArm = it.id; cx2.notify(); }
              })
              .child(div().child(armed ? `確定回到這裡？（移除之後 ${n} 則）` : "回到這裡")));
          })
          .when(!busy && !armed, (e2) => e2.child(h_flex().id(`fork-${it.id}`)
            .h(22).px(8).gap(4).items_center().rounded(4).cursor_pointer().bg(t.surface).border_1().border_color(t.input).shadow_md()
            .text_size(11).font_family(this.mono).text_color(t.muted).tooltip("從這則訊息分支：複製到這裡為止的對話，開成新分頁")
            .hover((s) => s.text_color(t.foreground).bg(t.hover))
            .on_click((_e, cx2) => { cx2.stop_propagation(); this.openDialog("fork", cx2, it.id); })
            .child(icon("fork", 11, t.muted)).child(div().child("分支")))))));
  }

  // The auto-continue settings, hanging above the row of buttons. BAT has no panel for this (it is a slash command and
  // one host setting); this puts the same four knobs in one place: on/off, how many times, what to say, and the
  // separate "after the usage limit resets" switch.
  acPanel(t) {
    if (this.menu !== "autocontinue") return null;
    const sw = (on, id, toggle) => h_flex().id(id).h(22).px(8).flex_none().items_center().rounded(4).cursor_pointer().text_size(11).border_1()
      .border_color(on ? t.accent : t.input).bg(on ? t.selected : t.surface).text_color(on ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover)).on_click(toggle).child(on ? "開" : "關");
    const step = (id, glyph, d) => div().id(id).size(22).flex().flex_none().items_center().justify_center().rounded(4).cursor_pointer().bg(t.surface).border_1().border_color(t.input)
      .text_size(13).text_color(t.muted).hover((s) => s.text_color(t.foreground).bg(t.hover)).on_click((_e, cx) => this.acStep(d, cx)).child(glyph);
    const rule = (text) => h_flex().gap(6).items_start().text_size(11).text_color(t.dim)
      .child(div().w(8).flex_none().child("·")).child(div().flex_1().min_w(0).child(text));
    const w = Math.min(340, Math.max(260, this.width - 20));
    return v_flex().id("ac-panel").absolute().right(10).bottom(this.footH + 26).w(w).p(10).gap(8).rounded(6).bg(t.popover).border_1().border_color(t.input).shadow_lg().text_size(12)
      .on_click((_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(6).items_center()
        .child(icon("repeat", 13, this.ac.on ? t.accent : t.muted))
        .child(div().flex_1().text_size(12.5).font_semibold().text_color(t.foreground).child("自動續跑"))
        .child(sw(this.ac.on, "ac-switch", (_e, cx) => this.acToggle(cx))))
      .child(div().text_size(11).text_color(t.dim).child("一輪順利結束後，自動再送一句話，讓它接著做完。"))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().text_color(t.foreground).child("最多續跑幾次"))
        .child(step("ac-minus", "−", -1))
        .child(div().w(26).flex().justify_center().text_color(t.foreground).font_medium().child(String(this.ac.max)))
        .child(step("ac-plus", "+", 1)))
      .child(v_flex().gap(3)
        .child(div().text_color(t.foreground).child("每次送出的話"))
        .child(h_flex().h(26).px(8).items_center().rounded(4).bg(t.surface).border_1().border_color(t.input).child(Input.new(this.acInput).w_full().text_size(12))))
      .child(v_flex().gap(2)
        .child(rule("只在一輪順利結束後才續跑；出錯、中斷、等核准、已達次數都不會"))
        .child(rule("你自己送出訊息，次數從 0 重算；按停止或 /abort 會關掉")))
      .child(div().h(1).bg(t.border))
      .child(h_flex().gap(6).items_center()
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().text_color(t.foreground).child("額度用完後也續跑"))
          .child(div().text_size(11).text_color(t.dim).child("額度用完中斷時，重置後自動接著做（全域，預設關閉）")))
        .child(sw(this.ac.limit, "ac-limit", (_e, cx) => this.acSetLimit(cx))))
      .child(div().text_size(11).text_color(t.dim).child("也可打 /ac 5 提示詞，或 /ac off。"));
  }

  // The confirm dialogs for Handoff → Codex and Fork: same backdrop and panel as the model dialog.
  transferDialog(t) {
    const d = this.dialog;
    if (!d) return null;
    const w = Math.min(500, Math.max(300, this.width - 24));
    const sec = (text) => div().pt(2).text_size(10).font_medium().font_family(this.mono).text_color(t.dim).child(text.toUpperCase());
    const bullet = (mark, color, text) => h_flex().gap(8).items_start().text_size(12).text_color(t.muted)
      .child(div().w(12).flex_none().text_color(color).child(mark)).child(div().flex_1().min_w(0).child(text));
    const kv = (k, v, mono) => h_flex().gap(10).items_start().text_size(11.5)
      .child(div().w(54).flex_none().text_color(t.dim).child(k))
      .child(div().flex_1().min_w(0).text_color(t.foreground).when(Boolean(mono), (el) => el.font_family(this.mono)).child(v));
    const card = (...kids) => v_flex().w_full().p(8).gap(3).rounded(6).bg(t.surface).border_1().border_color(t.input).children(kids);
    const working = d.step === "working";
    const body = [];
    let head, sub, okLabel;
    if (d.kind === "handoff") {
      const perm = this.mode === "bypassPermissions" ? "danger-full-access · 不詢問" : "workspace-write · 需要時詢問";
      head = h_flex().gap(9).items_center().child(codexMark(20)).child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child("轉交給 Codex"));
      sub = "開一個新的 Codex 分頁接手這個任務。這個 Claude 對話不會變動，之後還能回來繼續。";
      okLabel = "轉交";
      body.push(sec("會交給 Codex 的"));
      body.push(bullet("✓", t.done, "對話文字，加上每個工具完整的輸入與結果，存成一個快照檔；Codex 需要時自己去讀，不會整份塞進提示詞"));
      body.push(bullet("✓", t.done, "Codex 第一輪只做檢查：重述目標與限制、看資料夾與 Git 狀態、確認上一個動作做完了沒，不會先改檔案"));
      body.push(bullet("✗", t.dim, "不含內部思考與附件；常見的金鑰、密碼、token 會先遮罩"));
      body.push(sec("快照"));
      const hi = this.mock ? { ok: true, ...MOCK_HANDOFF } : this.handoffInfo;
      body.push(card(!hi ? kv("內容", "計算中…") : !hi.ok ? kv("無法轉交", hi.error)
        : kv("內容", `${hi.records} 筆訊息  ·  ${typeof hi.bytes === "number" ? `${Math.round(hi.bytes / 1024)} KB` : hi.bytes}  ·  略過 ${hi.skipped} 行  ·  遮罩 ${hi.redactions} 處`),
        kv("位置", this.mock ? "…/studio/transcript-handoffs/claude-8f3a21/transcript.jsonl" : "…/studio/transcript-handoffs/claude-<時間>/transcript.jsonl", true)));
      body.push(sec("Codex 的設定"));
      body.push(card(kv("資料夾", props()?.cwd ?? appHome(), true),
        kv("權限", this.mock ? perm : (this.handoffInfo?.argv ?? []).some((a) => /bypass/.test(a)) ? "全允許（不詢問）" : "Codex 預設"),
        kv("模型", "Codex 預設"),
        div().pt(2).text_size(11).text_color(t.dim).child(this.mock ? `跟著目前的「${MODES.find((x) => x.id === this.mode)?.label ?? ""}」模式；「全允許」會讓 Codex 也不詢問。` : "照啟動設定檔 profiles.json 裡的 Codex 設定開分頁；第一輪只檢查、不改檔案。")));
    } else {
      const f = this.forkInfo();
      const who = f.item?.kind === "user" ? "你" : "Claude";
      const title = this.title || "對話";
      head = h_flex().gap(9).items_center().child(icon("fork", 18, t.accent)).child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child(d.anchor ? "從這則訊息分支" : "分支這個對話"));
      sub = "把這裡為止的對話複製成一個新分頁，兩邊之後各走各的。這個分頁不會變。";
      okLabel = "建立分支";
      const typed = this.input.value().trim();
      body.push(sec(d.anchor ? "分支點" : "分支點（目前最新）"));
      body.push(card(
        div().text_size(11).text_color(t.dim).child(`第 ${f.no} 則  ·  ${who}`),
        div().max_h(54).overflow_hidden().child(lines((f.item?.text ?? "").slice(0, 160), t.foreground, "", 12.5, 3)),
        div().pt(2).text_size(11.5).text_color(f.drop > 0 ? t.accent : t.muted).child(f.drop > 0 ? `保留前 ${f.keep} 則，之後的 ${f.drop} 則不會帶過去` : `保留全部 ${f.keep} 則`)));
      body.push(sec("新分頁"));
      body.push(card(
        kv("名稱", `${title}（分支）`),
        kv("第一句", typed || "（輸入框沒有字，只複製對話）"),
        div().pt(2).text_size(11).text_color(t.dim).child("輸入框裡的字，會在新分頁開好後自動送出；想直接換個方向試，先在輸入框寫好再按分支。")));
    }
    return div().id("xfer-backdrop").absolute().inset_0().flex().items_start().justify_center().pt(40).bg(alpha("#000000", 0.5))
      .on_click((_e, cx) => this.closeDialog(cx))
      .child(v_flex().id("xfer-dialog").w(w).p(12).gap(6).rounded(6).bg(t.popover).border_1().border_color(t.input).shadow_lg()
        .on_click((_e, cx) => cx.stop_propagation())
        .child(head)
        .child(div().text_size(11.5).text_color(t.muted).child(sub))
        .children(body)
        .child(h_flex().pt(4).gap(6).items_center().justify_end()
          .child(div().flex_1().text_size(11).text_color(t.dim).child(working ? "正在寫快照、開新分頁…" : "Enter 確定 · Esc 取消"))
          .child(this.button(t, "xfer-cancel", "取消", "ghost", (_e, cx) => this.closeDialog(cx)))
          .child(this.button(t, "xfer-ok", working ? "轉移中…" : okLabel, "primary", (_e, cx) => this.confirmDialog(cx)))));
  }

  centered(t, node) {
    return v_flex().size_full().items_center().justify_center().gap(12).px(24).child(node);
  }

  render(cx) {
    const t = chatTheme(theme());
    const root = v_flex().id("studio-chat").relative().size_full().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((e, cx2) => this.key(e, cx2))
      .when(Boolean(this.picker || this.slash), (el) => el.key_context(MENU_CONTEXT))
      .on_action("studio-chat-menu-prev", (_e, cx2) => this.menuAction("prev", cx2))
      .on_action("studio-chat-menu-next", (_e, cx2) => this.menuAction("next", cx2))
      .on_action("studio-chat-menu-pick", (_e, cx2) => this.menuAction("pick", cx2))
      .on_action("studio-chat-menu-close", (_e, cx2) => this.menuAction("close", cx2))
      .on_size_change((size, cx2) => { const moved = Math.abs(size.width - this.width) > 8 || Math.abs(size.height - this.height) > 8;
        if (moved) { this.width = size.width; this.height = size.height; cx2.notify(); } });

    if (this.phase !== "ready") {
      return root.child(div().h(34).flex_none().px(10).flex().items_center().border_b(1).border_color(t.border).gap(8).child(claudeMark(14))
        .child(div().text_size(12.5).font_medium().child(props()?.projectName ?? "聊天")))
        .child(this.phase === "starting"
          ? this.centered(t, h_flex().gap(8).items_center().text_size(12.5).text_color(t.muted)
            .child(svg("mods/studio-chat/spinner.svg").size(14).text_color(t.working).spin(900)).child("正在連線聊天服務…"))
          : this.centered(t, v_flex().gap(12).items_center().max_w(460)
            .child(icon("alert", 22, t.blocked))
            .child(div().text_size(12.5).text_color(t.foreground).child("聊天服務沒有啟動"))
            .child(div().text_size(11.5).text_color(t.dim).child(this.error))
            .child(this.button(t, "chat-retry", "重試", "primary", (_e, cx2) => this.boot(cx2, {})))));
    }

    if (this.form) {
      return root.child(this.form.view(t, {
        width: this.width, mono: this.mono,
        onCancel: (cx2) => this.formClose(cx2),
        onCreate: (cx2) => this.formCreate(cx2),
      }));
    }

    const items = this.t.items;
    const [req, ...rest] = this.pending;
    const hiddenAll = items.length > 0 && this.visibleItems().length === 0;
    const body = items.length === 0 ? this.empty(t)
      : hiddenAll ? v_flex().size_full().items_center().justify_center().text_size(11).text_color(t.dim).child("已隱藏所有類型")
      : this.messages(t);
    return root
      .child(this.header(t))
      .when(Boolean(this.auth), (el) => el.child(authBar(this.auth, t, this.width < 560)))
      .when(!this.conn, (el) => el.child(div().w_full().h(20).flex_none().flex().items_center().justify_center().text_size(11).bg(alpha(t.blocked, 0.14)).text_color(t.blocked).child("與聊天服務的連線中斷，重新連線中…")))
      .child(v_flex().id("chat-body").relative().flex_1().min_h(0).overflow_hidden()
        .on_scroll_wheel((e, cx2) => this.wheel(e, cx2))
        .on_size_change((size, cx2) => this.measured("view", size, cx2))
        .child(body)
        .when(this.free !== null && items.length > 0, (el) => el.child(div().id("to-latest").absolute().bottom(8).right(14).h(22).px(8).flex().items_center().gap(4)
          .rounded(4).cursor_pointer().bg(t.surface).border_1().border_color(t.input).shadow_md().text_size(11).text_color(t.foreground)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx2) => { this.free = null; cx2.notify(); })
          .child(icon("arrow-down", 12, t.foreground)).child("最新"))))
      .when(Boolean(req), (el) => el.child(this.permissionCard(t, req, rest.length)))
      .when(this.running || Boolean(req), (el) => el.child(this.status(t)))
      .child(this.slashPanel(t) ?? div())
      .child(this.footer(t))
      .child(this.usageLine(t))
      .when(Boolean(this.menu), (el) => el.child(div().id("chat-menu-backdrop").absolute().inset_0().on_click((_e, cx2) => { this.menu = null; cx2.notify(); })))
      .child(this.dropdown(t) ?? div())
      .child(this.acPanel(t) ?? div())
      .child(this.modelDialog(t) ?? div())
      .child(this.transferDialog(t) ?? div());
  }
}
