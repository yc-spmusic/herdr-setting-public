// API-key chat profiles: the strip a tab shows (where its key comes from, which endpoint, that it is billed) and the
// form that makes such a profile. A profile stores only the NAME of an environment variable and an optional base URL;
// the key's value is never typed, shown or kept here (the person sets it with setx).
//
// The form is one column of equal boxes (label on the left, a bordered box on the right): inputs and dropdowns look
// alike. Real mode (a tab opened with props.form = "apikey") posts to the sidecar, which writes profiles.json;
// mock mode (props.mock, show "apikey-form") writes nothing.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { MODES, modeColor, icon, alpha, lines } from "./ui.js";
import { MOCK_API_MODELS } from "./mock.js";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The two login tokens an API-key profile deletes from the environment: not usable as the key's name.
const RESERVED = new Set(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);

// Measurements the dropdown overlays are placed by (the rows are fixed height, so their tops are known).
const ROW = 26, GAP = 6, NOTE = 16, LABEL = 92, HEAD = 34, PAD_TOP = 8, MAX_W = 520, RADIUS = 4;

export const hostOf = (url) => {
  const raw = String(url ?? "").trim();
  if (!raw) return "api.anthropic.com";
  try { return new URL(raw).host || null; } catch { return null; }
};

const urlOk = (url) => {
  const raw = String(url ?? "").trim();
  return !raw || (/^https?:\/\/[^\s/@]+/i.test(raw) && !/\s/.test(raw));
};

// The strip under the header of an API-key tab. auth: { keyEnv, host, custom, keySet }.
// Same boxes as the form: small radius, tight height.
export function authBar(auth, t, narrow) {
  const bad = !auth.keySet;
  const tone = bad ? t.ansi1 : t.accent;
  const box = (id) => h_flex().id(id).h(20).px(6).gap(5).flex_none().items_center().rounded(4).border_1().text_size(11);
  return h_flex().id("auth-bar").w_full().h(28).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border).text_size(11)
    .bg(bad ? alpha(t.ansi1, 0.07) : t.background)
    .child(box("key-chip").border_color(alpha(tone, bad ? 0.6 : 0.45)).bg(alpha(tone, 0.1))
      .tooltip(bad ? `環境變數 ${auth.keyEnv} 沒有設定：不啟動，也不會退回訂閱登入` : `API key 來自環境變數 ${auth.keyEnv}（只存名稱）`)
      .child(icon("key", 11, tone))
      .child(div().text_color(bad ? t.ansi1 : t.foreground).font_medium().child(narrow ? auth.keyEnv : `API key · ${auth.keyEnv}`))
      .when(bad, (el) => el.child(div().text_color(t.ansi1).child("未設定"))))
    .child(box("auth-host").min_w(0).border_color(t.input).bg(t.surface).text_color(auth.custom ? t.foreground : t.dim)
      .tooltip(auth.custom ? "自訂 API 位址（ANTHROPIC_BASE_URL）" : "官方位址").child(div().truncate().child(auth.host)))
    .child(div().flex_1())
    .child(box("api-bill").border_color(t.input).bg(t.surface).text_color(t.muted).tooltip("這個分頁的用量按 API 計費，不算訂閱額度").child("API 計費"));
}

export class ApiKeyForm {
  // init: { name, keyEnv, baseUrl, model, mode, open, json, done }; names: [{ name, set }]; cli: { kind, version, bundled, path } | null
  constructor(init, names, cli, { mock = false } = {}) {
    this.names = names;
    this.cli = cli;
    this.mock = mock;
    this.name = InputState.new({ placeholder: "例如：Claude API（工作用）", value: init.name ?? "" });
    this.env = InputState.new({ placeholder: "例如 ANTHROPIC_API_KEY_WORK", value: init.keyEnv ?? "" });
    this.url = InputState.new({ placeholder: "選填 · 留空＝官方", value: init.baseUrl ?? "" });
    this.model = init.model ?? "";
    this.mode = init.mode ?? "default";
    this.open = init.open ?? null; // "env" | "model" | "mode": the dropdown that is open
    this.json = Boolean(init.json); // the JSON preview
    this.msg = init.done ? { ok: true, text: "（展示）不會真的寫入，只是看外觀" } : null; // { ok, text } beside the buttons
    this.busy = false;
    this.focus = null;
    for (const [k, s] of [["name", this.name], ["env", this.env], ["url", this.url]]) {
      s.on("focus", (_e, cx) => { this.focus = k; this.open = null; cx.notify(); });
      s.on("blur", (_e, cx) => { if (this.focus === k) { this.focus = null; cx.notify(); } });
      s.on("change", (_e, cx) => { this.msg = null; cx.notify(); });
    }
  }

  setNames(names, cli) {
    this.names = names ?? [];
    if (cli !== undefined) this.cli = cli;
  }

  envName() { return this.env.value().trim(); }

  // Where the name stands: "empty" | "invalid" | "reserved" | "set" | "unset"
  envState() {
    const n = this.envName();
    if (!n) return "empty";
    if (!NAME.test(n)) return "invalid";
    if (RESERVED.has(n.toUpperCase())) return "reserved";
    return this.names.find((x) => x.name.toUpperCase() === n.toUpperCase())?.set ? "set" : "unset";
  }

  valid() {
    const s = this.envState();
    return this.name.value().trim().length > 0 && (s === "set" || s === "unset") && urlOk(this.url.value());
  }

  // What the form would send / write: names only.
  values() {
    return { name: this.name.value().trim(), keyEnv: this.envName(), baseUrl: this.url.value().trim(), model: this.model, mode: this.mode };
  }

  preview() {
    const v = this.values();
    const out = ["{"];
    out.push(`  "name": "${v.name || "（還沒取名）"}",`);
    out.push(`  "kind": "chat",`);
    if (v.model) out.push(`  "model": "${v.model}",`);
    out.push(`  "permissionMode": "${v.mode}",`);
    out.push(`  "auth": { "apiKeyEnv": "${v.keyEnv || "（還沒選）"}"${v.baseUrl ? `, "baseUrl": "${v.baseUrl}"` : ""} },`);
    out.push(`  "cli": "installed"`);
    out.push("}");
    return out.join("\n");
  }

  // props: { width, mono, onCancel(cx), onCreate(cx) }
  view(t, { width, mono, onCancel, onCreate }) {
    const st = this.envState();
    const ok = this.valid() && !this.busy;
    const modelRow = MOCK_API_MODELS.find((m) => m.id === this.model) ?? MOCK_API_MODELS[0];
    const modeRow = MODES.find((m) => m.id === this.mode) ?? MODES[0];
    const pad = width < 560 ? 10 : 16;
    const bodyW = Math.min(MAX_W, Math.max(260, width - 2 * pad));
    const left0 = Math.max(0, (width - bodyW) / 2);

    // One kind of box for everything: a plain rectangle, same height, same border, small radius.
    const box = (focused, bad) => h_flex().h(ROW).px(8).gap(6).items_center().rounded(RADIUS).bg(t.surface).border_1()
      .border_color(bad ? alpha(t.ansi1, 0.7) : focused ? alpha(t.accent, 0.8) : t.input);
    const field = (state, key, bad) => box(this.focus === key, bad).flex_1().min_w(0)
      .child(Input.new(state).w_full().text_size(12).text_color(t.foreground));
    const label = (text) => div().w(LABEL).flex_none().text_size(12).text_color(t.muted).child(text);
    const row = (text, ...kids) => h_flex().w_full().h(ROW).flex_none().gap(6).items_center().child(label(text)).children(kids);
    const caret = (on) => icon("chevron-down", 11, on ? t.foreground : t.dim);
    const dot = (tone, solid) => (solid ? div().size(7).flex_none().rounded(4).bg(tone) : div().size(7).flex_none().rounded(4).border_1().border_color(tone));
    const select = (id, key, textNode) => box(false, false).id(id).flex_1().min_w(0).cursor_pointer()
      .when(this.open === key, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.open = this.open === key ? null : key; cx.notify(); })
      .child(textNode).child(caret(this.open === key));

    const envTone = st === "set" ? t.done : st === "unset" ? t.blocked : st === "empty" ? t.dim : t.ansi1;
    const envBox = box(this.focus === "env", st === "invalid" || st === "reserved").flex_1().min_w(0)
      .child(div().flex_1().min_w(0).child(Input.new(this.env).w_full().text_size(12).text_color(t.foreground)))
      .child(div().tooltip(st === "set" ? "這台已設定" : st === "unset" ? "這台還沒設定" : "").child(dot(envTone, st === "set")))
      .child(div().id("akf-env-caret").size(18).flex().flex_none().items_center().justify_center().rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
        .tooltip("從這台的環境變數挑一個").on_click((_e, cx) => { this.open = this.open === "env" ? null : "env"; cx.notify(); }).child(caret(this.open === "env")));
    // One dim line under the key row; it turns amber or red when the name needs attention.
    const note = st === "invalid" ? { tone: t.ansi1, text: "名稱只能用英文字母、數字和底線，不能以數字開頭" }
      : st === "reserved" ? { tone: t.ansi1, text: `${this.envName()} 是登入用的 token，會被清掉，請換一個` }
      : st === "unset" ? { tone: t.blocked, text: `這台還沒設定 ${this.envName()} · 用 setx 設好就能用，不必重啟` }
      : { tone: t.dim, text: "值請自己用 setx 設定，這裡只存名稱" };
    const keyBlock = v_flex().w_full().flex_none().gap(2)
      .child(row("金鑰環境變數", envBox))
      .child(h_flex().w_full().h(NOTE).items_center().pl(LABEL + GAP).text_size(11).text_color(note.tone).child(div().truncate().child(note.text)));

    const body = v_flex().w_full().max_w(MAX_W).gap(GAP)
      .child(row("名稱", field(this.name, "name", false)))
      .child(keyBlock)
      .child(row("API 位址", field(this.url, "url", !urlOk(this.url.value()))))
      .child(row("模型", select("akf-model", "model", h_flex().flex_1().min_w(0).gap(6).items_center().text_size(12)
        .child(div().text_color(t.foreground).child(modelRow.label))
        .child(div().truncate().text_size(11).text_color(t.dim).font_family(mono).child(modelRow.sub)))))
      .child(row("權限", select("akf-mode", "mode", h_flex().flex_1().min_w(0).gap(6).items_center().text_size(12)
        .child(div().text_color(modeColor(t, modeRow.id)).child(modeRow.label))
        .child(div().truncate().text_size(11).text_color(t.dim).child(modeRow.tip)))))
      // The JSON preview folds away behind a small toggle.
      .child(h_flex().id("akf-json").h(20).flex_none().pl(LABEL + GAP).gap(4).items_center().cursor_pointer().text_size(11).text_color(t.dim)
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { this.json = !this.json; cx.notify(); })
        .child(icon(this.json ? "chevron-down" : "chevron-right", 10, t.dim)).child("預覽 JSON"))
      .when(this.json, (el) => el.child(v_flex().w_full().pl(LABEL + GAP)
        .child(v_flex().w_full().px(8).py(6).rounded(RADIUS).bg(t.background).border_1().border_color(t.border).child(lines(this.preview(), t.muted, mono, 11, 12)))))
      .child(h_flex().w_full().h(ROW).flex_none().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(this.msg ? (this.msg.ok ? t.done : t.ansi1) : t.dim)
          .tooltip(this.msg?.text ?? "").child(this.msg ? this.msg.text : this.cli
            ? `已安裝的 claude ${this.cli.version ?? "?"}${this.cli.version && this.cli.bundled && this.cli.version !== this.cli.bundled ? `（SDK 內建 ${this.cli.bundled}，版本不同）` : ""} · 用量按 API 計費`
            : "用量按 API 計費"))
        .child(h_flex().id("akf-cancel").h(ROW).px(10).items_center().rounded(RADIUS).cursor_pointer().text_size(12).border_1().border_color(t.input).bg(t.surface).text_color(t.foreground)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => onCancel(cx)).child(this.mock ? "取消" : "關閉"))
        .child(h_flex().id("akf-create").h(ROW).px(10).items_center().rounded(RADIUS).text_size(12).font_medium().border_1()
          .border_color(ok ? t.accent : t.input).bg(t.surface).text_color(ok ? t.accent : t.dim)
          .when(ok, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onCreate(cx)))
          .child(this.busy ? "建立中…" : "建立")));

    // The open dropdown: one more box under its row, same look, drawn over the rest.
    const rowTop = { env: ROW + GAP, model: ROW + GAP + (ROW + 2 + NOTE) + GAP + (ROW + GAP), mode: ROW + GAP + (ROW + 2 + NOTE) + GAP + 2 * (ROW + GAP) };
    const items = this.open === "env" ? this.names.map((n) => ({
      id: `akf-name-${n.name}`, on: n.name === this.envName(), pick: (cx) => { this.env.set_value(n.name); this.open = null; cx.notify(); },
      left: dot(n.set ? t.done : t.dim, n.set), main: n.name, mono: true, right: n.set ? "已設定" : "未設定", rightTone: n.set ? t.done : t.dim,
    })) : this.open === "model" ? MOCK_API_MODELS.map((m) => ({
      id: `akf-m-${m.id || "default"}`, on: m.id === this.model, pick: (cx) => { this.model = m.id; this.open = null; cx.notify(); }, main: m.label, right: m.sub, rightMono: true,
    })) : this.open === "mode" ? MODES.map((m) => ({
      id: `akf-p-${m.id}`, on: m.id === this.mode, pick: (cx) => { this.mode = m.id; this.open = null; cx.notify(); }, main: m.label, mainTone: modeColor(t, m.id), right: m.tip,
    })) : [];
    const menu = this.open && (items.length > 0 || this.open === "env")
      ? v_flex().id("akf-menu").absolute().top(HEAD + PAD_TOP + rowTop[this.open] + ROW + 2).left(left0 + LABEL + GAP).w(bodyW - LABEL - GAP).max_h(176).overflow_y_scrollbar()
        .p(3).gap(1).rounded(RADIUS).bg(t.popover).border_1().border_color(t.input).shadow_md()
        .children(items.map((it) => h_flex().id(it.id).h(24).px(6).gap(7).items_center().rounded(4).cursor_pointer().text_size(12)
          .when(it.on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => it.pick(cx))
          .when(Boolean(it.left), (el) => el.child(it.left))
          .child(div().flex_none().text_color(it.mainTone ?? t.foreground).when(Boolean(it.mono), (e2) => e2.font_family(mono)).child(it.main))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(it.rightTone ?? t.dim).when(Boolean(it.rightMono), (e2) => e2.font_family(mono)).child(it.right ?? ""))))
        .when(this.open === "env" && this.names.length === 0, (el) => el.child(div().h(24).px(6).flex().items_center().text_size(11).text_color(t.dim).child("這台沒有看到像金鑰的變數名稱，可以直接輸入")))
        .when(this.open === "env" && this.names.length > 0, (el) => el.child(div().px(6).pt(2).pb(1).text_size(10.5).text_color(t.dim).child("只列名稱（_KEY、API_KEY、TOKEN 結尾），看不到值；也可以直接輸入")))
      : null;

    return v_flex().id("akf").size_full().relative()
      .child(h_flex().w_full().h(HEAD).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(icon("key", 14, t.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child("新增 API key Agent"))
        .child(div().text_size(11).text_color(t.dim).child("按 API 計費 · 透過已安裝的 claude")))
      .child(v_flex().id("akf-scroll").flex_1().min_h(0).overflow_y_scrollbar().items_center().px(pad).pt(PAD_TOP).pb(10).child(body))
      .when(Boolean(this.open), (el) => el.child(div().id("akf-backdrop").absolute().inset_0().on_click((_e, cx) => { this.open = null; cx.notify(); })))
      .when(Boolean(menu), (el) => el.child(menu));
  }
}
