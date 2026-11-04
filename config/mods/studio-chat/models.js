// The model table behind the picker and the header pill.
//
// Mirrors better-agent-terminal's CLAUDE_MODEL_TABLE (renderer/src/utils/claude-model-presets.ts
// lines 34-53, node-sidecar/src/lib/models.mjs lines 10-29). There it is a hardcoded table, not
// supportedModels(): the SDK's own list is only appended after it for ids the table lacks.
//
// Two axes, flattened into one preset id: `claude-opus-5-5:auto-compact-300k` means the
// model `claude-opus-5-5` run on its 1M window (`[1m]` suffix on the id) with
// CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000; `:1m` means no early compaction. A chip is a
// compact window, not a different model.

// windows: auto-compact targets in tokens, null = the `:1m` preset, [] = no chips at all.
export const MODEL_TABLE = [
  { id: "claude-opus-5-5", label: "Opus 5.5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-fable-5-1", label: "Fable 5.1", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-opus-5", label: "Opus 5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-fable-5", label: "Fable 5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-opus-4-8", label: "Opus 4.8", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-opus-4-7", label: "Opus 4.7", contextWindow: 1_000_000, windows: [200_000, 300_000, 400_000, null] },
  { id: "claude-opus-4-6", label: "Opus 4.6 (1M)", contextWindow: 1_000_000, windows: [] },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-sonnet-5", label: "Sonnet 5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6 (1M)", contextWindow: 1_000_000, windows: [] },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", contextWindow: 1_000_000, windows: [200_000, 300_000, null] },
  { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5", contextWindow: 200_000, windows: [], note: "claude-haiku-4-5" },
];

export const presetId = (def, w) => (w === null ? `${def.id}:${def.contextWindow / 1e6}m` : `${def.id}:auto-compact-${w / 1000}k`);
export const chipLabel = (def, w) => (w === null ? `${def.contextWindow / 1e6}M` : `${w / 1000}K`);

// One row per model; `options` are its chips (value = the preset id the session would run).
export const MODEL_ROWS = MODEL_TABLE.map((def) => ({
  key: def.id,
  label: def.label,
  sub: def.note ?? def.id,
  def,
  options: def.windows.map((w) => ({ value: presetId(def, w), label: chipLabel(def, w), window: w })),
}));

const AUTO = /^(.+):auto-compact-(\d+)k$/;
const FULL = /^(.+):(\d+)m$/;

// A row for a model the SDK lists and the table does not (the picker's second group).
// value is what setModel takes as is; there are no chips (the SDK row carries its own window in the id).
export const sdkRow = (m) => ({ key: m.value, label: m.label || m.value, sub: m.desc || m.value, def: { id: m.value, contextWindow: 0 }, options: [], sdk: true });

// What a stored selection means: the table row, the chip and the pill text.
// Accepts a preset id, a bare id, or an id with the `[1m]` suffix (which the SDK reports).
// `extra`: the SDK rows, searched after the table.
export function describe(selection, extra = []) {
  if (!selection) return null;
  let base = selection, window;
  const a = AUTO.exec(selection), f = FULL.exec(selection);
  if (a) { base = a[1]; window = Number(a[2]) * 1000; }
  else if (f) { base = f[1]; window = null; }
  else if (base.endsWith("[1m]")) { base = base.slice(0, -4); window = null; }
  const row = MODEL_ROWS.find((r) => r.key === base);
  if (!row) {
    const other = extra.find((r) => r.key === selection || r.key === base);
    return other ? { row: other, name: other.label, chip: null, text: other.label } : { row: null, name: selection, chip: null, text: selection };
  }
  if (row.options.length === 0) {
    const big = row.def.contextWindow >= 1e6;
    return { row, name: row.label, chip: null, text: big ? row.label : `${row.label} · ${row.def.contextWindow / 1000}K` };
  }
  // The server gives the SDK a bare table id as `<id>[1m]` too (BAT does the same), so a bare id is the 1M window.
  const w = window === undefined ? null : window;
  const opt = row.options.find((o) => o.window === w);
  return { row, name: row.label, chip: opt ?? null, text: `${row.label} · ${chipLabel(row.def, w)}` };
}

// The entries the picker draws, in order: a group header, then the rows (the table, then the SDK's extras).
export function pickerEntries(extra = []) {
  return [
    { type: "group", label: "模型" },
    ...MODEL_ROWS.map((row) => ({ type: "row", row })),
    ...(extra.length ? [{ type: "group", label: "Claude 提供的其他模型" }, ...extra.map((row) => ({ type: "row", row }))] : []),
  ];
}

// ---- effort (BAT: renderer/src/types/index.ts lines 29-32; sidecar lib/claude-effort.mjs)
// The SDK's `effort` option takes low | medium | high | xhigh | max; BAT adds its own
// "ultracode" on top and defaults a session to "high".
export const EFFORTS = [
  { id: "low", label: "low", tip: "最快、最省，少想一點" },
  { id: "medium", label: "medium", tip: "一般任務" },
  { id: "high", label: "high", tip: "預設，多數工作的平衡點" },
  { id: "xhigh", label: "xhigh", tip: "更深的思考" },
  { id: "max", label: "max", tip: "最深，最慢也最貴" },
];
