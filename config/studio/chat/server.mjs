// Studio chat sidecar: a long-running local HTTP server around the Claude Agent SDK.
// The studio-chat mod (mods/studio-chat) talks to it; nothing else does.
//
//   node server.mjs            starts it (a second copy sees the first and exits)
//
// One SDK query() per chat session, fed by a message queue so follow-up messages
// continue the same conversation. The SDK's stream is turned into a small event
// log per session (text/thinking blocks, tools, permission requests, results) that
// the mod long-polls: GET /sessions/:id/events?after=N&wait=ms.
//
// Binds 127.0.0.1 only; rejects browser requests (Origin header), foreign Host
// headers (DNS rebinding) and non-JSON POSTs. Auth is the SDK's own: the existing
// Claude Code login, or whatever API key the session's environment carries. No
// environment value is ever logged, stored or sent over HTTP.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildEnv } from "./env.mjs";
import { applyAuth, describeAuth, authNames, hasKey, resolveInstalledClaude, installedVersion } from "./auth.mjs";
import { buildProfile, appendProfileText } from "./profile-write.mjs";
import { sdkModelFor, autoCompactFor, TABLE_KEYS, DEFAULT_EFFORT, normalizeEffort, effortRejection } from "./models.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUDIO = path.dirname(HERE);
const PORT_FILE = path.join(HERE, "port");
// A test copy (`node server.mjs --test-port=<port>`) runs beside the real one: its own port, no port file, and a
// throwaway session index, so it can neither take over nor clobber the sidecar the app is using.
const TEST_PORT = Number(/^--test-port=(\d+)$/.exec(process.argv.find((a) => a.startsWith("--test-port=")) ?? "")?.[1]) || 0;
const INDEX_FILE = TEST_PORT ? path.join(os.tmpdir(), "studio-chat-test-sessions.json") : path.join(HERE, "sessions.json");
// A test copy may also read its profiles from another file (--profiles=<file>), so an API-key profile can be tried
// without writing one into the real profiles.json.
const TEST_PROFILES = TEST_PORT ? (process.argv.find((a) => a.startsWith("--profiles="))?.slice("--profiles=".length) ?? "") : "";
const PREFERRED_PORT = 47831;
const VERSION = "0.1.0";
const EPOCH = randomUUID().slice(0, 8);
const IDLE_CLOSE_MS = 20 * 60 * 1000;
const ORPHAN_MS = 10 * 60 * 1000;
const MODES = ["default", "acceptEdits", "plan", "bypassPermissions"];
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// The SDK is imported lazily so /health works (and reports) even if it is missing.
let sdk = null;
let sdkError = null;
try { sdk = await import("@anthropic-ai/claude-agent-sdk"); } catch (e) { sdkError = String(e?.message ?? e); }

// ---------------------------------------------------------------- small helpers

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
};
const writeJsonAtomic = (file, data) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
};
const norm = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const cut = (s, n) => {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) + `\n… (共 ${s.length} 字，已截斷)` : s;
};
const oneLine = (s, n = 110) => {
  s = String(s ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};
const tailPath = (p) => {
  const parts = String(p ?? "").replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 3 ? "…/" + parts.slice(-3).join("/") : String(p ?? "");
};

// ---------------------------------------------------------------- tool descriptions

// What a tool call looks like in the UI: an icon key, a short Chinese label, a one-line
// summary, and optionally a detail block for the expanded row or the permission card.
export function toolInfo(name, input = {}) {
  const i = input ?? {};
  switch (name) {
    case "Bash":
    case "PowerShell":
      return { icon: "terminal", label: "執行", summary: oneLine(i.description ? `${i.description}  ·  ${i.command}` : i.command),
        detail: { kind: "command", text: cut(i.command, 3000), note: i.description ?? null } };
    case "Read":
      return { icon: "file", label: "讀取", summary: tailPath(i.file_path) + (i.offset ? `  (${i.offset}+${i.limit ?? ""})` : ""), detail: { kind: "text", text: i.file_path } };
    case "Edit":
      return { icon: "edit", label: "編輯", summary: tailPath(i.file_path),
        detail: { kind: "diff", path: i.file_path, old: cut(i.old_string, 1500), new: cut(i.new_string, 1500) } };
    case "MultiEdit":
      return { icon: "edit", label: "編輯", summary: `${tailPath(i.file_path)}  ·  ${(i.edits ?? []).length} 處`, detail: { kind: "text", text: i.file_path } };
    case "Write":
      return { icon: "edit", label: "寫入", summary: `${tailPath(i.file_path)}  ·  ${String(i.content ?? "").split("\n").length} 行`,
        detail: { kind: "text", path: i.file_path, text: cut(i.content, 1500) } };
    case "NotebookEdit":
      return { icon: "edit", label: "編輯筆記本", summary: tailPath(i.notebook_path), detail: { kind: "text", text: cut(i.new_source, 1500) } };
    case "Glob":
      return { icon: "search", label: "找檔案", summary: oneLine(i.pattern + (i.path ? `  ·  ${tailPath(i.path)}` : "")) };
    case "Grep":
      return { icon: "search", label: "搜尋", summary: oneLine(`${i.pattern}${i.path ? `  ·  ${tailPath(i.path)}` : ""}${i.glob ? `  ·  ${i.glob}` : ""}`) };
    case "WebFetch":
      return { icon: "globe", label: "抓取網頁", summary: oneLine(i.url), detail: { kind: "text", text: `${i.url}\n${i.prompt ?? ""}` } };
    case "WebSearch":
      return { icon: "globe", label: "網路搜尋", summary: oneLine(i.query) };
    case "Agent":
    case "Task":
      return { icon: "agent", label: "子代理", summary: oneLine(i.description || i.prompt), detail: { kind: "text", text: cut(i.prompt, 1500) } };
    case "TodoWrite":
      return { icon: "todo", label: "待辦", summary: `${(i.todos ?? []).length} 項`, detail: { kind: "todos", items: (i.todos ?? []).map((t) => ({ content: t.content, status: t.status })) } };
    case "ExitPlanMode":
      return { icon: "plan", label: "計畫", summary: "計畫完成，等待核准", detail: { kind: "plan", text: cut(i.plan, 6000) } };
    case "AskUserQuestion":
      return { icon: "ask", label: "提問", summary: oneLine((i.questions ?? [])[0]?.question ?? ""),
        detail: { kind: "ask", questions: (i.questions ?? []).map((q) => ({ question: q.question, header: q.header, multiSelect: Boolean(q.multiSelect), options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })) })) } };
    case "Skill":
      return { icon: "tool", label: "技能", summary: oneLine(i.skill ?? i.name ?? "") };
    case "ToolSearch":
      return { icon: "search", label: "找工具", summary: oneLine(i.query) };
    default: {
      const first = Object.values(i).find((v) => typeof v === "string");
      const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
      return { icon: "tool", label: mcp ? mcp[1] : name, summary: oneLine(mcp ? `${mcp[2]}${first ? `  ·  ${first}` : ""}` : first ?? ""),
        detail: { kind: "text", text: cut(JSON.stringify(i, null, 2), 1500) } };
    }
  }
}

const textOfResult = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content.map((b) => (b?.type === "text" ? b.text : b?.type === "image" ? "[圖片]" : "")).filter(Boolean).join("\n");
};

// ---------------------------------------------------------------- sessions

const sessions = new Map(); // id -> session
const index = readJson(INDEX_FILE, { version: 1, sessions: [] });
index.sessions ??= [];
let indexTimer = null;
function saveIndex() {
  clearTimeout(indexTimer);
  indexTimer = setTimeout(() => {
    for (const s of sessions.values()) {
      const rec = {
        id: s.id, sdkId: s.sdkId, cwd: s.cwd, title: s.title, model: s.model, mode: s.mode, effort: s.effort,
        project: s.project, profile: s.profile, created: s.created, updated: s.updated, persisted: s.persisted,
      };
      const at = index.sessions.findIndex((r) => r.id === s.id);
      if (at >= 0) index.sessions[at] = rec; else index.sessions.push(rec);
    }
    index.sessions.sort((a, b) => b.updated - a.updated);
    index.sessions = index.sessions.slice(0, 200);
    try { writeJsonAtomic(INDEX_FILE, index); } catch (e) { log("index write failed:", e.message); }
  }, 300);
}

function newSession(init) {
  const now = Date.now();
  const s = {
    id: init.id ?? randomUUID(),
    sdkId: init.sdkId ?? null,
    persisted: Boolean(init.persisted), // the SDK has a transcript for it: start with `resume`
    cwd: init.cwd,
    project: init.project ?? null,
    profile: init.profile ?? null,
    auth: describeAuth(loadProfile(init.profile)), // key source for the tab's chip: a variable NAME and a host, no value
    title: init.title ?? "",
    model: init.model ?? null, // the selection (a preset id or alias), not what the SDK reports
    actual: null, // the model id the SDK says it runs
    window: autoCompactFor(init.model) ?? null, // compact target in force for the running process: tokens, or null
    effort: normalizeEffort(init.effort) ?? DEFAULT_EFFORT,
    seed: null, // a fresh SDK session id after /new
    commands: [],
    mode: MODES.includes(init.mode) ? init.mode : "bypassPermissions",
    created: init.created ?? now,
    updated: init.updated ?? now,
    events: [],
    seq: 0,
    waiters: new Set(),
    q: null, inbox: null, ac: null, loop: null,
    inflight: 0,
    running: false,
    pending: new Map(),
    live: new Map(), // message id -> [{index, kind, key, used}]
    tools: new Map(),
    base: { cost: 0, input: 0, output: 0, turns: 0 },
    latest: { cost: 0, input: 0, output: 0, turns: 0 },
    context: null,
    lastActive: now,
    claudeVersion: null,
    lastPoll: now,
  };
  s.id = s.id ?? randomUUID();
  sessions.set(s.id, s);
  return s;
}

function emit(s, ev) {
  ev.seq = ++s.seq;
  ev.ts = Date.now();
  s.events.push(ev);
  if (s.events.length > 4000) s.events.splice(0, s.events.length - 3000);
  s.lastActive = Date.now();
  for (const w of s.waiters) w.poke();
  return ev;
}

// A finished block replaces its streamed pieces: drop them from the log.
function compact(s, key) {
  s.events = s.events.filter((e) => !(e.key === key && (e.t === "delta" || e.t === "block_start")));
}

function setRunning(s, running) {
  if (s.running === running) return;
  s.running = running;
  emit(s, { t: "status", running });
}

// The SDK's slash-command list (skills, plugin and custom commands, Claude Code's own). Replaced as a
// whole whenever the CLI pushes a new one; an empty or name-only list is not an answer and is ignored.
function setCommands(s, list) {
  if (!Array.isArray(list)) return;
  const commands = list.filter((c) => c && typeof c === "object" && typeof c.name === "string" && c.name)
    .map((c) => ({ name: c.name, description: cut(c.description ?? "", 220), argumentHint: c.argumentHint ?? "", aliases: c.aliases ?? undefined, builtin: c.builtin === true }));
  if (!commands.length) return;
  if (JSON.stringify(commands) === JSON.stringify(s.commands)) return;
  s.commands = commands;
  s.events = s.events.filter((e) => e.t !== "commands");
  emit(s, { t: "commands", commands });
}

// Asks the live query for its commands (cheap once it has started); never keeps an empty answer.
async function refreshCommands(s) {
  const q = s.q;
  if (!q?.supportedCommands) return;
  try {
    const list = await Promise.race([q.supportedCommands(), new Promise((_r, rej) => setTimeout(() => rej(new Error("timeout")), 6000))]);
    if (s.q === q) setCommands(s, list);
  } catch (e) { log("supportedCommands:", e.message); }
}

// Back to an empty conversation (the same session tab): what /new and the CLI's own reset leave behind.
function resetState(s) {
  s.events = [];
  s.live.clear();
  s.tools.clear();
  s.base = { cost: 0, input: 0, output: 0, turns: 0 };
  s.latest = { cost: 0, input: 0, output: 0, turns: 0 };
  s.context = null;
  s.cachePct = null;
  s.tokenParts = null;
  s.title = "";
  s.inflight = 0;
  s.updated = Date.now();
}

function totals(s) {
  return {
    cost: s.base.cost + s.latest.cost,
    input: s.base.input + s.latest.input,
    output: s.base.output + s.latest.output,
    turns: s.base.turns + s.latest.turns,
    cachePct: s.cachePct ?? null,
    limits: s.limits ?? {},
    tokenParts: s.tokenParts ?? null,
  };
}

function publicState(s) {
  return {
    id: s.id, sdkId: s.sdkId, cwd: s.cwd, title: s.title, model: s.model, actual: s.actual, effort: s.effort, mode: s.mode,
    running: s.running, commandCount: s.commands.length, project: s.project, profile: s.profile, updated: s.updated,
    awake: Boolean(s.q), claude: s.claudeVersion,
    auth: s.auth ? { ...s.auth, keySet: hasKey(s.auth.keyEnv) } : null,
    usage: { ...totals(s), context: s.context },
    pending: [...s.pending.values()].map((p) => p.req),
    seq: s.seq, epoch: EPOCH,
  };
}

// ---------------------------------------------------------------- SDK messages -> events

function blocksToEvents(s, blocks, { uuid, depth = 0, live = null, history = false }) {
  let n = 0;
  for (const [i, b] of (blocks ?? []).entries()) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" || b.type === "thinking") {
      if (depth) continue; // a sub-agent's prose stays out of the transcript
      const kind = b.type;
      const text = kind === "text" ? b.text : b.thinking;
      let key = null;
      const slot = live?.find((l) => l.kind === kind && !l.used);
      if (slot) { slot.used = true; key = slot.key; }
      key ??= `${history ? "h" : "m"}:${uuid}:${i}`;
      if (kind === "text" && !String(text ?? "").trim()) { compact(s, key); continue; }
      if (kind === "thinking" && !String(text ?? "").trim()) {
        const streamed = s.events.filter((e) => e.key === key && e.t === "delta").map((e) => e.text).join("");
        if (!streamed) { compact(s, key); emit(s, { t: "block", kind, key, text: "", hidden: true }); continue; }
        emit(s, { t: "block", kind, key, text: streamed });
        compact(s, key);
        continue;
      }
      emit(s, { t: "block", kind, key, text: String(text) });
      compact(s, key);
      n++;
    } else if (b.type === "tool_use" || b.type === "server_tool_use" || b.type === "mcp_tool_use") {
      const info = toolInfo(b.name, b.input);
      s.tools.set(b.id, { name: b.name, input: b.input });
      emit(s, { t: "tool", id: b.id, name: b.name, depth, ...info });
      n++;
    }
  }
  return n;
}

function handleUserMessage(s, m, history = false) {
  const content = m.message?.content;
  if (!Array.isArray(content)) return;
  for (const b of content) {
    if (b?.type !== "tool_result") continue;
    const text = textOfResult(b.content);
    const lines = text ? text.split("\n") : [];
    emit(s, {
      t: "tool_result", id: b.tool_use_id, ok: !b.is_error,
      summary: oneLine(lines.find((l) => l.trim()) ?? "（無輸出）", 100) + (lines.length > 1 ? `  (+${lines.length - 1} 行)` : ""),
      text: cut(text, 6000),
    });
  }
}

const ERRORS = {
  authentication_failed: "尚未登入或憑證無效：請在終端機執行 claude 並 /login，或檢查設定檔的環境變數。",
  billing_error: "帳務問題：訂閱或額度無法使用。",
  rate_limit: "已達速率或用量上限，稍後再試。",
  invalid_request: "請求被拒絕（invalid request）。",
  server_error: "伺服器錯誤，稍後再試。",
  max_output_tokens: "輸出長度達上限。",
};

function handleStream(s, m) {
  if (m.parent_tool_use_id) return;
  const e = m.event;
  if (!e) return;
  if (e.type === "message_start") {
    const id = e.message?.id;
    if (id) {
      s.live.set(id, []);
      for (const k of [...s.live.keys()].slice(0, -4)) s.live.delete(k);
      s.curMsg = id;
    }
  } else if (e.type === "content_block_start") {
    const kind = e.content_block?.type;
    if ((kind === "text" || kind === "thinking") && s.curMsg) {
      const key = `m:${s.curMsg}:${e.index}`;
      s.live.get(s.curMsg)?.push({ index: e.index, kind, key, used: false });
      emit(s, { t: "block_start", key, kind });
    }
  } else if (e.type === "content_block_delta" && s.curMsg) {
    const slot = s.live.get(s.curMsg)?.find((l) => l.index === e.index);
    if (!slot) return;
    const d = e.delta;
    const text = d?.type === "text_delta" ? d.text : d?.type === "thinking_delta" ? d.thinking : null;
    if (text) emit(s, { t: "delta", key: slot.key, kind: slot.kind, text });
  }
}

function handleAssistant(s, m) {
  const depth = m.parent_tool_use_id ? 1 : 0;
  // A "<synthetic>" assistant message is the CLI answering for itself (/cost, /context…): a note, not a reply.
  if (m.message?.model === "<synthetic>" && !m.error && Array.isArray(m.message.content)) {
    const text = m.message.content.filter((b) => b?.type === "text").map((b) => b.text).join("\n").trim();
    if (text) { emit(s, { t: "note", text: cut(text, 6000) }); return; }
  }
  const live = s.live.get(m.message?.id) ?? null;
  blocksToEvents(s, m.message?.content, { uuid: m.uuid, depth, live });
  if (m.error) emit(s, { t: "error", message: ERRORS[m.error] ?? `模型回報錯誤：${m.error}` });
}

function sumUsage(m) {
  let input = 0, output = 0, window = 0;
  for (const u of Object.values(m.modelUsage ?? {})) {
    input += (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0);
    output += u.outputTokens ?? 0;
    window = Math.max(window, u.contextWindow ?? 0);
  }
  return { input, output, window };
}

async function handleResult(s, m) {
  const u = sumUsage(m);
  s.latest = { cost: m.total_cost_usd ?? 0, input: u.input, output: u.output, turns: m.num_turns ?? 0 };
  {
    // Cache efficiency of the latest turn: cacheRead / (input + cacheRead + cacheCreate), from result.usage.
    const ru = m.usage ?? {};
    const inp = ru.input_tokens ?? 0, cr = ru.cache_read_input_tokens ?? 0, cc = ru.cache_creation_input_tokens ?? 0;
    const den = inp + cr + cc;
    if (den > 0) s.cachePct = Math.round((cr / den) * 100);
    s.tokenParts = { input: inp, output: ru.output_tokens ?? 0, cacheRead: cr, cacheCreate: cc };
  }
  const ok = m.subtype === "success" && !m.is_error;
  const errText = ok ? "" : m.result || (m.errors ?? []).join("\n") || m.subtype;
  const downgraded = !ok && downgradeEffort(s, errText);
  s.inflight = Math.max(0, s.inflight - 1);
  emit(s, {
    t: "result", ok, subtype: m.subtype, durationMs: m.duration_ms, turnCost: null,
    error: ok || downgraded ? null : cut(errText, 600),
    usage: { ...totals(s), window: u.window },
  });
  if (s.inflight === 0) setRunning(s, false);
  s.updated = Date.now();
  saveIndex();
  // Context fill, asked of the live process; best effort.
  if (s.q) {
    try {
      const c = await Promise.race([s.q.getContextUsage({ detail: "summary" }), new Promise((_r, rej) => setTimeout(() => rej(new Error("timeout")), 8000))]);
      s.context = { tokens: c.totalTokens, max: c.maxTokens, pct: c.percentage };
      emit(s, { t: "usage", ...totals(s), context: s.context });
    } catch {
      if (u.window) { s.context = null; emit(s, { t: "usage", ...totals(s), context: null, window: u.window }); }
    }
  }
}

function handle(s, m) {
  switch (m.type) {
    case "system":
      if (m.subtype === "init") {
        if (m.session_id && m.session_id !== s.sdkId) { s.sdkId = m.session_id; }
        s.persisted = true;
        s.actual = m.model ?? s.actual;
        s.model ??= s.actual;
        s.claudeVersion = m.claude_code_version ?? null;
        if (m.permissionMode && MODES.includes(m.permissionMode)) s.mode = m.permissionMode;
        emit(s, { t: "init", model: s.model, actual: s.actual, effort: s.effort, mode: s.mode, version: s.claudeVersion, tools: (m.tools ?? []).length, apiKeySource: m.apiKeySource });
        setCommands(s, m.slash_commands);
        refreshCommands(s);
        saveIndex();
      } else if (m.subtype === "status") {
        if (m.permissionMode && MODES.includes(m.permissionMode) && m.permissionMode !== s.mode) {
          s.mode = m.permissionMode;
          emit(s, { t: "mode", mode: s.mode });
        }
        if (m.status === "compacting") emit(s, { t: "notice", text: "正在壓縮對話內容…" });
      } else if (m.subtype === "compact_boundary") {
        const c = m.compact_metadata ?? {};
        const from = c.pre_tokens ? `${Math.round(c.pre_tokens / 1000)}k` : null;
        const to = c.post_tokens ? `${Math.round(c.post_tokens / 1000)}k` : null;
        emit(s, { t: "notice", text: `已壓縮對話內容${from && to ? `（${from} → ${to} tokens）` : from ? `（原本 ${from} tokens）` : ""}${c.trigger === "auto" ? " · 自動" : ""}` });
      } else if (m.subtype === "local_command_output") {
        // Output of a command the CLI ran itself (/cost, /context…): a note, not a Claude reply.
        const text = String(m.content ?? "").trim();
        if (text) emit(s, { t: "note", text: cut(text, 6000) });
      } else if (m.subtype === "commands_changed") {
        setCommands(s, m.commands);
      } else if (m.subtype === "api_retry") {
        emit(s, { t: "notice", text: "連線不穩，重試中…" });
      }
      break;
    case "conversation_reset":
      // The CLI cleared the conversation itself (a /clear that reached it, leaving plan mode with a clear).
      if (m.session_id) s.sdkId = m.session_id;
      resetState(s);
      emit(s, { t: "reset", why: m.trigger ?? null });
      break;
    case "rate_limit_event": {
      const i = m.rate_limit_info;
      if (i && i.rateLimitType) {
        s.limits ??= {};
        const u = typeof i.utilization === "number" ? Math.min(100, Math.max(0, Math.round(i.utilization * 100))) : null;
        const prev = s.limits[i.rateLimitType];
        s.limits[i.rateLimitType] = { pct: u ?? prev?.pct ?? null, resetsAt: typeof i.resetsAt === "number" ? i.resetsAt * 1000 : prev?.resetsAt ?? null };
        emit(s, { t: "usage", ...totals(s), context: s.context });
      }
      break;
    }
    case "stream_event": handleStream(s, m); break;
    case "assistant": handleAssistant(s, m); break;
    case "user": handleUserMessage(s, m); break;
    case "result": handleResult(s, m).catch((e) => log("result handling:", e.message)); break;
    default: break;
  }
}

// ---------------------------------------------------------------- permissions

function askPermission(s, toolName, input, o) {
  const id = randomUUID().slice(0, 8);
  const info = toolInfo(toolName, input);
  const req = {
    id, tool: toolName, toolUseId: o.toolUseID, label: info.label, icon: info.icon, summary: info.summary, detail: info.detail ?? null,
    title: o.title ?? null, description: o.description ?? null, reason: o.decisionReason ?? null,
    canAlways: !o.suppressAlwaysAllowRule && toolName !== "AskUserQuestion" && toolName !== "ExitPlanMode",
    defaultToNo: Boolean(o.defaultToNo), at: Date.now(),
  };
  return new Promise((resolve) => {
    const entry = { req, input, suggestions: o.suggestions ?? [], resolve };
    s.pending.set(id, entry);
    emit(s, { t: "permission_request", ...req });
    o.signal?.addEventListener("abort", () => {
      if (s.pending.delete(id)) {
        emit(s, { t: "permission_resolved", id, decision: "aborted" });
        resolve({ behavior: "deny", message: "已中止" });
      }
    });
  });
}

function answerPermission(s, body) {
  const entry = s.pending.get(body.id);
  if (!entry) return false;
  s.pending.delete(body.id);
  const { input, suggestions, req } = entry;
  let result;
  if (body.decision === "allow") {
    result = { behavior: "allow", updatedInput: input };
  } else if (body.decision === "always") {
    const updates = suggestions.length
      ? suggestions.map((u) => ({ ...u, destination: "session" }))
      : [{ type: "addRules", rules: [{ toolName: req.tool }], behavior: "allow", destination: "session" }];
    result = { behavior: "allow", updatedInput: input, updatedPermissions: updates };
  } else if (body.decision === "answer") {
    result = { behavior: "allow", updatedInput: { ...input, answers: body.answers ?? {} } };
  } else {
    result = { behavior: "deny", message: oneLine(body.message, 300) || "使用者拒絕了這個操作" };
  }
  emit(s, { t: "permission_resolved", id: body.id, decision: body.decision, tool: req.tool, toolUseId: req.toolUseId });
  entry.resolve(result);
  return true;
}

function denyAllPending(s, message) {
  for (const [id, entry] of [...s.pending]) {
    s.pending.delete(id);
    emit(s, { t: "permission_resolved", id, decision: "aborted" });
    entry.resolve({ behavior: "deny", message });
  }
}

// ---------------------------------------------------------------- query lifecycle

function makeQueue() {
  const items = [];
  let wake = null;
  let done = false;
  return {
    push(m) { items.push(m); wake?.(); wake = null; },
    close() { done = true; wake?.(); wake = null; },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) { yield items.shift(); continue; }
        if (done) return;
        await new Promise((r) => { wake = r; });
      }
    },
  };
}

function loadProject(id) {
  return (readJson(path.join(STUDIO, "projects.json"), {}).projects ?? []).find((p) => p.id === id) ?? null;
}
function loadProfile(id) {
  return (readJson(TEST_PROFILES || path.join(STUDIO, "profiles.json"), {}).profiles ?? []).find((p) => p.id === id) ?? null;
}

function ensureQuery(s) {
  if (s.q) return;
  if (!sdk) throw new Error(`Claude Agent SDK 無法載入：${sdkError}`);
  const profile = loadProfile(s.profile);
  const { env, missing } = buildEnv(process.env, loadProject(s.project), profile);
  // An API-key profile: the key comes from a named environment variable, or nothing starts (no fallback to the login).
  const auth = applyAuth(profile, env);
  if (!auth.ok) throw new Error(auth.error);
  if (missing.length) emit(s, { t: "notice", text: `環境中沒有這些變數：${missing.join("、")}` });
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `herdr-studio-chat/${VERSION}`;
  delete env.CLAUDECODE; // started from inside another Claude Code? this is a fresh session
  // The compact target a `:auto-compact-Nk` / `:1m` selection asks for; the CLI reads it once, at start.
  const win = autoCompactFor(s.model);
  if (win !== undefined) s.window = win;
  if (typeof s.window === "number") env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(s.window);
  else if (win === null) delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const inbox = makeQueue();
  const ac = new AbortController();
  const options = {
    cwd: s.cwd,
    env,
    abortController: ac,
    permissionMode: s.mode,
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    thinking: { type: "adaptive", display: "summarized" },
    systemPrompt: { type: "preset", preset: "claude_code" },
    settingSources: ["user", "project", "local"],
    canUseTool: (tool, input, o) => askPermission(s, tool, input, o),
  };
  // Which claude the SDK drives: the person's installed one (an auth profile's default) or the SDK's bundled copy.
  if (profile?.cli === "installed" || (profile?.auth && profile.cli !== "bundled")) {
    const cli = resolveInstalledClaude();
    if (cli.path) options.pathToClaudeCodeExecutable = cli.path;
    else emit(s, { t: "notice", text: `找不到已安裝的 claude（${cli.why}），改用內建的 CLI` });
  }
  const sdkModel = sdkModelFor(s.model);
  if (sdkModel) options.model = sdkModel;
  if (s.effort) options.effort = s.effort;
  if (s.persisted && s.sdkId) options.resume = s.sdkId;
  else { options.sessionId = s.seed ?? s.id; s.sdkId = options.sessionId; }
  s.base = totals(s);
  s.latest = { cost: 0, input: 0, output: 0, turns: 0 };
  const q = sdk.query({ prompt: inbox, options });
  s.q = q; s.inbox = inbox; s.ac = ac;
  s.loop = (async () => {
    try {
      for await (const m of q) handle(s, m);
    } catch (e) {
      if (!ac.signal.aborted && !downgradeEffort(s, e?.message)) emit(s, { t: "error", message: `Claude 程序中斷：${oneLine(e?.message ?? e, 400)}` });
    } finally {
      if (s.q === q) { s.q = null; s.inbox = null; s.ac = null; }
      s.inflight = 0;
      denyAllPending(s, "工作階段已結束");
      setRunning(s, false);
    }
  })();
}

function closeQuery(s) {
  if (!s.q) return;
  const q = s.q;
  s.base = totals(s);
  s.latest = { cost: 0, input: 0, output: 0, turns: 0 };
  s.inbox?.close();
  try { q.close(); } catch {}
  s.q = null; s.inbox = null;
}

function sendMessage(s, text) {
  ensureQuery(s);
  if (!s.title) {
    s.title = oneLine(text, 48);
    emit(s, { t: "meta", title: s.title });
  }
  s.inflight += 1;
  s.updated = Date.now();
  emit(s, { t: "user", id: randomUUID().slice(0, 8), text });
  setRunning(s, true);
  s.inbox.push({
    type: "user", message: { role: "user", content: text }, parent_tool_use_id: null,
    origin: { kind: "human" },
  });
  saveIndex();
}

async function interrupt(s) {
  denyAllPending(s, "使用者中斷");
  if (!s.q) { setRunning(s, false); return; }
  try { await s.q.interrupt(); } catch (e) { log("interrupt:", e.message); }
  // A result normally follows; if it never does, don't leave the UI spinning.
  setTimeout(() => { if (s.running && s.q && Date.now() - s.lastActive > 2500) { s.inflight = 0; setRunning(s, false); } }, 3000);
}

// ---------------------------------------------------------------- model, effort, reset

// Switches the session to a selection (preset id or alias). A live query changes model in place
// (setModel); when the compact window differs the process has to be restarted, because the CLI reads
// CLAUDE_CODE_AUTO_COMPACT_WINDOW once at start: the query is closed and the next message resumes
// the same conversation. Refused while a turn is running (a restart would cut it off).
async function switchModel(s, selection) {
  const model = selection ? String(selection) : null;
  const want = autoCompactFor(model);
  const windowChanged = want !== undefined && (want ?? null) !== (s.window ?? null);
  if (s.running && s.q && windowChanged) return { error: "這個設定要重啟 Claude 程序，請等這一輪結束或先中斷。", status: 409 };
  const sdkModel = sdkModelFor(model);
  let restarted = false;
  if (s.q) {
    if (windowChanged) { closeQuery(s); restarted = true; }
    else { try { await s.q.setModel(sdkModel); } catch (e) { return { error: String(e?.message ?? e), status: 500 }; } }
  }
  s.model = model;
  if (want !== undefined) s.window = want;
  emit(s, { t: "model", model, actual: s.actual, restarted });
  saveIndex();
  return { ok: true, model, restarted };
}

// Effort goes in at start (options.effort) and, on a live query, through applyFlagSettings.
async function switchEffort(s, effort) {
  const level = normalizeEffort(effort);
  if (!level) return { error: "不支援的 effort", status: 400 };
  if (s.q) {
    try { await s.q.applyFlagSettings({ effortLevel: level }); }
    catch (e) { closeQuery(s); log("applyFlagSettings failed, restarting:", e.message); }
  }
  s.effort = level;
  emit(s, { t: "effort", effort: level });
  saveIndex();
  return { ok: true, effort: level };
}

// The plan did not allow the effort level: fall back so the next send works (BAT does the same).
function downgradeEffort(s, text) {
  const r = effortRejection(text);
  if (!r) return false;
  s.effort = r.fallback;
  emit(s, { t: "effort", effort: s.effort });
  emit(s, { t: "notice", text: `你的方案不支援 effort「${r.rejected}」，已改成「${s.effort}」，請再送一次。` });
  closeQuery(s); // the running process still has the old level; the next message starts one with the new
  return true;
}

// /new and /clear: an empty conversation in the same tab. The SDK session id is forgotten and a new
// one is made at the next message; the old transcript stays on disk (it is still in the resume list).
function resetSession(s) {
  if (s.running) return { error: "請先中斷目前的回覆。", status: 409 };
  denyAllPending(s, "對話已重設");
  closeQuery(s);
  s.sdkId = null;
  s.persisted = false;
  s.seed = randomUUID();
  resetState(s);
  if (s.commands.length) emit(s, { t: "commands", commands: s.commands });
  emit(s, { t: "reset", why: "new" });
  saveIndex();
  return { ok: true };
}

// /abort: the interrupt did not help, or there is nothing to interrupt: end the process. The conversation
// stays; the next message starts a new process and resumes it.
function abortSession(s) {
  denyAllPending(s, "已強制中斷");
  closeQuery(s);
  s.inflight = 0;
  setRunning(s, false);
  emit(s, { t: "notice", text: "已強制中斷" });
  return { ok: true };
}

// The SDK's own model list, for the picker's second group: rows the table does not already cover.
// Asked of a live query (a session that has none is woken for it); cached while non-empty.
let sdkModelsCache = { at: 0, rows: [] };
async function sdkModelRows(s) {
  if (Date.now() - sdkModelsCache.at < 5 * 60 * 1000 && sdkModelsCache.rows.length) return sdkModelsCache.rows;
  const q = s.q ?? [...sessions.values()].find((x) => x.q)?.q;
  if (!q?.supportedModels) return [];
  try {
    const rows = (await q.supportedModels())
      .filter((m) => m && typeof m.value === "string" && !TABLE_KEYS.has(m.value) && !TABLE_KEYS.has(m.value.replace(/\[1m\]$/, "")))
      .map((m) => ({ value: m.value, label: m.displayName || m.value, desc: cut(m.description ?? "", 90), efforts: m.supportedEffortLevels ?? null }));
    if (rows.length) sdkModelsCache = { at: Date.now(), rows };
    return rows;
  } catch (e) { log("supportedModels:", e.message); return []; }
}

// Starts the process without a message so its command and model lists exist; waits for them.
async function warm(s) {
  if (s.commands.length) return;
  try { ensureQuery(s); } catch (e) { return; }
  const t0 = Date.now();
  while (!s.commands.length && s.q && Date.now() - t0 < 12000) {
    await refreshCommands(s);
    if (!s.commands.length) await new Promise((r) => setTimeout(r, 400));
  }
}

// Fork: the SDK's forkSession, cut at a message the tab shows. The tab counts its messages the way
// loadHistory emits them (a user message with text = one, each assistant text block = one) and says
// how many come after the cut (`drop`), so the count from the end finds the same message here.
async function forkAt(s, drop) {
  if (!sdk?.forkSession) return { status: 500, error: "這個版本的 SDK 不支援分支" };
  if (!s.sdkId) return { status: 409, error: "這個對話還沒有可分支的內容" };
  if (s.running) return { status: 409, error: "Claude 正在回覆，等這一輪結束再分支" };
  let upTo;
  const n = Math.max(0, Number(drop) || 0);
  if (n > 0) {
    const marks = [];
    for (const m of await sdk.getSessionMessages(s.sdkId, { dir: s.cwd })) {
      if (m.parent_tool_use_id) continue;
      const content = m.message?.content;
      if (m.type === "user") {
        const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
        if (text.trim() && !text.trimStart().startsWith("<")) marks.push(m.uuid);
      } else if (m.type === "assistant" && Array.isArray(content)) {
        for (const b of content) if (b?.type === "text" && String(b.text ?? "").trim()) marks.push(m.uuid);
      }
    }
    const at = marks.length - 1 - n;
    if (at < 0) return { status: 400, error: "找不到分支點（對話可能被壓縮過）" };
    upTo = marks[at];
  }
  try {
    const r = await sdk.forkSession(s.sdkId, { dir: s.cwd, upToMessageId: upTo, title: s.title ? `${s.title}（分支）` : undefined });
    return { ok: true, sessionId: r.sessionId };
  } catch (e) { return { status: 500, error: `分支失敗：${oneLine(e?.message ?? e, 300)}` }; }
}

// The text of a user message the tab shows (null for tool results, system notes and the like).
function shownUserText(m) {
  if (m.type !== "user" || m.parent_tool_use_id) return null;
  const content = m.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
  return text.trim() && !text.trimStart().startsWith("<") ? text : null;
}

// Rewind: drop a user prompt and everything after it, so the next message continues from just before it
// (Claude Code's /rewind; BAT's claude.rewindToPrompt). Conversation only: no file checkpointing is on, so
// edited files stay as they are. Instead of cutting the JSONL by hand, the SDK's forkSession copies the
// transcript up to the message before the prompt into a new session id (the original stays on disk, as in BAT),
// and the tab switches to the copy; the next ensureQuery resumes it. The prompt is found the way Fork finds a
// message: `drop` messages (user texts and assistant text blocks) come after it; `text` double-checks it.
async function rewindAt(s, b) {
  if (!sdk?.forkSession) return { status: 500, error: "這個版本的 SDK 不支援回溯" };
  if (s.running || s.inflight > 0) return { status: 409, error: "Claude 正在回覆，請先中斷或等這一輪結束再回到之前" };
  if (!s.sdkId || !s.persisted) return { status: 409, error: "這個對話還沒有可回到的內容" };
  const want = String(b?.text ?? "").trim();
  const n = Math.max(0, Number(b?.drop) || 0);
  let all;
  try { all = await sdk.getSessionMessages(s.sdkId, { dir: s.cwd }); }
  catch (e) { return { status: 500, error: `讀不到對話內容：${oneLine(e?.message ?? e, 200)}` }; }
  const marks = []; // { at: index in all, user: boolean }
  all.forEach((m, i) => {
    if (m.parent_tool_use_id) return;
    if (shownUserText(m) !== null) { marks.push({ at: i, user: true }); return; }
    const content = m.message?.content;
    if (m.type === "assistant" && Array.isArray(content)) for (const blk of content) if (blk?.type === "text" && String(blk.text ?? "").trim()) marks.push({ at: i, user: false });
  });
  let k = marks.length - 1 - n;
  const same = (i) => marks[i]?.user && (!want || shownUserText(all[marks[i].at]).trim() === want);
  if (!same(k)) { // counts drifted (an auto-sent turn, a compacted history): the nearest prompt with the same text
    let best = -1;
    if (want) marks.forEach((m, i) => { if (same(i) && (best < 0 || Math.abs(i - k) < Math.abs(best - k))) best = i; });
    if (best < 0) return { status: 400, error: "找不到這則訊息（對話可能被壓縮過），沒有回到之前" };
    k = best;
  }
  const target = marks[k].at;
  let prev = null;
  for (let i = target - 1; i >= 0; i--) if (!all[i].parent_tool_use_id) { prev = all[i]; break; }
  const kept = marks.slice(0, k).filter((m) => m.user).length;
  const removed = marks.length - k - 1; // the shown messages after the prompt
  let newId = null;
  if (prev) {
    try { newId = (await sdk.forkSession(s.sdkId, { dir: s.cwd, upToMessageId: prev.uuid, title: s.title || undefined })).sessionId; }
    catch (e) { return { status: 500, error: `回到之前失敗：${oneLine(e?.message ?? e, 300)}` }; }
  }
  // The copy is made; from here the tab is switched over. A process still holding the old transcript goes away.
  denyAllPending(s, "已回到之前");
  closeQuery(s); // keeps the cost and token totals (that money was spent); the turn count is set below
  if (newId) { s.sdkId = newId; s.persisted = true; }
  else { s.sdkId = null; s.persisted = false; s.seed = randomUUID(); } // the first prompt: back to an empty conversation
  s.events = [];
  s.live.clear();
  s.tools.clear();
  s.inflight = 0;
  s.latest = { cost: 0, input: 0, output: 0, turns: 0 };
  s.base.turns = kept;
  s.context = null; s.cachePct = null; s.tokenParts = null; // measured on the removed tail
  s.updated = Date.now();
  emit(s, { t: "reset", why: "rewind" });
  if (newId) await loadHistory(s);
  emit(s, { t: "notice", text: `已回到這則訊息之前（移除 ${removed + 1} 則），原本的對話仍保留在磁碟上；檔案不會還原` });
  if (s.commands.length) emit(s, { t: "commands", commands: s.commands });
  emit(s, { t: "usage", ...totals(s), context: s.context });
  saveIndex();
  return { ok: true, sdkId: s.sdkId, removed, kept, text: shownUserText(all[target]) };
}

async function loadHistory(s) {
  if (!sdk || !s.sdkId) return;
  try {
    const all = await sdk.getSessionMessages(s.sdkId, { dir: s.cwd });
    const msgs = all.slice(-160);
    if (all.length > msgs.length) emit(s, { t: "notice", text: `較早的 ${all.length - msgs.length} 則訊息未顯示` });
    for (const m of msgs) {
      if (m.parent_tool_use_id) continue;
      const content = m.message?.content;
      if (m.type === "user") {
        if (typeof content === "string" || (Array.isArray(content) && content.some((b) => b?.type === "text"))) {
          const text = typeof content === "string" ? content : content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
          if (text.trim() && !text.trimStart().startsWith("<")) emit(s, { t: "user", id: m.uuid.slice(0, 8), text });
        }
        handleUserMessage(s, { message: m.message }, true);
      } else if (m.type === "assistant") {
        blocksToEvents(s, content, { uuid: m.uuid, history: true });
      }
    }
  } catch (e) {
    emit(s, { t: "notice", text: `無法載入舊對話內容：${oneLine(e?.message ?? e, 200)}` });
  }
}

// ---------------------------------------------------------------- listing

async function listForCwd(cwd) {
  const want = norm(cwd);
  const out = new Map();
  for (const r of index.sessions) {
    if (cwd && norm(r.cwd) !== want) continue;
    if (!r.persisted) continue;
    out.set(r.sdkId ?? r.id, { id: r.id, sdkId: r.sdkId, title: r.title || "（未命名）", cwd: r.cwd, updated: r.updated, source: "chat", model: r.model });
  }
  for (const s of sessions.values()) {
    if (cwd && norm(s.cwd) !== want) continue;
    if (!s.persisted) continue;
    out.set(s.sdkId ?? s.id, { id: s.id, sdkId: s.sdkId, title: s.title || "（未命名）", cwd: s.cwd, updated: s.updated, source: "chat", live: true, running: s.running, model: s.model });
  }
  if (sdk) {
    try {
      for (const r of await sdk.listSessions({ dir: cwd || undefined, limit: 40 })) {
        if (out.has(r.sessionId)) continue;
        out.set(r.sessionId, { id: r.sessionId, sdkId: r.sessionId, title: oneLine(r.customTitle || r.summary || r.firstPrompt || "（未命名）", 60), cwd: r.cwd ?? cwd, updated: r.lastModified, source: "cli" });
      }
    } catch (e) { log("listSessions:", e.message); }
  }
  return [...out.values()].sort((a, b) => b.updated - a.updated).slice(0, 40);
}

// ---------------------------------------------------------------- HTTP

const send = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
};

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2_000_000) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw Object.assign(new Error("bad JSON"), { status: 400 }); }
}

function mergeDeltas(events) {
  const out = [];
  for (const e of events) {
    const prev = out[out.length - 1];
    if (e.t === "delta" && prev?.t === "delta" && prev.key === e.key) out[out.length - 1] = { ...e, text: prev.text + e.text };
    else out.push(e);
  }
  return out;
}

function pollEvents(s, after, waitMs, signal) {
  const collect = () => {
    const events = mergeDeltas(s.events.filter((e) => e.seq > after).slice(0, 600));
    return { events, last: events.length ? events[events.length - 1].seq : s.seq, state: publicState(s) };
  };
  if (s.events.some((e) => e.seq > after) || waitMs <= 0) return Promise.resolve(collect());
  return new Promise((resolve) => {
    let settled = false, pokeTimer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(pokeTimer); clearTimeout(maxTimer);
      s.waiters.delete(waiter);
      resolve(collect());
    };
    // After the first new event wait a beat so a burst of deltas goes out as one.
    const waiter = { poke: () => { if (!pokeTimer) pokeTimer = setTimeout(done, 45); } };
    const maxTimer = setTimeout(done, waitMs);
    s.waiters.add(waiter);
    signal?.addEventListener("abort", () => { settled = true; clearTimeout(pokeTimer); clearTimeout(maxTimer); s.waiters.delete(waiter); resolve({ events: [], last: after, state: null }); });
  });
}

// The Claude Code version the SDK was built to drive (its package.json says; no process is started).
function sdkCliVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(HERE, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"), "utf8")).claudeCodeVersion ?? null; } catch { return null; }
}

let server = null;
let boundPort = 0;

async function route(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  const host = String(req.headers.host ?? "");
  if (req.headers.origin || !(host === `127.0.0.1:${boundPort}` || host === `localhost:${boundPort}`)) return send(res, 403, { error: "forbidden" });
  const parts = url.pathname.split("/").filter(Boolean);
  const method = req.method;
  if (method === "POST" && !String(req.headers["content-type"] ?? "").includes("application/json")) return send(res, 415, { error: "json only" });

  if (method === "GET" && parts[0] === "health") {
    return send(res, 200, { ok: true, app: "studio-chat", version: VERSION, epoch: EPOCH, pid: process.pid, port: boundPort, sessions: sessions.size, running: [...sessions.values()].filter((x) => x.running || x.pending.size).length, awake: [...sessions.values()].filter((x) => x.q).length, sdk: Boolean(sdk), sdkError, node: process.version });
  }
  if (method === "POST" && parts[0] === "shutdown") {
    send(res, 200, { ok: true });
    setTimeout(shutdown, 50);
    return;
  }
  if (method === "GET" && parts[0] === "auth-names") {
    // Names only (and set/unset, plus which claude would run): never a value or a length.
    const profiles = readJson(TEST_PROFILES || path.join(STUDIO, "profiles.json"), {}).profiles ?? [];
    const cli = resolveInstalledClaude();
    return send(res, 200, {
      names: authNames(profiles.map((p) => p.auth?.apiKeyEnv).filter(Boolean)),
      cli: { kind: cli.kind, path: cli.path, version: await installedVersion(cli), bundled: sdkCliVersion() },
    });
  }
  if (method === "POST" && parts[0] === "profiles" && parts.length === 1) {
    // The "new API-key chat" form. Validates, then adds one line to profiles.json (names only, nothing else touched).
    const b = await readBody(req);
    const file = TEST_PROFILES || path.join(STUDIO, "profiles.json");
    let raw;
    try { raw = fs.readFileSync(file, "utf8"); } catch (e) { return send(res, 500, { error: `讀不到 profiles.json：${e.message}` }); }
    let ids;
    try { ids = JSON.parse(raw).profiles.map((p) => p.id); } catch { return send(res, 500, { error: "profiles.json 格式有誤，請先修正" }); }
    const made = buildProfile(b, ids);
    if (!made.ok) return send(res, 400, { error: made.error });
    try {
      const next = appendProfileText(raw, made.profile);
      if (fs.readFileSync(file, "utf8") !== raw) return send(res, 409, { error: "profiles.json 剛被改過，請再按一次建立" }); // raced an editor
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, next, "utf8");
      fs.renameSync(tmp, file);
    } catch (e) { return send(res, 500, { error: String(e.message ?? e) }); }
    log(`profile added: ${made.profile.id}`);
    return send(res, 200, { ok: true, id: made.profile.id, name: made.profile.name, keySet: hasKey(made.profile.auth.apiKeyEnv) });
  }
  if (parts[0] !== "sessions") return send(res, 404, { error: "not found" });

  if (parts.length === 1 && method === "GET") {
    return send(res, 200, { sessions: await listForCwd(url.searchParams.get("cwd")) });
  }
  if (parts.length === 1 && method === "POST") {
    const b = await readBody(req);
    if (!b.cwd || !fs.existsSync(b.cwd)) return send(res, 400, { error: `資料夾不存在：${b.cwd ?? ""}` });
    const profile = b.profile ? loadProfile(b.profile) : null;
    // Reattach to a live session when asked to resume one.
    if (b.resume) {
      const live = [...sessions.values()].find((s) => s.id === b.resume || s.sdkId === b.resume);
      if (live) return send(res, 200, { ...publicState(live), reattached: true });
    }
    const known = b.resume ? index.sessions.find((r) => r.id === b.resume || r.sdkId === b.resume) : null;
    // Is there a transcript to resume? (A tab restored after the sidecar lost a session
    // that never had a turn asks for an id that is not on disk: that starts fresh.)
    let persisted = false;
    if (b.resume) {
      try { persisted = Boolean(await sdk?.getSessionInfo(known?.sdkId ?? b.resume, { dir: b.cwd })); } catch { persisted = Boolean(known?.persisted); }
    }
    const s = newSession({
      id: known?.id ?? (b.resume && !persisted ? b.resume : undefined),
      sdkId: persisted ? (known?.sdkId ?? b.resume) : null,
      persisted,
      cwd: b.cwd, project: known?.project ?? b.project, profile: known?.profile ?? b.profile,
      title: known?.title ?? "",
      model: known?.model ?? b.model ?? profile?.model ?? null,
      mode: known?.mode ?? b.permissionMode ?? profile?.permissionMode ?? "bypassPermissions",
      effort: known?.effort ?? b.effort ?? profile?.effort,
      created: known?.created,
    });
    if (persisted) await loadHistory(s);
    if (s.auth && !hasKey(s.auth.keyEnv)) emit(s, { t: "error", message: applyAuth(profile, {}).error });
    saveIndex();
    return send(res, 200, publicState(s));
  }

  const s = sessions.get(parts[1]);
  if (!s) return send(res, 404, { error: "no such session" });
  const action = parts[2] ?? "";

  if (method === "GET" && !action) return send(res, 200, publicState(s));
  if (method === "GET" && action === "commands") {
    if (url.searchParams.get("warm")) await warm(s); else await refreshCommands(s);
    return send(res, 200, { commands: s.commands, ready: s.commands.length > 0 });
  }
  if (method === "GET" && action === "models") {
    if (url.searchParams.get("warm") && !s.q) { try { ensureQuery(s); } catch {} await new Promise((r) => setTimeout(r, 600)); }
    return send(res, 200, { sdk: await sdkModelRows(s) });
  }
  if (method === "GET" && action === "events") {
    s.lastPoll = Date.now();
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    const wait = Math.min(Number(url.searchParams.get("wait") ?? 0) || 0, 25000);
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const r = await pollEvents(s, after, wait, ac.signal);
    s.lastPoll = Date.now();
    if (res.writableEnded || res.destroyed) return;
    return send(res, 200, { ...r, epoch: EPOCH });
  }
  if (method === "DELETE" && !action) {
    closeQuery(s);
    sessions.delete(s.id);
    index.sessions = index.sessions.filter((r) => r.id !== s.id);
    saveIndex();
    return send(res, 200, { ok: true });
  }
  if (method !== "POST") return send(res, 405, { error: "method not allowed" });
  const b = await readBody(req);

  switch (action) {
    case "message": {
      const text = String(b.text ?? "").trim();
      if (!text) return send(res, 400, { error: "empty" });
      try { sendMessage(s, text); } catch (e) { emit(s, { t: "error", message: String(e.message ?? e) }); return send(res, 500, { error: String(e.message ?? e) }); }
      return send(res, 200, { ok: true });
    }
    case "permission":
      return answerPermission(s, b) ? send(res, 200, { ok: true }) : send(res, 404, { error: "no such request" });
    case "mode": {
      if (!MODES.includes(b.mode)) return send(res, 400, { error: "bad mode" });
      s.mode = b.mode;
      if (s.q) { try { await s.q.setPermissionMode(b.mode); } catch (e) { return send(res, 500, { error: String(e.message ?? e) }); } }
      emit(s, { t: "mode", mode: s.mode });
      saveIndex();
      return send(res, 200, { ok: true, mode: s.mode });
    }
    case "model": {
      const r = await switchModel(s, b.model);
      return r.error ? send(res, r.status ?? 500, { error: r.error }) : send(res, 200, r);
    }
    case "effort": {
      const r = await switchEffort(s, b.effort);
      return r.error ? send(res, r.status ?? 500, { error: r.error }) : send(res, 200, r);
    }
    case "reset": {
      const r = resetSession(s);
      return r.error ? send(res, r.status ?? 500, { error: r.error }) : send(res, 200, { ...r, state: publicState(s) });
    }
    case "fork": {
      const r = await forkAt(s, b.drop);
      return r.error ? send(res, r.status ?? 500, { error: r.error }) : send(res, 200, r);
    }
    case "rewind": {
      const r = await rewindAt(s, b);
      return r.error ? send(res, r.status ?? 500, { error: r.error }) : send(res, 200, r);
    }
    case "abort":
      return send(res, 200, abortSession(s));
    case "interrupt":
      await interrupt(s);
      return send(res, 200, { ok: true });
    case "sleep":
      if (s.running) return send(res, 409, { error: "running" });
      closeQuery(s);
      return send(res, 200, { ok: true });
    default:
      return send(res, 404, { error: "not found" });
  }
}

async function handler(req, res) {
  try { await route(req, res); } catch (e) {
    if (!res.headersSent) send(res, e.status ?? 500, { error: String(e.message ?? e) });
    else res.end();
  }
}

// ---------------------------------------------------------------- start / stop

async function healthOf(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return j?.app === "studio-chat" ? j : null;
  } catch { return null; }
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => { srv.off("error", reject); resolve(srv); });
  });
}

function shutdown() {
  log("shutting down");
  for (const s of sessions.values()) { denyAllPending(s, "sidecar 結束"); closeQuery(s); }
  clearTimeout(indexTimer);
  try { saveIndexNow(); } catch {}
  try { if (fs.readFileSync(PORT_FILE, "utf8").trim() === String(boundPort)) fs.unlinkSync(PORT_FILE); } catch {}
  server?.close();
  setTimeout(() => process.exit(0), 300);
}
function saveIndexNow() {
  for (const s of sessions.values()) {
    const rec = { id: s.id, sdkId: s.sdkId, cwd: s.cwd, title: s.title, model: s.model, mode: s.mode, project: s.project, profile: s.profile, created: s.created, updated: s.updated, persisted: s.persisted };
    const at = index.sessions.findIndex((r) => r.id === s.id);
    if (at >= 0) index.sessions[at] = rec; else index.sessions.push(rec);
  }
  writeJsonAtomic(INDEX_FILE, index);
}

async function main() {
  // Single instance: the port file, then the preferred port, decide who is first.
  if (TEST_PORT) server = await listen(TEST_PORT);
  else {
    const filePort = Number(fs.existsSync(PORT_FILE) ? fs.readFileSync(PORT_FILE, "utf8").trim() : 0);
    if (filePort && (await healthOf(filePort))) { log(`already running on ${filePort}`); process.exit(0); }
    try {
      server = await listen(PREFERRED_PORT);
    } catch (e) {
      if (e.code === "EADDRINUSE" && (await healthOf(PREFERRED_PORT))) { log("already running"); process.exit(0); }
      server = await listen(0);
    }
  }
  boundPort = server.address().port;
  if (!TEST_PORT) fs.writeFileSync(PORT_FILE, String(boundPort), "utf8");
  server.requestTimeout = 0;
  server.headersTimeout = 30000;
  log(`studio-chat ${VERSION} listening on 127.0.0.1:${boundPort} (pid ${process.pid})`);
  setInterval(() => {
    for (const s of sessions.values()) {
      if (s.q && !s.running && !s.pending.size && Date.now() - s.lastActive > IDLE_CLOSE_MS) { log(`sleeping ${s.id.slice(0, 8)}`); closeQuery(s); }
      // Waiting on an answer nobody can see (its tab is gone): deny and let it finish.
      if (s.pending.size && !s.waiters.size && Date.now() - s.lastPoll > ORPHAN_MS) { log(`orphaned permission ${s.id.slice(0, 8)}`); interrupt(s).catch(() => {}); }
    }
  }, 60_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", (e) => log("unhandledRejection:", e?.message ?? e));
process.on("uncaughtException", (e) => log("uncaughtException:", e?.message ?? e));

main().catch((e) => { log("fatal:", e.message); process.exit(1); });
