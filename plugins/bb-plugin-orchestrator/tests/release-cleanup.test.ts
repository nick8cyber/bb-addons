/**
 * PLUG-602 (release r11.39 «Уборка копий после итога»): итог выкладки не ждёт
 * уборку копий, повтор через 10 минут, вторая строка, `status`. Номера R —
 * docs/specs/acceptance/PLUG-602.md. Предел на копию — task-cleanup-limits,
 * перезагрузка через SDK — release-cleanup-reload.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createCmd } from "../src/cmd.js";
import { createT, T_RU } from "../src/i18n/index.js";
import { createInstanceState } from "../src/instance-state.js";
import type {
  TaskCleanupArgs,
  TaskCleanupKept,
  TaskCleanupSummary,
} from "../src/janitor.js";
import { parsePolicy } from "../src/policy.js";
import { parseReleaseConfig } from "../src/release-config.js";
import {
  CLEANUP_RETRY_DELAY_MS,
  pumpReleases,
  releaseCleanupLine,
  releaseCleanupStatus,
  selfReloadBlockers,
  type ReleaseDeps,
} from "../src/release.js";
import {
  DelegationStore,
  MIGRATIONS,
  RELEASE_CLEANUP_PREFIX,
} from "../src/store.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import { makeTempDir } from "./helpers/temp.js";

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

const REPO = (() => {
  const root = makeTempDir("rel-cleanup-");
  const remote = join(root, "remote.git");
  const repo = join(root, "work");
  mkdirSync(remote, { recursive: true });
  git(remote, ["init", "-q", "--bare", "-b", "main"]);
  git(root, ["clone", "-q", remote, repo]);
  git(repo, ["config", "user.name", "Agent"]);
  git(repo, ["config", "user.email", "agent@x.io"]);
  git(repo, ["checkout", "-q", "-B", "main"]);
  writeFileSync(join(repo, "f.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "chore: base"]);
  git(repo, ["push", "-q", "origin", "main"]);
  return realpathSync(repo);
})();
const HEAD = git(REPO, ["rev-parse", "HEAD"]);

const A = "thr_demo_coord_a";
const B = "thr_demo_coord_b";
const NEXT = "thr_demo_successor";
const POLICY = JSON.stringify({
  version: 1,
  levels: { medium: { chain: ["r"] } },
  routes: { r: { preset: "p", provider: "codex" } },
});

interface Pass {
  args: TaskCleanupArgs;
  finish(over?: Partial<TaskCleanupSummary>): void;
  fail(message: string): void;
}

const env = (id: string, reason: string): TaskCleanupKept => ({
  kind: "env",
  id: `env_th${id}`,
  reason,
});

function world(over: Partial<ReleaseDeps> = {}) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const clock = { t: Date.now() };
  const inst = createInstanceState("orch-demo", clock.t - 1_000);
  const passes: Pass[] = [];
  const sent: Array<{ to: string; text: string }> = [];
  const comments: string[] = [];
  const warns: string[] = [];
  const fail = { send: null as null | (() => Error), comment: false };
  const ok = (stdout = "{}") => ({ exitCode: 0, stdout, stderr: "" });
  const deps = {
    store,
    instanceState: inst,
    instanceId: inst.instanceId,
    now: () => clock.t,
    cmd: createCmd(),
    localHostId: () => "h1",
    bbCli: {
      run: async (args: string[]) => {
        if (args[0] === "tasks" && args[1] === "comment") {
          if (fail.comment) return { exitCode: 1, stdout: "", stderr: "boom" };
          comments.push(args[args.length - 1]!);
        }
        if (args[0] === "project" && args[1] === "list") return ok("[]");
        return ok();
      },
    },
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId }),
      send: async (a: { threadId: string; input: unknown[] }) => {
        const err = fail.send?.();
        if (err) throw err;
        sent.push({
          to: a.threadId,
          text: (a.input[0] as { text: string }).text.replace("[orchestrator] ", ""),
        });
        return {};
      },
      output: async () => ({ output: null }),
      events: { list: async () => [] },
    },
    markCoordinatorGone: (id: string) => {
      store.setThreadRole(id, "none", "owner");
    },
    loadPolicy: async () => parsePolicy(POLICY),
    loadReleaseConfig: () =>
      parseReleaseConfig(
        JSON.stringify({
          commitIdentity: "Agent <agent@x.io>",
          defaults: {
            target: { action: "push", branch: "main" },
            checks: [],
            leaks: { public: false },
          },
          projects: { proj_main: {} },
        }),
      ),
    taskCleanup: (args: TaskCleanupArgs) =>
      new Promise<TaskCleanupSummary>((resolve, reject) => {
        passes.push({
          args,
          finish: (o = {}) =>
            resolve({
              envsRemoved: 0,
              branchesRemoved: 0,
              threadsArchived: 0,
              rescued: 0,
              kept: [],
              ...o,
            }),
          fail: (m) => reject(new Error(m)),
        });
      }),
    log: { warn: (m: string) => warns.push(m) },
    t: T_RU,
    ...over,
  } as unknown as ReleaseDeps;

  const publish = (
    taskKey: string,
    coordinator = A,
    o: { sha?: string | null; action?: "push" | "pr"; legacyGone?: boolean } = {},
  ) => {
    const rel = store.insertRelease({
      taskKey,
      projectId: "proj_main",
      coordinatorThreadId: coordinator,
      repoPath: o.legacyGone ? join(REPO, "gone") : REPO,
      branch: "feat",
      targetAction: o.action ?? "push",
      targetBranch: "main",
      settingsProjectId: "proj_main",
      repoRoot: REPO,
      hostId: o.legacyGone ? null : "h1",
      commonDir: o.legacyGone ? null : join(REPO, ".git"),
    });
    const sha = o.sha === undefined ? HEAD : o.sha;
    store.updateRelease(rel.id, {
      status: "published",
      ...(sha ? { headSha: sha, publishedSha: sha } : {}),
    });
    return rel.id;
  };
  /** Новая выкладка задачи — в работе, до публикации. */
  const startRelease = (taskKey: string) =>
    store.insertRelease({
      taskKey,
      projectId: "proj_main",
      coordinatorThreadId: A,
      repoPath: REPO,
      branch: "feat",
      targetAction: "push",
      targetBranch: "main",
      settingsProjectId: "proj_main",
      repoRoot: REPO,
      hostId: "h1",
      commonDir: join(REPO, ".git"),
      now: clock.t,
    }).id;
  const mark = (id: number) => {
    const raw = store.metaGet(RELEASE_CLEANUP_PREFIX + id);
    return raw === undefined
      ? undefined
      : (JSON.parse(raw) as Record<string, unknown>);
  };
  const events = () =>
    (
      db
        .prepare("SELECT payload FROM events WHERE kind = 'release.cleanup' ORDER BY id")
        .all() as { payload: string }[]
    ).map((r) => {
      // конверт события (`event`, `version`, `at`) — общий для всех видов
      const { event: _e, version: _v, at: _a, ...payload } = JSON.parse(r.payload);
      return payload as Record<string, any>;
    });
  const texts = (to = A) => sent.filter((m) => m.to === to).map((m) => m.text);
  const tick = async () => {
    await pumpReleases(deps);
    await settle();
  };
  /** Выложить и дождаться старта первого прохода. */
  const published = async (taskKey: string, coordinator = A) => {
    const id = publish(taskKey, coordinator);
    const n = passes.length;
    await tick();
    await until(() => passes.length > n, "первый проход");
    return { id, pass: passes[n]! };
  };
  const finish = async (p: Pass, o: Partial<TaskCleanupSummary> = {}) => {
    p.finish(o);
    await until(
      () => ![...inst.cleaningReleases.values()].some((e) => e.running) && !inst.cleanupPumpRunning,
      "конец прохода",
    );
  };
  return {
    db, store, clock, inst, passes, sent, comments, warns, fail, deps,
    publish, startRelease, mark, events, texts, tick, published, finish,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 5));
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (cond()) return;
    await settle();
  }
  assert.fail(`не дождались: ${what}`);
}
const DEFER = [env("1", "process-inside")];

test("PLUG-602 R1: push — «выложено» доставлено, пока уборка стоит", async () => {
  const w = world();
  const { id } = await w.published("PLUG-901");
  assert.equal(w.texts().length, 1);
  assert.match(w.texts()[0]!, /выложено PLUG-901/);
  assert.doesNotMatch(w.texts()[0]!, /уборк|очистк/);
  assert.ok(w.store.getRelease(id)!.notified_at! > 0);
  assert.deepEqual(w.mark(id), {
    state: "pending", repoPath: REPO, starts: 1, retried: false,
    retryAt: null, text: null, claimedAt: null, createdAt: w.clock.t,
  });
});

test("PLUG-602 R2: merged-upstream и влитый PR — итог до конца уборки", async () => {
  const w = world();
  const del = w.store.insert({
    taskKey: "PLUG-902", projectId: "proj_main", coordinatorThreadId: A,
    level: "medium", route: "r", preset: "p", provider: "codex",
  });
  w.store.setRoundResult(del.id, { branch: "feat", sha: HEAD, commits: 1, dirty: false });
  w.store.setStatus(del.id, "done");
  w.store.markMergedUpstream(del.id, HEAD, "origin/main", HEAD);
  const up = await w.published("PLUG-902");
  assert.match(w.texts()[0]!, /уже в main/);
  assert.ok(w.mark(up.id));

  const pr = w.publish("PLUG-903", B, { action: "pr" });
  w.store.updateRelease(pr, { prUrl: "https://example.test/pr/1" });
  w.store.initPrTracking(pr);
  w.store.transitionPrState(pr, ["open"], "merging");
  w.store.setPrMergeSha(pr, HEAD);
  w.db.prepare("UPDATE releases SET notified_at = 5 WHERE id = ?").run(pr);
  await w.tick();
  assert.match(w.texts(B)[0]!, /PR влит PLUG-903/);
  assert.equal(w.store.getRelease(pr)!.pr_state, "merged");
  assert.equal(w.mark(pr)!.starts, 0, "вторая задача ждёт первую");
  up.pass.finish();
  await until(() => w.passes.length === 2, "уборка влитого PR");
  assert.equal(w.passes[1]!.args.publishedSha, HEAD);
});

test("PLUG-602 R4: публикация PR без влития и итог без SHA — метки нет", async () => {
  const w = world();
  const pr = w.publish("PLUG-904", A, { action: "pr" });
  w.store.updateRelease(pr, { prUrl: "https://example.test/pr/2" });
  const bare = w.publish("PLUG-905", A, { sha: null });
  await w.tick();
  assert.equal(w.texts().length, 2);
  assert.equal(w.mark(pr), undefined);
  assert.equal(w.mark(bare), undefined);
  assert.equal(w.inst.cleaningReleases.size, 0);
  assert.equal(w.passes.length, 0);
});

test("PLUG-602 R5: итог и метка — одна транзакция; её сбой не оставляет ничего", async () => {
  const w = world();
  const id = w.publish("PLUG-906");
  const metaSet = w.store.metaSet.bind(w.store);
  w.store.metaSet = (key, value) => {
    if (key.startsWith(RELEASE_CLEANUP_PREFIX)) throw new Error("disk full");
    metaSet(key, value);
  };
  await w.tick();
  assert.equal(w.store.getRelease(id)!.notice_text, null);
  assert.equal(w.mark(id), undefined);
  assert.equal(w.inst.cleaningReleases.size, 0);
  assert.equal(w.inst.finishingReleases.size, 0);
  assert.deepEqual(w.sent, []);
  w.store.metaSet = metaSet;
  await w.tick();
  assert.equal(w.texts().length, 1);
  assert.equal(w.passes.length, 1);
});

test("PLUG-602 R7: снятие finishingReleases и запись в cleaningReleases — без окна", async () => {
  const w = world();
  w.publish("PLUG-907");
  const seen: string[] = [];
  const del = w.inst.finishingReleases.delete.bind(w.inst.finishingReleases);
  w.inst.finishingReleases.delete = (k) => {
    const r = del(k);
    queueMicrotask(() => seen.push(selfReloadBlockers(w.deps).formatted));
    return r;
  };
  const setNotice = w.store.setReleaseNotice.bind(w.store);
  w.store.setReleaseNotice = (...a) => {
    seen.push(selfReloadBlockers(w.deps).formatted);
    setNotice(...a);
  };
  await w.tick();
  assert.ok(seen.length >= 2);
  for (const s of seen) assert.equal(s, "уборка копий PLUG-907");
});

test("PLUG-602 R9, R33: три прерванных старта — четвёртого нет, одна строка", async () => {
  for (const retried of [false, true]) {
    const w = world();
    const { id, pass } = await w.published("PLUG-908");
    await w.finish(pass, { kept: DEFER });
    w.store.metaSet(
      RELEASE_CLEANUP_PREFIX + id,
      JSON.stringify({ ...w.mark(id), starts: 3, retried, retryAt: retried ? w.clock.t : null }),
    );
    await w.tick();
    await w.tick();
    assert.equal(w.passes.length, 1);
    assert.deepEqual(w.texts().slice(1), [
      "PLUG-908: уборка копий не удалась: прервана 3 раза",
    ]);
    assert.equal(w.mark(id), undefined);
    assert.equal(w.inst.cleaningReleases.size, 0);
  }
});

test("PLUG-602 R10: новая выкладка задачи останавливает уборку без строки и расхода старта", async () => {
  const w = world();
  const { id, pass } = await w.published("PLUG-909");
  assert.equal(pass.args.shouldStop!(), false);
  for (let i = 0; i < 3; i += 1) {
    const rel = w.startRelease("PLUG-909");
    const p = w.passes.at(-1)!;
    assert.equal(p.args.shouldStop!(), true);
    await w.finish(p, { stopped: true, kept: DEFER });
    assert.equal(w.mark(id)!.starts, 0);
    assert.equal(w.mark(id)!.state, "pending");
    assert.equal(w.inst.cleaningReleases.size, 0, "ждущая метка перезагрузку не держит");
    const n = w.passes.length;
    await w.tick();
    assert.equal(w.passes.length, n, "пока идёт выкладка — не убираем");
    w.store.updateRelease(rel, { status: "failed" });
    w.db.prepare("UPDATE releases SET notified_at = 5 WHERE id = ?").run(rel);
    await w.tick();
    await until(() => w.passes.length === n + 1, "продолжение");
  }
  assert.deepEqual(w.events(), []);
  assert.equal(w.texts().length, 1);

  const rel = w.startRelease("PLUG-909");
  w.store.updateRelease(rel, { status: "published", headSha: HEAD, publishedSha: HEAD });
  await w.tick();
  assert.equal(w.mark(id), undefined, "новая метка заменила старую");
  assert.equal(w.passes.at(-1)!.args.shouldStop!(), true);
  const n = w.passes.length;
  w.passes.at(-1)!.finish({ stopped: true });
  await until(() => w.passes.length === n + 1, "уборка по новой метке");
  assert.deepEqual([...w.inst.cleaningReleases.keys()], [rel]);
  assert.deepEqual(w.events(), []);
});

test("PLUG-602 R11: чисто, спасение, только coordinator-live — второй строки нет", async () => {
  for (const o of [
    { envsRemoved: 2 },
    { envsRemoved: 1, rescued: 1 },
    { kept: [env("1", "coordinator-live"), { kind: "branch" as const, id: "bb/x", reason: "coordinator-live" }] },
  ]) {
    const w = world();
    const { id, pass } = await w.published("PLUG-910");
    await w.finish(pass, o);
    await w.tick();
    assert.equal(w.texts().length, 1);
    assert.equal(w.mark(id), undefined);
    assert.equal(w.events().length, 1);
    assert.equal(w.events()[0]!.outcome, "clean");
  }
});

test("PLUG-602 R12, R33: blocked и исключение — строка сразу, в обоих проходах", async () => {
  for (const second of [false, true]) {
    for (const reason of ["fetch-failed", "not-confirmed", "no-repo"] as const) {
      const w = world();
      let { id, pass } = await w.published("PLUG-911");
      if (second) {
        await w.finish(pass, { kept: DEFER });
        w.clock.t += CLEANUP_RETRY_DELAY_MS;
        await w.tick();
        pass = w.passes[1]!;
      }
      await w.finish(pass, { blocked: reason });
      assert.deepEqual(w.texts().slice(1), [`PLUG-911: уборка копий пропущена: ${reason}`]);
      assert.equal(w.mark(id), undefined);
      assert.equal(w.events().at(-1)!.outcome, "blocked");
    }
    const w = world();
    let { pass } = await w.published("PLUG-912");
    if (second) {
      await w.finish(pass, { kept: DEFER });
      w.clock.t += CLEANUP_RETRY_DELAY_MS;
      await w.tick();
      pass = w.passes[1]!;
    }
    pass.fail("boom");
    await until(() => w.texts().length === 2, "строка об ошибке");
    assert.equal(w.texts()[1], "PLUG-912: уборка копий не удалась: boom");
    assert.equal(w.events().at(-1)!.outcome, "failed");
  }
  const w = world();
  w.publish("PLUG-913", A, { legacyGone: true });
  await w.tick();
  await until(() => w.texts().length === 2, "строка о каталоге");
  assert.match(w.texts()[1]!, /^PLUG-913: уборка копий пропущена: /);
  assert.equal(w.passes.length, 0);
});

test("PLUG-602 R13: осталось 7, одна из них coordinator-live — «6», пять в списке, «и ещё 1»", async () => {
  const w = world();
  const { pass } = await w.published("PLUG-914");
  await w.finish(pass, {
    kept: [
      env("0", "coordinator-live"), env("1", "unpushed-commits"),
      env("2", "cleanup-timeout"), env("3", "visible-thread"),
      env("4", "delegation-active"), env("5", "rescue-failed"),
      env("6", "cleanup-failed"),
    ],
  });
  assert.equal(
    w.texts()[1],
    "PLUG-914: после уборки осталось 6: env env_th1:unpushed-commits, " +
      "env env_th2:cleanup-timeout, env env_th3:visible-thread, " +
      "env env_th4:delegation-active, env env_th5:rescue-failed и ещё 1",
  );
  assert.equal(w.events()[0]!.timeouts, 1);
});

test("PLUG-602 R14, R15: порядок строк и повтор отправки второй строки", async () => {
  const w = world();
  w.fail.send = () => new Error("network");
  const { id, pass } = await w.published("PLUG-915");
  await w.finish(pass, { kept: [env("1", "unpushed-commits")] });
  assert.equal(w.mark(id)!.state, "notice");
  assert.deepEqual(w.sent, []);
  w.fail.send = null;
  await w.tick();
  assert.equal(w.texts().length, 2);
  assert.match(w.texts()[0]!, /выложено/);
  assert.match(w.texts()[1]!, /после уборки осталось 1/);

  // Сбой только второй строки; захват чужого процесса держит её две минуты.
  const r = await w.published("PLUG-916");
  const before = w.store.getRelease(r.id)!;
  w.fail.send = () => new Error("network");
  await w.finish(r.pass, { kept: [env("1", "unpushed-commits")] });
  w.fail.send = null;
  w.store.metaSet(
    RELEASE_CLEANUP_PREFIX + r.id,
    JSON.stringify({ ...w.mark(r.id), claimedAt: w.clock.t }),
  );
  await w.tick();
  assert.equal(w.texts().length, 3);
  w.clock.t += 120_000;
  await w.tick();
  assert.equal(w.texts().length, 4);
  assert.equal(w.passes.length, 2, "уборка второй раз не запускалась");
  const after = w.store.getRelease(r.id)!;
  assert.equal(after.notice_text, before.notice_text);
  assert.equal(after.notified_at, before.notified_at);
  assert.equal(w.mark(r.id), undefined);
});

test("PLUG-602 R16: выбытие координатора до итога, в проходе, в паузе и перед второй строкой", async () => {
  const gone = [
    // отцеплён
    (w: ReturnType<typeof world>) => w.store.setThreadRole(A, "none", "owner"),
    // удалён: узнаём по отказу отправки
    (w: ReturnType<typeof world>) => {
      w.fail.send = () => makeBbThreadGoneError() as Error;
    },
  ];
  const kept = { kept: [env("1", "unpushed-commits")] };
  const second = /после уборки осталось 1/;
  for (const leave of gone) {
    // (а) до доставки итога
    {
      const w = world();
      leave(w);
      const { id, pass } = await w.published("PLUG-917");
      await w.finish(pass, kept);
      await w.tick();
      assert.deepEqual(w.sent, []);
      assert.equal(w.comments.length, 1, "только комментарий итога");
      w.fail.send = null;
      w.store.rebindCoordinatorDetailed(A, NEXT);
      await w.tick();
      assert.equal(w.texts(NEXT).length, 2);
      assert.match(w.texts(NEXT)[0]!, /выложено/);
      assert.match(w.texts(NEXT)[1]!, second);
      assert.equal(w.comments.length, 2);
      assert.equal(w.mark(id), undefined);
    }
    for (const phase of ["pass", "pause", "notice"] as const) {
      const w = world();
      const { id, pass } = await w.published("PLUG-918");
      assert.ok(w.store.getRelease(id)!.notified_at! > 0);
      const work = () =>
        w.store.orphanWorkRows(A).filter((r) => r.kind === "release");
      if (phase === "pause") await w.finish(pass, { kept: DEFER });
      if (phase === "notice") {
        w.fail.send = () => new Error("network");
        await w.finish(pass, kept);
      }
      const retryAt = w.mark(id)!.retryAt;
      w.fail.send = null;
      leave(w);
      if (phase === "notice") await w.tick();
      assert.deepEqual(work().map((r) => [r.id, r.live]), [[id, true]]);
      // удалённого координатора отцепляет сверка сервера либо отказ отправки
      w.store.setThreadRole(A, "none", "owner");
      assert.ok(w.store.detachedOrphanIds().includes(A));
      assert.ok(w.store.detachedCoordinatorIds("proj_main").includes(A));
      w.fail.send = null;
      const moved = w.store.rebindCoordinatorDetailed(A, NEXT, {
        projectId: "proj_main",
      } as never);
      assert.equal(moved.releases, 1);
      assert.equal(w.store.getRelease(id)!.coordinator_thread_id, NEXT);
      assert.equal(w.mark(id)!.retryAt, retryAt);
      if (phase === "pass") await w.finish(pass, kept);
      if (phase === "pause") {
        w.clock.t += CLEANUP_RETRY_DELAY_MS;
        await w.tick();
        await w.finish(w.passes[1]!, kept);
      }
      await w.tick();
      assert.equal(w.texts(NEXT).length, 1, phase);
      assert.match(w.texts(NEXT)[0]!, second);
      assert.equal(w.comments.filter((c) => second.test(c)).length, 1, phase);
      assert.equal(w.comments.filter((c) => /выложено/.test(c)).length, 1);
      assert.equal(w.mark(id), undefined);
      assert.deepEqual(w.store.orphanWorkRows(NEXT), []);
    }
  }
});

test("PLUG-602 R37: сбой комментария второй строки повторяется, комментарий первой — нет", async () => {
  const w = world();
  w.store.setThreadRole(A, "none", "owner");
  const { id, pass } = await w.published("PLUG-919");
  await w.finish(pass, { kept: [env("1", "unpushed-commits")] });
  const firstHash = w.store.metaGet(`release_notice_commented:${id}`);
  assert.ok(firstHash);
  assert.equal(w.comments.length, 1);
  // итог доставлен преемнику, а тот тоже выбыл до второй строки
  w.db.prepare("UPDATE releases SET notified_at = 5, notice_text = NULL, notice_kind = NULL WHERE id = ?").run(id);
  w.fail.comment = true;
  await w.tick();
  assert.notEqual(w.mark(id)!.commented, true);
  assert.equal(w.mark(id)!.claimedAt, null);
  w.fail.comment = false;
  await w.tick();
  assert.equal(w.mark(id)!.commented, true);
  await w.tick();
  await w.tick();
  assert.equal(w.comments.length, 2);
  assert.equal(w.store.metaGet(`release_notice_commented:${id}`), firstHash);
  w.store.rebindCoordinatorDetailed(A, NEXT);
  await w.tick();
  assert.equal(w.texts(NEXT).length, 1);
  assert.equal(w.comments.length, 2);
  assert.equal(w.mark(id), undefined);
});

test("PLUG-602 R17, R34: status — очередь, «N из M», повтор, второй проход", async () => {
  const w = world();
  const lines = (f = {}) =>
    releaseCleanupStatus(w.deps, f).map((c) => releaseCleanupLine(c, T_RU, w.clock.t));
  const { id, pass } = await w.published("PLUG-920");
  const blank = { done: null, total: null, retryAt: null };
  assert.deepEqual(releaseCleanupStatus(w.deps), [
    { taskKey: "PLUG-920", releaseId: id, state: "running", ...blank },
  ]);
  assert.deepEqual(lines(), ["PLUG-920 выложена, уборка копий в очереди"]);
  pass.args.onProgress!(0, 4);
  pass.args.onProgress!(1, 4);
  assert.deepEqual(lines(), ["PLUG-920 выложена, идёт уборка копий 1 из 4"]);
  const other = w.publish("PLUG-921", B);
  await w.tick();
  assert.deepEqual(releaseCleanupStatus(w.deps, { coordinatorThreadId: B }), [
    { taskKey: "PLUG-921", releaseId: other, state: "queued", ...blank },
  ]);
  assert.deepEqual(lines({ taskKey: "PLUG-920" }), ["PLUG-920 выложена, идёт уборка копий 1 из 4"]);
  assert.equal(selfReloadBlockers(w.deps).formatted, "уборка копий PLUG-920, уборка копий PLUG-921");
  pass.args.onProgress!(4, 4);
  assert.match(lines()[0]!, /4 из 4/);
  pass.finish({ kept: DEFER });
  await until(() => w.passes.length === 2, "вторая задача");
  await w.finish(w.passes[1]!);

  const retryAt = w.clock.t + 600_000;
  const retry = [{ taskKey: "PLUG-920", releaseId: id, state: "retry", ...blank, retryAt }];
  assert.deepEqual(releaseCleanupStatus(w.deps), retry);
  assert.deepEqual(lines(), ["PLUG-920 выложена, повтор уборки копий через 10 мин"]);
  w.clock.t += 90_000;
  // новый экземпляр: срок читается из метки
  const fresh = { ...w.deps, instanceState: createInstanceState("orch-demo-2") };
  assert.deepEqual(releaseCleanupStatus(fresh), retry);
  assert.deepEqual(lines(), ["PLUG-920 выложена, повтор уборки копий через 9 мин"]);
  w.clock.t = retryAt;
  assert.deepEqual(releaseCleanupStatus(w.deps), [
    { taskKey: "PLUG-920", releaseId: id, state: "queued", ...blank },
  ]);
  assert.equal(w.mark(id)!.retryAt, retryAt);
  await w.tick();
  w.passes[2]!.args.onProgress!(0, 1);
  assert.deepEqual(releaseCleanupStatus(w.deps), [
    { taskKey: "PLUG-920", releaseId: id, state: "running", done: 0, total: 1, retryAt: null },
  ]);
  const en = createT("en");
  assert.match(releaseCleanupLine(releaseCleanupStatus(w.deps)[0]!, en, w.clock.t), /0 of 1/);
  await w.finish(w.passes[2]!);
  assert.deepEqual(releaseCleanupStatus(w.deps), []);
});

test("PLUG-602 R24–R27: временный остаток — тишина, ровно один повтор на сроке, потом чисто", async () => {
  for (const reason of ["process-inside", "threads-active", "threads-unknown"]) {
    const w = world();
    const { id, pass } = await w.published("PLUG-922");
    w.clock.t += 7_000;
    const T = w.clock.t;
    const stagesMs = { checks: 1, threadList: 2, rescue: 0, archive: 3, envCleanup: 4, branches: 0 };
    await w.finish(pass, {
      envsRemoved: 2,
      kept: [env("1", reason), env("2", "coordinator-live")],
      stats: { copies: 4, maxCopyMs: 5, stagesMs },
    });
    const { createdAt: _c, repoPath: _r, ...m } = w.mark(id)!;
    assert.deepEqual(m, {
      state: "pending", starts: 0, retried: true, retryAt: T + 600_000,
      text: null, claimedAt: null,
    });
    assert.deepEqual(w.events(), [{
      task: "PLUG-922", project: "proj_main", releaseId: id, pass: 1,
      outcome: "kept", copies: 4, removed: 2,
      kept: { [reason]: 1, "coordinator-live": 1 }, timeouts: 0, starts: 1,
      durationMs: 7_000, maxCopyMs: 5, stagesMs,
    }]);
    w.clock.t = T + 599_999;
    await w.tick();
    await w.tick();
    assert.equal(w.passes.length, 1);
    w.clock.t = T + 600_000;
    await w.tick();
    await w.tick();
    assert.equal(w.passes.length, 2);
    assert.equal(w.passes[1]!.args.repoPath, REPO);
    await w.finish(w.passes[1]!, { envsRemoved: 1 });
    await w.tick();
    assert.equal(w.texts().length, 1);
    assert.equal(w.mark(id), undefined);
    assert.equal(w.events()[1]!.pass, 2);
    assert.equal(w.events()[1]!.outcome, "clean");
  }
});

test("PLUG-602 R28, R29: повтор окончательный; постоянные причины не ждут, смесь ждёт", async () => {
  const w = world();
  const { id, pass } = await w.published("PLUG-923");
  await w.finish(pass, {
    kept: [env("1", "process-inside"), env("2", "process-inside"), env("3", "unpushed-commits")],
  });
  assert.equal(w.texts().length, 1);
  assert.equal(w.mark(id)!.retried, true);
  w.clock.t += CLEANUP_RETRY_DELAY_MS;
  await w.tick();
  await w.finish(w.passes[1]!, { kept: DEFER });
  assert.deepEqual(w.texts().slice(1), [
    "PLUG-923: после уборки осталось 1: env env_th1:process-inside",
  ]);
  w.clock.t += CLEANUP_RETRY_DELAY_MS;
  await w.tick();
  assert.equal(w.passes.length, 2);
  for (const reason of ["unpushed-commits", "cleanup-timeout"]) {
    const r = await w.published(reason === "cleanup-timeout" ? "PLUG-924" : "PLUG-925");
    w.fail.send = () => new Error("network");
    await w.finish(r.pass, { kept: [env("1", reason)] });
    assert.equal(w.mark(r.id)!.state, "notice");
    assert.equal(w.mark(r.id)!.retryAt, null);
    w.fail.send = null;
    await w.tick();
    assert.match(w.texts().at(-1)!, new RegExp(reason));
  }
});

test("PLUG-602 R31: ворота закрыты — второй проход не начат; идёт — держит перезагрузку", async () => {
  const w = world();
  const { id, pass } = await w.published("PLUG-926");
  await w.finish(pass, { kept: DEFER });
  assert.equal(selfReloadBlockers(w.deps).blocked, false, "пауза перезагрузку не держит");
  w.clock.t += CLEANUP_RETRY_DELAY_MS;
  w.inst.closeReloadGate(w.clock.t);
  await w.tick();
  assert.equal(w.passes.length, 1);
  assert.equal(w.mark(id)!.starts, 0);
  assert.equal(selfReloadBlockers(w.deps).blocked, false);
  w.inst.openReloadGate();
  await w.tick();
  assert.equal(w.passes.length, 2);
  assert.deepEqual(selfReloadBlockers(w.deps).labels, ["уборка копий PLUG-926"]);
});

test("PLUG-602 R32: пауза не держит другие задачи; новая выкладка заменяет метку, сорвавшаяся — нет", async () => {
  const w = world();
  const { id, pass } = await w.published("PLUG-927");
  await w.finish(pass, { kept: DEFER });
  const paused = w.mark(id);
  const other = await w.published("PLUG-928");
  await w.finish(other.pass);

  const failed = w.startRelease("PLUG-927");
  w.clock.t += CLEANUP_RETRY_DELAY_MS;
  await w.tick();
  assert.deepEqual(w.mark(id), paused);
  assert.equal(w.passes.length, 2, "второй проход ждёт конца новой выкладки");
  w.store.updateRelease(failed, { status: "failed" });
  w.db.prepare("UPDATE releases SET notified_at = 5 WHERE id = ?").run(failed);
  await w.tick();
  assert.equal(w.passes.length, 3);
  await w.finish(w.passes[2]!);

  w.store.metaSet(RELEASE_CLEANUP_PREFIX + id, JSON.stringify(paused));
  const next = w.startRelease("PLUG-927");
  w.store.updateRelease(next, { status: "published", headSha: HEAD, publishedSha: HEAD });
  const n = w.texts().length;
  await w.tick();
  assert.equal(w.mark(id), undefined);
  assert.equal(w.mark(next)!.retried, false);
  assert.equal(w.texts().length, n + 1, "только «выложено» новой выкладки");
});

test("PLUG-602 R35: уборщика нет — ни метки, ни записи", async () => {
  const w = world({ taskCleanup: undefined });
  const id = w.publish("PLUG-929");
  await w.tick();
  assert.match(w.texts()[0]!, /выложено PLUG-929/);
  assert.equal(w.mark(id), undefined);
  assert.equal(selfReloadBlockers(w.deps).blocked, false);
});

test("PLUG-602 R36: уборщик ещё не создан — метка ждёт такта без расхода старта", async () => {
  let ready = false;
  const w = world({ taskCleanupReady: () => ready });
  const id = w.publish("PLUG-930");
  await w.tick();
  await w.tick();
  assert.equal(w.passes.length, 0);
  assert.equal(w.mark(id)!.starts, 0);
  assert.equal(w.texts().length, 1);
  assert.equal(selfReloadBlockers(w.deps).blocked, true);
  ready = true;
  await w.tick();
  await until(() => w.passes.length === 1, "обычный проход");
  assert.equal(w.mark(id)!.starts, 1);
});

test("PLUG-602: нечитаемая метка удаляется и не держит выкладку незавершённой", async () => {
  const w = world();
  const id = w.publish("PLUG-931");
  w.db.prepare("UPDATE releases SET notified_at = 5 WHERE id = ?").run(id);
  w.store.metaSet(RELEASE_CLEANUP_PREFIX + id, "{broken");
  assert.equal(w.store.orphanWorkRows(A).length, 1);
  await w.tick();
  assert.equal(w.mark(id), undefined);
  assert.deepEqual(w.store.orphanWorkRows(A), []);
});
