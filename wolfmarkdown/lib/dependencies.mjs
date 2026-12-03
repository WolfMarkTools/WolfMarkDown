import { readFile } from "node:fs/promises";
import { join } from "node:path";

async function installedCopies(canonicalDir, name) {
  const suffix = `node_modules/${name}`;
  const paths = new Set([suffix]);
  try {
    const hidden = JSON.parse(await readFile(join(canonicalDir, "node_modules", ".package-lock.json"), "utf8"));
    for (const path of Object.keys(hidden.packages ?? {})) {
      if (path.endsWith(`/${suffix}`)) paths.add(path);
    }
  } catch {
    // Without npm's hidden lockfile only the hoisted copy can be located.
  }
  return [...paths];
}

export async function inspectDependencies(canonicalDir) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(canonicalDir, "package.json"), "utf8"));
  } catch {
    return { ok: false, errors: ["package.json is missing."] };
  }

  const errors = [];
  for (const [name, expected] of Object.entries(manifest.dependencies ?? {})) {
    try {
      const installed = JSON.parse(await readFile(join(canonicalDir, "node_modules", name, "package.json"), "utf8"));
      if (installed.version !== expected) {
        errors.push(`${name} ${installed.version} does not match required ${expected}.`);
      }
    } catch {
      errors.push(`Dependency not installed: ${name}@${expected}`);
    }
  }

  // Overrides pin transitive packages that direct dependencies would otherwise
  // resolve to a different version; every installed copy must match.
  for (const [name, expected] of Object.entries(manifest.overrides ?? {})) {
    if (typeof expected !== "string") continue;
    for (const path of await installedCopies(canonicalDir, name)) {
      try {
        const installed = JSON.parse(await readFile(join(canonicalDir, ...path.split("/"), "package.json"), "utf8"));
        if (installed.version !== expected) {
          errors.push(`${name} ${installed.version} at ${path} does not match override ${expected}.`);
        }
      } catch {
        if (path === `node_modules/${name}`) errors.push(`Override not installed: ${name}@${expected}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
