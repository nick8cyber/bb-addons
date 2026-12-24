/**
 * custom-roles §12.4 (PLUG-540): the full `bb orchestrator role` CLI.
 * Parsing and filesystem work live here so `server.ts` only delegates the
 * command; every filesystem operation is asynchronous.
 */
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { OrchestratorError } from "./errors.js";
import type { T } from "./i18n/index.js";
import { T_RU } from "./i18n/index.js";
import type { Policy } from "./policy.js";
import {
  isRolePackArchetype,
  isRolePackToken,
  parseJsonStringArray,
  renderRolePackManifest,
  RESERVED_ROLE_IDS,
  resolveRolePack,
  ROLE_PACK_GIT_MATRIX,
  ROLE_PACK_ID_RE,
  ROLE_PRESETS_DIR,
  roleDocResult,
  rolePackIdFromToken,
  validateRolePackDir,
  installRolePackRevision,
  deactivateRolePack,
  type RolePackArchetype,
} from "./role-packs.js";
import { coordinatorAllowed } from "./agent-config.js";
import { isRoleId, isWindowRoleId } from "./roles.js";
import type { DelegationStore, RolePackRevisionRow, RolePackRow } from "./store.js";

export interface RoleCliContext {
  cwd?: string | undefined;
  threadId?: string | undefined;
  json?: boolean | undefined;
}

export interface RoleCliResult {
  data?: unknown;
  text?: string;
}

export interface RoleCliDeps {
  store: DelegationStore;
  t?: T;
  /** Bit-for-bit Wave-1 `role set … none` implementation. */
  runRoleSet(input: { threadId: string; role: string; actor?: string }): Promise<{
    threadId: string;
    role: string;
    previous: string | null;
  }>;
  /** Thread DTO read used by owner role assignment and remove liveness. */
  getThread?(threadId: string): Promise<{
    projectId?: string | null;
    parentThreadId?: string | null;
    archivedAt?: number | null;
    deletedAt?: number | null;
  } | null | undefined>;
  updatePluginMetadata?(input: {
    threadId: string;
    set?: Record<string, unknown>;
    remove?: string[];
  }): Promise<unknown>;
  /** §43.5 п.1 (PLUG-553): unified role-write tail for the owner CLI branch. */
  afterRoleWrite?(input: {
    threadId: string;
    previous: string | null;
    role: string;
    actor: "ui" | "cli" | "failover";
  }): void;
  /** Effective global policy, for `remove` reference protection. */
  loadPolicy?(): Policy | null;
  /** Per-project effective policies, for `remove` reference protection. */
  policyForProject?(projectId: string): Policy | null;
  knownProjectIds?(): string[];
  defaultRoles?(): { global?: string | null; projects?: Record<string, string | null | undefined> };
  envThreadId?: string | undefined;
  presetDir?: string;
  log?: { warn?: (message: string) => void };
}

const invalid = (message: string, hint?: string): never => {
  throw new OrchestratorError("invalid-arguments", message, hint);
};

const ownerOnly = (): never => {
  throw new OrchestratorError(
    "permission-denied",
    "owner-only: this role-pack mutation is available only to the bb owner",
    "run the command outside an agent thread",
  );
};

const BOOLEAN_FLAGS = new Set(["--global", "--all", "--force", "--install", "--json"]);

function parseArgs(args: readonly string[]): {
  positional: string[];
  flag(name: string): string | undefined;
  has(name: string): boolean;
} {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const present = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    present.add(a);
    const next = args[i + 1];
    if (!BOOLEAN_FLAGS.has(a) && next !== undefined && !next.startsWith("--")) {
      values.set(a, next);
      i++;
    }
  }
  return {
    positional,
    flag: (name) => values.get(name),
    has: (name) => present.has(name),
  };
}

function resolveCliPath(path: string, ctx: RoleCliContext): string {
  if (isAbsolute(path)) return path;
  if (!ctx.cwd) {
    invalid(`relative path "${path}" requires a CLI working directory`);
  }
  return resolve(ctx.cwd!, path);
}

function scopeOf(parsed: ReturnType<typeof parseArgs>): string {
  const globalFlag = parsed.has("--global");
  const project = parsed.flag("--project");
  if (globalFlag && project !== undefined) {
    invalid("--global and --project are mutually exclusive");
  }
  return project ?? "*";
}

function revisionOut(rev: RolePackRevisionRow, row: RolePackRow) {
  return {
    scope: row.scope,
    packId: row.pack_id,
    revId: rev.id,
    active: row.active === 1,
    sourceKind: row.source_kind,
    name: rev.name,
    description: rev.description,
    extends: rev.extends,
    defaultLevel: rev.default_level,
    git: rev.git_mode,
    allowedPaths: parseJsonStringArray(rev.allowed_paths_json),
    tools: parseJsonStringArray(rev.tools_json),
    docPaths: parseJsonStringArray(rev.doc_paths_json),
    contentSha256: rev.content_sha256,
    body: rev.body_markdown,
  };
}

function rowAndRevision(store: DelegationStore, row: RolePackRow): {
  row: RolePackRow;
  rev: RolePackRevisionRow;
} {
  const rev = store.rolePackRevision(row.active_rev);
  if (!rev) {
    throw new OrchestratorError(
      "role-pack-not-found",
      `role pack ${row.pack_id} has no readable revision ${row.active_rev}`,
    );
  }
  return { row, rev };
}

function selectPackRow(
  store: DelegationStore,
  packId: string,
  projectId: string | null,
): RolePackRow | undefined {
  const active = resolveRolePack(store, packId, projectId);
  if (active) {
    const row = store.rolePackRow(active.scope, packId);
    if (row) return row;
  }
  if (projectId) {
    const projectRow = store.rolePackRow(projectId, packId);
    if (projectRow) return projectRow;
  }
  return store.rolePackRow("*", packId);
}

function skeletonRoleMd(id: string, archetype: RolePackArchetype, t: T): string {
  const git = ROLE_PACK_GIT_MATRIX[archetype][0];
  const description = t("rp.newDescription", { id, archetype });
  const body = t("rp.newBody", { id, archetype });
  return `---\nid: ${id}\nname: ${id}\ndescription: ${JSON.stringify(description)}\nextends: ${archetype}\ngit: ${git}\ntools: []\n---\n\n${body}\n`;
}

function policyRolePackRefs(deps: RoleCliDeps): {
  global?: Record<string, string>;
  projects?: Record<string, Record<string, string>>;
} {
  const collect = (policy: Policy | null | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [level, cfg] of Object.entries(policy?.levels ?? {})) {
      if (cfg.rolePack) out[level] = cfg.rolePack;
    }
    return out;
  };
  const global = collect(deps.loadPolicy?.() ?? null);
  const projects: Record<string, Record<string, string>> = {};
  for (const pid of deps.knownProjectIds?.() ?? []) {
    const p = collect(deps.policyForProject?.(pid) ?? null);
    if (Object.keys(p).length) projects[pid] = p;
  }
  return { global, projects };
}

/** custom-roles §12.4: parse and run one `bb orchestrator role …` call. */
export async function runRoleCli(
  args: readonly string[],
  ctx: RoleCliContext,
  deps: RoleCliDeps,
): Promise<RoleCliResult> {
  const t = deps.t ?? T_RU;
  const presetDir = deps.presetDir ?? ROLE_PRESETS_DIR;
  const parsed = parseArgs(args);
  const sub = parsed.positional[0];
  const owner = !ctx.threadId && !deps.envThreadId;
  if (!sub) invalid(t("cli.roleUsage"));

  if (sub === "set") {
    const threadId = parsed.positional[1];
    const role = parsed.positional[2];
    if (!threadId || !role) invalid(t("cli.roleUsage"));
    if (role === "none" || !owner) {
      const res = await deps.runRoleSet({ threadId, role, actor: "cli" });
      return {
        data: res,
        text: t("cli.roleSet", {
          thread: res.threadId,
          role: res.role,
          previous: res.previous ?? "—",
        }),
      };
    }
    const packToken = isRolePackToken(role);
    if (!isWindowRoleId(role) && !packToken) {
      if (role.startsWith("pack:")) {
        throw new OrchestratorError("role-pack-not-found", `invalid role pack token "${role}"`);
      }
      throw new OrchestratorError(
        "role-not-allowed",
        `role "${role}" is not a pickable role`,
      );
    }
    const known = deps.store.threadFacts(threadId);
    let dto: Awaited<ReturnType<NonNullable<RoleCliDeps["getThread"]>>> | undefined;
    let dtoError: unknown;
    if (deps.getThread) {
      try {
        dto = await deps.getThread(threadId);
      } catch (e) {
        dtoError = e;
      }
    }
    if (deps.store.threadRole(threadId)?.role === "helper") {
      throw new OrchestratorError(
        "role-not-allowed",
        "a helper thread's role is plugin-managed — it cannot be changed",
      );
    }
    if (packToken && deps.store.byThreadId(threadId) != null) {
      throw new OrchestratorError(
        "role-not-allowed",
        "a delegated thread cannot take a role pack — the dispatch pins it",
      );
    }
    let resolved: ReturnType<typeof resolveRolePack> | undefined;
    if (packToken) {
      const project = dto?.projectId ?? known?.projectId ?? null;
      resolved = resolveRolePack(deps.store, role, project);
      if (!resolved) {
        throw new OrchestratorError(
          "role-pack-not-found",
          `role pack ${role} is not active for this thread's project`,
        );
      }
    }
    const base = resolved ? resolved.extends : role;
    if (base === "orchestrator") {
      if (deps.getThread && dtoError !== undefined) {
        throw new OrchestratorError(
          "role-not-allowed",
          `thread ${threadId} could not be read: ${String((dtoError as Error)?.message ?? dtoError)}`,
        );
      }
      const parentThreadId = (dto ? dto.parentThreadId : known?.parentThreadId) ?? null;
      if (!coordinatorAllowed({ threadId, parentThreadId }, {
        delegationByThreadId: (id) => deps.store.byThreadId(id),
        helperByThreadId: (id) => deps.store.helperByThreadId(id),
      })) {
        throw new OrchestratorError(
          "role-not-allowed",
          "only a root thread without a delegation or helper row can be a coordinator",
        );
      }
    }
    const pack = resolved ? { packId: resolved.packId, rev: resolved.revId } : null;
    const previous = deps.store.threadRole(threadId)?.role ?? null;
    if (dto) {
      deps.store.noteThreadSeen(
        threadId,
        undefined,
        dto.projectId ?? known?.projectId ?? null,
        dto.parentThreadId ?? null,
      );
    }
    deps.store.setRoleManual(threadId, base, "cli", "owner", pack);
    await deps.updatePluginMetadata?.({
      threadId,
      ...(isRoleId(base)
        ? pack
          ? { set: { role: base, rolePack: pack.packId } }
          : { set: { role: base }, remove: ["rolePack"] }
        : { remove: ["role", "rolePack"] }),
    }).catch((e) => deps.log?.warn?.(`orchestrator: role badge: ${String((e as Error)?.message ?? e)}`));
    deps.afterRoleWrite?.({
      threadId,
      previous,
      role: base,
      actor: "cli",
    });
    const data = { threadId, role: base, previous };
    return {
      data,
      text: t("cli.roleSet", { thread: threadId, role: base, previous: previous ?? "—" }),
    };
  }

  if (sub === "presets") {
    const entries = await readdir(presetDir, { withFileTypes: true });
    const presets: Array<Record<string, unknown>> = [];
    for (const ent of entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
      const dir = join(presetDir, ent);
      const result = await validateRolePackDir(dir, "*", { t });
      const activeRow = deps.store.rolePackRow("*", ent);
      const activeRev = activeRow?.active === 1 ? deps.store.rolePackRevision(activeRow.active_rev) : undefined;
      if (!result.ok) {
        presets.push({ id: ent, installed: false, issues: result.issues });
        continue;
      }
      const c = result.compiled;
      presets.push({
        id: c.packId,
        name: c.name,
        description: c.description,
        extends: c.extends,
        git: c.gitMode,
        defaultLevel: c.defaultLevel,
        contentSha256: c.contentSha256,
        installed: activeRev?.content_sha256 === c.contentSha256,
      });
    }
    return {
      data: { presets },
      text: presets.map((p) => t("cli.rolePresetLine", { id: String(p.id), name: String(p.name ?? t("cli.roleInvalidPreset")) })).join("\n"),
    };
  }

  if (sub === "list") {
    const project = parsed.flag("--project") ?? null;
    if (parsed.has("--global") && project) invalid("--global and --project are mutually exclusive");
    const scopes = project ? ["*", project] : ["*"];
    const rows = deps.store.rolePacksInScopes(scopes)
      .sort((a, b) => a.pack_id === b.pack_id ? a.scope.localeCompare(b.scope) : a.pack_id.localeCompare(b.pack_id));
    const packs = rows.map((row) => {
      const rev = deps.store.rolePackRevision(row.active_rev);
      const effective = resolveRolePack(deps.store, row.pack_id, project);
      return {
        id: row.pack_id,
        scope: row.scope,
        extends: rev?.extends ?? null,
        name: rev?.name ?? null,
        git: rev?.git_mode ?? null,
        defaultLevel: rev?.default_level ?? null,
        revId: row.active_rev,
        active: row.active === 1,
        sourceKind: row.source_kind,
        effective: effective?.scope === row.scope && effective.revId === row.active_rev,
      };
    });
    return {
      data: { packs },
      text: packs.map((p) => t("cli.roleListLine", { id: String(p.id), scope: String(p.scope), rev: String(p.revId), inactive: p.active ? "" : t("cli.roleInactive") })).join("\n"),
    };
  }

  if (sub === "show") {
    const id = parsed.positional[1];
    if (!id) invalid(t("cli.roleUsage"));
    const row = selectPackRow(deps.store, id, parsed.flag("--project") ?? null);
    if (!row) {
      throw new OrchestratorError("role-pack-not-found", `role pack "${id}" was not found`);
    }
    const { rev } = rowAndRevision(deps.store, row);
    const data = revisionOut(rev, row);
    return {
      data,
      text: t("cli.roleShow", { id: String(data.packId), scope: String(data.scope), rev: String(data.revId), description: String(data.description) }),
    };
  }

  if (sub === "new") {
    const install = parsed.has("--install");
    if (install && !owner) ownerOnly();
    const id = parsed.positional[1];
    const from = parsed.flag("--from");
    if (!id || !from) invalid(t("cli.roleUsage"));
    if (!ROLE_PACK_ID_RE.test(id)) {
      throw new OrchestratorError("role-pack-invalid", `invalid role pack id "${id}"`);
    }
    if (RESERVED_ROLE_IDS.includes(id)) {
      throw new OrchestratorError("reserved-role-id", `role pack id "${id}" is reserved`);
    }
    if (!isRolePackArchetype(from)) {
      throw new OrchestratorError("role-pack-invalid", `unknown role archetype "${from}"`);
    }
    const scope = scopeOf(parsed);
    const baseDir = resolveCliPath(parsed.flag("--dir") ?? ".", ctx);
    const dir = join(baseDir, id);
    const exists = await lstat(dir).then(() => true, () => false);
    if (exists) invalid(`directory ${dir} already exists`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "ROLE.md"), skeletonRoleMd(id, from, t), "utf8");
    const valid = await validateRolePackDir(dir, scope, { t });
    if (!valid.ok) {
      const first = valid.issues[0]!;
      throw new OrchestratorError(first.code, first.message, undefined, { issues: valid.issues });
    }
    let installed: { id: string; scope: string; revId: number; reused: boolean } | undefined;
    if (install) {
      const res = installRolePackRevision(deps.store, valid.compiled, {
        scope,
        sourceKind: scope === "*" ? "global" : "repo",
      });
      installed = { id: valid.compiled.packId, scope, revId: res.revId, reused: res.reused };
    }
    const data = { dir, packId: id, ...(installed ? { installed } : {}) };
    return { data, text: t("cli.roleNew", { id, dir }) };
  }

  if (sub === "validate") {
    const dirArg = parsed.positional[1];
    if (!dirArg) invalid(t("cli.roleUsage"));
    const scope = scopeOf(parsed);
    const dir = resolveCliPath(dirArg, ctx);
    const result = await validateRolePackDir(dir, scope, { t });
    if (!result.ok) {
      const first = result.issues[0]!;
      throw new OrchestratorError(first.code, first.message, undefined, { issues: result.issues });
    }
    const c = result.compiled;
    const data = {
      packId: c.packId,
      scope,
      extends: c.extends,
      git: c.gitMode,
      defaultLevel: c.defaultLevel,
      contentSha256: c.contentSha256,
      docPaths: c.docPaths,
    };
    return { data, text: t("cli.roleValidate", { id: c.packId, sha: c.contentSha256 }) };
  }

  if (sub === "install") {
    if (!owner) ownerOnly();
    const scope = scopeOf(parsed);
    const presetValue = parsed.flag("--preset");
    const presetRequested = parsed.has("--preset");
    const dirArg = parsed.positional[1];
    const candidates: Array<{ dir: string; preset: boolean }> = [];
    if (presetRequested) {
      if (parsed.has("--all")) {
        const entries = await readdir(presetDir, { withFileTypes: true });
        for (const ent of entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
          candidates.push({ dir: join(presetDir, ent), preset: true });
        }
      } else {
        const preset = presetValue;
        if (!preset || !ROLE_PACK_ID_RE.test(preset)) {
          throw new OrchestratorError("role-pack-not-found", `role preset "${preset ?? ""}" was not found`);
        }
        const dir = join(presetDir, preset);
        const st = await lstat(dir).catch(() => null);
        if (!st?.isDirectory()) {
          throw new OrchestratorError("role-pack-not-found", `role preset "${preset}" was not found`);
        }
        candidates.push({ dir, preset: true });
      }
    } else if (dirArg) {
      candidates.push({ dir: resolveCliPath(dirArg, ctx), preset: false });
    } else {
      invalid(t("cli.roleUsage"));
    }
    // Compile every candidate first: one invalid fixture installs nothing.
    const compiledAll = [];
    for (const c of candidates) {
      const result = await validateRolePackDir(c.dir, scope, { t });
      if (!result.ok) {
        const first = result.issues[0]!;
        throw new OrchestratorError(first.code, first.message, undefined, { issues: result.issues });
      }
      compiledAll.push({ ...c, compiled: result.compiled });
    }
    const installed = compiledAll.map(({ compiled, preset }) => {
      const res = installRolePackRevision(deps.store, compiled, {
        scope,
        sourceKind: preset ? "preset" : scope === "*" ? "global" : "repo",
      });
      return { id: compiled.packId, scope, revId: res.revId, reused: res.reused };
    });
    return {
      data: { installed },
      text: installed.map((r) => t("cli.roleInstallLine", { id: r.id, rev: String(r.revId), reused: r.reused ? t("cli.roleReused") : "" })).join("\n"),
    };
  }

  if (sub === "export") {
    const id = parsed.positional[1];
    const outArg = parsed.flag("--dir");
    if (!id || !outArg) invalid(t("cli.roleUsage"));
    const row = selectPackRow(deps.store, id, parsed.flag("--project") ?? null);
    if (!row) {
      throw new OrchestratorError("role-pack-not-found", `role pack "${id}" was not found`);
    }
    const { rev } = rowAndRevision(deps.store, row);
    const outDir = resolveCliPath(outArg!, ctx);
    const st = await lstat(outDir).catch(() => null);
    if (!st?.isDirectory() || st.isSymbolicLink()) {
      invalid(`export directory ${outDir} does not exist or is not a real directory`);
    }
    const target = join(outDir, id);
    if (await lstat(target).then(() => true, () => false)) {
      invalid(`export target ${target} already exists`);
    }
    await mkdir(target, { recursive: false });
    await writeFile(join(target, "ROLE.md"), renderRolePackManifest(rev), "utf8");
    const files: string[] = [];
    for (const rel of parseJsonStringArray(rev.doc_paths_json)) {
      const content = deps.store.rolePackFile(rev.id, rel);
      if (content === undefined) continue;
      const dest = join(target, rel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content, "utf8");
      files.push(rel);
    }
    const data = { dir: target, packId: id, revId: rev.id, files };
    return { data, text: t("cli.roleExport", { id, rev: String(rev.id), dir: target }) };
  }

  if (sub === "remove") {
    if (!owner) ownerOnly();
    const id = parsed.positional[1];
    if (!id) invalid(t("cli.roleUsage"));
    const scope = scopeOf(parsed);
    const rows = deps.store.rolePackReferenceRows(scope, id);
    const live = new Set<string>();
    for (const r of rows.threadRoles) {
      let isLive = true;
      if (deps.getThread) {
        try {
          const dto = await deps.getThread(r.thread_id);
          isLive = dto != null && dto.archivedAt == null && dto.deletedAt == null;
        } catch {
          isLive = true; // fail-closed
        }
      }
      if (isLive) live.add(r.thread_id);
    }
    const removed = deactivateRolePack(deps.store, scope, id, {
      force: parsed.has("--force"),
      isThreadLive: (threadId) => live.has(threadId),
      defaultRoles: deps.defaultRoles?.() ?? {},
      policyRolePacks: policyRolePackRefs(deps),
    });
    const data = { packId: id, scope, active: false, refs: removed.refs };
    return { data, text: t("cli.roleRemove", { id, scope }) };
  }

  if (sub === "doc") {
    const relPath = parsed.positional[1];
    const revArg = parsed.flag("--rev");
    let rev: RolePackRevisionRow | undefined;
    if (revArg !== undefined) {
      const revId = Number(revArg);
      rev = Number.isInteger(revId) ? deps.store.rolePackRevision(revId) : undefined;
      if (!rev) {
        throw new OrchestratorError("role-pack-not-found", `role pack revision "${revArg}" was not found`);
      }
    } else {
      const threadId = ctx.threadId ?? deps.envThreadId;
      if (!threadId) invalid("role doc without --rev requires a caller thread");
      const binding = deps.store.threadRolePack(threadId!);
      rev = binding ? deps.store.rolePackRevision(binding.rev) : undefined;
    }
    const result = roleDocResult(rev, relPath, (revId, rel) => deps.store.rolePackFile(revId, rel));
    const data = "content" in result
      ? { path: result.path, content: result.content }
      : { files: result.files };
    return {
      data,
      text: "content" in result ? result.content : result.files.join("\n"),
    };
  }

  throw new OrchestratorError("invalid-arguments", t("cli.roleUsage"));
}
