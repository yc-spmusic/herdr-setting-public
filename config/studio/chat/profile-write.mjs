// Adds an API-key chat profile to studio/profiles.json: validates the fields, then inserts ONE line into the
// "profiles" array as text, so the rest of the file (its _說明, line layout, order) stays byte for byte as it was.
// Only names are stored: the key's variable NAME and an optional base URL, never a value.

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MODEL = /^[A-Za-z0-9._:\[\]-]{1,80}$/;
const RESERVED = new Set(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
const MODES = ["default", "acceptEdits", "plan", "bypassPermissions"];

// body: { name, keyEnv, baseUrl?, model?, mode? } -> { ok: true, profile } | { ok: false, error }
export function buildProfile(body, existingIds = []) {
  const name = String(body?.name ?? "").trim();
  if (!name || name.length > 80 || /[\u0000-\u001f]/.test(name)) return { ok: false, error: "名稱不能是空的，也不能超過 80 字。" };
  const keyEnv = String(body?.keyEnv ?? "").trim();
  if (!NAME.test(keyEnv)) return { ok: false, error: "環境變數名稱只能用英文字母、數字和底線，而且不能以數字開頭。" };
  if (RESERVED.has(keyEnv.toUpperCase())) return { ok: false, error: `${keyEnv} 是登入用的 token，會被清掉，請換一個名稱。` };
  const baseUrl = String(body?.baseUrl ?? "").trim();
  if (baseUrl) {
    let u;
    try { u = new URL(baseUrl); } catch { return { ok: false, error: "API 位址不是有效的網址。" }; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "API 位址要以 http:// 或 https:// 開頭。" };
    if (u.username || u.password || /\s/.test(baseUrl)) return { ok: false, error: "API 位址裡不能帶帳號、密碼或空白。" };
  }
  const model = String(body?.model ?? "").trim();
  if (model && !MODEL.test(model)) return { ok: false, error: "模型名稱格式不對。" };
  const mode = body?.mode ? String(body.mode) : "default";
  if (!MODES.includes(mode)) return { ok: false, error: "權限模式不對。" };

  const taken = new Set(existingIds);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  const stem = `apikey-${slug || Date.now().toString(36)}`;
  let id = stem;
  for (let n = 2; taken.has(id); n++) id = `${stem}-${n}`;

  const profile = { id, name, icon: "icons/claude-sdk.svg", kind: "chat" };
  if (model) profile.model = model;
  profile.permissionMode = mode;
  profile.auth = baseUrl ? { apiKeyEnv: keyEnv, baseUrl } : { apiKeyEnv: keyEnv };
  profile.cli = "installed";
  return { ok: true, profile };
}

// One profile in the file's own style: { "id": "…", "auth": { "apiKeyEnv": "…" }, … } on one line.
export function profileLine(p) {
  const v = (x) => (x && typeof x === "object" ? `{ ${Object.entries(x).map(([k, y]) => `"${k}": ${v(y)}`).join(", ")} }` : JSON.stringify(x));
  return v(p);
}

// The index of the "]" that closes the "profiles" array, skipping strings.
function profilesEnd(raw) {
  const m = /"profiles"\s*:\s*\[/.exec(raw);
  if (!m) return -1;
  let depth = 0, inStr = false;
  for (let i = m.index + m[0].length - 1; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// raw profiles.json text -> the text with the profile added. Throws when the file is not what it expects.
export function appendProfileText(raw, profile) {
  const before = JSON.parse(raw);
  if (!Array.isArray(before.profiles)) throw new Error("profiles.json 裡沒有 profiles 清單");
  const end = profilesEnd(raw);
  if (end < 0) throw new Error("profiles.json 的 profiles 清單格式看不懂");
  const head = raw.slice(0, end).replace(/\s+$/, "");
  const comma = head.endsWith("[") ? "" : ",";
  const next = `${head}${comma}\n    ${profileLine(profile)}\n  ${raw.slice(end)}`;
  const after = JSON.parse(next);
  const same = JSON.stringify(after.profiles.slice(0, -1)) === JSON.stringify(before.profiles) && JSON.stringify(after.profiles.at(-1)) === JSON.stringify(profile);
  if (!same || after.profiles.length !== before.profiles.length + 1) throw new Error("寫入檢查沒過，沒有改動檔案");
  return next;
}
