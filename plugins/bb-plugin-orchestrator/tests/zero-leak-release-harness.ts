import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { parseReleaseConfig } from "../src/release-config.js";
import { createCommandRunner } from "../src/commands.js";
import { type ReleaseDeps } from "../src/release.js";
import { parsePolicy } from "../src/policy.js";
import { type T } from "../src/i18n/index.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { CmdRunner } from "../src/cmd.js";
import type { ThreadFacts } from "../src/agent-config.js";
import { makeTempDir } from "./helpers/temp.js";

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
export const ZL_COORD: ThreadFacts = {
  threadId: "thr_coord",
  parentThreadId: null,
  title: "coord",
  originPluginId: null,
  projectId: "proj_main",
};

const RELEASE_CFG = JSON.stringify({
  commitIdentity: "Agent <agent@x.io>",
  defaults: { target: { action: "push", branch: "main" }, checks: [] },
  projects: { proj_main: {} },
});

const POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
  routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
});

export function zlGitR(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

export function zlMakeRepo(featurePath = "f.txt"): { repo: string; remote: string; seed: string } {
  const base = makeTempDir("rel-");
  const remote = join(base, "remote.git");
  const repo = join(base, "wt");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", repo]);
  zlGitR(repo, ["config", "user.name", "Agent"]);
  zlGitR(repo, ["config", "user.email", "agent@x.io"]);
  zlGitR(repo, ["checkout", "-b", "feat-x"]);
  mkdirSync(dirname(join(repo, featurePath)), { recursive: true });
  writeFileSync(join(repo, featurePath), "hello\n");
  zlGitR(repo, ["add", "."]);
  zlGitR(repo, ["commit", "-m", "feat: x"]);
  zlGitR(repo, ["remote", "add", "origin", remote]);
  // main exists on remote with an older root commit
  execFileSync("git", ["init", join(base, "seed")]);
  const seed = join(base, "seed");
  zlGitR(seed, ["config", "user.name", "Agent"]);
  zlGitR(seed, ["config", "user.email", "agent@x.io"]);
  zlGitR(seed, ["checkout", "-b", "main"]);
  writeFileSync(join(seed, "base.txt"), "base\n");
  zlGitR(seed, ["add", "."]);
  zlGitR(seed, ["commit", "-m", "chore: base"]);
  zlGitR(seed, ["remote", "add", "origin", remote]);
  zlGitR(seed, ["push", "origin", "main"]);
  zlGitR(repo, ["fetch", "origin"]);
  // Give the feature branch a real merge-base with main.
  zlGitR(repo, ["rebase", "origin/main"]);
  return { repo, remote, seed };
}

/** §18.3 / PLUG-457 (#678): копия с вынесенными метаданными
 * (`separate-git-dir`) — `repo_root` старой версии указывал на `meta`,
 * хотя рабочий корень — `repo`. */
function makeSeparateGitDirRepo(): {
  repo: string;
  meta: string;
  remote: string;
} {
  const base = makeTempDir("rel-sep-");
  const remote = join(base, "remote.git");
  const meta = join(base, "meta");
  const repo = join(base, "wt");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", "--separate-git-dir", meta, repo]);
  zlGitR(repo, ["config", "user.name", "Agent"]);
  zlGitR(repo, ["config", "user.email", "agent@x.io"]);
  zlGitR(repo, ["checkout", "-b", "feat-x"]);
  writeFileSync(join(repo, "f.txt"), "hello\n");
  zlGitR(repo, ["add", "."]);
  zlGitR(repo, ["commit", "-m", "feat: x"]);
  zlGitR(repo, ["remote", "add", "origin", remote]);
  const seed = join(base, "seed");
  execFileSync("git", ["init", seed]);
  zlGitR(seed, ["config", "user.name", "Agent"]);
  zlGitR(seed, ["config", "user.email", "agent@x.io"]);
  zlGitR(seed, ["checkout", "-b", "main"]);
  writeFileSync(join(seed, "base.txt"), "base\n");
  zlGitR(seed, ["add", "."]);
  zlGitR(seed, ["commit", "-m", "chore: base"]);
  zlGitR(seed, ["remote", "add", "origin", remote]);
  zlGitR(seed, ["push", "origin", "main"]);
  zlGitR(repo, ["fetch", "origin"]);
  zlGitR(repo, ["rebase", "origin/main"]);
  return { repo, meta, remote };
}

export function zlMakeDeps(repo: string, overrides: Partial<{
  policyText: string;
  releaseText: string;
  comments: unknown[];
  dispatchFail: boolean;
  auditVerdict: string;
  auditStatus: string;
  reviewLevel: string;
  coordPath: string;
  ghCalls: string[][];
  /** Open PRs `gh pr list` reports — a thunk so tests can flip the
   * answer between release rounds. */
  ghPrList: () => unknown[];
  /** §18.3: ответ `gh` для команд вне встроенных заглушек (`auth
   * status` и пр.); undefined → стандартный `{}` с кодом 0. */
  ghFallback?: (
    args: string[],
  ) => { exitCode: number; stdout: string; stderr: string } | undefined;
  /** §17.3 (мелко 5): the reviewer thread's final output — the verdict
   * fallback when the task carries no verdict comment. */
  reviewThreadOutput: string | null;
  /** §17.3 (ревью PLUG-214): the executor thread's events — the step-1
   * check refuses while a turn is in flight. */
  execEvents: () => unknown[];
  /** §17.3 (ревью PLUG-216 п.2): the executor thread's status — the
   * primary turn signal; absent → the journal heuristic decides. */
  execStatus: string | null;
  /** §6 (r7): the executor copy path — a worktree path instead of the
   * main checkout exercises the settings-project resolution. */
  execPath: string;
  /** §6 (r7): the executor copy's branch (worktree copies cannot share
   * the main checkout's branch). */
  execBranch: string;
  /** §6 (r7/r8): what `bb project list --json` returns — absent, the
   * harness advertises the project that owns this repo (the r8
   * resolver needs SOME match — there is no delegation fallback). */
  projects?: unknown[];
  /** §6 (r8): `bb project list` exits non-zero — the resolver fails. */
  projectListFail?: boolean;
  /** §6 (r8): the local bb hostId — project sources on another hostId
   * never count as candidates. */
  localHostId?: string;
  /** §6 (r8): the delegation rows' `project_id` (default proj_main). */
  delegationProjectId?: string;
  /** §4.1 r28.1: mark the executor delegation «задача без кода». */
  execNoCode?: boolean;
  /** §4.1 r28.1: the executor round's own commit count (default 1). */
  execCommits?: number | null;
  /** r10 п.2: `bb plugin list --json` — установленные плагины
   * (rootDir → id) для postPublish. */
  pluginList?: () => unknown[];
  /** r10 п.2 (ревью Б2): `bb provider list --json` — реестр
   * провайдер→pluginId. */
  providerList?: () => unknown[];
  /** r10 п.2 (ревью Б2): `bb provider list` exits non-zero — реестр
   * не читается, консервативный пропуск. */
  providerListFail?: boolean;
  /** r10 п.2: `bb automation create` падает → строка «вручную». */
  automationCreateFail?: boolean;
  /** r10 п.2: `bb plugin reload` падает → «перезагрузка не удалась». */
  pluginReloadFail?: boolean;
  /** r10 п.5 (ревью Б4): первые N `threads.send` бросают. */
  sendFails?: number;
  /** r10 п.5 (ревью заход 4 Н5): ошибка, которой бросают первые N
   * send'ов (по умолчанию «send failed (test)»). */
  sendError?: () => Error;
  /** r10 п.5: тред координатора удалён — send всегда «not found». */
  sendThreadGone?: boolean;
  presetEnvironmentKind?: string;
  presetMachineId?: string;
  presetInstructions?: string;
  gitInstructions?: string;
  taskProjectId?: string | null;
  taskMarkers?: { title: string; description: string; subtask: string; attachment: string };
  spawnError?: () => Error;
}> = {}) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  // executor done + review done-OK — §17.3 (Б4): the review is bound to
  // the round's result sha via `continue_from`. The gate runs
  // `git cat-file -e` on it — a real repo needs a real commit.
  let RESULT_SHA = "f".repeat(40);
  try {
    RESULT_SHA = zlGitR(repo, ["rev-parse", "HEAD"]);
  } catch { /* fake path — the fake sha stands */ }
  const exec = store.insert({
    taskKey: "PLUG-1",
    projectId: overrides.delegationProjectId ?? "proj_main",
    coordinatorThreadId: "thr_coord", level: "complex",
    route: "c", preset: "c", provider: "p",
    noCode: overrides.execNoCode,
  });
  store.setThreadInfo(exec.id, "thr_exec");
  store.setStatus(exec.id, "done");
  store.setRoundResult(exec.id, {
    branch: "feat-x", sha: RESULT_SHA,
    commits: overrides.execCommits === undefined ? 1 : overrides.execCommits,
    dirty: false,
  });
  const rev = store.insert({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: overrides.reviewLevel ?? "review",
    route: "r", preset: "r", provider: "p",
    continueFrom: RESULT_SHA,
  });
  store.setThreadInfo(rev.id, "thr_rev");
  store.setStatus(rev.id, "running");
  store.setStatusIf(rev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });
  /** Re-bind a review's sha — merged tests point it at `merged_sha`. */
  const bindReview = (sha: string, id = rev.id) =>
    db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?")
      .run(sha, id);
  const calls: string[][] = [];
  /** §4 r30: recorded `threads.spawn` calls of the audit dispatch. */
  const spawnCalls: unknown[] = [];
  const comments: string[] = [];
  const sent: string[] = [];
  const bbCli: BbCli = {
    run: async (args) => {
      calls.push(args);
      const key = args.join(" ");
      if (key.startsWith("tasks show"))
        return ok(JSON.stringify({
          task: {
            id: "task-1",
            key: args[2] ?? "PLUG-1",
            title: overrides.taskMarkers?.title ?? "do x",
            description: overrides.taskMarkers?.description,
            status: "in_review",
          },
          project: { name: "p", linkedBbProjectId: overrides.taskProjectId === undefined ? "proj_bb" : overrides.taskProjectId },
          subtasks: overrides.taskMarkers ? [{ key: "SYN-2", title: overrides.taskMarkers.subtask }] : [],
          attachments: overrides.taskMarkers ? [{ filename: overrides.taskMarkers.attachment }] : [],
          comments: overrides.comments ?? [
            {
              kind: "agent",
              threadId: "thr_rev",
              body: 'ОК, замечаний нет\n{"verdict":"OK","blockers":0}',
              createdAt: "2026-01-01",
            },
          ],
        }));
      if (key.startsWith("tasks comment")) {
        comments.push(args[args.length - 1]!);
        return ok();
      }
      if (key.startsWith("thread show"))
        return ok(
          JSON.stringify({
            thread: {
              parentThreadId: "thr_coord",
              parentNotifications: "auto",
              visibility: "hidden",
            },
          }),
        );
      if (key.startsWith("tasks dispatch"))
        return overrides.dispatchFail
          ? { exitCode: 1, stdout: "", stderr: "boom" }
          : ok(JSON.stringify({ threadId: "thr_audit" }));
      if (key.startsWith("provider-retry status"))
        return ok(JSON.stringify({ retries: [] }));
      if (key.startsWith("provider-retry cancel")) return ok();
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              providerId: "p",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: overrides.presetEnvironmentKind ?? "project-default",
              machineId: overrides.presetMachineId,
              instructions: overrides.presetInstructions,
            },
          }),
        );
      if (key.startsWith("thread options"))
        return ok(JSON.stringify({ options: [] }));
      if (key.startsWith("plugin reload"))
        return overrides.pluginReloadFail
          ? { exitCode: 1, stdout: "", stderr: "reload boom" }
          : ok();
      if (key.startsWith("plugin list"))
        return ok(JSON.stringify(overrides.pluginList?.() ?? []));
      if (key.startsWith("provider list"))
        return overrides.providerListFail
          ? { exitCode: 1, stdout: "", stderr: "provider list boom" }
          : ok(JSON.stringify(overrides.providerList?.() ?? []));
      if (key.startsWith("automation create"))
        return overrides.automationCreateFail
          ? { exitCode: 1, stdout: "", stderr: "automation boom" }
          : ok();
      if (key.startsWith("project list"))
        return overrides.projectListFail
          ? { exitCode: 1, stdout: "", stderr: "project list boom" }
          : ok(JSON.stringify(
              overrides.projects ?? [{
                id: "proj_main",
                sources: [{
                  type: "local_path",
                  path: overrides.coordPath ?? repo,
                  isDefault: true,
                }],
              }],
            ));
      return ok();
    },
  };
  let sendFailsLeft = overrides.sendFails ?? 0;
  const stoppedThreads = new Set<string>();
  const queuedRows = new Map<string, { id: string; threadId: string }[]>();
  const coordEnvironment = (path: string, branchName: string | null) => ({
    id: "env_coord",
    projectId: "proj_main",
    hostId: overrides.localHostId ?? "host_test",
    path,
    isGitRepo: true,
    status: "ready",
    branchName,
  });
  const threads = {
    get: async ({ threadId }: { threadId: string }) =>
      threadId === "thr_exec"
        ? { id: threadId, status: overrides.execStatus ?? undefined, environmentPath: overrides.execPath ?? repo, environmentBranchName: overrides.execBranch ?? "feat-x", parentThreadId: null }
        : threadId === "thr_coord" && overrides.coordPath
          ? { id: threadId, environmentPath: overrides.coordPath, environmentBranchName: null, parentThreadId: null, projectId: "proj_main", environment: coordEnvironment(overrides.coordPath, null) }
          : {
              id: threadId,
              status: stoppedThreads.has(threadId) ? "idle" : "active",
              parentThreadId: null,
              title: null,
              originPluginId: null,
              projectId: "proj_main",
              environment: threadId === "thr_coord" ? coordEnvironment(repo, "feat-x") : null,
            },
    send: async (a: { threadId: string; input: unknown[] }) => {
      if (overrides.sendThreadGone) {
        // ревью заход 4 (Н5): SDK отвечает PluginRpcCallError c
        // code "not_found" — текст сообщения роли не играет.
        throw Object.assign(
          new Error(`thread not found: ${a.threadId}`),
          { code: "not_found", status: 404 },
        );
      }
      if (sendFailsLeft > 0) {
        sendFailsLeft--;
        throw overrides.sendError?.() ?? new Error("send failed (test)");
      }
      sent.push((a.input[0] as { text: string }).text);
      return {};
    },
    events: {
      list: async (a: { threadId?: string }) =>
        a?.threadId === "thr_exec" && overrides.execEvents !== undefined
          ? overrides.execEvents()
          : overrides.auditVerdict !== undefined
            ? [{
                seq: 9, type: "item/completed", createdAt: 1,
                data: { item: { type: "agentMessage", text: overrides.auditVerdict } },
              }]
            : [],
    },
    output: async ({ threadId }: { threadId: string }) =>
      threadId === "thr_rev"
        ? { output: overrides.reviewThreadOutput ?? null }
        : overrides.auditVerdict !== undefined
          ? { output: overrides.auditVerdict }
          : { output: null },
  };
  const tmp = makeTempDir("hooks-");
  const deps = {
    store, bbCli, threads: threads as never,
    cmd: { run: async (file: string, args: string[], o?: { cwd?: string; stdin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => {
      if (file === "gitleaks") return { exitCode: 0, stdout: "", stderr: "" };
      if (file === "gh") {
        overrides.ghCalls?.push(args);
        if (args[0] === "pr" && args[1] === "list")
          return {
            exitCode: 0,
            stdout: JSON.stringify(overrides.ghPrList?.() ?? []),
            stderr: "",
          };
        // §17.3 (Б1): `gh pr create` prints the URL as plain text, not
        // JSON — the mock returns the real output format.
        if (args[0] === "pr" && args[1] === "create")
          return {
            exitCode: 0,
            stdout: "https://example.test/pr/7\n",
            stderr: "",
          };
        const fb = overrides.ghFallback?.(args);
        if (fb) return fb;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
          env: { ...process.env, ...(o?.env ?? {}) },
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
      }
    } } as CmdRunner,
    stepsDeps: {
      store, bbCli,
      policy: () => parsePolicy(overrides.policyText ?? POLICY).policy,
      gitInstructions: () => overrides.gitInstructions,
      serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
      threads: {
        get: threads.get,
        spawn: async (a: unknown) => {
          spawnCalls.push(a);
          if (overrides.spawnError) throw overrides.spawnError();
          if (overrides.dispatchFail) {
            const e = new Error("HTTP 400: boom") as Error & {
              code: string | null;
              status: number;
            };
            e.code = "invalid_params";
            e.status = 400;
            throw e;
          }
          return { id: "thr_audit" };
        },
        list: async () => [],
        update: async () => ({}),
        stop: async ({ threadId }: { threadId: string }) => {
          stoppedThreads.add(threadId);
          return {};
        },
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) =>
            [...(queuedRows.get(threadId) ?? [])],
          delete: async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
            queuedRows.set(
              threadId,
              (queuedRows.get(threadId) ?? []).filter((row) => row.id !== queuedMessageId),
            );
            return {};
          },
        },
        updatePluginMetadata: async () => ({}),
      },
      primaryHostId: async () => "host_test",
    },
    serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
    loadPolicy: async () => parsePolicy(overrides.policyText ?? POLICY),
    loadReleaseConfig: () =>
      parseReleaseConfig(overrides.releaseText ?? RELEASE_CFG),
    probes: {
      delegationByThreadId: (id: string) => store.byThreadId(id),
      hasFreshDispatching: () => false,
      roleByThreadId: (id: string) =>
        id === "thr_coord" ? "orchestrator" : undefined,
    },
    hooksDir: () => tmp,
    hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
    packetDir: () => makeTempDir("pkt-"),
    localHostId: async () => overrides.localHostId ?? "host_test",
    enqueue: <T>(f: () => Promise<T>) => f(),
    t: undefined as T | undefined,
    now: undefined as (() => number) | undefined,
    spawn: undefined as ReleaseDeps["spawn"],
    killGraceMs: undefined as ReleaseDeps["killGraceMs"],
    log: {},
  } satisfies ReleaseDeps;
  (deps.stepsDeps as { cmd?: unknown; localHostId?: unknown }).cmd = deps.cmd;
  (deps.stepsDeps as { cmd?: unknown; localHostId?: unknown }).localHostId = deps.localHostId;
  return { deps, store, calls, spawnCalls, comments, sent, tmp, exec, rev, bindReview, db, stoppedThreads, queuedRows };

}
