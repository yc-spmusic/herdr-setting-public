// Talking to the chat sidecar (studio/chat/server.mjs): finding it, starting it when
// it is not running, and a small JSON client. The sidecar is one long-running Node
// process shared by every chat tab; it is started through herdr-core without the
// herdr.space / herdr.tab labels, so it never shows up as a tab.

import { readTextFile, appHome, hc } from "herdr";

export const DIR = () => `${appHome().replace(/\\/g, "/")}/studio/chat`;
const PREFERRED_PORT = 47831;

export async function api(port, method, path, body) {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(data?.error ?? `HTTP ${r.status}`), { status: r.status });
  return data;
}

async function health(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    if (!r.ok) return null;
    const j = await r.json();
    return j?.app === "studio-chat" ? j : null;
  } catch { return null; }
}

// The port of a running sidecar, or 0.
export async function findSidecar() {
  let port = 0;
  try { port = Number((await readTextFile(`${DIR()}/port`))?.trim()) || 0; } catch {}
  if (port && (await health(port))) return port;
  if (await health(PREFERRED_PORT)) return PREFERRED_PORT;
  return 0;
}

// Idempotent: a running sidecar is reused, and a second start exits at once
// (the server checks for a live one before it listens).
export async function ensureSidecar(cx) {
  let port = await findSidecar();
  if (port) return port;
  const r = await hc(["run", "--bg", "--no-parent", "--no-notify", "--rm", "--label", "studio.chat=1", "--cwd", DIR(), "--json", "--", "node", "server.mjs"]);
  if (r.code !== 0) throw new Error(`無法啟動聊天服務：${(r.stderr || r.stdout || "").trim().split("\n")[0]}`);
  for (let i = 0; i < 48; i++) {
    await cx.sleep(250);
    port = await findSidecar();
    if (port) return port;
  }
  throw new Error("聊天服務沒有回應（node server.mjs）。請確認 Node 已安裝，並檢查 studio/chat 資料夾。");
}
