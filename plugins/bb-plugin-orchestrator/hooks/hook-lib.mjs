/**
 * Shared helpers of the orchestrator git hooks (spec orchestrator §24,
 * §24.1). Installed next to the hooks into `~/.bb/git-hooks/` by both
 * install routes (`bb orchestrator hooks install` and `install.mjs`);
 * every hook imports it with a relative path, so the copy in the hooks
 * directory is the one that runs.
 *
 * - `chainTarget(name, self)` — the previous hook to call after our own
 *   checks: a migrated local `core.hooksPath` of THIS copy
 *   (`chain.json` → `localHooks`, keyed by the copy's real top-level
 *   path — `worktree` scope), the repository's migrated `local` value
 *   (`repoHooks`, keyed by the real common git dir, a relative value
 *   resolved from the current copy's top), then the repository's own `$GIT_DIR/hooks/<name>` and
 *   `<common dir>/hooks/<name>`, then the previous global
 *   `core.hooksPath`. The repository's hook keeps priority over the old
 *   global one (§24.1 п.1). A relative previous global path is resolved
 *   from the directory the hook runs in, like git itself does.
 * - `isLiveCopy()` — the service live copy (§24 п.1) is recognised by
 *   its marker `<common dir>/.bb-live-checkout`, written by
 *   `live-checkout setup` — never by a path substring, the accepted
 *   `postPublish.checkout` or a registry entry alone.
 * - `liveTokenValid(top)` — the one-shot postPublish token (§24.1 п.3):
 *   `~/.bb/plugin-live/.token` holds `{ "<real copy path>": { token,
 *   expiresAt } }`; valid when it equals `ORCH_LIVE_TOKEN`, is not
 *   expired and names exactly this copy.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const LIVE_MARKER = ".bb-live-checkout";

export function real(p) {
  if (!p) return p;
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function gitOut(args) {
  const r = spawnSync("git", args, { encoding: "utf8" });
  // PLUG-457 (§35.7): путь копии может оканчиваться пробелом, `\r` или `\n` —
  // `/repo`, `/repo ` и `/repo\r` это разные каталоги на Linux. Снимаем ровно
  // один разделитель, добавленный Git, с учётом платформы: на Windows Git
  // может печатать CRLF, на Linux — только LF. Иначе хук передаёт серверу
  // чужой путь и будит координатора другого проекта.
  const eol = process.platform === "win32" ? /\r?\n$/ : /\n$/;
  return r.status === 0 ? (r.stdout ?? "").replace(eol, "") : "";
}

/** Real paths of the current copy: top level (empty for a bare repo),
 * absolute common git dir and the per-worktree git dir. */
export function repoPaths() {
  const top = gitOut(["rev-parse", "--show-toplevel"]);
  const common = gitOut(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const gitDir = gitOut(["rev-parse", "--absolute-git-dir"]);
  return {
    top: top ? real(top) : "",
    common: common ? real(common) : "",
    gitDir: gitDir ? real(gitDir) : "",
  };
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** §24.1 п.5: исполняемый хук — обычный ФАЙЛ с битом исполнения;
 * каталоги (у них тоже есть +x) хуками не признаются, ошибки stat
 * перехватываются. */
function executable(p) {
  if (!p) return false;
  try {
    const st = statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function expandHome(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/** The previous hook for `name`, or null. `self` is this hook's file. */
export function chainTarget(hooksDir, name, self) {
  const chain = readJson(join(hooksDir, "chain.json")) ?? {};
  const { top, common, gitDir } = repoPaths();
  const candidates = [];
  const local = chain.localHooks && typeof chain.localHooks === "object" ? chain.localHooks : {};
  for (const key of [top, gitDir, common]) {
    if (key && typeof local[key] === "string") {
      // Относительное значение разрешается от корня текущей копии,
      // как его разрешал бы git (§24.1 п.5).
      const raw = expandHome(local[key]);
      const base = isAbsolute(raw) ? raw : resolve(top || process.cwd(), raw);
      candidates.push(join(base, name));
    }
  }
  // The repository's migrated `local` core.hooksPath, kept as written and
  // keyed by the common git dir: a relative value is resolved from THIS
  // copy's top level (like git), so worktrees added later keep it.
  const repo = chain.repoHooks && typeof chain.repoHooks === "object" ? chain.repoHooks : {};
  if (common && typeof repo[common] === "string" && repo[common]) {
    const raw = expandHome(repo[common]);
    const base = isAbsolute(raw) ? raw : resolve(top || gitDir || process.cwd(), raw);
    candidates.push(join(base, name));
  }
  if (process.env.GIT_DIR) {
    candidates.push(join(resolve(process.env.GIT_DIR), "hooks", name));
  }
  if (gitDir) candidates.push(join(gitDir, "hooks", name));
  if (common) candidates.push(join(common, "hooks", name));
  if (typeof chain.previousGlobalHooksPath === "string" && chain.previousGlobalHooksPath) {
    const raw = expandHome(chain.previousGlobalHooksPath);
    // git resolves a relative core.hooksPath from the directory the hook
    // runs in (the top level of a non-bare copy); cwd — запасной вариант.
    const base = isAbsolute(raw) ? raw : resolve(top || process.cwd(), raw);
    candidates.push(join(base, name));
  }
  const me = real(self);
  const myDir = real(hooksDir);
  const seen = new Set();
  for (const c of candidates) {
    if (!executable(c)) continue;
    // Циклы вызовов исключены: ни сам хук, ни файл из нашего каталога
    // (ошибки stat внутри real перехватываются).
    const rc = real(c);
    if (rc === me || dirname(rc) === myDir) continue;
    if (seen.has(rc)) continue;
    seen.add(rc);
    return c;
  }
  return null;
}

/** Run the chained hook with our argv and stdin; returns its exit code. */
export function runChain(hooksDir, name, self, input) {
  const target = chainTarget(hooksDir, name, self);
  if (!target) return 0;
  const res = spawnSync(target, process.argv.slice(2), {
    stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    input,
  });
  if (res.error) return 1;
  return res.status ?? 1;
}

/** Real paths of migrated live copies (registry written by setup). */
/** §24.1 п.5: отсутствующий/повреждённый JSON — пустой Set, пути
 * нормализуются через realpath; ошибки чтения не пробрасываются. */
export function registeredLiveCopies(hooksDir) {
  let list = null;
  try {
    list = readJson(join(hooksDir, "live-copies.json"));
  } catch {
    return new Set();
  }
  const out = new Set();
  if (Array.isArray(list)) {
    for (const p of list) {
      if (typeof p !== "string" || !p) continue;
      try {
        out.add(real(p));
      } catch {}
    }
  }
  return out;
}

/** Live ONLY by the setup marker in the copy's common git dir. The
 * registry is informational (successful migrations) and never makes a
 * marker-less copy — e.g. the owner's checkout — live (§24.1 п.1). */
export function isLiveCopy(_hooksDir, paths = repoPaths()) {
  return Boolean(paths.common && existsSync(join(paths.common, LIVE_MARKER)));
}

export function liveTokenFile() {
  return join(homedir(), ".bb", "plugin-live", ".token");
}

export function liveTokenValid(top) {
  const env = process.env.ORCH_LIVE_TOKEN;
  if (!env || !top) return false;
  const map = readJson(liveTokenFile());
  if (!map || typeof map !== "object") return false;
  const entry = map[top];
  return Boolean(
    entry &&
      typeof entry === "object" &&
      entry.token === env &&
      typeof entry.expiresAt === "number" &&
      entry.expiresAt > Date.now(),
  );
}

/** Target branches: built-in, the copy's snapshot and every project's
 * target from the accepted settings (`<hooks dir>/targets.json`). */
export function targetBranches(hooksDir, common) {
  const set = new Set(["main", "master", "dev"]);
  if (common) {
    const snap = readJson(join(common, "orchestrator-leaks.json"));
    if (snap && typeof snap.targetBranch === "string" && snap.targetBranch) {
      set.add(snap.targetBranch);
    }
  }
  const all = readJson(join(hooksDir, "targets.json"));
  if (Array.isArray(all)) {
    for (const b of all) if (typeof b === "string" && b) set.add(b);
  }
  return set;
}

/** Read-only SQLite handle (node:sqlite, then better-sqlite3), or null. */
export async function openDbReadOnly(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  const wrap = (db) => ({
    get(sql, ...args) {
      return db.prepare(sql).get(...args);
    },
    all(sql, ...args) {
      return db.prepare(sql).all(...args);
    },
    close() {
      try {
        db.close();
      } catch {}
    },
  });
  try {
    const { DatabaseSync } = await import("node:sqlite");
    return wrap(new DatabaseSync(dbPath, { readOnly: true }));
  } catch {
    try {
      const Database = (await import("better-sqlite3")).default;
      return wrap(new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 2000 }));
    } catch {
      return null;
    }
  }
}

export function pluginDbPath() {
  return (
    process.env.ORCHESTRATOR_DB_PATH ??
    join(homedir(), ".bb", "plugins", "orchestrator", "data.db")
  );
}

export function bbDbPath() {
  return process.env.ORCHESTRATOR_BB_DB_PATH ?? join(homedir(), ".bb", "bb.db");
}

/**
 * The thread's role (§24 п.2 б): `{ role, error }`. `role` is null when
 * the thread has no role; `error` is set when the database could not be
 * opened or read — the caller warns and applies rule (а) only.
 */
export async function readThreadRole(threadId) {
  const db = await openDbReadOnly(pluginDbPath());
  if (!db) return { role: null, error: "db-unavailable", db: null };
  try {
    if (db.get("SELECT 1 AS x FROM helpers WHERE thread_id = ?", threadId)) {
      return { role: "helper", error: null, db };
    }
    const row = db.get("SELECT role FROM thread_roles WHERE thread_id = ?", threadId);
    let role = row && row.role ? String(row.role) : null;
    if (!role || role === "none") {
      const del = db.get("SELECT 1 AS x FROM delegations WHERE thread_id = ? LIMIT 1", threadId);
      role = del ? "executor" : role;
    }
    return { role, error: null, db };
  } catch (e) {
    db.close();
    return { role: null, error: String(e?.message ?? e), db: null };
  }
}

/** Real path of a BB environment by id, or of a thread's environment. */
export async function envPaths(threadId, envIds) {
  const out = { byEnv: new Map(), thread: null, error: null };
  const bb = await openDbReadOnly(bbDbPath());
  if (!bb) {
    out.error = "bb-db-unavailable";
    return out;
  }
  try {
    for (const id of envIds) {
      if (!id) continue;
      const r = bb.get("SELECT path FROM environments WHERE id = ?", id);
      if (r && r.path) out.byEnv.set(id, real(String(r.path)));
    }
    if (threadId) {
      const r = bb.get(
        "SELECT e.path AS path FROM threads t JOIN environments e ON t.environment_id = e.id WHERE t.id = ?",
        threadId,
      );
      if (r && r.path) out.thread = real(String(r.path));
    }
  } catch (e) {
    out.error = String(e?.message ?? e);
  } finally {
    bb.close();
  }
  return out;
}

export function inside(p, root) {
  return Boolean(p && root && (p === root || p.startsWith(root + "/")));
}

/**
 * Check if exclusion entry covers a target root path (§24.4 п.4–5).
 * Raw entry is compared as written and after realpath (preserving trailing /).
 * Trailing / is directory prefix match; without trailing / is exact match.
 */
export function covers(entry, target) {
  if (!entry || !target) return false;
  const raw = entry.trim();
  if (!raw || raw.startsWith("#")) return false;
  const variants = [raw];
  const hasSlash = raw.endsWith("/");
  const toResolve = hasSlash ? raw.slice(0, -1) : raw;
  try {
    const resolved = realpathSync(toResolve);
    const norm = hasSlash ? (resolved.endsWith("/") ? resolved : resolved + "/") : resolved;
    if (norm !== raw) variants.push(norm);
  } catch {}
  for (const v of variants) {
    if (v.endsWith("/")) {
      if (target.startsWith(v) || (v.length > 1 && target === v.slice(0, -1))) return true;
    } else {
      if (target === v) return true;
    }
  }
  return false;
}

/**
 * Managed repository check (§24.4 п.2).
 * Returns { managed: boolean, registryMissing: boolean }.
 * Managed if any of:
 * 1) real path of commonDir is in `projects.json` in hooksDir;
 * 2) orchestrator-leaks.json snapshot in commonDir without "excluded": true;
 * 3) .bb-live-checkout marker in commonDir (isLiveCopy).
 * registryMissing is true only if projects.json does not exist or is unreadable.
 */
export function isManaged(hooksDir, commonDir) {
  let registryMissing = false;
  let projectsList = null;
  const projFile = join(hooksDir, "projects.json");
  if (!existsSync(projFile)) {
    registryMissing = true;
  } else {
    try {
      const parsed = JSON.parse(readFileSync(projFile, "utf8"));
      if (Array.isArray(parsed)) {
        projectsList = parsed;
      } else {
        registryMissing = true;
      }
    } catch {
      registryMissing = true;
    }
  }

  let managed = false;
  if (commonDir) {
    const realCommon = real(commonDir);
    if (projectsList && projectsList.some((p) => real(p) === realCommon)) {
      managed = true;
    }
    if (!managed) {
      const snap = readJson(join(commonDir, "orchestrator-leaks.json"));
      if (snap && typeof snap === "object" && snap.excluded !== true) {
        managed = true;
      }
    }
    if (!managed && existsSync(join(commonDir, LIVE_MARKER))) {
      managed = true;
    }
  }

  return { managed, registryMissing };
}

/**
 * Exclusions check for git hooks (§24.4 п.3–4).
 * Returns boolean.
 * Roots compared:
 * - for managed repository: ONLY dirname(commonDir) (main copy root);
 * - for unmanaged: top and dirname(commonDir).
 * Entries from exclusions: matched as written AND after realpath (preserving trailing /).
 */
export function isExcluded(hooksDir, top, commonDir) {
  if (commonDir) {
    const snap = readJson(join(commonDir, "orchestrator-leaks.json"));
    if (snap && typeof snap === "object" && snap.excluded === true) return true;
  }
  const releaseExcluded = readJson(join(hooksDir, "excluded-projects.json"));
  if (Array.isArray(releaseExcluded)) {
    const candidates = new Set();
    if (top) candidates.add(real(top));
    if (commonDir) {
      candidates.add(real(commonDir));
      candidates.add(real(dirname(commonDir)));
    }
    for (const entry of releaseExcluded) {
      if (typeof entry === "string" && entry && candidates.has(real(entry))) {
        return true;
      }
    }
  }
  const { managed } = isManaged(hooksDir, commonDir);
  const roots = [];
  if (managed) {
    if (commonDir) roots.push(dirname(commonDir));
  } else {
    if (top) roots.push(top);
    if (commonDir) roots.push(dirname(commonDir));
  }
  if (roots.length === 0) return false;

  const exclusionsFile = join(hooksDir, "exclusions");
  let content;
  try {
    content = readFileSync(exclusionsFile, "utf8");
  } catch {
    return false;
  }

  for (const line of content.split("\n")) {
    const raw = line.trim();
    if (!raw || raw.startsWith("#")) continue;
    if (roots.some((r) => covers(raw, r))) return true;
  }
  return false;
}
