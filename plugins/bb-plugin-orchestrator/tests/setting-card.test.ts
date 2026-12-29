/**
 * orchestrator §51.9 (PLUG-581): decision on the setting alert card. Fake SDK
 * only; `test` names carry the number of the spec item they cover.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCliResult } from "../src/bb-cli.js";
import { createCmd } from "../src/cmd.js";
import { createT, T_RU } from "../src/i18n/index.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { mountSlot } from "./helpers/app-slots.js";
import {
  assertCardClosed, decideSettingChange, listSettingChanges, settingChange,
  type ListedSettingChange,
} from "./helpers/setting-confirmations.js";
import { makeTempDir } from "./helpers/temp.js";

const MIN = 60_000;
const KA_OFF = JSON.stringify({ enabled: false });
const KA_ON = JSON.stringify({ enabled: true });
const KA_ON_85 = JSON.stringify({ enabled: true, limitCompactPercent: 85 });
const release = (...checks: string[]) => JSON.stringify({ defaults: { checks } });
/** `projectConfigs` layers count only on top of a valid policy. */
const POLICY = JSON.stringify({
  version: 1,
  limits: { maxActive: 4 },
  levels: { simple: { chain: ["simple"], autoFallback: true } },
  routes: { simple: { preset: "simple", provider: "acp-opencode" } },
});
const checksConfig = (command: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ proj_alpha: { policy: { checks: { commands: [command] } }, ...extra } });

/** Real I/O turns, independent of mocked timers. */
const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
};

async function setup(opts: {
  settings?: Record<string, string | boolean>;
  preSeed?: (store: DelegationStore) => void;
} = {}) {
  const clock = { now: 1_800_000_000_000 };
  const pushes: string[][] = [];
  const push = { fails: false };
  const sends: unknown[] = [];
  const signals = new Map<number, AbortSignal>();
  /** Holds a revert after the settings callback ran and before the RPC goes on. */
  const hooks: { afterSettingsWrite?: () => Promise<void> } = {};
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-card-"),
    settings: { language: "ru", keepAlive: KA_OFF, ...opts.settings },
    agentSkillIds: [
      "orchestrator-setup", "orchestrator-coordinator",
      "orchestrator-setup-ru", "orchestrator-coordinator-ru",
    ],
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId, projectId: "proj_alpha", status: "idle", parentThreadId: null,
          originPluginId: null, archivedAt: null, deletedAt: null,
        }),
        send: async (args: unknown) => { sends.push(args); return { ok: true }; },
        list: async () => [],
        updatePluginMetadata: async () => ({}),
        getPluginMetadata: async () => ({}),
      },
    } as never,
  });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [...MIGRATIONS]);
  const store = new DelegationStore(db);
  store.setThreadRole("thr_example1", "orchestrator", "owner");
  opts.preSeed?.(store);
  const requestInput = host.bb.ui.requestInput.bind(host.bb.ui);
  host.bb.ui.requestInput = ((req, options) => {
    signals.set((req.payload as { recordId: number }).recordId, options!.signal!);
    return requestInput(req, options);
  }) as typeof host.bb.ui.requestInput;
  const define = host.bb.settings.define.bind(host.bb.settings);
  host.bb.settings.define = ((schema: never) => {
    const handle = define(schema) as { experimental_set(patch: never): Promise<unknown> };
    const write = handle.experimental_set.bind(handle);
    handle.experimental_set = async (patch: never) => {
      const written = await write(patch);
      await hooks.afterSettingsWrite?.();
      return written;
    };
    return handle;
  }) as unknown as typeof host.bb.settings.define;
  await createPlugin(host.bb, {
    cmd: createCmd(),
    now: () => clock.now,
    bbCli: {
      run: async (args): Promise<BbCliResult> => {
        if (args[0] === "push-notifications") {
          pushes.push([...args]);
          return { exitCode: push.fails ? 1 : 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: args[0] === "project" ? "[]" : "", stderr: "" };
      },
    },
  });
  await settle();
  const harness = host.harness;
  const cards = () => harness.pendingInteractions.filter((c) => c.rendererId === "orchestrator-settings-alert");
  return {
    host, harness, store, clock, pushes, push, sends, signals, hooks, cards,
    aborted: (id: number) => signals.get(id)!.aborted,
    onlyCard: () => {
      assert.equal(cards().length, 1);
      const card = cards()[0]!;
      return { ...card, payload: card.payload as Record<string, unknown>, recordId: (card.payload as { recordId: number }).recordId };
    },
    change: async (values: Record<string, string>) => { await harness.setSettings(values); await settle(); },
    list: (input: Record<string, unknown>) =>
      harness.callRpc("listSettingConfirmations", input) as Promise<{
        items: ListedSettingChange[]; record?: { state: string } | null;
      }>,
    refusals: () => store.listEvents("setting.confirm_refused").map((e) => JSON.parse(e.payload)),
  };
}
type Env = Awaited<ReturnType<typeof setup>>;

const mockTimers = (ctx: TestContext) => ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

async function withService(env: Env, run: () => Promise<void>) {
  const { controller, done } = env.harness.runService("orchestrator-watchdog");
  try {
    await settle();
    await run();
  } finally {
    controller.abort();
    await done;
  }
}

const pushArg = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("§51.9 п.1: a decision made on the card resolves the record, closes the card and sends one push, no thread message", async (ctx) => {
  for (const [action, kind, state, outcome] of [
    ["keep", "critical", "kept", "kept"],
    ["revert", "critical", "reverted", "reverted"],
    ["accept", "exec", "kept", "accepted"],
  ] as const) {
    await ctx.test(action, async (sub) => {
      mockTimers(sub);
      const env = await setup({ settings: { release: release("echo one") } });
      await env.change(kind === "exec" ? { release: release("echo two") } : { keepAlive: KA_ON });
      const card = env.onlyCard();
      const row = env.store.getSettingConfirmation(card.recordId)!;
      assert.equal(card.timeoutMs, 600_000);
      assert.equal(card.payload.cardVersion, 2);
      assert.equal(card.payload.kind, kind);
      assert.equal(card.payload.revision, row.revision);
      assert.equal(card.payload.newValueHash, row.new_hash);
      if (kind === "exec") assert.doesNotMatch(JSON.stringify(card.payload), /echo/);

      const { items } = await env.list({ recordId: card.recordId });
      assert.equal(items.length, 1);
      assert.equal(items[0]!.revision, row.revision);
      assert.equal(items[0]!.newHash, row.new_hash);
      assert.deepEqual(await decideSettingChange(env.harness, items[0]!, action), { ok: true });
      assert.equal(env.store.getSettingConfirmation(card.recordId)!.state, state);

      const title = (await card.describeSubmission!({ action: "closed" })).title;
      assert.equal(title, T_RU(`keepalive.settingCard.outcome.${outcome}`, { setting: row.setting }));
      env.harness.submitInteraction(card.id, { action: "closed" });
      await settle();
      sub.mock.timers.tick(5_000);
      await settle();
      assert.equal(env.aborted(card.recordId), false);
      assert.equal(env.cards().length, 0, "no repeated card");
      assert.equal(env.sends.length, 0);
      assert.equal(env.pushes.length, 1);
      assert.equal(pushArg(env.pushes[0]!, "--title"), "Настройка оркестратора подтверждена");
      assert.equal(pushArg(env.pushes[0]!, "--body"), T_RU("keepalive.settingCard.confirmedLine", {
        setting: row.setting, action: T_RU(`keepalive.settingCard.${action}`),
      }));
      assert.equal(pushArg(env.pushes[0]!, "--thread"), "thr_example1");
      assert.ok(env.store.getSettingConfirmation(card.recordId)!.confirmed_line_at);
      if (action === "revert") {
        const last = JSON.parse(env.store.listEvents("setting.changed").at(-1)!.payload);
        assert.equal(last.newValue, KA_OFF);
      }
      await env.harness.dispose();
    });
  }
});

test("§51.9 п.2: a form answer from the command line decides nothing", async () => {
  for (const action of ["keep", "revert", "accepted", "reverted", "closed", "later", "dismiss"]) {
    const env = await setup();
    await env.change({ keepAlive: KA_ON });
    const card = env.onlyCard();
    assert.equal((await card.describeSubmission!({ action })).title,
      T_RU("keepalive.settingCard.outcome.pending", { setting: "keepAlive" }));
    env.harness.submitInteraction(card.id, { action });
    await settle();
    assert.equal(env.store.getSettingConfirmation(card.recordId)!.state, "pending", action);
    assert.equal(env.store.listEvents("setting.changed").length, 1, "the setting was not touched");
    const refused = ["closed", "later", "dismiss"].includes(action) ? [] : [{ via: "thread-card", action }];
    assert.deepEqual(env.refusals().map(({ via, action: a }) => ({ via, action: a })), refused);
    const legacy = env.store.listEvents("setting.card_legacy_renderer").map((e) => JSON.parse(e.payload));
    assert.deepEqual(legacy.map(({ setting, kind }) => ({ setting, kind })),
      action === "dismiss" ? [{ setting: "keepAlive", kind: "critical" }] : []);
    assert.equal(env.pushes.length, 0);
    await env.harness.dispose();
  }
});

test("§51.9 п.3: a decision from the settings window closes the open card after the grace period", async (ctx) => {
  mockTimers(ctx);
  const env = await setup();
  await env.change({ keepAlive: KA_ON });
  const { recordId } = env.onlyCard();
  const item = await settingChange(env.harness, "keepAlive");
  assert.deepEqual(await decideSettingChange(env.harness, item, "keep"), { ok: true });
  await settle();
  ctx.mock.timers.tick(4_999);
  await settle();
  assert.equal(env.cards().length, 1);
  ctx.mock.timers.tick(1);
  await settle();
  assert.equal(env.aborted(recordId), true);
  assert.equal(env.cards().length, 0);
  const row = env.store.getSettingConfirmation(recordId)!;
  assert.equal(row.state, "kept");
  assert.equal(row.card_expired_at, null);
  assert.equal(env.pushes.length, 1);
  assert.equal(env.sends.length, 0);
  await env.harness.dispose();
});

test("§51.9 п.4: a newer change of the same setting replaces the card (critical and exec)", async (ctx) => {
  for (const [setting, first, second] of [
    ["keepAlive", { keepAlive: KA_ON }, { keepAlive: KA_ON_85 }],
    ["defaults:checks[0]", { release: release("echo two") }, { release: release("echo three") }],
  ] as const) {
    await ctx.test(setting, async () => {
      const env = await setup({ settings: { release: release("echo one") } });
      await env.change(first);
      const old = env.onlyCard();
      const oldItem = await settingChange(env.harness, setting);
      let openAtShow = -1;
      const show = env.host.bb.ui.requestInput;
      env.host.bb.ui.requestInput = ((req, options) => {
        openAtShow = env.cards().length;
        return show(req, options);
      }) as typeof show;
      await env.change(second);
      assert.equal(env.store.getSettingConfirmation(old.recordId)!.state, "superseded");
      assert.equal(env.aborted(old.recordId), true);
      assertCardClosed(env.harness, old as never);
      assert.equal(openAtShow, 0, "the old card closes before the new one opens");
      const next = env.onlyCard();
      assert.notEqual(next.recordId, old.recordId);
      await assert.rejects(
        () => decideSettingChange(env.harness, oldItem, setting === "keepAlive" ? "keep" : "accept"),
        { code: "forbidden" },
      );
      assert.equal(env.pushes.length, 0);
      await env.harness.dispose();
    });
  }
});

test("§51.9 п.4: a stale decision leaves the card its grace period", async (ctx) => {
  for (const closesItself of [true, false]) {
    await ctx.test(closesItself ? "form closes itself" : "plugin closes the form", async (sub) => {
      mockTimers(sub);
      const env = await setup({ settings: { approvalMode: "manual" } });
      await env.change({ approvalMode: "auto" });
      const card = env.onlyCard();
      const item = await settingChange(env.harness, "approvalMode");
      // A later change from the menu creates no record but makes this one stale.
      await env.harness.callRpc("setProjectApprovalMode", { mode: "manual" });
      assert.deepEqual(await decideSettingChange(env.harness, item, "keep"), { ok: false, reason: "stale" });
      await settle();
      assert.equal(env.cards().length, 1);
      if (closesItself) {
        assert.equal((await card.describeSubmission!({ action: "closed" })).title,
          T_RU("keepalive.settingCard.outcome.stale", { setting: "approvalMode" }));
        env.harness.submitInteraction(card.id, { action: "closed" });
        await settle();
      }
      sub.mock.timers.tick(5_000);
      await settle();
      assert.equal(env.aborted(card.recordId), !closesItself);
      assert.equal(env.cards().length, 0);
      assert.equal(env.pushes.length, 0);
      await env.harness.dispose();
    });
  }
});

test("§51.9 п.4: a projectConfigs revert that creates a follow-up record keeps its own card until the decision is done", async (ctx) => {
  for (const closesItself of [true, false]) {
    await ctx.test(closesItself ? "form closes itself" : "plugin closes the form", async (sub) => {
      mockTimers(sub);
      const env = await setup({ settings: { policy: POLICY, projectConfigs: checksConfig("npm test") } });
      const critical = () => env.cards().filter((c) => (c.payload as { kind: string }).kind === "critical");
      await env.change({ projectConfigs: checksConfig("npm run other") });
      await env.change({ projectConfigs: checksConfig("npm run other", { maxActiveTasks: 2 }) });
      assert.equal(critical().length, 1);
      const card = critical()[0]!;
      const { recordId } = card.payload as { recordId: number };
      const item = (await env.list({ recordId })).items[0]!;

      let resume!: () => void;
      const held = new Promise<void>((resolve) => { resume = resolve; });
      env.hooks.afterSettingsWrite = () => held;
      const decision = decideSettingChange(env.harness, item, "revert");
      await settle();
      assert.equal(env.store.getSettingConfirmation(recordId)!.state, "superseded");
      // The follow-up's one-second wait runs out while the RPC is still busy.
      sub.mock.timers.tick(1_000);
      await settle();
      assert.equal(env.aborted(recordId), false, "protected while the RPC runs");
      resume();
      assert.deepEqual(await decision, { ok: true });
      await settle();
      assert.equal(env.store.getSettingConfirmation(recordId)!.state, "reverted");
      assert.deepEqual(critical().map((c) => c.id), [card.id], "the follow-up waits");
      if (closesItself) env.harness.submitInteraction(card.id, { action: "closed" });
      else sub.mock.timers.tick(5_000);
      await settle();
      assert.equal(critical().length, 1);
      assert.notEqual(critical()[0]!.id, card.id);
      assert.equal(env.aborted(recordId), !closesItself);
      assert.equal(env.store.getSettingConfirmation((critical()[0]!.payload as { recordId: number }).recordId)!.state, "pending");
      await env.harness.dispose();
    });
  }
});

test("§51.9 п.5: an expired card leaves the record in the settings window and sends one push", async (ctx) => {
  mockTimers(ctx);
  const env = await setup();
  await env.change({ keepAlive: KA_ON });
  const { recordId } = env.onlyCard();
  await withService(env, async () => {
    env.push.fails = true;
    ctx.mock.timers.tick(10 * MIN);
    env.clock.now += 10 * MIN;
    await settle();
    assert.equal(env.cards().length, 0);
    let row = env.store.getSettingConfirmation(recordId)!;
    assert.equal(row.state, "pending");
    assert.ok(row.card_expired_at);
    assert.equal(row.expired_push_at, null);
    assert.deepEqual((await listSettingChanges(env.harness)).map((item) => item.id), [recordId]);
    const attempts = env.pushes.length;
    assert.equal(attempts, 1, "failed attempt");

    // The next passes stay within ten minutes of the failure.
    env.push.fails = false;
    env.clock.now += 9 * MIN;
    ctx.mock.timers.tick(MIN);
    await settle();
    assert.equal(env.pushes.length, attempts);
    env.clock.now += MIN;
    ctx.mock.timers.tick(MIN);
    await settle();
    assert.equal(env.pushes.length, attempts + 1);
    assert.equal(pushArg(env.pushes.at(-1)!, "--title"), T_RU("keepalive.settingCard.pendingPushTitle"));
    assert.equal(pushArg(env.pushes.at(-1)!, "--body"), T_RU("keepalive.settingCard.pendingPush", { setting: "keepAlive" }));
    assert.equal(pushArg(env.pushes.at(-1)!, "--thread"), "thr_example1");
    row = env.store.getSettingConfirmation(recordId)!;
    assert.ok(row.expired_push_at);

    env.clock.now += 30 * MIN;
    ctx.mock.timers.tick(MIN);
    await settle();
    assert.equal(env.pushes.length, attempts + 1, "one push per record");
    assert.equal(env.cards().length, 0, "the card is not shown again");
    assert.equal(env.sends.length, 0);
  });
  await env.harness.dispose();
});

test("§51.9 п.5: no reminder push for a record decided before the retry", async (ctx) => {
  mockTimers(ctx);
  const env = await setup();
  await env.change({ keepAlive: KA_ON });
  const { recordId } = env.onlyCard();
  await withService(env, async () => {
    env.push.fails = true;
    ctx.mock.timers.tick(10 * MIN);
    await settle();
    assert.equal(env.pushes.length, 1);
    env.push.fails = false;
    const item = await settingChange(env.harness, "keepAlive");
    assert.deepEqual(await decideSettingChange(env.harness, item, "keep"), { ok: true });
    await settle();
    env.clock.now += 20 * MIN;
    ctx.mock.timers.tick(MIN);
    await settle();
    const titles = env.pushes.slice(1).map((args) => pushArg(args, "--title"));
    assert.deepEqual(titles, [T_RU("keepalive.settingCard.confirmedPushTitle")]);
    assert.equal(env.store.getSettingConfirmation(recordId)!.expired_push_at, null);
  });
  await env.harness.dispose();
});

test("§51.6 п.3: cancelling the card with BB's own control keeps the record pending without a push", async () => {
  const env = await setup();
  await env.change({ keepAlive: KA_ON });
  const card = env.onlyCard();
  env.harness.cancelInteraction(card.id);
  await settle();
  const row = env.store.getSettingConfirmation(card.recordId)!;
  assert.equal(row.state, "pending");
  assert.equal(row.card_expired_at, null);
  assert.equal(env.pushes.length, 0);
  assert.equal(env.cards().length, 0);
  await env.harness.dispose();
});

test("§51.9 п.6: up to four keys per record live side by side", async () => {
  const env = await setup();
  await env.change({ keepAlive: KA_ON });
  const { recordId } = env.onlyCard();
  const reason = () => env.refusals().at(-1)!.reason;
  const refused = async (token: string, action: string, expected: string) => {
    await assert.rejects(() => env.harness.callRpc("confirmSettingChange", {
      id: recordId, action, confirmToken: token,
    }), { code: "forbidden" });
    assert.equal(reason(), expected);
  };
  const issue = async () => (await env.list({ recordId })).items[0]!.confirmToken;

  const first = await issue();
  const kept = [await issue(), await issue(), await issue(), await issue()];
  await refused(first, "keep", "token");
  await refused("a".repeat(43), "keep", "token");
  // A matching key passes the token check and is spent there, so an action
  // that does not fit the record proves each of the four was alive.
  await refused(kept[0]!, "accept", "action");
  await refused(kept[0]!, "keep", "token");
  await refused(kept[1]!, "accept", "action");
  assert.deepEqual(await env.harness.callRpc("confirmSettingChange", {
    id: recordId, action: "keep", confirmToken: kept[2],
  }), { ok: true });
  await refused(kept[3]!, "keep", "token");
  await env.harness.dispose();
});

test("§51.9 п.7: peek and recordId", async () => {
  const env = await setup();
  await env.change({ keepAlive: KA_ON });
  const first = env.onlyCard().recordId;
  const live = (await env.list({ recordId: first })).items[0]!.confirmToken;
  for (let i = 0; i < 5; i++) {
    const { items, record } = await env.list({ recordId: first, peek: true });
    assert.equal(items.length, 1);
    assert.equal("confirmToken" in items[0]!, false);
    assert.equal(record!.state, "pending");
  }
  assert.equal("confirmToken" in (await env.list({ peek: true })).items[0]!, false);
  // Five peeks issued no key, or the only live one would have been evicted.
  assert.deepEqual(await env.harness.callRpc("confirmSettingChange", {
    id: first, action: "keep", confirmToken: live,
  }), { ok: true });
  const stateOf = async (recordId: number) => {
    const { items, record } = await env.list({ recordId, peek: true });
    assert.deepEqual(items, []);
    return record && record.state;
  };
  assert.equal(await stateOf(first), "kept");
  await env.change({ keepAlive: KA_ON_85 });
  const second = (await settingChange(env.harness, "keepAlive")).id;
  await env.change({ keepAlive: KA_OFF });
  assert.equal(await stateOf(second), "superseded");
  const third = (await settingChange(env.harness, "keepAlive")).id;
  env.store.resolveSettingConfirmation(third, "stale", env.clock.now);
  assert.equal(await stateOf(third), "stale");
  assert.equal(await stateOf(9_999), null);
  assert.equal("record" in await env.list({}), false);
  await assert.rejects(() => env.harness.callRpc("listSettingConfirmations", { recordId: first, peek: true }, {
    experimental_caller: { kind: "plugin", pluginId: "other-plugin" },
  }), { code: "forbidden" });
  await env.harness.dispose();
});

test("§51.9 п.9: a decision recorded before the update gets one push and no thread message", async (ctx) => {
  mockTimers(ctx);
  let id = 0;
  const env = await setup({
    preSeed: (store) => {
      id = store.recordSettingConfirmation({
        kind: "critical", setting: "keepAlive", revision: 1, oldHash: "a", newHash: "b", at: 1,
      });
      store.resolveSettingConfirmation(id, "kept", 2);
    },
  });
  await withService(env, async () => {
    env.clock.now += 20 * MIN;
    ctx.mock.timers.tick(MIN);
    await settle();
    assert.equal(env.pushes.length, 1);
    assert.ok(env.store.getSettingConfirmation(id)!.confirmed_line_at);
    assert.equal(env.sends.length, 0);
  });
  await env.harness.dispose();
});

// ── §51.9 п.8: the card component ──────────────────────────────────────────

const REF = { recordId: 7, kind: "critical", setting: "keepAlive", revision: 3, newValueHash: "hash-new" };
const RECORD = { id: 7, kind: "critical", setting: "keepAlive", revision: 3, newHash: "hash-new", state: "pending" };

function mountCard(opts: {
  record?: Record<string, unknown> | null;
  payload?: Record<string, unknown>;
  confirm?: () => Promise<unknown>;
  submitFails?: () => boolean;
} = {}) {
  const state = {
    record: opts.record === undefined ? { ...RECORD } as Record<string, unknown> : opts.record,
    offline: false,
    withKey: true,
  };
  const calls: Array<[string, Record<string, unknown>]> = [];
  const submitted: unknown[] = [];
  const slot = mountSlot("orchestrator-settings-alert", {
    interaction: {
      id: "int_1", threadId: "thr_example1", title: "card title", createdAt: 0, expiresAt: null,
      payload: { cardVersion: 2, ...REF, oldValue: "was-value", newValue: "now-value", ...opts.payload },
    },
    submit: async (value: unknown) => {
      if (opts.submitFails?.()) throw new Error("submit failed");
      submitted.push(value);
    },
    cancel: async () => {},
  }, {
    rpc: async (method, input) => {
      calls.push([method, input]);
      if (state.offline) throw new Error("offline");
      if (method === "confirmSettingChange") return (opts.confirm ?? (async () => ({ ok: true })))();
      const { record } = state;
      return {
        record,
        items: record?.state === "pending"
          ? [{ ...record, ...(input.peek || !state.withKey ? {} : { confirmToken: "key" }) }]
          : [],
      };
    },
  });
  return { slot, state, calls, submitted };
}
const label = (key: string) => T_RU(`keepalive.settingCard.${key}`);
const outcomeLine = (key: string) => T_RU(`keepalive.settingCard.outcome.${key}`, { setting: "keepAlive" });
const labels = (slot: ReturnType<typeof mountSlot>) => slot.buttons().map((b) => b.text);

test("§51.9 п.8: buttons, their look and the decision path", async () => {
  for (const [kind, action, outcome] of [
    ["critical", "keep", "kept"], ["critical", "revert", "reverted"], ["exec", "accept", "accepted"],
  ] as const) {
    const { slot, calls, submitted } = mountCard({ record: { ...RECORD, kind }, payload: { kind } });
    assert.equal(slot.buttons()[0]!.disabled, true, "no decision before the first check");
    await settle();
    assert.deepEqual(labels(slot), kind === "exec"
      ? [label("accept"), label("later")]
      : [label("keep"), label("revert"), label("later")]);
    assert.deepEqual(slot.buttons().map((b) => b.className),
      ["orch-btn orch-btn--primary", ...slot.buttons().slice(1).map(() => "orch-btn")]);
    assert.match(slot.text(), /Решить можно здесь или позже/);
    assert.equal(slot.text().includes("was-value"), kind === "critical");
    slot.click(label(action));
    assert.ok(slot.buttons().every((b) => b.disabled), "inactive while the request runs");
    await settle();
    assert.deepEqual(calls, [
      ["listSettingConfirmations", { recordId: 7, peek: true }],
      ["listSettingConfirmations", { recordId: 7 }],
      ["confirmSettingChange", { id: 7, action, confirmToken: "key" }],
    ]);
    assert.deepEqual(submitted, [{ action: "closed" }]);
    assert.ok(slot.text().includes(outcomeLine(outcome)));
  }
});

test("§51.9 п.8: a finished, replaced, missing or different record shows the outcome and closes the card", async () => {
  for (const [record, payload, outcome] of [
    [{ ...RECORD, state: "kept" }, {}, "kept"],
    [{ ...RECORD, kind: "exec", state: "kept" }, { kind: "exec" }, "accepted"],
    [{ ...RECORD, state: "reverted" }, {}, "reverted"],
    [{ ...RECORD, state: "superseded" }, {}, "superseded"],
    [{ ...RECORD, state: "stale" }, {}, "stale"],
    [null, {}, "stale"],
    [RECORD, { revision: 2 }, "stale"],
    [RECORD, { newValueHash: "other" }, "stale"],
    [RECORD, { setting: "keepAlive", kind: "exec" }, "stale"],
    [RECORD, { recordId: undefined }, "stale"],
  ] as const) {
    const { slot, submitted } = mountCard({ record, payload });
    await settle();
    assert.ok(slot.text().includes(outcomeLine(outcome)), outcome);
    assert.deepEqual(labels(slot), []);
    assert.deepEqual(submitted, [{ action: "closed" }]);
  }
});

test("§51.9 п.8: the record changes while the card is open", async () => {
  // Decided elsewhere before the click: no confirmation call is made.
  const decided = mountCard();
  await settle();
  decided.state.record = { ...RECORD, state: "reverted" };
  decided.slot.click(label("keep"));
  await settle();
  assert.equal(decided.calls.some(([method]) => method === "confirmSettingChange"), false);
  assert.ok(decided.slot.text().includes(outcomeLine("reverted")));
  assert.deepEqual(decided.submitted, [{ action: "closed" }]);

  // The server answers `stale`: the card reads the record once more.
  const stale = mountCard({ confirm: async () => {
    stale.state.record = { ...RECORD, state: "superseded" };
    return { ok: false, reason: "stale" };
  } });
  await settle();
  stale.slot.click(label("keep"));
  await settle();
  assert.deepEqual(stale.calls.at(-1), ["listSettingConfirmations", { recordId: 7, peek: true }]);
  assert.ok(stale.slot.text().includes(outcomeLine("superseded")));
  assert.deepEqual(stale.submitted, [{ action: "closed" }]);
});

test("§51.9 п.8: a failed decision keeps the buttons and «Решить позже»", async () => {
  const card = mountCard({ confirm: async () => { throw new Error("forbidden"); } });
  await settle();
  const expectError = () => {
    assert.ok(card.slot.text().includes(label("cardError")));
    assert.deepEqual(card.submitted, []);
    assert.deepEqual(card.slot.buttons().map((b) => b.disabled), [false, false, false]);
  };
  card.slot.click(label("keep"));
  await settle();
  expectError();
  card.state.withKey = false;
  card.slot.click(label("keep"));
  await settle();
  expectError();
  card.state.offline = true;
  card.slot.click(label("revert"));
  await settle();
  expectError();
  card.slot.click(label("later"));
  await settle();
  assert.deepEqual(card.submitted, [{ action: "later" }]);
});

test("§51.2: the card never traps the owner when closing fails", async () => {
  let fails = true;
  const { slot, submitted } = mountCard({ record: null, submitFails: () => fails });
  await settle();
  assert.ok(slot.text().includes(outcomeLine("stale")));
  assert.deepEqual(labels(slot), [label("later")]);
  fails = false;
  slot.click(label("later"));
  await settle();
  assert.deepEqual(submitted, [{ action: "later" }]);
});

test("§51.2 п.6, §51.7 п.2, §51.11: button classes, skill rule and catalog keys", () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const css = read("app.css");
  for (const variable of ["primary", "primary-foreground", "secondary", "secondary-foreground", "border", "radius", "ring"]) {
    assert.match(css, new RegExp(`var\\(--${variable}, [^)]`), `--${variable} has a fallback`);
  }
  assert.match(read("skills/orchestrator-coordinator-ru/SKILL.md"),
    /подтверждает только владелец\*\* — кнопкой на карточке или в окне настроек плагина/);
  assert.match(read("skills/orchestrator-coordinator/SKILL.md"), /with the card's button or in the plugin's settings window/);
  for (const lang of ["ru", "en"]) {
    assert.doesNotMatch(read(`src/i18n/${lang}.ts`), /settingCard\.(confirmWhere|dismiss)"/);
  }
  assert.equal(createT("en")("keepalive.settingCard.confirmedPushTitle"), "Orchestrator setting confirmed");
});
