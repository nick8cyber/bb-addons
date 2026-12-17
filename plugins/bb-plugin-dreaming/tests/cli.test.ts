import assert from "node:assert/strict";
import { test } from "node:test";
import { executeDreamingCli, type DreamingCliEngine } from "../src/cli.js";
import { assertClientCaller, dreamingRpc, undoInputSchema } from "../src/rpc.js";
import { parseDreamingSettings } from "../src/settings.js";

function makeStubEngine(overrides: Partial<DreamingCliEngine> = {}): DreamingCliEngine {
  const settings = parseDreamingSettings({}).settings;
  return {
    async getStatus() {
      return {
        settings,
        lastRun: null,
        counts: {
          pending: 1,
          auto_applied: 2,
          applied: 0,
          rejected: 0,
          undone: 0,
          stale: 0,
          failed: 0,
        },
        running: false,
        runningRunId: null,
        gates: null,
      };
    },
    async runScanOnly() {
      return { ok: true, runId: 1, status: "succeeded", signals: [] };
    },
    async startFullRun() {
      return { ok: true, runId: 2, status: "running" };
    },
    listProposals() {
      return [];
    },
    async applyProposal(id) {
      return { id, outcome: "applied" };
    },
    async applyAll() {
      return { results: [{ id: 10, outcome: "skipped:pinned" }] };
    },
    async rejectProposal(id) {
      return { id, outcome: "rejected" };
    },
    async undoProposal(id) {
      return { id, outcome: "undone" };
    },
    async undoRun(runId) {
      return { runId, outcome: "undone", results: [{ id: 1, outcome: "undone" }] };
    },
    listDiary() {
      return [];
    },
    listBackups() {
      return [];
    },
    ...overrides,
  };
}

test("D5/D6 CLI: flag validation, exit codes, --all --allow-pinned, undo <id> --run, partial undo", async () => {
  const engine = makeStubEngine();

  // status --json
  const st = await executeDreamingCli(["status", "--json"], { projectId: "proj_demo" }, engine);
  assert.equal(st.exitCode, 0);
  const stObj = JSON.parse(st.stdout ?? "{}") as { ok: boolean; settings: { applyMode: string } };
  assert.equal(stObj.ok, true);
  assert.equal(stObj.settings.applyMode, "smart-auto");

  // run without project -> project-required exit 2
  const noProj = await executeDreamingCli(["run", "--json"], {}, engine);
  assert.equal(noProj.exitCode, 2);
  assert.equal(JSON.parse(noProj.stdout ?? "{}").error, "project-required");

  // run --scan-only
  const scan = await executeDreamingCli(["run", "--project", "proj_demo", "--scan-only", "--json"], {}, engine);
  assert.equal(scan.exitCode, 0);
  assert.equal(JSON.parse(scan.stdout ?? "{}").status, "succeeded");

  // apply --all --allow-pinned -> exit 2 allow-pinned-requires-id
  const badApply = await executeDreamingCli(["apply", "--all", "--allow-pinned", "--json"], {}, engine);
  assert.equal(badApply.exitCode, 2);
  assert.equal(JSON.parse(badApply.stdout ?? "{}").error, "allow-pinned-requires-id");

  // apply <id> without --allow-pinned when pinned-confirmation-required -> exit 1
  const pinnedEngine = makeStubEngine({
    async applyProposal(id, allowPinned) {
      return allowPinned
        ? { id, outcome: "applied" }
        : { id, outcome: "pinned-confirmation-required", error: "pinned-confirmation-required" };
    },
  });
  const pinDenied = await executeDreamingCli(["apply", "5", "--json"], {}, pinnedEngine);
  assert.equal(pinDenied.exitCode, 1);
  assert.equal(JSON.parse(pinDenied.stdout ?? "{}").error, "pinned-confirmation-required");
  const pinOk = await executeDreamingCli(["apply", "5", "--allow-pinned", "--json"], {}, pinnedEngine);
  assert.equal(pinOk.exitCode, 0);

  // undo <id> --run <runId> -> exit 2 undo-target-ambiguous
  const ambig = await executeDreamingCli(["undo", "5", "--run", "2", "--json"], {}, engine);
  assert.equal(ambig.exitCode, 2);
  assert.equal(JSON.parse(ambig.stdout ?? "{}").error, "undo-target-ambiguous");

  // undo --run partial -> exit 1
  const partialEngine = makeStubEngine({
    async undoRun(runId) {
      return {
        runId,
        outcome: "partial",
        results: [
          { id: 1, outcome: "undone" },
          { id: 2, outcome: "undo-conflict", error: "undo-conflict" },
        ],
      };
    },
  });
  const partOut = await executeDreamingCli(["undo", "--run", "2", "--json"], {}, partialEngine);
  assert.equal(partOut.exitCode, 1);
  assert.equal(JSON.parse(partOut.stdout ?? "{}").outcome, "partial");

  // undo --run nothing-to-undo -> exit 1
  const emptyUndoEngine = makeStubEngine({
    async undoRun(runId) {
      return { runId, outcome: "nothing-to-undo", results: [] };
    },
  });
  const emptyOut = await executeDreamingCli(["undo", "--run", "2", "--json"], {}, emptyUndoEngine);
  assert.equal(emptyOut.exitCode, 1);
  assert.equal(JSON.parse(emptyOut.stdout ?? "{}").error, "nothing-to-undo");
});

test("D6 RPC contract: undo accepts strictly one of proposalId or runId, tags declared, plugin caller forbidden", () => {
  assert.equal(undoInputSchema.safeParse({ proposalId: 1 }).success, true);
  assert.equal(undoInputSchema.safeParse({ runId: 2 }).success, true);
  assert.equal(undoInputSchema.safeParse({ proposalId: 1, runId: 2 }).success, false);
  assert.equal(undoInputSchema.safeParse({}).success, false);

  // Cache tags (§11.1)
  assert.deepEqual(dreamingRpc.pendingCount.tags?.(null, { pending: 0, pinnedConflicts: 0 }), [
    "dreaming:proposals",
  ]);
  assert.deepEqual(dreamingRpc.getRun.tags?.({ runId: 42 }, { run: null, proposals: [] }), [
    "dreaming:runs",
    "dreaming:run:42",
  ]);
  assert.deepEqual(dreamingRpc.getProposal.tags?.({ id: 9 }, { proposal: null }), [
    "dreaming:proposals",
    "dreaming:proposal:9",
  ]);

  // Caller guard (§11)
  assert.doesNotThrow(() => assertClientCaller({ experimental_caller: { kind: "client" } }));
  assert.throws(
    () => assertClientCaller({ experimental_caller: { kind: "plugin" } }),
    /forbidden-caller/,
  );
});
