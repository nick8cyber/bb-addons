/**
 * §31.9 (r34.24, PLUG-447): Фиксация договора при одобрении ревью спеки.
 * Обязательные тесты приёмки 1–6 (в shadow и strict), а также интеграция через сторож.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { runDelegate } from "../src/delegate.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { parsePolicy, type PolicyLoad } from "../src/policy.js";
import type { BbCli } from "../src/bb-cli.js";
import {
  materializeSpecReviewContractOnVerdict,
  verifySpecBeforeCodeGate,
  verifyReleaseDocumentsGate,
  resolveRepoIdentity,
} from "../src/spec-gate.js";
import {
  createWatchdog,
  type WatchdogDeps,
  type WatchdogThreadDto,
  type WatchdogThreadEvent,
  type WatchdogThreads,
} from "../src/watchdog.js";
import { runRunQueue } from "../src/workgraph.js";

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
  specBeforeCode: true,
  limits: { maxActive: 5 },
  levels: {
    simple: { chain: ["simple"] },
    complex: { chain: ["complex"] },
    review: { role: "auditor", chain: ["review-route"] },
  },
  routes: {
    simple: { preset: "simple", provider: "acp-opencode" },
    complex: { preset: "complex", provider: "acp-devin" },
    "review-route": { preset: "auditor", provider: "acp-devin" },
  },
});

function createGitRepo(): { dir: string; run: (args: string[]) => string; cmd: CmdRunner } {
  const dir = makeTempDir("spec-mat-");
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
  return { dir, run, cmd };
}

function setupStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

// ── Тест 1: auto mode + OK/0 вердикт (shadow & strict) ───────────────────
for (const mode of ["shadow", "strict"] as const) {
  test(`§31.9 [${mode}] Тест 1: auto mode + OK/0 -> немедленный договор в task_spec_contracts и spec_contract_at`, async () => {
    const { dir, run, cmd } = createGitRepo();
    mkdirSync(join(dir, "docs/specs"), { recursive: true });
    writeFileSync(join(dir, "docs/specs/MAT-1.md"), "# Spec base\n");
    run(["add", "."]);
    run(["commit", "-qm", "base"]);
    const baseSha = run(["rev-parse", "HEAD"]).trim();

    writeFileSync(join(dir, "docs/specs/MAT-1.md"), "# Spec rev 1\n");
    run(["commit", "-qam", "docs: rev 1"]);
    const specSha = run(["rev-parse", "HEAD"]).trim();
    const repoId = (await resolveRepoIdentity(cmd, dir))!;

    const store = setupStore();
    store.insertTask({
      taskKey: "MAT-1",
      projectId: "proj_mat",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    });

    const d = store.insert({
      taskKey: "MAT-1",
      projectId: "proj_mat",
      coordinatorThreadId: "thr_coord",
      level: "review",
      route: "review-route",
      preset: "auditor",
      provider: "acp-devin",
      round: 1,
      continueFrom: specSha,
      explicitRoute: false,
      noCode: true,
      attach: JSON.stringify({
        kind: "spec_review",
        taskKey: "MAT-1",
        projectId: "proj_mat",
        repo: repoId,
        baseSha,
        headSha: specSha,
        specPaths: ["docs/specs/MAT-1.md"],
      }),
    });

    store.setStatus(d.id, "running");

    // Имитируем переход делегирования в done с вердиктом OK/0
    let verdictClaimed = false;
    const moved = store.setStatusIf(d.id, "running", "done", {
      reviewVerdict: { verdict: "OK", blockers: 0 },
      onVerdictClaimed: () => {
        verdictClaimed = true;
      },
    });
    assert.ok(moved);
    assert.ok(verdictClaimed);

    const finished = store.get(d.id)!;
    const policy = parsePolicy(POLICY_TEXT).policy;

    const ok = await materializeSpecReviewContractOnVerdict({
      store,
      delegation: finished,
      cmd,
      approvalMode: "auto",
      policy,
      project: { id: "proj_mat" },
      workGraphMode: mode,
    });
    assert.ok(ok, "materializeSpecReviewContractOnVerdict должен вернуть true");

    // 1) Договор появился сразу после перехода в done, до любой раздачи кода
    const contract = store.getSpecContract("MAT-1");
    assert.ok(contract, "договор должен быть создан в task_spec_contracts");
    assert.equal(contract.spec_sha, specSha);
    assert.equal(contract.prepared_base_sha, baseSha);
    assert.equal(contract.spec_path, "docs/specs/MAT-1.md");
    assert.ok(contract.approval_id?.startsWith("appr:proj_mat:MAT-1:"));

    // 2) Отметка spec_contract_at выставлена на делегировании
    const refreshedDel = store.get(d.id)!;
    assert.ok(refreshedDel.spec_contract_at != null, "spec_contract_at должен быть выставлен");

    // 3) task_queue обновлён
    const tRow = store.getTask("MAT-1")!;
    assert.equal(tRow.spec_sha, specSha);
    const pl = JSON.parse(tRow.payload!);
    assert.equal(pl.approval_id, contract.approval_id);

    // 4) Следующий delegate (verifySpecBeforeCodeGate) проходит гейт без создания новой записи
    const savedUpdatedAt = contract.updated_at;
    const gateRes = await verifySpecBeforeCodeGate({
      taskKey: "MAT-1",
      role: "executor",
      level: "complex",
      store,
      cmd,
      repoRoot: dir,
      workGraphMode: mode,
      baseSha: specSha,
      approvalMode: "auto",
      policy,
      project: { id: "proj_mat" } as any,
    });
    assert.ok(gateRes && gateRes.contract);
    assert.equal(gateRes.contract.specSha, specSha);

    const contractAfterGate = store.getSpecContract("MAT-1")!;
    assert.equal(
      contractAfterGate.updated_at,
      savedUpdatedAt,
      "updated_at договора не должен меняться при вызове гейта кода",
    );
  });
}

// ── Тест 2: CHANGES или blockers > 0 -> строк не прибавилось ─────────────
test("§31.9 Тест 2: вердикт CHANGES или blockers > 0 -> договор не создаётся", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-2.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  writeFileSync(join(dir, "docs/specs/MAT-2.md"), "# Spec rev 1\n");
  run(["commit", "-qam", "docs: rev 1"]);
  const specSha = run(["rev-parse", "HEAD"]).trim();
  const repoId = (await resolveRepoIdentity(cmd, dir))!;

  const store = setupStore();
  const d = store.insert({
    taskKey: "MAT-2",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-2",
      projectId: "proj_mat",
      repo: repoId,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-2.md"],
    }),
  });
  store.setStatus(d.id, "running");

  // CHANGES вердикт
  store.setStatusIf(d.id, "running", "done", {
    reviewVerdict: { verdict: "CHANGES", blockers: 2 },
  });

  const okChanges = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d.id)!,
    cmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  assert.equal(okChanges, false);
  assert.equal(store.getSpecContract("MAT-2"), null);
  assert.equal(store.get(d.id)!.spec_contract_at, null);

  // OK, но blockers = 1
  const d2 = store.insert({
    taskKey: "MAT-2B",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-2B",
      projectId: "proj_mat",
      repo: repoId,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-2.md"],
    }),
  });
  store.setStatus(d2.id, "running");
  store.setStatusIf(d2.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 1 },
  });

  const okBlockers = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d2.id)!,
    cmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  assert.equal(okBlockers, false);
  assert.equal(store.getSpecContract("MAT-2B"), null);
  assert.equal(store.get(d2.id)!.spec_contract_at, null);

  // OK без числа блокеров (blockers = null): неизвестное — не ноль (§31.4)
  const d3 = store.insert({
    taskKey: "MAT-2C",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-2C",
      projectId: "proj_mat",
      repo: repoId,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-2.md"],
    }),
  });
  store.setStatus(d3.id, "running");
  store.setStatusIf(d3.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: null },
  });
  const okNullBlockers = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d3.id)!,
    reviewVerdict: { verdict: "OK", blockers: null },
    cmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  assert.equal(okNullBlockers, false);
  assert.equal(store.getSpecContract("MAT-2C"), null);
  assert.equal(store.get(d3.id)!.spec_contract_at, null);
});

// ── Тест 3: manual mode -> строки нет, гейт кода отклоняет до approve ─────
test("§31.9 Тест 3: manual mode -> договор не создаётся, гейт отклоняет до approve", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-3.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  writeFileSync(join(dir, "docs/specs/MAT-3.md"), "# Spec rev 1\n");
  run(["commit", "-qam", "docs: rev 1"]);
  const specSha = run(["rev-parse", "HEAD"]).trim();
  const repoId = (await resolveRepoIdentity(cmd, dir))!;

  const store = setupStore();
  store.insertTask({
    taskKey: "MAT-3",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "manual",
  });

  const d = store.insert({
    taskKey: "MAT-3",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-3",
      projectId: "proj_mat",
      repo: repoId,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-3.md"],
    }),
  });
  store.setStatus(d.id, "running");
  store.setStatusIf(d.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  const ok = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d.id)!,
    cmd,
    approvalMode: "manual",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  assert.equal(ok, false);
  assert.equal(store.getSpecContract("MAT-3"), null);
  assert.equal(store.get(d.id)!.spec_contract_at, null);

  // Гейт кода отклоняет до approve
  let rejected = false;
  try {
    await verifySpecBeforeCodeGate({
      taskKey: "MAT-3",
      role: "executor",
      level: "complex",
      store,
      cmd,
      repoRoot: dir,
      workGraphMode: "shadow",
      baseSha: specSha,
      approvalMode: "manual",
      policy: parsePolicy(POLICY_TEXT).policy,
      project: { id: "proj_mat" } as any,
    });
  } catch (e: any) {
    rejected = e.code === "spec-gate-violation";
  }
  assert.ok(rejected, "гейт кода в manual режиме обязан отклонить задачу без approve");

  // Гейт выкладки договор не пишет (§31.9: договор фиксирует только сторож
  // по вердикту ревью): принятое ревью спеки на публикуемом коммите в manual
  // не создаёт строку task_spec_contracts, каким бы ни был исход гейта.
  await verifyReleaseDocumentsGate({
    taskKey: "MAT-3",
    store,
    cmd,
    repoRoot: dir,
    publishedSha: specSha,
    workGraphMode: "shadow",
    policy: parsePolicy(POLICY_TEXT).policy,
  }).catch(() => undefined);
  assert.equal(store.getSpecContract("MAT-3"), null, "гейт выкладки не пишет договор");
});

// ── Тест 4: Диапазон с коммитом кода -> строки нет ───────────────────────
test("§31.9 Тест 4: диапазон с коммитом кода -> фиксация договора отклоняется", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-4.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  // Первый коммит в диапазоне затрагивает файл кода!
  writeFileSync(join(dir, "src-code.ts"), "export const x = 1;\n");
  run(["add", "."]);
  run(["commit", "-qm", "code change"]);

  // Второй коммит затрагивает спеку
  writeFileSync(join(dir, "docs/specs/MAT-4.md"), "# Spec rev 1\n");
  run(["commit", "-qam", "docs: rev 1"]);
  const specSha = run(["rev-parse", "HEAD"]).trim();
  const repoId = (await resolveRepoIdentity(cmd, dir))!;

  const store = setupStore();
  const d = store.insert({
    taskKey: "MAT-4",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-4",
      projectId: "proj_mat",
      repo: repoId,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-4.md"],
    }),
  });
  store.setStatus(d.id, "running");
  store.setStatusIf(d.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  const warnings: string[] = [];
  const materializeOpts = {
    store,
    delegation: store.get(d.id)!,
    approvalMode: "auto" as const,
    policy: parsePolicy(POLICY_TEXT).policy,
    log: { warn: (message: string) => warnings.push(message) },
  };
  assert.equal(await materializeSpecReviewContractOnVerdict(materializeOpts), false);
  assert.match(warnings[0] ?? "", /MAT-4: git runner unavailable/);

  const ok = await materializeSpecReviewContractOnVerdict({ ...materializeOpts, cmd });
  assert.equal(ok, false, "диапазон с кодом должен вернуть false");
  assert.match(warnings[1] ?? "", /MAT-4: spec review range .+ failed validation/);
  assert.equal(store.getSpecContract("MAT-4"), null);
  assert.equal(store.get(d.id)!.spec_contract_at, null);
});

// ── Тест 5: Оживление и повторное завершение -> без повторной записи ───────
test("§31.9 Тест 5: оживление и повторное завершение не создают дубликата и не восстанавливают отозванное одобрение", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-5.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  writeFileSync(join(dir, "docs/specs/MAT-5.md"), "# Spec rev 1\n");
  run(["commit", "-qam", "docs: rev 1"]);
  const specSha = run(["rev-parse", "HEAD"]).trim();
  const repoId = (await resolveRepoIdentity(cmd, dir))!;

  const store = setupStore();
  store.insertTask({
    taskKey: "MAT-5",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    route: "fix",
    level: "complex",
    confirmationMode: "auto",
    payload: "{}",
  });
  const insertReview = (round: number) => store.insert({
    taskKey: "MAT-5",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-5",
      projectId: "proj_mat",
      repo: repoId,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-5.md"],
    }),
  });
  const d = insertReview(1);
  store.setStatus(d.id, "running");

  // 1-е завершение
  let claimed1 = false;
  store.setStatusIf(d.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
    onVerdictClaimed: () => {
      claimed1 = true;
    },
  });
  assert.ok(claimed1);
  await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d.id)!,
    cmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  const contract1 = store.getSpecContract("MAT-5")!;
  assert.ok(contract1.approval_id);
  assert.equal(contract1.kind, "behavior_change");
  const specContractAt1 = store.get(d.id)!.spec_contract_at;
  assert.ok(specContractAt1);

  // Оживление
  assert.ok(store.revive(d.id));
  assert.equal(store.get(d.id)!.status, "running");

  // 2-е завершение: onVerdictClaimed НЕ вызывается, так как verdict_event_at уже занят
  let claimed2 = false;
  store.setStatusIf(d.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
    onVerdictClaimed: () => {
      claimed2 = true;
    },
  });
  assert.equal(claimed2, false, "verdict_event_at уже занят — claimed2 должен быть false");

  // Повторный вызов materializeSpecReviewContractOnVerdict
  const ok2 = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d.id)!,
    cmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  assert.equal(ok2, false, "повторная запись не должна выполняться (spec_contract_at уже стоит)");
  const contract2 = store.getSpecContract("MAT-5")!;
  assert.equal(contract2.updated_at, contract1.updated_at);
  assert.equal(store.get(d.id)!.spec_contract_at, specContractAt1);

  // Другое ревью той же одобренной редакции тоже не записывает договор.
  const repeated = insertReview(2);
  store.setStatus(repeated.id, "running");
  assert.ok(store.setStatusIf(repeated.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  }));
  const wroteRepeated = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(repeated.id)!,
    cmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  assert.equal(wroteRepeated, false);
  assert.equal(store.get(repeated.id)!.spec_contract_at, null);
  assert.deepEqual(store.getSpecContract("MAT-5"), contract1);

  // Проверка отзыва: если одобрение отозвано после завершения ревью, оно не восстанавливается
  store.revokeSpecContractApproval("MAT-5", Date.now() + 1000);
  assert.equal(store.getSpecContract("MAT-5")?.approval_id, null);

  // Снова вызов materialize
  const okRevoked = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d.id)!,
    cmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });
  assert.equal(okRevoked, false);
  assert.equal(store.getSpecContract("MAT-5")?.approval_id, null, "отозванное одобрение не должно восстанавливаться");
});

// ── Тест 6: Медленный git — событие записано, договор только после git ────
test("§31.9 Тест 6: медленный git — review.verdict записан в БД, договор появляется только после завершения git", async () => {
  const { dir, run } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-6.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  writeFileSync(join(dir, "docs/specs/MAT-6.md"), "# Spec rev 1\n");
  run(["commit", "-qam", "docs: rev 1"]);
  const specSha = run(["rev-parse", "HEAD"]).trim();

  // Управляемый CmdRunner с задержкой (mock slow git)
  let resolveGit: (() => void) | null = null;
  const gitPromise = new Promise<void>((r) => {
    resolveGit = r;
  });

  const slowCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (args.includes("merge-base") || args.includes("log")) {
        await gitPromise;
      }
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

  const store = setupStore();
  const d = store.insert({
    taskKey: "MAT-6",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-6",
      projectId: "proj_mat",
      repo: dir,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-6.md"],
    }),
  });
  store.setStatus(d.id, "running");

  // Шаг 1: транзакция review.verdict
  let claimed = false;
  store.setStatusIf(d.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
    onVerdictClaimed: () => {
      claimed = true;
    },
  });
  assert.ok(claimed);

  // Проверяем: review.verdict и verdict_event_at УЖЕ зафиксированы в SQLite!
  const events = store.listEvents("review.verdict");
  assert.equal(events.length, 1);
  assert.ok(store.get(d.id)!.verdict_event_at != null);

  // Запускаем асинхронную фиксацию (Шаги 2 и 3)
  const matPromise = materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d.id)!,
    cmd: slowCmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });

  // В этот момент git-проверки ещё идут!
  // Проверяем: в task_spec_contracts пусто, spec_contract_at ещё null
  assert.equal(store.getSpecContract("MAT-6"), null);
  assert.equal(store.get(d.id)!.spec_contract_at, null);

  // Отпускаем медленный git
  resolveGit!();
  const matResult = await matPromise;
  assert.ok(matResult);

  // Теперь договор и spec_contract_at появились!
  assert.ok(store.getSpecContract("MAT-6"));
  assert.ok(store.get(d.id)!.spec_contract_at != null);
});

// ── Тест 7: Интеграция со сторожем (watchdog active pass) ─────────────────
test("§31.9 Тест 7: сторож автоматически материализует договор при завершении ревью спеки", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-7.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  writeFileSync(join(dir, "docs/specs/MAT-7.md"), "# Spec rev 1\n");
  run(["commit", "-qam", "docs: rev 1"]);
  const specSha = run(["rev-parse", "HEAD"]).trim();

  const store = setupStore();
  const pol = parsePolicy(POLICY_TEXT);

  const d = store.insert({
    taskKey: "MAT-7",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-7",
      projectId: "proj_mat",
      repo: dir,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-7.md"],
    }),
  });
  const threadId = "thr_auditor_7";
  const startAt = 1000;
  store.setStatus(d.id, "running");
  store.setThreadInfo(d.id, threadId);
  store.setTurnStarted(d.id, startAt);

  const threadDtos = new Map<string, WatchdogThreadDto>();
  const eventLog = new Map<string, WatchdogThreadEvent[]>();
  const outputs = new Map<string, string>();

  // Зависимости — как в server.ts (createWatchdog): cmd, approvalMode
  // (getApprovalMode), policy из живого policyLoad, resolveProject, режим
  // графа по проекту.
  const policyLoad: PolicyLoad = pol;
  const threads: WatchdogThreads = {
    get: async ({ threadId: tid }) =>
      threadDtos.get(tid) ?? { id: tid, status: "idle" },
    output: async ({ threadId: tid }) => ({ output: outputs.get(tid) ?? "" }),
    stop: async () => ({}),
    send: async () => ({}),
    update: async () => ({}),
    queuedMessages: { list: async () => [] },
    events: {
      list: async (args) => {
        let rows = (eventLog.get(args.threadId) ?? []).slice();
        if (args.afterSeq != null) {
          const a = Number(args.afterSeq);
          rows = rows.filter((r) => r.seq > a);
        }
        if (args.types?.length) {
          rows = rows.filter((r) => args.types!.includes(r.type));
        }
        if (args.order === "desc") rows.reverse();
        if (args.limit) rows = rows.slice(0, Number(args.limit));
        return rows;
      },
    },
  };
  const bbCli: BbCli = {
    run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
  };
  const deps: WatchdogDeps = {
    store,
    bbCli,
    threads,
    loadPolicy: async () => policyLoad,
    dispatch: async () => {
      throw new Error("dispatch не ожидается");
    },
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    workGraphMode: () => "shadow",
    resolveProject: () => null,
    cmd,
    approvalMode: () => "auto",
    policy: () => policyLoad.policy,
    enqueue: (fn) => fn(),
  };
  const wd = createWatchdog(deps);

  threadDtos.set(threadId, { id: threadId, status: "idle" });
  outputs.set(threadId, 'итог:\n{"verdict":"OK","blockers":0}');
  eventLog.set(threadId, [
    { seq: 1, type: "turn/started", createdAt: startAt, data: {} },
    { seq: 2, type: "turn/completed", createdAt: startAt + 10, data: { status: "completed" } },
  ]);

  await wd.onThreadEvents({ thread: { id: threadId, status: "idle" }, sequence: 2 });
  await wd.onThreadIdle({ id: threadId, status: "idle" });

  assert.equal(store.get(d.id)!.status, "done");
  assert.ok(store.get(d.id)!.spec_contract_at != null, "сторож должен выставить spec_contract_at");
  const contract = store.getSpecContract("MAT-7");
  assert.ok(contract, "сторож должен зафиксировать договор в task_spec_contracts");
  assert.equal(contract.spec_sha, specSha);
});

// ── Тест 8: Теневой проход не меняет боевую таблицу (§32.5.9, §32.5.8 п. 9) ───
test("§32.5.8 9 / §32.5.9: теневой проход не меняет task_spec_contracts и поля принятия в task_queue", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-8.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  // Создаём ветку задачи bb/mat-8b
  run(["checkout", "-qb", "bb/mat-8b"]);
  writeFileSync(join(dir, "docs/specs/MAT-8.md"), "# Spec rev 1\n");
  run(["commit", "-qam", "docs: rev 1"]);
  const specSha = run(["rev-parse", "HEAD"]).trim();
  run(["checkout", "-q", "main"]);

  const repoId = (await resolveRepoIdentity(cmd, dir))!;
  const store = setupStore();
  const pol = parsePolicy(POLICY_TEXT);

  // Задача 1: MAT-8A на узле start, status queued
  store.insertTask({
    taskKey: "MAT-8A",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  });

  // Задача 2: MAT-8B на узле code, status running, ветка bb/mat-8b
  store.insertTask({
    taskKey: "MAT-8B",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
    branch: "bb/mat-8b",
  });
  store.transitionTask({
    taskKey: "MAT-8B",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "coordinator",
    reason: "test",
  });

  // Завершённое ревью спеки для MAT-8B, но строки в task_spec_contracts НЕТ
  const dRev = store.insert({
    taskKey: "MAT-8B",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: specSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-8B",
      projectId: "proj_mat",
      repo: repoId,
      baseSha,
      headSha: specSha,
      specPaths: ["docs/specs/MAT-8.md"],
    }),
  });
  store.setStatus(dRev.id, "running");
  store.setStatusIf(dRev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  } as any);

  // Снимок состояния до теневого прохода
  const contractsBefore = (store as any).db.prepare("SELECT * FROM task_spec_contracts ORDER BY task_key").all();
  const getCleanQueueSnapshot = () =>
    ((store as any).db.prepare("SELECT task_key, spec_sha, payload FROM task_queue ORDER BY task_key").all() as any[]).map((row) => {
      let p: any = {};
      try {
        p = JSON.parse(row.payload ?? "{}");
      } catch {}
      delete p.shadow_eval;
      return { task_key: row.task_key, spec_sha: row.spec_sha, payload: p };
    });
  const queueBefore = getCleanQueueSnapshot();

  // Выполняем теневой проход
  await runRunQueue({
    store,
    cmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    workGraphMode: "shadow",
    policy: pol.policy,
    approvalMode: "auto",
    resolveTaskRepoContext: async () => ({ repoRoot: dir, mergeBaseBranch: "main" }),
  });

  // 1) Снимок task_spec_contracts до и после совпадают побайтно (0 записей)
  const contractsAfter = (store as any).db.prepare("SELECT * FROM task_spec_contracts ORDER BY task_key").all();
  assert.deepEqual(contractsAfter, contractsBefore, "task_spec_contracts не должен измениться при shadow-проходе");
  assert.equal(contractsAfter.length, 0);

  // 2) task_queue.spec_sha и payload (без shadow_eval) совпадают побайтно
  const queueAfter = getCleanQueueSnapshot();
  assert.deepEqual(queueAfter, queueBefore, "task_queue (spec_sha и payload без shadow_eval) не должны меняться");

  // 3) shadow_eval.spec_gate.would_save_contract заполнен у MAT-8B
  const t8b = store.getTask("MAT-8B")!;
  const p8b = JSON.parse(t8b.payload ?? "{}");
  assert.equal(p8b.shadow_eval?.spec_gate?.outcome, "pass");
  assert.ok(p8b.shadow_eval?.spec_gate?.would_save_contract, "would_save_contract должен быть заполнен");
  assert.equal(p8b.shadow_eval.spec_gate.would_save_contract.spec_sha, specSha);

  // 4) Контроль в strict: тот же гейт в strict сохраняет договор
  await verifySpecBeforeCodeGate({
    taskKey: "MAT-8B",
    role: "executor",
    level: "complex",
    store,
    cmd,
    repoRoot: dir,
    workGraphMode: "strict",
    baseSha: specSha,
    approvalMode: "auto",
    policy: pol.policy,
    project: { id: "proj_mat" } as any,
  });
  const savedStrict = store.getSpecContract("MAT-8B");
  assert.ok(savedStrict, "в strict гейт обязан создать договор");
  assert.equal(savedStrict.spec_sha, specSha);

  // 5) Второй вариант: у задачи есть договор с approval_id, а гейт на теневом проходе отклоняет раздачу
  // Вносим изменение в спеку без ревью
  run(["checkout", "-q", "bb/mat-8b"]);
  writeFileSync(join(dir, "docs/specs/MAT-8.md"), "# Spec rev 2 unreviewed\n");
  run(["commit", "-qam", "docs: rev 2 unreviewed"]);
  const unreviewedSha = run(["rev-parse", "HEAD"]).trim();
  run(["checkout", "-q", "main"]);

  const contractBeforeReject = store.getSpecContract("MAT-8B")!;
  assert.ok(contractBeforeReject.approval_id);

  // Теневой проход с новой вершиной ветки
  await runRunQueue({
    store,
    cmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    workGraphMode: "shadow",
    policy: pol.policy,
    approvalMode: "auto",
    resolveTaskRepoContext: async () => ({ repoRoot: dir, mergeBaseBranch: "main" }),
  });

  const contractAfterReject = store.getSpecContract("MAT-8B")!;
  assert.equal(contractAfterReject.approval_id, contractBeforeReject.approval_id, "approval_id не должен быть отозван");
  assert.equal(contractAfterReject.updated_at, contractBeforeReject.updated_at, "договор не должен мутировать");

  const t8bReject = store.getTask("MAT-8B")!;
  const p8bReject = JSON.parse(t8bReject.payload ?? "{}");
  assert.equal(p8bReject.shadow_eval?.spec_gate?.outcome, "reject");
  assert.equal(p8bReject.shadow_eval?.would_reject, "spec-gate-violation");
});

// ── Тест 9: База из ветки задачи (§32.5.9 п. 3, §32.5.8 п. 10) ───────────────
test("§32.5.8 10 / §32.5.9 п. 3: база из ветки задачи, без fallback на origin/main", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "main\n");
  run(["add", "."]);
  run(["commit", "-qm", "main base"]);
  const mainBaseSha = run(["rev-parse", "HEAD"]).trim();

  // Ветка main НЕ содержит спеки
  // Создаём ветку bb/mat-9 и коммитим спеку
  run(["checkout", "-qb", "bb/mat-9"]);
  writeFileSync(join(dir, "docs/specs/MAT-9.md"), "# Spec in task branch\n");
  run(["add", "."]);
  run(["commit", "-qm", "spec in task branch"]);
  const taskBranchSha = run(["rev-parse", "HEAD"]).trim();
  run(["checkout", "-q", "main"]);

  const repoId = (await resolveRepoIdentity(cmd, dir))!;
  const store = setupStore();
  const pol = parsePolicy(POLICY_TEXT);

  // Рецензируем спеку на ветке задачи
  const dRev = store.insert({
    taskKey: "MAT-9",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: taskBranchSha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-9",
      projectId: "proj_mat",
      repo: repoId,
      baseSha: mainBaseSha,
      headSha: taskBranchSha,
      specPaths: ["docs/specs/MAT-9.md"],
    }),
  });
  store.setStatus(dRev.id, "running");
  store.setStatusIf(dRev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  } as any);

  store.insertTask({
    taskKey: "MAT-9",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
    branch: "bb/mat-9",
  });
  store.transitionTask({
    taskKey: "MAT-9",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "coordinator",
    reason: "test",
  });

  const gitCalls: string[][] = [];
  const trackedCmd: CmdRunner = {
    run: async (file, args, opts) => {
      gitCalls.push(args);
      return cmd.run(file, args, opts);
    },
  };

  await runRunQueue({
    store,
    cmd: trackedCmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    workGraphMode: "shadow",
    policy: pol.policy,
    approvalMode: "auto",
    resolveTaskRepoContext: async () => ({ repoRoot: dir, mergeBaseBranch: "main" }),
  });

  const t9 = store.getTask("MAT-9")!;
  const p9 = JSON.parse(t9.payload ?? "{}");
  assert.equal(p9.shadow_eval?.spec_gate?.outcome, "pass");
  assert.equal(p9.shadow_eval?.spec_gate?.base?.source, "task-branch");
  assert.equal(p9.shadow_eval?.spec_gate?.base?.sha, taskBranchSha);

  // Ни одного вызова origin/main
  const originMainCalls = gitCalls.filter((args) => args.some((a) => a.includes("origin/main")));
  assert.equal(originMainCalls.length, 0, "не должно быть обращений к origin/main");

  // 2) Ветки нет на узле start -> база origin/<mergeBaseBranch> проекта задачи
  run(["checkout", "-qb", "dev"]);
  writeFileSync(join(dir, "dev.txt"), "dev\n");
  run(["add", "."]);
  run(["commit", "-qm", "dev commit"]);
  const devSha = run(["rev-parse", "HEAD"]).trim();
  run(["update-ref", "refs/remotes/origin/dev", devSha]);
  run(["checkout", "-q", "main"]);

  store.insertTask({
    taskKey: "MAT-9-START",
    projectId: "proj_mat_dev",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
    // ветка задана, но ещё не создана (§32.5.9 п. 3 случай 2)
    branch: "bb/mat-9-start",
  });

  await runRunQueue({
    store,
    cmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    workGraphMode: "shadow",
    policy: pol.policy,
    approvalMode: "auto",
    resolveTaskRepoContext: async () => ({ repoRoot: dir, mergeBaseBranch: "dev" }),
  });

  const tStart = store.getTask("MAT-9-START")!;
  const pStart = JSON.parse(tStart.payload ?? "{}");
  assert.equal(pStart.shadow_eval?.spec_gate?.base?.source, "merge-base-branch");
  assert.equal(pStart.shadow_eval?.spec_gate?.base?.ref, "origin/dev");
  assert.equal(pStart.shadow_eval?.spec_gate?.base?.sha, devSha);

  // 3) Ветки нет на узле code -> spec_gate.outcome = "not_run", detail = "task-branch-unresolved", would_reject не пишется
  store.insertTask({
    taskKey: "MAT-9-NOBRANCH",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
    branch: "nonexistent-branch-xyz",
  });
  store.transitionTask({
    taskKey: "MAT-9-NOBRANCH",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "coordinator",
    reason: "test",
  });

  await runRunQueue({
    store,
    cmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    workGraphMode: "shadow",
    policy: pol.policy,
    approvalMode: "auto",
    resolveTaskRepoContext: async () => ({ repoRoot: dir, mergeBaseBranch: "main" }),
  });

  const tNoBranch = store.getTask("MAT-9-NOBRANCH")!;
  const pNoBranch = JSON.parse(tNoBranch.payload ?? "{}");
  assert.equal(pNoBranch.shadow_eval?.spec_gate?.outcome, "not_run");
  assert.equal(pNoBranch.shadow_eval?.spec_gate?.detail, "task-branch-unresolved");
  assert.equal(pNoBranch.shadow_eval?.would_reject, undefined);
  assert.equal(pNoBranch.shadow_eval?.would_block, undefined);

  // 4) Ветка выбрана, но её вершина не разрешается в коммит при вызове resolveSpecGateBase -> base-unresolved
  const brokenCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (args[0] === "rev-parse" && args.includes("refs/heads/bb/mat-9")) {
        // Проверка существования ветки проходит
        return { exitCode: 0, stdout: taskBranchSha, stderr: "" };
      }
      if (args[0] === "rev-parse" && args.includes("bb/mat-9")) {
        // Разрешение вершины в resolveSpecGateBase отказывает
        return { exitCode: 1, stdout: "", stderr: "fatal: ambiguous argument" };
      }
      return cmd.run(file, args, opts);
    },
  };

  await runRunQueue({
    store,
    cmd: brokenCmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    workGraphMode: "shadow",
    policy: pol.policy,
    approvalMode: "auto",
    resolveTaskRepoContext: async () => ({ repoRoot: dir, mergeBaseBranch: "main" }),
  });

  const tBroken = store.getTask("MAT-9")!;
  const pBroken = JSON.parse(tBroken.payload ?? "{}");
  assert.equal(pBroken.shadow_eval?.spec_gate?.outcome, "not_run");
  assert.equal(pBroken.shadow_eval?.spec_gate?.detail, "base-unresolved");
  assert.equal(pBroken.shadow_eval?.would_reject, undefined);
  assert.equal(pBroken.shadow_eval?.would_block, undefined);
});

// ── Тест 10: пустая ветка и неопределённая база проекта (§32.5.9 п. 3, §32.5.8 п. 10) ──
test("§32.5.8 10 / §32.5.9 п. 3: пустая ветка или недоступная удалённая база проекта -> not_run task-branch-unresolved", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-10.md"), "# Spec on main\n");
  run(["add", "."]);
  run(["commit", "-qm", "main base with spec"]);
  run(["branch", "local-only-base"]);

  const pol = parsePolicy(POLICY_TEXT);

  const assertUnresolved = (store: DelegationStore, key: string) => {
    const t = store.getTask(key)!;
    const p = JSON.parse(t.payload ?? "{}");
    assert.equal(p.shadow_eval?.spec_gate?.outcome, "not_run", `${key}: outcome`);
    assert.equal(p.shadow_eval?.spec_gate?.detail, "task-branch-unresolved", `${key}: detail`);
    assert.equal(p.shadow_eval?.spec_gate?.base, undefined, `${key}: base не пишется`);
    assert.equal(p.shadow_eval?.would_reject, undefined, `${key}: would_reject`);
    assert.equal(p.shadow_eval?.would_block, undefined, `${key}: would_block`);
  };
  const touchesMain = (calls: string[][]) =>
    calls.filter((args) =>
      args.some((a) => a === "main" || a === "refs/heads/main" || a.includes("origin/main")),
    );

  // 1) Пустой task_queue.branch (NULL и "") на узлах start и code -> гейт не вызван,
  //    имя ветки не вычисляется (computeTaskBranch не используется).
  {
    const store = setupStore();
    const keys: string[] = [];
    for (const [suffix, branch] of [["NULL", null], ["EMPTY", ""]] as const) {
      for (const node of ["start", "code"] as const) {
        const key = `MAT-10-${suffix}-${node.toUpperCase()}`;
        keys.push(key);
        store.insertTask({
          taskKey: key,
          projectId: "proj_mat",
          coordinatorThreadId: "thr_coord",
          // start -> code только у маршрута simple (feature идёт в spec)
          route: node === "start" ? "simple" : "feature",
          level: node === "start" ? "simple" : "complex",
          confirmationMode: "auto",
          branch,
        });
        if (node === "code") {
          store.transitionTask({
            taskKey: key,
            expectedNode: "start",
            expectedStatus: "queued",
            toNode: "code",
            toStatus: "running",
            actor: "coordinator",
            reason: "test",
          });
        }
      }
    }
    // Вычисленная ветка существует: старый откат на computeTaskBranch выбрал бы её.
    for (const key of keys) {
      run(["branch", `bb/${key.toLowerCase()}`]);
    }

    const gitCalls: string[][] = [];
    const trackedCmd: CmdRunner = {
      run: async (file, args, opts) => {
        gitCalls.push(args);
        return cmd.run(file, args, opts);
      },
    };

    await runRunQueue({
      store,
      cmd: trackedCmd,
      repoRoot: dir,
      mergeBaseBranch: "main",
      workGraphMode: "shadow",
      policy: pol.policy,
      approvalMode: "auto",
      resolveTaskRepoContext: async () => ({ repoRoot: dir, mergeBaseBranch: "main" }),
    });

    for (const key of keys) {
      assertUnresolved(store, key);
      assert.equal(store.getTask(key)!.branch ?? null, key.includes("EMPTY") ? "" : null, `${key}: branch не меняется`);
    }
    // Гейт не вызван: ни одной проверки ref ветки (ни вычисленной, ни базовой).
    const refProbes = gitCalls.filter((args) => args[0] === "rev-parse");
    assert.deepEqual(refProbes, [], "гейт и выбор базы не должны обращаться к git rev-parse");
    assert.deepEqual(touchesMain(gitCalls), [], "ни одного разрешения main/origin/main");
  }

  // 2) Ветка задачи ещё не создана, а origin/<mergeBaseBranch> недоступна.
  for (const [label, ctx] of [
    ["no-context", null],
    ["empty-base", { repoRoot: dir, mergeBaseBranch: "" }],
    ["local-only-base", { repoRoot: dir, mergeBaseBranch: "local-only-base" }],
  ] as const) {
    const store = setupStore();
    const key = `MAT-10-START-${label.toUpperCase()}`;
    store.insertTask({
      taskKey: key,
      projectId: "proj_mat",
      coordinatorThreadId: "thr_coord",
      route: "simple",
      level: "simple",
      confirmationMode: "auto",
      branch: "bb/not-created-yet",
    });
    assert.equal(store.getTask(key)!.node, "start");

    const gitCalls: string[][] = [];
    const trackedCmd: CmdRunner = {
      run: async (file, args, opts) => {
        gitCalls.push(args);
        return cmd.run(file, args, opts);
      },
    };

    await runRunQueue({
      store,
      cmd: trackedCmd,
      repoRoot: dir,
      mergeBaseBranch: "main",
      workGraphMode: "shadow",
      policy: pol.policy,
      approvalMode: "auto",
      resolveProject: async () => ({ baseBranch: "main" }) as any,
      resolveTaskRepoContext: async () => ctx as any,
    });

    assertUnresolved(store, key);
    assert.deepEqual(touchesMain(gitCalls), [], `${label}: ни одного разрешения main/origin/main`);
    if (label === "local-only-base") {
      assert.ok(gitCalls.some((args) => args.includes("refs/remotes/origin/local-only-base")));
      assert.ok(gitCalls.every((args) => !args.includes("refs/heads/local-only-base")));
    }
  }
});

// ── Тест 11: гонка замены договора во время проверки предка ───────────────
test("§31.9 Тест 11: договор, заменённый во время merge-base на divergent SHA, не перезаписывается", async () => {
  const { dir, run, cmd } = createGitRepo();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/MAT-11.md"), "# Spec base\n");
  run(["add", "."]);
  run(["commit", "-qm", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  writeFileSync(join(dir, "docs/specs/MAT-11.md"), "# Spec rev 0\n");
  run(["commit", "-qam", "docs: rev 0"]);
  const c0Sha = run(["rev-parse", "HEAD"]).trim();

  writeFileSync(join(dir, "docs/specs/MAT-11.md"), "# Spec rev 2\n");
  run(["commit", "-qam", "docs: rev 2"]);
  const c2Sha = run(["rev-parse", "HEAD"]).trim();

  run(["checkout", "-q", "-b", "divergent", c0Sha]);
  writeFileSync(join(dir, "docs/specs/MAT-11.md"), "# Spec divergent rev 1\n");
  run(["commit", "-qam", "docs: divergent rev 1"]);
  const c1Sha = run(["rev-parse", "HEAD"]).trim();
  run(["checkout", "-q", "main"]);

  const store = setupStore();
  store.insertTask({
    taskKey: "MAT-11",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
    payload: "{}",
  });
  store.saveSpecContract(
    {
      taskKey: "MAT-11",
      projectId: "proj_mat",
      kind: "behavior_change",
      specPath: "docs/specs/MAT-11.md",
      specSha: c0Sha,
      preparedBaseSha: baseSha,
      approvalId: `appr:proj_mat:MAT-11:${c0Sha}:1`,
    },
    1000,
  );

  const d = store.insert({
    taskKey: "MAT-11",
    projectId: "proj_mat",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review-route",
    preset: "auditor",
    provider: "acp-devin",
    round: 1,
    continueFrom: c2Sha,
    explicitRoute: false,
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "MAT-11",
      projectId: "proj_mat",
      repo: dir,
      baseSha,
      headSha: c2Sha,
      specPaths: ["docs/specs/MAT-11.md"],
    }),
  });
  store.setStatus(d.id, "running");
  store.setStatusIf(d.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  let ancestorStarted!: () => void;
  const ancestorStartedPromise = new Promise<void>((resolve) => {
    ancestorStarted = resolve;
  });
  let releaseAncestor!: () => void;
  const releaseAncestorPromise = new Promise<void>((resolve) => {
    releaseAncestor = resolve;
  });
  const replacementChecks: string[][] = [];
  const delayingCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (args[0] === "merge-base" && args[3] === c2Sha && args[2] !== baseSha) {
        replacementChecks.push([args[2]!, args[3]!]);
      }
      if (args[0] === "merge-base" && args[2] === c0Sha && args[3] === c2Sha) {
        ancestorStarted();
        await releaseAncestorPromise;
      }
      return cmd.run(file, args, opts);
    },
  };

  const matPromise = materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(d.id)!,
    cmd: delayingCmd,
    approvalMode: "auto",
    policy: parsePolicy(POLICY_TEXT).policy,
  });

  await ancestorStartedPromise;
  const c1ApprovalId = `appr:proj_mat:MAT-11:${c1Sha}:2`;
  store.saveSpecContract(
    {
      taskKey: "MAT-11",
      projectId: "proj_mat",
      kind: "behavior_change",
      specPath: "docs/specs/MAT-11.md",
      specSha: c1Sha,
      preparedBaseSha: c0Sha,
      approvalId: c1ApprovalId,
    },
    2000,
  );
  releaseAncestor();

  const result = await matPromise;
  assert.equal(result, false, "divergent договор нельзя перезаписать по проверке устаревшего снимка");
  assert.deepEqual(
    replacementChecks,
    [[c0Sha, c2Sha], [c1Sha, c2Sha]],
    "после смены строки проверка предка повторяется для свежего spec_sha",
  );
  const finalContract = store.getSpecContract("MAT-11")!;
  assert.equal(finalContract.spec_sha, c1Sha, "договор должен остаться на divergent SHA");
  assert.equal(finalContract.approval_id, c1ApprovalId);
  assert.equal(finalContract.updated_at, 2000);
  assert.equal(store.get(d.id)!.spec_contract_at, null, "отметка однократной записи должна откатиться");
});

// ── §57.6 (r34.89, PLUG-607): a new revision replaces the accepted one ─────

const P607_DOC = "docs/specs/sample-feature.md";
const P607_OTHER = "docs/specs/other-feature.md";

/**
 * The accepted revision sits in the task branch only; main then changed another
 * contract document, and the new revision was written on top of main.
 */
async function plug607NewRevision(verdict: { verdict: "OK" | "CHANGES"; blockers: number }) {
  const { dir, run } = createGitRepo();
  const cmd = createCmd();
  const put = (files: Record<string, string>, message: string): string => {
    mkdirSync(join(dir, "docs/specs"), { recursive: true });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
    run(["add", "."]);
    run(["commit", "-qm", message]);
    return run(["rev-parse", "HEAD"]).trim();
  };
  const root = put({ [P607_DOC]: "# Sample\n", [P607_OTHER]: "# Other\n" }, "docs: base");
  run(["checkout", "-qb", "demo-task"]);
  const accepted = put({ [P607_DOC]: "# Sample\n\nRule 1.\n" }, "docs: accepted");
  run(["checkout", "-q", "main"]);
  const target = put({ [P607_OTHER]: "# Other\n\nChanged by DEMO-2.\n" }, "docs: demo 2");
  run(["update-ref", "refs/remotes/origin/main", target]);
  run(["checkout", "-q", "demo-task"]);
  run(["merge", "-q", "--no-edit", "main"]);
  const head = put({ [P607_DOC]: "# Sample\n\nRule 1, new.\n\nRule 2.\n" }, "docs: next revision");

  const store = setupStore();
  store.insertTask({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  });
  store.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: `${P607_DOC},${P607_OTHER}`,
    specSha: accepted,
    approvalId: `appr:proj-demo:DEMO-1:${accepted}:1`,
    preparedBaseSha: root,
  });

  const text = JSON.stringify({
    version: 1,
    publicProjects: ["proj-demo"],
    specBeforeCode: true,
    levels: {
      complex: { chain: ["exec"], role: "executor" },
      review: { chain: ["rev"], role: "auditor" },
    },
    routes: {
      exec: { preset: "exec-preset", provider: "demo", trust: "trusted-cloud" },
      rev: { preset: "rev-preset", provider: "demo", trust: "trusted-cloud" },
    },
  });
  const load = parsePolicy(text);
  const answers: Array<[string, unknown]> = [
    ["tasks preset list", { presets: [{ name: "exec-preset", id: "p1" }, { name: "rev-preset", id: "p2" }] }],
    ["tasks preset show", {
      preset: {
        providerId: "demo", modelId: "m1", reasoningLevel: "medium",
        permissionMode: "auto", environmentKind: "project-default",
      },
    }],
    ["tasks show", {
      task: { id: "t1", key: "DEMO-1", title: "Demo task", status: "in_progress" },
      project: { name: "p", linkedBbProjectId: "proj-demo" },
      subtasks: [], attachments: [], comments: [],
    }],
  ];
  const deps = {
    store,
    policy: () => load.policy,
    loadPolicy: async () => load,
    bbCli: {
      run: async (args: string[]) => {
        const hit = answers.find(([prefix]) => args.join(" ").startsWith(prefix));
        return { exitCode: 0, stdout: hit ? JSON.stringify(hit[1]) : "", stderr: "" };
      },
    },
    threads: {
      spawn: async () => ({ id: "thread-demo" }),
      update: async () => ({}),
      stop: async () => ({}),
      updatePluginMetadata: async () => ({}),
    },
    probes: { roleByThreadId: () => "orchestrator" },
    primaryHostId: async () => "host_demo",
    cmd,
    repoRoot: dir,
    workGraphMode: "shadow",
    approvalMode: "auto",
  } as unknown as Parameters<typeof runDelegate>[1];
  const caller = {
    threadId: "coord-demo", parentThreadId: null, title: "coordinator",
    originPluginId: null, projectId: "proj-demo",
  };

  const review = await runDelegate(
    { taskKey: "DEMO-1", level: "review", kind: "spec_review", from: head, baseSha: target, caller } as any,
    deps,
  );
  assert.ok(store.setStatusIf(review.delegationId, "running", "done", { reviewVerdict: verdict }));
  const materialized = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(review.delegationId)!,
    reviewVerdict: verdict,
    cmd,
    approvalMode: "auto",
    policy: load.policy,
    workGraphMode: "shadow",
  });
  const code = () =>
    runDelegate({ taskKey: "DEMO-1", level: "complex", from: head, caller } as any, deps);
  return { store, accepted, head, materialized, code };
}

test("PLUG-607 R24: an OK on the new revision replaces the contract, and code starts from it", async () => {
  const s = await plug607NewRevision({ verdict: "OK", blockers: 0 });
  assert.equal(s.materialized, true);
  const contract = s.store.getSpecContract("DEMO-1")!;
  assert.equal(contract.spec_sha, s.head);
  assert.deepEqual(contract.spec_path!.split(",").sort(), [P607_OTHER, P607_DOC]);
  assert.equal((await s.code()).status, "running");
});

test("PLUG-607 R25: without an OK the contract stays, and code from the new revision is refused", async () => {
  const s = await plug607NewRevision({ verdict: "CHANGES", blockers: 1 });
  assert.equal(s.materialized, false);
  assert.equal(s.store.getSpecContract("DEMO-1")!.spec_sha, s.accepted);
  await assert.rejects(s.code(), (e: any) => e.code === "spec-gate-violation");
});
