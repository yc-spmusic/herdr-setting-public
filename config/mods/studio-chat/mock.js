// Fake data for `props: { mock: true }`: the whole chat drawn without the sidecar, to judge
// the look. Nothing here is real; it never leaves this process.

const sh = (text) => ({ kind: "command", text });

export function seedMock(t, { stream, idle }) {
  t.add({ kind: "user", text: "幫我把側欄專案的拖曳排序抽成共用函式，順便確認釘選區不會被影響。" });
  t.add({
    kind: "thinking", live: false, open: false,
    text: "先看 sidebar.js 目前怎麼處理拖曳，再決定共用函式要放在哪。釘選區和一般區是兩個獨立的清單，所以函式要接收「範圍」參數，而不是直接讀全域狀態。",
  });
  t.add({
    kind: "tool", name: "Read", label: "讀取", icon: "file", summary: "…/projects/sidebar.js", depth: 0, open: false,
    detail: { kind: "text", text: "~/.config/herdr-app/mods/projects/sidebar.js" },
    result: { ok: true, summary: "403 行", text: "// The sidebar: pinned, running and grouped projects…\nimport { div, svg } from \"gpui-kit\";\n…" },
  });
  t.add({
    kind: "text", live: false,
    text: [
      "讀完了。目前拖曳邏輯散在 `projectRow` 和 `groupHeader` 兩處，各自算目標索引，所以才會有兩份幾乎一樣的程式。",
      "",
      "我會抽成一個 `reorder(list, from, to)`，兩邊共用：",
      "",
      "```js",
      "// 回傳新順序；越界時夾在範圍內，釘選區和一般區各傳自己的清單",
      "export function reorder(list, from, to) {",
      "  const next = list.slice();",
      "  const [moved] = next.splice(from, 1);",
      "  next.splice(Math.max(0, Math.min(to, next.length)), 0, moved);",
      "  return next;",
      "}",
      "```",
      "",
      "- 釘選區只傳 `pinned`，不會碰到其他清單",
      "- 「未分組」仍固定在最後，不進入 `reorder`",
    ].join("\n"),
  });
  t.add({
    kind: "tool", name: "Edit", label: "編輯", icon: "edit", summary: "…/projects/sidebar.js", depth: 0, open: true,
    detail: {
      kind: "diff", path: "~/.config/herdr-app/mods/projects/sidebar.js",
      old: "const next = list.slice();\nnext.splice(to, 0, next.splice(from, 1)[0]);",
      new: "const next = reorder(list, from, to);",
    },
    result: { ok: true, summary: "已更新", text: "The file mods/projects/sidebar.js has been updated." },
  });
  t.add({
    kind: "tool", name: "Bash", label: "執行", icon: "terminal", summary: "檢查語法  ·  herdr-app check mods/projects", depth: 0, open: false,
    detail: sh("herdr-app check mods/projects"),
    result: { ok: true, summary: "通過", text: "check passed: mods/projects" },
  });
  t.add({
    kind: "tool", name: "Grep", label: "搜尋", icon: "search", summary: "splice\\(  ·  mods/projects", depth: 0, open: false,
    result: { ok: false, summary: "沒有符合的結果", text: "（沒有符合的結果）" },
  });
  if (idle) {
    t.add({
      kind: "tool", name: "Bash", label: "執行", icon: "terminal", summary: "跑測試  ·  npm test -- sidebar", depth: 0, open: false,
      detail: sh("npm test -- sidebar"), result: { ok: true, summary: "通過", text: "sidebar  12 passed" },
    });
    t.add({ kind: "text", live: false, text: "改好了，測試也過了：釘選區的順序只在釘選清單內變動，「未分組」維持在最後。" });
  } else if (stream) {
    t.add({
      kind: "text", live: true,
      text: "兩處都改成呼叫 `reorder` 了。接著我會跑一次完整的檢查，確認釘選區的順序只在",
    });
  } else {
    t.add({
      id: "mock-bash", kind: "tool", name: "Bash", label: "執行", icon: "terminal", summary: "跑測試  ·  npm test -- sidebar", depth: 0, open: false,
      detail: sh("npm test -- sidebar"), result: null,
    });
  }
}

// A pending permission request: the Bash row above waits for it.
export const MOCK_PERMISSION = {
  id: "mock-perm", tool: "Bash", toolUseId: "mock-bash", label: "執行", icon: "terminal", summary: "npm test -- sidebar",
  detail: sh("npm test -- sidebar"), title: "「執行」需要你的許可", description: "跑側欄相關的測試", canAlways: true,
};

// What the real thing would show in the usage line (BAT's footer: tokens, turns, ctx, cache, cost, 7d, reset).
export const MOCK_USAGE = {
  tokens: 84_200, turns: 12, output: 18_420, cost: 1.8342,
  context: { tokens: 84_200, max: 300_000, pct: 28 },
  cachePct: 92,
  limits: {
    five_hour: { pct: 54, resetsAt: Date.now() + (2 * 60 + 13) * 60_000 },
    seven_day: { pct: 37, resetsAt: Date.now() + ((3 * 24 + 4) * 60) * 60_000 },
  },
  tokenParts: { input: 1_200, output: 3_100, cacheRead: 82_000, cacheCreate: 1_000 },
};

// Commands as the SDK's supportedCommands() reports them (SlashCommand: name, description, argumentHint, aliases, builtin).
export const MOCK_SDK_COMMANDS = [
  { name: "context", description: "Show current context usage", argumentHint: "", builtin: true },
  { name: "cost", description: "Show the total cost and duration of this session", argumentHint: "", builtin: true, aliases: ["usage"] },
  { name: "init", description: "Initialize a new CLAUDE.md file with codebase documentation", argumentHint: "", builtin: true },
  { name: "review", description: "Review a pull request", argumentHint: "[pr]", builtin: true },
  { name: "security-review", description: "Complete a security review of the pending changes on the current branch", argumentHint: "", builtin: true },
  { name: "config", description: "Open config panel", argumentHint: "", builtin: true },
  { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<optional custom summarization instructions>", builtin: true },
  { name: "model", description: "Set the AI model for Claude Code", argumentHint: "[model]", builtin: true },
  { name: "simplify", description: "Review changed code for reuse, quality, and efficiency, then fix any issues found", argumentHint: "", builtin: true },
  { name: "discord:configure", description: "Set up the Discord channel", argumentHint: "", builtin: false },
  { name: "telegram:access", description: "Manage Telegram channel access", argumentHint: "", builtin: false },
  { name: "frontend-design", description: "Create distinctive, production-grade frontend interfaces", argumentHint: "", builtin: false },
  { name: "wiki-query", description: "Search and synthesize answers from the compiled wiki", argumentHint: "", builtin: false },
  { name: "daily-update", description: "Run or configure the daily wiki maintenance cycle", argumentHint: "", builtin: false },
];

// Auto-continue: a long task the agent stopped partway, the host sent "繼續" twice, and a third turn is running.
// (BAT: the row reads "Auto-continue 2/5" plus the prompt; see ClaudeAgentPanel.tsx 5325.)
export function seedAutoContinue(t) {
  t.add({ kind: "user", text: "照 plan 把側欄拖曳排序的五個步驟都做完，每做完一步就跑一次檢查。" });
  t.add({ kind: "text", live: false, text: "好，我先做第 1 步：把重複的索引計算抽成 `reorder`。" });
  t.add({
    kind: "tool", name: "Edit", label: "編輯", icon: "edit", summary: "…/projects/sidebar.js", depth: 0, open: false,
    detail: { kind: "diff", path: "mods/projects/sidebar.js", old: "next.splice(to, 0, next.splice(from, 1)[0]);", new: "const next = reorder(list, from, to);" },
    result: { ok: true, summary: "已更新", text: "updated" },
  });
  t.add({ kind: "text", live: false, text: "第 1 步完成。接下來是第 2 步（釘選區獨立排序），要我繼續嗎？" });
  t.add({ kind: "auto", used: 1, max: 5, prompt: "繼續" });
  t.add({
    kind: "tool", name: "Edit", label: "編輯", icon: "edit", summary: "…/projects/sidebar.js", depth: 0, open: false,
    detail: { kind: "diff", path: "mods/projects/sidebar.js", old: "pinned.push(p);", new: "pinned = reorder(pinned, from, to);" },
    result: { ok: true, summary: "已更新", text: "updated" },
  });
  t.add({
    kind: "tool", name: "Bash", label: "執行", icon: "terminal", summary: "herdr-app check mods/projects", depth: 0, open: false,
    detail: sh("herdr-app check mods/projects"), result: { ok: true, summary: "通過", text: "check passed: mods/projects" },
  });
  t.add({ kind: "text", live: false, text: "第 2 步完成，檢查通過。第 3 步會動到 `groupHeader`，先停在這裡等你確認。" });
  t.add({ kind: "auto", used: 2, max: 5, prompt: "繼續" });
  t.add({ kind: "text", live: true, text: "收到，開始第 3 步：把 `groupHeader` 的拖曳也改成呼叫 `reorder`，" });
}

// The usage-limit variant (BAT: Settings > Agent > "Automatically continue after 5H/7D usage limits reset").
export const MOCK_LIMIT_WAIT = "5 小時額度用完了，預計 14:32 重置後自動續跑  ·  送訊息或按停止可取消";

// Fork / handoff: a finished conversation (nothing running), so the footer buttons are enabled.
export const MOCK_FORK_PROMPT = "改成只重排釘選區就好，其他區先不要動";
export const MOCK_HANDOFF = { tab: "Codex（來自 Claude）", records: 142, redactions: 3, bytes: "218 KB", skipped: 0 };

// ---- API-key chat profiles (mock). The picker would come from the sidecar's GET /auth-names: names and
// set/unset only, never a value. The CLI line is what resolveInstalledClaude() reports on this machine.
export const MOCK_AUTH_NAMES = [
  { name: "ANTHROPIC_API_KEY_WORK", set: true },
  { name: "OPENROUTER_API_KEY", set: true },
  { name: "GLM_API_KEY", set: true },
  { name: "ANTHROPIC_API_KEY", set: false },
  { name: "ANTHROPIC_API_KEY_BAND", set: false },
];
export const MOCK_CLI = { kind: "shim-exe", version: "2.1.317", bundled: "2.1.317", path: "…\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe" };
export const MOCK_API_MODELS = [
  { id: "", label: "預設", sub: "跟著 Claude Code 設定" },
  { id: "claude-opus-5-5", label: "Opus 5.5", sub: "claude-opus-5-5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", sub: "claude-sonnet-5-5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", sub: "claude-haiku-5-5" },
];
export const MOCK_KEY_MISSING = (name) => `環境變數 ${name} 沒有設定（或是空的），所以不啟動。這個設定檔只用 API key，不會退回訂閱登入。請用 setx 設定它（設好後直接再傳一次訊息，不用重啟）。`;
