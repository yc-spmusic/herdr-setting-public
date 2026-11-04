// The environment a chat session runs with: the same rule as studio/launch.mjs
// (project env first, then the profile's; "${env:NAME}" is read from the real
// environment of this process; null deletes). Only names travel through files and
// HTTP, never values.

const REF = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function buildEnv(base, project, profile) {
  const missing = [];
  const env = { ...base };
  const layers = { ...(project?.env ?? {}), ...(profile?.env ?? {}) };
  for (const [key, value] of Object.entries(layers)) {
    if (value === null) delete env[key];
    else env[key] = String(value).replace(REF, (_m, name) => {
      if (base[name] === undefined) missing.push(name);
      return base[name] ?? "";
    });
  }
  return { env, missing: [...new Set(missing)] };
}
