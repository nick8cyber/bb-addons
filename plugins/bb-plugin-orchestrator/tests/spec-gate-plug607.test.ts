/**
 * PLUG-607 (orchestrator r34.89 §57.2, §57.6): the pre-code gate when the target
 * branch moved ahead after the accepted spec was merged with it once.
 * Synthetic fixtures only (DEMO-1/DEMO-2, docs/specs/sample-feature.md).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  computeSpecContractDrift,
  resolveGateTargetBase,
  verifyReleaseDocumentAtPublishedSha,
  verifySpecBeforeCodeGate,
} from "../src/spec-gate.js";

const DOC = "docs/specs/sample-feature.md";
const cmd = createCmd();

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content, "utf8");
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--allow-empty", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function initRepo(): string {
  const repo = makeTempDir("plug607-gate-");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Demo Dev"]);
  git(repo, ["config", "user.email", "dev@example.test"]);
  return repo;
}

const doc = (revision: string, sections = "") =>
  `---\ntitle: Sample Feature\nupdated: 2026-12-01\nrevision: ${revision}\n---\n\n## 1. Intro\n\nLine one.\n\n## 2. Rules\n\nRule a.\n${sections}`;
const TASK_SECTION = "\n## 3. Task part\n\nAccepted rule of DEMO-1.\n";
const BASE = doc("1.3 (r1.3 / DEMO-0)");
const SPEC = doc("1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", TASK_SECTION);
const TARGET_1 = doc("1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)");
const TARGET_2 = doc("1.5 (r1.5 / DEMO-3; предыдущая — r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)");
const MERGED_1 = doc(
  "1.5 (r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
  TASK_SECTION,
);

const publishMain = (repo: string) =>
  git(repo, ["update-ref", "refs/remotes/origin/main", "main"]);

/** Merges main into the task branch; the document gets exactly `text`. */
function mergeMain(repo: string, text: string): string {
  git(repo, ["checkout", "-q", "task"]);
  spawnSync("git", ["merge", "-q", "--no-commit", "--no-ff", "main"], { cwd: repo });
  return commit(repo, { [DOC]: text }, "merge main");
}

interface Scene {
  repo: string;
  baseSha: string;
  specSha: string;
  /** Tip of main the task branch has merged. */
  mergedMain: string;
  /** Task branch tip. */
  tip: string;
}

/** Accepted spec → main merged once with `text` → main moved ahead again. */
function targetAhead(text = MERGED_1): Scene {
  const repo = initRepo();
  const baseSha = commit(repo, { [DOC]: BASE }, "base");
  git(repo, ["checkout", "-q", "-b", "task"]);
  const specSha = commit(repo, { [DOC]: SPEC }, "spec (DEMO-1)");
  git(repo, ["checkout", "-q", "main"]);
  const mergedMain = commit(repo, { [DOC]: TARGET_1 }, "DEMO-2");
  const tip = mergeMain(repo, text);
  git(repo, ["checkout", "-q", "main"]);
  commit(repo, { [DOC]: TARGET_2, "src/other.ts": "export {};\n" }, "DEMO-3");
  publishMain(repo);
  return { repo, baseSha, specSha, mergedMain, tip };
}

interface GateOptions {
  kind?: "behavior_change" | "bugfix";
  specSection?: string;
  readOnly?: boolean;
  cmd?: CmdRunner;
  log?: string[];
}

function runGate(
  scene: Pick<Scene, "repo" | "baseSha" | "specSha" | "tip">,
  opts: GateOptions = {},
): Promise<unknown> {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const kind = opts.kind ?? "behavior_change";
  store.insertTask({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    route: kind === "bugfix" ? "fix" : "feature",
    level: "medium",
    confirmationMode: "auto",
  });
  store.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind,
    specPath: DOC,
    specSha: scene.specSha,
    specSection: opts.specSection,
    approvalId: `appr:proj-demo:DEMO-1:${scene.specSha}:1`,
    preparedBaseSha: scene.baseSha,
  });
  return verifySpecBeforeCodeGate({
    taskKey: "DEMO-1",
    role: "executor",
    level: "medium",
    store,
    cmd: opts.cmd ?? cmd,
    repoRoot: scene.repo,
    baseSha: scene.tip,
    workGraphMode: "strict",
    approvalMode: "auto",
    readOnly: opts.readOnly,
    log: { info: (m) => opts.log?.push(m) },
  });
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof OrchestratorError, "expected a refusal");
  assert.equal(err.code, "spec-gate-violation");
  return err.message;
}

test("R1: the gate passes when main moved ahead of an already merged part", async () => {
  const scene = targetAhead();
  const log: string[] = [];
  await runGate(scene, { log });
  assert.deepEqual(
    log.filter((line) => line.includes("three-way gate")),
    [`orchestrator: three-way gate DEMO-1: target ahead, base ${scene.mergedMain.slice(0, 7)}`],
  );
  const silent: string[] = [];
  await runGate(scene, { log: silent, readOnly: true });
  assert.deepEqual(silent, []);
});

test("R2: a bugfix with a section, and a spec main already has, pass too", async () => {
  // The accepted spec was published, then other tasks moved main twice.
  const repo = initRepo();
  const baseSha = commit(repo, { [DOC]: BASE }, "base");
  const specSha = commit(repo, { [DOC]: SPEC }, "spec (DEMO-1)");
  git(repo, ["branch", "task"]);
  const next = SPEC.replace("revision: 1.4 (", "revision: 1.5 (r1.5 / DEMO-2; предыдущая — ");
  commit(repo, { [DOC]: next }, "DEMO-2");
  const tip = mergeMain(repo, next);
  git(repo, ["checkout", "-q", "main"]);
  commit(repo, { [DOC]: next.replace("Line one.", "Line one of DEMO-3.") }, "DEMO-3");
  publishMain(repo);
  const scene = { repo, baseSha, specSha, tip };
  await runGate(scene);
  await runGate(scene, { kind: "bugfix", specSection: "3. Task part" });
  await runGate(targetAhead(), { kind: "bugfix", specSection: "3. Task part" });
});

test("R3: main that was never merged after acceptance does not matter", async () => {
  const repo = initRepo();
  const baseSha = commit(repo, { [DOC]: BASE }, "base");
  git(repo, ["checkout", "-q", "-b", "task"]);
  const specSha = commit(repo, { [DOC]: SPEC }, "spec (DEMO-1)");
  const tip = commit(repo, { "src/own.ts": "export {};\n" }, "code");
  git(repo, ["checkout", "-q", "main"]);
  commit(repo, { [DOC]: TARGET_1 }, "DEMO-2");
  publishMain(repo);
  const log: string[] = [];
  await runGate({ repo, baseSha, specSha, tip }, { log });
  assert.deepEqual(log, []);
});

test("R4/R5: a foreign line and a dropped task record are refused with the reason", async () => {
  const foreign = await refusal(runGate(targetAhead(MERGED_1.replace("Rule a.", "Rule a, changed."))));
  assert.match(foreign, /unexplained-clean-region/);
  // only the target's header survived the merge
  const lost = await refusal(
    runGate(
      targetAhead(
        doc("1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)", TASK_SECTION),
      ),
    ),
  );
  assert.match(lost, /unexplained-conflict-hunk/);
  assert.match(await refusal(runGate(targetAhead(TARGET_1))), /task-changes-dropped/);
});

test("R6: without a single merged part the gate compares bytes as before", async () => {
  const strict = /была изменена по сравнению|изменены документы/;

  const noRef = targetAhead();
  git(noRef.repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
  const noRefText = await refusal(runGate(noRef));
  assert.match(noRefText, strict);
  assert.doesNotMatch(noRefText, /unexplained|remote-base/);

  const unrelated = targetAhead();
  git(unrelated.repo, ["checkout", "-q", "--orphan", "alien"]);
  commit(unrelated.repo, { [DOC]: TARGET_2 }, "alien");
  git(unrelated.repo, ["update-ref", "refs/remotes/origin/main", "alien"]);
  const log: string[] = [];
  assert.match(await refusal(runGate(unrelated, { log })), strict);
  assert.ok(log.includes("orchestrator: three-way gate DEMO-1: strict (merge-bases: 0)"));

  // main merged the task branch while the task branch merged main
  const crossed = targetAhead();
  git(crossed.repo, ["checkout", "-q", "-B", "main", crossed.mergedMain]);
  spawnSync("git", ["merge", "-q", "--no-commit", crossed.specSha], { cwd: crossed.repo });
  commit(crossed.repo, { [DOC]: MERGED_1.replace("DEMO-1", "DEMO-1a") }, "crossed");
  publishMain(crossed.repo);
  const crossedLog: string[] = [];
  assert.match(await refusal(runGate(crossed, { log: crossedLog })), strict);
  assert.ok(crossedLog.includes("orchestrator: three-way gate DEMO-1: strict (merge-bases: 2)"));

  for (const broken of [{ timedOut: true }, { signal: "SIGKILL" as const }, { spawnError: "EAGAIN" }]) {
    const failing: CmdRunner = {
      run: (file, args, o) =>
        args[0] === "merge-base" && args[1] === "--all"
          ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "", ...broken })
          : cmd.run(file, args, o),
    };
    const lines: string[] = [];
    assert.match(await refusal(runGate(targetAhead(), { cmd: failing, log: lines })), strict);
    assert.deepEqual(lines, []);
  }
});

test("§57.2 п.1: every row of the table", async () => {
  const scene = targetAhead();
  const base = (checkedSha: string, targetRef = "refs/remotes/origin/main") =>
    resolveGateTargetBase({ cmd, cwd: scene.repo, targetRef, checkedSha });
  const tip = git(scene.repo, ["rev-parse", "main"]);
  assert.deepEqual(await base(tip), { kind: "tip", sha: tip });
  assert.deepEqual(await base(scene.tip), { kind: "merged-part", sha: scene.mergedMain });
  assert.deepEqual(await base(scene.tip, "refs/remotes/origin/none"), { kind: "unavailable" });
});

test("R7: the release documents gate still wants the whole target merged", async () => {
  const scene = targetAhead();
  const res = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: scene.repo,
    docPath: DOC,
    docKind: "spec",
    contractKind: "behavior_change",
    specSha: scene.specSha,
    publishedSha: scene.tip,
    remoteBaseSha: git(scene.repo, ["rev-parse", "main"]),
    allPeerPaths: [DOC],
  });
  assert.equal(res.ok, false);
  assert.equal(!res.ok && res.reason, "remote-base-not-ancestor");
});

test("§57.6: contract drift for every place of the accepted revision", async () => {
  const other = "docs/specs/other-feature.md";
  const repo = initRepo();
  const root = commit(repo, { [DOC]: BASE, [other]: "# Other\n" }, "base");
  git(repo, ["checkout", "-q", "-b", "task"]);
  const accepted = commit(repo, { [DOC]: SPEC }, "spec (DEMO-1)");
  git(repo, ["checkout", "-q", "main"]);
  const range0 = commit(repo, { [other]: "# Other, changed by DEMO-2\n" }, "DEMO-2");
  publishMain(repo);
  git(repo, ["checkout", "-q", "task"]);
  git(repo, ["merge", "-q", "--no-edit", "main"]);
  const head = commit(repo, { [DOC]: SPEC.replace("Accepted rule", "New rule") }, "spec 2");

  const calls: string[][] = [];
  const spy: CmdRunner = {
    run: (file, args, o) => {
      calls.push(args);
      return cmd.run(file, args, o);
    },
  };
  const drift = (contractSha: string, baseSha: string, specPath: string | null, runner = spy) =>
    computeSpecContractDrift(runner, repo, {
      contractSha,
      baseSha,
      headSha: head,
      specPath,
      targetBranch: "main",
    });

  assert.deepEqual(await drift(accepted, accepted, DOC), {
    ok: true, contractBaseSha: accepted, paths: [],
  });
  assert.deepEqual(await drift(root, range0, DOC), {
    ok: true, contractBaseSha: root, paths: [other],
  });
  // not in the base, but in the head: only contract documents outside the range
  assert.deepEqual(await drift(accepted, range0, `${DOC},${other}`), {
    ok: true, contractBaseSha: accepted, paths: [other],
  });
  calls.length = 0;
  assert.deepEqual(await drift(accepted, range0, null), {
    ok: true, contractBaseSha: accepted, paths: [],
  });
  assert.equal(calls.some((args) => args[0] === "diff"), false);

  git(repo, ["checkout", "-q", "-b", "side", root]);
  const side = commit(repo, { [DOC]: TARGET_1 }, "side");
  assert.deepEqual(await drift(side, range0, DOC), { ok: true, paths: [] });
  assert.deepEqual(await drift("0".repeat(40), range0, DOC), { ok: false, reason: "git-error" });
});
