// The `/` menu: Studio's own commands plus whatever the SDK reports for the session.
//
// Mirrors better-agent-terminal: renderer/src/utils/slash-commands.ts (merge, filter, group)
// and the built-in list in ClaudeAgentPanel.tsx lines 3827-3840. Names BAT owns win over the
// SDK's same-named rows (their copy would be a row that does nothing), the filter is a
// substring match on the name and aliases (not the description), and the groups are
// ordered own commands, Claude Code, plugins, skills.

// `todo`: the feature does not exist in Studio yet; the real menu leaves these out.
export const OWN_COMMANDS = [
  { name: "new", hint: "", desc: "重設對話（清空訊息，重新開始）" },
  { name: "clear", hint: "", desc: "同 /new" },
  { name: "snippet", hint: "", desc: "讓 Claude 顯示並管理片段（snippet）", todo: true },
  { name: "worker", hint: "<name|all> [status|start|stop|restart|reload|clear]", desc: "查看或控制背景程序（worker）", todo: true },
  { name: "resume", hint: "", desc: "繼續先前的對話" },
  { name: "model", hint: "", desc: "選擇模型與上下文大小" },
  { name: "compact", hint: "[instructions]", desc: "手動壓縮對話內容" },
  { name: "rewind", hint: "", desc: "回到你最後一則訊息之前，並把它放回輸入框重新編輯" },
  { name: "abort", hint: "", desc: "立刻強制中斷目前動作" },
  { name: "auto-continue", hint: "[次數] [提示詞 | off]", desc: "一輪結束就自動再送一句話（別名 /ac）", aliases: ["ac"] },
];

// Claude Code's own names, only to tell "ships with Claude Code" from "you installed it".
// A name missing here is still listed, just under another heading. (BAT: slash-commands.ts 42-51)
const CLAUDE_BUILTIN = new Set([
  "bug", "clear", "compact", "config", "cost", "debug", "doctor", "feedback", "help", "init", "login", "logout",
  "memory", "model", "permissions", "plan", "project", "review", "search", "status", "terminal", "vim", "web",
  "batch", "claude-api", "context", "extra-usage", "heapdump", "insights", "keybindings-help", "loop", "pr-comments",
  "release-notes", "schedule", "security-review", "simplify", "update-config",
]);

export const GROUPS = [
  { source: "own", label: "Studio" },
  { source: "builtin", label: "Claude Code" },
  { source: "plugin", label: "外掛" },
  { source: "skill", label: "技能與自訂" },
];

const sourceOf = (c) => (c.name.includes(":") ? "plugin" : c.builtin === true || CLAUDE_BUILTIN.has(c.name) ? "builtin" : "skill");

// own: Studio's commands; sdk: SlashCommand[] from the session ({ name, description, argumentHint, aliases, builtin }).
export function mergeCommands(own, sdk) {
  const seen = new Set(own.map((c) => c.name));
  const out = own.map((c) => ({ name: c.name, hint: c.hint, desc: c.desc, todo: c.todo, aliases: c.aliases, source: "own" }));
  for (const c of sdk ?? []) {
    if (!c || typeof c.name !== "string" || !c.name || seen.has(c.name)) continue;
    seen.add(c.name);
    out.push({ name: c.name, hint: c.argumentHint ?? "", desc: c.description ?? "", aliases: c.aliases, source: sourceOf(c) });
  }
  return out;
}

export function filterCommands(list, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return list;
  return list.filter((c) => c.name.toLowerCase().includes(q) || c.aliases?.some((a) => a.toLowerCase().includes(q)));
}

// Entries in display order (headers and rows), plus the rows alone for arrow keys.
export function layout(list) {
  const entries = [], rows = [];
  for (const g of GROUPS) {
    const items = list.filter((c) => c.source === g.source);
    if (!items.length) continue;
    entries.push({ type: "group", label: g.label });
    for (const c of items) { entries.push({ type: "row", cmd: c, index: rows.length }); rows.push(c); }
  }
  return { entries, rows };
}
