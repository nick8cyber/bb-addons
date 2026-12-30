/**
 * PLUG-609 (release r11.40 «Повтор публикации после обрыва»): повтор
 * публикации ждёт живую отправку, отказ `git push` сверяется с удалённой
 * веткой. Номера P, V, S — docs/specs/acceptance/PLUG-609.md. Настоящая
 * перезагрузка (S4) — self-reload-lifecycle, «§48.6 п.2(б)».
 *
 * Порядок отправок задаёт хук удалённого репозитория: он считает вызовы и
 * держит каждый до своего сигнала. Задержек по времени нет.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import type { BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunOptions } from "../src/cmd.js";
import { T_RU } from "../src/i18n/index.js";
import { createInstanceState } from "../src/instance-state.js";
import {
  UNKNOWN_GIT_GRACE_MS,
  copyHeldByGit,
  type CopyHeldByGitResult,
} from "../src/merge.js";
import { parsePolicy } from "../src/policy.js";
import { parseReleaseConfig } from "../src/release-config.js";
import { pumpReleases, runRelease, type ReleaseDeps } from "../src/release.js";
import { shadowObserveStoreEvent } from "../src/shadow-reconcile.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { makeTempDir } from "./helpers/temp.js";

const COORD = "thr_demo";
const PROJECT = "proj_demo";
const REPEATS = 20;
const PR_URL = "https://example.test/pr/7";
const POLICY = JSON.stringify({
  version: 1,
  levels: {
    medium: { chain: ["r"] },
    "release-audit": { chain: ["r"], autoFallback: true },
  },
  routes: { r: { preset: "p", provider: "codex" } },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
const refused = (stderr: string): BbCliResult => ({ exitCode: 1, stdout: "", stderr });

async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    assert.ok(Date.now() < end, `не дождались: ${what}`);
    await sleep(10);
  }
}

function commit(dir: string, name: string): string {
  writeFileSync(join(dir, name), `${name}\n`);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", `feat: ${name}`]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/** Образец на один тест: 20 повторов копируют его, а не собирают заново
 * (временные каталоги удаляются после каждого теста). */
let sample: ReturnType<typeof buildSample> | null = null;

function buildSample() {
  const root = realpathSync(makeTempDir("rel-retry-src-"));
  const remote = join(root, "remote.git");
  const copy = join(root, "work");
  mkdirSync(remote);
  git(remote, ["init", "-q", "--bare", "-b", "main"]);
  git(root, ["clone", "-q", remote, copy]);
  git(copy, ["config", "user.name", "Agent"]);
  git(copy, ["config", "user.email", "agent@example.invalid"]);
  git(copy, ["checkout", "-q", "-B", "main"]);
  const base = commit(copy, "base.txt");
  git(copy, ["push", "-q", "origin", "main"]);
  git(copy, ["checkout", "-q", "-b", "feat"]);
  const head = commit(copy, "feat.txt");
  return { root, base, head };
}

/** Голый репозиторий с `main` и копия, где поверх `main` один коммит. */
function makeRepo() {
  if (!sample || !existsSync(sample.root)) sample = buildSample();
  const { base, head } = sample;
  const root = realpathSync(makeTempDir("rel-retry-"));
  cpSync(sample.root, root, { recursive: true });
  const remote = join(root, "remote.git");
  const copy = join(root, "work");
  git(copy, ["remote", "set-url", "origin", remote]);
  return {
    root,
    remote,
    copy,
    base,
    head,
    remoteSha: (branch = "main") => {
      try {
        return git(remote, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
      } catch {
        return null;
      }
    },
  };
}
type Repo = ReturnType<typeof makeRepo>;

/** Хук: номер вызова — первый свободный каталог `call.N`, выход — по
 * файлу `go.N`. Временный каталог удалён — хук не остаётся висеть. */
function gate(t: TestContext, repo: Repo, hook = "pre-receive") {
  const dir = join(repo.root, `gate-${hook}`);
  mkdirSync(dir);
  const file = join(repo.remote, "hooks", hook);
  writeFileSync(
    file,
    `#!/bin/sh
d="${dir}"
n=1
while ! mkdir "$d/call.$n" 2>/dev/null; do
  [ -d "$d" ] || exit 1
  n=$((n+1))
done
while [ ! -e "$d/go.$n" ] && [ ! -e "$d/go.all" ]; do
  [ -d "$d" ] || exit 1
  sleep 0.02
done
exit 0
`,
  );
  chmodSync(file, 0o755);
  const open = (n: number | "all") => {
    if (existsSync(dir)) writeFileSync(join(dir, `go.${n}`), "");
  };
  t.after(() => open("all"));
  return {
    calls: () => readdirSync(dir).filter((f) => f.startsWith("call.")).length,
    open,
  };
}
type Gate = ReturnType<typeof gate>;

/** Отправка прежнего экземпляра — отдельный процесс `git -C <копия> push`. */
function oldPush(repo: Repo, branch = "main") {
  const child = spawn(
    "git",
    ["-C", repo.copy, "push", "origin", `${repo.head}:refs/heads/${branch}`],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, stderr })),
  );
  return { pid: child.pid!, done };
}

interface GitCall {
  args: string[];
  timeoutMs?: number;
}

function world(
  o: {
    action?: "push" | "pr";
    target?: string;
    prProvider?: unknown;
    held?: () => CopyHeldByGitResult;
  } = {},
) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const inst = createInstanceState("orch-demo");
  const hooksDir = makeTempDir("rel-retry-tok-");
  const real = createCmd();
  const sent: string[] = [];
  const comments: string[] = [];
  const statuses: string[] = [];
  /** Комментарии задачи с вердиктами ревью. */
  const verdicts: Record<string, string>[] = [];
  const infos: string[] = [];
  const pushes: BbCliResult[] = [];
  const lsRemotes: GitCall[] = [];
  const ghCalls: string[][] = [];
  const prs: Record<string, unknown>[] = [];
  const counts = { doctor: 0, held: 0 };
  /** Подмены отдельных вызовов; `run` — настоящий вызов. */
  const on: {
    push?: (run: () => Promise<BbCliResult>, call: GitCall) => Promise<BbCliResult>;
    lsRemote?: () => BbCliResult;
    prCreate?: () => BbCliResult;
  } = {};
  const clock = { now: () => Date.now() };
  const tokens = () => readdirSync(hooksDir).filter((f) => f.startsWith("push-token"));

  const gh = (args: string[]): BbCliResult => {
    ghCalls.push(args);
    if (args[1] === "list") return ok(JSON.stringify(prs));
    if (args[1] === "create") {
      const res = on.prCreate?.();
      if (res) return res;
      prs.push({
        number: 7,
        url: PR_URL,
        headRefName: args[args.indexOf("--head") + 1],
        baseRefName: args[args.indexOf("--base") + 1],
        body: args[args.indexOf("--body") + 1],
      });
      return ok(`${PR_URL}\n`);
    }
    return ok(JSON.stringify({ state: "OPEN", mergeCommit: null }));
  };
  const cmd = {
    run: async (file: string, args: string[], opts?: CmdRunOptions) => {
      if (file === "gitleaks") return ok();
      if (file === "gh") return gh(args);
      const run = () => real.run(file, args, opts);
      if (file !== "git") return run();
      const call = { args: args.slice(2), timeoutMs: opts?.timeoutMs };
      if (call.args[0] === "push") {
        assert.equal(tokens().length, 1, "отправка идёт с токеном");
        const res = await (on.push ? on.push(run, call) : run());
        pushes.push(res);
        return res;
      }
      // Точное имя ветки спрашивает только сверка после отказа.
      if (call.args[0] === "ls-remote" && call.args[2]?.startsWith("refs/heads/")) {
        lsRemotes.push(call);
        return on.lsRemote?.() ?? run();
      }
      return run();
    },
  };
  const deps = {
    store,
    instanceState: inst,
    instanceId: inst.instanceId,
    now: () => clock.now(),
    cmd,
    localHostId: () => "h1",
    hooksDir: () => hooksDir,
    packetDir: () => hooksDir,
    hooksDoctor: async () => {
      counts.doctor++;
      return { ok: true };
    },
    ...(o.held
      ? {
          copyHeldByGit: async () => {
            counts.held++;
            return o.held!();
          },
        }
      : {}),
    bbCli: {
      run: async (args: string[]) => {
        if (args[0] === "tasks" && args[1] === "comment") comments.push(args.at(-1)!);
        if (args[0] === "tasks" && args[1] === "update") statuses.push(args.at(-1)!);
        if (args[0] === "tasks" && args[1] === "show") {
          return ok(JSON.stringify({
            task: { key: args[2], title: "Demo" },
            project: { id: "trk_1", linkedBbProjectId: PROJECT },
            comments: verdicts,
          }));
        }
        if (args[0] === "project" && args[1] === "list") return ok(projectList);
        return ok("{}");
      },
    },
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId }),
      send: async (a: { input: { text: string }[] }) => {
        sent.push(a.input[0]!.text.replace("[orchestrator] ", ""));
        return {};
      },
      output: async () => ({ output: '{"verdict":"APPROVE","findings":[]}' }),
      events: { list: async () => [] },
    },
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
      roleByThreadId: () => "orchestrator",
    },
    loadPolicy: async () => parsePolicy(POLICY),
    loadReleaseConfig: () =>
      parseReleaseConfig(
        JSON.stringify({
          commitIdentity: "Agent <agent@example.invalid>",
          defaults: {
            target: { action: o.action ?? "push", branch: o.target ?? "main" },
            checks: [],
            leaks: { public: false },
            ...(o.prProvider ? { prProvider: o.prProvider } : {}),
          },
          projects: { [PROJECT]: {} },
        }),
      ),
    log: { info: (m: string) => infos.push(m), warn: () => {} },
    t: T_RU,
  } as unknown as ReleaseDeps;
  let projectList = "[]";

  const insert = (repo: Repo, taskKey: string) =>
    store.insertRelease({
      taskKey,
      projectId: PROJECT,
      coordinatorThreadId: COORD,
      repoPath: repo.copy,
      branch: "feat",
      targetAction: o.action ?? "push",
      targetBranch: o.target ?? "main",
      settingsProjectId: PROJECT,
      repoRoot: repo.copy,
      hostId: "h1",
      commonDir: join(repo.copy, ".git"),
    }).id;

  return {
    db, store, inst, deps, sent, comments, statuses, verdicts, infos, pushes, lsRemotes,
    ghCalls, prs, counts, on, clock, tokens, insert,
    /** Строка, которую прежний экземпляр оставил в `publishing`. */
    publishing: (repo: Repo, taskKey = "DEMO-1") => {
      const id = insert(repo, taskKey);
      store.updateRelease(id, { status: "publishing", headSha: repo.head });
      return id;
    },
    useProject: (repo: Repo) => {
      projectList = JSON.stringify([
        {
          id: PROJECT,
          name: "Demo",
          sources: [
            { type: "local_path", hostId: "h1", path: repo.copy, isDefault: true },
          ],
        },
      ]);
    },
    row: (id: number) => store.getRelease(id)!,
    tick: () => pumpReleases(deps),
    waitLines: () => infos.filter((m) => /publish retry/.test(m)),
    /** Метки «идёт публикация» этой выкладки (HOME тестов изолирован). */
    marks: (id: number) => {
      const dir = join(homedir(), ".bb", "orchestrator-locks");
      return existsSync(dir)
        ? readdirSync(dir).filter((f) => f.startsWith("publish-") && f.endsWith(`-${id}.lock`))
        : [];
    },
  };
}
type World = ReturnType<typeof world>;

/** Такт, за который новая отправка не должна дойти до удалённой стороны.
 * Дошла — тест падает сразу, а не ждёт её в хуке. */
async function tickWithoutPush(w: World, g: Gate) {
  let settled = false;
  const tick = w.tick().finally(() => (settled = true));
  tick.catch(() => {});
  while (!settled) {
    assert.equal(g.calls(), 1, "запущена вторая отправка");
    await sleep(5);
  }
  assert.equal(g.calls(), 1, "запущена вторая отправка");
  return tick;
}

function assertPublished(w: World, repo: Repo, id: number): void {
  const row = w.row(id);
  assert.equal(row.status, "published", row.error ?? "");
  assert.equal(row.published_sha, repo.head);
  assert.equal(w.sent.length, 1, JSON.stringify(w.sent));
  assert.match(w.sent[0]!, /^выложено DEMO-1: /);
  assert.ok(![...w.sent, ...w.comments].some((m) => /упала на публикации|cannot lock ref/.test(m)));
  assert.equal(repo.remoteSha(), repo.head);
  assert.equal(git(repo.remote, ["rev-list", "--count", `${repo.base}..main`]), "1");
  assert.deepEqual(w.tokens(), []);
}

function assertFailed(w: World, id: number, original: RegExp): void {
  const row = w.row(id);
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", original);
  assert.equal(w.sent.length, 1, JSON.stringify(w.sent));
  assert.match(w.sent[0]!, /упала на публикации/);
  assert.match(w.sent[0]!, original);
  assert.doesNotMatch(w.sent[0]! + row.error, /ls-remote/);
  assert.deepEqual(w.tokens(), []);
}

/** Отправка дошла, а клиент получил отказ. */
const landedButRefused = (w: World) => {
  w.on.push = async (run) => {
    const res = await run();
    assert.equal(res.exitCode, 0, res.stderr);
    return refused("demo-refusal");
  };
};

// ── П.1: ожидание ─────────────────────────────────────────────────────

test("P1: живой git push в копии — три такта без второй отправки и без записей", async (t) => {
  const repo = makeRepo();
  const g = gate(t, repo);
  const w = world();
  const id = w.publishing(repo);
  const old = oldPush(repo);
  await until(() => g.calls() === 1, "старая отправка в хуке");
  const before = w.row(id);
  for (let i = 0; i < 3; i += 1) {
    const s = await tickWithoutPush(w, g);
    assert.equal(s.failed, 0);
  }
  assert.deepEqual(w.row(id), before);
  assert.deepEqual([w.sent, w.comments, w.statuses], [[], [], []]);
  g.open("all");
  await old.done;
});

test("P2: ожидание — до метки, токена, doctor и провайдера PR", async () => {
  const repo = makeRepo();
  const w = world({ action: "pr", held: () => ({ held: true, pid: 4242, subcommand: "push" }) });
  const id = w.publishing(repo);
  // Метка пишется и снимается внутри публикации: след — занятый ею каталог.
  let marked = false;
  const get = w.store.getRelease.bind(w.store);
  w.store.getRelease = (rid: number) => {
    marked ||= w.marks(id).length > 0;
    return get(rid);
  };
  await w.tick();
  assert.equal(marked, false);
  assert.deepEqual(w.marks(id), []);
  assert.deepEqual(w.tokens(), []);
  assert.equal(w.counts.doctor, 0);
  assert.deepEqual(w.ghCalls, []);
  assert.equal(w.pushes.length, 0);
  assert.equal(w.counts.held, 1);
});

test("P3: копия освободилась — публикация следующим тактом, одна строка", async () => {
  const repo = makeRepo();
  let held = true;
  const w = world({
    held: () => (held ? { held: true, pid: 4242, subcommand: "push" } : { held: false }),
  });
  const id = w.publishing(repo);
  await w.tick();
  assert.equal(w.row(id).status, "publishing");
  held = false;
  await w.tick();
  assertPublished(w, repo, id);
});

test("P4: проверить процессы нельзя — ждём до 15 минут возраста записи", async () => {
  const repo = makeRepo();
  const w = world({ held: () => ({ held: "unknown" }) });
  const id = w.publishing(repo);
  const at = w.row(id).updated_at;
  w.clock.now = () => at + 14 * 60_000;
  await w.tick();
  assert.equal(w.row(id).status, "publishing");
  assert.equal(w.pushes.length, 0);
  assert.equal(w.waitLines().length, 1);
  assert.equal(UNKNOWN_GIT_GRACE_MS, 15 * 60_000);
  w.clock.now = () => at + 15 * 60_000;
  await w.tick();
  assertPublished(w, repo, id);
});

test("P5: занятая копия не задерживает чужую выкладку в том же такте", async () => {
  const busy = makeRepo();
  const free = makeRepo();
  const w = world();
  w.deps.copyHeldByGit = async (path) =>
    path === busy.copy ? { held: true, pid: 4242, subcommand: "push" } : { held: false };
  const first = w.publishing(busy, "DEMO-1");
  const second = w.publishing(free, "DEMO-2");
  const s = await w.tick();
  assert.equal(s.published, 1);
  assert.equal(w.row(first).status, "publishing");
  assert.equal(w.row(second).status, "published");
  assert.equal(busy.remoteSha(), busy.base);
  assert.equal(free.remoteSha(), free.head);
});

test("P6: публикация по вердикту этого же такта не проверяется", async () => {
  const repo = makeRepo();
  const w = world({ held: () => ({ held: true, pid: 4242, subcommand: "push" }) });
  const audit = w.store.insert({
    taskKey: "DEMO-1",
    projectId: PROJECT,
    coordinatorThreadId: COORD,
    level: "release-audit",
    route: "r",
    preset: "p",
    provider: "codex",
  });
  w.store.setThreadInfo(audit.id, "thr_demo_audit");
  w.store.setStatus(audit.id, "done");
  const id = w.insert(repo, "DEMO-1");
  w.store.updateRelease(id, { headSha: repo.head, auditDelegationId: audit.id });
  assert.equal(w.row(id).status, "auditing");
  await w.tick();
  assert.equal(w.counts.held, 0);
  assertPublished(w, repo, id);
});

test("P7: одна запись в журнале на выкладку, отметка снимается", async () => {
  const repo = makeRepo();
  let held = true;
  const w = world({
    held: () => (held ? { held: true, pid: 4242, subcommand: "push" } : { held: false }),
  });
  const id = w.publishing(repo);
  for (let i = 0; i < 5; i += 1) await w.tick();
  assert.deepEqual([...w.inst.publishWaits], [id]);
  held = false;
  await w.tick();
  assertPublished(w, repo, id);
  assert.equal(w.waitLines().length, 1);
  const line = w.waitLines()[0]!;
  for (const part of ["DEMO-1", "4242", "git push"]) assert.ok(line.includes(part), line);
  assert.doesNotMatch(line, /\//, "путей в записи нет");
  assert.equal(w.inst.publishWaits.size, 0);
});

test("P7: строка вышла из publishing другим путём — отметка снимается", async () => {
  const repo = makeRepo();
  const w = world({ held: () => ({ held: true, pid: 4242, subcommand: "push" }) });
  const id = w.publishing(repo);
  await w.tick();
  assert.deepEqual([...w.inst.publishWaits], [id]);
  w.store.transitionReleaseStatus(id, ["publishing"], "failed", "demo");
  await w.tick();
  assert.equal(w.inst.publishWaits.size, 0);
  assert.equal(w.counts.held, 1);
});

test("P8: читающий git в копии и git commit в другом репозитории не держат", async (t) => {
  const repo = makeRepo();
  const other = makeRepo();
  const spawned = (command: string, env: Record<string, string>) => {
    const p = spawn("sh", ["-c", command], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ...env },
    });
    t.after(() => {
      try {
        process.kill(-p.pid!, "SIGKILL");
      } catch {
        /* уже закончился */
      }
    });
    return p;
  };
  // Вывод больше буфера канала, «пейджер» его не читает — git log стоит.
  const log = spawned('git -C "$COPY" log --format="format:$PAD" | sleep 60', {
    COPY: repo.copy,
    PAD: "x".repeat(100_000),
  });
  const editing = join(other.root, "editing");
  const commitProc = spawned('git -C "$COPY" commit --allow-empty', {
    COPY: other.copy,
    GIT_EDITOR: `touch ${editing}; sleep 60; :`,
  });
  await until(() => existsSync(editing), "git commit ждёт редактор");
  const readers = () =>
    execFileSync("ps", ["-eo", "args"], { encoding: "utf8", maxBuffer: 64 << 20 })
      .split("\n")
      .filter((l) => l.includes(`git -C ${repo.copy} log`)).length;
  await until(() => readers() === 1, "git log ждёт читателя");
  const busy = await copyHeldByGit(other.copy);
  assert.equal(busy.held, true, "git commit жив и держит свою копию");
  const w = world();
  const id = w.publishing(repo);
  await w.tick();
  assertPublished(w, repo, id);
  assert.equal(readers(), 1);
  assert.equal(log.exitCode, null);
  assert.equal(commitProc.exitCode, null);
});

test("P9: pr — провайдер не вызван, пока отправка ветки выпуска идёт", async (t) => {
  const repo = makeRepo();
  const g = gate(t, repo);
  const w = world({ action: "pr" });
  const id = w.publishing(repo);
  const old = oldPush(repo, "feat");
  await until(() => g.calls() === 1, "старая отправка в хуке");
  await tickWithoutPush(w, g);
  await tickWithoutPush(w, g);
  assert.deepEqual(w.ghCalls, []);
  g.open(1);
  assert.equal((await old.done).code, 0);
  await w.tick();
  assert.equal(w.row(id).status, "published");
  assert.equal(w.ghCalls.filter((a) => a[1] === "create").length, 1);
  assert.equal(w.prs.length, 1);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!, /^PR открыт DEMO-1: /);
});

// ── П.2: сверка ───────────────────────────────────────────────────────

test("V1: push — отказ при ветке на нужном коммите это успех", async () => {
  const repo = makeRepo();
  const w = world();
  landedButRefused(w);
  const id = w.publishing(repo);
  const s = await w.tick();
  assert.equal(s.failed, 0);
  assertPublished(w, repo, id);
  assert.deepEqual(w.statuses, ["done"]);
  assert.ok(![...w.sent, ...w.comments].some((m) => m.includes("demo-refusal")));
  assert.equal(w.lsRemotes.length, 1);
  const lines = w.infos.filter((m) => m.includes(repo.head.slice(0, 7)));
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("main") && !lines[0]!.includes(repo.head.slice(0, 8)));
});

/** Скрипты провайдера `command`: вызовы — в `calls`, открытый PR — в `open`. */
function prTools() {
  const dir = makeTempDir("rel-retry-pr-");
  const tool = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\nD="${dir}"\necho ${name} >> "$D/calls"\n${body}\n`);
    chmodSync(file, 0o755);
    return [file];
  };
  return {
    prProvider: {
      type: "command",
      create: tool("create", `cat >/dev/null; echo ${PR_URL}`),
      view: tool("view", `echo '{"state":"OPEN","mergeCommit":null}'`),
      find: tool("find", `cat "$D/open" 2>/dev/null || true`),
    },
    setOpen: () => writeFileSync(join(dir, "open"), PR_URL),
    creates: () =>
      readFileSync(join(dir, "calls"), "utf8").split("\n").filter((l) => l === "create").length,
  };
}

for (const kind of ["github", "command", "none"] as const) {
  for (const existing of kind === "none" ? [false] : [false, true]) {
    test(`V2: pr/${kind}${existing ? ", PR уже открыт" : ""} — отказ при ветке на месте, дальше как обычно`, async () => {
      const repo = makeRepo();
      const tools = prTools();
      const w = world({
        action: "pr",
        prProvider: kind === "command" ? tools.prProvider : { type: kind },
      });
      if (existing) {
        // Прошлая выкладка этой задачи открыла PR; её строка уже отправлена.
        const prev = w.insert(repo, "DEMO-1");
        w.store.updateRelease(prev, { status: "published", prUrl: PR_URL, publishBranch: "feat" });
        w.db.prepare("UPDATE releases SET notified_at = 1 WHERE id = ?").run(prev);
        tools.setOpen();
        w.prs.push({
          number: 7,
          url: PR_URL,
          headRefName: "feat",
          baseRefName: "main",
          body: `BB-Thread: ${COORD}`,
        });
      }
      landedButRefused(w);
      const id = w.publishing(repo);
      await w.tick();
      const row = w.row(id);
      assert.equal(row.status, "published", row.error ?? "");
      assert.equal(row.published_sha, repo.head);
      assert.equal(row.publish_branch, "feat");
      assert.equal(repo.remoteSha("feat"), repo.head);
      assert.equal(row.pr_url, kind === "none" ? null : PR_URL);
      const creates =
        kind === "github"
          ? w.ghCalls.filter((a) => a[1] === "create").length
          : kind === "command"
            ? tools.creates()
            : w.ghCalls.length;
      assert.equal(creates, kind === "none" || existing ? 0 : 1);
      assert.equal(w.sent.length, 1, JSON.stringify(w.sent));
      assert.match(
        w.sent[0]!,
        kind === "none" ? /^ветка опубликована / : existing ? /^PR обновлён / : /^PR открыт /,
      );
      assert.ok(!w.sent[0]!.includes("demo-refusal"));
      assert.deepEqual(w.statuses, ["in_review"]);
      assert.deepEqual(w.tokens(), []);
    });
  }
}

test("V3: pr — ветка на месте, PR не создался: отказ с ошибкой провайдера", async () => {
  const repo = makeRepo();
  const w = world({ action: "pr" });
  landedButRefused(w);
  w.on.prCreate = () => refused("demo-provider-down");
  const id = w.publishing(repo);
  await w.tick();
  assert.equal(repo.remoteSha("feat"), repo.head);
  assertFailed(w, id, /demo-provider-down/);
  assert.doesNotMatch(w.sent[0]! + w.row(id).error, /git push|demo-refusal/);
});

for (const missing of [false, true]) {
  test(`V4: ${missing ? "удалённой ветки нет" : "ветка на другом коммите"} — исходный отказ, попытка в графе`, async () => {
    const repo = makeRepo();
    const w = world({ target: missing ? "fresh" : "main" });
    w.on.push = async () => refused("demo-refusal");
    w.store.insertTask({
      taskKey: "DEMO-1",
      projectId: PROJECT,
      coordinatorThreadId: COORD,
      route: "feature",
      level: "medium",
    });
    w.db
      .prepare("UPDATE task_queue SET node = 'release', status = 'running' WHERE task_key = ?")
      .run("DEMO-1");
    w.store.eventObserver = (kind, doc) =>
      shadowObserveStoreEvent(w.store, kind, doc as Record<string, unknown>, {
        getMode: () => "shadow",
      });
    const id = w.publishing(repo);
    await w.tick();
    assertFailed(w, id, /git push .*demo-refusal/);
    assert.equal(w.lsRemotes.length, 1);
    assert.equal(w.store.getTask("DEMO-1")!.release_attempts, 1);
  });
}

for (const [name, stderr] of [
  ["упал", "fatal: demo-remote-down"],
  ["не ответил за срок", "timed out after 60000ms\n"],
] as const) {
  test(`V5: ls-remote ${name} — исходный отказ git push`, async () => {
    const repo = makeRepo();
    const w = world();
    landedButRefused(w); // без ответа ls-remote успех не подтверждён
    w.on.lsRemote = () => refused(stderr);
    const id = w.publishing(repo);
    await w.tick();
    assertFailed(w, id, /demo-refusal/);
    assert.doesNotMatch(w.sent[0]!, /demo-remote-down|timed out/);
    assert.deepEqual(
      w.lsRemotes.map((c) => [c.args, c.timeoutMs]),
      [[["ls-remote", "origin", "refs/heads/main"], 60_000]],
    );
  });
}

test("V6: git push оборван по сроку уже после приёма — published", async (t) => {
  const repo = makeRepo();
  // post-receive: ветка уже обновлена, клиент ещё ждёт ответа.
  const g = gate(t, repo, "post-receive");
  const w = world();
  w.on.push = async (_run, call) => {
    assert.equal(call.timeoutMs, 300_000);
    const child = spawn("git", ["-C", repo.copy, ...call.args], { stdio: "ignore" });
    const closed = new Promise((r) => child.on("close", r));
    await until(() => g.calls() === 1, "приём на удалённой стороне");
    child.kill("SIGKILL");
    await closed;
    g.open("all");
    return refused("timed out after 300000ms\n");
  };
  const id = w.publishing(repo);
  await w.tick();
  assertPublished(w, repo, id);
});

test("V7: чужая ссылка с тем же окончанием имени — не успех", async () => {
  const repo = makeRepo();
  git(repo.copy, ["push", "-q", "origin", `${repo.head}:refs/heads/x/refs/heads/main`]);
  assert.ok(
    git(repo.copy, ["ls-remote", "origin", "refs/heads/main"]).includes(
      `${repo.head}\trefs/heads/x/refs/heads/main`,
    ),
    "ls-remote действительно возвращает чужую ссылку",
  );
  const w = world();
  w.on.push = async () => refused("demo-refusal");
  const id = w.publishing(repo);
  await w.tick();
  assertFailed(w, id, /demo-refusal/);
});

test("V8: поверх лёг следующий коммит — прежний отказ, повтор «уже в целевой ветке»", async () => {
  const repo = makeRepo();
  const next = join(repo.root, "next");
  git(repo.copy, ["push", "-q", "origin", `${repo.head}:refs/heads/main`]);
  git(repo.root, ["clone", "-q", repo.remote, next]);
  git(next, ["config", "user.name", "Agent"]);
  git(next, ["config", "user.email", "agent@example.invalid"]);
  const top = commit(next, "next.txt");
  git(next, ["push", "-q", "origin", "main"]);
  const w = world();
  const id = w.publishing(repo);
  await w.tick();
  assertFailed(w, id, /rejected/);
  assert.equal(repo.remoteSha(), top);

  w.useProject(repo);
  const exec = w.store.insert({
    taskKey: "DEMO-1",
    projectId: PROJECT,
    coordinatorThreadId: COORD,
    level: "medium",
    route: "r",
    preset: "p",
    provider: "codex",
  });
  w.store.setThreadInfo(exec.id, "thr_demo_exec");
  w.store.setRoundResult(exec.id, { branch: "feat", sha: repo.head, commits: 1, dirty: false });
  w.store.setStatus(exec.id, "done");
  const review = w.store.insert({
    taskKey: "DEMO-1",
    projectId: PROJECT,
    coordinatorThreadId: COORD,
    level: "review",
    route: "r",
    preset: "p",
    provider: "codex",
    continueFrom: repo.head,
  });
  w.store.setThreadInfo(review.id, "thr_demo_rev");
  w.store.setStatus(review.id, "done");
  w.verdicts.push({
    id: "c1",
    kind: "agent",
    threadId: "thr_demo_rev",
    body: '{"verdict":"OK","blockers":0}',
    createdAt: new Date(Date.now() + 1000).toISOString(),
  });
  assert.ok(w.store.markMergedUpstream(exec.id, repo.head, "origin/main", repo.head));
  w.sent.length = 0;
  const res = await runRelease(
    {
      taskKey: "DEMO-1",
      caller: {
        threadId: COORD,
        projectId: PROJECT,
        parentThreadId: null,
        title: null,
        originPluginId: null,
      },
    } as never,
    w.deps,
  );
  assert.equal(res.status, "published");
  assert.equal(w.pushes.length, 1, "повтор ничего не отправляет");
  assert.equal(w.sent.length, 1, JSON.stringify(w.sent));
  assert.match(w.sent[0]!, /^выложено DEMO-1: уже в main/);
});

test("V9: отправка прошла — сверки нет, токена после возврата нет", async () => {
  const repo = makeRepo();
  const w = world();
  const id = w.publishing(repo);
  await w.tick();
  assert.equal(w.pushes[0]!.exitCode, 0);
  assert.equal(w.lsRemotes.length, 0);
  assertPublished(w, repo, id);
});

// ── Гонка, 20 раз подряд ──────────────────────────────────────────────

test(`S1: повтор ждёт старую отправку — ${REPEATS} раз подряд`, async (t) => {
  for (let i = 1; i <= REPEATS; i += 1) {
    const repo = makeRepo();
    const g = gate(t, repo);
    const w = world(); // настоящий copyHeldByGit
    const id = w.publishing(repo);
    const old = oldPush(repo);
    await until(() => g.calls() === 1, `старая отправка в хуке (${i})`);
    await tickWithoutPush(w, g);
    await tickWithoutPush(w, g);
    assert.equal(w.row(id).status, "publishing");
    g.open(1);
    assert.equal((await old.done).code, 0);
    await w.tick();
    assertPublished(w, repo, id);
  }
});

/** Обе отправки прочли старую ветку и стоят в хуке: 1 — старая, 2 — насоса. */
async function bothInHook(t: TestContext) {
  const repo = makeRepo();
  const g = gate(t, repo);
  const w = world({ held: () => ({ held: false }) });
  const id = w.publishing(repo);
  const old = oldPush(repo);
  await until(() => g.calls() === 1, "старая отправка в хуке");
  const tick = w.tick();
  tick.catch(() => {});
  await until(() => g.calls() === 2, "отправка насоса в хуке");
  return { repo, g, w, id, old, tick };
}

test(`S2: обе отправки идут, первой проходит старая — ${REPEATS} раз подряд`, async (t) => {
  for (let i = 1; i <= REPEATS; i += 1) {
    const { repo, g, w, id, old, tick } = await bothInHook(t);
    g.open(1);
    assert.equal((await old.done).code, 0);
    g.open(2);
    await tick;
    assert.equal(w.pushes.length, 1);
    assert.equal(w.pushes[0]!.exitCode, 1, `отправка насоса обязана проиграть (${i})`);
    assert.match(w.pushes[0]!.stderr, /cannot lock ref/);
    assertPublished(w, repo, id);
  }
});

test(`S3: обе отправки идут, первой проходит отправка насоса — ${REPEATS} раз подряд`, async (t) => {
  for (let i = 1; i <= REPEATS; i += 1) {
    const { repo, g, w, id, old, tick } = await bothInHook(t);
    g.open(2);
    await tick;
    assert.equal(w.pushes[0]!.exitCode, 0);
    g.open(1);
    const lost = await old.done;
    assert.equal(lost.code, 1, `старая отправка обязана проиграть (${i})`);
    assert.match(lost.stderr, /cannot lock ref/);
    await w.tick();
    assertPublished(w, repo, id);
  }
});
