// Studio usage helper: reads Claude Code's per-session statusline snapshots (plus the numbers in
// its transcripts) and Codex's session logs, prints one compact JSON document on stdout for
// mods/studio-status. It only reads numbers (never prints message text) and never touches
// credential files.
//
//   node usage.mjs  ->  { now, sessions: [...], accounts: { claude: {five, seven}, codex: {five, seven} } }
//
// Claude: ~/.claude/statusline-sessions/<id>.json (+ statusline-last.json as fallback), and the
//         `usage` numbers of the transcript each snapshot names (today's tokens).
// Codex:  ~/.codex/sessions/YYYY/MM/DD/*.jsonl (token_count events, turn_context).

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const NOW = Date.now();
const MIDNIGHT = new Date(NOW).setHours(0, 0, 0, 0);
const RECENT = 48 * 3600 * 1000;
const FULL_LIMIT = 60 * 1024 * 1024;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const win = (w, at) => (w && num(w.used_percentage ?? w.used_percent) !== null
  ? { p: num(w.used_percentage ?? w.used_percent), r: num(w.resets_at), min: num(w.window_minutes), at }
  : null);

function parseLines(text, keep) {
  const res = [];
  for (const line of text.split("\n")) {
    if (!line || !keep.some((k) => line.includes(k))) continue;
    try { res.push(JSON.parse(line)); } catch {}
  }
  return res;
}

// Today's tokens from a Claude transcript: fresh input (input + cache writes) and output, one
// count per request (streamed copies of a request carry the same id; the last one is final).
// Transcripts only grow, so each run reads just the new bytes; progress (numbers only) is kept
// in a small cache file in the temp folder.
// Each request is kept as [input, output, cache read, cache write, time] so the session's whole
// breakdown and today's part both come from the same cache.
const CACHE = path.join(os.tmpdir(), "herdr-studio-usage-cache.json");
let cache = {}, cacheDirty = false;
try { cache = JSON.parse(await fs.readFile(CACHE, "utf8")); } catch {}

async function claudeUsage(file) {
  if (!file) return null;
  let fh;
  try { fh = await fs.open(file, "r"); } catch { return null; }
  try {
    const size = (await fh.stat()).size;
    let c = cache[file];
    if (!c || c.v !== 2 || c.off > size) c = cache[file] = { v: 2, off: 0, reqs: {} };
    if (size > c.off) {
      const buf = Buffer.alloc(size - c.off);
      await fh.read(buf, 0, buf.length, c.off);
      const cut = buf.lastIndexOf(10);
      if (cut >= 0) {
        for (const e of parseLines(buf.subarray(0, cut).toString("utf8"), ['"usage"'])) {
          const u = e.message?.usage;
          const ts = Date.parse(e.timestamp);
          if (!u || !(ts > 0)) continue;
          c.reqs[e.requestId ?? e.message?.id ?? e.uuid] = [u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0, ts];
        }
        c.off += cut + 1;
        cacheDirty = true;
      }
    }
    const life = { in: 0, out: 0, cr: 0, cw: 0 };
    let dayIn = 0, dayOut = 0;
    const all = Object.values(c.reqs);
    for (const [i, o, cr, cw, ts] of all) {
      life.in += i; life.out += o; life.cr += cr; life.cw += cw;
      if (ts >= MIDNIGHT) { dayIn += i + cw; dayOut += o; }
    }
    return { dayIn, dayOut, life, requests: all.length };
  } catch { return null; } finally { await fh.close(); }
}

async function claude() {
  const dir = path.join(HOME, ".claude", "statusline-sessions");
  const files = [];
  try {
    for (const n of await fs.readdir(dir)) if (n.endsWith(".json")) files.push(path.join(dir, n));
  } catch {}
  files.push(path.join(HOME, ".claude", "statusline-last.json"));
  const stats = await Promise.all(files.map(async (f) => [f, await fs.stat(f).catch(() => null)]));
  stats.sort((a, b) => (b[1]?.mtimeMs ?? 0) - (a[1]?.mtimeMs ?? 0));
  const out = [], seen = new Set();
  for (const [f, st] of stats) {
    if (!st) continue;
    if (out.length > 0 && NOW - st.mtimeMs > RECENT) continue;
    let j;
    try { j = JSON.parse((await fs.readFile(f, "utf8")).replace(/^﻿/, "")); } catch { continue; }
    const id = j.session_id ?? path.basename(f, ".json");
    if (seen.has(id)) continue;
    seen.add(id);
    const cw = j.context_window ?? {}, cu = cw.current_usage ?? {}, pc = j.prompt_cache ?? {}, rl = j.rate_limits ?? {};
    const used = num(cw.used_percentage)
      ?? (num(cw.context_window_size) ? ((cu.input_tokens ?? 0) + (cu.cache_creation_input_tokens ?? 0) + (cu.cache_read_input_tokens ?? 0)) / cw.context_window_size * 100 : null);
    const mtime = Math.round(st.mtimeMs);
    const day = await claudeUsage(j.transcript_path);
    const dayOk = day && mtime >= MIDNIGHT;
    out.push({
      k: "claude", id, mtime,
      cwd: j.cwd ?? j.workspace?.current_dir ?? null,
      dirs: [j.cwd, j.workspace?.current_dir, j.workspace?.project_dir].filter(Boolean),
      model: j.model?.display_name ?? j.model?.id ?? null,
      tin: num(cw.total_input_tokens), tout: num(cw.total_output_tokens),
      dayIn: dayOk ? day.dayIn : null, dayOut: dayOk ? day.dayOut : null,
      life: day?.life ?? null, turns: num(pc.requests) ?? day?.requests ?? null, durMs: num(j.cost?.total_duration_ms),
      effort: j.effort?.level ?? null, transcript: j.transcript_path ?? null,
      ctxUsed: (cu.input_tokens ?? 0) + (cu.cache_creation_input_tokens ?? 0) + (cu.cache_read_input_tokens ?? 0),
      cost: num(j.cost?.total_cost_usd), ctx: used, ctxSize: num(cw.context_window_size),
      cache: num(pc.hit_ratio), warm: pc.warm === true, seen: pc.caching_observed === true, expires: num(pc.expires_at),
      _five: win(rl.five_hour, mtime), _seven: win(rl.seven_day, mtime),
    });
  }
  return out;
}

async function readEnds(file, size, n) {
  const fh = await fs.open(file, "r");
  try {
    const headLen = Math.min(size, n);
    const head = Buffer.alloc(headLen);
    await fh.read(head, 0, headLen, 0);
    let tail = null;
    if (size > n) {
      tail = Buffer.alloc(n);
      await fh.read(tail, 0, n, size - n);
    }
    return { head: head.toString("utf8"), tail: tail ? tail.toString("utf8") : null };
  } finally {
    await fh.close();
  }
}

// Newest first. Everything from the last two days, and enough older ones to find rate limits.
async function codexFiles() {
  const root = path.join(HOME, ".codex", "sessions");
  const sub = async (d) => {
    try { return (await fs.readdir(d)).filter((x) => /^\d+$/.test(x)).sort().reverse(); } catch { return []; }
  };
  const found = [];
  const cutoff = NOW - RECENT - 24 * 3600 * 1000;
  outer:
  for (const y of await sub(root)) {
    for (const m of await sub(path.join(root, y))) {
      for (const d of await sub(path.join(root, y, m))) {
        const day = new Date(Number(y), Number(m) - 1, Number(d)).getTime();
        if (found.length >= 8 && day < cutoff) break outer;
        const dir = path.join(root, y, m, d);
        let names = [];
        try { names = (await fs.readdir(dir)).filter((n) => n.endsWith(".jsonl")); } catch {}
        for (const n of names) {
          const f = path.join(dir, n);
          const st = await fs.stat(f).catch(() => null);
          if (st) found.push({ f, size: st.size, mtime: st.mtimeMs });
        }
      }
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

const KEEP = ['"session_meta"', '"turn_context"', '"token_count"', '"task_started"'];

async function codexEvents(f, size, mtime) {
  if (mtime >= MIDNIGHT && size <= FULL_LIMIT) return { full: true, ev: parseLines(await fs.readFile(f, "utf8"), KEEP) };
  const ends = await readEnds(f, size, 768 * 1024);
  const head = parseLines(ends.head, KEEP);
  const tail = ends.tail ? parseLines(ends.tail.slice(ends.tail.indexOf("\n") + 1), KEEP.slice(1)) : [];
  return { full: false, ev: [...head, ...tail] };
}

async function codex() {
  const files = await codexFiles();
  const recent = files.filter((x, i) => i === 0 || NOW - x.mtime <= RECENT);
  const sessions = [];
  let five = null, seven = null;
  const takeLimits = (ev, mtime) => {
    for (let i = ev.length - 1; i >= 0 && !(five && seven); i--) {
      const p = ev[i].payload;
      if (ev[i].type !== "event_msg" || p?.type !== "token_count" || !p.rate_limits) continue;
      const at = Date.parse(ev[i].timestamp) || mtime;
      five ??= win(p.rate_limits.primary, at);
      seven ??= win(p.rate_limits.secondary, at);
    }
  };
  for (const { f, size, mtime } of recent) {
    let r;
    try { r = await codexEvents(f, size, mtime); } catch { continue; }
    const ev = r.ev;
    const meta = ev.find((e) => e.type === "session_meta")?.payload;
    const ctxs = ev.filter((e) => e.type === "turn_context").map((e) => e.payload);
    const lastCtx = ctxs[ctxs.length - 1];
    const tcs = ev.filter((e) => e.type === "event_msg" && e.payload?.type === "token_count" && e.payload.info);
    const lastTc = tcs[tcs.length - 1]?.payload;
    const tot = lastTc?.info?.total_token_usage ?? {}, last = lastTc?.info?.last_token_usage ?? {};
    const ctxSize = num(lastTc?.info?.model_context_window);
    // The log's own last event time; a file's mtime can be newer (copied, touched).
    const lastTs = Math.max(0, ...ev.map((e) => Date.parse(e.timestamp) || 0)) || Math.round(mtime);
    let dayIn = null, dayOut = null;
    if (r.full && lastTc) {
      // Cumulative totals: today's part is the last total minus the last one before midnight.
      const before = [...tcs].reverse().find((e) => Date.parse(e.timestamp) < MIDNIGHT)?.payload.info.total_token_usage ?? {};
      const fresh = (u) => (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0);
      dayIn = Math.max(0, fresh(tot) - fresh(before));
      dayOut = Math.max(0, (tot.output_tokens ?? 0) - (before.output_tokens ?? 0));
    }
    sessions.push({
      k: "codex", id: meta?.id ?? path.basename(f, ".jsonl"), mtime: lastTs,
      cwd: lastCtx?.cwd ?? meta?.cwd ?? null,
      dirs: [lastCtx?.cwd, meta?.cwd].filter(Boolean),
      model: lastCtx?.model ?? null,
      tin: num(tot.input_tokens), tout: num(tot.output_tokens), dayIn, dayOut, cost: null,
      life: lastTc ? { in: (tot.input_tokens ?? 0) - (tot.cached_input_tokens ?? 0), out: tot.output_tokens ?? 0, cr: tot.cached_input_tokens ?? 0, cw: tot.cache_write_input_tokens ?? 0 } : null,
      turns: r.full ? ev.filter((e) => e.payload?.type === "task_started").length : null,
      durMs: Date.parse(meta?.timestamp) > 0 ? Math.max(0, lastTs - Date.parse(meta.timestamp)) : null,
      effort: lastCtx?.effort ?? null, mode: lastCtx?.collaboration_mode?.mode ?? null, transcript: f,
      ctxUsed: num(last.input_tokens),
      ctx: ctxSize && num(last.input_tokens) !== null ? last.input_tokens / ctxSize * 100 : null, ctxSize,
      cache: num(tot.input_tokens) ? (tot.cached_input_tokens ?? 0) / tot.input_tokens : null,
      warm: false, seen: false, expires: null,
    });
    takeLimits(ev, mtime);
  }
  // Nothing recent carried limits: look further back for the newest event that did.
  for (const { f, size, mtime } of files.filter((x) => !recent.includes(x)).slice(0, 25)) {
    if (five || seven) break;
    try { takeLimits((await codexEvents(f, size, 0)).ev, mtime); } catch {}
  }
  return { sessions, five, seven };
}

const T0 = Date.now();
const timed = async (n, p) => { const r = await p; if (process.argv.includes("--time")) console.error(n, Date.now() - T0); return r; };
const [a, b] = await Promise.all([timed("claude", claude().catch(() => [])), timed("codex", codex().catch(() => ({ sessions: [], five: null, seven: null })))]);
const first = (list, key) => list.find((s) => s[key])?.[key] ?? null;
const accounts = {
  claude: { five: first(a, "_five"), seven: first(a, "_seven") },
  codex: { five: b.five, seven: b.seven },
};
for (const s of a) { delete s._five; delete s._seven; }
const sessions = [...a, ...b.sessions].sort((x, y) => y.mtime - x.mtime);
if (cacheDirty) await fs.writeFile(CACHE, JSON.stringify(cache)).catch(() => {});
process.stdout.write(JSON.stringify({ now: NOW, sessions, accounts }));
