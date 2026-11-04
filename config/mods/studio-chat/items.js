// The transcript: sidecar events folded into a flat list of items the list view draws.
// Plain data, no UI. An item is { id, kind, ... }:
//   user      { text }
//   text      { text, live }               assistant prose (markdown)
//   thinking  { text, live, open }
//   tool      { name, label, icon, summary, detail, depth, result, open }
//   notice    { text, error }
//   note      { text }                     output of a command the CLI ran itself
//   auto      { used, max, prompt }        an automatic "keep going" turn
//   autowait  { text }                     waiting for a usage limit to reset
//   handoff   { tab, records, redactions } handed to Codex
//   forkmark  { text }                     where a forked conversation branched

export class Transcript {
  constructor() {
    this.items = [];
    this.byId = new Map();
    this.n = 0;
  }

  add(item) {
    item.id ??= `i${++this.n}`;
    this.items.push(item);
    this.byId.set(item.id, item);
    return item;
  }

  remove(id) {
    const at = this.items.findIndex((x) => x.id === id);
    if (at >= 0) this.items.splice(at, 1);
    this.byId.delete(id);
  }

  // Drops the item with this id and everything after it (rewind). Returns the removed items.
  truncateFrom(id) {
    const at = this.items.findIndex((x) => x.id === id);
    if (at < 0) return [];
    const gone = this.items.splice(at);
    for (const x of gone) this.byId.delete(x.id);
    return gone;
  }

  // Applies one event. Returns what changed for the caller to react to.
  apply(ev) {
    switch (ev.t) {
      case "user":
        this.add({ kind: "user", text: ev.text });
        return "user";
      case "block_start":
        if (!this.byId.has(ev.key)) this.add({ id: ev.key, kind: ev.kind === "thinking" ? "thinking" : "text", text: "", live: true, open: false });
        return "stream";
      case "delta": {
        const item = this.byId.get(ev.key) ?? this.add({ id: ev.key, kind: ev.kind === "thinking" ? "thinking" : "text", text: "", live: true, open: false });
        item.text += ev.text;
        return "stream";
      }
      case "block": {
        if (ev.hidden) { this.remove(ev.key); return "stream"; }
        const item = this.byId.get(ev.key) ?? this.add({ id: ev.key, kind: ev.kind === "thinking" ? "thinking" : "text", text: "", open: false });
        item.text = ev.text;
        item.live = false;
        return "stream";
      }
      case "tool": {
        if (this.byId.has(ev.id)) return null;
        this.add({ id: ev.id, kind: "tool", name: ev.name, label: ev.label, icon: ev.icon, summary: ev.summary, detail: ev.detail ?? null, depth: ev.depth ?? 0, result: null, open: false });
        return "tool";
      }
      case "tool_result": {
        const item = this.byId.get(ev.id);
        if (item) item.result = { ok: ev.ok, summary: ev.summary, text: ev.text };
        return "tool";
      }
      case "notice":
        this.add({ kind: "notice", text: ev.text });
        return "notice";
      case "note": // what a command the CLI ran itself printed (/cost, /context…)
        this.add({ kind: "note", text: ev.text });
        return "notice";
      case "reset": // the conversation was cleared: start the list over
        this.items = [];
        this.byId.clear();
        return "reset";
      case "error":
        this.add({ kind: "notice", text: ev.message, error: true });
        return "notice";
      default:
        return null;
    }
  }

  toggle(id) {
    const item = this.byId.get(id);
    if (!item || !(item.kind === "tool" || item.kind === "thinking")) return false;
    item.open = !item.open;
    return true;
  }

  // What the assistant is doing now, for the status line.
  doing() {
    const last = [...this.items].reverse().find((x) => !["user", "notice", "note", "auto", "autowait", "handoff", "forkmark"].includes(x.kind));
    if (!last) return "處理中";
    if (last.kind === "thinking" && last.live) return "思考中";
    if (last.kind === "text" && last.live) return "回覆中";
    if (last.kind === "tool" && !last.result) return `${last.label}中`;
    return "處理中";
  }
}
