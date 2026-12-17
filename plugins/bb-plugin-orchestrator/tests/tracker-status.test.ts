import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { BbCliResult } from "../src/bb-cli.js";
import {
  createTrackerStatusClient, trackerStatusBatchFn, trackerStatusFn,
} from "../src/tracker-status.js";
import { INVALID_TASK_KEYS } from "./helpers/tracker-task-keys.js";

type Deps = Parameters<typeof createTrackerStatusClient>[0];
type Plugins = NonNullable<ReturnType<Deps["plugins"]>>;
const done = { task: { status: "done", key: "PLUG-7" } };
const missing = { task: null };
const unavailable = { status: 503, code: "plugin_not_running" };
const unknownMethod = { status: 404, code: "unknown_method" };
const keys = (first: number, count: number) =>
  Array.from({ length: count }, (_, i) => `P1-${first + i}`);
const rpcError = (reason: string) => ({ kind: "error", reason });
const deferred = (reason: string) => ({ kind: "deferred", reason });

function fakeClock() {
  let at = 0;
  const timers = new Map<() => void, number>();
  const schedule = (callback: () => void, ms: number) => {
    timers.set(callback, at + ms);
    return () => { timers.delete(callback); };
  };
  return {
    now: () => at,
    schedule,
    timeoutSignal(ms: number) {
      const controller = new AbortController();
      schedule(() => controller.abort(new DOMException("Test timeout", "TimeoutError")), ms);
      return controller.signal;
    },
    advance(ms: number) {
      at += ms;
      for (const [callback, due] of [...timers]) {
        if (due > at || !timers.delete(callback)) continue;
        callback();
      }
    },
  };
}

function rpc(respond: (key: string, signal: AbortSignal) => unknown | Promise<unknown>): Plugins {
  return {
    async callRpc({ input, outputSchema, signal }) {
      assert.ok(input && typeof input === "object" && "taskKey" in input);
      assert.ok(signal instanceof AbortSignal);
      return outputSchema.parse(await respond(String(input.taskKey), signal));
    },
  };
}

function controlledRpc() {
  const calls: {
    key: string;
    signal: AbortSignal;
    resolve(value: unknown): void;
    reject(reason: unknown): void;
  }[] = [];
  let active = 0;
  let peak = 0;
  const plugins = rpc((key, signal) => {
    active++;
    peak = Math.max(active, peak);
    return new Promise((resolve, reject) => {
      calls.push({ key, signal, resolve, reject });
    }).finally(() => { active--; });
  });
  return { calls, plugins, peak: () => peak, active: () => active };
}

function cliResult(value: unknown, exitCode = 0, timedOut = false): BbCliResult {
  return { stdout: JSON.stringify(value), stderr: "", exitCode, timedOut };
}

test("EXT-TASKS-RPC (R2) canonical keys, aliases, misses and validation before I/O", async () => {
  const calls: string[] = [];
  let reads = 0;
  const plugins = rpc((key) => {
    calls.push(key);
    if (key === "PLUG-999" || key === "UNKNOWN-1") return missing;
    const status = new Map([
      ["PLUG-2", "in_progress"], ["PLUG-3", "canceled"], ["OTHER-10", "todo"],
    ]).get(key);
    return status ? { task: { status } } : done;
  });
  const client = createTrackerStatusClient({
    plugins: () => { reads++; return plugins; },
    cli: { run: async () => assert.fail("unexpected CLI") },
  });
  const badKeys = [...INVALID_TASK_KEYS, "PLUG-9007199254740992"];
  assert.equal((await client.lookupMany([], "watchdog")).size, 0);
  const invalid = await client.lookupMany(badKeys, "shadow");
  for (const key of badKeys) assert.deepEqual(invalid.get(key), { kind: "invalid-key" }, key);
  assert.equal(reads, 0);

  const equivalents = ["plug-7", " PLUG-7\t", "PLUG-007", "LEGACYPLUG-1"];
  const result = await client.lookupMany(equivalents, "shadow");
  assert.deepEqual(calls.sort(), ["LEGACYPLUG-1", "PLUG-7"]);
  assert.equal(result.size, 4);
  for (const key of equivalents) assert.deepEqual(result.get(key), { kind: "found", status: "done" });

  const more = await trackerStatusBatchFn(client)([
    "PLUG-1", "plug-1", " PLUG-1\t", "legacyplug-1", "PLUG-2", "PLUG-3", "OTHER-10",
    "PLUG-999", "UNKNOWN-1", "PLUG-9007199254740991",
  ]);
  assert.equal(more.get("PLUG-2"), "in_progress");
  assert.equal(more.get("PLUG-3"), "canceled");
  assert.equal(more.get("OTHER-10"), "todo");
  assert.equal(more.get("PLUG-999"), null);
  assert.equal(more.get("UNKNOWN-1"), null);
  for (const key of ["PLUG-1", "plug-1", " PLUG-1\t", "legacyplug-1", "PLUG-9007199254740991"]) {
    assert.equal(more.get(key), "done");
  }
  assert.equal(calls.filter((key) => key === "PLUG-1").length, 1);
});

test("EXT-TASKS-RPC (R3) lazy SDK receiver, five outcomes and adapter behavior", async () => {
  let sdkReads = 0;
  let value: unknown;
  const log: string[] = [];
  const failCli = { run: async () => assert.fail("unexpected CLI") };
  function pluginAs(status: string): Plugins {
    const receiver: Plugins = {
      async callRpc({ outputSchema }) {
        assert.equal(this, receiver);
        return outputSchema.parse({ task: { status } });
      },
    };
    return receiver;
  }
  let plugins = pluginAs("todo");
  const client = createTrackerStatusClient({
    plugins: () => { sdkReads++; return plugins; },
    cli: failCli,
    log: { warn: (line) => log.push(line) },
    limits: { passMaxKeys: 1, failureLimit: 10 },
  });
  const single = trackerStatusFn(client);
  const batch = trackerStatusBatchFn(client);
  assert.equal(sdkReads, 0);
  assert.equal(await single("invalid"), null);
  assert.equal((await batch([])).size, 0);
  assert.equal(sdkReads, 0);
  plugins = pluginAs("in_progress");
  assert.equal(await single("PLUG-1"), "in_progress");
  plugins = pluginAs("todo");
  assert.equal(await single("PLUG-1"), "todo");

  plugins = rpc(() => value);
  value = missing;
  assert.equal(await single("PLUG-1"), null);
  for (value of [{}, { task: {} }, { task: { status: 5 } }, { task: { status: "" } }]) {
    const outcomes = await client.lookupMany(["PLUG-1"], "single");
    assert.deepEqual(outcomes.get("PLUG-1"), rpcError("invalid-response"));
  }
  for (const fault of [unavailable, { status: 500, code: "handler_error" }, { status: 404, code: "plugin_not_found" }]) {
    plugins = rpc(() => { throw fault; });
    await assert.rejects(single("PLUG-1"), /rpc/);
  }
  assert.equal((await batch(["PLUG-1", "PLUG-2"])).size, 0);
  assert.match(log.at(-1)!, /rpc=1, pass-keys=1/);

  const paused = createTrackerStatusClient({
    plugins: () => plugins, cli: failCli, limits: { failureLimit: 1 },
  });
  await assert.rejects(trackerStatusFn(paused)("PLUG-1"), /rpc/);
  await assert.rejects(trackerStatusFn(paused)("PLUG-2"), /outage/);
});

test("EXT-TASKS-RPC (R4) overlapping passes stop waiting at their own deadline", async () => {
  for (const releaseBeforeDeadline of [false, true]) {
    const clock = fakeClock();
    const held = controlledRpc();
    const client = createTrackerStatusClient({
      ...clock, plugins: () => held.plugins, cli: null, limits: { passDeadlineMs: 20 },
    });
    const first = client.lookupMany(keys(1, 4), "shadow");
    clock.advance(5);
    const second = client.lookupMany(["PLUG-9"], "watchdog");
    assert.equal(held.calls.length, 4);
    if (releaseBeforeDeadline) {
      clock.advance(19);
      held.calls[0]!.resolve(done);
      await setImmediate();
      assert.equal(held.calls.length, 5);
      assert.equal(held.calls[4]?.key, "PLUG-9");
      held.calls[4]!.resolve(done);
      assert.equal((await second).get("PLUG-9")?.kind, "found");
    } else {
      clock.advance(20);
      assert.deepEqual((await second).get("PLUG-9"), deferred("pass-deadline"));
      assert.equal(held.calls.length, 4);
      assert.ok(held.calls.every(({ signal }) => !signal.aborted));
    }
    for (const call of held.calls) call.resolve(done);
    await first;
    assert.equal(held.calls.length, releaseBeforeDeadline ? 5 : 4);
    assert.equal(held.peak(), 4);
    const next = client.lookupMany(["PLUG-10"], "watchdog");
    assert.equal(held.calls.at(-1)?.key, "PLUG-10");
    held.calls.at(-1)!.resolve(done);
    await next;
  }
});

test("EXT-TASKS-RPC (R4) outage limits cross-source starts; old generations cannot change recovery", async () => {
  for (const lateOutcome of ["found", "error"]) {
    const clock = fakeClock();
    const held = controlledRpc();
    const warnings: string[] = [];
    // Run once with the production cooldown and once with a short test cooldown.
    const cooldown = lateOutcome === "found" ? 60_000 : 60;
    const client = createTrackerStatusClient({
      ...clock, plugins: () => held.plugins,
      cli: { run: async () => assert.fail("no CLI on RPC failure") },
      log: { warn: (line) => warnings.push(line) },
      limits: {
        rpcTimeoutMs: 120_000,
        passDeadlineMs: 120_000,
        ...(cooldown === 60 ? { outageCooldownMs: cooldown } : {}),
      },
    });
    const first = client.lookupMany(keys(101, 12), "shadow");
    const waiting = client.lookupMany(["PLUG-1"], "watchdog");
    assert.equal(held.calls.length, 4);
    for (let i = 0; i < 3; i++) {
      held.calls[i]!.reject(unavailable);
      await setImmediate();
    }
    assert.equal(held.calls.length, 6);
    assert.deepEqual((await waiting).get("PLUG-1"), deferred("outage"));
    held.calls[3]!.resolve(missing);
    held.calls[4]!.reject(unavailable);
    await setImmediate();
    clock.advance(cooldown - 1);
    assert.deepEqual((await client.lookupMany(["PLUG-2"], "watchdog")).get("PLUG-2"), deferred("outage"));
    assert.equal(held.calls.length, 6);
    clock.advance(1);
    const second = client.lookupMany(keys(201, 5), "watchdog");
    assert.equal(held.calls.length, 9);
    for (let i = 6; i < 8; i++) {
      held.calls[i]!.reject(unavailable);
      await setImmediate();
    }
    assert.equal(warnings.filter((line) => line.includes("paused")).length, 1);
    if (lateOutcome === "found") held.calls[5]!.resolve(done);
    else held.calls[5]!.reject(unavailable);
    const earlier = await first;
    assert.equal(earlier.get(held.calls[5]!.key)?.kind, lateOutcome);
    assert.equal(earlier.get(held.calls[3]!.key)?.kind, "missing");
    assert.equal(warnings.filter((line) => line.includes("paused")).length, 1);
    held.calls[8]!.reject(unavailable);
    await setImmediate();
    assert.equal(warnings.filter((line) => line.includes("paused")).length, 2);
    for (const call of held.calls.slice(9)) call.reject(unavailable);
    await second;
    assert.equal(held.peak(), 4);
  }
});

test("EXT-TASKS-RPC (R4) missing resets consecutive failures in the current generation", async () => {
  let found = false;
  const client = createTrackerStatusClient({
    plugins: () => rpc(() => {
      if (found) return missing;
      throw unavailable;
    }),
    cli: null,
  });
  const read = trackerStatusFn(client);
  for (let cycle = 0; cycle < 2; cycle++) {
    found = false;
    await assert.rejects(read("PLUG-1"), /rpc/);
    await assert.rejects(read("PLUG-2"), /rpc/);
    found = true;
    assert.equal(await read("PLUG-3"), null);
  }
});

test("EXT-TASKS-RPC (R4) RPC timeout signal and late completion retain admission", async () => {
  for (const settleOnAbort of [true, false]) {
    const clock = fakeClock();
    let settle!: () => void;
    const signals: AbortSignal[] = [];
    const plugins = rpc((_key, signal) => {
      signals.push(signal);
      return new Promise((resolve, reject) => {
        settle = () => resolve(done);
        if (settleOnAbort) signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const client = createTrackerStatusClient({
      ...clock, plugins: () => plugins, cli: null,
      limits: { rpcTimeoutMs: 50, requestConcurrency: 1, passDeadlineMs: 25 },
    });
    const first = client.lookupMany(["PLUG-1"], "shadow");
    const second = client.lookupMany(["PLUG-2"], "watchdog");
    clock.advance(25);
    assert.deepEqual((await second).get("PLUG-2"), deferred("pass-deadline"));
    assert.equal(signals[0]?.aborted, false);
    clock.advance(25);
    assert.equal(signals[0]?.aborted, true);
    if (!settleOnAbort) {
      const third = client.lookupMany(["PLUG-3"], "watchdog");
      clock.advance(25);
      assert.deepEqual((await third).get("PLUG-3"), deferred("pass-deadline"));
      settle();
    }
    assert.deepEqual((await first).get("PLUG-1"), rpcError("timeout"));
    assert.equal(signals.length, 1);
    const next = client.lookupMany(["PLUG-4"], "watchdog");
    settle();
    assert.equal((await next).get("PLUG-4")?.kind, "found");
  }
});

test("EXT-TASKS-RPC (R4) slow CLI keeps its slot after both timeout and pass deadline", async () => {
  const clock = fakeClock();
  const cliCalls: string[] = [];
  let settle!: (result: BbCliResult) => void;
  const client = createTrackerStatusClient({
    ...clock,
    plugins: () => null,
    cli: { run: (args, opts) => {
      assert.equal(opts?.timeoutMs, 10_000);
      cliCalls.push(args[2]!);
      return new Promise((resolve) => { settle = resolve; });
    } },
    limits: { passDeadlineMs: 25 },
  });
  let firstDone = false;
  const first = client.lookupMany(["PLUG-1", "PLUG-2"], "shadow").then((value) => {
    firstDone = true;
    return value;
  });
  clock.advance(10_001);
  const second = client.lookupMany(["PLUG-3"], "watchdog");
  clock.advance(25);
  assert.deepEqual((await second).get("PLUG-3"), deferred("pass-deadline"));
  assert.equal(firstDone, false);
  assert.deepEqual(cliCalls, ["PLUG-1"]);
  settle(cliResult(done, 0, true));
  const outcomes = await first;
  assert.deepEqual(outcomes.get("PLUG-1"), rpcError("timeout"));
  assert.deepEqual(outcomes.get("PLUG-2"), deferred("pass-deadline"));
  const next = client.lookupMany(["PLUG-4"], "watchdog");
  settle(cliResult(done));
  assert.equal((await next).get("PLUG-4")?.kind, "found");
  assert.deepEqual(cliCalls, ["PLUG-1", "PLUG-4"]);
});

test("EXT-TASKS-RPC (R4) unknown_method continuation rechecks CLI budget, deadline and outage", async () => {
  for (const limit of ["cli-budget", "pass-deadline", "outage"]) {
    const clock = fakeClock();
    const held = controlledRpc();
    let settleCli!: (result: BbCliResult) => void;
    const cliCalls: string[] = [];
    const client = createTrackerStatusClient({
      ...clock, plugins: () => held.plugins,
      cli: { run: (args) => {
        assert.equal(held.active() + 1 <= 4, true);
        cliCalls.push(args[2]!);
        return new Promise((resolve) => { settleCli = resolve; });
      } },
      limits: {
        cliMaxPerWindow: limit === "cli-budget" ? 1 : 4,
        passDeadlineMs: 20,
        failureLimit: 2,
      },
    });
    const pass = client.lookupMany(keys(1, 4), "shadow");
    held.calls[0]!.reject(unknownMethod);
    held.calls[1]!.reject(unknownMethod);
    await setImmediate();
    assert.deepEqual(cliCalls, ["P1-1"]);
    if (limit === "outage") {
      held.calls[2]!.reject(unavailable);
      held.calls[3]!.reject(unavailable);
    } else {
      if (limit === "pass-deadline") clock.advance(20);
      held.calls[2]!.resolve(done);
      held.calls[3]!.resolve(done);
    }
    await setImmediate();
    settleCli(cliResult(done));
    assert.deepEqual((await pass).get("P1-2"), deferred(limit));
    assert.deepEqual(cliCalls, ["P1-1"]);
  }

  const client = createTrackerStatusClient({
    plugins: () => rpc(() => { throw unknownMethod; }),
    cli: { run: async () => cliResult(done) },
    limits: { passMaxKeys: 1 },
  });
  const mixed = await client.lookupMany(["PLUG-1", "PLUG-2"], "shadow");
  assert.equal(mixed.get("PLUG-1")?.kind, "found");
  assert.deepEqual(mixed.get("PLUG-2"), deferred("pass-keys"));
});

test("EXT-TASKS-RPC (R5) stable order at frozen time, separate sources and eviction", async () => {
  const clock = fakeClock();
  let calls: string[] = [];
  const plugins = rpc((key) => { calls.push(key); return done; });
  const client = createTrackerStatusClient({ ...clock, plugins: () => plugins, cli: null });
  const all = keys(101, 100).reverse();
  const first = await client.lookupMany(all, "shadow");
  assert.deepEqual(calls, keys(101, 64));
  assert.deepEqual(first.get("P1-200"), deferred("pass-keys"));
  calls = [];
  await client.lookupMany(all, "shadow");
  assert.deepEqual(calls, [...keys(165, 36), ...keys(101, 28)]);
  calls = [];
  await client.lookupMany(all, "shadow");
  assert.deepEqual(calls, [...keys(129, 36), ...keys(165, 28)]);

  const bounded = createTrackerStatusClient({
    ...clock, plugins: () => plugins, cli: null,
    limits: { attemptMemoryMax: 3, passMaxKeys: 2 },
  });
  const nine = keys(1, 9);
  for (let cycle = 0; cycle < 2; cycle++) {
    const tried = new Set<string>();
    for (let i = 0; i < 5; i++) {
      calls = [];
      await bounded.lookupMany(nine, "shadow");
      assert.equal(calls.length, 2);
      for (const key of calls) tried.add(key);
      calls = [];
      await bounded.lookupMany(keys(101, 5), "watchdog");
      if (cycle === 0 && i < 2) assert.deepEqual(calls, keys(101 + i * 2, 2));
    }
    assert.deepEqual([...tried].sort(), nine);
  }
});

test("EXT-TASKS-RPC (R5) CLI budget deferral preserves attempt order and unknown_method counts once", async () => {
  const clock = fakeClock();
  let plugin: Plugins | null = null;
  let triggered = false;
  const calls: string[] = [];
  const client = createTrackerStatusClient({
    ...clock, plugins: () => plugin,
    cli: { run: async (args) => { calls.push(args[2]!); return cliResult(done); } },
    limits: { cliMaxPerWindow: 1, passMaxKeys: 1 },
  });
  await client.lookupMany(["PLUG-1"], "shadow");
  plugin = rpc(() => { triggered = true; throw unknownMethod; });
  const first = await client.lookupMany(["PLUG-2", "PLUG-3"], "shadow");
  assert.equal(triggered, true);
  assert.deepEqual(first.get("PLUG-2"), deferred("cli-budget"));
  assert.deepEqual(first.get("PLUG-3"), deferred("pass-keys"));
  await client.lookupMany(["PLUG-2", "PLUG-3"], "shadow");
  clock.advance(60_000);
  await client.lookupMany(["PLUG-1", "PLUG-2", "PLUG-3"], "shadow");
  assert.deepEqual(calls, ["PLUG-1", "PLUG-3"]);
  clock.advance(60_000);
  await client.lookupMany(["PLUG-1", "PLUG-2", "PLUG-3"], "shadow");
  assert.deepEqual(calls, ["PLUG-1", "PLUG-3", "PLUG-1"]);
  clock.advance(60_000);
  await client.lookupMany(["PLUG-1", "PLUG-2", "PLUG-3"], "shadow");
  assert.deepEqual(calls, ["PLUG-1", "PLUG-3", "PLUG-1", "PLUG-2"]);
});

test("EXT-TASKS-RPC (R6) CLI compatibility, format priority and failure classification", async () => {
  let rpcCalls = 0;
  const noMethod = rpc(() => { rpcCalls++; throw unknownMethod; });
  const structuredMissing = { ok: false, error: { code: "task_not_found" } };
  const expectedFound = { kind: "found", status: "done" };
  const expectedMissing = { kind: "missing" };
  const cases = [
    [cliResult(done), expectedFound], [cliResult({ status: "done" }), expectedFound],
    [cliResult({ ...missing, status: "done" }), expectedMissing],
    [cliResult({ task: {}, status: "done" }), rpcError("invalid-response")],
    [cliResult({ status: "" }), rpcError("invalid-response")],
    [cliResult(structuredMissing), rpcError("invalid-response")],
    [cliResult(structuredMissing, 1), expectedMissing],
    [cliResult(done, 1), rpcError("cli")],
    [{ ...cliResult(done), stdout: "broken" }, rpcError("invalid-response")],
    [{ ...cliResult(done, 1), stdout: "broken" }, rpcError("cli")],
    [cliResult(structuredMissing, 1, true), rpcError("timeout")],
    [cliResult(done, 0, true), rpcError("timeout")],
    [null, rpcError("cli")],
  ] as const;
  for (const plugins of [null, noMethod]) {
    let calls = 0;
    let answer: BbCliResult | null = null;
    const client = createTrackerStatusClient({
      plugins: () => plugins,
      cli: { run: async (args, opts) => {
        calls++;
        assert.deepEqual(args, ["tasks", "show", "PLUG-7", "--json"]);
        assert.deepEqual(opts, { timeoutMs: 10_000 });
        if (!answer) throw new Error("spawn failed");
        return answer;
      } },
      limits: { cliMaxPerWindow: 20, failureLimit: 20 },
    });
    for (const [result, expected] of cases) {
      answer = result;
      assert.deepEqual((await client.lookupMany([" plug-007 "], "shadow")).get(" plug-007 "), expected);
    }
    assert.equal(calls, cases.length);
  }
  assert.equal(rpcCalls, 1, "unknown_method permanently enables CLI");
  const noCli = createTrackerStatusClient({ plugins: () => null, cli: null });
  assert.deepEqual((await noCli.lookupMany(["PLUG-7"], "single")).get("PLUG-7"), rpcError("cli-unavailable"));
});

test("EXT-TASKS-RPC (R6) shared rolling CLI window and one live process", async () => {
  const clock = fakeClock();
  let count = 0;
  let active = 0;
  const client = createTrackerStatusClient({
    ...clock, plugins: () => ({}),
    cli: { run: async () => {
      assert.equal(++active, 1);
      count++;
      await setImmediate();
      active--;
      return cliResult(done);
    } },
  });
  const first = client.lookupMany(keys(101, 10), "shadow");
  const second = client.lookupMany(keys(201, 10), "watchdog");
  const outcomes = await first;
  for (const [index, key] of keys(101, 10).entries()) {
    if (index < 4) assert.equal(outcomes.get(key)?.kind, "found");
    else assert.deepEqual(outcomes.get(key), deferred("cli-budget"));
  }
  assert.ok([...(await second).values()].every((outcome) => outcome.kind === "deferred" && outcome.reason === "cli-budget"));
  assert.equal(count, 4);
  clock.advance(59_999);
  await client.lookupMany(keys(301, 10), "shadow");
  assert.equal(count, 4);
  clock.advance(1);
  await client.lookupMany(keys(301, 10), "shadow");
  assert.equal(count, 8);
});

test("EXT-TASKS-RPC (R9) production code never opens Tasks SQLite", () => {
  const root = new URL("../", import.meta.url);
  const files = [
    "server.ts",
    ...readdirSync(new URL("src/", root), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts")).map((name) => "src/" + name),
  ];
  for (const file of files) {
    const code = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(code, /node:sqlite|DatabaseSync|BB_TASKS_DB_PATH|resolveTasksDbPath|readLocalTrackerTaskStatus|task_key_aliases|plugins\/tasks\/data\.db/, file);
    if (/["']tasks["']/.test(code)) assert.doesNotMatch(code, /["']data\.db["']/, file);
    for (const line of code.split("\n").filter((line) => line.includes("better-sqlite3"))) {
      if (file === "src/store.ts") assert.match(line, /^import type .*from "better-sqlite3";$/);
      else {
        assert.equal(file, "src/release-checks.ts");
        assert.match(line, /^\s*\/.*better-sqlite3.*\/i;$/);
      }
    }
  }
});

test("EXT-TASKS-RPC (R5) a waiting CLI continuation keeps its original RPC attempt order", async () => {
  const clock = fakeClock();
  const held = controlledRpc();
  const cliCalls: string[] = [];
  let release!: () => void;
  let plugins: Plugins | null = null;
  const client = createTrackerStatusClient({
    ...clock,
    plugins: () => plugins,
    cli: { run: async (args) => {
      cliCalls.push(args[2]!);
      if (cliCalls.length === 1) await new Promise<void>((resolve) => { release = resolve; });
      return cliResult(done);
    } },
    limits: { passMaxKeys: 2 },
  });
  const blocker = client.lookupMany(["PLUG-99"], "watchdog");
  plugins = held.plugins;
  const first = client.lookupMany(["PLUG-1", "PLUG-2"], "shadow");
  held.calls[0]!.reject(unknownMethod);
  held.calls[1]!.resolve(done);
  await setImmediate();
  assert.deepEqual(cliCalls, ["PLUG-99"]);
  release();
  await first;
  await blocker;
  assert.deepEqual(cliCalls, ["PLUG-99", "PLUG-1"]);
  await client.lookupMany(["PLUG-1", "PLUG-2", "PLUG-3"], "shadow");
  assert.deepEqual(cliCalls, ["PLUG-99", "PLUG-1", "PLUG-3", "PLUG-1"]);
});

test("EXT-TASKS-RPC (R3/R4) throwing deps.plugins or callRpc getter resolves once, updates outage and does not retry", async () => {
  const clock = fakeClock();
  const failCli = { run: async () => assert.fail("no CLI on SDK getter error") };
  for (const mode of ["plugins-getter", "callRpc-getter"] as const) {
    let broken = true;
    const rpcCalls: string[] = [];
    const working = rpc((key) => { rpcCalls.push(key); return done; });
    const throwingCallRpc: Plugins = {
      get callRpc(): Plugins["callRpc"] {
        throw new Error("callRpc getter boom");
      },
    };
    const client = createTrackerStatusClient({
      ...clock,
      plugins: () => {
        if (!broken) return working;
        if (mode === "plugins-getter") throw new Error("sdk getter boom");
        return throwingCallRpc;
      },
      cli: failCli,
      limits: { failureLimit: 3, outageCooldownMs: 60_000 },
    });

    const first = await client.lookupMany(["PLUG-1"], "shadow");
    assert.deepEqual(first.get("PLUG-1"), rpcError("rpc"));
    broken = false;
    const recovered = await client.lookupMany(["PLUG-2"], "shadow");
    assert.deepEqual(recovered.get("PLUG-2"), { kind: "found", status: "done" });
    assert.deepEqual(rpcCalls, ["PLUG-2"]);

    // failureLimit=3: 2 failures + 1 found resets counter; 3 consecutive failures open outage.
    broken = true;
    assert.deepEqual((await client.lookupMany(["PLUG-3", "PLUG-4"], "shadow")).get("PLUG-4"), rpcError("rpc"));
    broken = false;
    assert.deepEqual((await client.lookupMany(["PLUG-5"], "shadow")).get("PLUG-5"), { kind: "found", status: "done" });
    broken = true;
    const burst = await client.lookupMany(["PLUG-6", "PLUG-7", "PLUG-8", "PLUG-9"], "shadow");
    assert.deepEqual(burst.get("PLUG-6"), rpcError("rpc"));
    assert.deepEqual(burst.get("PLUG-7"), rpcError("rpc"));
    assert.deepEqual(burst.get("PLUG-8"), rpcError("rpc"));
    assert.deepEqual(burst.get("PLUG-9"), deferred("outage"));
    assert.deepEqual((await client.lookupMany(["PLUG-10"], "watchdog")).get("PLUG-10"), deferred("outage"));
    clock.advance(60_000);
    broken = false;
    assert.deepEqual((await client.lookupMany(["PLUG-11"], "watchdog")).get("PLUG-11"), { kind: "found", status: "done" });
  }
});

test("EXT-TASKS-RPC (R4) concurrency=1 losing SDK in-flight avoids busy-slot polling, hangs and unhandledRejection", async () => {
  for (const mode of ["plugins-getter", "callRpc-getter"] as const) {
    for (const firstOutcome of ["found", "error"] as const) {
      const clock = fakeClock();
      const held = controlledRpc();
      let sdkReads = 0;
      let loseSdk = false;
      const client = createTrackerStatusClient({
        ...clock,
        plugins: () => {
          sdkReads++;
          if (!loseSdk) return held.plugins;
          if (mode === "plugins-getter") throw new Error("sdk lost");
          return {
            get callRpc(): Plugins["callRpc"] {
              throw new Error("callRpc lost");
            },
          };
        },
        cli: { run: async () => assert.fail("no CLI on SDK loss") },
        limits: { requestConcurrency: 1, passDeadlineMs: 20_000, failureLimit: 3 },
      });

      const pass = client.lookupMany(["PLUG-1", "PLUG-2", "PLUG-3"], "shadow");
      assert.equal(held.calls.length, 1);
      assert.equal(held.calls[0]?.key, "PLUG-1");
      assert.equal(sdkReads, 1);

      loseSdk = true;
      if (firstOutcome === "found") held.calls[0]!.resolve(done);
      else held.calls[0]!.reject(unavailable);

      const outcomes = await pass;
      await setImmediate();
      assert.equal(outcomes.get("PLUG-1")?.kind, firstOutcome);
      assert.deepEqual(outcomes.get("PLUG-2"), rpcError("rpc"));
      assert.deepEqual(outcomes.get("PLUG-3"), rpcError("rpc"));

      loseSdk = false;
      if (firstOutcome === "error") {
        // 1 RPC error + 2 SDK getter errors reached failureLimit=3 -> outage opens.
        assert.deepEqual((await client.lookupMany(["PLUG-4"], "watchdog")).get("PLUG-4"), deferred("outage"));
        clock.advance(60_000);
      }
      const nextKey = firstOutcome === "error" ? "PLUG-5" : "PLUG-4";
      const next = client.lookupMany([nextKey], "watchdog");
      assert.equal(held.calls.length, 2);
      assert.equal(held.calls[1]?.key, nextKey);
      held.calls[1]!.resolve(done);
      assert.equal((await next).get(nextKey)?.kind, "found");
    }
  }
});

test("EXT-TASKS-RPC (R4) overlapping deadline timers skip busy-slot SDK checks and catch timer-driven SDK throws", async () => {
  // 1. Busy single slot: pass A deadline fires while pass B waits; SDK is not polled while slot is held.
  const clock1 = fakeClock();
  const held = controlledRpc();
  let sdkReads = 0;
  const client1 = createTrackerStatusClient({
    ...clock1,
    plugins: () => { sdkReads++; return held.plugins; },
    cli: { run: async () => assert.fail("no CLI") },
    limits: { requestConcurrency: 1, passDeadlineMs: 20, rpcTimeoutMs: 100 },
  });
  const passA = client1.lookupMany(["PLUG-1", "PLUG-2"], "shadow");
  clock1.advance(5);
  const passB = client1.lookupMany(["PLUG-3"], "watchdog");
  assert.equal(sdkReads, 1);
  clock1.advance(15);
  assert.equal(sdkReads, 1);
  held.calls[0]!.resolve(done);
  const resA = await passA;
  assert.deepEqual(resA.get("PLUG-1"), { kind: "found", status: "done" });
  assert.deepEqual(resA.get("PLUG-2"), deferred("pass-deadline"));
  assert.equal(held.calls[1]?.key, "PLUG-3");
  held.calls[1]!.resolve(done);
  assert.equal((await passB).get("PLUG-3")?.kind, "found");

  // 2. Timer-triggered pump when slot is free for RPC (CLI active, concurrency=4) and SDK getter starts throwing.
  const clock2 = fakeClock();
  let settleCli!: (result: BbCliResult) => void;
  let pluginState: "missing" | "throw" = "missing";
  const client2 = createTrackerStatusClient({
    ...clock2,
    plugins: () => {
      if (pluginState === "throw") throw new Error("timer sdk boom");
      return {};
    },
    cli: { run: () => new Promise((resolve) => { settleCli = resolve; }) },
    limits: { requestConcurrency: 4, passDeadlineMs: 20 },
  });
  const cliPass = client2.lookupMany(["PLUG-10"], "shadow");
  clock2.advance(5);
  const waitingPass = client2.lookupMany(["PLUG-11"], "watchdog");
  pluginState = "throw";
  clock2.advance(15);
  assert.deepEqual((await waitingPass).get("PLUG-11"), rpcError("rpc"));
  settleCli(cliResult(done));
  assert.equal((await cliPass).get("PLUG-10")?.kind, "found");
});

test("EXT-TASKS-RPC (R4) throwing timeoutSignal releases slot, counts failures and triggers outage", async () => {
  let throwSignal = true;
  let rpcCalls = 0;
  const clock = fakeClock();
  const client = createTrackerStatusClient({
    ...clock,
    plugins: () => rpc(() => { rpcCalls++; return done; }),
    cli: { run: async () => assert.fail("no CLI") },
    timeoutSignal: (ms) => {
      if (throwSignal) throw new Error("timeoutSignal boom");
      return AbortSignal.timeout(ms);
    },
    limits: { requestConcurrency: 1, failureLimit: 2, outageCooldownMs: 60_000 },
  });

  const first = await client.lookupMany(["PLUG-1", "PLUG-2", "PLUG-3"], "shadow");
  assert.deepEqual(first.get("PLUG-1"), rpcError("rpc"));
  assert.deepEqual(first.get("PLUG-2"), rpcError("rpc"));
  assert.deepEqual(first.get("PLUG-3"), deferred("outage"));
  assert.equal(rpcCalls, 0);

  throwSignal = false;
  clock.advance(60_000);
  const after = await client.lookupMany(["PLUG-4"], "watchdog");
  assert.deepEqual(after.get("PLUG-4"), { kind: "found", status: "done" });
  assert.equal(rpcCalls, 1);
});

test("EXT-TASKS-RPC (R4) busy slots prevent SDK/CLI calls while enforcing outage deferral", async () => {
  const clock = fakeClock();
  const held = controlledRpc();
  let sdkReads = 0;
  const client = createTrackerStatusClient({
    ...clock,
    plugins: () => { sdkReads++; return held.plugins; },
    cli: { run: async () => assert.fail("no CLI while busy or on RPC error") },
    limits: { requestConcurrency: 2, failureLimit: 2, passDeadlineMs: 1_000, outageCooldownMs: 60_000 },
  });

  const first = client.lookupMany(["PLUG-1", "PLUG-2", "PLUG-3"], "shadow");
  const waiting = client.lookupMany(["PLUG-4"], "watchdog");
  assert.equal(held.calls.length, 2);
  assert.equal(sdkReads, 2);

  held.calls[0]!.reject(unavailable);
  await setImmediate();
  // One slot freed -> PLUG-3 enters (sdkReads=3), slots busy again -> PLUG-4 does not poll SDK.
  assert.equal(held.calls.length, 3);
  assert.equal(sdkReads, 3);

  held.calls[1]!.reject(unavailable);
  await setImmediate();
  // failureLimit=2 reached -> outage opens, PLUG-4 immediately deferred without polling SDK or CLI.
  assert.deepEqual((await waiting).get("PLUG-4"), deferred("outage"));
  assert.equal(sdkReads, 3);

  held.calls[2]!.resolve(done);
  const res = await first;
  assert.deepEqual(res.get("PLUG-1"), rpcError("rpc"));
  assert.deepEqual(res.get("PLUG-2"), rpcError("rpc"));
  assert.deepEqual(res.get("PLUG-3"), { kind: "found", status: "done" });
});
