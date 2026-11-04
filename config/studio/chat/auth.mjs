// API-key chat profiles: which `claude` to run, and the environment that makes it use a key.
//
// A profile may carry
//   "auth": { "apiKeyEnv": "NAME", "baseUrl": "https://…" }   NAME is the name of an environment variable
//   "cli":  "installed" | "bundled"                           which claude binary the SDK drives
// Only the NAME is ever stored. The value is read from this process's environment at the moment a session
// starts, put into that session's child environment, and never logged, returned over HTTP or written anywhere.

import { execFileSync, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Names the picker offers: anything that looks like a key or token. The two login tokens are left out because
// an auth profile deletes them (they would only ever be a wrong answer here).
const LOOKS_LIKE_KEY = /(API_KEY|_KEY|TOKEN)$/i;
const NOT_A_KEY = new Set(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
// Removed from an auth profile's environment so nothing can override the key or send the request elsewhere.
const DROP = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

// Windows environment names are case-insensitive but a copied env object is not: match on upper case.
function unset(env, name) {
  const up = name.toUpperCase();
  for (const k of Object.keys(env)) if (k.toUpperCase() === up) delete env[k];
}
function lookup(env, name) {
  const up = name.toUpperCase();
  for (const k of Object.keys(env)) if (k.toUpperCase() === up) return env[k];
  return undefined;
}

// ---------------------------------------------------------------- the Windows environment
// `setx` writes the registry, not the environment of programs already running. So when a name is not in this process's
// environment, the user's variables (HKCU\Environment) and then the machine's are read from the registry. The output of
// `reg query` goes into a Node string and is parsed there: it is never printed, logged or sent anywhere.

const REG_USER = "HKCU\\Environment";
const REG_MACHINE = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";

// name -> value for one registry key (or just `only`). Empty on non-Windows or any failure.
function regValues(key, only) {
  const out = new Map();
  if (process.platform !== "win32") return out;
  let text = "";
  try {
    text = execFileSync("reg", only ? ["query", key, "/v", only] : ["query", key], { encoding: "utf8", timeout: 8000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return out; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^ {4}(.+?) {4}(REG_[A-Z_]+)(?: {4}(.*))?$/.exec(line);
    if (!m || !/^REG_(EXPAND_)?SZ$/.test(m[2])) continue;
    let v = m[3] ?? "";
    if (m[2] === "REG_EXPAND_SZ") v = v.replace(/%([^%]+)%/g, (_x, n) => lookup(process.env, n) ?? `%${n}%`);
    out.set(m[1], v);
  }
  return out;
}

// The value of a variable: this process first, then (process environment only) the user's, then the machine's.
function lookupKey(name, source) {
  const direct = lookup(source, name);
  if (direct !== undefined && direct !== "") return direct;
  if (source !== process.env || process.platform !== "win32") return direct;
  for (const key of [REG_USER, REG_MACHINE]) {
    const v = lookup(Object.fromEntries(regValues(key, name)), name);
    if (v !== undefined && v !== "") return v;
  }
  return direct;
}

// Whether a variable has a value (a boolean only), remembered for a few seconds: state polls ask often.
const seenSet = new Map();
export function hasKey(name) {
  const hit = seenSet.get(name);
  if (hit && Date.now() - hit.at < 3000) return hit.set;
  const v = lookupKey(name, process.env);
  const set = v !== undefined && v !== "";
  seenSet.set(name, { at: Date.now(), set });
  return set;
}

export const validEnvName = (n) => typeof n === "string" && NAME.test(n);

// The host of a base URL for display ("api.anthropic.com" when there is none). Null: not a usable http(s) URL.
export function hostOf(baseUrl) {
  const raw = String(baseUrl ?? "").trim();
  if (!raw) return "api.anthropic.com";
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.host : null;
  } catch { return null; }
}

// What the tab may show about a profile's auth: names and a host, never a value.
export function describeAuth(profile) {
  const a = profile?.auth;
  if (!a || typeof a !== "object") return null;
  return { keyEnv: String(a.apiKeyEnv ?? ""), host: hostOf(a.baseUrl) ?? "（網址無效）", custom: Boolean(String(a.baseUrl ?? "").trim()) };
}

// Mutates `env` (the child environment) for an auth profile. Returns { ok: true } or { ok: false, error }.
// A missing or empty variable refuses: it never falls back to the subscription login.
export function applyAuth(profile, env, source = process.env) {
  const a = profile?.auth;
  if (!a) return { ok: true };
  const name = String(a.apiKeyEnv ?? "").trim();
  if (!validEnvName(name)) return { ok: false, error: `API key 設定檔沒有指定有效的環境變數名稱（目前是「${name}」）。` };
  const value = lookupKey(name, source);
  if (value === undefined || value === "") {
    return { ok: false, error: `環境變數 ${name} 沒有設定（或是空的），所以不啟動。這個設定檔只用 API key，不會退回訂閱登入。請用 setx 設定它（設好後直接再傳一次訊息，不用重啟）。` };
  }
  const host = hostOf(a.baseUrl);
  if (host === null) return { ok: false, error: `API 位址不是有效的 http(s) 網址：${String(a.baseUrl).slice(0, 80)}` };
  for (const k of DROP) unset(env, k);
  unset(env, "ANTHROPIC_API_KEY");
  env.ANTHROPIC_API_KEY = value;
  unset(env, "ANTHROPIC_BASE_URL");
  if (String(a.baseUrl ?? "").trim()) env.ANTHROPIC_BASE_URL = String(a.baseUrl).trim();
  return { ok: true };
}

// Environment variable names that could hold a key, with whether each is set. Names and a boolean only:
// no value, no length. `extra` are names profiles refer to, so an unset one still shows (as unset).
export function authNames(extra = [], source = process.env) {
  const seen = new Map();
  const known = (n) => { const v = lookupKey(n, source); return v !== undefined && v !== ""; };
  const add2 = (n) => {
    if (!validEnvName(n) || NOT_A_KEY.has(n.toUpperCase())) return;
    seen.set(n, { name: n, set: known(n) });
  };
  for (const k of Object.keys(source)) if (LOOKS_LIKE_KEY.test(k)) add2(k);
  if (source === process.env) for (const key of [REG_USER, REG_MACHINE]) for (const [k, v] of regValues(key)) if (LOOKS_LIKE_KEY.test(k) && v !== "") add2(k);
  for (const n of extra) add2(n);
  if (![...seen.keys()].some((k) => k.toUpperCase() === "ANTHROPIC_API_KEY")) add2("ANTHROPIC_API_KEY");
  return [...seen.values()].sort((a, b) => Number(b.set) - Number(a.set) || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- the installed claude

let cached = null;

// Where the person's own `claude` is, and what the SDK can spawn.
//   kind "exe"       a native binary on PATH
//   kind "shim-exe"  a .cmd shim (npm on Windows) whose real target is a native binary: the SDK is given that binary
//   kind "shim-js"   a shim whose target is a node script: the SDK runs it with node
//   kind "none"      not found, or only a shim we cannot see through: the caller falls back to the bundled CLI
// The SDK spawns the path directly, so a bare .cmd/.ps1 cannot be handed to it.
export function resolveInstalledClaude(force = false) {
  if (cached && !force) return cached;
  cached = find();
  return cached;
}

function find() {
  const win = process.platform === "win32";
  let lines = [];
  try {
    lines = execFileSync(win ? "where" : "which", win ? ["claude"] : ["-a", "claude"], { encoding: "utf8", timeout: 8000, windowsHide: true })
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch { return { kind: "none", path: null, why: "PATH 裡找不到 claude" }; }
  for (const p of lines) {
    const ext = path.extname(p).toLowerCase();
    if (ext === ".exe") return { kind: "exe", path: p, via: p };
    if (!win) {
      try { return { kind: "exe", path: fs.realpathSync(p), via: p }; } catch { continue; }
    }
    // npm's Windows shims: claude.cmd names its target after %dp0%; the extensionless file is a sh script.
    const cmd = ext === ".cmd" ? p : fs.existsSync(`${p}.cmd`) ? `${p}.cmd` : null;
    if (!cmd) continue;
    let text = "";
    try { text = fs.readFileSync(cmd, "utf8"); } catch { continue; }
    const m = /"%dp0%\\([^"\r\n]+?\.(exe|js|cjs|mjs))"/i.exec(text) ?? /"%~dp0\\([^"\r\n]+?\.(exe|js|cjs|mjs))"/i.exec(text);
    if (!m) continue;
    const target = path.join(path.dirname(cmd), m[1]);
    if (!fs.existsSync(target)) continue;
    return { kind: m[2].toLowerCase() === "exe" ? "shim-exe" : "shim-js", path: target, via: cmd };
  }
  return { kind: "none", path: null, why: `找到 ${lines.length} 個 claude，但都是看不透的腳本（.ps1／sh）` };
}

// `claude --version` of a resolved binary, cached by path (one short child process).
const versions = new Map();
export function installedVersion(info) {
  if (!info?.path) return Promise.resolve(null);
  if (versions.has(info.path)) return versions.get(info.path);
  const p = new Promise((resolve) => {
    const js = /\.(c|m)?js$/i.test(info.path);
    execFile(js ? process.execPath : info.path, js ? [info.path, "--version"] : ["--version"], { timeout: 15000, windowsHide: true }, (err, out) => {
      resolve(err ? null : String(out).trim().split(/\s+/)[0] || null);
    });
  });
  versions.set(info.path, p);
  return p;
}
