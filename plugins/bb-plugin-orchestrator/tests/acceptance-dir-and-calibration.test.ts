import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import type { CmdRunner } from "../src/cmd.js";
import { DelegationStore, MIGRATIONS, type TaskQueueRow } from "../src/store.js";
import {
  DEFAULT_ACCEPTANCE_DIR,
  normalizeAcceptanceDir,
  parseReleaseConfig,
  resolveProject,
  type ReleaseConfig,
  type ResolvedProject,
} from "../src/release-config.js";
import {
  isAcceptanceContractPath,
  isTestFile,
  checkRouteLimits,
} from "../src/route-limits.js";
import { resolveTaskSpecContract } from "../src/spec-gate.js";
import { runEnqueue } from "../src/workgraph.js";
import { RU } from "../src/i18n/ru.js";
import { EN } from "../src/i18n/en.js";

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
delete process.env.BB_THREAD_ID;
after(() => {
  if (ORIGINAL_BB_THREAD_ID !== undefined) {
    process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
  } else {
    delete process.env.BB_THREAD_ID;
  }
});

function makeTestStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return new DelegationStore(db);
}

function makeGitRepo(): { dir: string; cmd: CmdRunner } {
  const dir = makeTempDir("orch-acceptance-test-");
  const run = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  run(["init", "-q", "-b", "main"]);
  run(["config", "user.name", "Tester"]);
  run(["config", "user.email", "test@test.local"]);
  const cmd: CmdRunner = {
    run: async (file, args, opts) => {
      try {
        const out = execFileSync(file, args, {
          cwd: opts?.cwd ?? dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: any) {
        return { exitCode: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    },
  };
  return { dir, cmd };
}

// ── 1. normalizeAcceptanceDir ──────────────────────────────────────────

test("normalizeAcceptanceDir: valid relative directories", () => {
  assert.equal(normalizeAcceptanceDir(".bb/acceptance"), ".bb/acceptance");
  assert.equal(normalizeAcceptanceDir(".bb/acceptance/"), ".bb/acceptance");
  assert.equal(normalizeAcceptanceDir("./.bb/acceptance"), ".bb/acceptance");
  assert.equal(normalizeAcceptanceDir("././.bb/acceptance///"), ".bb/acceptance");
  assert.equal(normalizeAcceptanceDir("docs/specs/acceptance"), "docs/specs/acceptance");
  assert.equal(normalizeAcceptanceDir("custom/contract/dir"), "custom/contract/dir");
  assert.equal(normalizeAcceptanceDir("acceptance"), "acceptance");
});

test("normalizeAcceptanceDir: unsafe, empty or absolute paths safely fallback to default", () => {
  assert.equal(normalizeAcceptanceDir(undefined), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir(null), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir(""), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir("   "), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir(123 as any), DEFAULT_ACCEPTANCE_DIR);

  // Absolute paths (leading /)
  assert.equal(normalizeAcceptanceDir("/etc/passwd"), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir("/docs/specs/acceptance"), DEFAULT_ACCEPTANCE_DIR);

  // Path traversal segments (..)
  assert.equal(normalizeAcceptanceDir(".."), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir("../escape"), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir("docs/../escape"), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir("a/b/.."), DEFAULT_ACCEPTANCE_DIR);

  // Backslashes
  assert.equal(normalizeAcceptanceDir("docs\\specs\\acceptance"), DEFAULT_ACCEPTANCE_DIR);

  // Dot-only or root-like
  assert.equal(normalizeAcceptanceDir("."), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir("./"), DEFAULT_ACCEPTANCE_DIR);
  assert.equal(normalizeAcceptanceDir("./."), DEFAULT_ACCEPTANCE_DIR);
});

// ── 2. release-config resolveProject ───────────────────────────────────

test("resolveProject: project and defaults acceptanceDir configuration", () => {
  const config: ReleaseConfig = {
    defaults: {
      target: { action: "push", branch: "main" },
      checks: [],
      public: false,
    },
    projects: {
      "p-custom": {
        acceptanceDir: ".bb/acceptance",
      },
      "p-unsafe": {
        acceptanceDir: "../unsafe/escape",
      },
      "p-default": {},
    },
  };

  const custom = resolveProject(config, "p-custom");
  assert.equal(custom.acceptanceDir, ".bb/acceptance");

  const unsafe = resolveProject(config, "p-unsafe");
  assert.equal(unsafe.acceptanceDir, "docs/specs/acceptance");

  const def = resolveProject(config, "p-default");
  assert.equal(def.acceptanceDir, "docs/specs/acceptance");

  // With defaults.acceptanceDir configured
  const configWithDefaults: ReleaseConfig = {
    defaults: {
      target: { action: "push", branch: "main" },
      checks: [],
      public: false,
      acceptanceDir: ".bb/acceptance",
    },
    projects: {
      "p-override": {
        acceptanceDir: "project/acceptance",
      },
      "p-inherit": {},
    },
  };

  const override = resolveProject(configWithDefaults, "p-override");
  assert.equal(override.acceptanceDir, "project/acceptance");

  const inherit = resolveProject(configWithDefaults, "p-inherit");
  assert.equal(inherit.acceptanceDir, ".bb/acceptance");
});

test("release-config parseLayer: invalid and non-string acceptanceDir falls back safely", () => {
  const parsed = parseReleaseConfig(JSON.stringify({
    defaults: {
      acceptanceDir: "../escape",
    },
    projects: {
      "p-invalid-string": {
        acceptanceDir: "docs/../escape",
      },
      "p-invalid-number": {
        acceptanceDir: 123,
      },
      "p-invalid-object": {
        acceptanceDir: { dir: ".bb/acceptance" },
      },
      "p-valid": {
        acceptanceDir: ".bb/acceptance",
      },
    },
  }));

  assert.equal(parsed.errors.length, 0);
  assert.ok(parsed.config);
  const config = parsed.config;
  assert.equal(config.defaults.acceptanceDir, DEFAULT_ACCEPTANCE_DIR);
  assert.equal(resolveProject(config, "p-invalid-string").acceptanceDir, DEFAULT_ACCEPTANCE_DIR);
  assert.equal(resolveProject(config, "p-invalid-number").acceptanceDir, DEFAULT_ACCEPTANCE_DIR);
  assert.equal(resolveProject(config, "p-invalid-object").acceptanceDir, DEFAULT_ACCEPTANCE_DIR);
  assert.equal(resolveProject(config, "p-valid").acceptanceDir, ".bb/acceptance");
});

// ── 3. spec-gate resolveTaskSpecContract ───────────────────────────────

test("spec-gate: resolveTaskSpecContract with custom and default acceptanceDir", () => {
  const store = makeTestStore();
  const taskRow = {
    task_key: "PLUG-100",
    project_id: "test-project",
    coordinator_thread_id: "coordinator-thread",
    route: "feature",
    level: "simple",
    priority: 100,
    status: "running",
    node: "code",
    confirmation_mode: "manual",
    spec_sha: "sha123456",
    created_at: 1,
    updated_at: 1,
    depends_on: null,
    branch: "feat",
    release_note: null,
    acceptance_sha: null,
    result_sha: null,
    prepared_base_sha: null,
    base_sha: "base123",
    payload: JSON.stringify({ spec_sha: "sha123456" }),
  } as unknown as TaskQueueRow;

  // Default acceptanceDir
  const contractDef = resolveTaskSpecContract("PLUG-100", store, { spec_sha: "sha123456" }, {
    task: taskRow,
  });
  assert.ok(contractDef);
  assert.equal(contractDef.specPath, "docs/specs/acceptance/PLUG-100.md");

  // Custom acceptanceDir via params
  const contractCustom = resolveTaskSpecContract("PLUG-100", store, { spec_sha: "sha123456" }, {
    task: taskRow,
    acceptanceDir: ".bb/acceptance",
  });
  assert.ok(contractCustom);
  assert.equal(contractCustom.specPath, ".bb/acceptance/PLUG-100.md");

  // Custom acceptanceDir via project in params
  const contractProject = resolveTaskSpecContract("PLUG-100", store, { spec_sha: "sha123456" }, {
    task: taskRow,
    project: { acceptanceDir: ".bb/acceptance" },
  });
  assert.ok(contractProject);
  assert.equal(contractProject.specPath, ".bb/acceptance/PLUG-100.md");

  // Custom acceptanceDir via 5th argument
  const contractArg = resolveTaskSpecContract("PLUG-100", store, { spec_sha: "sha123456" }, {
    task: taskRow,
  }, ".bb/acceptance");
  assert.ok(contractArg);
  assert.equal(contractArg.specPath, ".bb/acceptance/PLUG-100.md");

  // Unsafe acceptanceDir falls back safely to default
  const contractUnsafe = resolveTaskSpecContract("PLUG-100", store, { spec_sha: "sha123456" }, {
    task: taskRow,
    acceptanceDir: "../escape",
  });
  assert.ok(contractUnsafe);
  assert.equal(contractUnsafe.specPath, "docs/specs/acceptance/PLUG-100.md");

  // forRelease transitional branch with custom acceptanceDir
  const contractForRelease = resolveTaskSpecContract("PLUG-100", store, null, {
    task: { ...taskRow, route: "fix", acceptance_sha: "accSha123" },
    forRelease: true,
    acceptanceDir: ".bb/acceptance",
  });
  assert.ok(contractForRelease);
  assert.equal(contractForRelease.specPath, ".bb/acceptance/PLUG-100.md");
});

// ── 4. route-limits ────────────────────────────────────────────────────

test("route-limits: isAcceptanceContractPath recognizes standard and configured paths", () => {
  assert.equal(isAcceptanceContractPath("docs/specs/acceptance/KEY-1.md"), true);
  assert.equal(isAcceptanceContractPath(".bb/acceptance/KEY-1.md"), true);
  assert.equal(isAcceptanceContractPath("custom/acc/KEY-1.md", "custom/acc"), true);
  assert.equal(isAcceptanceContractPath("custom/acc/KEY-1.md", "custom/acc/"), true);
  assert.equal(isAcceptanceContractPath("custom/acc/KEY-1.md"), false);
  assert.equal(isAcceptanceContractPath("docs/specs/other.md"), false);
  assert.equal(isAcceptanceContractPath("src/index.ts"), false);
});

test("route-limits: isTestFile recognizes acceptance contracts as test files", () => {
  assert.equal(isTestFile("docs/specs/acceptance/KEY-1.md"), true);
  assert.equal(isTestFile(".bb/acceptance/KEY-1.md"), true);
  assert.equal(isTestFile("custom/acc/KEY-1.md", "custom/acc"), true);
  assert.equal(isTestFile("custom/acc/KEY-1.md"), false);
  assert.equal(isTestFile("tests/unit.test.ts"), true);
  assert.equal(isTestFile("src/feature.ts"), false);
});

test("route-limits: checkRouteLimits excludes .bb/acceptance and custom acceptanceDir from protected paths", async () => {
  const { dir, cmd } = makeGitRepo();
  const run = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });

  // Initial commit
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  mkdirSync(join(dir, ".bb/acceptance"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/spec.md"), "# Spec\n");
  writeFileSync(join(dir, "src/index.ts"), "export const a = 1;\n");
  run(["add", "."]);
  run(["commit", "-m", "initial"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  // Commit touching .bb/acceptance/KEY-1.md and src/index.ts
  writeFileSync(join(dir, ".bb/acceptance/KEY-1.md"), "# Acceptance contract\n");
  writeFileSync(join(dir, "src/index.ts"), "export const a = 2;\n");
  run(["add", "."]);
  run(["commit", "-m", "fix with .bb/acceptance"]);
  const headSha = run(["rev-parse", "HEAD"]).trim();

  const taskRow = {
    task_key: "KEY-1",
    route: "fix",
    acceptance_sha: baseSha,
    base_sha: baseSha,
  } as unknown as TaskQueueRow;

  const res = await checkRouteLimits(
    { cmd, repoRoot: dir },
    taskRow,
    headSha,
  );
  assert.equal(res.violated, false, "Should not violate protected paths when touching .bb/acceptance");

  const resBbProtected = await checkRouteLimits(
    { cmd, repoRoot: dir },
    taskRow,
    headSha,
    { specPaths: [".bb/**", "docs/specs/**"] },
  );
  assert.equal(
    resBbProtected.violated,
    false,
    ".bb/acceptance/KEY-1.md stays excluded from touchedProtected even when .bb/** is protected",
  );

  // Now create a commit touching protected docs/specs/spec.md
  writeFileSync(join(dir, "docs/specs/spec.md"), "# Altered spec\n");
  run(["add", "."]);
  run(["commit", "-m", "touch protected spec"]);
  const violatedSha = run(["rev-parse", "HEAD"]).trim();

  const resViolated = await checkRouteLimits(
    { cmd, repoRoot: dir },
    taskRow,
    violatedSha,
  );
  assert.equal(resViolated.violated, true, "Should violate route limits when touching protected docs/specs/spec.md");
  assert.ok(resViolated.reason?.includes("route-violation"));

  // Now test custom acceptanceDir
  mkdirSync(join(dir, "custom/acc"), { recursive: true });
  writeFileSync(join(dir, "custom/acc/KEY-1.md"), "# Custom acceptance\n");
  run(["add", "."]);
  run(["commit", "-m", "custom acceptance"]);
  const customSha = run(["rev-parse", "HEAD"]).trim();

  const resCustom = await checkRouteLimits(
    { cmd, repoRoot: dir },
    taskRow,
    customSha,
    { specPaths: ["custom/**"] },
    "custom/acc",
  );
  assert.equal(resCustom.violated, false, "Should not violate protected paths when matching custom acceptanceDir");
});

// ── 5. releaseAuditor i18n calibration ─────────────────────────────────

test("i18n: role.body.releaseAuditor in RU contains calibration rules", () => {
  const ruPrompt = RU["role.body.releaseAuditor"];
  assert.ok(ruPrompt);
  assert.ok(ruPrompt.includes("Калибровка проверки документации:"));
  assert.ok(ruPrompt.includes("проверяй фактическое смысловое соответствие"));
  assert.ok(ruPrompt.includes("docsMap"));
  assert.ok(ruPrompt.includes("НЕ выдавай REJECT из-за мелких сдвигов номеров строк"));
  assert.ok(ruPrompt.includes("PLAN.md, INDEX.md"));
});

test("i18n: role.body.releaseAuditor in EN contains calibration rules", () => {
  const enPrompt = EN["role.body.releaseAuditor"];
  assert.ok(enPrompt);
  assert.ok(enPrompt.includes("Documentation check calibration:"));
  assert.ok(enPrompt.includes("verify actual semantic consistency"));
  assert.ok(enPrompt.includes("docsMap"));
  assert.ok(enPrompt.includes("do NOT issue REJECT for minor line number shifts"));
  assert.ok(enPrompt.includes("PLAN.md, INDEX.md"));
});

// ── 6. runEnqueue repository-based acceptanceDir resolution ────────────

function seedOwnerGateFixTask(
  store: DelegationStore,
  taskKey: string,
  projectId: string,
): void {
  store.insertTask({
    taskKey,
    projectId,
    coordinatorThreadId: "coordinator-thread",
    route: "fix",
    level: "simple",
    priority: 10,
    confirmationMode: "manual",
  });
  store.transitionTask({
    taskKey,
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "test",
    reason: "enter owner gate",
  });
  store.updateTask(taskKey, {
    branch: `bb/${taskKey.toLowerCase()}`,
    payload: JSON.stringify({ gate_stage: "pre_code" }),
  });
}

function fakeAcceptanceCommitCmd(): {
  cmd: CmdRunner;
  calls: { cmd: string; args: string[] }[];
} {
  const calls: { cmd: string; args: string[] }[] = [];
  const parentSha = "1".repeat(40);
  return {
    calls,
    cmd: {
      run: async (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        if (cmd === "git" && args[0] === "hash-object") {
          return { exitCode: 0, stdout: "2".repeat(40), stderr: "" };
        }
        if (cmd === "git" && args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return { exitCode: 0, stdout: parentSha, stderr: "" };
        }
        if (cmd === "git" && args[0] === "rev-parse" && args[1]?.includes(":")) {
          return { exitCode: 1, stdout: "", stderr: "path not in parent" };
        }
        if (cmd === "git" && args[0] === "write-tree") {
          return { exitCode: 0, stdout: "3".repeat(40), stderr: "" };
        }
        if (cmd === "git" && args[0] === "commit-tree") {
          return { exitCode: 0, stdout: "4".repeat(40), stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  };
}

function projectWithAcceptanceDir(acceptanceDir: string): ResolvedProject {
  return { acceptanceDir } as ResolvedProject;
}

async function runOwnerAcceptanceUpdate(params: {
  store: DelegationStore;
  taskKey: string;
  repoRoot: string;
  resolveProject?: (projectId: string) => ResolvedProject | null;
  resolveProjectForRepo?: (
    repoRoot: string,
    delegationProjectId?: string | null,
  ) => Promise<ResolvedProject | null> | ResolvedProject | null;
}): Promise<{ calls: { cmd: string; args: string[] }[] }> {
  const { cmd, calls } = fakeAcceptanceCommitCmd();
  await runEnqueue(
    { taskKey: params.taskKey, acceptance: "updated acceptance contract" },
    {
      store: params.store,
      ctx: {} as any,
      workGraphMode: "strict",
      confirmedProject: {
        status: "unlinked",
        taskKey: params.taskKey,
        trackerProjectIds: [],
        attempts: 1,
        elapsedMs: 1,
      },
      cmd,
      repoRoot: params.repoRoot,
      mergeBaseBranch: "main",
      resolveProject: params.resolveProject,
      resolveProjectForRepo: params.resolveProjectForRepo,
      runTddCheck: async () => ({
        ok: true,
        failedAsExpected: true,
        outcome: "red_confirmed",
      }),
    },
  );
  return { calls };
}

test("runEnqueue --acceptance commits the contract into custom acceptanceDir resolved for the repository", async () => {
  const store = makeTestStore();
  seedOwnerGateFixTask(store, "PLUG-456", "repository-project");

  const repoResolution: { repoRoot?: string; delegationProjectId?: string | null } = {};
  const { calls } = await runOwnerAcceptanceUpdate({
    store,
    taskKey: "PLUG-456",
    repoRoot: "/repo/project",
    resolveProjectForRepo: (repoRoot, delegationProjectId) => {
      repoResolution.repoRoot = repoRoot;
      repoResolution.delegationProjectId = delegationProjectId;
      return projectWithAcceptanceDir(".bb/acceptance");
    },
  });

  assert.equal(repoResolution.repoRoot, "/repo/project");
  assert.equal(repoResolution.delegationProjectId, "repository-project");
  const updateIndex = calls.find((c) => c.cmd === "git" && c.args[0] === "update-index");
  assert.ok(updateIndex, "commitAcceptanceContract must update the git index");
  assert.equal(updateIndex.args[5], ".bb/acceptance/PLUG-456.md");
  assert.equal(
    calls.some((c) => c.args.includes("docs/specs/acceptance/PLUG-456.md")),
    false,
    "contract must not be written to the default docs/specs/acceptance path",
  );
});

test("runEnqueue resolves acceptanceDir by repository settings project, not the parent delegation project", async () => {
  const store = makeTestStore();
  seedOwnerGateFixTask(store, "PLUG-457", "parent-project");

  let directResolutionCalls = 0;
  const { calls } = await runOwnerAcceptanceUpdate({
    store,
    taskKey: "PLUG-457",
    repoRoot: "/repo/nested",
    resolveProject: () => {
      directResolutionCalls++;
      return projectWithAcceptanceDir("docs/specs/acceptance");
    },
    resolveProjectForRepo: (repoRoot, delegationProjectId) => {
      assert.equal(repoRoot, "/repo/nested");
      assert.equal(delegationProjectId, "parent-project");
      return projectWithAcceptanceDir(".bb/acceptance");
    },
  });

  const updateIndex = calls.find((c) => c.cmd === "git" && c.args[0] === "update-index");
  assert.ok(updateIndex, "commitAcceptanceContract must update the git index");
  assert.equal(updateIndex.args[5], ".bb/acceptance/PLUG-457.md");
  assert.equal(
    directResolutionCalls,
    0,
    "repository resolver is authoritative; task.project_id lookup is only a fallback without it",
  );
});


test("runEnqueue falls back to task.project_id resolution when no repository resolver is available", async () => {
  const store = makeTestStore();
  seedOwnerGateFixTask(store, "PLUG-458", "direct-project");

  let directResolutionCalls = 0;
  const { calls } = await runOwnerAcceptanceUpdate({
    store,
    taskKey: "PLUG-458",
    repoRoot: "/repo/project",
    resolveProject: (projectId) => {
      directResolutionCalls++;
      assert.equal(projectId, "direct-project");
      return projectWithAcceptanceDir(".bb/acceptance");
    },
  });

  assert.equal(directResolutionCalls, 1);
  const updateIndex = calls.find((c) => c.cmd === "git" && c.args[0] === "update-index");
  assert.ok(updateIndex, "commitAcceptanceContract must update the git index");
  assert.equal(updateIndex.args[5], ".bb/acceptance/PLUG-458.md");
});
