/**
 * PLUG-648, §64.7 п.6 (r34.96): what may run on the host — acceptance T60, T61
 * and the `--from` part of T59. The store, the history and the range checks
 * are real; launches, merges and graph runs go through their own entry points.
 */
import assert from "node:assert/strict";
import diagnosticsChannel from "node:diagnostics_channel";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { T_RU } from "../src/i18n/index.js";
import { runMerge } from "../src/merge.js";
import { pickRoute, parsePolicy } from "../src/policy.js";
import {
  attachPublicReview,
  publicAdmission,
  withPublicReview,
  type PublicReviewRange,
} from "../src/public-admission.js";
import { withPublicEgress, withPublicSha } from "../src/public-egress.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { executeChecks, runEnqueue, runRunQueue, runTddFailFirstVerification } from "../src/workgraph.js";
import { withExecutionMode } from "../src/zero-leak-gate.js";
import { createCmd } from "../src/cmd.js";
import { makeRecorder, makeRepo, writeFiles, type Files, type Repo } from "./helpers/public-round.js";
import { REVIEW_MASKED_CALL } from "./fixtures/leak-samples.js";

const COORD = "coord";
const STATIC = "acp-web-gemini";

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

function commit(repo: Repo, files: Files): string {
  writeFiles(repo.dir, files);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "work");
  return repo.git("rev-parse", "HEAD");
}

interface RowInput { task?: string; project?: string; status?: "done" | "failed" }

/** A finished public round that produced `sha`. */
function publicRow(store: DelegationStore, sha: string, { task = "DEMO-1", project = "proj-a", status = "done" }: RowInput = {}) {
  const guarded = withExecutionMode(
    withPublicEgress(null, { verdict: "clean", reasons: [], counts: {}, sha256: "x" }), "snapshot-sandbox",
  );
  const row = store.insert({
    taskKey: task, projectId: project, coordinatorThreadId: COORD, level: "simple", route: "guarded", preset: "p-guard",
    provider: "pi", round: 1, continueFrom: null, explicitRoute: false, noCode: false, attach: withPublicSha(guarded, sha),
  } as never);
  store.setStatusIf(row.id, "dispatching", "running");
  store.setStatusIf(row.id, "running", status);
  if (status === "done") store.setRoundResult(row.id, { envId: null, branch: "bb/x", sha, commits: 1, dirty: false });
  return store.get(row.id)!;
}

/** A finished code review with its pinned range. */
function review(
  store: DelegationStore,
  range: PublicReviewRange | null,
  verdict: { verdict: string; blockers: number | null; target?: "code" | "spec" } = { verdict: "OK", blockers: 0 },
  { task = "DEMO-1", project = "proj-a", provider = STATIC }: RowInput & { provider?: string } = {},
) {
  const row = store.insert({
    taskKey: task, projectId: project, coordinatorThreadId: COORD, level: "review", route: "studio", preset: "p-studio",
    provider, round: 1, continueFrom: range?.head ?? null, explicitRoute: false, noCode: true, attach: withPublicReview("{}", range),
  } as never);
  store.setStatusIf(row.id, "dispatching", "running");
  store.setStatusIf(row.id, "running", "done", { reviewVerdict: verdict } as never);
  return store.get(row.id)!;
}

const admitted = async (store: DelegationStore, repo: Repo, ref: string, projectId = "proj-a") =>
  (await publicAdmission({ store, repoRoot: repo.dir, ref, projectId })).admitted;

/** base — P1 — P2, both public. */
function publicChain() {
  const repo = makeRepo({ "src/a.ts": "a\n" });
  const store = makeStore();
  const p1 = commit(repo, { "src/a.ts": "b\n" });
  const p2 = commit(repo, { "src/b.ts": "c\n" });
  publicRow(store, p1);
  publicRow(store, p2);
  return { repo, store, p1, p2 };
}

test("T60: origin follows commits — name, alias, descendant, merge, any task and any status", async () => {
  const repo = makeRepo();
  const store = makeStore();
  const sha = commit(repo, { "src/app.ts": "2\n" });
  repo.git("branch", "bb/demo-1-public-1", sha);
  repo.git("branch", "harmless", sha);
  repo.git("tag", "v1", sha);
  const child = commit(repo, { "src/own.ts": "3\n" });
  repo.git("checkout", "-q", "-b", "side", repo.base);
  const trusted = commit(repo, { "src/other.ts": "4\n" });
  repo.git("merge", "-q", "--no-ff", "-m", "merge", child);
  const merged = repo.git("rev-parse", "HEAD");
  for (const ref of [sha, child, merged]) assert.equal(await admitted(store, repo, ref), true, "no public rounds at all");

  // The round failed after its commit was recorded, in a foreign task.
  publicRow(store, sha, { task: "OTHER-9", project: "proj-z", status: "failed" });
  for (const ref of [sha, sha.slice(0, 10), "bb/demo-1-public-1", "refs/heads/harmless", "v1", child, merged, "HEAD", "HEAD~1"]) {
    if (ref === "HEAD~1") { assert.equal(await admitted(store, repo, ref), true, "the first parent is trusted"); continue; }
    assert.equal(await admitted(store, repo, ref), false, ref);
  }
  for (const ref of [repo.base, trusted, "main~2"]) assert.equal(await admitted(store, repo, ref), true, ref);
  const state = await publicAdmission({ store, repoRoot: repo.dir, ref: child });
  assert.deepEqual(state, { admitted: false, sha: child, base: repo.base });
});

test("T60: an unreadable ref is refused only where public rounds could be behind it", async () => {
  const repo = makeRepo();
  const store = makeStore();
  assert.equal(await admitted(store, repo, "no-such"), true);
  const sha = "a".repeat(40);
  publicRow(store, sha);
  assert.equal(await admitted(store, repo, "no-such"), false, "the same project");
  assert.equal(await admitted(store, repo, "no-such", "proj-b"), true, "a project without public rounds");
  // Such a project keeps the names it launches from; its own rounds pin them.
  assert.deepEqual(await publicAdmission({ store, repoRoot: repo.dir, ref: "main", projectId: "proj-b" }), { admitted: true, sha: null });
  assert.deepEqual(await publicAdmission({ store, repoRoot: repo.dir, ref: "main", projectId: "proj-a" }), { admitted: true, sha: repo.base });
  assert.equal(await admitted(store, repo, sha, "proj-b"), false, "a recorded commit");
  assert.equal(await admitted(store, repo, "bb/x-public-3", "proj-b"), false, "a public branch name");
  assert.equal((await publicAdmission({ store, repoRoot: undefined, ref: sha })).admitted, false);
});

/** Break one loose object, so that Git cannot walk past it. */
function damage(repo: Repo, sha: string): void {
  const file = path.join(repo.dir, ".git", "objects", sha.slice(0, 2), sha.slice(2));
  chmodSync(file, 0o644);
  writeFileSync(file, "damaged");
}

/** Every Git call of this process, by subcommand, while `run` lasts. */
async function gitCalls(run: () => Promise<unknown>): Promise<string[]> {
  const started: { spawnargs?: string[] }[] = [];
  const onSpawn = (message: unknown) => void started.push((message as { process: object }).process);
  diagnosticsChannel.subscribe("child_process", onSpawn);
  try {
    await run();
  } finally {
    diagnosticsChannel.unsubscribe("child_process", onSpawn);
  }
  return started.map(({ spawnargs: args = [] }) =>
    ["rev-list", "rev-parse", "cat-file"].find((name) => args.includes(name)) ?? args.join(" "));
}

test("T60 a: without public rounds nobody asks for the repository, nor Git", async () => {
  const store = makeStore();
  let asked = 0;
  const repoRoot = async () => { asked += 1; return "/nowhere"; };
  const calls = await gitCalls(async () =>
    assert.deepEqual(await publicAdmission({ store, repoRoot, ref: "main", projectId: "proj-a" }), { admitted: true, sha: null }));
  assert.deepEqual([asked, calls], [0, []]);
  publicRow(store, "a".repeat(40));
  await publicAdmission({ store, repoRoot, ref: "main", projectId: "proj-b" });
  assert.equal(asked, 1, "asked once there is something to look for");
});

test("T60 b, c: a foreign project walks its history only with a known public object, and then must read it", async () => {
  const { repo, store, p1 } = publicChain();
  const child = commit(repo, { "src/own.ts": "1\n" });
  const ask = async (dir: string, ref: string) =>
    (await publicAdmission({ store, repoRoot: dir, ref, projectId: "proj-b" })).admitted;

  const clean = makeRepo();
  let calls = await gitCalls(async () => assert.equal(await ask(clean.dir, "main"), true));
  assert.deepEqual(calls, ["rev-parse", "cat-file"]);
  calls = await gitCalls(async () => assert.equal(await ask(repo.dir, repo.base), true));
  assert.ok(calls.includes("rev-list"), "a public object is here");

  damage(repo, p1);
  assert.equal(await ask(repo.dir, child), false, "the history cannot be read");
});

test("T60: a project cut after its public round is refused until it is whole again", async () => {
  const { repo, store } = publicChain();
  repo.git("checkout", "-q", "-b", "side", repo.base);
  const trusted = commit(repo, { "src/side.ts": "1\n" });
  assert.equal(await admitted(store, repo, trusted), true);
  writeFileSync(path.join(repo.dir, ".git", "shallow"), `${trusted}\n`);
  assert.equal(await admitted(store, repo, trusted), false);
  assert.equal(await admitted(store, repo, trusted, "proj-b"), false, "a foreign shallow project holding a public object is refused (§64.7 r34.97)");
});

test("T60: only an OK without blockers of a code review on the same SHA, task and project", async () => {
  const cases: [string, (range: PublicReviewRange, other: string) => Parameters<typeof review> extends [unknown, ...infer R] ? R : never, boolean][] = [
    ["OK", (range) => [range], true],
    ["CHANGES", (range) => [range, { verdict: "CHANGES", blockers: 1 }], false],
    ["OK with blockers", (range) => [range, { verdict: "OK", blockers: 1 }], false],
    ["OK, blockers unread", (range) => [range, { verdict: "OK", blockers: null }], false],
    ["spec review", (range) => [range, { verdict: "OK", blockers: 0, target: "spec" }], false],
    ["no pinned range", () => [null], false],
    ["another SHA", (range, other) => [{ ...range, head: other }], false],
    ["another task", (range) => [range, undefined, { task: "OTHER-2" }], false],
    ["another project", (range) => [range, undefined, { project: "proj-b" }], false],
    ["a provider that runs commands", (range) => [range, undefined, { provider: "claude-code" }], false],
  ];
  for (const [name, args, expected] of cases) {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    const store = makeStore();
    const sha = commit(repo, { "src/a.ts": "b\n" });
    const other = commit(repo, { "src/a.ts": "c\n" });
    publicRow(store, sha);
    review(store, ...args({ base: repo.base, head: sha }, other));
    assert.equal(await admitted(store, repo, sha), expected, name);
    assert.equal(await admitted(store, repo, other), expected, `${name}: a descendant`);
  }
});

test("T61 a: an admission lasts, a later CHANGES takes it back, a new public commit needs its own OK", async () => {
  const { repo, store, p1, p2 } = publicChain();
  const ok = review(store, { base: repo.base, head: p1 });
  assert.equal(await admitted(store, repo, p1), true);
  assert.deepEqual(await publicAdmission({ store, repoRoot: repo.dir, ref: p2 }), { admitted: false, sha: p2, base: p1 });
  // The journal is pruned with time; the admission is not.
  store.pruneEvents(Date.now() + 1_000);
  assert.equal(await admitted(store, repo, p1), true);
  assert.equal(attachPublicReview(store.get(ok.id)!.attach)?.admitted, true);
  review(store, { base: p1, head: p2 });
  assert.equal(await admitted(store, repo, p2), true);
  review(store, { base: repo.base, head: p1 }, { verdict: "CHANGES", blockers: 2 });
  assert.equal(await admitted(store, repo, p1), false);
});

test("T61 b: an OK over the whole range opens its head and what grows from it; a shorter range admits nothing", async () => {
  const whole = publicChain();
  review(whole.store, { base: whole.repo.base, head: whole.p1 }, { verdict: "CHANGES", blockers: 1 });
  assert.deepEqual(await publicAdmission({ store: whole.store, repoRoot: whole.repo.dir, ref: whole.p2 }),
    { admitted: false, sha: whole.p2, base: whole.repo.base });
  review(whole.store, { base: whole.repo.base, head: whole.p2 });
  assert.equal(await admitted(whole.store, whole.repo, whole.p2), true);
  const grown = commit(whole.repo, { "src/own.ts": "1\n" });
  assert.equal(await admitted(whole.store, whole.repo, grown), true, "a descendant");
  // The final diff no longer shows what the fix has removed.
  assert.equal(await admitted(whole.store, whole.repo, whole.p1), false, "the earlier public commit itself");
  whole.repo.git("checkout", "-q", "-b", "side", whole.p1);
  const aslant = commit(whole.repo, { "src/side.ts": "1\n" });
  assert.deepEqual(await publicAdmission({ store: whole.store, repoRoot: whole.repo.dir, ref: aslant }),
    { admitted: false, sha: aslant, base: whole.repo.base });
  whole.repo.git("merge", "-q", "--no-ff", "-m", "merge", grown);
  assert.equal(await admitted(whole.store, whole.repo, "HEAD"), true, "a merge grows from the reviewed head as well");
  review(whole.store, { base: whole.repo.base, head: whole.p1 });
  assert.equal(await admitted(whole.store, whole.repo, aslant), true, "its own OK");

  const short = publicChain();
  review(short.store, { base: short.p1, head: short.p2 });
  assert.equal(await admitted(short.store, short.repo, short.p2), false);
  assert.equal(await admitted(short.store, short.repo, short.p1), false);

  // A clean commit that the last admitted base does not descend from.
  const aside = publicChain();
  aside.repo.git("checkout", "-q", "-b", "side", aside.repo.base);
  const side = commit(aside.repo, { "src/side.ts": "s\n" });
  review(aside.store, { base: side, head: aside.p2 });
  assert.equal(await admitted(aside.store, aside.repo, aside.p2), false);

  // An earlier base shows the reviewer more than necessary: it is enough.
  const repo = makeRepo({ "src/a.ts": "a\n" });
  const own = commit(repo, { "src/own.ts": "1\n" });
  const sha = commit(repo, { "src/a.ts": "b\n" });
  const store = makeStore();
  publicRow(store, sha);
  assert.deepEqual(await publicAdmission({ store, repoRoot: repo.dir, ref: sha }), { admitted: false, sha, base: own });
  review(store, { base: repo.base, head: sha });
  assert.equal(await admitted(store, repo, sha), true);
});

test("T61 b: the next base is a commit that may be launched itself, not one an OK has only passed over", async () => {
  const { repo, store, p1, p2 } = publicChain();
  review(store, { base: repo.base, head: p2 });
  repo.git("checkout", "-q", "-b", "side", p1);
  const late = commit(repo, { "src/side.ts": "1\n" });
  // The tree of the later line comes first in the walk.
  const merged = repo.git("commit-tree", `${late}^{tree}`, "-p", p2, "-p", late, "-m", "merge");
  publicRow(store, merged);
  assert.deepEqual(await publicAdmission({ store, repoRoot: repo.dir, ref: merged }),
    { admitted: false, sha: merged, base: p2 }, `${late} stands on an unreviewed commit`);
});

test("T61 b: only the reviews of the same task and project have a say", async () => {
  const { repo, store, p2 } = publicChain();
  const range = { base: repo.base, head: p2 };
  const changes = { verdict: "CHANGES", blockers: 1 };
  review(store, range);
  review(store, range, changes, { task: "OTHER-2" });
  review(store, range, changes, { project: "proj-b" });
  assert.equal(await admitted(store, repo, p2), true);
  review(store, range, changes);
  assert.equal(await admitted(store, repo, p2), false);
});

test("T61 g: an OK over something the reviewer could not see does not admit", async () => {
  const cases: [string, Files, Files][] = [
    ["a path that is not shown", {}, { "dist/a.js": "x\n" }],
    ["a masked call", {}, { "src/a.ts": `${REVIEW_MASKED_CALL}\n` }],
    ["an invisible character", {}, { "src/a.ts": "a\u202Eb\n" }],
    ["a changed key", { "src/k.ts": "LIMIT-1\n" }, { "src/k.ts": "LIMIT-9999\n" }],
    ["a diff over the limit", {}, { "src/a.ts": `${"x".repeat(999)}\n`.repeat(1001) }],
  ];
  for (const [name, before, after] of cases) {
    const repo = makeRepo({ "src/a.ts": "a\n", ...before });
    const store = makeStore();
    const sha = commit(repo, after);
    publicRow(store, sha);
    review(store, { base: repo.base, head: sha });
    assert.equal(await admitted(store, repo, sha), false, name);
  }
});

// ── The entry points ────────────────────────────────────────────────

/** `createCmd` that remembers what it was asked to run. */
function countingCmd() {
  const real = createCmd();
  const calls: string[] = [];
  return {
    calls,
    cmd: { run: async (file: string, args: string[], opts?: never) => { calls.push([file, ...args].join(" ")); return real.run(file, args, opts); } } as never,
    started: () => calls.filter((line) => /worktree add|node |npm /.test(line)),
  };
}

/** `runMerge` in the copy `repo`; `touched` — Git calls that are not reads. */
function mergeHarness(repo: Repo, store: DelegationStore) {
  const touched: string[] = [];
  const { cmd } = countingCmd();
  const deps = {
    store, t: T_RU, isExecutorLevel: (level: string) => level === "simple", callerIsCoordinator: async () => true,
    environment: async () => ({ path: repo.dir }),
    git: async (dir: string, args: string[]) => {
      if (!["rev-parse", "symbolic-ref", "status", "check-ref-format"].includes(args[0]!)) touched.push(args.join(" "));
      return (cmd as { run: Function }).run("git", ["-C", dir, ...args]);
    },
    upstream: {
      projects: async () => [{ id: "proj-a", sources: [{ type: "local_path", hostId: "h", path: repo.dir }] }],
      localHostId: async () => "h",
      releaseConfig: () => ({ config: { version: 1, defaults: {}, projects: {} } }),
    },
  } as never;
  return { touched, call: (over: object) => runMerge({ ref: "DEMO-1", callerThreadId: COORD, ...over } as never, deps) };
}

/** A finished round of a trusted executor, task DEMO-5. */
function trustedRow(store: DelegationStore, sha: string) {
  const row = store.insert({
    taskKey: "DEMO-5", projectId: "proj-a", coordinatorThreadId: COORD, level: "simple", route: "trusted", preset: "p-trusted",
    provider: "claude-code", round: 1, continueFrom: null, explicitRoute: false, noCode: false, attach: null,
  } as never);
  store.setStatusIf(row.id, "dispatching", "running");
  store.setStatusIf(row.id, "running", "done");
  store.setRoundResult(row.id, { envId: null, branch: "bb/y", sha, commits: 1, dirty: false });
  return row.id;
}

test("T60: merge and merge --mark-merged refuse before the copy is touched", async () => {
  const { repo, store, p2 } = publicChain();
  repo.git("checkout", "-q", "-b", "coordinator", repo.base);
  const recorder = makeRecorder(repo.root);
  for (const hook of ["post-checkout", "pre-merge-commit", "post-merge", "commit-msg"]) {
    recorder.program(hook, path.join(repo.dir, ".git", "hooks"));
  }
  const { touched, call } = mergeHarness(repo, store);
  const expected = { code: "public-result-not-admitted" };
  await assert.rejects(call({}), expected);
  await assert.rejects(call({ markMerged: true }), expected);
  await assert.rejects(call({ markMerged: p2 }), expected);
  assert.deepEqual([touched, recorder.calls()], [[], []]);
  assert.equal(repo.git("rev-parse", "HEAD"), repo.base);

  review(store, { base: repo.base, head: p2 });
  const outcome = await call({});
  assert.ok(outcome);
  assert.equal(repo.git("merge-base", "--is-ancestor", p2, "HEAD"), "");
});

test("T60 d: a clean result does not go into an unadmitted branch", async () => {
  const { repo, store, p1, p2 } = publicChain();
  repo.git("branch", "tainted", p2);
  repo.git("checkout", "-q", "-b", "result", repo.base);
  const clean = commit(repo, { "src/own.ts": "1\n" });
  trustedRow(store, clean);
  repo.git("checkout", "-q", "tainted");
  repo.git("checkout", "-q", "-b", "coordinator", repo.base);
  const { touched, call } = mergeHarness(repo, store);
  const expected = { code: "public-result-not-admitted" };
  await assert.rejects(call({ ref: "DEMO-5", into: "tainted" }), expected);
  await assert.rejects(call({ ref: "DEMO-5", into: "@{-1}" }), expected, "a name that only Git can read");
  repo.git("checkout", "-q", "tainted");
  await assert.rejects(call({ ref: "DEMO-5" }), expected, "the current branch");
  assert.deepEqual(touched, []);
  assert.equal(existsSync(path.join(repo.dir, ".git", "orchestrator-merge.lock")), false);
  assert.equal(repo.git("rev-parse", "HEAD"), p2);

  // `--mark-merged`: the named commit of the target stands on a public one.
  repo.git("clone", "-q", "--bare", repo.dir, path.join(repo.root, "origin.git"));
  repo.git("remote", "add", "origin", path.join(repo.root, "origin.git"));
  repo.git("checkout", "-q", "-b", "landing", p1);
  repo.git("merge", "-q", "--no-ff", "-m", "merge", clean);
  const landed = repo.git("rev-parse", "HEAD");
  repo.git("push", "-q", "-f", "origin", `${landed}:refs/heads/main`);
  await assert.rejects(call({ ref: "DEMO-5", markMerged: landed }), expected);
  assert.equal(store.delegationsByTask("DEMO-5")[0]!.merge_status ?? null, null);

  repo.git("checkout", "-q", "coordinator");
  assert.ok(await call({ ref: "DEMO-5" }), "a clean branch takes it");
});

test("T60 d: a branch that moved after the check is not merged into", async () => {
  const { repo, store, p2 } = publicChain();
  repo.git("checkout", "-q", "-b", "result", repo.base);
  trustedRow(store, commit(repo, { "src/own.ts": "1\n" }));
  repo.git("checkout", "-q", "-b", "coordinator", repo.base);
  const { call } = mergeHarness(repo, store);
  const setStatus = store.get.bind(store);
  store.get = (id: number) => { repo.git("reset", "-q", "--hard", p2); return setStatus(id); }; // the re-read under the lock
  await assert.rejects(call({ ref: "DEMO-5" }), { code: "public-result-not-admitted" });
  assert.equal(repo.git("rev-parse", "HEAD"), p2);
});

const taskRow = (payload: object, over: object = {}) =>
  ({ task_key: "DEMO-1", project_id: "proj-a", payload: JSON.stringify(payload), branch: null, acceptance_sha: null, ...over }) as never;

test("T60: executeChecks runs nothing on an unadmitted tree or its descendant", async () => {
  const { repo, store, p2 } = publicChain();
  const child = commit(repo, { "src/own.ts": "1\n" });
  repo.git("checkout", "-q", "--detach", repo.base);
  const run = async (task: never, over: object = {}) => {
    const counter = countingCmd();
    const result = await executeChecks({ cmd: counter.cmd, repoRoot: repo.dir, store, ...over }, task, ["node"]);
    return { result, started: counter.started() };
  };
  const commands = { checks_commands: ["node --version"] };
  for (const result_sha of [p2, child, "d".repeat(40)]) {
    const { result, started } = await run(taskRow({ ...commands, result_sha }));
    assert.deepEqual([result.ok, result.notRun, started], [false, true, []], result_sha);
    assert.match(result.output!, /public-result-not-admitted/);
  }
  repo.git("branch", "bb/work", child);
  assert.equal((await run(taskRow(commands, { branch: "bb/work" }))).result.notRun, true, "a branch name");
  assert.equal((await run(taskRow(commands))).result.ok, true, "HEAD of the folder is trusted");
  repo.git("checkout", "-q", "--detach", child);
  assert.equal((await run(taskRow(commands))).result.notRun, true, "HEAD of the folder is not");
  assert.equal((await run(taskRow(commands), { worktreeDir: repo.dir })).result.notRun, true, "a given folder");
  // `npm test` stands in when nothing is configured: there is always a run.
  assert.equal((await run(taskRow({}))).result.notRun, true);
  // Without a runner nothing starts, and the old answer stays.
  assert.equal((await executeChecks({ repoRoot: repo.dir, store }, taskRow({ ...commands, result_sha: p2 }), ["node"])).ok, true);

  review(store, { base: repo.base, head: p2 });
  const { result, started } = await run(taskRow({ ...commands, result_sha: p2 }));
  assert.equal(result.ok, true);
  assert.ok(started.some((line) => line.includes("worktree add") && line.endsWith(p2)), "the resolved SHA is checked out");
});

test("T60: the TDD check refuses before the copy, also when every test is new", async () => {
  const { repo, store, p2 } = publicChain();
  const run = async (payload: object) => {
    const counter = countingCmd();
    const result = await runTddFailFirstVerification({ cmd: counter.cmd, repoRoot: repo.dir, store }, taskRow(payload), p2, ["node"]);
    return { result, started: counter.started() };
  };
  for (const tdd_commands of [["node src/a.ts"], ["node tests/new.test.ts"]]) {
    const { result, started } = await run({ tdd_commands });
    assert.deepEqual([result.outcome, result.notRun, started], ["not_run", true, []], tdd_commands[0]);
  }
  const none = await run({});
  assert.deepEqual([none.result.outcome, none.started], ["skipped_no_commands", []]);
  review(store, { base: repo.base, head: p2 });
  assert.equal((await run({ tdd_commands: ["node tests/new.test.ts"] })).result.outcome, "skipped_new_test");
});

test("T60 g: a tree that cannot be named runs as before on an empty stand and in a foreign project", async () => {
  const empty = { repo: makeRepo(), store: makeStore() };
  const foreign = { repo: makeRepo(), store: makeStore() };
  publicRow(foreign.store, "a".repeat(40), { project: "proj-z" });
  for (const { repo, store } of [empty, foreign]) {
    // The branch of the task is not there: the folder itself is checked.
    const counter = countingCmd();
    const own = await executeChecks({ cmd: counter.cmd, repoRoot: repo.dir, store },
      taskRow({ checks_commands: ["node --version"] }, { branch: "bb/gone" }), ["node"]);
    assert.doesNotMatch(own.output ?? "", /public-result-not-admitted/);
    assert.ok(counter.started().length, "it goes on to Git as it used to");
    const tdd = countingCmd();
    const check = await runTddFailFirstVerification({ cmd: tdd.cmd, repoRoot: repo.dir, store }, taskRow({ tdd_commands: ["node src/app.ts"] }), "no-such", ["node"]);
    assert.doesNotMatch(check.output ?? "", /public-result-not-admitted/);
    assert.ok(tdd.started().length);
  }
});

test("T60: enqueue --acceptance in shadow runs its own check and refuses the same way", async () => {
  delete process.env.BB_THREAD_ID; // the command belongs to the owner
  const { repo, store, p2 } = publicChain();
  repo.git("branch", "bb/work", p2);
  repo.git("checkout", "-q", "--detach", repo.base);
  store.insertTask({
    taskKey: "DEMO-1", projectId: "proj-a", coordinatorThreadId: COORD, route: "simple", level: "simple",
    confirmationMode: "manual",
  } as never);
  store.updateTask("DEMO-1", { node: "owner_gate", status: "waiting_approval", branch: "bb/work" } as never);
  const counter = countingCmd();
  const enqueue = () => runEnqueue({
    taskKey: "DEMO-1", route: "simple", acceptance: "# DEMO-1\n\n## Acceptance tests\n\n```bash\nnode --test tests/new.test.ts\n```\n",
  } as never, {
    store, cmd: counter.cmd, repoRoot: repo.dir, workGraphMode: "shadow", t: T_RU,
    ctx: { projectId: "proj-a" }, confirmedProject: { status: "confirmed", projectId: "proj-a" }, projectSettled: true,
  } as never);
  store.updateTask("DEMO-1", { payload: JSON.stringify({ tdd_commands: ["node tests/new.test.ts"] }) } as never);
  await assert.rejects(enqueue(), (error: any) => {
    assert.equal(error.code, "tdd-check-not-run");
    assert.match(error.message, /public-result-not-admitted/);
    return true;
  });
  assert.deepEqual(counter.started(), []);
});

test("T60: switched to strict before checks, the task stops there with its counters", async () => {
  const { repo, store, p2 } = publicChain();
  repo.git("checkout", "-q", "--detach", repo.base);
  store.insertTask({
    taskKey: "DEMO-1", projectId: "proj-a", coordinatorThreadId: COORD, route: "simple", level: "simple", confirmationMode: "auto",
  } as never);
  store.updateTask("DEMO-1", {
    node: "checks", status: "running", check_attempts: 1, code_attempts: 1,
    payload: JSON.stringify({ result_sha: p2, checks_commands: ["node --version"] }),
  } as never);
  const counter = countingCmd();
  const launched: unknown[] = [];
  await runRunQueue({
    store, workGraphMode: "strict", repoRoot: repo.dir, cmd: counter.cmd, t: T_RU, log: { info() {}, warn() {} },
    dispatchNode: async (...args: unknown[]) => void launched.push(args),
  } as never);
  const task = store.getTask("DEMO-1")!;
  assert.equal(task.node, "checks");
  assert.deepEqual([task.check_attempts, task.code_attempts], [1, 1]);
  assert.match(task.payload!, /public-result-not-admitted/);
  assert.deepEqual([launched, counter.started()], [[], []]);
});

test("T61 c, d, e: only a static route open to the project reviews a public result", () => {
  const routes = {
    guarded: { preset: "p-guard", provider: "pi" },
    claude: { preset: "p-claude", provider: "claude-code", trust: "trusted-cloud" },
    codex: { preset: "p-codex", provider: "codex", trust: "trusted-cloud" },
    agy: { preset: "p-agy", provider: "agy", trust: "trusted-cloud" },
    gemini: { preset: "p-gemini", provider: "acp-web-gemini" },
    studio: { preset: "p-studio", provider: "acp-web-gemini-aistudio" },
  };
  const presets = Object.values(routes).map((route) => route.preset);
  const pick = (chain: string[], over: object = {}, routeOver: object = {}) => {
    const { policy } = parsePolicy(JSON.stringify({
      version: 1, routes: { ...routes, ...routeOver }, levels: { review: { chain, role: "auditor" } }, publicProjects: ["proj-pub"],
    }), new Set(presets));
    assert.ok(policy);
    return pickRoute(policy, "review", { staticReviewOnly: true, zeroLeak: { projectId: "proj-pub", privacy: "standard" }, ...over } as never).name;
  };
  const unavailable = { code: "public-review-route-unavailable" };
  const others = ["guarded", "claude", "codex", "agy"];
  assert.equal(pick([...others, "gemini", "studio"]), "gemini");
  assert.equal(pick([...others, "studio"]), "studio");
  assert.throws(() => pick(others), unavailable);
  for (const requested of others) assert.throws(() => pick(["studio"], { requested }), unavailable, requested);
  assert.equal(pick(others, { requested: "studio" }), "studio");
  // A private project: the gate closes the listed providers until the owner opens one.
  const priv = { zeroLeak: { projectId: "proj-priv", privacy: "standard" } };
  assert.throws(() => pick([...others, "gemini", "studio"], priv), unavailable);
  assert.throws(() => pick(["studio"], { ...priv, requested: "studio" }), unavailable);
  assert.equal(pick([...others, "gemini", "studio"], priv, { studio: { ...routes.studio, trust: "trusted-cloud" } }), "studio");
  const skipped = (chain: string[], over: object = {}) => {
    try { pick(chain, over); } catch (error) { return (error as { details?: { skippedRoutes?: string[] } }).details?.skippedRoutes; }
  };
  assert.deepEqual(skipped(others), others, "the refusal names every route passed over");
  assert.deepEqual(skipped([...others, "studio"], priv), [...others, "studio"]);
  // On hold is not unsuitable: the ordinary refusal, it will be back.
  assert.throws(() => pick(["claude", "studio"], { heldGroups: new Set(["studio"]) }), { code: "route-unavailable" });
  // An ordinary review is chosen as before.
  assert.equal(pick(["claude", "studio"], { staticReviewOnly: false }), "claude");
});
