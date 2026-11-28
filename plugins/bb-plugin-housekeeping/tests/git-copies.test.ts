import assert from "node:assert/strict";
import test from "node:test";
import { runGitCopies } from "../src/modules/git-copies.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";

test("§11.7 / §12.4: Project managed by orchestrator causes configuration error and is skipped", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "git.copies": {
        enabled: true,
        idleDays: 10,
        projects: {
          "proj-with-orchestrator": {},
        },
      },
    },
  };

  const loggedErrors: string[] = [];
  const res = await runGitCopies(
    config,
    {
      journal,
      isProjectManagedByOrchestrator: (p) => p === "proj-with-orchestrator",
      log: {
        info: () => {},
        warn: () => {},
        error: (msg) => loggedErrors.push(msg),
      },
    },
    "report",
  );

  assert.equal(res.itemsActioned, 0);
  assert.equal(res.skippedReasons!["Managed by orchestrator (boundary collision)"], 1);
  assert.ok(loggedErrors.some((e) => e.includes("Configuration error")));

  const entries = journal.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "failed");
  assert.ok(entries[0].reason?.includes("strictly for non-orchestrator projects"));
});

test("§5.6: Dirty worktree with uncommitted changes is never touched", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "git.copies": {
        enabled: true,
        idleDays: 10,
        projects: {
          "proj-plain": {},
        },
      },
    },
  };

  const res = await runGitCopies(
    config,
    {
      journal,
      isProjectManagedByOrchestrator: () => false,
      listProjectWorktrees: async () => [
        { path: "/tmp/wt-dirty", branch: "feat-1", isClean: false, isMerged: true, idleMs: 20 * 86400000 },
        { path: "/tmp/wt-clean-unmerged", branch: "feat-unmerged", isClean: true, idleMs: 20 * 86400000 },
        { path: "/tmp/wt-clean", branch: "feat-2", isClean: true, isMerged: true, idleMs: 20 * 86400000 },
      ],
    },
    "report",
  );

  assert.equal(res.itemsActioned, 1); // Only the clean merged one!
  assert.equal(res.skippedReasons!["Worktree has uncommitted changes: /tmp/wt-dirty"], 1);
  assert.equal(res.skippedReasons!["Worktree branch is not merged: feat-unmerged"], 1);
});
