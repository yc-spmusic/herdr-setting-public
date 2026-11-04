// Model selections for the chat, the way better-agent-terminal does them
// (node-sidecar/src/lib/models.mjs, claude-effort.mjs).
//
// A selection is what the person picked and what a session stores: a bare id, a preset
// `<id>:auto-compact-<N>k` (run on the 1M window, compact at N tokens), `<id>:1m` (1M, no
// early compaction) or any alias the SDK knows ("sonnet"). The SDK is handed the model id,
// with `[1m]` appended for the 1M window (Claude Code reads the window from that suffix; a
// bare id runs at 200K), and the compact target goes through the environment variable
// CLAUDE_CODE_AUTO_COMPACT_WINDOW, which the CLI reads once at start.
//
// The table is mirrored by mods/studio-chat/models.js (the picker draws from it).

export const MODEL_TABLE = [
  { id: "claude-opus-5-5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-fable-5-1", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-opus-5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-fable-5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-opus-4-8", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-opus-4-7", contextWindow: 1_000_000, windows: [200_000, 300_000, 400_000, null] },
  { id: "claude-opus-4-6", contextWindow: 1_000_000, windows: [] },
  { id: "claude-sonnet-5-5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-sonnet-5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-sonnet-4-6", contextWindow: 1_000_000, windows: [] },
  { id: "claude-haiku-5-5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-haiku-4-5-20251001", contextWindow: 200_000, windows: [] },
];

const WINDOW_OF = new Map(MODEL_TABLE.flatMap((d) => (d.contextWindow >= 1_000_000 ? [[d.id, d.contextWindow], [`${d.id}[1m]`, d.contextWindow]] : [[d.id, d.contextWindow]])));
const AUTO = /^(.+):auto-compact-(\d+)k$/;
const FULL = /^(.+):(\d+)m$/;

// The base ids the table already covers (and their `[1m]` forms): the SDK's own rows are deduped against these.
export const TABLE_KEYS = new Set(MODEL_TABLE.flatMap((d) => (d.contextWindow >= 1_000_000 ? [d.id, `${d.id}[1m]`] : [d.id])));

// `[1m]` only where it opens a bigger window than the 200K a bare id runs at.
function withContext(baseId, implied = 0) {
  const w = WINDOW_OF.get(baseId) ?? implied;
  return w > 200_000 ? `${baseId}[1m]` : baseId;
}

// The model id to give the SDK for a selection (undefined: let the SDK choose).
export function sdkModelFor(selection) {
  if (!selection) return undefined;
  if (selection.endsWith("[1m]")) return selection;
  const a = AUTO.exec(selection);
  if (a) return withContext(a[1], Number(a[2]) * 1000);
  const f = FULL.exec(selection);
  if (f) return withContext(f[1], Number(f[2]) * 1_000_000);
  return withContext(selection);
}

// The compact window a selection asks for: a number (compact there), null (`:1m`: no early
// compaction), undefined (a plain id or alias: leave the session's window alone).
export function autoCompactFor(selection) {
  if (typeof selection !== "string") return undefined;
  const a = AUTO.exec(selection);
  if (a) return Number(a[2]) * 1000;
  return FULL.test(selection) ? null : undefined;
}

// ---- effort. The SDK's `effort` option: low | medium | high | xhigh | max (BAT adds "ultracode"; not here).
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const DEFAULT_EFFORT = "high";
export const normalizeEffort = (e) => (EFFORTS.includes(e) ? e : null);

// A Claude.ai subscription gets this CLI rejection for levels its plan lacks (BAT: claude-effort.mjs 32-53).
const REJECTED = /Effort level "([a-z]+)" is not available for Claude\.ai subscribers\./i;
export function effortRejection(text) {
  const m = REJECTED.exec(String(text ?? ""));
  if (!m) return null;
  const allowed = [...String(text).matchAll(/"([a-z]+)"/gi)].map((x) => x[1].toLowerCase()).filter((v) => v !== m[1].toLowerCase() && EFFORTS.includes(v));
  return { rejected: m[1].toLowerCase(), fallback: allowed.includes("high") ? "high" : allowed.at(-1) ?? "high" };
}
