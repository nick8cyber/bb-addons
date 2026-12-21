import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { interaction, sdkPort } from "./src/bb-port.ts";
import { cli } from "./src/cli.ts";
import { CommentPoller } from "./src/inbound.ts";
import { Budget, LinearClient } from "./src/linear-client.ts";
import { LinearPluginPort } from "./src/linear-plugin-port.ts";
import { MIGRATIONS } from "./src/migrations.ts";
import { OrchestratorPort, runCli } from "./src/orchestrator-port.ts";
import type { Rpc } from "./src/orchestrator-port.ts";
import { Bridge } from "./src/reconcile.ts";
import type { Event } from "./src/reconcile.ts";
import { descriptors, settings } from "./src/settings.ts";
import { Store } from "./src/store.ts";

export default async function plugin(bb: BbPluginApi) {
  const values = await bb.settings.define(descriptors).get();
  const config = settings(values);
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = new Store(db, config.mode === "dry-run");
  const budget = new Budget(store, Date.now, config.maxRequestsPerHour);
  const linear = new LinearClient(config.apiKey, budget);
  const rpc: Rpc = args => bb.sdk.plugins.callRpc({ ...args, outputSchema: z.unknown() });
  const deadlines = new Map<string, number>();
  const bridge = new Bridge({ store, config, linear, appUrl: bb.server.experimental_appUrl, now: Date.now,
    bb: sdkPort(bb.sdk), orchestrator: new OrchestratorPort(rpc, runCli, Date.now),
    plugin: new LinearPluginPort(rpc, runCli, async () => (await bb.sdk.plugins.list({ signal: AbortSignal.timeout(5000) }))
      .plugins.find(candidate => candidate.id === "linear")?.version ?? undefined), logger: bb.log,
    schedule: (id, at) => { deadlines.set(id, at); },
  });
  const inbound = new CommentPoller(bridge);
  let chain: Promise<unknown> = Promise.resolve();
  function exclusive<T>(run: () => Promise<T>) {
    const next = chain.catch(() => {}).then(run);
    chain = next;
    return next;
  }
  let initial = false;
  async function reconcileInitial() {
    if (!initial && !bridge.stopped()) {
      await bridge.reconcile().catch(() => bridge.warn("reconcile"));
      initial = true;
    }
  }
  bb.cli.register(cli(bridge, inbound, run => exclusive(async () => {
    await reconcileInitial();
    return run();
  })));
  if (config.mode === "off") return;

  const enqueue = (id: string, event: Event) => {
    if (bridge.stopped()) return;
    void bridge.event(id, event).catch(() => bridge.warn("event-reconcile"));
  };
  bb.events.on("thread.created", ({ thread }) => enqueue(thread.id, { type: "created" }));
  bb.events.on("message.dispatched", ({ entry }) => enqueue(entry.threadId, { type: "dispatched" }));
  bb.events.on("thread.active", ({ thread }) => enqueue(thread.id, { type: "active" }));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => enqueue(thread.id, { type: "idle", assistant: lastAssistantText }));
  bb.events.on("thread.failed", ({ thread, error }) => enqueue(thread.id, { type: "failed", error }));
  bb.events.on("thread.archived", ({ thread }) => enqueue(thread.id, { type: "archived" }));
  bb.events.on("thread.deleted", ({ thread }) => enqueue(thread.id, { type: "deleted", deletedThread: thread }));
  bb.events.on("thread.unarchived", ({ thread }) => enqueue(thread.id, { type: "unarchived" }));
  bb.events.on("interaction.pending", ({ thread, interaction: pending }) =>
    enqueue(thread.id, { type: "interaction", interaction: interaction(pending) }));
  bb.events.on("experimental_thread.parentChanged", ({ thread }) => enqueue(thread.id, { type: "parent" }));

  bb.background.service("linear-bridge", {
    async start(signal) {
      const quiesce = () => bridge.quiesce();
      signal.addEventListener("abort", quiesce, { once: true });
      try {
        await delay(10000, undefined, { signal });
        let nextReconcile = 0, nextPoll = 0;
        while (!signal.aborted) {
          await exclusive(async () => {
            if (signal.aborted) return;
            if (Date.now() >= nextReconcile) {
              if (initial) await bridge.reconcile().catch(() => bridge.warn("reconcile"));
              else await reconcileInitial();
              nextReconcile = Date.now() + config.reconcileIntervalSec * 1000;
            }
            for (const [id, at] of deadlines) {
              if (at > Date.now() || signal.aborted) continue;
              deadlines.delete(id);
              await bridge.reconcile(id).catch(() => bridge.warn("debounce-reconcile"));
            }
            if (Date.now() >= nextPoll && !signal.aborted) {
              await inbound.poll().catch(() => bridge.warn("comment-poll"));
              nextPoll = Date.now() + budget.pollDelay(config.pollIntervalSec) * 1000;
            }
            if (!signal.aborted) await inbound.deliver().catch(() => bridge.warn("comment-delivery"));
            if (!signal.aborted) await bridge.outbox.drain().catch(() => bridge.warn("outbox"));
          });
          await delay(1000, undefined, { signal });
        }
      } catch (err) {
        if (!signal.aborted) throw err;
      } finally {
        signal.removeEventListener("abort", quiesce);
        await bridge.stop();
      }
    },
  });
}
