#!/usr/bin/env node
/**
 * Compare sidebar SDK symbols exposed to BB's builtin `thread-list` bundle
 * against `AUDITED_SIDEBAR_SDK_EXPORTS` in `../lib/host-compat.ts`.
 *
 * Exit codes:
 *   0 — every matching symbol in the SDK destructuring object is audited
 *   1 — one or more unaudited sidebar SDK symbols were found
 *   2 — bundle file not found, SDK object not recognized, or 0 symbols matched
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SIDEBAR_SDK_EXPORT_PATTERN,
  findUnauditedSidebarExports,
} from "../lib/host-compat.ts";

const BUILTIN_REL_PATH = path.join(
  "node_modules",
  "bb-app",
  "server",
  "dist",
  "builtin-plugins",
  "thread-list",
  "dist",
  "app.js",
);

function compareVersions(a, b) {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

function resolveBundlePath() {
  const override = process.env.BB_BUILTIN_THREAD_LIST_APP_JS;
  if (override !== undefined && override.trim() !== "") {
    if (!fs.existsSync(override)) {
      throw new Error(
        `BB_BUILTIN_THREAD_LIST_APP_JS does not exist: ${override}`,
      );
    }
    return override;
  }

  const home = process.env.HOME || os.homedir();
  const versionsDir = path.join(home, ".bb", "app-versions");
  if (!fs.existsSync(versionsDir)) {
    throw new Error(`BB app-versions directory not found: ${versionsDir}`);
  }

  const candidates = fs
    .readdirSync(versionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      version: entry.name,
      filePath: path.join(versionsDir, entry.name, BUILTIN_REL_PATH),
    }))
    .filter((candidate) => fs.existsSync(candidate.filePath))
    .sort((a, b) => compareVersions(a.version, b.version));

  if (candidates.length === 0) {
    throw new Error(
      `No builtin thread-list bundle found under ${versionsDir}`,
    );
  }

  return candidates[candidates.length - 1].filePath;
}

/**
 * Find the `{ ... }` object/destructuring block that has `definePluginApp` as
 * a top-level property key, and return its top-level key names.
 */
function extractSdkObjectKeys(source) {
  const token = "definePluginApp";
  let searchFrom = 0;

  while (searchFrom < source.length) {
    const pos = source.indexOf(token, searchFrom);
    if (pos === -1) return null;
    searchFrom = pos + token.length;

    const before = pos > 0 ? source[pos - 1] : "";
    const after = pos + token.length < source.length ? source[pos + token.length] : "";
    if (/[A-Za-z0-9_$]/.test(before) || /[A-Za-z0-9_$]/.test(after)) {
      continue;
    }

    // Walk backward to the enclosing `{` at brace depth 0.
    let openIdx = -1;
    let depth = 0;
    for (let i = pos - 1; i >= 0; i--) {
      const ch = source[i];
      if (ch === "}") {
        depth++;
      } else if (ch === "{") {
        if (depth === 0) {
          openIdx = i;
          break;
        }
        depth--;
      }
    }
    if (openIdx === -1) continue;

    // Walk forward from openIdx to the matching `}`.
    let closeIdx = -1;
    depth = 0;
    let quote = null;
    let escaped = false;
    for (let i = openIdx; i < source.length; i++) {
      const ch = source[i];
      if (quote !== null) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx === -1 || closeIdx < pos) continue;

    const keys = parseTopLevelObjectKeys(source.slice(openIdx + 1, closeIdx));
    if (keys.includes(token)) {
      return keys;
    }
  }

  return null;
}

function parseTopLevelObjectKeys(body) {
  const keys = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let escaped = false;
  let start = 0;

  const pushEntry = (raw) => {
    const entry = raw.trim();
    if (!entry) return;
    const match =
      entry.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::|=|$)/) ??
      entry.match(/^["']([A-Za-z_$][A-Za-z0-9_$]*)["']\s*:/);
    if (match) {
      keys.push(match[1]);
    }
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth--;
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth--;
    else if (ch === "," && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      pushEntry(body.slice(start, i));
      start = i + 1;
    }
  }
  pushEntry(body.slice(start));
  return keys;
}

function main() {
  let bundlePath;
  try {
    bundlePath = resolveBundlePath();
  } catch (error) {
    console.error(
      `check-upstream-thread-list: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }

  let source;
  try {
    source = fs.readFileSync(bundlePath, "utf8");
  } catch (error) {
    console.error(
      `check-upstream-thread-list: failed to read ${bundlePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }

  const keys = extractSdkObjectKeys(source);
  if (keys === null) {
    console.error(
      `check-upstream-thread-list: could not locate SDK object containing definePluginApp in ${bundlePath}`,
    );
    process.exit(2);
  }

  const matched = keys.filter((key) => SIDEBAR_SDK_EXPORT_PATTERN.test(key));
  if (matched.length === 0) {
    console.error(
      `check-upstream-thread-list: no sidebar SDK exports matched pattern in ${bundlePath}`,
    );
    process.exit(2);
  }

  const unaudited = findUnauditedSidebarExports(keys);
  if (unaudited.length > 0) {
    console.error(
      `check-upstream-thread-list: unaudited sidebar SDK exports in ${bundlePath}:`,
    );
    for (const name of unaudited) {
      console.error(`  - ${name}`);
    }
    process.exit(1);
  }

  console.log(
    `check-upstream-thread-list: OK (${bundlePath}, ${matched.length} sidebar exports audited)`,
  );
  process.exit(0);
}

main();
