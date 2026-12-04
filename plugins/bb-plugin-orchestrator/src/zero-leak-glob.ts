/**
 * Zero-Leak §18.5 glob dialect for `confidentialPaths`, shared by the
 * admission gate (`touchesConfidentialPaths`) and the Snapshot Sandbox
 * exclusions so both read one pattern the same way.
 */

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const atStart = i === 0 || glob[i - 1] === "/";
        const atEnd = i + 2 === glob.length || glob[i + 2] === "/";
        if (atStart && atEnd) {
          i += 1;
          if (glob[i + 1] === "/") {
            i += 1;
            re += "(?:.*/)?";
          } else {
            re += ".*";
          }
          continue;
        }
      }
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function normalizeGlob(pattern: string): string {
  let out = pattern.trim().replace(/^(?:\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  // `dir/**` covers the same paths as `dir` (ancestor matching below).
  while (out.endsWith("/**")) out = out.slice(0, -3).replace(/\/+$/, "");
  return out;
}

export function directMatch(relPath: string, patterns: readonly string[]): boolean {
  return patterns.some((raw) => {
    const glob = normalizeGlob(raw);
    return !!glob && globToRegExp(glob).test(relPath);
  });
}

/** `relPath` (or any of its ancestor directories) matches a pattern. A
 * directory pattern therefore covers everything below it, as in git. */
export function matchesConfidentialPath(
  relPath: string,
  patterns: readonly string[],
): boolean {
  const parts = relPath.split("/");
  for (let n = parts.length; n >= 1; n -= 1) {
    if (directMatch(parts.slice(0, n).join("/"), patterns)) return true;
  }
  return false;
}
