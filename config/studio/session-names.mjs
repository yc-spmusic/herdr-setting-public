// Claude Code session names per herdr terminal, for the Studio top bar's auto-rename.
// Claude Code keeps ~/.claude/sessions/<pid>.json ({sessionId, cwd, name, nameSource}); a
// session belongs to the herdr terminal whose shell is its parent (or grandparent, e.g. when
// started through studio/launch.mjs). Prints {"<terminal address>": {name, source, session}}.
// Only live hc terminals and live sessions are listed. Values never include secrets.

import { readdirSync, readFileSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const HC = join(process.env.LOCALAPPDATA ?? "", "Programs", "herdr-core", "hc.exe");
const dir = join(homedir(), ".claude", "sessions");

function sessions() {
  const out = [];
  let files = [];
  try { files = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return out; }
  for (const f of files) {
    try {
      const s = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (s.pid && s.name) out.push(s);
    } catch {}
  }
  return out;
}

function terminalPids() {
  const map = new Map();
  const ls = JSON.parse(execFileSync(HC, ["ls", "--json"], { encoding: "utf8", windowsHide: true }));
  for (const t of ls.terminals ?? []) {
    // Only terminals that run Claude Code (directly or through node, e.g. launch.mjs).
    if (t.state !== "live" || !/claude|node/i.test(t.agent ?? "")) continue;
    try {
      const g = JSON.parse(execFileSync(HC, ["get", t.address, "--json"], { encoding: "utf8", windowsHide: true }));
      if (g.pid) map.set(g.pid, t.address);
    } catch {}
  }
  return map;
}

// pid -> parent pid for the given pids, one PowerShell call per level.
function parents(pids) {
  if (pids.length === 0) return new Map();
  const filter = pids.map((p) => `ProcessId=${Number(p)}`).join(" or ");
  const ps = `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }`;
  const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true });
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (a && b) map.set(a, b);
  }
  return map;
}

// The session's model (its latest statusline snapshot) and permission mode (the last
// permission-mode record in its transcript, read from the file's tail only).
function details(id) {
  const out = { model: null, mode: null };
  if (!id) return out;
  try {
    const snap = JSON.parse(readFileSync(join(homedir(), ".claude", "statusline-sessions", `${id}.json`), "utf8"));
    out.model = snap.model?.display_name ?? snap.model?.id ?? null;
    if (snap.transcript_path) {
      const fd = openSync(snap.transcript_path, "r");
      try {
        const size = fstatSync(fd).size, len = Math.min(size, 512 * 1024);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        const hits = buf.toString("utf8").match(/"type":"permission-mode","permissionMode":"([A-Za-z]+)"/g);
        if (hits) out.mode = hits[hits.length - 1].match(/"permissionMode":"([A-Za-z]+)"/)[1];
      } finally { closeSync(fd); }
    }
  } catch {}
  return out;
}

const result = {};
const list = sessions();
if (list.length) {
  const terms = terminalPids();
  let pending = list.map((s) => ({ s, pid: s.pid }));
  for (let depth = 0; depth < 3 && pending.length; depth++) {
    const up = parents(pending.map((x) => x.pid));
    const next = [];
    for (const x of pending) {
      const parent = up.get(x.pid);
      if (!parent) continue; // the process is gone: a stale session file
      const address = terms.get(parent);
      if (address) result[address] = { name: x.s.name, source: x.s.nameSource ?? null, session: x.s.sessionId ?? null, cwd: x.s.cwd ?? null, ...details(x.s.sessionId) };
      else next.push({ s: x.s, pid: parent });
    }
    pending = next;
  }
}
process.stdout.write(JSON.stringify(result));
