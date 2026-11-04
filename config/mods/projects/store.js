// Projects and launch profiles: studio/projects.json and studio/profiles.json in
// the app home. Every view reads them itself; the sidebar watches the folder, so a
// write here (or an edit in an editor) shows everywhere.

import { readTextFile, writeTextFile, appHome, home, spaces, panes, focused, run, openOverlay, exec, shared, setShared, notify } from "herdr";

export const DIR = () => `${appHome().replace(/\\/g, "/")}/studio`;
export const PROJECTS = () => `${DIR()}/projects.json`;
export const PROFILES = () => `${DIR()}/profiles.json`;

// One strong color per hue, readable on the dark chrome.
export const COLORS = ["#5b8def", "#22a99a", "#e3814f", "#8b7cf6", "#3fae6a", "#d9649a", "#c9a227", "#6b7a90"];
export const UNGROUPED = "未分組";

const parse = (raw, empty) => {
  try { return raw ? JSON.parse(raw) : empty; } catch { return null; }
};

export async function loadProjects() {
  const data = parse(await readTextFile(PROJECTS()), { groups: [], projects: [] });
  if (!data) return { groups: [], projects: [], error: "projects.json 格式有誤" };
  return { groups: data.groups ?? [], projects: data.projects ?? [] };
}

export async function loadProfiles() {
  const raw = await readTextFile(PROFILES());
  try {
    return (raw ? JSON.parse(raw) : {}).profiles ?? [];
  } catch (e) {
    const list = [];
    list.error = String(e.message ?? e);
    return list;
  }
}

// Changes projects.json in place; `change` edits the parsed data. A write that
// raced another one is retried once against the newer file.
export async function updateProjects(change) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await readTextFile(PROJECTS());
    const data = parse(raw, { groups: [], projects: [] });
    if (!data) throw new Error("projects.json 格式有誤，請先修正");
    data.groups ??= [];
    data.projects ??= [];
    change(data);
    try {
      await writeTextFile(PROJECTS(), JSON.stringify(data, null, 2) + "\n", raw);
      return data;
    } catch (e) {
      if (attempt) throw e;
    }
  }
}

export const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
export const norm = (p) => (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
export const base = (p) => (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || p;
const inside = (p, dir) => Boolean(dir) && (p === dir || p.startsWith(dir + "/"));

// Where a space is now: its first terminal's live folder, else where it was made.
export function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// Which project each space belongs to: one named after the project, else the
// project whose folder holds where the space is (the deepest one).
export function match(projects) {
  const ps = panes();
  const bySpace = {}, byProject = {};
  for (const s of spaces()) {
    let found = s.named ? projects.find((p) => p.name === s.name) : null;
    if (!found) {
      const at = [norm(place(s, ps)), norm(s.folder)];
      let depth = -1;
      for (const p of projects) {
        const dir = norm(p.folder);
        if ((p.machine ?? null) === (s.machine ?? null) && at.some((a) => inside(a, dir)) && dir.length > depth) { found = p; depth = dir.length; }
      }
    }
    if (found) {
      bySpace[s.id] = found;
      (byProject[found.id] ??= []).push(s);
    }
  }
  return { bySpace, byProject };
}

// Whether a profile needs the env wrapper (it or the project sets variables).
const needsEnv = (profile, project) => Object.keys(profile.env ?? {}).length > 0 || Object.keys(project?.env ?? {}).length > 0;

export function argvFor(profile, project) {
  if (needsEnv(profile, project)) {
    return ["node", `${DIR()}/launch.mjs`, "--profile", profile.id, ...(project ? ["--project", project.id] : [])];
  }
  return profile.run?.length ? profile.run : undefined;
}

// A chat profile (kind "chat") opens the studio-chat mod as a tab instead of a terminal:
// the Claude Agent SDK conversation lives in studio/chat's sidecar, and `model` /
// `permissionMode` / `env` come from the profile (the sidecar reads profiles.json itself,
// so env values never pass through here). `key` names the tab so a restored one
// finds its conversation again.
function launchChat(profile, project, space) {
  if (project?.machine) {
    notify({ title: "聊天目前只支援本機的專案", body: project.name, level: "warning" });
    return;
  }
  const cwd = project?.folder || (space ? place(space, panes()) : null) || focused()?.cwd || home();
  const props = {
    key: newId(), project: project?.id ?? null, projectName: project?.name ?? base(cwd), cwd,
    profile: profile.id, profileName: profile.name, model: profile.model ?? null, permissionMode: profile.permissionMode ?? "bypassPermissions",
  };
  const tab = { name: profile.name, mod: "studio-chat", props };
  if (space) run("tab.new", { space: space.id, ...tab });
  else if (project) {
    // No open space for the project yet: space.new always makes a shell tab (nobody asked
    // for it). spaces() doesn't list the new space until the next frame, so go by "current":
    // the new space is selected, the chat tab lands after the shell, tab.prev is the shell.
    run("space.new", { name: project.name, folder: project.folder, machine: "" });
    run("tab.new", tab);
    run("tab.prev");
    run("tab.close", { confirmed: true });
  } else run("tab.new", tab);
}

// Starts a profile: in the project's open space as a new tab, else as a new space
// for the project; a worktree profile asks for the branch first.
export function launch(profile, project, space) {
  if (project) setShared("projects.last", { ...(shared("projects.last") ?? {}), [project.id]: profile.id });
  if (profile.kind === "chat") return launchChat(profile, project, space);
  const argv = argvFor(profile, project);
  const name = profile.run?.length ? profile.name : undefined;
  if (profile.worktree) {
    openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280,
      props: space ? { space: space.id, action: "new", argv, tab: name } : { folder: project?.folder, machine: project?.machine ?? null, action: "new", argv, tab: name } });
    return;
  }
  if (space) run("tab.new", { space: space.id, name, argv, folder: project?.folder || undefined });
  else if (project) run("space.new", { name: project.name, folder: project.folder, tab: name, argv, machine: project.machine ?? "" });
  else run("tab.new", { name, argv });
}

// Opens a project: its space if one is open, else a new space. A local project whose
// Claude sessions were recorded (studio-bar's studio.lastSessions) comes back with them
// resumed, one tab each; otherwise the launcher, to pick what to start.
export function open(project, space) {
  if (space) return run("space.select", { id: space.id });
  const last = project.machine ? [] : (shared("studio.lastSessions") ?? {})[norm(project.folder)] ?? [];
  const list = last.filter((x) => x?.session);
  // Nothing to resume: ask what to start instead of opening a bare shell.
  if (!list.length) return openOverlay({ mod: "projects", kind: "popup", width: 300, height: 440, props: { view: "launcher", project: project.id } });
  const resume = (x) => ["claude", "--dangerously-skip-permissions", "--resume", x.session];
  const before = new Set(spaces().map((s) => s.id));
  run("space.new", { name: project.name, folder: project.folder, machine: "", tab: list[0].name || undefined, argv: resume(list[0]) });
  const made = spaces().find((s) => !before.has(s.id));
  for (const x of list.slice(1)) run("tab.new", { ...(made ? { space: made.id } : {}), name: x.name || undefined, folder: project.folder, argv: resume(x) });
}

// A file or folder in the person's editor: VS Code when it's there, else Notepad.
// `code` is a .cmd shim on Windows, which only cmd starts.
export async function edit(path) {
  try {
    const r = await exec("cmd", ["/c", "code", path]);
    if (r.code === 0) return;
  } catch {}
  const isFile = /.[^\/.]+$/.test(path);
  if (!isFile) { notify({ title: "找不到 VS Code", body: path, level: "warning" }); return; }
  await exec("notepad", [path]).catch(() => {});
}
