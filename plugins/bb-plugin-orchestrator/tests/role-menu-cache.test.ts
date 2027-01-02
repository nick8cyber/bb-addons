/**
 * orchestrator §65 (PLUG-658): instant RoleApprovalMenu cache (`Map` + `localStorage`),
 * split RPC effects without cascade, and fast server paths via `store.threadFacts`.
 * Covers acceptance criteria T1–T17 from docs/specs/acceptance/PLUG-658.md.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCliResult } from "../src/bb-cli.js";
import { createCmd } from "../src/cmd.js";
import {
  clearRoleCache,
  createRoleCache,
  readRoleCache,
  ROLE_CACHE_MAX_ENTRIES,
  ROLE_CACHE_STORAGE_KEY,
  writeRoleCache,
  type CachedRoleEntry,
  type RoleCacheStorage,
} from "../src/role-cache.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { mountComposerAction } from "./helpers/app-slots.js";
import { makeTempDir } from "./helpers/temp.js";

const NO_PACK = { rev: null, active: null, name: null } as const;

const settle = async (turns = 12) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const settleIo = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MemoryStorage implements RoleCacheStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

function withFakeLocalStorage<T>(
  storage: RoleCacheStorage | undefined,
  run: () => Promise<T> | T,
): Promise<T> {
  const g = globalThis as { localStorage?: RoleCacheStorage };
  const prev = g.localStorage;
  const had = "localStorage" in g;
  if (storage === undefined) {
    delete g.localStorage;
  } else {
    g.localStorage = storage;
  }
  clearRoleCache({ keepStorage: true });
  return Promise.resolve()
    .then(run)
    .finally(() => {
      clearRoleCache({ keepStorage: true });
      if (had) g.localStorage = prev;
      else delete g.localStorage;
    });
}

function readPersistedMap(storage: MemoryStorage): Map<string, CachedRoleEntry> {
  const raw = storage.getItem(ROLE_CACHE_STORAGE_KEY);
  if (!raw) return new Map();
  const parsed = JSON.parse(raw) as Array<[string, CachedRoleEntry]>;
  return new Map(parsed);
}

function makeEntry(overrides: Partial<CachedRoleEntry> = {}): CachedRoleEntry {
  return {
    role: "orchestrator",
    base: "orchestrator",
    packView: { ...NO_PACK },
    lockedLabel: null,
    mode: null,
    taskKey: null,
    serverWorkGraph: null,
    resolvedProjectId: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// ── Part 1: Client cache `Map` + `localStorage` & neutral loading (T1–T8) ──

test("T1 (PLUG-658): warm thread renders cached role synchronously (0ms) on mount and scope switch, then SWR updates", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    writeRoleCache(
      "thr-demo-a",
      makeEntry({
        role: "orchestrator",
        base: "orchestrator",
        mode: "manual",
        serverWorkGraph: "strict",
        resolvedProjectId: "proj-demo-1",
      }),
    );
    writeRoleCache(
      "thr-demo-b",
      makeEntry({
        role: "auditor",
        base: "auditor",
        mode: null,
        serverWorkGraph: "strict",
        resolvedProjectId: "proj-demo-1",
      }),
    );

    const roleA = deferred();
    const roleB = deferred();
    const frames: Array<{ triggerText: string; triggerTitle: string }> = [];

    const view = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-a" } },
      settings: { language: "ru", workGraph: "off" },
      onCommit: (f) => frames.push({ triggerText: f.triggerText, triggerTitle: f.triggerTitle }),
      rpc: (method, input) => {
        if (method === "threadRole") {
          return input.threadId === "thr-demo-a" ? roleA.promise : roleB.promise;
        }
        return deferred().promise;
      },
    });

    // (a) Before threadRole resolves: immediately shows «Оркестратор» + 👤, zero frames with «Исполнитель» or «…»
    assert.ok(frames.length >= 1);
    for (const f of frames) {
      assert.doesNotMatch(f.triggerText, /Исполнитель|…/);
    }
    const triggerA = view.buttons()[0]!;
    assert.ok(triggerA.text.includes("Оркестратор"), `got: ${triggerA.text}`);
    assert.ok(triggerA.text.includes("👤"), `got: ${triggerA.text}`);

    // (b) Switch scope on the same mounted instance from thr-demo-a to thr-demo-b
    const framesBeforeSwitch = frames.length;
    view.setComposer({ scope: { kind: "thread", threadId: "thr-demo-b" } });
    const switchFrames = frames.slice(framesBeforeSwitch);
    assert.ok(switchFrames.length >= 1);
    for (const f of switchFrames) {
      assert.doesNotMatch(f.triggerText, /Оркестратор|Исполнитель|…|👤|✅/);
      assert.ok(f.triggerText.includes("Аудитор"), `got: ${f.triggerText}`);
    }

    // (c) Background SWR resolves thr-demo-b as researcher
    roleB.resolve({
      role: "researcher",
      base: "researcher",
      rolePackRev: null,
      rolePackActive: null,
      rolePackName: null,
    });
    await settle();
    assert.ok(view.buttons()[0]!.text.includes("Ресерчер"), `got: ${view.buttons()[0]!.text}`);
    assert.equal(readRoleCache("thr-demo-b")?.role, "researcher");
    assert.equal(readPersistedMap(storage).get("thr-demo-b")?.role, "researcher");

    view.unmount();
  });
});

test("T2 (PLUG-658): cold thread shows neutral '…' without false Executor or checkmarks, then populates all 9 cache fields", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    const roleDef = deferred();
    const modeDef = deferred();
    const frames: Array<{ triggerText: string; triggerTitle: string }> = [];

    const view = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-cold" } },
      settings: { language: "ru", workGraph: "strict" },
      onCommit: (f) => frames.push({ triggerText: f.triggerText, triggerTitle: f.triggerTitle }),
      rpc: (method) => {
        if (method === "threadRole") return roleDef.promise;
        if (method === "projectApprovalMode") return modeDef.promise;
        return deferred().promise;
      },
    });

    // While pending: trigger is "…", title is "…", no Executor / None / glyphs / approval section / checkmarks
    for (const f of frames) {
      assert.doesNotMatch(f.triggerText, /Исполнитель|Без плагина|✅|👤/);
    }
    const trigger = view.buttons()[0]!;
    assert.ok(trigger.text.includes("…"), `got: ${trigger.text}`);
    assert.equal(trigger.title, "…");
    assert.doesNotMatch(trigger.text, /Исполнитель|Без плагина|✅|👤/);
    assert.equal(view.hasSeparator(), false);
    assert.equal(view.menuLabels().some((l) => l.includes("Одобрение")), false);
    assert.equal(view.menuItems().some((it) => it.text.includes("✓")), false);

    // Resolve threadRole and projectApprovalMode
    roleDef.resolve({
      role: "orchestrator",
      base: "orchestrator",
      rolePackRev: null,
      rolePackActive: null,
      rolePackName: null,
    });
    await settle();
    modeDef.resolve({
      mode: "auto",
      workGraph: "strict",
      projectId: "proj-demo-1",
    });
    await settle();

    const triggerAfter = view.buttons()[0]!;
    assert.ok(triggerAfter.text.includes("Оркестратор"), `got: ${triggerAfter.text}`);
    assert.ok(triggerAfter.text.includes("✅"), `got: ${triggerAfter.text}`);

    const mem = readRoleCache("thr-demo-cold");
    const ls = readPersistedMap(storage).get("thr-demo-cold");
    for (const entry of [mem, ls]) {
      assert.ok(entry, "entry must exist in Map and localStorage");
      assert.equal(entry.role, "orchestrator");
      assert.equal(entry.base, "orchestrator");
      assert.deepEqual(entry.packView, NO_PACK);
      assert.equal(entry.lockedLabel, null);
      assert.equal(entry.mode, "auto");
      assert.equal(entry.taskKey, null);
      assert.equal(entry.serverWorkGraph, "strict");
      assert.equal(entry.resolvedProjectId, "proj-demo-1");
      assert.equal(typeof entry.updatedAt, "number");
      assert.ok(Number.isFinite(entry.updatedAt));
      assert.deepEqual(
        Object.keys(entry).sort(),
        [
          "base",
          "lockedLabel",
          "mode",
          "packView",
          "resolvedProjectId",
          "role",
          "serverWorkGraph",
          "taskKey",
          "updatedAt",
        ],
      );
    }

    view.unmount();
  });
});

test("T3 (PLUG-658): retry after 1s and error handling never pollute cache on cold or warm threads", async (ctx: TestContext) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    // (a) Cold thread: initial & retry both fail -> shows "Без плагина", NOT written to Map/localStorage
    let errAttempts = 0;
    const viewA = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-err" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method) => {
        if (method === "threadRole") {
          errAttempts++;
          throw new Error("rpc down");
        }
        return {};
      },
    });
    await settle();
    assert.equal(errAttempts, 1);
    assert.ok(viewA.buttons()[0]!.text.includes("…"), "still loading while waiting for retry");

    ctx.mock.timers.tick(1000);
    await settle();
    assert.equal(errAttempts, 2);
    assert.ok(viewA.buttons()[0]!.text.includes("Без плагина"));
    assert.equal(readRoleCache("thr-demo-err"), null);
    assert.equal(readPersistedMap(storage).has("thr-demo-err"), false);
    viewA.unmount();

    // Reopening thr-demo-err starts with "…" again
    const viewAReopen = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-err" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: () => deferred().promise,
    });
    assert.ok(viewAReopen.buttons()[0]!.text.includes("…"));
    viewAReopen.unmount();

    // (b) Cold thread: first fails, retry returns architect -> shows "Архитектор" and caches it
    let okAttempts = 0;
    const viewB = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-err-ok" } },
      settings: { language: "ru", workGraph: "off" },
      rpc: async (method) => {
        if (method === "threadRole") {
          okAttempts++;
          if (okAttempts === 1) throw new Error("transient");
          return { role: "architect", base: "architect", rolePackRev: null, rolePackActive: null, rolePackName: null };
        }
        return {};
      },
    });
    await settle();
    assert.ok(viewB.buttons()[0]!.text.includes("…"));
    ctx.mock.timers.tick(1000);
    await settle();
    assert.equal(okAttempts, 2);
    assert.ok(viewB.buttons()[0]!.text.includes("Архитектор"));
    assert.equal(readRoleCache("thr-demo-err-ok")?.role, "architect");
    assert.equal(readPersistedMap(storage).get("thr-demo-err-ok")?.role, "architect");
    viewB.unmount();

    // (c) Warm thread: cached orchestrator, both SWR calls fail -> preserves orchestrator in UI, Map, and localStorage
    writeRoleCache(
      "thr-demo-warm",
      makeEntry({ role: "orchestrator", base: "orchestrator", mode: "manual", serverWorkGraph: "strict" }),
    );
    let warmAttempts = 0;
    const viewC = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-warm" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method) => {
        if (method === "threadRole") {
          warmAttempts++;
          throw new Error("offline");
        }
        return {};
      },
    });
    await settle();
    ctx.mock.timers.tick(1000);
    await settle();
    assert.equal(warmAttempts, 2);
    assert.ok(viewC.buttons()[0]!.text.includes("Оркестратор"));
    assert.equal(readRoleCache("thr-demo-warm")?.role, "orchestrator");
    assert.equal(readPersistedMap(storage).get("thr-demo-warm")?.role, "orchestrator");
    viewC.unmount();
  });
});

test("T4 (PLUG-658): setThreadRole immediately updates UI and cache on success and preserves state with error on failure", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    writeRoleCache(
      "thr-demo-sw",
      makeEntry({
        role: "executor",
        base: "executor",
        mode: "manual",
        taskKey: "DEMO-1",
        serverWorkGraph: "strict",
        resolvedProjectId: "proj-demo-1",
      }),
    );

    let roleReadCalls = 0;
    const secondRoleRead = deferred();
    let failNextSave = false;

    const view = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-sw" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method, input) => {
        if (method === "threadRole") {
          roleReadCalls++;
          if (roleReadCalls === 1) {
            return { role: "executor", base: "executor", rolePackRev: null, rolePackActive: null, rolePackName: null };
          }
          return secondRoleRead.promise;
        }
        if (method === "availableRoles") return { roles: null };
        if (method === "taskConfirmationMode") {
          return { taskKey: "DEMO-1", mode: "manual", workGraph: "strict", projectId: "proj-demo-1" };
        }
        if (method === "setThreadRole") {
          if (failNextSave) throw new Error("write refused");
          return { ok: true, role: input.role };
        }
        return {};
      },
    });
    await settle();
    assert.equal(roleReadCalls, 1);

    // (a) Select auditor -> setThreadRole resolves while roleRefresh's threadRole is still pending
    view.selectMenuItem("Аудитор");
    await settle();
    assert.ok(view.buttons()[0]!.text.includes("Аудитор"), `got: ${view.buttons()[0]!.text}`);
    assert.equal(roleReadCalls, 2, "roleRefresh triggered a fresh threadRole call");
    const afterSwitchMem = readRoleCache("thr-demo-sw");
    const afterSwitchLs = readPersistedMap(storage).get("thr-demo-sw");
    for (const entry of [afterSwitchMem, afterSwitchLs]) {
      assert.equal(entry?.role, "auditor");
      assert.equal(entry?.base, "auditor");
      assert.equal(entry?.mode, null);
      assert.equal(entry?.taskKey, null);
    }

    // (b) Select orchestrator -> setThreadRole rejects -> UI and cache stay auditor, roleError visible
    failNextSave = true;
    view.selectMenuItem("Оркестратор");
    await settle();
    assert.ok(view.buttons()[0]!.text.includes("Аудитор"));
    assert.equal(readRoleCache("thr-demo-sw")?.role, "auditor");
    assert.equal(readPersistedMap(storage).get("thr-demo-sw")?.role, "auditor");
    assert.ok(view.menuLabels().some((l) => l.includes("write refused")));

    view.unmount();
  });
});

test("T5 (PLUG-658): new-thread allows DEFAULT_ROLE on cache miss and isolates keys new:<projectId|*>", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    // (a) Cache miss in new-thread -> DEFAULT_ROLE ("Исполнитель")
    const view1 = mountComposerAction("role-menu", {
      composer: { scope: { kind: "new-thread", projectId: "proj-demo-1" } },
      settings: { language: "ru", workGraph: "off" },
      rpc: async (method) => {
        if (method === "setPendingRole") return { ok: true };
        return deferred().promise;
      },
    });
    assert.ok(view1.buttons()[0]!.text.includes("Исполнитель"));

    // (b) Pick orchestrator in proj-demo-1
    view1.selectMenuItem("Оркестратор");
    await settle();
    view1.unmount();

    // Reopen new-thread with proj-demo-1 -> synchronously shows "Оркестратор"
    const view1Again = mountComposerAction("role-menu", {
      composer: { scope: { kind: "new-thread", projectId: "proj-demo-1" } },
      settings: { language: "ru", workGraph: "off" },
      rpc: () => deferred().promise,
    });
    assert.ok(view1Again.buttons()[0]!.text.includes("Оркестратор"));
    view1Again.unmount();

    // Open new-thread with proj-demo-2 -> separate key, miss -> "Исполнитель", pick Auditor
    const view2 = mountComposerAction("role-menu", {
      composer: { scope: { kind: "new-thread", projectId: "proj-demo-2" } },
      settings: { language: "ru", workGraph: "off" },
      rpc: async (method) => (method === "setPendingRole" ? { ok: true } : deferred().promise),
    });
    assert.ok(view2.buttons()[0]!.text.includes("Исполнитель"));
    view2.selectMenuItem("Аудитор");
    await settle();
    view2.unmount();

    // Open new-thread with projectId: null -> key new:*, miss -> "Исполнитель", pick Architect
    const viewNull = mountComposerAction("role-menu", {
      composer: { scope: { kind: "new-thread", projectId: null } },
      settings: { language: "ru", workGraph: "off" },
      rpc: async (method) => (method === "setPendingRole" ? { ok: true } : deferred().promise),
    });
    assert.ok(viewNull.buttons()[0]!.text.includes("Исполнитель"));
    viewNull.selectMenuItem("Архитектор");
    await settle();
    viewNull.unmount();

    // Verify separate keys in localStorage and no collision with plain threadId
    writeRoleCache("proj-demo-1", makeEntry({ role: "researcher", base: "researcher" }));
    const persisted = readPersistedMap(storage);
    assert.equal(persisted.get("new:proj-demo-1")?.role, "orchestrator");
    assert.equal(persisted.get("new:proj-demo-2")?.role, "auditor");
    assert.equal(persisted.get("new:*")?.role, "architect");
    assert.equal(persisted.get("proj-demo-1")?.role, "researcher");
  });
});

test("T6 (PLUG-658): LRU cap of 500 entries, read promotion, eviction, and hydration on fresh instance", () => {
  const storage = new MemoryStorage();
  const cache = createRoleCache({ storage });

  for (let i = 0; i < ROLE_CACHE_MAX_ENTRIES; i++) {
    cache.write(
      `thr-demo-${i}`,
      makeEntry({
        role: i % 2 === 0 ? "orchestrator" : "auditor",
        base: i % 2 === 0 ? "orchestrator" : "auditor",
        mode: i % 2 === 0 ? "manual" : null,
        taskKey: i === 0 ? "DEMO-1" : null,
        serverWorkGraph: "strict",
        resolvedProjectId: `proj-demo-${i % 3}`,
        updatedAt: 1_700_000_000_000 + i,
      }),
    );
  }
  assert.equal(cache.size(), 500);

  // Touch thr-demo-0 -> moves to MRU tail
  const hit0 = cache.read("thr-demo-0");
  assert.ok(hit0);
  assert.equal(hit0.taskKey, "DEMO-1");

  // Write thr-demo-500 -> evicts thr-demo-1 (oldest unused)
  cache.write(
    "thr-demo-500",
    makeEntry({
      role: "researcher",
      base: "researcher",
      packView: { rev: 5, active: true, name: "Custom" },
      lockedLabel: null,
      mode: "auto",
      taskKey: null,
      serverWorkGraph: "shadow",
      resolvedProjectId: "proj-demo-9",
      updatedAt: 1_700_000_001_000,
    }),
  );

  assert.equal(cache.size(), 500);
  const rawArr = JSON.parse(storage.getItem(ROLE_CACHE_STORAGE_KEY)!) as Array<[string, CachedRoleEntry]>;
  assert.equal(rawArr.length, 500);
  assert.equal(cache.read("thr-demo-1"), null);
  assert.ok(cache.read("thr-demo-0"));
  assert.ok(cache.read("thr-demo-500"));

  // Fresh instance hydrates all 9 fields and preserves LRU order
  const fresh = createRoleCache({ storage });
  assert.equal(fresh.size(), 500);
  assert.equal(fresh.read("thr-demo-1"), null);
  const restored0 = fresh.read("thr-demo-0");
  assert.deepEqual(restored0, {
    role: "orchestrator",
    base: "orchestrator",
    packView: NO_PACK,
    lockedLabel: null,
    mode: "manual",
    taskKey: "DEMO-1",
    serverWorkGraph: "strict",
    resolvedProjectId: "proj-demo-0",
    updatedAt: 1_700_000_000_000,
  });
  const restored500 = fresh.read("thr-demo-500");
  assert.deepEqual(restored500, {
    role: "researcher",
    base: "researcher",
    packView: { rev: 5, active: true, name: "Custom" },
    lockedLabel: null,
    mode: "auto",
    taskKey: null,
    serverWorkGraph: "shadow",
    resolvedProjectId: "proj-demo-9",
    updatedAt: 1_700_000_001_000,
  });

  // Writing one more entry evicts thr-demo-2 (oldest), keeping thr-demo-0 & thr-demo-500
  fresh.write("thr-demo-501", makeEntry({ role: "architect", base: "architect" }));
  assert.equal(fresh.read("thr-demo-2"), null);
  assert.ok(fresh.read("thr-demo-0"));
  assert.ok(fresh.read("thr-demo-500"));
});

test("T7 (PLUG-658): resilient when localStorage is undefined, throws SecurityError/QuotaExceededError, or holds corrupt JSON", async () => {
  // (a) localStorage === undefined
  await withFakeLocalStorage(undefined, () => {
    assert.doesNotThrow(() => {
      writeRoleCache("thr-demo-mem", makeEntry({ role: "architect", base: "architect" }));
    });
    assert.equal(readRoleCache("thr-demo-mem")?.role, "architect");
  });

  // (b) getItem throws SecurityError, setItem throws QuotaExceededError
  const throwingStorage: RoleCacheStorage = {
    getItem() {
      const err = new Error("blocked");
      err.name = "SecurityError";
      throw err;
    },
    setItem() {
      const err = new Error("quota");
      err.name = "QuotaExceededError";
      throw err;
    },
  };
  const cacheThrow = createRoleCache({ storage: throwingStorage });
  assert.doesNotThrow(() => {
    assert.equal(cacheThrow.read("thr-demo-x"), null);
    cacheThrow.write("thr-demo-x", makeEntry({ role: "auditor", base: "auditor" }));
  });
  assert.equal(cacheThrow.read("thr-demo-x")?.role, "auditor");

  // (c) Corrupt JSON "{broken" and array with 1 valid + 1 corrupt entry
  const brokenStorage = new MemoryStorage();
  brokenStorage.setItem(ROLE_CACHE_STORAGE_KEY, "{broken");
  const cacheBroken = createRoleCache({ storage: brokenStorage });
  assert.doesNotThrow(() => {
    assert.equal(cacheBroken.size(), 0);
  });

  const mixedStorage = new MemoryStorage();
  mixedStorage.setItem(
    ROLE_CACHE_STORAGE_KEY,
    JSON.stringify([
      ["thr-demo-bad", { role: 123, base: null }],
      ["thr-demo-good", makeEntry({ role: "researcher", base: "researcher" })],
    ]),
  );
  const cacheMixed = createRoleCache({ storage: mixedStorage });
  assert.equal(cacheMixed.size(), 1);
  assert.equal(cacheMixed.read("thr-demo-bad"), null);
  assert.equal(cacheMixed.read("thr-demo-good")?.role, "researcher");
});

test("T8 (PLUG-658): special roles (helper, pack:*) cache cleanly and serverWorkGraph only resets on real setting changes", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    // (a1) helper role
    let taskModeCalls = 0;
    const viewHelper = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-helper" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method) => {
        if (method === "threadRole") return { role: "helper", base: "helper" };
        if (method === "taskConfirmationMode") {
          taskModeCalls++;
          return {};
        }
        if (method === "projectApprovalMode") return { mode: "auto", workGraph: "strict", projectId: "proj-demo-1" };
        return {};
      },
    });
    await settle();
    assert.ok(viewHelper.buttons()[0]!.text.includes("Помощник"));
    assert.equal(viewHelper.hasSeparator(), false);
    assert.equal(taskModeCalls, 0);
    assert.equal(readRoleCache("thr-demo-helper")?.lockedLabel, "Помощник");
    assert.equal(readRoleCache("thr-demo-helper")?.base, "helper");
    viewHelper.unmount();

    // Warm reopen of helper: synchronous, no approval section, 0 taskConfirmationMode
    const viewHelperWarm = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-helper" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: (method) => {
        if (method === "taskConfirmationMode") taskModeCalls++;
        return deferred().promise;
      },
    });
    assert.ok(viewHelperWarm.buttons()[0]!.text.includes("Помощник"));
    assert.equal(viewHelperWarm.hasSeparator(), false);
    assert.equal(taskModeCalls, 0);
    viewHelperWarm.unmount();

    // (a2) pack:custom-coord
    const viewPack = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-pack" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method) => {
        if (method === "threadRole") {
          return {
            role: "pack:custom-coord",
            base: "orchestrator",
            rolePackRev: 7,
            rolePackActive: true,
            rolePackName: "Координатор+",
          };
        }
        if (method === "projectApprovalMode") return { mode: "manual", workGraph: "strict", projectId: "proj-demo-1" };
        return {};
      },
    });
    await settle();
    assert.ok(viewPack.buttons()[0]!.text.includes("Координатор+"));
    assert.deepEqual(readRoleCache("thr-demo-pack")?.packView, {
      rev: 7,
      active: true,
      name: "Координатор+",
    });
    viewPack.unmount();

    // Warm reopen of pack: synchronous without flicker
    const viewPackWarm = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-pack" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: () => deferred().promise,
    });
    assert.ok(viewPackWarm.buttons()[0]!.text.includes("Координатор+"));
    assert.ok(viewPackWarm.buttons()[0]!.text.includes("👤"));
    viewPackWarm.unmount();

    // (b) Warm thread with serverWorkGraph: "strict" preserves it on mount without settings change,
    //     then resets and re-reads when values.workGraph actually changes.
    writeRoleCache(
      "thr-demo-wg",
      makeEntry({
        role: "orchestrator",
        base: "orchestrator",
        mode: "auto",
        serverWorkGraph: "strict",
        resolvedProjectId: "proj-demo-1",
      }),
    );
    let approvalCalls = 0;
    const secondApproval = deferred();
    const viewWg = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-wg" } },
      settings: { language: "ru", workGraph: "off" },
      rpc: (method) => {
        if (method === "projectApprovalMode") {
          approvalCalls++;
          if (approvalCalls === 1) return deferred().promise;
          return secondApproval.promise;
        }
        return deferred().promise;
      },
    });
    // Cached serverWorkGraph="strict" is NOT wiped on initial mount (even though global setting is "off")
    assert.ok(viewWg.buttons()[0]!.text.includes("✅"), `got: ${viewWg.buttons()[0]!.text}`);
    assert.equal(approvalCalls, 1);

    // Real change to values.workGraph -> resets serverWorkGraph and re-reads from server
    viewWg.setSettings({ language: "ru", workGraph: "off-changed" });
    assert.equal(approvalCalls, 2);
    // While secondApproval is pending, serverWorkGraph was reset to null -> falls back to off -> no ✅
    assert.equal(viewWg.buttons()[0]!.text.includes("✅"), false);

    secondApproval.resolve({ mode: "manual", workGraph: "strict", projectId: "proj-demo-1" });
    await settle();
    assert.ok(viewWg.buttons()[0]!.text.includes("👤"));
    assert.equal(readRoleCache("thr-demo-wg")?.serverWorkGraph, "strict");
    viewWg.unmount();
  });
});

// ── Part 2: Eliminating the triple RPC cascade (T9–T13) ────────────────────

test("T9 (PLUG-658): cold orchestrator click does 1 threadRole, 1 availableRoles, 1 projectApprovalMode, 0 taskConfirmationMode, no repeat after setResolvedProjectId", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    const counts: Record<string, number> = {};
    const view = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-coord" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method) => {
        counts[method] = (counts[method] ?? 0) + 1;
        if (method === "threadRole") {
          return { role: "orchestrator", base: "orchestrator", rolePackRev: null, rolePackActive: null, rolePackName: null };
        }
        if (method === "availableRoles") return { roles: null };
        if (method === "projectApprovalMode") {
          return { mode: "auto", workGraph: "strict", projectId: "proj-demo-resolved" };
        }
        return {};
      },
    });
    await settle();
    assert.equal(counts.threadRole ?? 0, 1);
    assert.equal(counts.availableRoles ?? 0, 1);
    assert.equal(counts.projectApprovalMode ?? 0, 1);
    assert.equal(counts.taskConfirmationMode ?? 0, 0);
    view.unmount();
  });
});

test("T10 (PLUG-658): warm orchestrator click renders synchronously and uses exact 1/1/1/0 RPC budget even when projectId resolves", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    writeRoleCache(
      "thr-demo-coord",
      makeEntry({
        role: "orchestrator",
        base: "orchestrator",
        mode: "manual",
        serverWorkGraph: "strict",
        resolvedProjectId: null,
      }),
    );
    const counts: Record<string, number> = {};
    const roleDef = deferred();
    const view = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-coord" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method) => {
        counts[method] = (counts[method] ?? 0) + 1;
        if (method === "threadRole") return roleDef.promise;
        if (method === "availableRoles") return { roles: null };
        if (method === "projectApprovalMode") {
          return { mode: "manual", workGraph: "strict", projectId: "proj-demo-resolved" };
        }
        return {};
      },
    });

    // Synchronous render before threadRole resolves
    assert.ok(view.buttons()[0]!.text.includes("Оркестратор"));

    roleDef.resolve({
      role: "orchestrator",
      base: "orchestrator",
      rolePackRev: null,
      rolePackActive: null,
      rolePackName: null,
    });
    await settle();
    assert.equal(counts.threadRole ?? 0, 1);
    assert.equal(counts.availableRoles ?? 0, 1);
    assert.equal(counts.projectApprovalMode ?? 0, 1);
    assert.equal(counts.taskConfirmationMode ?? 0, 0);
    view.unmount();
  });
});

test("T11 (PLUG-658): cold and warm executor clicks do 1 threadRole, 1 availableRoles, 1 taskConfirmationMode, 0 projectApprovalMode", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    for (const phase of ["cold", "warm"] as const) {
      const counts: Record<string, number> = {};
      const view = mountComposerAction("role-menu", {
        composer: { scope: { kind: "thread", threadId: "thr-demo-exec" } },
        settings: { language: "ru", workGraph: "strict" },
        rpc: async (method) => {
          counts[method] = (counts[method] ?? 0) + 1;
          if (method === "threadRole") {
            return { role: "executor", base: "executor", rolePackRev: null, rolePackActive: null, rolePackName: null };
          }
          if (method === "availableRoles") return { roles: null };
          if (method === "taskConfirmationMode") {
            return { taskKey: "DEMO-1", mode: "manual", workGraph: "strict", projectId: "proj-demo-1" };
          }
          return {};
        },
      });
      await settle();
      assert.equal(counts.threadRole ?? 0, 1, `${phase}: threadRole`);
      assert.equal(counts.availableRoles ?? 0, 1, `${phase}: availableRoles`);
      assert.equal(counts.taskConfirmationMode ?? 0, 1, `${phase}: taskConfirmationMode`);
      assert.equal(counts.projectApprovalMode ?? 0, 0, `${phase}: projectApprovalMode`);
      view.unmount();
    }
  });
});

test("T12 (PLUG-658): non-executor roles never call taskConfirmationMode, and switching from warm executor to cold thread calls 0 taskConfirmationMode while loading", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    // (a) Cold clicks for none, auditor, researcher, architect, helper
    for (const role of ["none", "auditor", "researcher", "architect", "helper"] as const) {
      const counts: Record<string, number> = {};
      const view = mountComposerAction("role-menu", {
        composer: { scope: { kind: "thread", threadId: `thr-demo-${role}` } },
        settings: { language: "ru", workGraph: "strict" },
        rpc: async (method) => {
          counts[method] = (counts[method] ?? 0) + 1;
          if (method === "threadRole") {
            return { role, base: role, rolePackRev: null, rolePackActive: null, rolePackName: null };
          }
          if (method === "availableRoles") return { roles: null };
          if (method === "projectApprovalMode") {
            return { mode: "auto", workGraph: "strict", projectId: "proj-demo-1" };
          }
          return {};
        },
      });
      await settle();
      assert.equal(counts.threadRole ?? 0, 1, `${role}: threadRole`);
      assert.equal(counts.availableRoles ?? 0, 1, `${role}: availableRoles`);
      assert.equal(counts.taskConfirmationMode ?? 0, 0, `${role}: taskConfirmationMode`);
      assert.equal(counts.projectApprovalMode ?? 0, 1, `${role}: projectApprovalMode`);
      view.unmount();
    }

    // (b) Switch from warm thr-demo-exec (executor) to cold thr-demo-new (threadRole pending)
    writeRoleCache(
      "thr-demo-exec",
      makeEntry({
        role: "executor",
        base: "executor",
        mode: "manual",
        taskKey: "DEMO-1",
        serverWorkGraph: "strict",
        resolvedProjectId: "proj-demo-1",
      }),
    );
    const taskModeThreads: Array<string | undefined> = [];
    const coldRole = deferred();
    const view = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-exec" } },
      settings: { language: "ru", workGraph: "strict" },
      rpc: async (method, input) => {
        if (method === "taskConfirmationMode") {
          taskModeThreads.push(input.threadId as string | undefined);
          return { taskKey: "DEMO-1", mode: "manual", workGraph: "strict", projectId: "proj-demo-1" };
        }
        if (method === "threadRole") {
          if (input.threadId === "thr-demo-new") return coldRole.promise;
          return { role: "executor", base: "executor", rolePackRev: null, rolePackActive: null, rolePackName: null };
        }
        return {};
      },
    });
    await settle();
    assert.deepEqual(taskModeThreads, ["thr-demo-exec"]);

    view.setComposer({ scope: { kind: "thread", threadId: "thr-demo-new" } });
    await settle();
    assert.ok(view.buttons()[0]!.text.includes("…"));
    assert.equal(
      taskModeThreads.filter((id) => id === "thr-demo-new").length,
      0,
      "0 taskConfirmationMode calls for cold thread while loadingRole === true",
    );
    view.unmount();
  });
});

test("T13 (PLUG-658): settings changes only re-run Effect 2, and out-of-order slow threadRole is ignored", async () => {
  const storage = new MemoryStorage();
  await withFakeLocalStorage(storage, async () => {
    // (a) Changing projectConfigs and workGraph re-runs ONLY Effect 2
    const counts: Record<string, number> = {};
    const view = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-coord" } },
      settings: { language: "ru", workGraph: "strict", projectConfigs: "{}" },
      rpc: async (method) => {
        counts[method] = (counts[method] ?? 0) + 1;
        if (method === "threadRole") {
          return { role: "orchestrator", base: "orchestrator", rolePackRev: null, rolePackActive: null, rolePackName: null };
        }
        if (method === "availableRoles") return { roles: null };
        if (method === "projectApprovalMode") {
          return { mode: "auto", workGraph: "strict", projectId: "proj-demo-1" };
        }
        return {};
      },
    });
    await settle();
    assert.equal(counts.threadRole, 1);
    assert.equal(counts.availableRoles, 1);
    assert.equal(counts.projectApprovalMode, 1);

    view.setSettings({
      language: "ru",
      workGraph: "strict",
      projectConfigs: JSON.stringify({ "proj-demo-1": { approvalMode: "manual" } }),
    });
    await settle();
    assert.equal(counts.threadRole, 1);
    assert.equal(counts.availableRoles, 1);
    assert.equal(counts.projectApprovalMode, 2);

    view.setSettings({
      language: "ru",
      workGraph: "shadow",
      projectConfigs: JSON.stringify({ "proj-demo-1": { approvalMode: "manual" } }),
    });
    await settle();
    assert.equal(counts.threadRole, 1);
    assert.equal(counts.availableRoles, 1);
    assert.equal(counts.projectApprovalMode, 3);
    view.unmount();

    // (b) Fast switch thr-demo-slow -> thr-demo-fast; slow resolves after fast
    const slowRole = deferred();
    const fastRole = deferred();
    const viewRace = mountComposerAction("role-menu", {
      composer: { scope: { kind: "thread", threadId: "thr-demo-slow" } },
      settings: { language: "ru", workGraph: "off" },
      rpc: (method, input) => {
        if (method === "threadRole") {
          return input.threadId === "thr-demo-slow" ? slowRole.promise : fastRole.promise;
        }
        return Promise.resolve({});
      },
    });
    viewRace.setComposer({ scope: { kind: "thread", threadId: "thr-demo-fast" } });

    fastRole.resolve({
      role: "auditor",
      base: "auditor",
      rolePackRev: null,
      rolePackActive: null,
      rolePackName: null,
    });
    await settle();
    assert.ok(viewRace.buttons()[0]!.text.includes("Аудитор"));

    // Late response from cancelled effect for thr-demo-slow must be dropped
    slowRole.resolve({
      role: "orchestrator",
      base: "orchestrator",
      rolePackRev: null,
      rolePackActive: null,
      rolePackName: null,
    });
    await settle();
    assert.ok(viewRace.buttons()[0]!.text.includes("Аудитор"));
    assert.equal(readRoleCache("thr-demo-fast")?.role, "auditor");
    assert.equal(readRoleCache("thr-demo-slow"), null);
    viewRace.unmount();
  });
});

// ── Part 3: Server fast paths for threadRole & projectApprovalMode (T14–T17) ──

const DEMO_POLICY = JSON.stringify({
  version: 1,
  limits: { maxActive: 4 },
  levels: { simple: { chain: ["simple"], autoFallback: true } },
  routes: { simple: { preset: "simple", provider: "acp-opencode" } },
});

async function setupServer(opts: {
  settings?: Record<string, string | boolean>;
  onThreadsGet?: (threadId: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
} = {}) {
  const getCalls: string[] = [];
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-plug658-"),
    settings: {
      language: "ru",
      policy: DEMO_POLICY,
      approvalMode: "auto",
      workGraph: "strict",
      ...opts.settings,
    },
    agentSkillIds: [
      "orchestrator-setup",
      "orchestrator-coordinator",
      "orchestrator-setup-ru",
      "orchestrator-coordinator-ru",
    ],
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          getCalls.push(threadId);
          if (opts.onThreadsGet) return await opts.onThreadsGet(threadId);
          return {
            id: threadId,
            projectId: "proj-demo-1",
            status: "idle",
            parentThreadId: null,
            originPluginId: null,
            archivedAt: null,
            deletedAt: null,
          };
        },
        send: async () => ({ ok: true }),
        list: async () => [],
        updatePluginMetadata: async () => ({}),
        getPluginMetadata: async () => ({}),
      },
    } as never,
  });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [...MIGRATIONS]);
  const store = new DelegationStore(db);
  await createPlugin(host.bb, {
    cmd: createCmd(),
    bbCli: {
      run: async (args): Promise<BbCliResult> => ({
        exitCode: 0,
        stdout: args[0] === "project" ? "[]" : "",
        stderr: "",
      }),
    },
  });
  await settleIo();
  return { host, harness: host.harness, store, getCalls };
}

test("T14 (PLUG-658): server threadRole uses store.threadFacts synchronously with 0 bb.sdk.threads.get calls and keeps §9 anti-nesting", async () => {
  const env = await setupServer();
  try {
    env.store.noteThreadSeen("thr-demo-root", 1_000, "proj-demo-1", null);
    env.store.setThreadRole("thr-demo-root", "orchestrator", "owner");

    env.store.noteThreadSeen("thr-demo-child", 2_000, "proj-demo-1", "thr-demo-root");
    env.store.setThreadRole("thr-demo-child", "orchestrator", "owner");

    env.store.noteThreadSeen("thr-demo-exec", 3_000, "proj-demo-1", null);
    env.store.setThreadRole("thr-demo-exec", "executor", "owner");

    env.getCalls.length = 0;

    const rRoot = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-root" })) as { role: string };
    const rChild = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-child" })) as { role: string };
    const rExec = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-exec" })) as { role: string };

    assert.equal(env.getCalls.length, 0, `expected 0 threads.get calls, got: ${env.getCalls.join(",")}`);
    assert.equal(rRoot.role, "orchestrator");
    assert.equal(rChild.role, "none");
    assert.equal(rExec.role, "executor");
  } finally {
    await env.harness.dispose();
  }
});

test("T15 (PLUG-658): server threadRole fetches threads.get once only for unknown orchestrator threads, caches to thread_facts, and handles errors", async () => {
  const env = await setupServer({
    onThreadsGet: (threadId) => {
      if (threadId === "thr-demo-c1") {
        return { id: threadId, projectId: "proj-demo-1", parentThreadId: null };
      }
      if (threadId === "thr-demo-c2") {
        return { id: threadId, projectId: "proj-demo-1", parentThreadId: "thr-demo-p" };
      }
      if (threadId === "thr-demo-fail") {
        throw new Error("threads.get failed");
      }
      return { id: threadId, projectId: "proj-demo-1", parentThreadId: null };
    },
  });
  try {
    env.store.setThreadRole("thr-demo-c1", "orchestrator", "owner");
    env.store.setThreadRole("thr-demo-c2", "orchestrator", "owner");
    env.store.setThreadRole("thr-demo-e", "executor", "owner");
    env.store.setThreadRole("thr-demo-fail", "orchestrator", "owner");
    env.getCalls.length = 0;

    // (a) c1 & c2: 1 threads.get on first call, persisted to thread_facts, 0 on second call
    const c1First = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-c1" })) as { role: string };
    assert.equal(c1First.role, "orchestrator");
    assert.deepEqual(env.getCalls, ["thr-demo-c1"]);
    assert.deepEqual(env.store.threadFacts("thr-demo-c1"), {
      projectId: "proj-demo-1",
      parentThreadId: null,
    });

    const c2First = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-c2" })) as { role: string };
    assert.equal(c2First.role, "none");
    assert.deepEqual(env.getCalls, ["thr-demo-c1", "thr-demo-c2"]);
    assert.deepEqual(env.store.threadFacts("thr-demo-c2"), {
      projectId: "proj-demo-1",
      parentThreadId: "thr-demo-p",
    });

    const c1Second = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-c1" })) as { role: string };
    const c2Second = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-c2" })) as { role: string };
    assert.equal(c1Second.role, "orchestrator");
    assert.equal(c2Second.role, "none");
    assert.deepEqual(env.getCalls, ["thr-demo-c1", "thr-demo-c2"]);

    // (b) executor and unknown role: 0 threads.get
    const eRes = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-e" })) as { role: string };
    const uRes = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-u" })) as { role: string };
    assert.equal(eRes.role, "executor");
    assert.equal(uRes.role, "none");
    assert.deepEqual(env.getCalls, ["thr-demo-c1", "thr-demo-c2"]);

    // (c) threads.get throws -> no exception, SQLite result returned, threadFacts stays undefined
    const failRes = (await env.harness.callRpc("threadRole", { threadId: "thr-demo-fail" })) as { role: string };
    assert.equal(failRes.role, "orchestrator");
    assert.equal(env.store.threadFacts("thr-demo-fail"), undefined);
  } finally {
    await env.harness.dispose();
  }
});

test("T16 (PLUG-658): server projectApprovalMode({ threadId }) reads thread_facts first, caches miss, preserves parentThreadId, and survives errors", async () => {
  const env = await setupServer({
    settings: {
      approvalMode: "auto",
      projectConfigs: JSON.stringify({
        "proj-demo-1": { approvalMode: "manual" },
        "proj-demo-2": { approvalMode: "manual" },
      }),
    },
    onThreadsGet: (threadId) => {
      if (threadId === "thr-demo-miss") {
        return { id: threadId, projectId: "proj-demo-1", parentThreadId: null };
      }
      if (threadId === "thr-demo-partial") {
        // Deliberately omits parentThreadId
        return { id: threadId, projectId: "proj-demo-2" };
      }
      if (threadId === "thr-demo-boom") {
        throw new Error("boom");
      }
      return { id: threadId, projectId: null, parentThreadId: null };
    },
  });
  try {
    // (a) thread_facts already has projectId -> 0 threads.get
    env.store.noteThreadSeen("thr-demo-known", 1_000, "proj-demo-1", null);
    env.getCalls.length = 0;
    const resA = (await env.harness.callRpc("projectApprovalMode", {
      threadId: "thr-demo-known",
    })) as { mode: string; projectId: string | null };
    assert.equal(env.getCalls.length, 0);
    assert.equal(resA.projectId, "proj-demo-1");
    assert.equal(resA.mode, "manual");

    // (b) thread_facts missing -> 1 threads.get on call 1, persisted, 0 on call 2
    const resB1 = (await env.harness.callRpc("projectApprovalMode", {
      threadId: "thr-demo-miss",
    })) as { mode: string; projectId: string | null };
    assert.deepEqual(env.getCalls, ["thr-demo-miss"]);
    assert.equal(resB1.projectId, "proj-demo-1");
    assert.equal(resB1.mode, "manual");
    assert.deepEqual(env.store.threadFacts("thr-demo-miss"), {
      projectId: "proj-demo-1",
      parentThreadId: null,
    });

    const resB2 = (await env.harness.callRpc("projectApprovalMode", {
      threadId: "thr-demo-miss",
    })) as { mode: string; projectId: string | null };
    assert.deepEqual(env.getCalls, ["thr-demo-miss"]);
    assert.equal(resB2.projectId, "proj-demo-1");
    assert.equal(resB2.mode, "manual");

    // (c) thread_facts has { projectId: null, parentThreadId: "thr-demo-parent" }, DTO lacks parentThreadId -> preserved
    env.store.noteThreadSeen("thr-demo-partial", 2_000, null, "thr-demo-parent");
    const resC = (await env.harness.callRpc("projectApprovalMode", {
      threadId: "thr-demo-partial",
    })) as { mode: string; projectId: string | null };
    assert.equal(resC.projectId, "proj-demo-2");
    assert.equal(resC.mode, "manual");
    assert.deepEqual(env.store.threadFacts("thr-demo-partial"), {
      projectId: "proj-demo-2",
      parentThreadId: "thr-demo-parent",
    });

    // (d) threads.get throws -> no exception, threadFacts untouched, global fallback with projectId: null
    const resD = (await env.harness.callRpc("projectApprovalMode", {
      threadId: "thr-demo-boom",
    })) as { mode: string; projectId: string | null };
    assert.equal(resD.projectId, null);
    assert.equal(resD.mode, "auto");
    assert.equal(env.store.threadFacts("thr-demo-boom"), undefined);
  } finally {
    await env.harness.dispose();
  }
});

test("T17 (PLUG-658): server projectApprovalMode with explicit projectId makes 0 bb.sdk.threads.get calls", async () => {
  const env = await setupServer({
    settings: {
      approvalMode: "auto",
      projectConfigs: JSON.stringify({
        "proj-demo-1": { approvalMode: "manual" },
      }),
    },
  });
  try {
    env.getCalls.length = 0;
    const res1 = (await env.harness.callRpc("projectApprovalMode", {
      projectId: "proj-demo-1",
      threadId: "thr-demo-any",
    })) as { mode: string; projectId: string | null };
    const res2 = (await env.harness.callRpc("projectApprovalMode", {
      projectId: "proj-demo-1",
    })) as { mode: string; projectId: string | null };

    assert.equal(env.getCalls.length, 0);
    assert.equal(res1.projectId, "proj-demo-1");
    assert.equal(res1.mode, "manual");
    assert.equal(res2.projectId, "proj-demo-1");
    assert.equal(res2.mode, "manual");
  } finally {
    await env.harness.dispose();
  }
});
