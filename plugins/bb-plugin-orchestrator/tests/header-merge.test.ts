/**
 * PLUG-607 (orchestrator r34.89 §57.3, §57.5): merging the document header when
 * the target branch moved ahead, and `bb orchestrator resolve-header`.
 * Synthetic fixtures only (DEMO-1/DEMO-2, docs/specs/sample-feature.md).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import {
  resolveHeaderConflicts,
  runResolveHeader,
  type HeaderMergeReason,
  type ResolveHeaderDeps,
} from "../src/header-merge.js";
import { verifyReleaseDocumentAtPublishedSha } from "../src/spec-gate.js";

const DOC = "docs/specs/sample-feature.md";
const cmd = createCmd();

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function write(repo: string, path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content, "utf8");
}

function commit(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, content] of Object.entries(files)) write(repo, path, content);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function initRepo(): string {
  const repo = makeTempDir("plug607-hdr-");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Demo Dev"]);
  git(repo, ["config", "user.email", "dev@example.test"]);
  return repo;
}

const header = (revision: string, updated = "2026-12-01", title = "Sample Feature") =>
  `---\ntitle: ${title}\nstatus: approved\nupdated: ${updated}\nrevision: ${revision}\n---\n\n# Sample Feature\n\n`;
const BODY = "## 1. Intro\n\nLine one.\nr1.4 is mentioned in the base.\n\n## 2. Rules\n\nRule a.\nRule b.\n";
const BASE_REV = "1.3 (r1.3 / DEMO-0)";
const TASK_SECTION = "\n## 3. Task part (r1.4 / DEMO-1)\n\nAdded in r1.4 of the task.\n";

interface Sides {
  base: string;
  spec: string;
  target: string;
}

const merge = (sides: Sides, allowBodyConflicts?: { spec: string; base: string; target: string }) =>
  resolveHeaderConflicts({
    cmd,
    cwd: process.cwd(),
    baseText: sides.base,
    specText: sides.spec,
    targetText: sides.target,
    allowBodyConflicts,
  });

/** The merged text is what the release documents gate accepts against S1. */
async function assertGateAccepts(sides: Sides, text: string): Promise<void> {
  const repo = initRepo();
  commit(repo, { [DOC]: sides.base }, "base");
  git(repo, ["checkout", "-q", "-b", "task"]);
  const specSha = commit(repo, { [DOC]: sides.spec }, "spec");
  git(repo, ["checkout", "-q", "main"]);
  const targetSha = commit(repo, { [DOC]: sides.target }, "target");
  git(repo, ["checkout", "-q", "task"]);
  spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd: repo });
  const publishedSha = commit(repo, { [DOC]: text }, "merge");
  await assertPublished(repo, specSha, targetSha, publishedSha);
}

async function assertPublished(
  repo: string,
  specSha: string,
  remoteBaseSha: string,
  publishedSha: string,
): Promise<void> {
  const res = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: DOC,
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths: [DOC],
  });
  assert.deepEqual(res, { ok: true, mode: "resolved-conflicts" });
}

async function merged(sides: Sides): Promise<string> {
  const res = await merge(sides);
  assert.ok(res.ok, `refused: ${res.ok ? "" : res.reason}`);
  assert.equal(res.bodyConflicts, 0);
  await assertGateAccepts(sides, res.text);
  return res.text;
}

const revisionLine = (text: string) => text.split("\n").find((l) => l.startsWith("revision:"));
const updatedLine = (text: string) => text.split("\n").find((l) => l.startsWith("updated:"));

const record = (rev: string, key: string) => `${rev} (r${rev} / ${key}; предыдущая — r1.3 / DEMO-0)`;
const sides = (specRev: string, targetRev: string): Sides => ({
  base: header(BASE_REV) + BODY,
  spec: header(record(specRev, "DEMO-1"), "2026-12-02") + BODY,
  target: header(record(targetRev, "DEMO-2"), "2026-12-03") + BODY,
});

// ── §57.3 ──────────────────────────────────────────────────────────────

test("R8/R9: a taken or lower number becomes the target's plus one, a higher one stays", async () => {
  for (const [specRev, targetRev, expected] of [
    ["1.4", "1.4", "1.5"],
    ["1.4", "1.6", "1.7"],
    ["1.8", "1.4", "1.8"],
    ["1.9", "1.9", "1.10"],
    ["1.10", "1.9", "1.10"],
  ] as const) {
    const text = await merged(sides(specRev, targetRev));
    assert.equal(
      revisionLine(text),
      `revision: ${expected} (r${expected} / DEMO-1; предыдущая — r${targetRev} / DEMO-2; предыдущая — r1.3 / DEMO-0)`,
    );
  }
});

test("R10: the number changes only in the task's own lines", async () => {
  const s = sides("1.4", "1.4");
  s.spec += TASK_SECTION;
  s.target = s.target.replace("Line one.", "Line one, r1.4 of DEMO-2.");
  const text = await merged(s);
  assert.ok(text.includes("## 3. Task part (r1.5 / DEMO-1)"));
  assert.ok(text.includes("Added in r1.5 of the task."));
  assert.ok(text.includes("r1.4 is mentioned in the base."));
  assert.ok(text.includes("Line one, r1.4 of DEMO-2."));
});

test("the later date wins whichever side has it, even without a revision conflict", async () => {
  assert.equal(updatedLine(await merged(sides("1.4", "1.4"))), "updated: 2026-12-03");
  const later = sides("1.4", "1.4");
  later.spec = later.spec.replace("2026-12-02", "2026-12-09");
  assert.equal(updatedLine(await merged(later)), "updated: 2026-12-09");
  // The target moved only the date: the task keeps its number.
  const dateOnly = sides("1.4", "1.4");
  dateOnly.target = header(BASE_REV, "2026-12-08") + BODY;
  const text = await merged(dateOnly);
  assert.equal(updatedLine(text), "updated: 2026-12-08");
  assert.equal(revisionLine(text), `revision: ${record("1.4", "DEMO-1")}`);
});

test("quotes around the value are kept; a base without a record gets one with both", async () => {
  const quoted = sides("1.4", "1.4");
  for (const key of ["base", "spec", "target"] as const) {
    quoted[key] = quoted[key].replace(/^revision: (.*)$/m, 'revision: "$1"');
  }
  assert.equal(
    revisionLine(await merged(quoted)),
    'revision: "1.5 (r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)"',
  );
  assert.equal(
    revisionLine(
      await merged({
        base: header("1.3") + BODY,
        spec: header("1.4 (r1.4 / DEMO-1)") + BODY,
        target: header("1.4 (r1.4 / DEMO-2)") + BODY,
      }),
    ),
    "revision: 1.5 (r1.5 / DEMO-1; r1.4 / DEMO-2)",
  );
});

test("a task that kept the base number takes the target's one without renumbering", async () => {
  const text = await merged({
    base: header(BASE_REV) + BODY,
    spec: header("1.3 (r1.3a / DEMO-1; r1.3 / DEMO-0)") + BODY,
    target: header("1.4 (r1.4 / DEMO-2; r1.3 / DEMO-0)") + BODY,
  });
  assert.equal(revisionLine(text), "revision: 1.4 (r1.3a / DEMO-1; r1.4 / DEMO-2; r1.3 / DEMO-0)");
});

test("the preamble status line is merged by the same rules", async () => {
  const status = (rev: string, note: string) =>
    `# Sample Feature\n\n> Ревизия ${rev} (${note}r1.3 / DEMO-0)\n\n${BODY}`;
  const text = await merged({
    base: status("1.3", ""),
    spec: status("1.4", "r1.4 / DEMO-1; предыдущая — "),
    target: status("1.4", "r1.4 / DEMO-2; предыдущая — "),
  });
  assert.ok(
    text.includes(
      "> Ревизия 1.5 (r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)\n",
    ),
  );
});

test("CRLF documents keep their line endings", async () => {
  const s = sides("1.4", "1.4");
  for (const key of ["base", "spec", "target"] as const) s[key] = s[key].replace(/\n/g, "\r\n");
  const text = await merged(s);
  assert.equal(text.replace(/\r\n/g, "").includes("\n"), false);
});

test("R11: a second merge on top of the first one passes the gate, old notes included", async () => {
  for (const note of ["", "сведено с r1.2; "]) {
    const repo = initRepo();
    const base = header(BASE_REV) + BODY;
    const own = (rev: string) => `r${rev} / DEMO-1; ${note}предыдущая — `;
    commit(repo, { [DOC]: base }, "base");
    git(repo, ["checkout", "-q", "-b", "task"]);
    const spec = header(`1.4 (${own("1.4")}r1.3 / DEMO-0)`, "2026-12-02") + BODY + TASK_SECTION;
    const specSha = commit(repo, { [DOC]: spec }, "spec");

    git(repo, ["checkout", "-q", "main"]);
    const target1 = header(record("1.4", "DEMO-2"), "2026-12-03") + BODY;
    commit(repo, { [DOC]: target1 }, "target 1");
    const first = await merge({ base, spec, target: target1 });
    assert.ok(first.ok);
    git(repo, ["checkout", "-q", "task"]);
    spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd: repo });
    commit(repo, { [DOC]: first.text }, "merge 1");

    git(repo, ["checkout", "-q", "main"]);
    const target2 = target1
      .replace("revision: 1.4 (", "revision: 1.5 (r1.5 / DEMO-3; предыдущая — ")
      .replace("2026-12-03", "2026-12-04");
    const target2Sha = commit(repo, { [DOC]: target2 }, "target 2");
    const second = await merge({ base: target1, spec: first.text, target: target2 });
    assert.ok(second.ok);
    git(repo, ["checkout", "-q", "task"]);
    spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd: repo });
    const published = commit(repo, { [DOC]: second.text }, "merge 2");

    assert.equal(
      revisionLine(second.text),
      `revision: 1.6 (${own("1.6")}r1.5 / DEMO-3; предыдущая — r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)`,
    );
    assert.ok(second.text.includes("Added in r1.6 of the task."));
    await assertPublished(repo, specSha, target2Sha, published);
  }
});

test("R12: every doubt is a refusal", async () => {
  const cases: Array<[HeaderMergeReason, (s: Sides) => void]> = [
    // the task removed a part of the base record
    ["not-single-insert", (s) => { s.spec = header("1.4 (r1.4 / DEMO-1)", "2026-12-02") + BODY; }],
    ["revision-parts", (s) => { s.spec = s.spec.replaceAll("1.4", "1.4.1"); }],
    ["revision-format", (s) => { s.spec = s.spec.replace("revision: 1.4", "revision: next"); }],
    ["revision-format", (s) => { s.spec = s.spec.replaceAll("1.4", "1.04"); }],
    ["date-format", (s) => { s.spec = s.spec.replace("2026-12-02", "2 December"); }],
    ["quotes", (s) => { s.spec = s.spec.replace(/^revision: (.*)$/m, 'revision: "$1"'); }],
    ["body-conflict", (s) => {
      s.spec = s.spec.replace("title: Sample Feature", "title: Task");
      s.target = s.target.replace("title: Sample Feature", "title: Target");
    }],
    ["body-conflict", (s) => {
      s.spec = s.spec.replace("Rule b.", "Rule b of the task.");
      s.target = s.target.replace("Rule b.", "Rule b of the target.");
    }],
    ["different-places", (s) => {
      s.spec = header("1.4 (r1.4 / DEMO-1; r1.3 / DEMO-0)") + BODY;
      s.target = header("1.4 (r1.3 / DEMO-0; r1.4 / DEMO-2)") + BODY;
    }],
  ];
  for (const [reason, change] of cases) {
    const s = sides("1.4", "1.4");
    change(s);
    assert.deepEqual(await merge(s), { ok: false, reason }, reason);
  }
});

test("header lines that ask for different numbers are refused", async () => {
  const status = (rev: string) => `> Ревизия ${rev}\n\n`;
  const s = sides("1.4", "1.4");
  s.base = s.base.replace("## 1.", `${status("1.3 (r1.3 / DEMO-0)")}## 1.`);
  s.spec = s.spec.replace("## 1.", `${status("1.7 (r1.7 / DEMO-1; r1.3 / DEMO-0)")}## 1.`);
  s.target = s.target.replace("## 1.", `${status("1.5 (r1.5 / DEMO-2; r1.3 / DEMO-0)")}## 1.`);
  assert.deepEqual(await merge(s), { ok: false, reason: "revision-mismatch" });
});

// ── §57.5: the command ─────────────────────────────────────────────────

interface CopyOptions {
  specBody?: string;
  targetBody?: string;
  conflictStyle?: string;
  mergeRef?: string;
  extraConflict?: boolean;
}

/** A copy stopped on `git merge origin/main`. */
function stoppedMerge(opts: CopyOptions = {}): { repo: string; head: string } {
  const repo = initRepo();
  const s = sides("1.4", "1.4");
  commit(repo, { [DOC]: s.base, "src/code.ts": "export const a = 1;\n" }, "base");
  git(repo, ["checkout", "-q", "-b", "task"]);
  const extra = (value: number): Record<string, string> =>
    opts.extraConflict ? { "src/code.ts": `export const a = ${value};\n` } : {};
  const head = commit(repo, { [DOC]: s.spec + (opts.specBody ?? ""), ...extra(2) }, "task");
  git(repo, ["checkout", "-q", "main"]);
  commit(repo, { [DOC]: s.target + (opts.targetBody ?? ""), ...extra(3) }, "target");
  git(repo, ["update-ref", "refs/remotes/origin/main", "main"]);
  git(repo, ["checkout", "-q", "task"]);
  const res = spawnSync(
    "git",
    [
      ...(opts.conflictStyle ? ["-c", `merge.conflictStyle=${opts.conflictStyle}`] : []),
      "merge", "-m", "merge main", opts.mergeRef ?? "origin/main",
    ],
    { cwd: repo, encoding: "utf8" },
  );
  assert.equal(res.status, 1, res.stdout + res.stderr);
  return { repo, head };
}

const commandDeps = (repo: string, over: Partial<ResolveHeaderDeps> = {}): ResolveHeaderDeps => ({
  cmd,
  environment: async () => ({ path: repo, hostId: "host-demo" }),
  localHostId: () => "host-demo",
  targetBranch: () => "main",
  instanceId: "inst-demo",
  ...over,
});

const read = (repo: string, path = DOC) => readFileSync(join(repo, path), "utf8");
const unmerged = (repo: string) =>
  git(repo, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);

test("R18: a header-only conflict is merged and staged, the commit stays with the executor", async () => {
  for (const conflictStyle of [undefined, "diff3", "zdiff3"]) {
    const { repo, head } = stoppedMerge({ conflictStyle });
    const res = await runResolveHeader("thread-demo", commandDeps(repo));
    assert.deepEqual(res, {
      ok: true,
      resolved: [{ path: DOC, oldRev: "1.4", newRev: "1.5" }],
      remaining: [],
    });
    assert.ok(read(repo).includes("revision: 1.5 (r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-2;"));
    assert.deepEqual(unmerged(repo), []);
    assert.equal(git(repo, ["show", `:${DOC}`]), read(repo).trim());
    assert.equal(git(repo, ["rev-parse", "HEAD"]), head);
    assert.ok(existsSync(join(repo, ".git/MERGE_HEAD")));
    assert.equal(existsSync(join(repo, ".git/orchestrator-merge.lock")), false);
  }
});

test("R19: body conflicts keep their markers with the base version, the file is not staged", async () => {
  const { repo } = stoppedMerge({
    specBody: TASK_SECTION,
    targetBody: "\n## 3. Target part (r1.4 / DEMO-2)\n",
    extraConflict: true,
  });
  const res = await runResolveHeader("thread-demo", commandDeps(repo));
  assert.deepEqual(res.resolved, []);
  assert.deepEqual(
    res.remaining.map((f) => [f.path, f.headerResolved]).sort(),
    [[DOC, true], ["src/code.ts", false]],
  );
  const text = read(repo);
  assert.ok(text.startsWith("---\ntitle: Sample Feature\nstatus: approved\nupdated: 2026-12-03\nrevision: 1.5 ("));
  assert.match(text, /^<<<<<<< HEAD\n[\s\S]*\n\|\|\|\|\|\|\| base\n=======\n[\s\S]*\n>>>>>>> origin\/main$/m);
  // renumbered inside the task's side only
  assert.ok(text.includes("## 3. Task part (r1.5 / DEMO-1)"));
  assert.ok(text.includes("## 3. Target part (r1.4 / DEMO-2)"));
  assert.deepEqual(unmerged(repo).sort(), [DOC, "src/code.ts"]);
});

test("a header that cannot be merged stays in the list and does not stop the others", async () => {
  const repo = initRepo();
  const other = "docs/specs/other-feature.md";
  const s = sides("1.4", "1.4");
  const bad = { ...s, spec: s.spec.replace("2026-12-02", "soon") };
  commit(repo, { [DOC]: s.base, [other]: bad.base }, "base");
  git(repo, ["checkout", "-q", "-b", "task"]);
  commit(repo, { [DOC]: s.spec, [other]: bad.spec }, "task");
  git(repo, ["checkout", "-q", "main"]);
  commit(repo, { [DOC]: s.target, [other]: bad.target }, "target");
  git(repo, ["update-ref", "refs/remotes/origin/main", "main"]);
  git(repo, ["checkout", "-q", "task"]);
  spawnSync("git", ["merge", "origin/main"], { cwd: repo });
  const before = read(repo, other);
  const res = await runResolveHeader("thread-demo", commandDeps(repo));
  assert.deepEqual(res.resolved.map((f) => f.path), [DOC]);
  assert.deepEqual(res.remaining.map((f) => [f.path, f.headerResolved]), [[other, false]]);
  assert.match(res.remaining[0]!.reason, /ГГГГ-ММ-ДД/);
  assert.equal(read(repo, other), before);
});

test("the command works in a linked worktree", async () => {
  const { repo } = stoppedMerge();
  git(repo, ["merge", "--abort"]);
  git(repo, ["checkout", "-q", "main"]);
  const copy = join(makeTempDir("plug607-wt-"), "copy");
  git(repo, ["worktree", "add", "-q", copy, "task"]);
  spawnSync("git", ["merge", "origin/main"], { cwd: copy });
  const res = await runResolveHeader("thread-demo", commandDeps(copy));
  assert.deepEqual(res.resolved.map((f) => f.newRev), ["1.5"]);
});

test("R20: every refusal names its reason and changes nothing", async () => {
  const refused = async (repo: string, over: Partial<ResolveHeaderDeps>, reason: RegExp) => {
    const before = [read(repo), git(repo, ["status", "--porcelain"])];
    await assert.rejects(runResolveHeader("thread-demo", commandDeps(repo, over)), (e: unknown) => {
      assert.ok(e instanceof OrchestratorError);
      assert.equal(e.code, "header-merge-refused");
      assert.match(e.message, reason);
      return true;
    });
    assert.deepEqual([read(repo), git(repo, ["status", "--porcelain"])], before);
  };

  const { repo } = stoppedMerge();
  await refused(repo, { localHostId: () => "host-other" }, /другом хосте/);
  await refused(repo, { environment: async () => null }, /нет рабочей копии/);
  const lock = join(repo, ".git/orchestrator-merge.lock");
  writeFileSync(lock, "1\n");
  await refused(repo, {}, /занята замком/);
  assert.equal(readFileSync(lock, "utf8"), "1\n");
  rmSync(lock);

  writeFileSync(join(repo, DOC), read(repo).replace("Rule a.", "Rule a, edited."));
  await refused(repo, {}, /уже правили: docs\/specs\/sample-feature\.md/);

  // main has moved on locally; origin/main has not seen that commit
  const local = stoppedMerge();
  git(local.repo, ["update-ref", "refs/remotes/origin/main", "main~1"]);
  await refused(local.repo, {}, /не основная ветка/);

  const second = stoppedMerge();
  writeFileSync(
    join(second.repo, ".git/MERGE_HEAD"),
    `${git(second.repo, ["rev-parse", "main"])}\n${second.head}\n`,
  );
  await refused(second.repo, {}, /не один коммит/);

  const idle = stoppedMerge();
  git(idle.repo, ["merge", "--abort"]);
  await refused(idle.repo, {}, /незаконченного слияния нет/);
});

test("a second run does not touch what the first one left for the executor", async () => {
  const { repo } = stoppedMerge({ specBody: TASK_SECTION, targetBody: "\n## 3. Target part\n" });
  await runResolveHeader("thread-demo", commandDeps(repo));
  const after = read(repo);
  await assert.rejects(runResolveHeader("thread-demo", commandDeps(repo)), /уже правили/);
  assert.equal(read(repo), after);
});

test("the CLI runs the command in the caller thread's own copy", async () => {
  const { repo } = stoppedMerge();
  const environment = { id: "env_demo", path: repo, hostId: "host_demo" };
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("plug607-cli-"),
    settings: { language: "ru" },
    sdk: {
      threads: {
        get: async () => makeThreadResponse({ id: "thr_demo", environmentId: "env_demo" }),
      },
      system: { config: async () => ({ primaryHostId: "host_demo" }) },
    } as never,
  });
  await createPlugin(host.bb, {
    bbCli: {
      run: async (args) => ({
        exitCode: 0,
        stdout: args[0] === "environment" ? JSON.stringify(environment) : "",
        stderr: "",
      }),
    },
  });
  const outside = await host.harness.runCli(["resolve-header", "--json"], {});
  assert.notEqual(outside.exitCode, 0);
  const res = await host.harness.runCli(["resolve-header"], { threadId: "thr_demo" });
  assert.equal(res.exitCode, 0, res.stderr);
  assert.equal(res.stdout, `сведено: ${DOC} r1.4 -> r1.5\n`);
  const again = await host.harness.runCli(["resolve-header"], { threadId: "thr_demo" });
  assert.equal(again.stdout, "конфликтов нет\n");
});
