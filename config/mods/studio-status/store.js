// Loads usage numbers through studio/usage.mjs and keeps them fresh. Shared by the bar and
// its detail popup (each copy owns one Usage).

import { exec, appHome, home, watchFolder, shared, setShared } from "herdr";
import { norm } from "./calc.js";

const MIN_GAP = 2500;   // never run the helper more often than this
const POLL = 10000;     // and at least this often while shown

export class Usage {
  constructor() {
    this.data = null;
    this.error = null;
    this.busy = false;
    this.dirty = false;
    this.last = 0;
    this.sig = "";
    this.paint = 0;
    this.publish = false;
  }

  // The newest session's model per folder, for the pane headers. Only when it changed.
  publishModels(sessions) {
    const map = {};
    for (const s of [...sessions].sort((a, b) => b.mtime - a.mtime)) {
      if (!s.model) continue;
      for (const d of [s.cwd, s.dirs?.[0]]) { const k = norm(d); if (k && !(k in map)) map[k] = s.model; }
    }
    if (JSON.stringify(map) !== JSON.stringify(shared("studio.models") ?? {})) setShared("studio.models", map);
  }

  refresh(cx) {
    if (this.busy) { this.dirty = true; return; }
    this.busy = true;
    this.dirty = false;
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        const r = await exec("node", [`${appHome()}/studio/usage.mjs`]);
        if (r.code !== 0) throw new Error((r.stderr || `node exited ${r.code}`).trim().slice(0, 200));
        const data = JSON.parse(r.stdout);
        const sig = JSON.stringify(data.sessions);
        changed = sig !== this.sig || this.error !== null;
        this.sig = sig;
        this.data = data;
        this.error = null;
        if (this.publish) this.publishModels(data.sessions ?? []);
      } catch (e) {
        changed = this.error === null;
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      this.last = Date.now();
      if (changed) { this.paint = Date.now(); cx.notify(); }
    });
  }

  // Ticks every 3 s but only works when due; repaints every 30 s for countdowns.
  start(cx, watch) {
    this.publish = watch;
    this.refresh(cx);
    cx.timer.every(3000, (cx) => {
      const now = Date.now();
      if (now - this.last >= POLL || (this.dirty && now - this.last >= MIN_GAP)) this.refresh(cx);
      if (now - this.paint >= 30000) { this.paint = now; cx.notify(); }
    });
    if (watch) {
      // The statusline writes a snapshot on every render: refresh soon after, not on each one.
      cx.spawn(async (cx) => {
        for (;;) {
          try { await watchFolder(`${home()}/.claude/statusline-sessions`); } catch { return; }
          this.dirty = true;
          // Using cx here also ends this loop once a newer build replaces this one.
          if (Date.now() - this.last >= MIN_GAP) this.refresh(cx);
        }
      });
    }
  }
}
