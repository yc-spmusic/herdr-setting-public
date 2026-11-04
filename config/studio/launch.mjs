// Starts a profile's program for a project with their environment variables.
// The projects mod runs this only when a project or profile sets `env`; otherwise
// it runs the profile's `run` directly.
//
//   node launch.mjs --profile <id> [--project <id>]
//
// Values may reference the person's own environment, so no secret is written
// to these files: "ANTHROPIC_AUTH_TOKEN": "${env:GLM_API_KEY}".

import { readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => {
  const path = join(here, name);
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { console.error(`${name} 格式有誤：${e.message}`); process.exit(1); }
};
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

const profile = (read("profiles.json").profiles ?? []).find((p) => p.id === arg("profile"));
if (!profile) {
  console.error(`launch: no profile "${arg("profile")}" in profiles.json`);
  process.exit(2);
}
const project = (read("projects.json").projects ?? []).find((p) => p.id === arg("project"));

const missing = [];
const resolve = (value) => String(value).replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => {
  if (process.env[name] === undefined) missing.push(name);
  return process.env[name] ?? "";
});

const env = { ...process.env };
// The project's first, then the profile's: a profile (a provider) wins.
for (const [k, v] of Object.entries({ ...(project?.env ?? {}), ...(profile.env ?? {}) })) {
  if (v === null) delete env[k];
  else env[k] = resolve(v);
}
if (missing.length) console.error(`launch: not set in your environment: ${[...new Set(missing)].join(", ")}`);

const windows = process.platform === "win32";
const argv = profile.run?.length ? profile.run : windows ? ["pwsh", "-NoLogo"] : [process.env.SHELL || "sh"];
// npm installs agents as .cmd shims on Windows, which only a shell can start:
// one quoted command line (Node no longer quotes arguments given with `shell`).
const quote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const child = windows
  ? spawn(argv.map(quote).join(" "), { stdio: "inherit", env, shell: true })
  : spawn(argv[0], argv.slice(1), { stdio: "inherit", env });
child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 0));
child.on("error", (e) => {
  console.error(`launch: could not start ${argv[0]}: ${e.message}`);
  process.exit(127);
});
