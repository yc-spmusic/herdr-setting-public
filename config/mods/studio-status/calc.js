// Pure helpers for the Studio usage bar: matching, formatting, levels. No herdr imports,
// so they can be tried in plain node.

export const norm = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

// "claude" | "codex" | null for a pane that runs that agent.
export function agentKind(pane) {
  const a = `${pane?.app ?? ""} ${pane?.program?.key ?? ""}`.toLowerCase();
  if (a.includes("claude")) return "claude";
  if (a.includes("codex")) return "codex";
  return null;
}

// The focused pane's own session: same agent kind, same folder (a parent folder counts less),
// newest first. Never borrows another pane's session.
// Returns { kind, s }: kind is null when the pane is not an agent; s is null with no match yet.
export function pick(sessions, pane) {
  const kind = agentKind(pane);
  if (!kind) return { kind: null, s: null };
  const c = norm(pane.cwd);
  let best = null, top = 0;
  for (const s of sessions) {
    if (s.k !== kind || !c) continue;
    let score = 0;
    for (const d of s.dirs ?? []) {
      const n = norm(d);
      if (n === c) score = 2;
      else if (score < 1 && n && c.startsWith(`${n}/`)) score = 1;
    }
    if (score > top) { best = s; top = score; }
  }
  return { kind, s: best };
}

// One rate-limit window of an account. A window whose reset time has passed is shown as reset
// (0%), with how old the reading is.
export function windowState(w, nowMs, fallback) {
  if (!w) return null;
  const reset = w.r != null && w.r * 1000 <= nowMs;
  return { label: winLabel(w, fallback), p: reset ? 0 : w.p, reset, r: w.r, age: w.at != null ? nowMs - w.at : null };
}

// Today's totals per agent over the sessions touched since local midnight. Tokens are today's
// fresh input plus output (cache reads left out). Claude cost is each session's running total.
export function todayTotals(sessions, nowMs) {
  const since = startOfToday(nowMs);
  const out = { claude: { n: 0, cost: 0, tok: 0 }, codex: { n: 0, cost: 0, tok: 0 } };
  for (const s of sessions) {
    if (s.mtime < since || !out[s.k]) continue;
    const o = out[s.k];
    o.n++;
    o.cost += s.cost ?? 0;
    o.tok += (s.dayIn ?? 0) + (s.dayOut ?? 0);
  }
  return out;
}

// Rough text width in px, to decide what still fits on one line.
export function tw(text, size = 11.5) {
  let n = 0;
  for (const ch of String(text)) n += ch.charCodeAt(0) > 0x2e80 ? 1.02 : 0.56;
  return Math.ceil(n * size);
}

export function ageText(ms) {
  const s = Math.max(0, ms / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} 分鐘前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小時前`;
  return `${Math.round(s / 86400)} 天前`;
}

// Short reset hint: "2h10m" inside a day, else the weekday.
export function resetTiny(resetSec, nowMs) {
  if (resetSec == null) return "";
  const left = resetSec - nowMs / 1000;
  if (left <= 0) return "";
  return left < 86400 ? span(left) : `週${DAYS[new Date(resetSec * 1000).getDay()]}`;
}

export const startOfToday = (nowMs) => { const d = new Date(nowMs); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function tok(n) {
  if (n == null) return "—";
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}K`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}
export const usd = (n) => (n == null ? "—" : `$${n.toFixed(2)}`);
export const pct = (n) => (n == null ? "—" : `${Math.round(n)}%`);

const pad = (n) => String(n).padStart(2, "0");
export function span(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s >= 86400) return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return "<1m";
}
export function ago(ms, nowMs) {
  const s = Math.max(0, (nowMs - ms) / 1000);
  if (s < 90) return "剛剛";
  if (s < 3600) return `${Math.round(s / 60)} 分前`;
  if (s < 86400) return `${Math.round(s / 3600)} 時前`;
  return `${Math.round(s / 86400)} 天前`;
}

const DAYS = "日一二三四五六";
// "2h10m 後重置" within a day, else "週五 重置".
export function resetShort(resetSec, nowMs) {
  if (resetSec == null) return "";
  const left = resetSec - nowMs / 1000;
  if (left <= 0) return "";
  if (left < 86400) return `${span(left)} 後重置`;
  return `週${DAYS[new Date(resetSec * 1000).getDay()]} 重置`;
}
// "週五 11/06 20:00"
export function resetFull(resetSec) {
  if (resetSec == null) return "";
  const d = new Date(resetSec * 1000);
  return `週${DAYS[d.getDay()]} ${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const winLabel = (w, fallback) => {
  if (w?.min == null) return fallback;
  return w.min % 1440 === 0 ? `${w.min / 1440}d` : `${Math.round(w.min / 60)}h`;
};

// Level colors: quiet muted; nearly full (85+) is the ember, the one live color.
export function level(p, t) {
  if (p == null) return { text: t.dim, bar: t.dim };
  if (p >= 85) return { text: t.working, bar: t.working };
  return { text: t.muted, bar: t.muted };
}

export const base = (p) => String(p ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(p ?? "");

// "15h 54m", "2d 3h", "12m"
export function dur(ms) {
  if (ms == null) return "—";
  const m = Math.floor(ms / 60000);
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m`;
}
// "02:50"
export function clock(sec) {
  const d = new Date(sec * 1000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
