// Post-build step: `bb plugin build` (esbuild) writes resolved absolute paths
// (including namespaced `bb-zod-locale-stub:<abs>`) and `../../..` climbs out
// of the plugin tree into sourcemap `sources`, leaking machine/worktree paths
// into the tracked dist artifact. Rewrite every source to a path relative to
// `dist` inside the plugin directory (preserving `../server.ts`, `../src/*`,
// and `../node_modules/<pkg>/*`).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const pluginRoot = path.resolve(distDir, "..");
const ABS_RE = /^(?:[A-Za-z]:[\\/]|\/)/;

export function normalizeSourcePath(src, distDir, pluginRoot) {
  // esbuild plugin namespaces render as `ns:path` (e.g. bb-zod-locale-stub:…)
  const sep = src.indexOf(":");
  const ns = sep > 0 && !ABS_RE.test(src) ? src.slice(0, sep + 1) : "";
  const rest = src.slice(ns.length);

  const resolved = path.isAbsolute(rest)
    ? path.normalize(rest)
    : path.resolve(distDir, rest);

  let normalized;
  if (resolved === pluginRoot || resolved.startsWith(pluginRoot + path.sep)) {
    normalized = resolved;
  } else {
    // Relative sources that climb out of the plugin directory either come from
    // `bb plugin build` staging (e.g. `../../src/review.ts`) or from symlinked
    // node_modules pointing into the building machine's checkout. Normalize
    // them into the plugin's own tree.
    const nmSplit = resolved.split(`${path.sep}node_modules${path.sep}`);
    if (nmSplit.length > 1) {
      normalized = path.join(pluginRoot, "node_modules", nmSplit[nmSplit.length - 1]);
    } else {
      const stripped = !path.isAbsolute(rest)
        ? rest.replace(/^(?:\.\.[\\/])+/, "")
        : "";
      const candidate = stripped ? path.resolve(pluginRoot, stripped) : "";
      if (
        candidate &&
        (candidate === pluginRoot || candidate.startsWith(pluginRoot + path.sep)) &&
        existsSync(candidate)
      ) {
        normalized = candidate;
      } else {
        normalized = path.join(pluginRoot, path.basename(resolved));
      }
    }
  }

  return ns + path.relative(distDir, normalized).split(path.sep).join("/");
}

export function normalizeSourcemapFile(file, distDir, pluginRoot) {
  const map = JSON.parse(readFileSync(file, "utf8"));
  let changed = false;
  if (Array.isArray(map.sources)) {
    const newSources = map.sources.map((src) => {
      const next = normalizeSourcePath(src, distDir, pluginRoot);
      if (next !== src) changed = true;
      return next;
    });
    if (changed) {
      map.sources = newSources;
      writeFileSync(file, JSON.stringify(map));
    }
  }
  return changed;
}

export function normalizeAllSourcemaps(distDir, pluginRoot) {
  let fixed = 0;
  for (const name of readdirSync(distDir)) {
    if (!name.endsWith(".js.map")) continue;
    const file = path.join(distDir, name);
    if (normalizeSourcemapFile(file, distDir, pluginRoot)) {
      fixed += 1;
    }
  }
  return fixed;
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const fixed = normalizeAllSourcemaps(distDir, pluginRoot);
  console.log(`normalize-sourcemaps: rewrote ${fixed} map(s)`);
}
